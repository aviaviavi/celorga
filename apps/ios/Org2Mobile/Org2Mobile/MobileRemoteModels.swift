import Foundation

enum MobileRemoteNotification {
  static let replyCategory = "org2.thread.reply"
  static let pendingReplyThreadIDKey = "Org2Mobile.remote.pendingReplyThreadID.v1"
  static let deviceTokenKey = "Org2Mobile.remote.apnsDeviceToken.v1"
  static let pushEnvironmentKey = "Org2Mobile.remote.apnsEnvironment.v1"
}

enum MobileRemoteWire {
  static let version = 2
  static let defaultPort: UInt16 = 48_922

  static func encoder() -> JSONEncoder {
    let encoder = JSONEncoder()
    encoder.dateEncodingStrategy = .iso8601
    return encoder
  }

  static func decoder() -> JSONDecoder {
    let decoder = JSONDecoder()
    decoder.dateDecodingStrategy = .iso8601
    return decoder
  }
}

struct MobileRemoteSavedHost: Codable, Hashable, Identifiable {
  let id: UUID
  var name: String
  let endpoint: String
}

struct MobileRemoteServerStatus: Codable, Hashable {
  let protocolVersion: Int
  let serverName: String
  let hostRef: String?
  let hostKind: String?
  let corpusName: String?
  let threadCount: Int
  let runningThreadCount: Int
  let aiChatDestinations: [MobileRemoteAIDestination]?
  let pushNotificationsSupported: Bool?
  let pushNotificationsConfigured: Bool?
  let supportsClientThreadIDs: Bool?
  /// The host serves `GET /v1/threads/ID/outputs`.
  let supportsThreadOutputs: Bool?
  /// The host can move a new, empty chat to another agent.
  let supportsThreadDestinationChange: Bool?
  /// The host serves the corpus to this phone, which keeps no copy of it.
  let supportsCorpusAccess: Bool?
  /// The host renders an Org presentation to a slide PDF (`POST /v1/files/slides`).
  let supportsSlidePreview: Bool?
  var supportsDailyNotes: Bool? = nil
}

struct MobileRemotePushRegistrationRequest: Codable {
  let deviceToken: String?
  let environment: String?
  let enabled: Bool
}

struct MobileRemotePushRegistrationResponse: Codable {
  let enabled: Bool
  let providerConfigured: Bool
}

struct MobileRemotePushToTalkRegistrationRequest: Codable {
  let pushToken: String?
  let environment: String?
  let enabled: Bool
  /// The host sends no audio approval pushes before this time. `nil` allows prompts.
  let quietUntil: Date?
}

struct MobileRemoteAudioApprovalSnoozeRequest: Codable {
  let runID: String
  let approvalID: String
  let fingerprint: String
  let until: Date
}

/// Snooze (`until` set) or wake (`until == nil`) one queue approval on the Mac.
struct MobileRemoteApprovalSnoozeRequest: Codable {
  let until: Date?
  let runID: String?
  let approvalID: String?
  let fingerprint: String?
}

struct MobileRemoteAudioApprovalSnoozeResponse: Codable {
  let snoozedUntil: Date
}

struct MobileRemotePushToTalkRegistrationResponse: Codable {
  let enabled: Bool
  let providerConfigured: Bool
}

struct MobileRemoteAIDestination: Codable, Hashable, Identifiable {
  let id: String
  let name: String
  let mention: String
  let runtime: String
  /// The machine the agent runs on ("Studio", "Laptop"). Nil for providers
  /// and from hosts that predate machine grouping.
  var machineName: String? = nil
  /// An agent on another machine that the host adds as a destination the
  /// first time this phone uses it.
  var isAvailableToAdd: Bool? = nil

  /// The name inside its machine's group: "Codex" under "Studio" rather
  /// than "Codex · Studio".
  var nameWithinMachine: String {
    guard let machineName, name.hasSuffix(" · \(machineName)") else { return name }
    return String(name.dropLast(machineName.count + 3))
  }

