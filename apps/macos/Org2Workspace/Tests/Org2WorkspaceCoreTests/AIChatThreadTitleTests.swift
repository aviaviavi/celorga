import Foundation
import XCTest
@testable import Org2WorkspaceCore

final class AIChatThreadTitleTests: XCTestCase {
  func testInstantTitleNamesTheSubjectInReadableWords() {
    let expected = [
      "i want you to evaluate my chess.com games again\n\nkeep in mind that i play bullet for fun":
        "Evaluate my chess.com games",
      "Okay, so, um, you know, I had a thought. Can you like schedule a nightly backup of the photo library?":
        "Schedule a nightly backup of the photo library",
      "do i have any chicken soup recipes in my notes":
        "Any chicken soup recipes in my notes",
      "https://example.com/pull/12 approve the staging deploys for this":
        "Approve the staging deploys",
      "@codex please update our billing address in both portals to:\n1 Main St":
        "Update our billing address in both portals",
      "god damn it. Okay. I'm annoyed because I wasn't recording. The harbor map export is broken again.":
        "The harbor map export is broken",
    ]
    for (message, title) in expected {
      XCTAssertEqual(AIChatHeuristicTitle.title(from: message), title)
    }
  }

  func testInstantTitleHandlesContextShortAndLongMessages() {
    let context = AIChatContextPresentation.automaticContext(
      kind: "file", title: "Sailing", reference: "~/corpus/notes/sailing.org:1", prompt: "Long hidden instructions."
    )
    XCTAssertEqual(AIChatHeuristicTitle.title(from: context), "Sailing")
    XCTAssertEqual(AIChatHeuristicTitle.title(from: context + "\n\nplan the harbor lesson"), "Plan the harbor lesson")
    XCTAssertEqual(AIChatHeuristicTitle.title(from: "ok"), "")
    let long = AIChatHeuristicTitle.title(from: String(repeating: "alpha bravo charlie ", count: 400))
    XCTAssertLessThanOrEqual(long.count, AIChatHeuristicTitle.maximumLength)
    XCTAssertFalse(long.hasSuffix("char"))
  }

  func testAgentTitleIsReadOnlyFromTheLastLine() {
    let named = AIChatAgentTitle.extract(from: "Here is the plan.\n\nORG2_THREAD_TITLE: Tahoe trip lodging\n")
    XCTAssertEqual(named.reply, "Here is the plan.")
    XCTAssertEqual(named.title, "Tahoe trip lodging")
    XCTAssertEqual(AIChatAgentTitle.extract(from: "Done.\n=ORG2_THREAD_TITLE: Harbor map=").title, "Harbor map")

    let quoted = "The line =ORG2_THREAD_TITLE: X= names a chat.\nThat is all."
    XCTAssertEqual(AIChatAgentTitle.extract(from: quoted).reply, quoted)
    XCTAssertNil(AIChatAgentTitle.extract(from: quoted).title)
    XCTAssertNil(AIChatAgentTitle.extract(from: "ORG2_THREAD_TITLE: Only this").title)
  }

  func testStreamingReplyHidesAPartialTitleLine() {
    XCTAssertEqual(AIChatAgentTitle.hidingLine(in: "Done.\nORG2_THREAD_TI"), "Done.\n")
    XCTAssertEqual(AIChatAgentTitle.hidingLine(in: "Done.\n=ORG2_THREAD_TITLE: Harbor"), "Done.\n")
    let mention = "ORG2_THREAD_TITLE: is explained here.\nMore."
    XCTAssertEqual(AIChatAgentTitle.hidingLine(in: mention), mention)
  }

  func testOnlyAutomaticTitlesAreReplaceable() {
    let messages = [AIChatMessage(role: .user, content: "can you fix the alignment of the cursor with the tag above it")]
    func thread(_ title: String) -> AIChatThread { AIChatThread(title: title, sessionKey: "test", messages: messages) }
    XCTAssertTrue(WorkspaceStore.hasAutomaticAIChatThreadTitle(thread("New Chat")))
    XCTAssertTrue(WorkspaceStore.hasAutomaticAIChatThreadTitle(thread(AIChatHeuristicTitle.title(from: messages[0].content))))
    // A chat named by the previous rule.
    XCTAssertTrue(WorkspaceStore.hasAutomaticAIChatThreadTitle(thread("Fix alignment cursor tag above")))
    XCTAssertFalse(WorkspaceStore.hasAutomaticAIChatThreadTitle(thread("Cursor bug")))
  }

  @MainActor
  func testFirstReplyRenamesTheChatAndDropsTheLine() async throws {
    let root = FileManager.default.temporaryDirectory
      .appendingPathComponent("celorga-agent-title-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }
    let store = try WorkspaceStore(
      cli: Org2CLI(repoRoot: Org2CLI.defaultRepoRoot()),
      aiChatTranscriptURL: root.appendingPathComponent("chat.json")
    )
    store.createAIChatThread(runtime: .openClaw)
    let threadID = try XCTUnwrap(store.selectedAIChatThreadID)
    let first = AIChatMessage(role: .user, content: "okay so where were we with the lake house thing")
    store.updateAIChatThread(threadID, messages: [first])
    let provisional = try XCTUnwrap(store.aiChatThreads.first { $0.id == threadID })
    XCTAssertTrue(store.aiChatThreadContinuation(for: provisional).requestsTitle)

    _ = store.insertAIChatReply(
      "Two options are open.\n\nORG2_THREAD_TITLE: Lake house rental dates",
      after: first.id, in: threadID, changeSummary: nil
    )
    let named = try XCTUnwrap(store.aiChatThreads.first { $0.id == threadID })
    XCTAssertEqual(named.title, "Lake house rental dates")
    XCTAssertEqual(named.messages.last?.content, "Two options are open.")
    XCTAssertFalse(store.aiChatThreadContinuation(for: named).requestsTitle)

    // Later replies never rename it again.
    let second = AIChatMessage(role: .user, content: "book the first one")
    store.updateAIChatThread(threadID, messages: named.messages + [second])
    _ = store.insertAIChatReply(
      "Booked.\nORG2_THREAD_TITLE: Something else", after: second.id, in: threadID, changeSummary: nil
    )
    let kept = try XCTUnwrap(store.aiChatThreads.first { $0.id == threadID })
    XCTAssertEqual(kept.title, "Lake house rental dates")
    XCTAssertEqual(kept.messages.last?.content, "Booked.")
  }
}
