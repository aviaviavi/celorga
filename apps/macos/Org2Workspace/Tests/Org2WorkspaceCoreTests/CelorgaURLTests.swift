import Foundation
@testable import Org2WorkspaceCore
import XCTest

final class CelorgaURLTests: XCTestCase {
  private struct Fixture: Decodable {
    struct Case: Decodable {
      let url: String
      let target: String?
    }
    let parse: [Case]
  }

  /// The Mac app, the iOS app, and the shared runtime read one fixture.
  func testParsesTheSharedFixture() throws {
    let repo = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
      .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    let data = try Data(contentsOf: repo.appendingPathComponent("test/fixtures/celorga-urls.json"))
    let fixture = try JSONDecoder().decode(Fixture.self, from: data)
    XCTAssertFalse(fixture.parse.isEmpty)
    for item in fixture.parse {
      XCTAssertEqual(CelorgaURL.target(item.url), item.target, item.url)
    }
  }

  func testChatLinksOpenTheirThread() throws {
    let id = try XCTUnwrap(UUID(uuidString: "C16F31B8-DE3C-49DF-A011-DC2BC623E21E"))
    let url = try XCTUnwrap(URL(string: "celorga://thread/c16f31b8-de3c-49df-a011-dc2bc623e21e"))
    XCTAssertEqual(AIChatThreadLinks.threadID(from: url), id)
    XCTAssertNil(AIChatThreadLinks.threadID(from: try XCTUnwrap(URL(string: "celorga://id/c16f31b8-de3c-49df-a011-dc2bc623e21e"))))
    XCTAssertEqual(
      AIChatThreadLinks.threadID(from: try XCTUnwrap(URL(string: AIChatThreadLinks.url(for: id.uuidString)))),
      id
    )
  }

  /// A file URL is corpus-relative wherever the link appears.
  func testFileTargetsResolveFromTheCorpusRoot() {
    let root = URL(fileURLWithPath: "/tmp/My Corpus", isDirectory: true)
    XCTAssertEqual(
      CelorgaURL.absoluteTarget("file:notes/recipes.org::42", corpusRoot: root),
      "file:/tmp/My Corpus/notes/recipes.org::42"
    )
    XCTAssertEqual(CelorgaURL.absoluteTarget("id:coffee", corpusRoot: root), "id:coffee")
    XCTAssertEqual(CelorgaURL.absoluteTarget("file:notes/recipes.org", corpusRoot: nil), "file:notes/recipes.org")
  }
}
