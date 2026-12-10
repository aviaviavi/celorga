import Foundation
import XCTest
@testable import Org2WorkspaceCore

private actor CreateThreadRecorder {
  var messageIDs: [UUID] = []
  func record(_ messages: [AIChatMessage]) {
    messageIDs.append(messages.last(where: { $0.role == .user })!.id)
  }
}

/// `celorga thread create` queues an `org2:ai-chat-create-thread:v1` request;
/// the named host creates a separate chat and, with a prompt, starts its turn.
final class AIChatCreateThreadInboxTests: XCTestCase {
  @MainActor
  private func fixture() throws -> (WorkspaceStore, URL, UUID, CreateThreadRecorder) {
    let root = FileManager.default.temporaryDirectory
      .appendingPathComponent("celorga-create-thread-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    addTeardownBlock { try? FileManager.default.removeItem(at: root) }
    let suite = "CelorgaCreateThreadInboxTests.\(UUID().uuidString)"
    let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
    addTeardownBlock { defaults.removePersistentDomain(forName: suite) }
    let recorder = CreateThreadRecorder()
    let store = WorkspaceStore(
      defaults: defaults,
      aiChatTranscriptURL: root.appendingPathComponent(".org2/openclaw-chat.json"),
      codexSendHandlerForTesting: { messages, _, _ in
        await recorder.record(messages)
        return "CREATE_THREAD_OK"
      },
      legacyDefaultsDomains: []
    )
    store.setCorpusRoot(root, persistsDefault: false)
    let existing = store.createAIChatThread(runtime: .codex)
    return (store, root, existing, recorder)
  }

  private func writeCreate(
    root: URL, threadID: UUID, messageID: UUID, hostRef: String,
    content: String = "Reply CREATE_THREAD_OK only.", title: String? = nil,
    destinationID: String = AIChatDestinationConfiguration.localCodexID
  ) throws -> URL {
    let directory = root.appendingPathComponent(".org2/ai-chat-inbox")
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let file = directory.appendingPathComponent("\(messageID.uuidString.lowercased()).json")
    var object: [String: Any] = [
      "schema": "org2:ai-chat-create-thread:v1",
      "id": messageID.uuidString.lowercased(), "threadID": threadID.uuidString.lowercased(),
      "destinationID": destinationID, "hostRef": hostRef, "content": content,
      "createdAt": "2026-12-04T23:00:00Z", "authorLabel": "CLI test",
    ]
    if let title { object["title"] = title }
    try JSONSerialization.data(withJSONObject: object).write(to: file, options: .atomic)
    return file
  }

  @MainActor
  private func waitForReply(_ store: WorkspaceStore, threadID: UUID) async throws {
    let deadline = Date().addingTimeInterval(5)
    while Date() < deadline {
      if store.aiChatThreads.first(where: { $0.id == threadID })?.messages.contains(where: {
        $0.role == .assistant && $0.content == "CREATE_THREAD_OK"
      }) == true, !store.isAIChatThreadRunning(threadID) { return }
      try await Task.sleep(for: .milliseconds(10))
    }
    XCTFail("The new chat's first prompt did not finish: \(store.errorText ?? "")")
  }

  @MainActor
  func testCreateRequestMakesSeparateChatAndRunsFirstPromptOnce() async throws {
    let (store, root, existingID, recorder) = try fixture()
    store.selectAIChatThread(existingID)
    let threadID = UUID()
    let messageID = UUID()
    let file = try writeCreate(root: root, threadID: threadID, messageID: messageID,
                               hostRef: store.aiChatHostIdentity.ref, title: "Release check")
    await store.drainAIChatInbox()
    try await waitForReply(store, threadID: threadID)

    let thread = try XCTUnwrap(store.aiChatThreads.first(where: { $0.id == threadID }))
    XCTAssertEqual(thread.destinationID, AIChatDestinationConfiguration.localCodexID)
    XCTAssertEqual(thread.title, "Release check")
    XCTAssertFalse(thread.isSharedRoom)
    let prompt = try XCTUnwrap(thread.messages.first(where: { $0.id == messageID }))
    XCTAssertEqual(prompt.role, .user)
    XCTAssertEqual(prompt.provenance?.requestedByLabel, "CLI test")
    XCTAssertFalse(FileManager.default.fileExists(atPath: file.path))
    XCTAssertEqual(store.selectedAIChatThreadID, existingID, "creating a chat must not switch the open chat")
    XCTAssertTrue(store.aiChatThreads.first(where: { $0.id == existingID })?.messages.isEmpty ?? false,
                  "the existing chat must be untouched")

    // A replayed request finds the chat it made and never runs the prompt again.
    _ = try writeCreate(root: root, threadID: threadID, messageID: messageID,
                        hostRef: store.aiChatHostIdentity.ref, title: "Release check")
    await store.drainAIChatInbox()
    XCTAssertFalse(FileManager.default.fileExists(atPath: file.path))
    let calls = await recorder.messageIDs
    XCTAssertEqual(calls, [messageID])
    XCTAssertEqual(store.aiChatThreads.filter { $0.id == threadID }.count, 1)
  }

  /// On a server, a synced-transcript refresh during the durable save
  /// re-imports the new chat and files its not-yet-queued prompt as another
  /// host's work. The accepted prompt must still start (2026-12-09: three
  /// `thread create --host press-trial` chats stayed `sending` forever).
  @MainActor
  func testAcceptedPromptStartsEvenIfARefreshMarkedItForeign() async throws {
    let (store, root, _, recorder) = try fixture()
    let threadID = UUID()
    let messageID = UUID()
    _ = try writeCreate(root: root, threadID: threadID, messageID: messageID,
                        hostRef: store.aiChatHostIdentity.ref)
    store.aiChatForeignPendingMessageIDs.insert(messageID)
    await store.drainAIChatInbox()
    try await waitForReply(store, threadID: threadID)
    let calls = await recorder.messageIDs
    XCTAssertEqual(calls, [messageID])
  }

  @MainActor
  func testCreateRequestWithoutPromptOnlyCreatesTheChat() async throws {
    let (store, root, _, recorder) = try fixture()
    let threadID = UUID()
    let file = try writeCreate(root: root, threadID: threadID, messageID: UUID(),
                               hostRef: store.aiChatHostIdentity.ref, content: "")
    await store.drainAIChatInbox()
    let thread = try XCTUnwrap(store.aiChatThreads.first(where: { $0.id == threadID }))
    XCTAssertEqual(thread.title, "New Chat")
    XCTAssertTrue(thread.messages.isEmpty)
    XCTAssertFalse(FileManager.default.fileExists(atPath: file.path))
    let calls = await recorder.messageIDs
    XCTAssertTrue(calls.isEmpty)
  }

  @MainActor
  func testAnotherHostsCreateRequestIsLeftForThatHost() async throws {
    let (store, root, _, recorder) = try fixture()
    let threadID = UUID()
    let file = try writeCreate(root: root, threadID: threadID, messageID: UUID(), hostRef: "desktop-elsewhere")
    await store.drainAIChatInbox()
    XCTAssertNil(store.aiChatThreads.first(where: { $0.id == threadID }))
    XCTAssertTrue(FileManager.default.fileExists(atPath: file.path))
    XCTAssertNil(store.errorText)
    let calls = await recorder.messageIDs
    XCTAssertTrue(calls.isEmpty)
  }

  @MainActor
  func testUnavailableDestinationRetainsCreateRequest() async throws {
    let (store, root, _, _) = try fixture()
    let threadID = UUID()
    let file = try writeCreate(root: root, threadID: threadID, messageID: UUID(),
                               hostRef: store.aiChatHostIdentity.ref, destinationID: "missing-destination")
    await store.drainAIChatInbox()
    XCTAssertNil(store.aiChatThreads.first(where: { $0.id == threadID }))
    XCTAssertTrue(FileManager.default.fileExists(atPath: file.path))
    XCTAssertTrue(store.errorText?.contains("not enabled on this Mac") ?? false, store.errorText ?? "")
  }
}
