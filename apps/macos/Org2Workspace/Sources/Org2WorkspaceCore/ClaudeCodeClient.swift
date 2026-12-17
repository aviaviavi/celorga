import Foundation
import os

public enum ClaudeCodeError: LocalizedError, Sendable {
  case executableNotFound
  case invalidSSHHost
  case missingRemoteWorkspace
  case launchFailed(String)
  case invalidResponse(String)
  case turnFailed(String)
  case interrupted

  public var errorDescription: String? {
    switch self {
    case .executableNotFound:
      "Claude Code was not found. Install Claude Code, then sign in with `claude auth login`."
    case .invalidSSHHost:
      "Remote Claude Code needs a valid SSH host or ~/.ssh/config alias."
    case .missingRemoteWorkspace:
      "Remote Claude Code needs the Celorga corpus path on that machine."
    case .launchFailed(let detail):
      "Could not start Claude Code: \(detail)"
    case .invalidResponse(let detail):
      "Claude Code returned an invalid response: \(detail)"
    case .turnFailed(let detail):
      "Claude Code turn failed: \(detail)"
    case .interrupted:
      "Claude Code was stopped."
    }
  }
}

/// Where a Claude Code turn runs: on this Mac, or on another machine over SSH,
/// in that machine's checkout of the corpus.
public enum ClaudeCodeTransport: Equatable, Sendable {
  case local
  case managedRemote(sshHost: String, workspacePath: String)
}

public enum ClaudeCodeEvent: Sendable {
  case sessionStarted(sessionID: String)
  case textDelta(String)
  case activity(id: String, title: String, status: AIChatRunActivity.Status)
  case warning(String)
}

public struct ClaudeCodeTurnResult: Equatable, Sendable {
  public let sessionID: String
  public let reply: String

  public init(sessionID: String, reply: String) {
    self.sessionID = sessionID
    self.reply = reply
  }
}

struct ClaudeCodeStreamResult: Equatable, Sendable {
  var sessionID: String?
  var reply = ""
  var errors: [String] = []
  var succeeded = false
  /// How many `result` events the stream reported, one per user message.
  var resultCount = 0
  /// The `result` text of a result event marked `is_error`. A usage limit
  /// arrives this way ("Claude AI usage limit reached|…") with no `errors`.
  var errorResult: String?
  /// Set when a `rate_limit_event` reported the request as rejected.
  var rateLimitRejected = false
  var rateLimitResetsAt: Date?

  /// The failure for an unsuccessful turn, typed as a usage limit when the
  /// stream or its text says so.
  func failure(stderr: String, status: Int32, now: Date = Date()) -> Error {
    let detail = [errors.joined(separator: "\n"), errorResult ?? "", stderr]
      .first(where: { !$0.isEmpty }) ?? "Claude Code exited with status \(status)."
    let wrapped = ClaudeCodeError.turnFailed(detail)
    let classified = AIChatUsageLimitClassifier.classify(detail, now: now)
    if rateLimitRejected || classified != nil {
      return AIChatUsageLimitError(AIChatUsageLimit(
        resetsAt: rateLimitResetsAt ?? classified?.resetsAt,
        detail: wrapped.localizedDescription
      ))
    }
    return wrapped
  }
}

struct ClaudeCodeStreamDecoder: Sendable {
  private(set) var result = ClaudeCodeStreamResult()

  mutating func consume(
    _ line: String,
    eventHandler: @Sendable (ClaudeCodeEvent) async -> Void
  ) async {
    guard let data = line.data(using: .utf8),
          let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else { return }

    if let sessionID = object["session_id"] as? String, !sessionID.isEmpty {
      if result.sessionID == nil {
        await eventHandler(.sessionStarted(sessionID: sessionID))
      }
      result.sessionID = sessionID
    }

    switch object["type"] as? String {
    case "stream_event":
      guard let event = object["event"] as? [String: Any],
            let eventType = event["type"] as? String
      else { return }
      switch eventType {
      case "content_block_delta":
        guard let delta = event["delta"] as? [String: Any],
              delta["type"] as? String == "text_delta",
              let text = delta["text"] as? String,
              !text.isEmpty
        else { return }
        await eventHandler(.textDelta(text))
      case "content_block_start":
        guard let block = event["content_block"] as? [String: Any],
              block["type"] as? String == "tool_use",
              let name = block["name"] as? String
        else { return }
        let id = block["id"] as? String ?? UUID().uuidString.lowercased()
        await eventHandler(.activity(
          id: id,
          title: Self.activityTitle(for: name),
          status: .running
        ))
      default:
        break
      }
    case "system":
      if object["subtype"] as? String == "permission_denied",
         let message = object["message"] as? String {
        await eventHandler(.warning(message))
      }
    case "result":
      // Guidance sent while a turn runs can arrive as its own result. The
      // turn succeeds only when every result did, and its reply keeps each
      // result's text in order.
      let resultSucceeded = object["subtype"] as? String == "success"
        && (object["is_error"] as? Bool != true)
      result.succeeded = (result.resultCount == 0 || result.succeeded) && resultSucceeded
      result.resultCount += 1
      if let reply = object["result"] as? String {
        let trimmed = reply.trimmingCharacters(in: .whitespacesAndNewlines)
        if result.reply.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
          result.reply = reply
        } else if !trimmed.isEmpty {
          result.reply += "\n\n" + reply
        }
        if object["is_error"] as? Bool == true {
          result.errorResult = trimmed
        }
      }
      if let errors = object["errors"] as? [String] {
        result.errors.append(contentsOf: errors)
      }
    case "rate_limit_event":
      guard let info = object["rate_limit_info"] as? [String: Any],
            info["status"] as? String == "rejected"
      else { return }
      result.rateLimitRejected = true
      if let resetsAt = (info["resetsAt"] as? NSNumber)?.doubleValue, resetsAt > 0 {
        result.rateLimitResetsAt = Date(
          timeIntervalSince1970: resetsAt >= 1e12 ? resetsAt / 1_000 : resetsAt
        )
      }
    default:
      break
    }
  }

  nonisolated private static func activityTitle(for tool: String) -> String {
    switch tool {
    case "Read": "Reading"
    case "Glob", "Grep": "Searching"
    case "Edit", "Write", "NotebookEdit": "Editing"
    case "Bash": "Running command"
    case "WebFetch", "WebSearch": "Browsing"
    case "Task", "Agent": "Delegating"
    default: "Using \(tool)"
    }
  }
}

