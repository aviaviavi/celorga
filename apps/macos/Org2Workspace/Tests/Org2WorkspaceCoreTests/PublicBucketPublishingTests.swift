import Foundation
import XCTest
@testable import Org2WorkspaceCore

/// In-memory S3-compatible store: signed PUT/HEAD/DELETE under /BUCKET/KEY
/// (with x-amz-meta-* metadata) and anonymous GET under /public/KEY.
private final class FakeBucketStore: @unchecked Sendable {
  private let lock = NSLock()
  private var objects: [String: (data: Data, contentType: String, metadata: [String: String])] = [:]

  var keys: [String] { lock.withLock { objects.keys.sorted() } }

  func metadata(_ key: String) -> [String: String]? { lock.withLock { objects[key]?.metadata } }

  func setMetadata(_ key: String, _ metadata: [String: String]) {
    lock.withLock { objects[key]?.metadata = metadata }
  }

  func handle(_ request: MobileRemoteHTTPRequest) -> MobileRemoteHTTPResponse {
    if request.path.hasPrefix("/public/") {
      let key = String(request.path.dropFirst("/public/".count))
      guard let object = lock.withLock({ objects[key] }) else {
        return MobileRemoteHTTPResponse(statusCode: 404, body: Data("missing".utf8))
      }
      return MobileRemoteHTTPResponse(statusCode: 200, headers: ["Content-Type": object.contentType], body: object.data)
    }
    guard request.headers["authorization"]?.hasPrefix("AWS4-HMAC-SHA256 Credential=AKIDTEST/") == true,
          request.path.hasPrefix("/team-links/")
    else {
      return MobileRemoteHTTPResponse(statusCode: 403, body: Data("<Error><Code>AccessDenied</Code></Error>".utf8))
    }
    let key = String(request.path.dropFirst("/team-links/".count))
    switch request.method {
    case "PUT":
      var metadata: [String: String] = [:]
      for (name, value) in request.headers where name.lowercased().hasPrefix("x-amz-meta-") {
        metadata[String(name.lowercased().dropFirst("x-amz-meta-".count))] = value
      }
      lock.withLock { objects[key] = (request.body, request.headers["content-type"] ?? "", metadata) }
      return MobileRemoteHTTPResponse(statusCode: 200)
    case "HEAD":
      guard let object = lock.withLock({ objects[key] }) else { return MobileRemoteHTTPResponse(statusCode: 404) }
      var headers = ["Content-Type": object.contentType]
      for (name, value) in object.metadata { headers["x-amz-meta-\(name)"] = value }
      return MobileRemoteHTTPResponse(statusCode: 200, headers: headers)
    case "DELETE":
      _ = lock.withLock { objects.removeValue(forKey: key) }
      return MobileRemoteHTTPResponse(statusCode: 204)
    default:
      return MobileRemoteHTTPResponse(statusCode: 405)
    }
  }
}

@MainActor
final class PublicBucketPublishingTests: XCTestCase {
  func testPublicLinkOffersTheLocalFormatsAndPreviewsTheSealedProjection() {
    XCTAssertEqual(DocumentPublishDestination.publicLink.formats, DocumentPublishDestination.localLink.formats)
    XCTAssertEqual(DocumentPublishDestination.publicLink.title, "Public Link")
    let source = URL(fileURLWithPath: "/tmp/example.org")
    let preview = WorkspaceStore.documentPublishArguments(
      sourceFile: source,
      request: DocumentPublishRequest(destination: .publicLink, format: .html, line: 4),
      outputDirectory: URL(fileURLWithPath: "/tmp/preview"),
      apply: false
    )
    XCTAssertEqual(preview, [
      "publish", "document", "--file", "/tmp/example.org", "--to", "web", "--format", "json",
      "--line", "4", "--out-dir", "/tmp/preview",
    ])
  }

