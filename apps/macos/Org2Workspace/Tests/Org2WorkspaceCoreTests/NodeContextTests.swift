import Foundation
import XCTest
@testable import Org2WorkspaceCore

final class NodeContextTests: XCTestCase {
  @MainActor
  func testContextFindsAnUnlinkedNoteAndTheChatAboutIt() async throws {
    let cli = try Org2CLI(repoRoot: Org2CLI.defaultRepoRoot())
    try XCTSkipUnless(cli.hasSearchService, "dist/search-service.js is not built")
    let root = FileManager.default.temporaryDirectory.resolvingSymlinksInPath()
      .appendingPathComponent("celorga-node-context-\(UUID().uuidString)", isDirectory: true)
    let lessons = root.appendingPathComponent("views/sailing", isDirectory: true)
    try FileManager.default.createDirectory(at: lessons, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }
    let topic = root.appendingPathComponent("sailing.org")
    let old = root.appendingPathComponent("2021-05-02.org")
    let lesson = lessons.appendingPathComponent("2026-02-10-wind.org")
    // No stable ID: the old pane could show nothing for this page.
    try "#+title: Sailing\n".write(to: topic, atomically: true, encoding: .utf8)
    try "* See [[file:sailing.org][sailing]]\n".write(to: old, atomically: true, encoding: .utf8)
    try "#+title: Reading the wind\n\nFind the no-go zone.\n".write(to: lesson, atomically: true, encoding: .utf8)

    let store = WorkspaceStore(cli: cli, aiChatTranscriptURL: root.appendingPathComponent("chat.json"))
    store.setWorkspaceRealtimeRefreshActive(false)
    store.setCorpusRoot(root, persistsDefault: false)
    store.createAIChatThread(runtime: .openClaw)
    let threadID = try XCTUnwrap(store.selectedAIChatThreadID)
    store.updateAIChatThread(threadID, messages: [AIChatMessage(role: .user, content: "Make me a sailing lesson")])

    store.selectedLocation = .aiChatThreadRecord(AIChatThreadRecord(
      title: "Sailing", file: topic.path, line: 1, zone: "notes", modifiedAt: nil
    ))
    store.isNodeContextPanePresented = true
    await store.loadBacklinks(for: try XCTUnwrap(store.selectedLocation))

    let context = try XCTUnwrap(store.nodeContext)
    XCTAssertEqual(context.related.map(\.title), ["Reading the wind", "2021-05-02"])
    XCTAssertEqual(context.related.first?.reasonText, "In sailing")
    XCTAssertEqual(context.related.last?.isLinked, true)
    XCTAssertEqual(store.backlinks?.backlinks.map(\.file), [old.path])
    for _ in 0..<200 where store.nodeContextChats.isEmpty { try await Task.sleep(nanoseconds: 20_000_000) }
    XCTAssertEqual(store.nodeContextChats.map(\.threadID), [threadID])

    let graph = try await cli.nodeConnections(NodeContextServiceRequest(file: topic.path, line: 1, depth: 1), corpusRoot: root)
    XCTAssertEqual(graph.neighborhood?.nodes.map(\.label), ["Sailing", "2021-05-02"])

    store.backlinks = nil
    XCTAssertNil(store.nodeContext)
    XCTAssertTrue(store.nodeContextChats.isEmpty)
  }

  func testDatesReadAsDays() throws {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = try XCTUnwrap(TimeZone(identifier: "America/Los_Angeles"))
    calendar.locale = Locale(identifier: "en_US")
    let now = try XCTUnwrap(calendar.date(from: DateComponents(year: 2026, month: 3, day: 10, hour: 9)))
    XCTAssertEqual(NodeContextDate.text("2026-03-10", now: now, calendar: calendar), "Today")
    XCTAssertEqual(NodeContextDate.text("2026-03-09", now: now, calendar: calendar), "Yesterday")
    XCTAssertEqual(NodeContextDate.text("2026-03-10T03:00:00.000Z", now: now, calendar: calendar), "Yesterday")
    XCTAssertTrue(NodeContextDate.text("2025-07-04", now: now, calendar: calendar).contains("2025"))
  }
}
