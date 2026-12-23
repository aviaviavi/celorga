import Darwin
import Foundation

private struct Org2HTMLRenderServiceRequest: Encodable, Sendable {
  let id: String
  let text: String
  let sourcePath: String
  let sourceLineOffset: Int
  let stylesheetPath: String?
  let corpusRoot: String?
  let referenceEmbeds: Bool
}

private struct Org2HTMLRenderServiceResponse: Decodable, Sendable {
  let id: String
  let html: String?
  let error: String?
}

private final class Org2HTMLRenderProcessReference: @unchecked Sendable {
  let process: Process

  init(_ process: Process) {
    self.process = process
  }
}

/// Scheduling class for one render. The renderer is one warm process per
/// runtime, so what the user is looking at must not wait behind background
/// previews, cache warming, or historical messages.
public enum Org2HTMLRenderPriority: Int, Comparable, Sendable {
  /// Cache warming and process prewarm.
  case idle = 0
  /// Publication, reasoning traces, and other speculative output.
  case background = 1
  /// Visible historical chat messages.
  case normal = 2
  /// Navigation targets, editor previews, and explicit exports.
  case high = 3
  /// The visible document and the live reply in the current conversation.
  case immediate = 4

  public static func < (lhs: Self, rhs: Self) -> Bool { lhs.rawValue < rhs.rawValue }

  /// Maps the caller's task priority when no explicit class is given.
  public static func inferred(from taskPriority: TaskPriority) -> Self {
    if taskPriority >= .userInitiated { return .high }
    if taskPriority >= .medium { return .normal }
    if taskPriority >= .utility { return .background }
    return .idle
  }
}

/// Highest priority first, first-in first-out within one priority.
struct Org2HTMLRenderQueue<Element> {
  private struct Item {
    let sequence: UInt64
    let priority: Org2HTMLRenderPriority
    let element: Element
  }

  private var items: [Item] = []
  private var nextSequence: UInt64 = 0

  var count: Int { items.count }
  var isEmpty: Bool { items.isEmpty }

  mutating func push(_ element: Element, priority: Org2HTMLRenderPriority) {
    items.append(Item(sequence: nextSequence, priority: priority, element: element))
    nextSequence &+= 1
  }

  mutating func popNext() -> Element? {
    guard var best = items.indices.first else { return nil }
    for index in items.indices.dropFirst() {
      let candidate = items[index]
      let current = items[best]
      if candidate.priority > current.priority
        || (candidate.priority == current.priority && candidate.sequence < current.sequence) {
        best = index
      }
    }
    return items.remove(at: best).element
  }
}

actor Org2HTMLRenderServicePool {
  static let shared = Org2HTMLRenderServicePool()

  private struct Key: Hashable {
    let repoRoot: String
    let nodePath: String
  }

  private var workers: [Key: Org2HTMLRenderServiceWorker] = [:]

  func render(
    text: String,
    sourcePath: String,
    sourceLineOffset: Int,
    stylesheetPath: String?,
    corpusRootPath: String?,
    resolveEmbeds: Bool,
    repoRoot: URL,
    nodePath: String?,
    timeout: TimeInterval,
    priority: Org2HTMLRenderPriority
  ) async throws -> String {
    let resolvedNodePath = nodePath ?? "node"
    let key = Key(
      repoRoot: repoRoot.standardizedFileURL.path,
      nodePath: resolvedNodePath
    )
    let worker: Org2HTMLRenderServiceWorker
    if let existing = workers[key] {
      worker = existing
    } else {
      worker = Org2HTMLRenderServiceWorker(
        repoRoot: repoRoot,
        nodePath: resolvedNodePath
      )
      workers[key] = worker
    }

    return try await worker.render(
      Org2HTMLRenderServiceRequest(
        id: UUID().uuidString.lowercased(),
        text: text,
        sourcePath: sourcePath,
        sourceLineOffset: sourceLineOffset,
        stylesheetPath: stylesheetPath,
        corpusRoot: corpusRootPath,
        referenceEmbeds: !resolveEmbeds
      ),
      timeout: timeout,
      priority: priority
    )
  }
}

private final class Org2HTMLRenderOperation: @unchecked Sendable {
  private let lock = NSLock()
  private var continuation: CheckedContinuation<String, Error>?
  private var result: Result<String, Error>?

  var isFinished: Bool {
    lock.lock()
    defer { lock.unlock() }
    return result != nil
  }