  /// The name with its machine, so two machines' "Codex" stay distinct.
  var nameWithMachine: String {
    guard let machineName, !name.localizedCaseInsensitiveContains(machineName) else { return name }
    return "\(name) · \(machineName)"
  }
}

/// Destinations grouped by the machine their agent runs on. Machines keep the
/// host's order; providers that run nowhere in particular come last.
struct MobileRemoteDestinationGroup: Identifiable {
  let title: String?
  let destinations: [MobileRemoteAIDestination]
  var id: String { title ?? "" }

  static func grouping(_ destinations: [MobileRemoteAIDestination]) -> [MobileRemoteDestinationGroup] {
    guard destinations.contains(where: { $0.machineName != nil }) else {
      return destinations.isEmpty ? [] : [MobileRemoteDestinationGroup(title: nil, destinations: destinations)]
    }
    var order: [String] = []
    var byMachine: [String: [MobileRemoteAIDestination]] = [:]
    for destination in destinations {
      let key = destination.machineName ?? ""
      if byMachine[key] == nil { order.append(key) }
      byMachine[key, default: []].append(destination)
    }
    let keys = order.filter { !$0.isEmpty } + order.filter(\.isEmpty)
    return keys.map { key in
      MobileRemoteDestinationGroup(
        title: key.isEmpty ? "Other" : key,
        destinations: byMachine[key] ?? []
      )
    }
  }
}

struct MobileRemotePairRequest: Codable {
  let code: String
  let deviceName: String
}

struct MobileRemotePairResponse: Codable {
  let protocolVersion: Int
  let serverName: String
  let deviceID: UUID
  let accessToken: String
}

struct MobileRemoteCreateThreadRequest: Codable {
  let runtime: String
  let destinationID: String?
  let projectID: String?
  var threadID: UUID? = nil
}

struct MobileRemoteUpdateThreadProjectRequest: Codable {
  let projectID: String
  let isMember: Bool
}

struct MobileRemoteSendMessageRequest: Codable {
  let content: String
  let attachments: [MobileRemoteAttachment]
  let delivery: String?
}

struct MobileRemoteAttachment: Codable, Hashable, Identifiable {
  let id = UUID()
  let fileName: String
  let mimeType: String
  let data: Data

  init(fileName: String, mimeType: String, data: Data) {
    self.fileName = fileName
    self.mimeType = mimeType
    self.data = data
  }

  enum CodingKeys: String, CodingKey {
    case fileName
    case mimeType
    case data
  }
}

struct MobileRemoteFilePreviewRequest: Codable, Hashable {
  let path: String
  let line: Int?
}

struct MobileRemoteImageRequest: Codable, Hashable {
  let path: String
}

struct MobileRemoteImage: Codable, Hashable {
  let relativePath: String
  let mimeType: String
  let data: Data
}

struct MobileRemoteFilePreview: Codable, Hashable {
  let title: String
  let relativePath: String
  let startLine: Int
  let highlightedLine: Int?
  let content: String
}

// MARK: Host corpus access

struct MobileRemoteCorpusFile: Codable, Hashable, Sendable {
  let path: String
  let byteCount: Int64?
  let modifiedAt: Date?
}

struct MobileRemoteCorpusCatalog: Codable, Hashable, Sendable {
  let corpusName: String
  let todoSequences: [String]
  let files: [MobileRemoteCorpusFile]
}

struct MobileRemoteCorpusSearchRequest: Codable, Hashable {
  let query: String
  let limit: Int?
}

struct MobileRemoteCorpusSearchResult: Codable, Hashable, Sendable {
  let path: String
  let line: Int
  let title: String
  let parent: String
  let nodeID: String
  let snippet: String
}

struct MobileRemoteCorpusSearchResponse: Codable, Hashable {
  let results: [MobileRemoteCorpusSearchResult]
}

struct MobileRemoteResolveIDRequest: Codable, Hashable {
  let id: String
}

struct MobileRemoteDailyNoteRequest: Codable, Hashable {
  let date: String
}

struct MobileRemoteResolvedLocation: Codable, Hashable {
  let path: String
  let line: Int
}

struct MobileRemoteFileDownloadRequest: Codable, Hashable {
  let path: String
}

