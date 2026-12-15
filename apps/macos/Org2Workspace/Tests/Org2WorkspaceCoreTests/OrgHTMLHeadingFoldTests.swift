import AppKit
import WebKit
import XCTest
@testable import Org2WorkspaceCore

/// Folding a heading in a rendered document is remembered per file, so the
/// file comes back with the same folds after navigating away.
@MainActor
final class OrgHTMLHeadingFoldTests: XCTestCase {
  private let sample = """
  #+TITLE: Folds

  * Celorga items
  - [ ] first
  * Grocery list
  ** Meat
  - chicken
  ** Produce
  - lemons
  * Notes
  ** Meat
  Not the grocery one.
  """

  func testMemoryKeepsFoldsPerFileAndPersists() throws {
    let suiteName = "org2-heading-folds-\(UUID().uuidString)"
    let defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
    defer { defaults.removePersistentDomain(forName: suiteName) }

    let memory = OrgHTMLHeadingFoldMemory(defaults: defaults)
    memory.setHeading("Grocery list\u{1f}Meat", folded: true, in: "/notes/a.org")
    memory.setHeading("Celorga items", folded: true, in: "/notes/a.org")
    memory.setHeading("Celorga items", folded: true, in: "/notes/a.org")
    memory.setHeading("Other", folded: true, in: "/notes/b.org")
    XCTAssertEqual(memory.foldedKeys(for: "/notes/a.org"), ["Grocery list\u{1f}Meat", "Celorga items"])

    memory.setHeading("Celorga items", folded: false, in: "/notes/a.org")
    memory.setHeading("Other", folded: false, in: "/notes/b.org")

    let reloaded = OrgHTMLHeadingFoldMemory(defaults: defaults)
    XCTAssertEqual(reloaded.foldedKeys(for: "/notes/a.org"), ["Grocery list\u{1f}Meat"])
    XCTAssertEqual(reloaded.foldedKeys(for: "/notes/b.org"), [])
  }

  func testMemoryKeepsOnlyTheMostRecentlyChangedFiles() throws {
    let suiteName = "org2-heading-folds-\(UUID().uuidString)"
    let defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
    defer { defaults.removePersistentDomain(forName: suiteName) }

    let memory = OrgHTMLHeadingFoldMemory(defaults: defaults)
    for index in 0...OrgHTMLHeadingFoldMemory.fileLimit {
      memory.setHeading("H", folded: true, in: "/notes/\(index).org")
    }
    XCTAssertEqual(memory.foldedKeys(for: "/notes/0.org"), [])
    XCTAssertEqual(memory.foldedKeys(for: "/notes/1.org"), ["H"])
    XCTAssertEqual(memory.foldedKeys(for: "/notes/\(OrgHTMLHeadingFoldMemory.fileLimit).org"), ["H"])
    XCTAssertNil(OrgHTMLHeadingFolds.applyInvocation(keys: []))
  }

  func testFoldsFollowHeadingsByTitlePathAcrossEdits() async throws {
    let page = try await loadedPage(sample)
    _ = try await page.evaluateJavaScript(OrgHTMLHeadingFolds.installationScript + "\ntrue;")
    let probe = try await page.callAsyncJavaScript(
      """
      // Line 6 is the grocery list's "** Meat".
      const meat = document.querySelector("details.org2-headline[data-org2-start-line='6']");
      return [meat ? meat.querySelector(':scope > summary').textContent : 'missing', window.__org2HeadingFoldKey(meat)];
      """,
      arguments: [:], in: nil, contentWorld: .page
    ) as? [String]
    let key = probe?.last
    XCTAssertEqual(key, "Grocery list\u{1f}Meat", "summary: \(probe?.first ?? "nil")")

    // Lines move and a TODO keyword appears; the fold still finds the
    // grocery Meat heading and leaves the other Meat alone.
    let edited = sample
      .replacingOccurrences(of: "* Celorga items\n", with: "* Celorga items\n- [ ] new item\n- [ ] another\n")
      .replacingOccurrences(of: "* Grocery list", with: "* TODO Grocery list")
    let next = try await loadedPage(edited)
    _ = try await next.evaluateJavaScript(OrgHTMLHeadingFolds.installationScript + "\ntrue;")
    let invocation = try XCTUnwrap(OrgHTMLHeadingFolds.applyInvocation(keys: [try XCTUnwrap(key)]))
    let folded = try await next.evaluateJavaScript(invocation) as? NSNumber
    XCTAssertEqual(folded?.intValue, 1)
    let openStates = try await next.callAsyncJavaScript(
      """
      return Array.from(document.querySelectorAll('details.org2-headline'))
        .map((details) => window.__org2HeadingFoldKey(details) + '=' + String(details.open));
      """,
      arguments: [:], in: nil, contentWorld: .page
    ) as? [String]
    XCTAssertEqual(openStates, [
      "Celorga items=true",
      "Grocery list=true",
      "Grocery list\u{1f}Meat=false",
      "Grocery list\u{1f}Produce=true",
      "Notes=true",
      "Notes\u{1f}Meat=true",
    ])
  }

  private func render(_ text: String) async throws -> String {
    try await Org2CLI(repoRoot: try Org2CLI.defaultRepoRoot()).renderAppHTML(text, sourcePath: "/tmp/folds.org")
  }

  private func loadedPage(_ text: String) async throws -> WKWebView {
    let configuration = WKWebViewConfiguration()
    configuration.websiteDataStore = .nonPersistent()
    let view = WKWebView(frame: NSRect(x: 0, y: 0, width: 720, height: 800), configuration: configuration)
    view.loadHTMLString(try await render(text), baseURL: nil)
    let deadline = Date().addingTimeInterval(8)
    while Date() < deadline {
      if !view.isLoading,
         (try? await view.evaluateJavaScript("document.readyState")) as? String == "complete" {
        return view
      }
      try await Task.sleep(nanoseconds: 20_000_000)
    }
    XCTFail("Timed out loading the page")
    return view
  }
}
