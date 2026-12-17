import Foundation

/// A quiet automation run: its prompt declares that the automation does not
/// notify for each run, so the reply stays silent unless it asks for the
/// person. The declaration travels in the prompt, which every host that
/// syncs the chat can read, so no extra thread field is needed.
enum AutomationQuietRun {
  static let modeHeader = "ORG2_WORKFLOW_NOTIFY:"
  static let notifyRequestPrefix = "ORG2_NOTIFY:"

  /// The quiet mode of the automation run that opened this chat, or nil when
  /// the chat is not an automation run or its runs notify normally.
  static func mode(in messages: [AIChatMessage]) -> AgentWorkflowNotifyMode? {
    guard let prompt = messages.first(where: { $0.role == .user }),
          prompt.provenance?.originClient == .automation
    else { return nil }
    return mode(inPrompt: prompt.content)
  }

  /// Reads the header Celorga writes above the automation's own instructions.
  /// Lines after `Automation prompt:` belong to the person and are ignored.
  static func mode(inPrompt prompt: String) -> AgentWorkflowNotifyMode? {
    for line in prompt.components(separatedBy: .newlines) {
      let trimmed = line.trimmingCharacters(in: .whitespaces)
      if trimmed == "Automation prompt:" { return nil }
      guard trimmed.hasPrefix(modeHeader) else { continue }
      let value = trimmed.dropFirst(modeHeader.count).trimmingCharacters(in: .whitespaces)
      guard let mode = AgentWorkflowNotifyMode(rawValue: value), mode != .everyRun else { return nil }
      return mode
    }
    return nil
  }

  /// The reason a reply gives for notifying the person: a whole line
  /// `ORG2_NOTIFY: reason`. Quoted or embedded text is not a request.
  static func notifyRequest(in reply: String) -> String? {
    for line in reply.components(separatedBy: .newlines) {
      let trimmed = line.trimmingCharacters(in: .whitespaces)
      guard trimmed.hasPrefix(notifyRequestPrefix) else { continue }
      let reason = trimmed.dropFirst(notifyRequestPrefix.count).trimmingCharacters(in: .whitespaces)
      if !reason.isEmpty { return reason }
    }
    return nil
  }
}
