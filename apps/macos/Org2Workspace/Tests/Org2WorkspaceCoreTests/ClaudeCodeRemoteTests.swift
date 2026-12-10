import Foundation
import XCTest
@testable import Org2WorkspaceCore

/// Remote Claude Code over SSH: Avi asked (2026-12-08) for a Claude Code
/// destination on another Mac, so a phone paired to one host can message
/// Claude Code running on a different one.
final class ClaudeCodeRemoteTests: XCTestCase {
  func testRemoteAdapterIsAnSSHHarnessForClaudeCode() {
    XCTAssertEqual(AIChatDestinationAdapter.claudeRemote.runtime, .claude)
    XCTAssertEqual(AIChatMachineAgent.sshAdapter(for: .claude), .claudeRemote)
    XCTAssertEqual(AIChatMachineAgent.localAdapter(forSSH: .claudeRemote), .claudeLocal)

    let destination = AIChatDestinationConfiguration(
      name: "Claude Code · Avi-LF-MBA",
      mention: "claude-lf-mba",
      adapter: .claudeRemote,
      endpoint: "avi@avi-lf-mba.example.ts.net",
      workspaceRoot: "/Users/avi/avi.org"
    )
    XCTAssertTrue(destination.requiresEndpoint)
    XCTAssertFalse(destination.acceptsBearerToken)
    XCTAssertEqual(destination.harnessHostName, "avi-lf-mba")

    // On the machine it names, the destination runs the local CLI and keeps
    // its identity, so the conversation continues.
    let local = AIChatMachineAgent.runningLocally(destination, machineKeys: ["avi-lf-mba"])
    XCTAssertEqual(local.adapter, .claudeLocal)
    XCTAssertEqual(local.id, destination.id)
    XCTAssertEqual(local.mention, destination.mention)
  }

  func testRemoteArgumentsUsePlaceholdersResolvedOnTheRemoteHost() throws {
    let arguments = ClaudeCodeClient.arguments(
      sessionID: "session-1",
      model: "opus",
      reasoningEffort: "high",
      sandboxAccess: .workspaceWrite,
      systemPromptPath: ClaudeCodeClient.systemPromptFilePlaceholder,
      attachmentDirectoryPath: ClaudeCodeClient.attachmentDirectoryPlaceholder
    )
    XCTAssertTrue(arguments.contains("--append-system-prompt-file"))
    XCTAssertEqual(
      arguments[arguments.firstIndex(of: "--append-system-prompt-file")! + 1],
      ClaudeCodeClient.systemPromptFilePlaceholder
    )
    XCTAssertEqual(
      arguments[arguments.firstIndex(of: "--add-dir")! + 1],
      ClaudeCodeClient.attachmentDirectoryPlaceholder
    )
    XCTAssertTrue(arguments.contains("--resume"))
    // The remote bootstrap substitutes these exact placeholder strings.
    XCTAssertTrue(ClaudeCodeClient.managedRemotePythonBootstrap.contains(ClaudeCodeClient.systemPromptFilePlaceholder))
    XCTAssertTrue(ClaudeCodeClient.managedRemotePythonBootstrap.contains(ClaudeCodeClient.attachmentDirectoryPlaceholder))

    let ssh = try ClaudeCodeClient.managedRemoteSSHArguments(sshHost: "avi@100.69.207.49")
    XCTAssertEqual(Array(ssh.prefix(3)), ["-T", "-o", "BatchMode=yes"])
    XCTAssertTrue(ssh.contains("avi@100.69.207.49"))
    XCTAssertThrowsError(try ClaudeCodeClient.managedRemoteSSHArguments(sshHost: "-oProxyCommand=x"))
    XCTAssertThrowsError(try ClaudeCodeClient.managedRemoteSSHArguments(sshHost: "host; rm -rf /"))
  }

  func testRemoteTurnRunsClaudeInTheRemoteCorpusAndForwardsGuidance() async throws {
    try await assertRemoteTurnRunsClaude(launch: "direct")
  }

