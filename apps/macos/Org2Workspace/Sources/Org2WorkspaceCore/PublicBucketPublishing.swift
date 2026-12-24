import Foundation
import LocalAuthentication
import Security

/// A user-owned S3-compatible bucket (Cloudflare R2, Amazon S3, and
/// compatible stores) that hosts public document links. Celorga uploads one
/// sealed artifact per link through `celorga publish document --to bucket`
/// and deletes it to revoke the link. No Celorga backend is involved and no
/// inbound connection reaches this Mac.
///
/// The configuration is machine-local and holds no secrets; the access key
/// pair lives in Keychain.
public struct PublicBucketConfiguration: Codable, Hashable, Sendable {
  public var endpoint: String
  public var bucket: String
  public var region: String
  public var publicBaseURL: String
  public var keyPrefix: String
  /// Set by Save and Test when a Celorga gate answers at the public URL and a
  /// restricted probe asks for sign-in. Only then can links be restricted.
  public var supportsRestrictedLinks: Bool

  public static let defaultRegion = "auto"
  public static let defaultKeyPrefix = "p/"
  static let defaultsKey = "org.celorga.public-bucket.configuration"

  public init(
    endpoint: String = "",
    bucket: String = "",
    region: String = PublicBucketConfiguration.defaultRegion,
    publicBaseURL: String = "",
    keyPrefix: String = PublicBucketConfiguration.defaultKeyPrefix,
    supportsRestrictedLinks: Bool = false
  ) {
    self.endpoint = endpoint
    self.bucket = bucket
    self.region = region
    self.publicBaseURL = publicBaseURL
    self.keyPrefix = keyPrefix
    self.supportsRestrictedLinks = supportsRestrictedLinks
  }

  private enum CodingKeys: String, CodingKey {
    case endpoint, bucket, region, publicBaseURL, keyPrefix, supportsRestrictedLinks
  }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    endpoint = try container.decode(String.self, forKey: .endpoint)
    bucket = try container.decode(String.self, forKey: .bucket)
    region = try container.decode(String.self, forKey: .region)
    publicBaseURL = try container.decode(String.self, forKey: .publicBaseURL)
    keyPrefix = try container.decode(String.self, forKey: .keyPrefix)
    supportsRestrictedLinks = try container.decodeIfPresent(Bool.self, forKey: .supportsRestrictedLinks) ?? false
  }

  /// Trims whitespace and fills the defaults the CLI would apply.
  public var normalized: PublicBucketConfiguration {
    let trimmedRegion = region.trimmingCharacters(in: .whitespacesAndNewlines)
    return PublicBucketConfiguration(
      endpoint: endpoint.trimmingCharacters(in: .whitespacesAndNewlines),
      bucket: bucket.trimmingCharacters(in: .whitespacesAndNewlines),
      region: trimmedRegion.isEmpty ? Self.defaultRegion : trimmedRegion,
      publicBaseURL: publicBaseURL.trimmingCharacters(in: .whitespacesAndNewlines),
      keyPrefix: keyPrefix.trimmingCharacters(in: .whitespacesAndNewlines),
      supportsRestrictedLinks: supportsRestrictedLinks
    )
  }

  /// Enough to try a request. The CLI validates the values themselves; the
  /// bucket may be omitted when the endpoint is R2's per-bucket S3 API URL.
  public var isComplete: Bool {
    let value = normalized
    return !value.endpoint.isEmpty && !value.publicBaseURL.isEmpty
  }

  /// Identifies where a link's objects live, so a link is updated or revoked
  /// only against the bucket that holds it.
  public var identity: String {
    let value = normalized
    return [value.endpoint, value.bucket, value.keyPrefix].joined(separator: "\n")
  }

  public var displayName: String {
    let value = normalized
    if !value.bucket.isEmpty { return value.bucket }
    return URL(string: value.endpoint)?.lastPathComponent.nilIfEmpty ?? "Public bucket"
  }

  /// `--endpoint … --public-base-url …` options shared by every bucket command.
  public var cliArguments: [String] {
    let value = normalized
    var arguments = ["--endpoint", value.endpoint]
    if !value.bucket.isEmpty {
      arguments.append(contentsOf: ["--bucket", value.bucket])
    }
    arguments.append(contentsOf: [
      "--public-base-url", value.publicBaseURL,
      "--region", value.region,
      "--key-prefix", value.keyPrefix,
    ])
    return arguments
  }

  public static func load(defaults: UserDefaults = .standard) -> PublicBucketConfiguration? {
    guard let data = defaults.data(forKey: defaultsKey) else { return nil }
    return try? JSONDecoder().decode(PublicBucketConfiguration.self, from: data)
  }

  public static func save(_ configuration: PublicBucketConfiguration?, defaults: UserDefaults = .standard) {
    guard let configuration,
          let data = try? JSONEncoder().encode(configuration.normalized)
    else {
      defaults.removeObject(forKey: defaultsKey)
      return
    }
    defaults.set(data, forKey: defaultsKey)
  }
}

