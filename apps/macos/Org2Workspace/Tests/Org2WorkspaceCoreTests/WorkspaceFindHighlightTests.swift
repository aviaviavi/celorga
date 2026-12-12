import WebKit
import XCTest
@testable import Org2WorkspaceCore

@MainActor
final class WorkspaceFindHighlightTests: XCTestCase {
  private let page = """
  <html><head><style>p{margin:0}</style></head><body>
  <p id="a">Alpha beta ALPHA</p>
  <p id="b">gamma <b>alpha</b> delta</p>
  <script>const alpha = 1;</script>
  </body></html>
  """

  func testHighlightsEveryMatchWithoutChangingTheDocument() async throws {
    let webView = try await loadedWebView()
    guard try await supportsHighlights(webView) else {
      throw XCTSkip("This WebKit has no CSS Custom Highlight API.")
    }
    let before = try await webView.evaluateJavaScript("document.body.innerHTML") as? String

    let count = try await webView.callAsyncJavaScript(
      WorkspaceFindHighlight.applyScript,
      arguments: ["query": "alpha"], in: nil, contentWorld: .page
    ) as? Int
    // Two in #a (any case), one in #b; the script text is not searched.
    XCTAssertEqual(count, 3)
    let sizes = try await highlightSizes(webView)
    XCTAssertEqual(sizes["match"], 3)
    XCTAssertEqual(sizes["current"], 0)
    let after = try await webView.evaluateJavaScript(
      "document.body.innerHTML"
    ) as? String
    XCTAssertEqual(after, before, "Highlights must not rewrite the DOM")

    _ = try await webView.callAsyncJavaScript(
      WorkspaceFindHighlight.applyScript,
      arguments: ["query": "  "], in: nil, contentWorld: .page
    )
    let cleared = try await highlightSizes(webView)
    XCTAssertEqual(cleared["match"], 0)
  }

  func testMatchesInsideTheCurrentElementGetTheStrongHighlight() async throws {
    let webView = try await loadedWebView()
    guard try await supportsHighlights(webView) else {
      throw XCTSkip("This WebKit has no CSS Custom Highlight API.")
    }
    _ = try await webView.callAsyncJavaScript(
      WorkspaceFindHighlight.functionSource
        + "\nreturn org2FindHighlight(query, document.getElementById('b'));",
      arguments: ["query": "ALPHA"], in: nil, contentWorld: .page
    )
    let sizes = try await highlightSizes(webView)
    XCTAssertEqual(sizes["match"], 2)
    XCTAssertEqual(sizes["current"], 1)
  }

  func testIsolatedWorldScriptHighlightsPagesWeDidNotRender() async throws {
    let webView = try await loadedWebView()
    guard try await supportsHighlights(webView) else {
      throw XCTSkip("This WebKit has no CSS Custom Highlight API.")
    }
    let count = try await webView.evaluateJavaScript(
      WorkspaceFindHighlight.evaluationScript(query: "gamma \"x"),
      in: nil, contentWorld: .defaultClient
    ) as? Int
    XCTAssertEqual(count, 0)
    let found = try await webView.evaluateJavaScript(
      WorkspaceFindHighlight.evaluationScript(query: "delta"),
      in: nil, contentWorld: .defaultClient
    ) as? Int
    XCTAssertEqual(found, 1)
  }

  func testChatTranscriptScriptDefinesTheHighlighter() {
    XCTAssertTrue(AIChatTranscriptHTML.script.hasPrefix(WorkspaceFindHighlight.functionSource))
    XCTAssertTrue(AIChatTranscriptHTML.script.contains("org2FindHighlight(data.searchQuery"))
  }

  private func loadedWebView() async throws -> WKWebView {
    let webView = WKWebView(frame: CGRect(x: 0, y: 0, width: 600, height: 400))
    let navigation = FindHighlightTestNavigation()
    webView.navigationDelegate = navigation
    try await navigation.load(page, in: webView)
    webView.navigationDelegate = nil
    return webView
  }

  private func supportsHighlights(_ webView: WKWebView) async throws -> Bool {
    try await webView.evaluateJavaScript(
      "typeof CSS !== 'undefined' && !!CSS.highlights && typeof Highlight !== 'undefined'"
    ) as? Bool == true
  }

  private func highlightSizes(_ webView: WKWebView) async throws -> [String: Int] {
    let value = try await webView.evaluateJavaScript("""
    ({ match: CSS.highlights.get('\(WorkspaceFindHighlight.matchName)')?.size ?? 0,
       current: CSS.highlights.get('\(WorkspaceFindHighlight.currentName)')?.size ?? 0 })
    """) as? [String: Any]
    return (value ?? [:]).compactMapValues { ($0 as? NSNumber)?.intValue }
  }
}

private final class FindHighlightTestNavigation: NSObject, WKNavigationDelegate {
  private var continuation: CheckedContinuation<Void, Error>?

  func load(_ html: String, in webView: WKWebView) async throws {
    try await withCheckedThrowingContinuation { continuation in
      self.continuation = continuation
      webView.loadHTMLString(html, baseURL: nil)
    }
  }

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    continuation?.resume()
    continuation = nil
  }

  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
    continuation?.resume(throwing: error)
    continuation = nil
  }

  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
    continuation?.resume(throwing: error)
    continuation = nil
  }
}