  func testPublishArgumentsCarryTheBucketAndReuseTheLinkWithoutSecrets() {
    let configuration = PublicBucketConfiguration(
      endpoint: " https://account.r2.cloudflarestorage.com/team-links ",
      bucket: "",
      region: "",
      publicBaseURL: "https://pub-example.r2.dev",
      keyPrefix: "p/"
    )
    XCTAssertTrue(configuration.isComplete)
    XCTAssertEqual(configuration.displayName, "team-links")
    let arguments = WorkspaceStore.publicBucketPublishArguments(
      sourceFile: URL(fileURLWithPath: "/tmp/example.org"),
      request: DocumentPublishRequest(destination: .publicLink, format: .pdf),
      configuration: configuration,
      objectID: "abcdefghijklmnopqrstuvwxyz012345",
      pdfFile: URL(fileURLWithPath: "/tmp/out.pdf")
    )
    XCTAssertEqual(arguments, [
      "publish", "document", "--file", "/tmp/example.org", "--to", "bucket", "--format", "json",
      "--endpoint", "https://account.r2.cloudflarestorage.com/team-links",
      "--public-base-url", "https://pub-example.r2.dev", "--region", "auto", "--key-prefix", "p/",
      "--object-id", "abcdefghijklmnopqrstuvwxyz012345", "--replace-existing",
      "--pdf-file", "/tmp/out.pdf", "--apply",
    ])
    XCTAssertFalse(arguments.contains("--public"), "no access given: the link keeps its current access")

    // Access: restricted sends --allow; public is explicit only when replacing a link.
    func accessArguments(_ access: PublicLinkAccess?, objectID: String?) -> [String] {
      let all = WorkspaceStore.publicBucketPublishArguments(
        sourceFile: URL(fileURLWithPath: "/tmp/example.org"),
        request: DocumentPublishRequest(destination: .publicLink, format: .html),
        configuration: configuration, objectID: objectID, pdfFile: nil, access: access
      )
      let start = all.firstIndex(of: "p/")! + 1
      return Array(all[start..<all.index(before: all.endIndex)]).filter { $0 != "--object-id" && $0 != objectID && $0 != "--replace-existing" }
    }
    XCTAssertEqual(accessArguments(.restricted(["@example.org", "alice@example.com"]), objectID: nil), ["--allow", "@example.org", "--allow", "alice@example.com"])
    XCTAssertEqual(accessArguments(.anyoneWithLink, objectID: nil), [])
    XCTAssertEqual(accessArguments(.anyoneWithLink, objectID: "abcdefghijklmnopqrstuvwxyz012345"), ["--public"])
    XCTAssertEqual(accessArguments(nil, objectID: "abcdefghijklmnopqrstuvwxyz012345"), [])

    let credentials = PublicBucketCredentials(accessKeyID: " AKID ", secretAccessKey: "secret-value")
    XCTAssertFalse(arguments.contains("secret-value"))
    XCTAssertEqual(credentials.environment["CELORGA_BUCKET_ACCESS_KEY_ID"], "AKID")
    XCTAssertEqual(credentials.environment["CELORGA_BUCKET_SECRET_ACCESS_KEY"], "secret-value")
  }

  func testAPublicLinkKnowsTheRequestThatUpdatesItInPlace() {
    let source = URL(fileURLWithPath: "/tmp/corpus/notes/plan.org")
    func link(_ id: String, scope: String, format: String, updatedAt: TimeInterval, path: String = source.path) -> PublicBucketPublication {
      PublicBucketPublication(
        id: id, title: "Plan", url: URL(string: "https://links.example.com/p/\(id)/index.html")!,
        mediaType: "text/html", sourcePath: path, format: DocumentPublishFormat(rawValue: format),
        stableKey: [path, "scope:\(scope)", "format:\(format)"].joined(separator: "\n"),
        targetIdentity: "bucket", bucketName: "links",
        createdAt: Date(timeIntervalSince1970: 0), updatedAt: Date(timeIntervalSince1970: updatedAt)
      )
    }
    let whole = link("whole", scope: "document", format: "html", updatedAt: 10)
    XCTAssertEqual(whole.updateRequest(forSourceFile: source), DocumentPublishRequest(destination: .publicLink, format: .html))
    XCTAssertEqual(whole.scopeLabel(forSourceFile: source), "Entire document")
    let subtree = link("subtree", scope: "42", format: "pdf", updatedAt: 20)
    XCTAssertEqual(subtree.updateRequest(forSourceFile: source), DocumentPublishRequest(destination: .publicLink, format: .pdf, line: 42))
    XCTAssertEqual(subtree.scopeLabel(forSourceFile: source), "Subtree at line 42")
    // Another document's link, or a key this Mac can't read, offers no update.
    XCTAssertNil(link("other", scope: "document", format: "html", updatedAt: 30, path: "/tmp/corpus/notes/other.org")
      .updateRequest(forSourceFile: source))
    XCTAssertNil(link("google", scope: "document", format: "googleDocs", updatedAt: 30).updateRequest(forSourceFile: source))
    XCTAssertNil(link("bad", scope: "zero", format: "html", updatedAt: 30).updateRequest(forSourceFile: source))
    // The button updates the newest whole-document link before any subtree.
    XCTAssertEqual(PublicBucketPublication.primary(in: [subtree, whole], sourceFile: source)?.id, "whole")
    XCTAssertEqual(PublicBucketPublication.primary(in: [subtree], sourceFile: source)?.id, "subtree")
  }