  func install(_ continuation: CheckedContinuation<String, Error>) {
    lock.lock()
    if let result {
      lock.unlock()
      continuation.resume(with: result)
      return
    }
    self.continuation = continuation
    lock.unlock()
  }

  @discardableResult
  func finish(_ result: Result<String, Error>) -> Bool {
    lock.lock()
    guard self.result == nil else {
      lock.unlock()
      return false
    }
    self.result = result
    let continuation = continuation
    self.continuation = nil
    lock.unlock()
    continuation?.resume(with: result)
    return true
  }
}

private final class Org2HTMLRenderServiceWorker: @unchecked Sendable {
  private let repoRoot: URL
  private let nodePath: String
  private let queue = DispatchQueue(
    label: "org.openorg.html-render-service",
    qos: .userInitiated
  )
  private let stateLock = NSLock()
  private var process: Process?
  private var inputHandle: FileHandle?
  private var outputHandle: FileHandle?
  private var outputBuffer = Data()
  private var activeRequestID: String?
  private struct PendingRender {
    let request: Org2HTMLRenderServiceRequest
    let timeout: TimeInterval
    let operation: Org2HTMLRenderOperation
  }
  private let pendingLock = NSLock()
  private var pending = Org2HTMLRenderQueue<PendingRender>()

  init(repoRoot: URL, nodePath: String) {
    self.repoRoot = repoRoot.standardizedFileURL
    self.nodePath = nodePath
  }