public struct PublicBucketCredentials: Codable, Hashable, Sendable {
  public var accessKeyID: String
  public var secretAccessKey: String

  public init(accessKeyID: String, secretAccessKey: String) {
    self.accessKeyID = accessKeyID.trimmingCharacters(in: .whitespacesAndNewlines)
    self.secretAccessKey = secretAccessKey.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  public var isComplete: Bool { !accessKeyID.isEmpty && !secretAccessKey.isEmpty }

  /// Passed to the CLI child process only; never written to arguments or disk.
  public var environment: [String: String] {
    [
      "CELORGA_BUCKET_ACCESS_KEY_ID": accessKeyID,
      "CELORGA_BUCKET_SECRET_ACCESS_KEY": secretAccessKey,
    ]
  }
}

public enum PublicBucketCredentialKeychain {
  public static let service = "Org2Workspace.PublicBucket"
  public static let account = "s3-access-key"

  public static func read(allowUserInteraction: Bool = false) -> PublicBucketCredentials? {
    var query = baseQuery
    query[kSecReturnData as String] = true
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    let context = LAContext()
    context.interactionNotAllowed = !allowUserInteraction
    query[kSecUseAuthenticationContext as String] = context
    var result: CFTypeRef?
    guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
          let data = result as? Data
    else { return nil }
    return try? JSONDecoder().decode(PublicBucketCredentials.self, from: data)
  }

  public static func save(_ credentials: PublicBucketCredentials) throws {
    guard credentials.isComplete else { throw PublicBucketError.missingCredentials }
    let data = try JSONEncoder().encode(credentials)
    var addition = baseQuery
    addition[kSecValueData as String] = data
    addition[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
    let status = SecItemAdd(addition as CFDictionary, nil)
    if status == errSecDuplicateItem {
      let update = SecItemUpdate(baseQuery as CFDictionary, [kSecValueData as String: data] as CFDictionary)
      guard update == errSecSuccess else { throw PublicBucketError.keychain(update) }
      return
    }
    guard status == errSecSuccess else { throw PublicBucketError.keychain(status) }
  }

  public static func delete() throws {
    let status = SecItemDelete(baseQuery as CFDictionary)
    guard status == errSecSuccess || status == errSecItemNotFound else {
      throw PublicBucketError.keychain(status)
    }
  }

  private static var baseQuery: [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: account,
    ]
  }
}

/// A public link this Mac created in a bucket. Kept machine-local, like local
/// links: the URL is a bearer secret and does not belong in the synced corpus.
public struct PublicBucketPublication: Codable, Identifiable, Hashable, Sendable {
  /// The unguessable object ID in the link.
  public let id: String
  public var title: String
  public var url: URL
  public var mediaType: String
  public var sourcePath: String?
  public var formatRawValue: String?
  /// Source file, scope, and format; publishing the same one again updates
  /// this link in place.
  public var stableKey: String?
  /// `PublicBucketConfiguration.identity` of the bucket holding the objects.
  public var targetIdentity: String
  public var bucketName: String
  public var createdAt: Date
  public var updatedAt: Date
  /// Who may open the link, as last published from this Mac. Nil means
  /// anyone with the link.
  public var allowList: [String]?

  public var access: PublicLinkAccess {
    allowList.map { PublicLinkAccess.restricted($0) } ?? .anyoneWithLink
  }

  public var format: DocumentPublishFormat? {
    formatRawValue.flatMap(DocumentPublishFormat.init(rawValue:))
  }

