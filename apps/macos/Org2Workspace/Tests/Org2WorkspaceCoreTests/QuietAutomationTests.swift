import Foundation
import XCTest
@testable import Org2WorkspaceCore

/// An automation whose runs are quiet records each reply without an unread
/// count, a sound, or a push, and settles the run's chat. It notifies when a
/// run asks for the person or is blocked, and once per change in its health.
@MainActor
final class QuietAutomationTests: XCTestCase {
  func testPromptHeaderDeclaresTheQuietMode() {
    let prompt = { (header: String) in
      "ORG2_WORKFLOW_ID: nightly-import\n\(header)\nORG2_WORKFLOW_INPUTS: {}\n\nAutomation prompt:\nImport the records.\nORG2_WORKFLOW_NOTIFY: needs-me"
    }
    XCTAssertEqual(AutomationQuietRun.mode(inPrompt: prompt("ORG2_WORKFLOW_NOTIFY: on-change")), .onChange)
    XCTAssertEqual(AutomationQuietRun.mode(inPrompt: prompt("ORG2_WORKFLOW_NOTIFY: needs-me")), .needsMe)
    XCTAssertNil(AutomationQuietRun.mode(inPrompt: prompt("ORG2_WORKFLOW_NOTIFY: every-run")))
    XCTAssertNil(
      AutomationQuietRun.mode(inPrompt: prompt("ORG2_MODEL: example")),
      "text in the person's own instructions is not the header"
    )

    let automationPrompt = AIChatMessage(
      role: .user,
      content: prompt("ORG2_WORKFLOW_NOTIFY: on-change"),
      provenance: AIChatMessageProvenance(originClient: .automation)
    )
    XCTAssertEqual(AutomationQuietRun.mode(in: [automationPrompt]), .onChange)
    let typed = AIChatMessage(role: .user, content: prompt("ORG2_WORKFLOW_NOTIFY: on-change"))
    XCTAssertNil(AutomationQuietRun.mode(in: [typed]), "only an automation's own prompt makes a chat quiet")
  }

  func testNotifyRequestIsAWholeLineWithAReason() {
    XCTAssertEqual(AutomationQuietRun.notifyRequest(in: "Done.\nORG2_NOTIFY: a new lead appeared"), "a new lead appeared")
    XCTAssertEqual(AutomationQuietRun.notifyRequest(in: "  ORG2_NOTIFY:  needs a decision "), "needs a decision")
    XCTAssertNil(AutomationQuietRun.notifyRequest(in: "I would add `ORG2_NOTIFY: reason` if needed."))
    XCTAssertNil(AutomationQuietRun.notifyRequest(in: "ORG2_NOTIFY:"))
    XCTAssertNil(AutomationQuietRun.notifyRequest(in: "All quiet."))
  }