  /// On a Mac, Claude Code's login is in the Keychain, which an SSH session
  /// cannot read. The adapter then runs Claude Code as a launchd job in the
  /// logged-in desktop session and relays the turn, so no token is needed.
  func testRemoteTurnRunsClaudeInTheDesktopSessionWhenTheKeychainIsOutOfReach() async throws {
    let domain = "gui/\(getuid())"
    try XCTSkipUnless(Self.launchctl(["print", domain]).status == 0, "no desktop session on this machine")
    try await assertRemoteTurnRunsClaude(launch: "desktop")
    XCTAssertFalse(
      Self.launchctl(["print", domain]).output.contains("org.celorga.claude-remote."),
      "the one-off job is removed when the turn ends"
    )
  }

  private static func launchctl(_ arguments: [String]) -> (status: Int32, output: String) {
    let process = Process()
    let output = Pipe()
    process.executableURL = URL(fileURLWithPath: "/bin/launchctl")
    process.arguments = arguments
    process.standardOutput = output
    process.standardError = Pipe()
    do {
      try process.run()
    } catch {
      return (-1, "")
    }
    let data = output.fileHandleForReading.readDataToEndOfFile()
    process.waitUntilExit()
    return (process.terminationStatus, String(decoding: data, as: UTF8.self))
  }

  /// A fake `ssh` runs the remote command locally with a separate HOME whose
  /// `~/.local/bin/claude` is a fake Claude Code. This exercises the real
  /// remote command line, the Python adapter, and guidance forwarding.
  /// `launch` is the adapter's `CELORGA_CLAUDE_REMOTE_LAUNCH` mode.
  private func assertRemoteTurnRunsClaude(launch: String) async throws {
    let root = FileManager.default.temporaryDirectory
      .appendingPathComponent("celorga-claude-remote-\(UUID().uuidString)", isDirectory: true)
    let remoteHome = root.appendingPathComponent("home", isDirectory: true)
    let remoteBin = remoteHome.appendingPathComponent(".local/bin", isDirectory: true)
    let remoteCorpus = root.appendingPathComponent("remote-corpus", isDirectory: true)
    let localCorpus = root.appendingPathComponent("local-corpus", isDirectory: true)
    for directory in [remoteBin, remoteCorpus, localCorpus] {
      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }
    defer { try? FileManager.default.removeItem(at: root) }
    // The fake Claude Code logs under its HOME, which both launch modes pass on.
    let log = remoteHome.appendingPathComponent("claude.log")
    let sshLog = root.appendingPathComponent("ssh.log")

    let fakeSSH = root.appendingPathComponent("ssh")
    try """
    #!/bin/sh
    printf '%s\\n' "$@" > "$CELORGA_TEST_SSH_LOG"
    for last; do :; done
    HOME="$CELORGA_TEST_REMOTE_HOME" exec /bin/sh -c "$last"
    """.write(to: fakeSSH, atomically: true, encoding: .utf8)
    let fakeClaude = remoteBin.appendingPathComponent("claude")
    try """
    #!/bin/sh
    log="$HOME/claude.log"
    printf 'cwd=%s\\n' "$(pwd -P)" > "$log"
    while [ $# -gt 0 ]; do
      case "$1" in
        --append-system-prompt-file) printf 'context=%s\\n' "$(cat "$2")" >> "$log"; shift ;;
        --add-dir) printf 'attachment=%s\\n' "$(cat "$2"/notes.txt)" >> "$log"; shift ;;
        --resume) printf 'resume=%s\\n' "$2" >> "$log"; shift ;;
      esac
      shift
    done
    IFS= read -r first
    printf 'input=%s\\n' "$first" >> "$log"
    printf '%s\\n' '{"type":"system","subtype":"init","session_id":"remote-session"}'
    IFS= read -r second
    printf 'input=%s\\n' "$second" >> "$log"
    printf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"session_id":"remote-session","result":"Drafted on the Air"}'
    printf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"session_id":"remote-session","result":"Shortened it"}'
    cat > /dev/null
    """.write(to: fakeClaude, atomically: true, encoding: .utf8)
    for executable in [fakeSSH, fakeClaude] {
      try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: executable.path)
    }