  /// The request that republishes this link in place when its stable key
  /// names `sourceFile`: the same format and scope, so publishing updates the
  /// same object and keeps the URL and its access.
  public func updateRequest(forSourceFile sourceFile: URL) -> DocumentPublishRequest? {
    guard let stableKey else { return nil }
    let parts = stableKey.components(separatedBy: "\n")
    guard parts.count == 3,
          parts[0] == sourceFile.standardizedFileURL.path,
          parts[1].hasPrefix("scope:"),
          parts[2].hasPrefix("format:"),
          let format = DocumentPublishFormat(rawValue: String(parts[2].dropFirst("format:".count))),
          DocumentPublishDestination.publicLink.formats.contains(format)
    else { return nil }
    let scope = String(parts[1].dropFirst("scope:".count))
    let line: Int?
    if scope == "document" {
      line = nil
    } else if let value = Int(scope), value > 0 {
      line = value
    } else {
      return nil
    }
    return DocumentPublishRequest(destination: .publicLink, format: format, line: line)
  }

  public func scopeLabel(forSourceFile sourceFile: URL) -> String {
    updateRequest(forSourceFile: sourceFile)?.line.map { "Subtree at line \($0)" } ?? "Entire document"
  }

  /// The link the one-click Update button targets: the most recently updated
  /// whole-document link, otherwise the most recent subtree link.
  public static func primary(
    in publications: [PublicBucketPublication],
    sourceFile: URL
  ) -> PublicBucketPublication? {
    let newestFirst = publications
      .filter { $0.updateRequest(forSourceFile: sourceFile) != nil }
      .sorted { $0.updatedAt > $1.updatedAt }
    return newestFirst.first { $0.updateRequest(forSourceFile: sourceFile)?.line == nil } ?? newestFirst.first
  }

  public init(
    id: String,
    title: String,
    url: URL,
    mediaType: String,
    sourcePath: String?,
    format: DocumentPublishFormat?,
    stableKey: String?,
    targetIdentity: String,
    bucketName: String,
    createdAt: Date = Date(),
    updatedAt: Date = Date(),
    allowList: [String]? = nil
  ) {
    self.id = id
    self.title = title
    self.url = url
    self.mediaType = mediaType
    self.sourcePath = sourcePath
    self.formatRawValue = format?.rawValue
    self.stableKey = stableKey
    self.targetIdentity = targetIdentity
    self.bucketName = bucketName
    self.createdAt = createdAt
    self.updatedAt = updatedAt
    self.allowList = allowList
  }
}

/// Who can open a public link. Restricting needs a Celorga gate in front of
/// the bucket; viewers then sign in with Google.
public enum PublicLinkAccess: Codable, Hashable, Sendable {
  case anyoneWithLink
  /// Google accounts (`alice@example.com`) and Workspace domains (`@example.org`).
  case restricted([String])

  public var allowList: [String]? {
    if case .restricted(let entries) = self { return entries }
    return nil
  }

  public var isRestricted: Bool { allowList != nil }

  public var summary: String {
    switch self {
    case .anyoneWithLink: "Anyone with the link"
    case .restricted(let entries): "Only \(entries.joined(separator: ", "))"
    }
  }

  /// Arguments for `celorga publish document --to bucket`. Nil access keeps
  /// the link's current access (a new link is public). Making an existing link
  /// public must be explicit, so `--public` is sent only when replacing.
  static func cliArguments(for access: PublicLinkAccess?, replacing: Bool) -> [String] {
    switch access {
    case .none: []
    case .anyoneWithLink: replacing ? ["--public"] : []
    case .restricted(let entries): entries.flatMap { ["--allow", $0] }
    }
  }

  /// The `access` object in a bucket command result.
  static func fromCLI(_ value: JSONValue?) -> PublicLinkAccess? {
    guard let object = value?.objectValue, let kind = object["kind"]?.stringValue else { return nil }
    if kind == "public" { return .anyoneWithLink }
    if kind == "restricted" {
      return .restricted((object["allow"]?.arrayValue ?? []).compactMap(\.stringValue))
    }
    return nil
  }

  public enum ParseError: LocalizedError, Equatable, Sendable {
    case empty
    case invalid(String)