struct MobileRemoteFileDownload: Codable, Hashable {
  let relativePath: String
  let modifiedAt: Date?
  let data: Data
}

struct MobileRemoteCaptureRequest: Codable, Hashable {
  let entryID: String
  let content: String
}

struct MobileRemoteCaptureAttachmentRequest: Codable, Hashable {
  let entryID: String
  let filename: String
  let data: Data
}

struct MobileRemoteCaptureResponse: Codable, Hashable {
  let accepted: Bool
  let path: String
  let duplicate: Bool
}

/// The files a thread edited or linked, mirroring the Mac's Outputs chip.
/// Paths are corpus-relative when the file lives in the host corpus.
struct MobileRemoteThreadOutputs: Codable, Hashable {
  let threadID: UUID
  let folderName: String?
  let folderDisplayPath: String?
  let isTruncated: Bool
  let maxGroups: Int
  let groups: [MobileRemoteThreadOutputGroup]

  var isEmpty: Bool { groups.isEmpty }
  var groupsInFolder: [MobileRemoteThreadOutputGroup] { groups.filter(\.isInFolder) }
  var groupsOutsideFolder: [MobileRemoteThreadOutputGroup] { groups.filter { !$0.isInFolder } }
  var staleCount: Int { groups.filter { !$0.staleFormats.isEmpty }.count }

  /// "acme · 3 outputs", the same label as the Mac chip.
  var chipCountText: String {
    let count = groupsInFolder.count
    return "\(count)\(isTruncated ? "+" : "") output\(count == 1 && !isTruncated ? "" : "s")"
  }
}

struct MobileRemoteThreadOutputGroup: Codable, Hashable, Identifiable {
  let id: String
  let title: String
  let isInFolder: Bool
  let exists: Bool
  let wasCreated: Bool
  let editCount: Int
  let linkCount: Int
  let activitySummary: String
  let staleFormats: [String]
  let lastMessageID: UUID?
  let files: [MobileRemoteThreadOutputFile]

  var primary: MobileRemoteThreadOutputFile? { files.first(where: \.isPrimary) ?? files.first }
}

struct MobileRemoteThreadOutputFile: Codable, Hashable, Identifiable {
  let path: String
  let displayPath: String
  let fileExtension: String
  let isInCorpus: Bool
  let exists: Bool
  let isSibling: Bool
  let isPrimary: Bool
  let isStale: Bool

  var id: String { path }
  /// Text formats open in the corpus reader (synced copy first, then the Mac).
  var opensInReader: Bool { exists && isInCorpus && !MobileRemoteThreadOutputFile.binaryExtensions.contains(fileExtension) }
  static let binaryExtensions: Set<String> = [
    "pdf", "docx", "odt", "xlsx", "pptx", "key", "pages", "numbers", "zip",
    "png", "jpg", "jpeg", "gif", "webp", "heic", "mp3", "m4a", "wav", "mp4", "mov",
  ]
}

struct MobileRemoteModelOption: Codable, Hashable, Identifiable {
  let id: String
  let label: String
  let detail: String?
  let isDefault: Bool
  /// This model's reasoning levels when they differ from its agent's; nil
  /// when the agent's levels apply or the host predates per-model levels.
  var reasoningOptions: [MobileRemoteReasoningOption]? = nil
  var defaultReasoningEffort: String? = nil
}

struct MobileRemoteThreadConfiguration: Codable, Hashable {
  let threadID: UUID
  let model: String?
  let models: [MobileRemoteModelOption]
  let reasoningEffort: String?
  let reasoningOptions: [MobileRemoteReasoningOption]
  let defaultReasoningEffort: String?
  /// A shared room's per-agent choices; nil for single-agent chats and from
  /// hosts that predate room model control.
  var roomDestinations: [MobileRemoteRoomDestinationConfiguration]? = nil
}