  func testAllowListParsingMatchesTheCLI() {
    XCTAssertEqual(
      try PublicLinkAccess.parseAllowList(" Alice@Example.com, @LinuxFoundation.org\nbob@example.com;alice@example.com ").get(),
      ["alice@example.com", "@linuxfoundation.org", "bob@example.com"]
    )
    XCTAssertEqual(PublicLinkAccess.parseAllowList("  , "), .failure(.empty))
    for bad in ["alice", "@", "@nodot", "alice@", "a b@example.com", "@-bad.com", "<x>@example.com"] {
      guard case .failure = PublicLinkAccess.parseAllowList(bad) else { return XCTFail("accepted \(bad)") }
    }
    XCTAssertEqual(PublicLinkAccess.restricted(["@example.org"]).summary, "Only @example.org")
    XCTAssertEqual(PublicLinkAccess.anyoneWithLink.summary, "Anyone with the link")

    let restricted = JSONValue.object(["kind": .string("restricted"), "allow": .array([.string("@example.org")])])
    XCTAssertEqual(PublicLinkAccess.fromCLI(restricted), .restricted(["@example.org"]))
    XCTAssertEqual(PublicLinkAccess.fromCLI(.object(["kind": .string("public")])), .anyoneWithLink)
    XCTAssertNil(PublicLinkAccess.fromCLI(.object(["kind": .string("unchanged")])))
    XCTAssertNil(PublicLinkAccess.fromCLI(nil))
  }