public actor ClaudeCodeClient {
  public typealias EventHandler = @Sendable (UUID, ClaudeCodeEvent) async -> Void

  private let executableURL: URL?
  private let sshExecutableURL: URL
  private let environment: [String: String]
  private let eventHandler: EventHandler
  private var activeProcesses: [UUID: Process] = [:]
  private var activeInputs: [UUID: ActiveInput] = [:]
  /// How long the input stays open after a result while guidance is still
  /// unanswered and Claude Code is silent. Closing stdin never cancels work:
  /// Claude Code finishes what it already received, then exits.
  private let pendingGuidanceIdleTimeout: Duration
  /// How long Claude Code may keep running after it answered every message
  /// and its input closed. Past that it is waiting on something it started
  /// (for example a background server) rather than on this turn, so the turn
  /// ends with the answer it already gave instead of hanging indefinitely.
  private let lingeringExitGrace: Duration
  /// The stream decoded so far for each turn, keyed by input token, so a
  /// turn whose output pipe stays open can still finish with its answer.
  private var latestResults: [UUID: ClaudeCodeStreamResult] = [:]
  private var finishedOutputTokens: Set<UUID> = []
  /// Turns ended after answering because Claude Code lingered.
  private var settledTurnTokens: Set<UUID> = []
  /// Chats whose running turn can take guidance now, readable without an
  /// actor hop so the chat can hide Steer Now once guidance cannot land.
  private nonisolated let guidanceThreadIDs = OSAllocatedUnfairLock<Set<UUID>>(initialState: [])

  private struct ActiveInput {
    let token: UUID
    let handle: FileHandle
    /// User messages written whose `result` has not arrived yet.
    var unansweredMessages = 1
    var lastOutputAt = ContinuousClock.now
  }

  public init(
    executableURL: URL? = ClaudeCodeClient.resolveExecutableURL(),
    sshExecutableURL: URL = URL(fileURLWithPath: "/usr/bin/ssh"),
    environment: [String: String] = ProcessInfo.processInfo.environment,
    pendingGuidanceIdleTimeout: Duration = .seconds(30),
    lingeringExitGrace: Duration = .seconds(10),
    eventHandler: @escaping EventHandler
  ) {
    self.executableURL = executableURL
    self.sshExecutableURL = sshExecutableURL
    self.environment = environment
    self.pendingGuidanceIdleTimeout = pendingGuidanceIdleTimeout
    self.lingeringExitGrace = lingeringExitGrace
    self.eventHandler = eventHandler
  }

  nonisolated public static func resolveExecutableURL(
    environment: [String: String] = ProcessInfo.processInfo.environment,
    fileManager: FileManager = .default
  ) -> URL? {
    LocalAgentExecutableLocator.resolve(
      executableName: "claude",
      configuredKey: "ORG2_CLAUDE_EXECUTABLE",
      environment: environment,
      fileManager: fileManager
    )
  }

  /// Claude Code's `--effort` levels, lowest to highest. A chat that leaves
  /// effort unset passes no flag, so Claude Code uses its own default and
  /// older releases without the flag keep working.
  nonisolated public static let reasoningOptions = [
    AIChatReasoningOption(id: "low", label: "Low"),
    AIChatReasoningOption(id: "medium", label: "Medium"),
    AIChatReasoningOption(id: "high", label: "High"),
    AIChatReasoningOption(id: "xhigh", label: "Extra High"),
    AIChatReasoningOption(id: "max", label: "Max")
  ]

  /// The aliases offered when Claude Code cannot report its own model list,
  /// for example when it is missing or predates the `models` field.
  nonisolated public static let fallbackModelOptions = [
    AIChatModelOption(id: "sonnet", label: "Sonnet"),
    AIChatModelOption(id: "opus", label: "Opus"),
    AIChatModelOption(id: "fable", label: "Fable"),
    AIChatModelOption(id: "haiku", label: "Haiku")
  ]

  /// How long a discovered model list is reused before Claude Code is asked
  /// again. Refresh Options in the picker always asks again.
  nonisolated public static let modelCatalogMaximumAge: TimeInterval = 15 * 60

  private var modelCatalog: (models: [AIChatModelOption], fetchedAt: Date)?
  private var modelCatalogTask: Task<[AIChatModelOption], Error>?

  /// The models Claude Code's own `/model` picker offers, with the version
  /// each alias currently resolves to (for example "Opus 5.5") and the effort
  /// levels each model accepts. Claude Code reports them in the reply to the
  /// stream-json `initialize` control request, so the list follows the
  /// installed release and the signed-in account instead of a hardcoded one.
  public func listModels(
    cwd: URL,
    maximumAge: TimeInterval = ClaudeCodeClient.modelCatalogMaximumAge
  ) async throws -> [AIChatModelOption] {
    if let modelCatalog, Date().timeIntervalSince(modelCatalog.fetchedAt) < maximumAge {
      return modelCatalog.models
    }
    if let modelCatalogTask { return try await modelCatalogTask.value }
    guard let executableURL else { throw ClaudeCodeError.executableNotFound }
    let environment = environment
    let task = Task.detached(priority: .userInitiated) {
      try await Self.discoverModels(
        executableURL: executableURL,
        environment: environment,
        cwd: cwd
      )
    }
    modelCatalogTask = task
    defer { modelCatalogTask = nil }
    let models = try await task.value
    modelCatalog = (models, Date())
    return models
  }

  nonisolated static let modelDiscoveryRequestID = "celorga-models"

  nonisolated static func modelDiscoveryArguments() -> [String] {
    [
      "-p",
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--verbose",
      "--no-session-persistence"
    ]
  }

  nonisolated static func discoverModels(
    executableURL: URL,
    environment: [String: String],
    cwd: URL,
    timeout: Duration = .seconds(20)
  ) async throws -> [AIChatModelOption] {
    _ = Darwin.signal(SIGPIPE, SIG_IGN)
    let process = Process()
    let standardInput = Pipe()
    let standardOutput = Pipe()
    let standardError = Pipe()
    process.executableURL = executableURL
    process.arguments = modelDiscoveryArguments()
    process.currentDirectoryURL = cwd.standardizedFileURL
    process.environment = LocalAgentExecutableLocator.processEnvironment(
      environment,
      executableURL: executableURL
    )
    process.standardInput = standardInput
    process.standardOutput = standardOutput
    process.standardError = standardError
    do {
      try process.run()
    } catch {
      throw ClaudeCodeError.launchFailed(error.localizedDescription)
    }
    let request: [String: Any] = [
      "type": "control_request",
      "request_id": modelDiscoveryRequestID,
      "request": ["subtype": "initialize"]
    ]
    var line = try JSONSerialization.data(withJSONObject: request)
    line.append(0x0A)
    // Claude Code answers the initialize request, then exits at end of input
    // without starting a turn.
    try? standardInput.fileHandleForWriting.write(contentsOf: line)
    try? standardInput.fileHandleForWriting.close()

    let outputHandle = standardOutput.fileHandleForReading
    let errorHandle = standardError.fileHandleForReading
    let errorTask = Task.detached(priority: .utility) {
      try? await BlockingIO.readToEnd(errorHandle)
    }
    let watchdog = Task.detached {
      try? await Task.sleep(for: timeout)
      if !Task.isCancelled, process.isRunning { process.terminate() }
    }
    let output = (try? await BlockingIO.readToEnd(outputHandle)) ?? Data()
    _ = await BlockingIO.terminationStatus(of: process)
    watchdog.cancel()
    _ = await errorTask.value
    return try modelOptions(fromInitializeOutput: output, requestID: modelDiscoveryRequestID)
  }

  /// Model options from Claude Code's stream-json output containing the reply
  /// to an `initialize` control request.
  nonisolated static func modelOptions(
    fromInitializeOutput output: Data,
    requestID: String = modelDiscoveryRequestID
  ) throws -> [AIChatModelOption] {
    for rawLine in output.split(separator: 0x0A) {
      guard let object = try? JSONSerialization.jsonObject(with: Data(rawLine)) as? [String: Any],
            object["type"] as? String == "control_response",
            let response = object["response"] as? [String: Any],
            response["request_id"] as? String == requestID
      else {
        continue
      }
      guard response["subtype"] as? String == "success" else {
        throw ClaudeCodeError.invalidResponse(
          response["error"] as? String ?? "Claude Code refused the initialize request"
        )
      }
      let payload = response["response"] as? [String: Any] ?? [:]
      let models = modelOptions(fromReportedModels: payload["models"] as? [[String: Any]] ?? [])
      guard !models.isEmpty else {
        throw ClaudeCodeError.invalidResponse("this Claude Code release does not report its models")
      }
      return models
    }
    throw ClaudeCodeError.invalidResponse("Claude Code did not answer the initialize request")
  }

  /// Converts Claude Code's `ModelInfo` rows. The `default` row is not a
  /// model to pick (the picker has its own Default entry); it marks which
  /// alias Claude Code uses when no `--model` is passed.
  nonisolated static func modelOptions(fromReportedModels rows: [[String: Any]]) -> [AIChatModelOption] {
    let defaultRow = rows.first { ($0["value"] as? String) == "default" }
    let defaultResolvedModel = defaultRow?["resolvedModel"] as? String
    let defaultCurrentLabel = (defaultRow?["description"] as? String)
      .flatMap { currentModelLabel(fromDefaultDescription: $0) }
    var seen = Set<String>()
    var drafts: [(option: AIChatModelOption, resolvedModel: String?)] = []
    for row in rows {
      guard let value = (row["value"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
            !value.isEmpty,
            value != "default",
            seen.insert(value).inserted
      else {
        continue
      }
      let displayName = (row["displayName"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? value
      let description = (row["description"] as? String).flatMap { $0.isEmpty ? nil : $0 }
      let reasoning = reasoningOptions(forReportedModel: row)
      drafts.append((
        AIChatModelOption(
          id: value,
          label: modelLabel(displayName: displayName, description: description),
          detail: description,
          supportsReasoning: !reasoning.isEmpty,
          reasoningOptions: reasoning
        ),
        row["resolvedModel"] as? String
      ))
    }
    let defaultIndex = defaultResolvedModel.flatMap { resolved in
      drafts.firstIndex { $0.resolvedModel == resolved }
    } ?? defaultCurrentLabel.flatMap { current in
      drafts.firstIndex { $0.option.label.caseInsensitiveCompare(current) == .orderedSame }
    }
    return drafts.enumerated().map { index, draft in
      let option = draft.option
      return AIChatModelOption(
        id: option.id,
        label: option.label,
        detail: option.detail,
        supportsReasoning: option.supportsReasoning,
        reasoningOptions: option.reasoningOptions,
        isDefault: index == defaultIndex
      )
    }
  }

  /// "Opus" with description "Opus 5.5 · Best for…" reads "Opus 5.5", so the
  /// picker shows which version an alias runs. A name that already carries
  /// the version, or a description without one, keeps the display name.
  nonisolated static func modelLabel(displayName: String, description: String?) -> String {
    guard let description,
          let family = displayName.split(separator: " ").first.map(String.init),
          !family.isEmpty
    else {
      return displayName
    }
    let summary = description.components(separatedBy: " · ").first ?? description
    let pattern = "\\b" + NSRegularExpression.escapedPattern(for: family) + "\\s+(\\d+(?:\\.\\d+)*)\\b"
    guard let expression = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]),
          let match = expression.firstMatch(
            in: summary,
            range: NSRange(summary.startIndex..., in: summary)
          ),
          let versionRange = Range(match.range(at: 1), in: summary)
    else {
      return displayName
    }
    let version = String(summary[versionRange])
    if displayName.contains(version) { return displayName }
    return family + " " + version + displayName.dropFirst(family.count)
  }

  /// "Use the default model (currently Opus 5.5) · …" → "Opus 5.5".
  nonisolated static func currentModelLabel(fromDefaultDescription description: String) -> String? {
    guard let start = description.range(of: "(currently ") else { return nil }
    let rest = description[start.upperBound...]
    guard let end = rest.firstIndex(of: ")") else { return nil }
    let label = rest[..<end].trimmingCharacters(in: .whitespaces)
    return label.isEmpty ? nil : label
  }

  /// Effort levels a reported model accepts. A model that says it takes no
  /// effort gets none; a release that predates per-model levels gets every
  /// level `--effort` accepts.
  nonisolated static func reasoningOptions(forReportedModel row: [String: Any]) -> [AIChatReasoningOption] {
    if row["supportsEffort"] as? Bool == false { return [] }
    guard let levels = row["supportedEffortLevels"] as? [String], !levels.isEmpty else {
      return reasoningOptions
    }
    let reported = Set(levels)
    let known = reasoningOptions.filter { reported.contains($0.id) }
    return known.isEmpty ? reasoningOptions : known
  }

  /// Effort levels for `model` in a discovered catalog: the model's own
  /// levels, or every level when the model is not in the catalog (an alias or
  /// full model ID Claude Code still accepts).
  nonisolated public static func reasoningOptions(
    forModel model: String?,
    in models: [AIChatModelOption]
  ) -> [AIChatReasoningOption] {
    let option = model.flatMap { selected in models.first { $0.id == selected } }
      ?? (model == nil ? models.first(where: \.isDefault) : nil)
    guard let option else { return reasoningOptions }
    if !option.reasoningOptions.isEmpty { return option.reasoningOptions }
    // A reported model without effort levels has a description; an entry
    // without one comes from the fallback list or a catalog cached before
    // Claude Code was asked, and keeps every level.
    return option.detail == nil ? reasoningOptions : []
  }

  nonisolated static func arguments(
    sessionID: String?,
    model: String?,
    reasoningEffort: String? = nil,
    sandboxAccess: CodexSandboxAccess,
    systemPromptFile: URL,
    attachmentDirectory: URL?
  ) -> [String] {
    arguments(
      sessionID: sessionID,
      model: model,
      reasoningEffort: reasoningEffort,
      sandboxAccess: sandboxAccess,
      systemPromptPath: systemPromptFile.path,
      attachmentDirectoryPath: attachmentDirectory?.path
    )
  }

  nonisolated static func arguments(
    sessionID: String?,
    model: String?,
    reasoningEffort: String? = nil,
    sandboxAccess: CodexSandboxAccess,
    systemPromptPath: String,
    attachmentDirectoryPath: String?
  ) -> [String] {
    var arguments = [
      "-p",
      // Streaming input keeps stdin open for the turn so guidance typed
      // while Claude Code works reaches the same session (steering).
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--permission-mode", permissionMode(for: sandboxAccess),
      "--append-system-prompt-file", systemPromptPath
    ]
    if let sessionID = normalized(sessionID) {
      arguments.append(contentsOf: ["--resume", sessionID])
    }
    if let model = normalized(model) {
      arguments.append(contentsOf: ["--model", model])
    }
    if let effort = normalized(reasoningEffort),
       reasoningOptions.contains(where: { $0.id == effort }) {
      arguments.append(contentsOf: ["--effort", effort])
    }
    if let attachmentDirectoryPath {
      arguments.append(contentsOf: ["--add-dir", attachmentDirectoryPath])
    }
    return arguments
  }

  // MARK: Remote Claude Code over SSH

  nonisolated static let systemPromptFilePlaceholder = "__CELORGA_CLAUDE_CONTEXT_FILE__"
  nonisolated static let attachmentDirectoryPlaceholder = "__CELORGA_CLAUDE_ATTACHMENT_DIR__"

  nonisolated static func validatedSSHHost(_ rawSSHHost: String) throws -> String {
    let sshHost = rawSSHHost.trimmingCharacters(in: .whitespacesAndNewlines)
    let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: ".-_@:%[]+"))
    guard !sshHost.isEmpty,
          !sshHost.hasPrefix("-"),
          sshHost.unicodeScalars.allSatisfy({ allowed.contains($0) })
    else { throw ClaudeCodeError.invalidSSHHost }
    return sshHost
  }

  nonisolated static func managedRemoteSSHArguments(sshHost: String) throws -> [String] {
    [
      "-T",
      "-o", "BatchMode=yes",
      "-o", "ConnectTimeout=15",
      "-o", "ServerAliveInterval=15",
      "-o", "ServerAliveCountMax=12",
      try validatedSSHHost(sshHost),
      managedRemoteCommand()
    ]
  }

  nonisolated static func managedRemoteCommand() -> String {
    let script = Data(managedRemotePythonBootstrap.utf8).base64EncodedString()
    return #"exec /bin/sh -lc 'PATH="$HOME/.local/bin:$HOME/.claude/local:/opt/homebrew/bin:/usr/local/bin:$PATH"; export PATH; command -v python3 >/dev/null 2>&1 || { echo "Remote Claude Code requires python3." >&2; exit 127; }; exec python3 -c "import base64;exec(compile(base64.b64decode(\"\#(script)\"),\"<celorga-claude-adapter>\",\"exec\"))"'"#
  }

  /// The first line Celorga writes to the SSH session: everything the remote
  /// adapter needs to start Claude Code. Guidance lines follow it unchanged.
  nonisolated static func remoteRequestLine(
    workspacePath: String,
    arguments: [String],
    systemPrompt: String,
    message: String,
    attachments: [AIChatAttachment]
  ) throws -> Data {
    let object: [String: Any] = [
      "workspacePath": workspacePath,
      "arguments": arguments,
      "systemPrompt": systemPrompt,
      "message": message,
      "attachments": try attachments.map {
        ["fileName": $0.fileName, "data": try $0.loadData().base64EncodedString()]
      }
    ]
    var data = try JSONSerialization.data(withJSONObject: object, options: [.withoutEscapingSlashes])
    data.append(0x0A)
    return data
  }

  /// Runs on the remote host. It reads the request line, writes the Celorga
  /// context and attachments to a private temporary directory, starts Claude
  /// Code in the corpus, and then forwards every further input line (guidance
  /// typed while the turn runs) to Claude Code's input until Celorga closes
  /// it. Output goes straight back over SSH.
  ///
  /// On a Mac, Claude Code keeps its login in the Keychain, which an SSH
  /// session cannot read. When the Keychain is out of reach and the user is
  /// logged in at that Mac, the adapter starts Claude Code as a one-off
  /// launchd job in the desktop session and relays its input and output, so
  /// the existing login works and no token has to be stored for SSH.
  /// `CELORGA_CLAUDE_REMOTE_LAUNCH=direct` or `=desktop` in the remote
  /// environment forces one or the other.
  nonisolated static let managedRemotePythonBootstrap = #"""
import base64
import json
import os
import plistlib
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import uuid

stdin = sys.stdin.buffer
header = stdin.readline()
if not header:
    sys.stderr.write("Remote Claude Code received no request.\n")
    sys.exit(65)
payload = json.loads(header.decode("utf-8"))
workspace = os.path.expanduser(payload["workspacePath"])
if not os.path.isabs(workspace) or not os.path.isdir(workspace):
    sys.stderr.write("Remote Claude Code workspace does not exist: %s\n" % workspace)
    sys.exit(66)

claude = shutil.which("claude")
if not claude:
    for candidate in ("~/.claude/local/claude", "~/.local/bin/claude"):
        path = os.path.expanduser(candidate)
        if os.access(path, os.X_OK):
            claude = path
            break
if not claude:
    sys.stderr.write("Claude Code (claude) was not found on the remote PATH.\n")
    sys.exit(127)

def succeeds(command):
    try:
        return subprocess.call(command, stdin=subprocess.DEVNULL,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) == 0
    except OSError:
        return False

def desktop_session():
    # On a Mac, Claude Code keeps its login in the Keychain, and an SSH session
    # cannot read the Keychain. The logged-in desktop session can, so the turn
    # runs there. Returns that session's launchd domain, or None to start
    # Claude Code directly.
    if sys.platform != "darwin":
        return None
    launch = os.environ.get("CELORGA_CLAUDE_REMOTE_LAUNCH", "")
    if launch == "direct":
        return None
    if launch != "desktop":
        # A login supplied through the environment does not need the Keychain.
        for name in ("CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN",
                     "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX"):
            if os.environ.get(name):
                return None
        if succeeds(["/usr/bin/security", "show-keychain-info"]):
            return None
    domain = "gui/%d" % os.getuid()
    if not succeeds(["/bin/launchctl", "print", domain]):
        sys.stderr.write("Claude Code's login is in this Mac's Keychain, which a remote session "
                         "can use only while you are logged in at the Mac.\n")
        return None
    return domain

# Runs as the launchd job. Claude Code gets an ordinary pipe as its input:
# reading a named pipe directly, it does not notice the end of the input.
desktop_relay = r'''
import os, subprocess, sys, threading
root, job = sys.argv[1], sys.argv[2]
source = open(os.path.join(root, "in"), "rb", buffering=0)
out = os.open(os.path.join(root, "out"), os.O_WRONLY)
err = os.open(os.path.join(root, "err"), os.O_WRONLY)
process = subprocess.Popen(sys.argv[3:], stdin=subprocess.PIPE, stdout=out, stderr=err)
os.close(out)
os.close(err)
def record(name, value):
    path = os.path.join(root, name)
    with open(path + ".tmp", "w") as handle:
        handle.write("%d" % value)
    os.rename(path + ".tmp", path)
record("pid", process.pid)
def pump():
    try:
        for chunk in iter(lambda: source.read(65536), b""):
            process.stdin.write(chunk)
            process.stdin.flush()
        process.stdin.close()
    except (OSError, ValueError):
        pass
threading.Thread(target=pump, daemon=True).start()
code = process.wait()
try:
    record("status", 128 - code if code < 0 else code)
finally:
    os.execv("/bin/launchctl", ["launchctl", "bootout", job])
'''

root = tempfile.mkdtemp(prefix="celorga-claude-")
status = 1
try:
    context_path = os.path.join(root, "openorg-context.txt")
    with open(context_path, "w", encoding="utf-8") as handle:
        handle.write(payload.get("systemPrompt", ""))
    os.chmod(context_path, 0o600)

    attachment_dir = os.path.join(root, "attachments")
    attachment_paths = []
    used = set()
    for index, attachment in enumerate(payload.get("attachments", [])):
        safe_name = os.path.basename((attachment.get("fileName") or "").strip())
        if safe_name in ("", ".", ".."):
            safe_name = "attachment-%d" % (index + 1)
        base, ext = os.path.splitext(safe_name)
        unique = safe_name
        suffix = 2
        while unique.lower() in used:
            unique = "%s-%d%s" % (base, suffix, ext)
            suffix += 1
        used.add(unique.lower())
        os.makedirs(attachment_dir, mode=0o700, exist_ok=True)
        path = os.path.join(attachment_dir, unique)
        with open(path, "wb") as handle:
            handle.write(base64.b64decode(attachment["data"]))
        os.chmod(path, 0o600)
        attachment_paths.append(path)

    message = payload["message"]
    if attachment_paths:
        message += ("\n\nCelorga attached temporary local copies of these files for this turn:\n"
                    + "\n".join("- " + p for p in attachment_paths)
                    + "\nRead them when relevant. Do not modify these temporary copies.")

    arguments = []
    for value in payload["arguments"]:
        if value == "__CELORGA_CLAUDE_CONTEXT_FILE__":
            value = context_path
        elif value == "__CELORGA_CLAUDE_ATTACHMENT_DIR__":
            value = attachment_dir
        arguments.append(value)

    first = (json.dumps({"type": "user", "message": {"role": "user", "content": message}}) + "\n").encode("utf-8")

    def pump(send, close):
        # The request, then every further input line (guidance) until Celorga
        # closes the input.
        if send(first):
            for line in iter(stdin.readline, b""):
                if not send(line):
                    break
        close()

    def forward_signals(deliver):
        for number in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
            signal.signal(number, lambda signum, _frame: deliver(signum))

    def run_directly():
        process = subprocess.Popen([claude] + arguments, cwd=workspace, stdin=subprocess.PIPE)

        def deliver(signum):
            if process.poll() is None:
                process.send_signal(signum)
        forward_signals(deliver)

        def send(data):
            try:
                process.stdin.write(data)
                process.stdin.flush()
                return True
            except (BrokenPipeError, OSError, ValueError):
                return False

        def close():
            try:
                process.stdin.close()
            except (BrokenPipeError, OSError, ValueError):
                pass

        threading.Thread(target=pump, args=(send, close), daemon=True).start()
        code = process.wait()
        return 128 - code if code < 0 else code

    def run_in_desktop_session(domain):
        # A one-off launchd job in the desktop session runs Claude Code with
        # its output and errors on named pipes in the private temporary
        # directory; this process relays them over SSH.
        label = "org.celorga.claude-remote.%s" % uuid.uuid4().hex
        pipes = [os.path.join(root, name) for name in ("in", "out", "err")]
        for path in pipes:
            os.mkfifo(path, 0o600)
        pid_path = os.path.join(root, "pid")
        status_path = os.path.join(root, "status")
        environment = {}
        for name in ("PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE"):
            if os.environ.get(name):
                environment[name] = os.environ[name]
        job_path = os.path.join(root, "job.plist")
        with open(job_path, "wb") as handle:
            plistlib.dump({
                "Label": label,
                "ProgramArguments": [sys.executable, "-c", desktop_relay, root, "%s/%s" % (domain, label), claude] + arguments,
                "WorkingDirectory": workspace,
                "EnvironmentVariables": environment,
                "RunAtLoad": True,
                "ProcessType": "Interactive",
            }, handle)
        os.chmod(job_path, 0o600)
        loaded = subprocess.run(["/bin/launchctl", "bootstrap", domain, job_path], stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        if loaded.returncode != 0:
            sys.stderr.write("Could not start Claude Code in the desktop session: %s\n"
                             % loaded.stdout.decode("utf-8", "replace").strip())
            return 69
        def child():
            for _ in range(100):
                try:
                    with open(pid_path) as handle:
                        return int(handle.read().strip())
                except (OSError, ValueError):
                    time.sleep(0.05)
            return None

        def deliver(signum):
            pid = child()
            if pid:
                try:
                    os.kill(pid, signum)
                except OSError:
                    pass

        try:
            forward_signals(deliver)
            # Opening a pipe waits for the job to open its end. If the job
            # never does, open both ends here so this process can report it.
            abandoned = []
            def abandon():
                for path in pipes:
                    abandoned.append(os.open(path, os.O_RDWR | os.O_NONBLOCK))
            watchdog = threading.Timer(30, abandon)
            watchdog.daemon = True
            watchdog.start()
            to_claude = os.open(pipes[0], os.O_WRONLY)
            from_claude = os.open(pipes[1], os.O_RDONLY)
            errors = os.open(pipes[2], os.O_RDONLY)
            watchdog.cancel()
            if abandoned:
                sys.stderr.write("Claude Code did not start in the desktop session.\n")
                return 69

            def send(data):
                try:
                    while data:
                        data = data[os.write(to_claude, data):]
                    return True
                except OSError:
                    return False

            def close():
                try:
                    os.close(to_claude)
                except OSError:
                    pass

            def relay(source, target):
                while True:
                    try:
                        chunk = os.read(source, 65536)
                    except OSError:
                        break
                    if not chunk:
                        break
                    try:
                        target.write(chunk)
                        target.flush()
                    except (BrokenPipeError, OSError, ValueError):
                        # Celorga went away: stop Claude Code as a closed
                        # output would have.
                        deliver(signal.SIGTERM)
                        break
                os.close(source)

            threading.Thread(target=pump, args=(send, close), daemon=True).start()
            relays = [threading.Thread(target=relay, args=(from_claude, sys.stdout.buffer), daemon=True),
                      threading.Thread(target=relay, args=(errors, sys.stderr.buffer), daemon=True)]
            for thread in relays:
                thread.start()
            # Claude Code has finished once the job records its exit status.
            # Do not wait on the pipes alone: a process it left running can
            # keep them open.
            code = None
            deadline = None
            while code is None:
                try:
                    with open(status_path) as handle:
                        code = int(handle.read().strip())
                except (OSError, ValueError):
                    if not any(thread.is_alive() for thread in relays):
                        if deadline is None:
                            deadline = time.time() + 10
                        elif time.time() > deadline:
                            code = 1
                    time.sleep(0.05)
            for thread in relays:
                thread.join(2)
            return code
        finally:
            subprocess.call(["/bin/launchctl", "bootout", "%s/%s" % (domain, label)], stdin=subprocess.DEVNULL,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    domain = desktop_session()
    status = run_in_desktop_session(domain) if domain else run_directly()
finally:
    shutil.rmtree(root, ignore_errors=True)
sys.stdout.flush()
sys.stderr.flush()
# The input pump may still be blocked reading SSH input; do not wait for it.
os._exit(status)
"""#

  /// One stream-json input line carrying a user message.
  nonisolated static func userMessageLine(_ text: String) throws -> Data {
    let object: [String: Any] = [
      "type": "user",
      "message": ["role": "user", "content": text]
    ]
    var data = try JSONSerialization.data(withJSONObject: object, options: [.withoutEscapingSlashes])
    data.append(0x0A)
    return data
  }

  nonisolated static func permissionMode(for sandboxAccess: CodexSandboxAccess) -> String {
    switch sandboxAccess {
    case .readOnly: "plan"
    case .workspaceWrite: "acceptEdits"
    case .fullAccess: "bypassPermissions"
    }
  }

  /// Whether Claude Code refused a turn because it does not know `--effort`.
  /// Releases before effort levels exit with "error: unknown option
  /// '--effort'" before reading any input.
  nonisolated static func rejectsEffortFlag(_ error: Error) -> Bool {
    guard case ClaudeCodeError.turnFailed(let detail) = error else { return false }
    return detail.contains("unknown option '--effort'")
      || detail.contains("unknown option \"--effort\"")
  }

  public func runTurn(
    openOrgThreadID: UUID,
    existingSessionID: String?,
    message: String,
    systemPrompt: String,
    attachments: [AIChatAttachment],
    cwd: URL,
    model: String?,
    reasoningEffort: String? = nil,
    sandboxAccess: CodexSandboxAccess,
    transport: ClaudeCodeTransport = .local
  ) async throws -> ClaudeCodeTurnResult {
    do {
      return try await runTurnAttempt(
        openOrgThreadID: openOrgThreadID,
        existingSessionID: existingSessionID,
        message: message,
        systemPrompt: systemPrompt,
        attachments: attachments,
        cwd: cwd,
        model: model,
        reasoningEffort: reasoningEffort,
        sandboxAccess: sandboxAccess,
        transport: transport
      )
    } catch let error where Self.normalized(reasoningEffort) != nil && Self.rejectsEffortFlag(error) {
      // An older Claude Code (often on another Mac) has no effort levels.
      // Run the turn at its default effort instead of failing it.
      await eventHandler(openOrgThreadID, .warning(
        "This Claude Code does not support effort levels; the turn ran at its default effort. Update Claude Code to choose an effort."
      ))
      return try await runTurnAttempt(
        openOrgThreadID: openOrgThreadID,
        existingSessionID: existingSessionID,
        message: message,
        systemPrompt: systemPrompt,
        attachments: attachments,
        cwd: cwd,
        model: model,
        reasoningEffort: nil,
        sandboxAccess: sandboxAccess,
        transport: transport
      )
    }
  }

  private func runTurnAttempt(
    openOrgThreadID: UUID,
    existingSessionID: String?,
    message: String,
    systemPrompt: String,
    attachments: [AIChatAttachment],
    cwd: URL,
    model: String?,
    reasoningEffort: String?,
    sandboxAccess: CodexSandboxAccess,
    transport: ClaudeCodeTransport
  ) async throws -> ClaudeCodeTurnResult {
    if transport == .local, executableURL == nil { throw ClaudeCodeError.executableNotFound }
    // Guidance may be written just as Claude Code exits; report that as an
    // error rather than letting a closed pipe terminate Celorga.
    _ = Darwin.signal(SIGPIPE, SIG_IGN)
    if let existing = activeProcesses[openOrgThreadID], existing.isRunning {
      throw ClaudeCodeError.launchFailed("another turn is already running in this chat")
    }

    let temporaryRoot = FileManager.default.temporaryDirectory
      .appendingPathComponent("openorg-claude-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(
      at: temporaryRoot,
      withIntermediateDirectories: true,
      attributes: [.posixPermissions: 0o700]
    )
    defer { try? FileManager.default.removeItem(at: temporaryRoot) }

    let process = Process()
    let standardInput = Pipe()
    let standardOutput = Pipe()
    let standardError = Pipe()
    let firstInput: Data
    switch transport {
    case .local:
      guard let executableURL else { throw ClaudeCodeError.executableNotFound }
      let systemPromptURL = temporaryRoot.appendingPathComponent("openorg-context.txt")
      try systemPrompt.write(to: systemPromptURL, atomically: true, encoding: .utf8)
      try? FileManager.default.setAttributes(
        [.posixPermissions: 0o600],
        ofItemAtPath: systemPromptURL.path
      )
      let materialized = try Self.materializeAttachments(attachments, under: temporaryRoot)
      process.executableURL = executableURL
      process.arguments = Self.arguments(
        sessionID: existingSessionID,
        model: model,
        reasoningEffort: reasoningEffort,
        sandboxAccess: sandboxAccess,
        systemPromptFile: systemPromptURL,
        attachmentDirectory: materialized.directory
      )
      process.currentDirectoryURL = cwd.standardizedFileURL
      process.environment = LocalAgentExecutableLocator.processEnvironment(
        environment,
        executableURL: executableURL
      )
      firstInput = try Self.userMessageLine(Self.message(message, attachmentURLs: materialized.urls))
    case .managedRemote(let sshHost, let workspacePath):
      let workspacePath = workspacePath.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !workspacePath.isEmpty else { throw ClaudeCodeError.missingRemoteWorkspace }
      process.executableURL = sshExecutableURL
      process.arguments = try Self.managedRemoteSSHArguments(sshHost: sshHost)
      process.environment = environment
      firstInput = try Self.remoteRequestLine(
        workspacePath: workspacePath,
        arguments: Self.arguments(
          sessionID: existingSessionID,
          model: model,
          reasoningEffort: reasoningEffort,
          sandboxAccess: sandboxAccess,
          systemPromptPath: Self.systemPromptFilePlaceholder,
          attachmentDirectoryPath: attachments.isEmpty ? nil : Self.attachmentDirectoryPlaceholder
        ),
        systemPrompt: systemPrompt,
        message: message,
        attachments: attachments
      )
    }
    process.standardInput = standardInput
    process.standardOutput = standardOutput
    process.standardError = standardError

    do {
      try process.run()
    } catch {
      throw ClaudeCodeError.launchFailed(error.localizedDescription)
    }
    activeProcesses[openOrgThreadID] = process
    let inputToken = UUID()
    do {
      try standardInput.fileHandleForWriting.write(contentsOf: firstInput)
    } catch {
      process.terminate()
      activeProcesses.removeValue(forKey: openOrgThreadID)
      try? standardInput.fileHandleForWriting.close()
      throw ClaudeCodeError.launchFailed(error.localizedDescription)
    }
    activeInputs[openOrgThreadID] = ActiveInput(
      token: inputToken,
      handle: standardInput.fileHandleForWriting
    )
    guidanceThreadIDs.withLock { _ = $0.insert(openOrgThreadID) }
    defer {
      latestResults.removeValue(forKey: inputToken)
      finishedOutputTokens.remove(inputToken)
      settledTurnTokens.remove(inputToken)
    }

    let handler = eventHandler
    let outputHandle = standardOutput.fileHandleForReading
    let errorHandle = standardError.fileHandleForReading
    let outputTask = Task.detached(priority: .userInitiated) {
      defer { Task { await self.noteOutputFinished(token: inputToken) } }
      return try await Self.consumeOutput(
        outputHandle,
        openOrgThreadID: openOrgThreadID,
        eventHandler: handler,
        onLine: { isResult, result in
          await self.noteOutput(
            openOrgThreadID: openOrgThreadID,
            token: inputToken,
            isResult: isResult,
            result: result
          )
        }
      )
    }
    let errorTask = Task.detached(priority: .utility) {
      String(decoding: try await BlockingIO.readToEnd(errorHandle) ?? Data(), as: UTF8.self)
    }
    let status: Int32 = await withTaskCancellationHandler {
      await BlockingIO.terminationStatus(of: process)
    } onCancel: {
      Task { await self.interrupt(openOrgThreadID: openOrgThreadID) }
    }
    closeInput(openOrgThreadID: openOrgThreadID, token: inputToken)
    let settled = settledTurnTokens.contains(inputToken)
    let decoded: ClaudeCodeStreamResult
    do {
      if let output = try await outputAfterExit(outputTask, token: inputToken) {
        decoded = output
      } else {
        // Something Claude Code started still holds its output open. The
        // process has exited, so use everything it reported.
        decoded = latestResults[inputToken] ?? ClaudeCodeStreamResult()
      }
    } catch {
      activeProcesses.removeValue(forKey: openOrgThreadID)
      throw ClaudeCodeError.invalidResponse(error.localizedDescription)
    }
    let stderr = settled || !finishedOutputTokens.contains(inputToken)
      ? ""
      : (try? await errorTask.value)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    activeProcesses.removeValue(forKey: openOrgThreadID)

    if Task.isCancelled || (!settled && process.terminationReason == .uncaughtSignal) {
      throw ClaudeCodeError.interrupted
    }
    guard settled || status == 0, decoded.succeeded else {
      throw decoded.failure(stderr: stderr, status: status)
    }
    guard let sessionID = decoded.sessionID, !sessionID.isEmpty else {
      throw ClaudeCodeError.invalidResponse("the response did not include a session ID")
    }
    return ClaudeCodeTurnResult(sessionID: sessionID, reply: decoded.reply)
  }

  /// Whether a running turn in this chat can take guidance now.
  public func canSteer(openOrgThreadID: UUID) -> Bool {
    activeInputs[openOrgThreadID] != nil
      && activeProcesses[openOrgThreadID]?.isRunning == true
  }

  /// Sends guidance to the running turn's session. Claude Code reads it as
  /// the next user message in the same session, so the turn continues with
  /// it instead of a separate follow-up turn starting afterwards.
  public func steer(
    openOrgThreadID: UUID,
    message: String,
    attachments: [AIChatAttachment] = []
  ) throws {
    guard var input = activeInputs[openOrgThreadID],
          activeProcesses[openOrgThreadID]?.isRunning == true
    else {
      throw ClaudeCodeError.invalidResponse("there is no active Claude Code turn to steer")
    }
    guard attachments.isEmpty else {
      throw ClaudeCodeError.invalidResponse(
        "attachments cannot be added to a running Claude Code turn; queue a follow-up instead"
      )
    }
    do {
      try input.handle.write(contentsOf: Self.userMessageLine(message))
    } catch {
      closeInput(openOrgThreadID: openOrgThreadID, token: input.token)
      throw ClaudeCodeError.invalidResponse(
        "there is no active Claude Code turn to steer: \(error.localizedDescription)"
      )
    }
    input.unansweredMessages += 1
    input.lastOutputAt = .now
    activeInputs[openOrgThreadID] = input
  }

  /// The decoded output once the reader reaches end of file, or nil when the
  /// pipe stays open past the grace period after the process exited.
  private func outputAfterExit(
    _ outputTask: Task<ClaudeCodeStreamResult, Error>,
    token: UUID
  ) async throws -> ClaudeCodeStreamResult? {
    let deadline = ContinuousClock.now.advanced(by: lingeringExitGrace)
    while !finishedOutputTokens.contains(token) {
      guard ContinuousClock.now < deadline else { return nil }
      try? await Task.sleep(for: .milliseconds(50))
    }
    return try await outputTask.value
  }

  private func noteOutputFinished(token: UUID) {
    finishedOutputTokens.insert(token)
  }

  private func noteOutput(
    openOrgThreadID: UUID,
    token: UUID,
    isResult: Bool,
    result: ClaudeCodeStreamResult
  ) {
    latestResults[token] = result
    guard var input = activeInputs[openOrgThreadID], input.token == token else { return }
    input.lastOutputAt = .now
    if isResult {
      input.unansweredMessages -= 1
    }
    activeInputs[openOrgThreadID] = input
    guard isResult else { return }
    if input.unansweredMessages <= 0 {
      // Every message has its answer: end the input so Claude Code exits.
      closeInput(openOrgThreadID: openOrgThreadID, token: token)
      scheduleLingeringExitSettlement(openOrgThreadID: openOrgThreadID, token: token)
    } else {
      scheduleIdleInputClose(openOrgThreadID: openOrgThreadID, token: token)
    }
  }

  /// Guidance that Claude Code folded into the turn it was already running
  /// gets no result of its own. Do not wait forever for one.
  private func scheduleIdleInputClose(openOrgThreadID: UUID, token: UUID) {
    let timeout = pendingGuidanceIdleTimeout
    Task {
      while true {
        try? await Task.sleep(for: timeout)
        guard let input = self.activeInputs[openOrgThreadID], input.token == token else { return }
        if ContinuousClock.now - input.lastOutputAt >= timeout {
          self.closeInput(openOrgThreadID: openOrgThreadID, token: token)
          return
        }
      }
    }
  }

  /// Claude Code answered every message and its input is closed, so it
  /// should exit. If it is still running after the grace period, it is
  /// waiting on work it started in the background; end it so the turn
  /// finishes with its answer and the chat can take the next message.
  private func scheduleLingeringExitSettlement(openOrgThreadID: UUID, token: UUID) {
    let grace = lingeringExitGrace
    Task {
      try? await Task.sleep(for: grace)
      self.settleLingeringTurn(openOrgThreadID: openOrgThreadID, token: token)
    }
  }

  private func settleLingeringTurn(openOrgThreadID: UUID, token: UUID) {
    guard activeInputs[openOrgThreadID] == nil,
          let process = activeProcesses[openOrgThreadID],
          process.isRunning,
          (latestResults[token]?.resultCount ?? 0) > 0
    else { return }
    settledTurnTokens.insert(token)
    process.terminate()
  }

  private func closeInput(openOrgThreadID: UUID, token: UUID) {
    guard let input = activeInputs[openOrgThreadID], input.token == token else { return }
    activeInputs.removeValue(forKey: openOrgThreadID)
    guidanceThreadIDs.withLock { _ = $0.remove(openOrgThreadID) }
    try? input.handle.close()
  }

  /// Whether guidance written now reaches the running turn in this chat.
  /// Unlike `canSteer`, this needs no actor hop.
  public nonisolated func acceptsGuidance(openOrgThreadID: UUID) -> Bool {
    guidanceThreadIDs.withLock { $0.contains(openOrgThreadID) }
  }

  public func interrupt(openOrgThreadID: UUID) {
    guard let process = activeProcesses[openOrgThreadID], process.isRunning else { return }
    process.interrupt()
  }

  public func shutdown() {
    for input in activeInputs.values {
      try? input.handle.close()
    }
    activeInputs.removeAll()
    guidanceThreadIDs.withLock { $0.removeAll() }
    for process in activeProcesses.values where process.isRunning {
      process.terminate()
    }
    activeProcesses.removeAll()
  }

  private nonisolated static func consumeOutput(
    _ handle: FileHandle,
    openOrgThreadID: UUID,
    eventHandler: @escaping EventHandler,
    onLine: @escaping @Sendable (_ isResult: Bool, _ result: ClaudeCodeStreamResult) async -> Void
  ) async throws -> ClaudeCodeStreamResult {
    var decoder = ClaudeCodeStreamDecoder()
    var buffer = Data()
    while let chunk = try await BlockingIO.read(handle, upToCount: 16_384), !chunk.isEmpty {
      buffer.append(chunk)
      while let newline = buffer.firstIndex(of: 0x0A) {
        let lineData = buffer[..<newline]
        buffer.removeSubrange(...newline)
        let line = String(decoding: lineData, as: UTF8.self)
        let resultsBefore = decoder.result.resultCount
        await decoder.consume(line) { event in
          await eventHandler(openOrgThreadID, event)
        }
        await onLine(decoder.result.resultCount > resultsBefore, decoder.result)
      }
    }
    if !buffer.isEmpty {
      await decoder.consume(String(decoding: buffer, as: UTF8.self)) { event in
        await eventHandler(openOrgThreadID, event)
      }
    }
    return decoder.result
  }

  private nonisolated static func materializeAttachments(
    _ attachments: [AIChatAttachment],
    under temporaryRoot: URL
  ) throws -> (directory: URL?, urls: [URL]) {
    guard !attachments.isEmpty else { return (nil, []) }
    let directory = temporaryRoot.appendingPathComponent("attachments", isDirectory: true)
    try FileManager.default.createDirectory(
      at: directory,
      withIntermediateDirectories: true,
      attributes: [.posixPermissions: 0o700]
    )
    var usedNames = Set<String>()
    var urls: [URL] = []
    for (index, attachment) in attachments.enumerated() {
      let rawName = attachment.fileName.trimmingCharacters(in: .whitespacesAndNewlines)
      let safeName = URL(fileURLWithPath: rawName.isEmpty ? "attachment-\(index + 1)" : rawName)
        .lastPathComponent
      var uniqueName = safeName
      var suffix = 2
      while usedNames.contains(uniqueName.lowercased()) {
        let base = (safeName as NSString).deletingPathExtension
        let ext = (safeName as NSString).pathExtension
        uniqueName = ext.isEmpty ? "\(base)-\(suffix)" : "\(base)-\(suffix).\(ext)"
        suffix += 1
      }
      usedNames.insert(uniqueName.lowercased())
      let url = directory.appendingPathComponent(uniqueName)
      try attachment.loadData().write(to: url, options: .atomic)
      urls.append(url)
    }
    return (directory, urls)
  }

  private nonisolated static func message(_ message: String, attachmentURLs: [URL]) -> String {
    guard !attachmentURLs.isEmpty else { return message }
    let paths = attachmentURLs.map { "- \($0.path)" }.joined(separator: "\n")
    return """
    \(message)

    Celorga attached temporary local copies of these files for this turn:
    \(paths)
    Read them when relevant. Do not modify these temporary copies.
    """
  }

  private nonisolated static func normalized(_ value: String?) -> String? {
    let value = value?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    return value.isEmpty ? nil : value
  }
}