extension MobileRemoteThreadConfiguration {
  /// The reasoning levels for `model` (nil: the default model) before any
  /// chat exists: the model's own levels, or the agent's.
  func reasoningChoices(forModel model: String?) -> (options: [MobileRemoteReasoningOption], defaultEffort: String?) {
    let option = model.flatMap { id in models.first { $0.id == id } } ?? models.first(where: \.isDefault)
    if let own = option?.reasoningOptions {
      return (own, option?.defaultReasoningEffort)
    }
    return (reasoningOptions, defaultReasoningEffort)
  }

  /// A chat's configuration lists its models without their own reasoning
  /// levels and reports levels for the chat's model only. Keep what the
  /// agent's saved list knew, so new chats still offer the right levels.
  func keepingModelReasoning(from previous: MobileRemoteThreadConfiguration?) -> MobileRemoteThreadConfiguration {
    guard let previous else { return self }
    let saved = Dictionary(previous.models.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    let hadDestinationLevels = !previous.reasoningOptions.isEmpty
    return MobileRemoteThreadConfiguration(
      threadID: threadID,
      model: model,
      models: models.map { option in
        guard option.reasoningOptions == nil, let known = saved[option.id], known.reasoningOptions != nil else {
          return option
        }
        var merged = option
        merged.reasoningOptions = known.reasoningOptions
        merged.defaultReasoningEffort = known.defaultReasoningEffort
        return merged
      },
      reasoningEffort: reasoningEffort,
      reasoningOptions: hadDestinationLevels ? previous.reasoningOptions : reasoningOptions,
      defaultReasoningEffort: hadDestinationLevels ? previous.defaultReasoningEffort : defaultReasoningEffort,
      roomDestinations: roomDestinations
    )
  }
}

/// One agent's model and reasoning in a shared room.
struct MobileRemoteRoomDestinationConfiguration: Codable, Hashable, Identifiable {
  let destinationID: String
  let name: String
  let model: String?
  let models: [MobileRemoteModelOption]
  let reasoningEffort: String?
  let reasoningOptions: [MobileRemoteReasoningOption]
  let defaultReasoningEffort: String?
  let error: String?

  var id: String { destinationID }

  var modelLabel: String {
    if let model {
      return models.first(where: { $0.id == model })?.label ?? model
    }
    return models.first(where: \.isDefault)?.label ?? "Default"
  }

  var reasoningLabel: String? {
    guard let effort = reasoningEffort ?? defaultReasoningEffort else { return nil }
    return reasoningOptions.first(where: { $0.id == effort })?.label ?? effort.capitalized
  }
}

struct MobileRemoteUpdateThreadConfigurationRequest: Codable {
  let setting: String
  let value: String?
  /// In a shared room, the agent whose model or reasoning changes.
  var destinationID: String? = nil

  init(model: String?, roomDestinationID: String? = nil) {
    setting = "model"
    value = model
    destinationID = roomDestinationID
  }

  init(reasoningEffort: String?, roomDestinationID: String? = nil) {
    setting = "reasoning"
    value = reasoningEffort
    destinationID = roomDestinationID
  }

  init(destinationID: String) {
    setting = "destination"
    value = destinationID
  }
}

/// Every destination's cached models and reasoning levels on the host.
struct MobileRemoteDestinationConfigurations: Codable, Hashable {
  let destinations: [MobileRemoteDestinationConfiguration]
}

struct MobileRemoteDestinationConfiguration: Codable, Hashable {
  let destinationID: String
  let models: [MobileRemoteModelOption]
  let reasoningOptions: [MobileRemoteReasoningOption]
  let defaultReasoningEffort: String?
}

struct MobileRemoteReasoningOption: Codable, Hashable, Identifiable {
  let id: String
  let label: String
  let detail: String?
}

struct MobileRemoteUpdateThreadStateRequest: Codable {
  let isPinned: Bool?
  let isSettled: Bool?
}

struct MobileRemoteThreadList: Codable {
  let threads: [MobileRemoteThreadSummary]
  let projects: [MobileRemoteProjectSummary]?
  /// Sent back as `?since=`; nil from hosts without change-only lists.
  var cursor: String? = nil
  /// True when `threads` holds only the summaries that changed.
  var isDelta: Bool? = nil
  var removedThreadIDs: [UUID]? = nil