  func testOlderSavedSettingsAndLinksStillDecode() throws {
    let configuration = try JSONDecoder().decode(
      PublicBucketConfiguration.self,
      from: Data(#"{"endpoint":"https://e","bucket":"b","region":"auto","publicBaseURL":"https://p","keyPrefix":"p/"}"#.utf8)
    )
    XCTAssertFalse(configuration.supportsRestrictedLinks)
    var gated = configuration
    gated.supportsRestrictedLinks = true
    XCTAssertTrue(gated.normalized.supportsRestrictedLinks)
    XCTAssertEqual(gated.identity, configuration.identity, "the gate flag does not change which bucket holds a link")

    let link = try JSONDecoder().decode(
      PublicBucketPublication.self,
      from: Data(#"{"id":"abc","title":"T","url":"https://p/x","mediaType":"text/html","targetIdentity":"i","bucketName":"b","createdAt":0,"updatedAt":0}"#.utf8)
    )
    XCTAssertNil(link.allowList)
    XCTAssertEqual(link.access, .anyoneWithLink)
  }

  func testConfigurationAndLinksPersistMachineLocally() throws {
    let suite = "PublicBucketPublishingTests.\(UUID())"
    let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
    defer { defaults.removePersistentDomain(forName: suite) }
    XCTAssertNil(PublicBucketConfiguration.load(defaults: defaults))
    let configuration = PublicBucketConfiguration(endpoint: "https://s3.us-east-1.amazonaws.com", bucket: "team-links", region: "us-east-1", publicBaseURL: "https://team-links.s3.amazonaws.com")
    PublicBucketConfiguration.save(configuration, defaults: defaults)
    XCTAssertEqual(PublicBucketConfiguration.load(defaults: defaults), configuration)
    let encoded = try XCTUnwrap(defaults.data(forKey: PublicBucketConfiguration.defaultsKey))
    XCTAssertFalse(String(decoding: encoded, as: UTF8.self).lowercased().contains("secret"))
    PublicBucketConfiguration.save(nil, defaults: defaults)
    XCTAssertNil(PublicBucketConfiguration.load(defaults: defaults))
  }

  func testPublishUpdateAndStopAPublicLinkInABucket() async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    let suite = "PublicBucketPublishingTests.\(UUID())"
    let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
    let fake = FakeBucketStore()
    let server = MobileRemoteHTTPServer { request in fake.handle(request) }
    let port = UInt16.random(in: 50_000...59_999)
    try server.start(host: "127.0.0.1", port: port)
    let host = LocalDocumentPublicationHost(bindHost: "127.0.0.1", advertisedHost: "127.0.0.1")
    defer {
      server.stop()
      host.stop()
      defaults.removePersistentDomain(forName: suite)
      try? FileManager.default.removeItem(at: root)
    }
    let store = WorkspaceStore(
      cli: Org2CLI(repoRoot: try Org2CLI.defaultRepoRoot()), defaults: defaults,
      aiChatTranscriptURL: root.appendingPathComponent("chat.json"), legacyDefaultsDomains: [],
      localDocumentPublicationHost: host
    )
    let configuration = PublicBucketConfiguration(
      endpoint: "http://127.0.0.1:\(port)/team-links",
      publicBaseURL: "http://127.0.0.1:\(port)/public"
    )
    let text = "#+TITLE: Field notes\n* Summary\n:PROPERTIES:\n:PRIVATE: hidden-marker\n:END:\nPublic content.\n"
    let source = root.appendingPathComponent("notes.org")
    try text.write(to: source, atomically: true, encoding: .utf8)
    store.selectedEntrySource = EntrySource(file: source.path, startLine: 1, endLineExclusive: 7, text: text, isSubtree: false)
    let request = DocumentPublishRequest(destination: .publicLink, format: .html)

    // Not configured: publishing fails before any upload.
    do {
      _ = try await store.publishDocument(request)
      XCTFail("Published without a bucket")
    } catch {
      XCTAssertEqual(error as? PublicBucketError, .notConfigured)
    }

    store.savePublicBucketConfiguration(configuration)
    store.publicBucketCredentialsForTesting = PublicBucketCredentials(accessKeyID: "AKIDTEST", secretAccessKey: "secret-test-only")
    XCTAssertTrue(store.isPublicBucketReady)

    let check = try await store.checkPublicBucket(configuration, credentials: store.publicBucketCredentialsForTesting!)
    XCTAssertTrue(check.publiclyReadable)
    XCTAssertFalse(check.gateDetected)
    XCTAssertFalse(check.restrictedLinksAvailable)
    XCTAssertTrue(fake.keys.isEmpty)

    // Without a Celorga gate, restricting is refused before anything is uploaded.
    do {
      _ = try await store.publishDocument(request, publicLinkAccess: .restricted(["@example.org"]))
      XCTFail("Restricted a link without a gate")
    } catch {
      XCTAssertTrue(error.localizedDescription.contains("gate"), error.localizedDescription)
    }
    XCTAssertTrue(fake.keys.isEmpty)
    XCTAssertTrue(store.publicBucketPublications.isEmpty)

    // Preview uses the sealed web projection and uploads nothing.
    _ = try await store.previewDocumentPublication(request)
    XCTAssertTrue(fake.keys.isEmpty)

    let outcome = try await store.publishDocument(request)
    guard case .publicLink(let publication, _) = outcome else { return XCTFail("Expected a public link") }
    XCTAssertEqual(fake.keys, ["p/\(publication.id)/index.html"])
    XCTAssertEqual(publication.url.absoluteString, "http://127.0.0.1:\(port)/public/p/\(publication.id)/index.html")
    XCTAssertEqual(store.publicBucketPublications.map(\.id), [publication.id])
    XCTAssertEqual(store.publicBucketPublication(for: request)?.id, publication.id)
    XCTAssertNil(publication.allowList)
    let (data, _) = try await URLSession.shared.data(from: publication.url)
    let html = String(decoding: data, as: UTF8.self)
    XCTAssertTrue(html.contains("Public content."))
    XCTAssertFalse(html.contains("hidden-marker"))

    // The document header offers this link with a one-click Update that
    // republishes in place without opening the publisher.
    XCTAssertEqual(store.currentDocumentPublicLinks.map(\.id), [publication.id])
    XCTAssertEqual(
      PublicBucketPublication.primary(in: store.currentDocumentPublicLinks, sourceFile: source)?.id,
      publication.id
    )
    let clicked = text.replacingOccurrences(of: "Public content.", with: "Clicked content.")
    try clicked.write(to: source, atomically: true, encoding: .utf8)
    store.selectedEntrySource = EntrySource(file: source.path, startLine: 1, endLineExclusive: 7, text: clicked, isSubtree: false)
    await store.updatePublicBucketPublication(publication)
    XCTAssertNil(store.updatingPublicBucketPublicationID)
    XCTAssertEqual(store.publicBucketPublications.map(\.id), [publication.id])
    XCTAssertEqual(fake.keys, ["p/\(publication.id)/index.html"])
    let (clickedData, _) = try await URLSession.shared.data(from: publication.url)
    XCTAssertTrue(String(decoding: clickedData, as: UTF8.self).contains("Clicked content."))

    // Publishing the same document again keeps the link.
    let changed = text.replacingOccurrences(of: "Public content.", with: "Changed content.")
    try changed.write(to: source, atomically: true, encoding: .utf8)
    store.selectedEntrySource = EntrySource(file: source.path, startLine: 1, endLineExclusive: 7, text: changed, isSubtree: false)
    let again = try await store.publishDocument(request)
    guard case .publicLink(let updated, _) = again else { return XCTFail("Expected a public link") }
    XCTAssertEqual(updated.id, publication.id)
    XCTAssertNil(updated.allowList)

    // A restriction set elsewhere (the CLI or another Mac) is read from the bucket
    // and kept when the Mac republishes without changing access.
    let key = "p/\(publication.id)/index.html"
    fake.setMetadata(key, ["celorga-allow": "@example.org, alice@example.com"])
    let current = try await store.publicBucketLinkAccess(publication.id)
    XCTAssertEqual(current, .restricted(["@example.org", "alice@example.com"]))
    XCTAssertEqual(store.publicBucketPublications.first?.allowList, ["@example.org", "alice@example.com"])
    // Republishing without changing access keeps the restriction, so with no
    // gate at this public URL it is refused rather than made public.
    do {
      _ = try await store.publishDocument(request)
      XCTFail("Republished a restricted link without a gate")
    } catch {
      XCTAssertTrue(error.localizedDescription.contains("gate"), error.localizedDescription)
    }
    XCTAssertEqual(fake.metadata(key)?["celorga-allow"], "@example.org, alice@example.com")
    // Choosing "Anyone with the link" is explicit and removes the list.
    let opened = try await store.publishDocument(request, publicLinkAccess: .anyoneWithLink)
    guard case .publicLink(let openedLink, _) = opened else { return XCTFail("Expected a public link") }
    XCTAssertEqual(fake.metadata(key)?["celorga-allow"], nil)
    XCTAssertNil(openedLink.allowList)
    XCTAssertEqual(updated.createdAt, publication.createdAt)
    let (updatedData, _) = try await URLSession.shared.data(from: updated.url)
    XCTAssertTrue(String(decoding: updatedData, as: UTF8.self).contains("Changed content."))

    // Links survive a relaunch, and stopping deletes the object.
    let relaunched = WorkspaceStore(
      cli: Org2CLI(repoRoot: try Org2CLI.defaultRepoRoot()), defaults: defaults,
      aiChatTranscriptURL: root.appendingPathComponent("chat2.json"), legacyDefaultsDomains: [],
      localDocumentPublicationHost: host
    )
    relaunched.reloadPublicBucketPublications()
    XCTAssertEqual(relaunched.publicBucketPublications.map(\.id), [publication.id])
    try await store.revokePublicBucketPublication(publication.id)
    XCTAssertTrue(fake.keys.isEmpty)
    XCTAssertTrue(store.publicBucketPublications.isEmpty)
    let (_, stopped) = try await URLSession.shared.data(from: publication.url)
    XCTAssertEqual((stopped as? HTTPURLResponse)?.statusCode, 404)
  }
}