  func testWorkflowListDecodesNotifySettings() throws {
    let json = """
    {"id":"nightly-import","version":"1.0.0","title":"Nightly import","description":"","state":"active",
     "instructions":"Import.","riskClass":"local-draft","capabilities":[],"inputs":[],"triggers":[],
     "file":"/tmp/nightly-import.org","legacyLocation":false,"createdAt":"2026-10-01T00:00:00Z","updatedAt":"2026-10-01T00:00:00Z"%@}
    """
    let decode = { (extra: String) in
      try JSONDecoder().decode(
        AgentWorkflowItem.self,
        from: Data(String(format: json, extra).utf8)
      )
    }
    XCTAssertEqual(try decode("").notifyMode, .everyRun, "a workflow without notify notifies for every run")
    let quiet = try decode(#","notify":{"mode":"on-change","consecutiveFailures":5,"recovered":true,"tellMeWhen":"a new lead appears"}"#)
    XCTAssertEqual(quiet.notifyMode, .onChange)
    XCTAssertEqual(quiet.notify?.consecutiveFailures, 5)
    XCTAssertEqual(quiet.notify?.recovered, true)
    XCTAssertNil(quiet.notify?.window)
    XCTAssertEqual(try decode(#","notify":{"mode":"a-later-mode"}"#).notifyMode, .everyRun)
  }

  func testEveryRunAutomationNotifiesForItsReply() async throws {
    let result = try await runScheduledAutomation(notify: nil, reply: "Local summary ready.")
    XCTAssertFalse(result.thread.isSettled)
    XCTAssertEqual(result.thread.unreadMessageCount, 1)
    XCTAssertEqual(result.soundCount, 1)
    XCTAssertEqual(result.pushedMessageCount, 1)
    XCTAssertEqual(result.runStatus, "completed")
  }

  func testQuietRunSettlesAsReadWithoutSoundOrPush() async throws {
    for mode in ["on-change", "needs-me"] {
      let result = try await runScheduledAutomation(
        notify: mode,
        reply: "Local summary ready.",
        verifiesCommit: true
      )
      XCTAssertTrue(result.thread.isSettled, mode)
      XCTAssertEqual(result.thread.unreadMessageCount, 0, mode)
      XCTAssertEqual(result.unreadTotal, 0, mode)
      XCTAssertEqual(result.soundCount, 0, mode)
      XCTAssertEqual(result.pushedMessageCount, 0, mode)
      XCTAssertEqual(result.runStatus, "completed", "\(mode): a quiet run is still recorded")
      XCTAssertEqual(result.thread.messages.last(where: { $0.role == .assistant })?.content, "Local summary ready.")
      XCTAssertEqual(result.actionableAutomationThreadCount, 0, mode)
    }
  }

  func testQuietRunThatFailsStaysSilent() async throws {
    let result = try await runScheduledAutomation(
      notify: "on-change",
      reply: "The source was unreachable.\nORG2_RUN_OUTCOME: failed",
      expectedStatus: "failed"
    )
    XCTAssertTrue(result.thread.isSettled)
    XCTAssertEqual(result.thread.unreadMessageCount, 0)
    XCTAssertEqual(result.soundCount, 0)
    XCTAssertEqual(result.pushedMessageCount, 0)
  }

  func testQuietRunThatAsksForThePersonNotifiesAsUsual() async throws {
    let result = try await runScheduledAutomation(
      notify: "on-change",
      reply: "Found one new lead.\nORG2_NOTIFY: a new lead appeared"
    )
    XCTAssertFalse(result.thread.isSettled)
    XCTAssertEqual(result.thread.unreadMessageCount, 1)
    XCTAssertEqual(result.soundCount, 1)
    XCTAssertEqual(result.pushedMessageCount, 1)
    XCTAssertEqual(result.runStatus, "completed")
  }

  func testBlockedQuietRunReopensItsChatAndNotifies() async throws {
    let result = try await runScheduledAutomation(
      notify: "needs-me",
      reply: "I need the account name before I can continue.",
      blocksRun: true,
      expectedStatus: "blocked"
    )
    XCTAssertFalse(result.thread.isSettled, "a run blocked on the person interrupts in every mode")
    XCTAssertEqual(result.thread.unreadMessageCount, 1)
    XCTAssertEqual(result.soundCount, 1)
    XCTAssertEqual(result.pushedMessageCount, 1)
  }

  func testQuietRunWhoseTurnFailsSettlesItsChat() async throws {
    let result = try await runScheduledAutomation(
      notify: "on-change",
      reply: "",
      sendFailure: "The destination refused the connection.",
      expectedStatus: "failed"
    )
    XCTAssertTrue(result.thread.isSettled, "the failure is reported through the automation's health")
    XCTAssertEqual(result.thread.unreadMessageCount, 0)
    XCTAssertEqual(result.soundCount, 0)
    XCTAssertEqual(result.pushedMessageCount, 0)
  }

  func testHealthChangeIsAnnouncedOnceInTheHealthChat() async throws {
    let fixture = try Fixture(name: "quiet-automation-health")
    defer { fixture.cleanUp() }
    let cli = fixture.cli
    let root = fixture.root
    _ = try await cli.run([
      "workflow", "create", "record-import",
      "--title", "Record import",
      "--prompt", "Import the records.",
      "--destination-ref", AIChatDestinationConfiguration.openClawID,
      "--state", "draft",
      "--notify", "on-change",
      "--dir", root.path, "--json"
    ])
    for _ in 0..<3 {
      let prepared: AgentWorkflowRunPayload = try await cli.runJSON([
        "workflow", "run", "record-import", "--dir", root.path, "--json"
      ])
      let runID = try XCTUnwrap(prepared.run?.id)
      _ = try await cli.run(["run", "start", runID, "--dir", root.path, "--json"])
      _ = try await cli.run([
        "run", "fail", runID, "--reason", "The source rejected the import credentials.",
        "--dir", root.path, "--json"
      ])
    }
    let store = WorkspaceStore(
      cli: cli,
      defaults: fixture.defaults,
      aiChatTranscriptURL: root.appendingPathComponent("chats.json"),
      aiChatSendHandler: { _, _, _, _ in "unused" },
      legacyDefaultsDomains: []
    )
    store.setCorpusRoot(root, persistsDefault: false)
    var soundCount = 0
    store.aiChatIncomingMessageSoundPlayer = { soundCount += 1 }
    var pushed: [String] = []
    store.aiChatIncomingMessageHandler = { thread, messages in
      pushed.append(contentsOf: messages.map { "\(thread.title)|\($0.content)" })
    }
    store.selectedSurface = .agenda
    store.setAutomationSchedulerActive(true, checkIntervalNanoseconds: 60_000_000_000)
    defer { store.setAutomationSchedulerActive(false) }

    await store.checkAgentAutomationHealth(force: true)

    let health = try XCTUnwrap(store.agentWorkflowHealth(for: "record-import"))
    XCTAssertEqual(health.state, "failing")
    XCTAssertEqual(health.reason, "3 runs in a row failed")
    let chat = try XCTUnwrap(store.aiChatThreads.first(where: { $0.title == "Automation health: Record import" }))
    XCTAssertFalse(WorkspaceStore.isAutomationAIChatThreadTitle(chat.title), "the health chat is not swept up with run chats")
    XCTAssertEqual(chat.messages.count, 1)
    XCTAssertEqual(chat.messages.first?.role, .assistant)
    XCTAssertTrue(chat.messages.first?.content.hasPrefix("*Record import is failing.* 3 runs in a row failed.") == true)
    XCTAssertTrue(chat.messages.first?.content.contains("The source rejected the import credentials.") == true)
    XCTAssertEqual(chat.unreadMessageCount, 1)
    XCTAssertEqual(soundCount, 1)
    XCTAssertEqual(pushed.count, 1)

    // The announcement is recorded, so later checks and a fresh process stay silent.
    await store.checkAgentAutomationHealth(force: true)
    XCTAssertEqual(store.aiChatThreads.first(where: { $0.id == chat.id })?.messages.count, 1)
    XCTAssertEqual(soundCount, 1)
    let report: AgentWorkflowHealthPayload = try await cli.runJSON([
      "workflow", "health", "--dir", root.path, "--json"
    ])
    XCTAssertTrue(report.notices.isEmpty)

    // A settled health chat is reopened for the next change, not replaced.
    store.settleAIChatThread(chat.id)
    _ = try await cli.run(["workflow", "notify", "record-import", "--recovered", "on", "--dir", root.path, "--json"])
    for _ in 0..<3 {
      let prepared: AgentWorkflowRunPayload = try await cli.runJSON([
        "workflow", "run", "record-import", "--dir", root.path, "--json"
      ])
      let runID = try XCTUnwrap(prepared.run?.id)
      _ = try await cli.run(["run", "start", runID, "--dir", root.path, "--json"])
      _ = try await cli.run(["run", "complete", runID, "--summary", "Imported.", "--dir", root.path, "--json"])
    }
    await store.checkAgentAutomationHealth(force: true)
    let reopened = try XCTUnwrap(store.aiChatThreads.first(where: { $0.id == chat.id }))
    XCTAssertFalse(reopened.isSettled)
    XCTAssertEqual(reopened.messages.count, 2)
    XCTAssertTrue(reopened.messages.last?.content.hasPrefix("*Record import is healthy again.*") == true)
    XCTAssertEqual(store.aiChatThreads.filter { $0.title == "Automation health: Record import" }.count, 1)
    XCTAssertEqual(soundCount, 2)
  }

  func testHealthNoticesWaitForTheAutomationHost() async throws {
    let fixture = try Fixture(name: "quiet-automation-other-host")
    defer { fixture.cleanUp() }
    let cli = fixture.cli
    let root = fixture.root
    try Data(#"{"automationHostRef":"another-host"}"#.utf8)
      .write(to: root.appendingPathComponent("celorga.json"))
    _ = try await cli.run([
      "workflow", "create", "record-import", "--title", "Record import", "--prompt", "Import the records.",
      "--destination-ref", AIChatDestinationConfiguration.openClawID, "--state", "draft", "--notify", "on-change",
      "--dir", root.path, "--json"
    ])
    for _ in 0..<3 {
      let prepared: AgentWorkflowRunPayload = try await cli.runJSON([
        "workflow", "run", "record-import", "--dir", root.path, "--json"
      ])
      let runID = try XCTUnwrap(prepared.run?.id)
      _ = try await cli.run(["run", "start", runID, "--dir", root.path, "--json"])
      _ = try await cli.run(["run", "fail", runID, "--reason", "Unreachable.", "--dir", root.path, "--json"])
    }
    let store = WorkspaceStore(
      cli: cli,
      defaults: fixture.defaults,
      aiChatTranscriptURL: root.appendingPathComponent("chats.json"),
      aiChatSendHandler: { _, _, _, _ in "unused" },
      legacyDefaultsDomains: []
    )
    store.setCorpusRoot(root, persistsDefault: false)
    store.setAutomationSchedulerActive(true, checkIntervalNanoseconds: 60_000_000_000)
    defer { store.setAutomationSchedulerActive(false) }

    await store.checkAgentAutomationHealth(force: true)

    XCTAssertEqual(store.agentWorkflowHealth(for: "record-import")?.state, "failing", "every host shows the health")
    XCTAssertFalse(store.aiChatThreads.contains(where: { $0.title.hasPrefix("Automation health:") }))
    let report: AgentWorkflowHealthPayload = try await cli.runJSON([
      "workflow", "health", "--dir", root.path, "--json"
    ])
    XCTAssertEqual(report.notices.count, 1, "the notice stays pending for the host that owns automations")
  }

  // MARK: - Helpers

  private struct Fixture {
    let root: URL
    let defaults: UserDefaults
    let suiteName: String
    let cli: Org2CLI

    init(name: String) throws {
      root = FileManager.default.temporaryDirectory
        .appendingPathComponent("\(name)-\(UUID().uuidString)", isDirectory: true)
      try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
      suiteName = "QuietAutomationTests.\(UUID().uuidString)"
      defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
      cli = try Org2CLI(repoRoot: Org2CLI.defaultRepoRoot())
    }

    func cleanUp() {
      defaults.removePersistentDomain(forName: suiteName)
      try? FileManager.default.removeItem(at: root)
    }
  }

  private struct RunResult {
    let thread: AIChatThread
    let runStatus: String
    let soundCount: Int
    let pushedMessageCount: Int
    let unreadTotal: Int
    let actionableAutomationThreadCount: Int
  }

  /// Dispatches one scheduled occurrence through the automation scheduler and
  /// waits for its run to reach `expectedStatus`.
  private func runScheduledAutomation(
    notify: String?,
    reply: String,
    blocksRun: Bool = false,
    sendFailure: String? = nil,
    expectedStatus: String = "completed",
    verifiesCommit: Bool = false
  ) async throws -> RunResult {
    let fixture = try Fixture(name: "quiet-automation-run")
    defer { fixture.cleanUp() }
    let cli = fixture.cli
    let root = fixture.root
    var createArguments = [
      "workflow", "create", "nightly-import",
      "--title", "Nightly import",
      "--prompt", "Import last night's records.",
      "--destination-ref", AIChatDestinationConfiguration.openClawID,
      "--schedule", "0 9 * * 1",
      "--timezone", "America/Los_Angeles",
      "--now", "2099-08-30T15:58:00Z",
      "--dir", root.path, "--json"
    ]
    if let notify { createArguments += ["--notify", notify] }
    _ = try await cli.run(createArguments)
    let store = WorkspaceStore(
      cli: cli,
      defaults: fixture.defaults,
      aiChatTranscriptURL: root.appendingPathComponent("chats.json"),
      aiChatSendHandler: { messages, _, _, _ in
        let prompt = messages.last(where: { $0.role == .user })?.content ?? ""
        if blocksRun,
           let line = prompt.components(separatedBy: .newlines).first(where: { $0.hasPrefix("ORG2_WORKFLOW_RUN_ID: ") }) {
          let runID = String(line.dropFirst("ORG2_WORKFLOW_RUN_ID: ".count))
          _ = try await cli.run([
            "run", "block", runID, "--reason", "Which account should this import use?",
            "--dir", root.path, "--json"
          ])
        }
        if let sendFailure {
          throw NSError(domain: "QuietAutomationTests", code: 1, userInfo: [NSLocalizedDescriptionKey: sendFailure])
        }
        return reply
      },
      legacyDefaultsDomains: []
    )
    store.setCorpusRoot(root, persistsDefault: false)
    var soundCount = 0
    store.aiChatIncomingMessageSoundPlayer = { soundCount += 1 }
    var pushedMessageCount = 0
    store.aiChatIncomingMessageHandler = { _, messages in pushedMessageCount += messages.count }
    store.selectedSurface = .agenda
    store.setAutomationSchedulerActive(true, checkIntervalNanoseconds: 60_000_000_000)
    defer { store.setAutomationSchedulerActive(false) }
    let dueAt = try XCTUnwrap(ISO8601DateFormatter().date(from: "2099-08-31T16:00:30Z"))
    await store.checkDueAgentAutomations(now: dueAt)
    // Wait until the run reached its status and the reply's bookkeeping finished.
    let timeout = Date().addingTimeInterval(15)
    while Date() < timeout {
      let replied = sendFailure != nil || store.aiChatThreads.contains(where: { thread in
        thread.title == "Automation: Nightly import" && thread.messages.contains(where: { $0.role == .assistant })
      })
      if replied,
         store.automationRunIDsByThreadID.isEmpty,
         store.quietedAutomationReplyThreadIDs.isEmpty,
         store.agentRuns.contains(where: { $0.workflowId == "nightly-import" && $0.status == expectedStatus }) {
        break
      }
      await store.refreshAgentRuns()
      try await Task.sleep(for: .milliseconds(25))
    }
    let run = try XCTUnwrap(store.agentRuns.first(where: { $0.workflowId == "nightly-import" }))
    let thread = try XCTUnwrap(store.aiChatThreads.first(where: { $0.title == "Automation: Nightly import" }))
    if verifiesCommit {
      // What this host commits is what every other host and the phone sync.
      try await store.waitForAIChatTranscriptPersistenceForTesting()
      let restored = WorkspaceStore(
        cli: cli,
        defaults: fixture.defaults,
        aiChatTranscriptURL: root.appendingPathComponent("chats.json"),
        legacyDefaultsDomains: []
      )
      await restored.waitForAIChatTranscriptLoadForTesting()
      let committed = try XCTUnwrap(restored.aiChatThreads.first(where: { $0.id == thread.id }))
      XCTAssertTrue(committed.isSettled, "the reply is committed already settled")
      XCTAssertEqual(committed.unreadMessageCount, 0)
    }
    return RunResult(
      thread: thread,
      runStatus: run.status,
      soundCount: soundCount,
      pushedMessageCount: pushedMessageCount,
      unreadTotal: store.aiChatUnreadMessageCount,
      actionableAutomationThreadCount: store.actionableAutomationAIChatThreadCount
    )
  }
}