  /// Applies a host response to the list the phone already has.
  static func merged(
    current: [MobileRemoteThreadSummary],
    currentProjects: [MobileRemoteProjectSummary],
    response: MobileRemoteThreadList
  ) -> (threads: [MobileRemoteThreadSummary], projects: [MobileRemoteProjectSummary]) {
    guard response.isDelta == true else { return (response.threads, response.projects ?? []) }
    let removed = Set(response.removedThreadIDs ?? [])
    let changed = Dictionary(response.threads.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
    var seen = Set<UUID>()
    var threads: [MobileRemoteThreadSummary] = []
    threads.reserveCapacity(current.count + response.threads.count)
    for thread in current where !removed.contains(thread.id) && seen.insert(thread.id).inserted {
      threads.append(changed[thread.id] ?? thread)
    }
    threads += response.threads.filter { !removed.contains($0.id) && seen.insert($0.id).inserted }
    if !response.threads.isEmpty {
      // The host's display order: open before settled, pinned first, newest first.
      threads = threads.enumerated().sorted { lhs, rhs in
        let a = lhs.element, b = rhs.element
        if a.isSettled != b.isSettled { return !a.isSettled }
        if a.isPinned != b.isPinned { return a.isPinned }
        if a.updatedAt != b.updatedAt { return a.updatedAt > b.updatedAt }
        return lhs.offset < rhs.offset
      }.map(\.element)
    }
    return (threads, response.projects ?? currentProjects)
  }
}

/// The last thread list from one host, saved so the app opens with it.
struct MobileRemoteCachedThreadList: Codable {
  let cursor: String?
  let threads: [MobileRemoteThreadSummary]
  let projects: [MobileRemoteProjectSummary]
}

struct MobileRemoteProjectSummary: Codable, Hashable, Identifiable {
  let id: String
  let title: String
  let color: String
  let threadIDs: [UUID]