    public var errorDescription: String? {
      switch self {
      case .empty: "Add at least one email address or @domain."
      case .invalid(let entry): "\u{201C}\(entry)\u{201D} isn\u{2019}t an email address or @domain."
      }
    }
  }

  /// Parses comma- or space-separated entries the way the CLI does: lowercased,
  /// duplicates dropped. The CLI validates again before anything is uploaded.
  public static func parseAllowList(_ text: String) -> Result<[String], ParseError> {
    var seen = Set<String>()
    var entries: [String] = []
    let separators = CharacterSet(charactersIn: ",;").union(.whitespacesAndNewlines)
    for raw in text.components(separatedBy: separators) where !raw.isEmpty {
      let entry = raw.lowercased()
      guard isValidEntry(entry) else { return .failure(.invalid(raw)) }
      if seen.insert(entry).inserted { entries.append(entry) }
    }
    return entries.isEmpty ? .failure(.empty) : .success(entries)
  }

  static func isValidEntry(_ entry: String) -> Bool {
    if entry.hasPrefix("@") { return isValidDomain(String(entry.dropFirst())) }
    guard let at = entry.lastIndex(of: "@"), at != entry.startIndex else { return false }
    let local = entry[..<at]
    let domain = entry[entry.index(after: at)...]
    return local.count <= 64
      && local.range(of: #"^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$"#, options: .regularExpression) != nil
      && isValidDomain(String(domain))
  }

  private static func isValidDomain(_ domain: String) -> Bool {
    domain.count <= 253
      && domain.range(
        of: #"^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$"#,
        options: .regularExpression
      ) != nil
  }
}

public enum PublicBucketPublicationList {
  static let defaultsKey = "org.celorga.public-bucket.publications"

  public static func load(defaults: UserDefaults = .standard) -> [PublicBucketPublication] {
    guard let data = defaults.data(forKey: defaultsKey) else { return [] }
    return (try? JSONDecoder().decode([PublicBucketPublication].self, from: data)) ?? []
  }

  public static func save(_ publications: [PublicBucketPublication], defaults: UserDefaults = .standard) {
    if publications.isEmpty {
      defaults.removeObject(forKey: defaultsKey)
    } else if let data = try? JSONEncoder().encode(publications) {
      defaults.set(data, forKey: defaultsKey)
    }
  }
}

public struct PublicBucketCheckResult: Sendable, Equatable {
  public let publiclyReadable: Bool
  public let detail: String?
  /// A Celorga gate answers at the public URL.
  public let gateDetected: Bool
  /// The gate has sign-in configured and a restricted probe asked for sign-in.
  public let restrictedLinksAvailable: Bool

  public init(publiclyReadable: Bool, detail: String?, gateDetected: Bool = false, restrictedLinksAvailable: Bool = false) {
    self.publiclyReadable = publiclyReadable
    self.detail = detail
    self.gateDetected = gateDetected
    self.restrictedLinksAvailable = restrictedLinksAvailable
  }
}

struct PublicBucketCommandResult: Decodable {
  struct Gate: Decodable {
    let detected: Bool
    let signIn: Bool?
    let enforcesAllowList: Bool?
  }

  struct Result: Decodable {
    let publiclyReadable: Bool?
    let detail: String?
    let deletedKeys: [String]?
    let gate: Gate?
    let access: JSONValue?
  }

  let applied: Bool
  let result: Result
}

public enum PublicBucketError: LocalizedError, Sendable, Equatable {
  case notConfigured
  case missingCredentials
  case invalidResponse
  case keychain(OSStatus)
  case differentBucket(String)

  public var errorDescription: String? {
    switch self {
    case .notConfigured:
      "Set up a public bucket in Settings → Sharing → Public Links first."
    case .missingCredentials:
      "Enter the bucket's access key ID and secret access key in Settings → Sharing → Public Links."
    case .invalidResponse:
      "The bucket upload finished without returning a public link."
    case .keychain(let status):
      "Could not update the bucket access key in Keychain (status \(status))."
    case .differentBucket(let name):
      "This link is stored in \(name), which is no longer the configured bucket. Configure that bucket again to stop it, or delete the object in your storage provider."
    }
  }
}

private extension String {
  var nilIfEmpty: String? { isEmpty ? nil : self }
}