  func render(
    _ request: Org2HTMLRenderServiceRequest,
    timeout: TimeInterval,
    priority: Org2HTMLRenderPriority
  ) async throws -> String {
    let operation = Org2HTMLRenderOperation()
    return try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { continuation in
        operation.install(continuation)
        pendingLock.lock()
        pending.push(
          PendingRender(request: request, timeout: timeout, operation: operation),
          priority: priority
        )
        pendingLock.unlock()
        // One drain per request; each drain runs the most urgent request
        // still waiting, not necessarily the one that scheduled it.
        queue.async { [weak self] in
          self?.executeNext()
        }
      }
    } onCancel: { [weak self] in
      if operation.finish(.failure(CancellationError())) {
        self?.terminateAfterCancellationGrace(requestID: request.id)
      }
    }
  }

  private func terminateAfterCancellationGrace(requestID: String) {
    // SwiftUI can retire one transcript while its final tiny render is only a
    // few milliseconds from completion. Give that request a short grace
    // period so rapid thread switches do not repeatedly throw away the warm
    // parser process. Truly stuck or large abandoned work is still killed.
    DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 0.1) { [weak self] in
      self?.terminate(requestID: requestID)
    }
  }

  private func executeNext() {
    while true {
      pendingLock.lock()
      let next = pending.popNext()
      pendingLock.unlock()
      guard let next else { return }
      // Requests cancelled while waiting (the user navigated away) are dropped
      // without touching the renderer process.
      guard !next.operation.isFinished else { continue }
      execute(next.request, timeout: next.timeout, operation: next.operation)
      return
    }
  }

  private func execute(
    _ request: Org2HTMLRenderServiceRequest,
    timeout: TimeInterval,
    operation: Org2HTMLRenderOperation
  ) {
    guard !operation.isFinished else { return }
    let timeoutWork = DispatchWorkItem { [weak self, weak operation] in
      guard let operation,
            operation.finish(.failure(Org2CLIError.commandTimedOut(
              seconds: Int(max(0.01, timeout).rounded(.up))
            )))
      else { return }
      self?.terminate(requestID: request.id)
    }

    do {
      try ensureProcess()
      stateLock.lock()
      activeRequestID = request.id
      let inputHandle = self.inputHandle
      stateLock.unlock()

      guard let inputHandle else {
        throw Org2CLIError.commandFailed(
          status: -1,
          message: "The local Org renderer did not open its input stream."
        )
      }
      var payload = try JSONEncoder().encode(request)
      payload.append(0x0A)
      DispatchQueue.global(qos: .userInitiated).asyncAfter(
        deadline: .now() + max(0.01, timeout),
        execute: timeoutWork
      )
      try inputHandle.write(contentsOf: payload)
      let line = try readResponseLine()
      timeoutWork.cancel()
      clearActiveRequest(request.id)

      guard !operation.isFinished else { return }
      let response = try JSONDecoder().decode(
        Org2HTMLRenderServiceResponse.self,
        from: line
      )
      guard response.id == request.id else {
        throw Org2CLIError.commandFailed(
          status: -1,
          message: "The local Org renderer returned an out-of-order response."
        )
      }
      if let error = response.error, !error.isEmpty {
        throw Org2CLIError.commandFailed(status: 1, message: error)
      }
      guard let html = response.html else {
        throw Org2CLIError.commandFailed(
          status: 1,
          message: "The local Org renderer returned no HTML."
        )
      }
      operation.finish(.success(html))
    } catch {
      timeoutWork.cancel()
      clearActiveRequest(request.id)
      resetProcess()
      operation.finish(.failure(error))
    }
  }

  private func ensureProcess() throws {
    if let process, process.isRunning,
       inputHandle != nil, outputHandle != nil {
      return
    }
    resetProcess()
    _ = Darwin.signal(SIGPIPE, SIG_IGN)

    let servicePath = repoRoot.appendingPathComponent("dist/render-html-service.js")
    guard FileManager.default.fileExists(atPath: servicePath.path) else {
      throw Org2CLIError.missingCLI(servicePath.path)
    }

    let process = Process()
    let stdin = Pipe()
    let stdout = Pipe()
    let stderr = Pipe()
    process.executableURL = URL(fileURLWithPath: "/usr/bin/env")
    process.arguments = [nodePath, servicePath.path]
    process.currentDirectoryURL = repoRoot
    process.environment = Org2CLI.processEnvironment()
    process.standardInput = stdin
    process.standardOutput = stdout
    process.standardError = stderr
    try process.run()

    try? stdin.fileHandleForReading.close()
    try? stdout.fileHandleForWriting.close()
    try? stderr.fileHandleForWriting.close()
    DispatchQueue.global(qos: .utility).async {
      while !stderr.fileHandleForReading.availableData.isEmpty {}
      try? stderr.fileHandleForReading.close()
    }

    stateLock.lock()
    self.process = process
    inputHandle = stdin.fileHandleForWriting
    outputHandle = stdout.fileHandleForReading
    outputBuffer.removeAll(keepingCapacity: true)
    stateLock.unlock()
  }

  private func readResponseLine() throws -> Data {
    while true {
      if let newline = outputBuffer.firstIndex(of: 0x0A) {
        let line = outputBuffer[..<newline]
        outputBuffer.removeSubrange(...newline)
        return Data(line)
      }
      stateLock.lock()
      let outputHandle = self.outputHandle
      stateLock.unlock()
      guard let outputHandle else {
        throw Org2CLIError.commandFailed(
          status: processExitStatus(),
          message: "The local Org renderer exited before returning HTML."
        )
      }
      let chunk = outputHandle.availableData
      guard !chunk.isEmpty
      else {
        throw Org2CLIError.commandFailed(
          status: processExitStatus(),
          message: "The local Org renderer exited before returning HTML."
        )
      }
      outputBuffer.append(chunk)
    }
  }

  private func processExitStatus() -> Int {
    stateLock.lock()
    let process = self.process
    stateLock.unlock()
    // Foundation raises NSInvalidArgumentException if terminationStatus is
    // queried during the small interval after a pipe closes but before the
    // child has completed termination.
    guard let process, !process.isRunning else { return -1 }
    return Int(process.terminationStatus)
  }

  private func clearActiveRequest(_ id: String) {
    stateLock.lock()
    if activeRequestID == id { activeRequestID = nil }
    stateLock.unlock()
  }

  private func terminate(requestID: String) {
    stateLock.lock()
    let process = activeRequestID == requestID ? self.process : nil
    stateLock.unlock()
    guard let process, process.isRunning else { return }
    stop(process)
  }

  private func resetProcess() {
    stateLock.lock()
    let process = self.process
    self.process = nil
    activeRequestID = nil
    let inputHandle = self.inputHandle
    self.inputHandle = nil
    let outputHandle = self.outputHandle
    self.outputHandle = nil
    outputBuffer.removeAll(keepingCapacity: true)
    stateLock.unlock()

    if let process, process.isRunning { stop(process) }
    try? inputHandle?.close()
    try? outputHandle?.close()
  }

  private func stop(_ process: Process) {
    guard process.isRunning else { return }
    let identifier = process.processIdentifier
    let reference = Org2HTMLRenderProcessReference(process)
    process.terminate()
    // A cancelled view must not leave the serial renderer lane blocked behind
    // a child that ignores SIGTERM. Escalation is bounded and process-scoped.
    DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 0.2) {
      if reference.process.isRunning {
        _ = Darwin.kill(identifier, SIGKILL)
      }
    }
  }
}