  func contains(_ threadID: UUID) -> Bool {
    threadIDs.contains(threadID)
  }
}

struct MobileRemoteThreadSummary: Codable, Hashable, Identifiable {
  let id: UUID
  let title: String
  let runtime: String
  let destinationID: String?
  let destinationName: String?
  let isSharedRoom: Bool?
  let model: String?
  let updatedAt: Date
  let isSettled: Bool
  let isPinned: Bool
  let isRunning: Bool
  let unreadMessageCount: Int
  let preview: String?
  let latestAssistantMessageID: UUID?
  let latestAssistantPreview: String?
  /// The OpenOrg host running (or that last ran) the conversation.
  var executionHostName: String? = nil
}

extension MobileRemoteThreadSummary {
  /// The same chat addressed to another agent, before the host confirms it.
  func movingTo(_ destination: MobileRemoteAIDestination) -> MobileRemoteThreadSummary {
    MobileRemoteThreadSummary(
      id: id,
      title: title,
      runtime: destination.runtime,
      destinationID: destination.id,
      destinationName: destination.name,
      isSharedRoom: isSharedRoom,
      model: nil,
      updatedAt: updatedAt,
      isSettled: isSettled,
      isPinned: isPinned,
      isRunning: isRunning,
      unreadMessageCount: unreadMessageCount,
      preview: preview,
      latestAssistantMessageID: latestAssistantMessageID,
      latestAssistantPreview: latestAssistantPreview,
      executionHostName: executionHostName
    )
  }
}

extension Array where Element == MobileRemoteThreadSummary {
  /// Running chats first, then the rest, each group keeping the host's order
  /// (pinned, then most recent). Matches the Mac sidebar's Running group.
  var runningFirst: [MobileRemoteThreadSummary] {
    filter(\.isRunning) + filter { !$0.isRunning }
  }
}

struct MobileRemoteThreadDetail: Codable, Hashable {
  let thread: MobileRemoteThreadSummary
  let messages: [MobileRemoteChatMessage]
  let activeDestinationName: String?
  let streamingReply: String
  let reasoning: String
  let activities: [MobileRemoteActivity]
  let connectionState: String
  let connectionDetail: String?
}

struct MobileRemoteChatMessage: Codable, Hashable, Identifiable {
  let id: UUID
  let role: String
  let content: String
  let attachmentNames: [String]
  let createdAt: Date
  let deliveryStatus: String
  let deliveryKind: String?
  let sendFailure: String?
  let authorRuntime: String?
  let authorDestinationID: String?
  let authorDestinationName: String?
  let audience: String?
  let audienceDestinationNames: [String]?
  let isRoomDispatchCopy: Bool?
  let roomRoundID: UUID?
  /// Where the message came from and which host handled it.
  var provenanceCaption: String? = nil
  var originClient: String? = nil
  var originDeviceName: String? = nil
  var receivedByHostName: String? = nil
  var executionHostName: String? = nil
}

struct MobileRemoteActivity: Codable, Hashable, Identifiable {
  let id: String
  let title: String
  let detail: String?
  let status: String
  let updatedAt: Date
}

struct MobileRemoteMutationResponse: Codable {
  let accepted: Bool
  let threadID: UUID?
}

struct MobileRemoteWorkspaceSnapshot: Codable, Hashable {
  let updatedAt: Date
  let agenda: [MobileRemoteAgendaItem]
  let approvals: [MobileRemoteApprovalItem]
  let workflows: [MobileRemoteWorkflowItem]
  let approvalDecisionReceipt: MobileRemoteApprovalDecisionReceipt?
  var approvalHistory: [MobileRemoteApprovalHistoryItem]? = nil
  /// Pending approvals hidden until their snooze ends. Older Macs omit it.
  var snoozedApprovals: [MobileRemoteApprovalItem]? = nil
}

struct MobileRemoteApprovalHistoryItem: Codable, Hashable, Identifiable {
  var id: String { "\(runID):\(approvalID)" }
  let runID: String
  let approvalID: String
  let title: String
  let status: String
  let decidedAt: String?
  let decidedBy: String?
  let decisionNote: String?
}

struct MobileRemoteApprovalDecisionReceipt: Codable, Hashable {
  let runID: String
  let approvalID: String
  let decision: String
  let runStatus: String
  let pendingApprovalCount: Int
  let continuation: String
  let receipt: String?
  let duplicate: Bool?
}

struct MobileRemoteAgendaItem: Codable, Hashable, Identifiable {
  let id: String
  let title: String
  let todo: String
  let file: String
  let line: Int
  let date: String
  let kind: String
  let tags: [String]
  let body: String
  let priority: String?
  let time: String?
  let effort: String?

  var localEntry: AgendaEntry {
    let normalizedKind: OrgPlanningKind
    switch kind.lowercased() {
    case let value where value.contains("deadline"):
      normalizedKind = .deadline
    case let value where value.contains("timestamp"):
      normalizedKind = .timestamp
    default:
      normalizedKind = .scheduled
    }
    return AgendaEntry(
      id: id,
      title: title,
      todo: todo,
      file: file,
      line: line,
      date: date,
      kind: normalizedKind,
      tags: tags,
      body: body
    )
  }
}

struct MobileRemoteApprovalItem: Codable, Hashable, Identifiable {
  let id: String
  let title: String
  let status: String
  let todo: String?
  let level: Int?
  let file: String
  let line: Int
  let sourceID: String?
  let properties: [String: String]
  let body: String
  let tags: [String]
  let kind: String?
  let runID: String?
  let approvalID: String?
  let fingerprint: String?
  let action: String?
  let riskClass: String?
  let requestedRole: String?
  let requestedFrom: String?
  let requestedAt: String?
  let runGoal: String?
  let runStatus: String?
  let runDecisionEffect: String?
  var priority: String? = nil
  var snoozedUntil: String? = nil

