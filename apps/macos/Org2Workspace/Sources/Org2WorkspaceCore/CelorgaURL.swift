import Foundation

/// A celorga:// URL opened from another app, a browser, or a link in Celorga.
/// It names an ordinary Org link target, which the app opens with its usual
/// link rules. The grammar is defined in `src/celorgaUrl.ts`;
/// `test/fixtures/celorga-urls.json` keeps this copy, the iOS app's, and the
/// shared runtime in agreement.
public enum CelorgaURL {
  public static let scheme = "celorga"

  /// The Org link target the URL names (`org2-chat:UUID`, `id:ID`, or a
  /// corpus-relative `file:` target), or nil when it names nothing Celorga opens.
  public static func target(_ url: URL) -> String? {
    target(url.absoluteString)
  }

  public static func target(_ raw: String) -> String? {
    let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let schemeEnd = text.range(of: "://"),
          text[..<schemeEnd.lowerBound].lowercased() == scheme
    else { return nil }
    var rest = String(text[schemeEnd.upperBound...])
    if let hash = rest.firstIndex(of: "#") { rest = String(rest[..<hash]) }
    var query = ""
    if let mark = rest.firstIndex(of: "?") {
      query = String(rest[rest.index(after: mark)...])
      rest = String(rest[..<mark])
    }
    let kind: String
    var path: String
    if let slash = rest.firstIndex(of: "/") {
      kind = String(rest[..<slash]).lowercased()
      path = String(rest[rest.index(after: slash)...])
    } else {
      kind = rest.lowercased()
      path = ""
    }
    let items = queryItems(query)
    switch kind {
    case "thread", "chat":
      if path.hasSuffix("/") { path.removeLast() }
      guard let id = path.removingPercentEncoding, isUUID(id) else { return nil }
      return "org2-chat:\(id.lowercased())"
    case "id":
      if path.hasSuffix("/") { path.removeLast() }
      guard let id = path.removingPercentEncoding, !id.isEmpty,
            id.rangeOfCharacter(from: .whitespacesAndNewlines) == nil
      else { return nil }
      return "id:\(id)"
    case "file":
      var segments: [String] = []
      for segment in path.split(separator: "/", omittingEmptySubsequences: false) {
        guard let decoded = String(segment).removingPercentEncoding else { return nil }
        segments.append(decoded)
      }
      let line = items["line"]
      if let line, !isLineNumber(line) { return nil }
      return fileTarget(segments.joined(separator: "/"), selector: line ?? "")
    case "open":
      guard let target = items["target"]?.trimmingCharacters(in: .whitespacesAndNewlines), !target.isEmpty
      else { return nil }
      return allowedTarget(target)
    default:
      return nil
    }
  }

  /// The thread a target opens, for `org2-chat:UUID` targets.
  public static func threadID(_ target: String) -> UUID? {
    guard target.hasPrefix("org2-chat:") else { return nil }
    let id = target.dropFirst("org2-chat:".count).prefix(36)
    return UUID(uuidString: String(id))
  }

  /// The target with a corpus-relative `file:` path made absolute under
  /// `corpusRoot`, so the usual link rules resolve it from any note. Chat and
  /// ID targets are returned unchanged.
  public static func absoluteTarget(_ target: String, corpusRoot: URL?) -> String {
    guard target.hasPrefix("file:"), let corpusRoot else { return target }
    return "file:" + corpusRoot.standardizedFileURL.path + "/" + target.dropFirst("file:".count)
  }

  private static func queryItems(_ query: String) -> [String: String] {
    var items: [String: String] = [:]
    for pair in query.split(separator: "&") {
      let parts = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
      let decode = { (value: Substring) in
        String(value).replacingOccurrences(of: "+", with: " ").removingPercentEncoding
      }
      guard let name = decode(parts[0]), items[name] == nil else { continue }
      items[name] = parts.count > 1 ? decode(parts[1]) : ""
    }
    return items
  }

  private static func isUUID(_ value: String) -> Bool {
    value.count == 36 && UUID(uuidString: value) != nil
  }

  private static func isLineNumber(_ value: String) -> Bool {
    guard let first = value.first, first != "0" else { return false }
    return value.allSatisfy { $0.isASCII && $0.isNumber }
  }

  private static func safeRelativePath(_ path: String) -> Bool {
    guard !path.isEmpty, !path.hasPrefix("/"), !path.hasPrefix("~"), !path.contains("\\") else { return false }
    return path.split(separator: "/", omittingEmptySubsequences: false)
      .allSatisfy { !$0.isEmpty && $0 != "." && $0 != ".." }
  }

  private static func fileTarget(_ path: String, selector: String) -> String? {
    guard safeRelativePath(path) else { return nil }
    return selector.isEmpty ? "file:\(path)" : "file:\(path)::\(selector)"
  }

  private static func allowedTarget(_ target: String) -> String? {
    if target.hasPrefix("org2-chat:") {
      let rest = target.dropFirst("org2-chat:".count)
      let parts = rest.split(separator: "#", maxSplits: 1, omittingEmptySubsequences: false)
      guard isUUID(String(parts[0])) else { return nil }
      if parts.count > 1 {
        guard isUUID(String(parts[1])) else { return nil }
        return "org2-chat:\(parts[0].lowercased())#\(parts[1].lowercased())"
      }
      return "org2-chat:\(parts[0].lowercased())"
    }
    if target.hasPrefix("id:") {
      guard let first = target.dropFirst(3).first, !first.isWhitespace else { return nil }
      return target
    }
    if target.hasPrefix("file:") {
      let rest = String(target.dropFirst(5))
      if let separator = rest.range(of: "::") {
        return fileTarget(String(rest[..<separator.lowerBound]), selector: String(rest[separator.upperBound...]))
      }
      return fileTarget(rest, selector: "")
    }
    return nil
  }
}
