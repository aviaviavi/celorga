import Foundation
import os

/// Per-step timing for an AI chat turn, measured from the moment the user
/// sent the message. Read it with:
///
///     log show --last 10m --predicate 'subsystem == "org.org2.workspace" AND category == "AIChatDispatch"'
///
/// Each line names the step, the thread, and the milliseconds since send, so
/// a slow "Connecting to …" can be attributed to queueing, preparation, the
/// runtime launch, or the runtime's first event.
enum AIChatDispatchTiming {
  static let logger = Logger(subsystem: "org.org2.workspace", category: "AIChatDispatch")

  static func milliseconds(since sentAt: Date, now: Date = Date()) -> Int {
    max(0, Int((now.timeIntervalSince(sentAt) * 1000).rounded()))
  }

  static func record(_ step: String, threadID: UUID, sentAt: Date?, now: Date = Date()) {
    guard let sentAt else { return }
    let elapsed = milliseconds(since: sentAt, now: now)
    logger.notice("turn \(threadID.uuidString.lowercased(), privacy: .public) \(step, privacy: .public) +\(elapsed, privacy: .public)ms")
  }
}

/// Why guidance meant to steer a running turn was queued as a follow-up
/// instead. Read it with:
///
///     log show --last 1d --predicate 'subsystem == "org.org2.workspace" AND category == "AIChatSteer"'
enum AIChatSteerDiagnostics {
  static let logger = Logger(subsystem: "org.org2.workspace", category: "AIChatSteer")

  static func queued(_ messageID: UUID?, threadID: UUID, reason: String) {
    let message = messageID.map { " \($0.uuidString.lowercased())" } ?? ""
    logger.notice("steer\(message, privacy: .public) in \(threadID.uuidString.lowercased(), privacy: .public) queued as a follow-up: \(reason, privacy: .public)")
  }
}

/// Why a send this host accepted from the inbox (`celorga thread send` or
/// `thread create`) did not start a turn right away. Read it with:
///
///     log show --last 1d --predicate 'subsystem == "org.org2.workspace" AND category == "AIChatInbox"'
enum AIChatInboxDiagnostics {
  static let logger = Logger(subsystem: "org.org2.workspace", category: "AIChatInbox")

  static func notStarted(_ messageID: UUID, threadID: UUID, reason: String) {
    logger.notice("inbox send \(messageID.uuidString.lowercased(), privacy: .public) in \(threadID.uuidString.lowercased(), privacy: .public) did not start: \(reason, privacy: .public)")
  }
}