  var localEntry: ApprovalEntry {
    ApprovalEntry(
      id: id,
      title: title,
      status: status,
      todo: todo,
      level: level,
      file: file,
      line: line,
      sourceID: sourceID,
      properties: properties,
      body: body,
      tags: tags,
      kind: kind,
      runID: runID,
      approvalID: approvalID,
      fingerprint: fingerprint,
      action: action,
      riskClass: riskClass,
      requestedFrom: requestedFrom,
      requestedAt: requestedAt,
      priority: priority,
      snoozedUntil: snoozedUntil
    )
  }
}

struct MobileRemoteWorkflowInput: Codable, Hashable, Identifiable {
  let id: String
  let description: String
  let required: Bool
  let defaultValue: String?
}

struct MobileRemoteWorkflowItem: Codable, Hashable, Identifiable {
  let id: String
  let title: String
  let description: String
  let state: String
  let riskClass: String
  let scheduleSummary: String
  let file: String
  let agentRef: String?
  let goalRef: String?
  let inputs: [MobileRemoteWorkflowInput]
}

struct MobileRemoteAgendaStatusRequest: Codable {
  let status: String
}

struct MobileRemoteApprovalDecisionRequest: Codable {
  let decision: String
  let note: String?
  let endStatus: String?
  // Optional exact identity. The host refuses the decision if the current approval differs.
  var runID: String?
  var approvalID: String?
  var fingerprint: String?
  // Provenance key recorded on the approval; replaying it returns the original receipt.
  var receipt: String?
}

struct MobileRemoteWorkflowStateRequest: Codable {
  let state: String
}

struct MobileRemoteWorkflowRunRequest: Codable {
  let inputs: [String: String]
}

enum MobileExternalThreadHarness: String, Codable, CaseIterable, Identifiable {
  case codex

  var id: String { rawValue }

  var title: String {
    switch self {
    case .codex: "Codex"
    }
  }

  var systemImage: String {
    switch self {
    case .codex: "chevron.left.forwardslash.chevron.right"
    }
  }
}

struct MobileExternalThreadSummary: Codable, Hashable, Identifiable {
  let harness: MobileExternalThreadHarness
  let externalID: String
  let title: String
  let preview: String?
  let workspacePath: String?
  let source: String?
  let modelProvider: String?
  let createdAt: Date
  let updatedAt: Date
  let status: String
  let isPinned: Bool

  var id: String { "\(harness.rawValue):\(externalID)" }
}

struct MobileExternalThreadMessage: Codable, Hashable, Identifiable {
  enum Role: String, Codable {
    case user
    case assistant
  }

  let id: String
  let role: Role
  let content: String
  let createdAt: Date
}

struct MobileExternalThreadDetail: Codable, Hashable {
  let thread: MobileExternalThreadSummary
  let messages: [MobileExternalThreadMessage]
}

struct MobileExternalThreadList: Codable, Hashable {
  let threads: [MobileExternalThreadSummary]
}

struct MobileRemoteErrorEnvelope: Codable {
  let error: String
}

/// Identity-only diagnostic receipt. The host replaces deviceID and observedAt from the
/// authenticated connection; a simulator receipt can never prove physical playback.
public struct MobileRemoteAudioApprovalDeliveryRecord: Codable, Hashable, Sendable {
  public let deliveryID: UUID
  public let runID: String
  public let approvalID: String
  public let fingerprint: String
  public let stage: String
  public let simulated: Bool
  public let headset: Bool?
  /// Optional bounded route/app-state context (port types, app state, failure reason).
  /// Never approval text, transcripts, or credentials.
  public let detail: String?
  public let deviceID: UUID?
  public let observedAt: Date?

  public init(deliveryID: UUID, runID: String, approvalID: String, fingerprint: String,
              stage: String, simulated: Bool, headset: Bool? = nil, detail: String? = nil,
              deviceID: UUID? = nil, observedAt: Date? = nil) {
    self.deliveryID = deliveryID; self.runID = runID; self.approvalID = approvalID
    self.fingerprint = fingerprint; self.stage = stage; self.simulated = simulated
    self.headset = headset; self.detail = detail; self.deviceID = deviceID; self.observedAt = observedAt
  }
}

public struct MobileRemoteAudioApprovalProbeRequest: Codable, Sendable {
  public let runID: String
  public let approvalID: String
  public let fingerprint: String
  public let deviceID: UUID?
}
