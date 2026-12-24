import Foundation
import XCTest
@testable import Org2WorkspaceCore

/// Measures what Celorga sends an agent on a representative turn so prompt
/// growth is caught. Sizes are in characters; run with `--filter
/// AIChatPromptBudgetTests` and read the `PROMPT-SIZE` lines to compare.
final class AIChatPromptBudgetTests: XCTestCase {
  /// A resumed local chat in a project, with one extra read-only corpus,
  /// short custom instructions, and a few attached corpus files.
  static func representativeContext() -> AIChatWorkspaceContext {
    let threadID = UUID(uuidString: "11111111-2222-4333-8444-555555555555")!
    let brief = (1...40).map {
      "- Launch checklist item \($0): confirm the fictional Example Co. rollout step and its owner."
    }.joined(separator: "\n")
    let project = WorkspaceProjectNote(
      id: "project-launch",
      title: "Example launch",
      color: "blue",
      file: "/tmp/example-corpus/projects/launch.org",
      relativePath: "projects/launch.org",
      revision: "sha256:0123456789abcdef",
      threadIDs: [threadID.uuidString.lowercased()],
      brief: brief,
      briefTruncated: false
    )
    return AIChatWorkspaceContext(
      localCorpusRoot: "/tmp/example-corpus",
      remoteCorpusRoot: nil,
      selectedSurface: "AI Chat",
      selectedLocation: nil,
      selectedEntrySource: nil,
      backlinks: nil,
      agenda: nil,
      searchQuery: "",
      searchResults: [],
      authorizedCorpora: [
        AIChatCorpusContext(name: "Example", kind: "personal", localRoot: "/tmp/example-corpus", isActive: true),
        AIChatCorpusContext(name: "Team", kind: "shared", localRoot: "/tmp/team-corpus", isActive: false)
      ],
      customInstructions: "Prefer concise answers and surface open TODOs.",
      projectContext: WorkspaceProjectContext.presentation(projects: [project], threadID: threadID),
      threadContinuation: AIChatThreadContinuation(
        id: threadID,
        title: "Launch planning",
        messages: [],
        org2References: ["projects/launch.org", "notes/rollout.org"]
      )
    )
  }

  struct Sizes {
    let standing: Int
    let turn: Int
    let claudeSystemPrompt: Int
    let codexFirstTurn: Int
    var openCodeTotal: Int { standing + turn }
  }

  static func measure() -> Sizes {
    let context = representativeContext()
    let snapshot = context.localAgentSystemPrompt(
      runtime: "opencode",
      runtimeTitle: "OpenCode",
      includesStandingInstructions: false
    )
    let turn = OpenCodeClient.turnPrompt(
      message: "What should I tackle next on the launch?",
      turnContext: snapshot
    )
    let claude = context.localAgentSystemPrompt(runtime: "claude", runtimeTitle: "Claude Code")
    let codex = CodexAppServerClient.developerInstructions(for: .clientWorkspaceTools)
      + context.codexSystemPrompt()
    // Hosted runners can have much longer machine names than a developer's
    // Mac. Measure a fixed long hostname so this budget is reproducible.
    func measuredCount(_ prompt: String) -> Int {
      prompt.replacingOccurrences(
        of: "User's Celorga machine: \(AIChatWorkspaceContext.clientMachineName)",
        with: "User's Celorga machine: example-workstation-with-a-long-hostname-for-prompt-budget-testing"
      ).count
    }
    return Sizes(
      standing: AIChatWorkspaceContext.localAgentStandingInstructions.count,
      turn: measuredCount(turn),
      claudeSystemPrompt: measuredCount(claude),
      codexFirstTurn: measuredCount(codex)
    )
  }

  func testRepresentativeTurnStaysWithinPromptBudget() {
    let sizes = Self.measure()
    print("PROMPT-SIZE standing=\(sizes.standing) turn=\(sizes.turn) opencode-total=\(sizes.openCodeTotal) claude-system=\(sizes.claudeSystemPrompt) codex-first-turn=\(sizes.codexFirstTurn)")
    // Budgets sit a little above the measured sizes. Raise one only for
    // instructions the agent cannot get from `celorga agent capabilities`
    // or by reading the corpus. The deliverables rule (keep outputs in the
    // corpus, use Celorga's exporters) added about 460 characters: agents
    // kept leaving files where the user's machine cannot reach them. The
    // choices-block rule and the corpus-relative citation example added about
    // 320: agents cannot discover chat-only rendering from the corpus.
    // The celorga:// link rule added about 390 and the new-file ID rule about
    // 110: agents sending links outside Celorga, and agent-written notes that
    // lacked a file ID until an ID sync ran, cannot learn either from the corpus.
    XCTAssertLessThanOrEqual(sizes.standing, 7_850, "standing instructions grew")
    XCTAssertLessThanOrEqual(sizes.turn, 4_100, "per-turn snapshot grew")
    XCTAssertLessThanOrEqual(sizes.openCodeTotal, 11_900)
    XCTAssertLessThanOrEqual(sizes.claudeSystemPrompt, 11_550)
    XCTAssertLessThanOrEqual(sizes.codexFirstTurn, 13_550)
  }
}