    let threadID = UUID()
    let client = ClaudeCodeClient(
      executableURL: nil,
      sshExecutableURL: fakeSSH,
      environment: [
        "PATH": "/usr/bin:/bin",
        "CELORGA_TEST_SSH_LOG": sshLog.path,
        "CELORGA_TEST_REMOTE_HOME": remoteHome.path,
        "CELORGA_CLAUDE_REMOTE_LAUNCH": launch
      ]
    ) { _, _ in }

    async let turn = client.runTurn(
      openOrgThreadID: threadID,
      existingSessionID: "earlier-session",
      message: "Draft the note",
      systemPrompt: "Celorga context for the Air",
      attachments: [AIChatAttachment(fileName: "notes.txt", mimeType: "text/plain", data: Data("attached".utf8))],
      cwd: localCorpus,
      model: nil,
      sandboxAccess: .workspaceWrite,
      transport: .managedRemote(sshHost: "avi@avi-lf-mba", workspacePath: remoteCorpus.path)
    )
    let deadline = Date().addingTimeInterval(15)
    while await !client.canSteer(openOrgThreadID: threadID), Date() < deadline {
      try await Task.sleep(for: .milliseconds(20))
    }
    try await client.steer(openOrgThreadID: threadID, message: "Make it shorter")
    let result = try await turn

    XCTAssertEqual(result.sessionID, "remote-session")
    XCTAssertEqual(result.reply, "Drafted on the Air\n\nShortened it")
    let sshArguments = try String(contentsOf: sshLog, encoding: .utf8)
    XCTAssertTrue(sshArguments.contains("avi@avi-lf-mba\n"))

    let lines = try String(contentsOf: log, encoding: .utf8).split(separator: "\n").map(String.init)
    let resolvedCorpus = try XCTUnwrap(realpath(remoteCorpus.path, nil))
    defer { free(resolvedCorpus) }
    XCTAssertEqual(lines.first, "cwd=\(String(cString: resolvedCorpus))")
    XCTAssertTrue(lines.contains("context=Celorga context for the Air"))
    XCTAssertTrue(lines.contains("attachment=attached"))
    XCTAssertTrue(lines.contains("resume=earlier-session"))
    let inputs = lines.filter { $0.hasPrefix("input=") }
      .compactMap { try? JSONSerialization.jsonObject(with: Data($0.dropFirst("input=".count).utf8)) as? [String: Any] }
      .compactMap { ($0["message"] as? [String: Any])?["content"] as? String }
    XCTAssertEqual(inputs.count, 2)
    XCTAssertTrue(inputs[0].hasPrefix("Draft the note\n\nCelorga attached temporary local copies"))
    XCTAssertTrue(inputs[0].contains("/attachments/notes.txt"))
    XCTAssertEqual(inputs[1], "Make it shorter")
  }

  func testRemoteTurnNeedsTheCorpusPathOnThatMachine() async {
    let client = ClaudeCodeClient(executableURL: nil) { _, _ in }
    do {
      _ = try await client.runTurn(
        openOrgThreadID: UUID(),
        existingSessionID: nil,
        message: "hi",
        systemPrompt: "",
        attachments: [],
        cwd: FileManager.default.temporaryDirectory,
        model: nil,
        sandboxAccess: .readOnly,
        transport: .managedRemote(sshHost: "avi@avi-lf-mba", workspacePath: "  ")
      )
      XCTFail("a remote turn without a corpus path must not start")
    } catch ClaudeCodeError.missingRemoteWorkspace {
    } catch {
      XCTFail("unexpected error: \(error)")
    }
  }
}
