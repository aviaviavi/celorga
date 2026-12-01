import Foundation

public enum MobileRemoteProtocol {
  public static let version = 2
  public static let defaultPort: UInt16 = 48_922

  public static func encoder() -> JSONEncoder {
    let encoder = JSONEncoder()
    encoder.dateEncodingStrategy = .iso8601
    encoder.outputFormatting = [.sortedKeys]
    return encoder
  }

  public static func decoder() -> JSONDecoder {
    let decoder = JSONDecoder()
    decoder.dateDecodingStrategy = .iso8601
    return decoder
  }
}

public struct MobileRemoteServerStatus: Codable, Hashable, Sendable {
  public let protocolVersion: Int
  public let serverName: String
  public let hostRef: String?
  public let hostKind: String?
  public let corpusName: String?
  public let threadCount: Int
  public let runningThreadCount: Int
  public let aiChatDestinations: [MobileRemoteAIDestination]?
  public let pushNotificationsSupported: Bool?
  public let pushNotificationsConfigured: Bool?
  /// The host accepts a client-chosen `threadID` when creating a chat, so the
  /// phone can open the new thread before the round trip completes.
  public let supportsClientThreadIDs: Bool?
  /// The host can publish a live read-only link for a thread it stores.
  public let supportsThreadSharing: Bool?
  /// The host can persist and serve sealed document exports from paired clients.
  public let supportsDocumentPublishing: Bool?
  /// The host serves `GET /v1/threads/ID/outputs`.
  public let supportsThreadOutputs: Bool?
  /// The host accepts external-source credentials from a paired client
  /// (`PUT|DELETE /v1/sources/ID/credential`) and runs source syncs on
  /// request (`POST /v1/sources/ID/sync`).
  public let supportsSourceCredentials: Bool?
  /// `POST /v1/threads/ID/configuration` accepts `setting: "destination"`,
  /// which moves a new, empty chat to another agent.
  public let supportsThreadDestinationChange: Bool?
  /// The host serves the corpus to a phone that keeps no copy of it:
  /// `GET /v1/corpus/files`, `POST /v1/corpus/search`, `POST /v1/corpus/resolve-id`,
  /// `POST /v1/files/download`, and `POST /v1/capture` (+ `/v1/capture/attachment`).
  public let supportsCorpusAccess: Bool?
  /// The host renders an Org presentation to a slide PDF for the phone
  /// (`POST /v1/files/slides`, the same Beamer renderer as the Mac preview).
  public let supportsSlidePreview: Bool?
  /// The host opens (and creates, unless that is turned off) the daily note
  /// for a date: `POST /v1/corpus/daily-note`.
  public let supportsDailyNotes: Bool?

  public init(
    protocolVersion: Int = MobileRemoteProtocol.version,
    serverName: String,
    hostRef: String? = nil,
    hostKind: String? = nil,
    corpusName: String?,
    threadCount: Int,
    runningThreadCount: Int,
    aiChatDestinations: [MobileRemoteAIDestination]? = nil,
    pushNotificationsSupported: Bool? = nil,
    pushNotificationsConfigured: Bool? = nil,
    supportsClientThreadIDs: Bool? = true,
    supportsThreadSharing: Bool? = true,
    supportsDocumentPublishing: Bool? = true,
    supportsThreadOutputs: Bool? = true,
    supportsSourceCredentials: Bool? = true,
    supportsThreadDestinationChange: Bool? = true,
    supportsCorpusAccess: Bool? = true,
    supportsSlidePreview: Bool? = true,
    supportsDailyNotes: Bool? = true
  ) {
    self.supportsDailyNotes = supportsDailyNotes
    self.supportsSlidePreview = supportsSlidePreview
    self.supportsCorpusAccess = supportsCorpusAccess
    self.supportsThreadDestinationChange = supportsThreadDestinationChange
    self.supportsSourceCredentials = supportsSourceCredentials
    self.supportsThreadOutputs = supportsThreadOutputs
    self.supportsClientThreadIDs = supportsClientThreadIDs
    self.supportsThreadSharing = supportsThreadSharing
    self.supportsDocumentPublishing = supportsDocumentPublishing
    self.protocolVersion = protocolVersion
    self.serverName = serverName
    self.hostRef = hostRef
    self.hostKind = hostKind
    self.corpusName = corpusName
    self.threadCount = threadCount
    self.runningThreadCount = runningThreadCount
    self.aiChatDestinations = aiChatDestinations
    self.pushNotificationsSupported = pushNotificationsSupported
    self.pushNotificationsConfigured = pushNotificationsConfigured
  }
}

public struct MobileRemotePushRegistrationRequest: Codable, Hashable, Sendable {
  public let deviceToken: String?
  public let environment: String?
  public let enabled: Bool

  public init(deviceToken: String?, environment: String?, enabled: Bool) {
    self.deviceToken = deviceToken
    self.environment = environment
    self.enabled = enabled
  }
}

public struct MobileRemotePushRegistrationResponse: Codable, Hashable, Sendable {
  public let enabled: Bool
  public let providerConfigured: Bool

  public init(enabled: Bool, providerConfigured: Bool) {
    self.enabled = enabled
    self.providerConfigured = providerConfigured
  }
}

public struct MobileRemotePushToTalkRegistrationRequest: Codable, Hashable, Sendable {
  public let pushToken: String?
  public let environment: String?
  public let enabled: Bool
  /// Quiet or snoozed until this time. The host sends no audio approval pushes
  /// to this device before then. `nil` means prompts are allowed.
  public let quietUntil: Date?

  public init(pushToken: String?, environment: String?, enabled: Bool, quietUntil: Date? = nil) {
    self.pushToken = pushToken
    self.environment = environment
    self.enabled = enabled
    self.quietUntil = quietUntil
  }
}

/// "Later" for one exact prompt. The host skips this exact approval until `until`
/// and moves on to the next pending approval, so a snooze never blocks other agents.
public struct MobileRemoteAudioApprovalSnoozeRequest: Codable, Hashable, Sendable {
  public let runID: String
  public let approvalID: String
  public let fingerprint: String
  public let until: Date

  public init(runID: String, approvalID: String, fingerprint: String, until: Date) {
    self.runID = runID
    self.approvalID = approvalID
    self.fingerprint = fingerprint
    self.until = until
  }
}

public struct MobileRemoteAudioApprovalSnoozeResponse: Codable, Hashable, Sendable {
  public let snoozedUntil: Date

  public init(snoozedUntil: Date) {
    self.snoozedUntil = snoozedUntil
  }
}

public struct MobileRemotePushToTalkRegistrationResponse: Codable, Hashable, Sendable {
  public let enabled: Bool
  public let providerConfigured: Bool

  public init(enabled: Bool, providerConfigured: Bool) {
    self.enabled = enabled
    self.providerConfigured = providerConfigured
  }
}

public struct MobileRemoteAIDestination: Codable, Hashable, Identifiable, Sendable {
  public let id: String
  public let name: String
  public let mention: String
  public let runtime: String
  /// The machine the agent runs on ("Studio", "Laptop"), for grouping the
  /// phone's pickers. Nil for providers and from older hosts.
  public let machineName: String?
  /// An agent on another machine that the host adds as a destination the
  /// first time the phone uses it. Nil for configured destinations.
  public let isAvailableToAdd: Bool?

  public init(
    id: String,
    name: String,
    mention: String,
    runtime: String,
    machineName: String? = nil,
    isAvailableToAdd: Bool? = nil
  ) {
    self.id = id
    self.name = name
    self.mention = mention
    self.runtime = runtime
    self.machineName = machineName
    self.isAvailableToAdd = isAvailableToAdd
  }
}

public struct MobileRemotePairRequest: Codable, Hashable, Sendable {
  public let code: String
  public let deviceName: String

  public init(code: String, deviceName: String) {
    self.code = code
    self.deviceName = deviceName
  }
}

public struct MobileRemotePairResponse: Codable, Hashable, Sendable {
  public let protocolVersion: Int
  public let serverName: String
  public let deviceID: UUID
  public let accessToken: String

  public init(
    protocolVersion: Int = MobileRemoteProtocol.version,
    serverName: String,
    deviceID: UUID,
    accessToken: String
  ) {
    self.protocolVersion = protocolVersion
    self.serverName = serverName
    self.deviceID = deviceID
    self.accessToken = accessToken
  }
}

public struct MobileRemoteCreateThreadRequest: Codable, Hashable, Sendable {
  public let runtime: String
  public let destinationID: String?
  public let projectID: String?
  public let threadID: UUID?

  public init(
    runtime: String,
    destinationID: String? = nil,
    projectID: String? = nil,
    threadID: UUID? = nil
  ) {
    self.runtime = runtime
    self.destinationID = destinationID
    self.projectID = projectID
    self.threadID = threadID
  }
}

public struct MobileRemoteUpdateThreadProjectRequest: Codable, Hashable, Sendable {
  public let projectID: String
  public let isMember: Bool

  public init(projectID: String, isMember: Bool) {
    self.projectID = projectID
    self.isMember = isMember
  }
}

public struct MobileRemoteSendMessageRequest: Codable, Hashable, Sendable {
  public let content: String
  public let attachments: [MobileRemoteAttachment]
  public let delivery: String?

  public init(
    content: String,
    attachments: [MobileRemoteAttachment] = [],
    delivery: String? = nil
  ) {
    self.content = content
    self.attachments = attachments
    self.delivery = delivery
  }
}

public struct MobileRemoteAttachment: Codable, Hashable, Sendable {
  public let fileName: String
  public let mimeType: String
  public let data: Data

  public init(fileName: String, mimeType: String, data: Data) {
    self.fileName = fileName
    self.mimeType = mimeType
    self.data = data
  }
}

public struct MobileRemoteFilePreviewRequest: Codable, Hashable, Sendable {
  public let path: String
  public let line: Int?

  public init(path: String, line: Int? = nil) {
    self.path = path
    self.line = line
  }
}

public struct MobileRemoteImageRequest: Codable, Hashable, Sendable {
  public let path: String

  public init(path: String) {
    self.path = path
  }
}

/// Image bytes travel base64-encoded through JSON's default `Data` strategy.
public struct MobileRemoteImage: Codable, Hashable, Sendable {
  public let relativePath: String
  public let mimeType: String
  public let data: Data

  public init(relativePath: String, mimeType: String, data: Data) {
    self.relativePath = relativePath
    self.mimeType = mimeType
    self.data = data
  }
}

public struct MobileRemoteFilePreview: Codable, Hashable, Sendable {
  public let title: String
  public let relativePath: String
  public let startLine: Int
  public let highlightedLine: Int?
  public let content: String

  public init(
    title: String,
    relativePath: String,
    startLine: Int,
    highlightedLine: Int?,
    content: String
  ) {
    self.title = title
    self.relativePath = relativePath
    self.startLine = startLine
    self.highlightedLine = highlightedLine
    self.content = content
  }
}

public struct MobileRemoteModelOption: Codable, Hashable, Identifiable, Sendable {
  public let id: String
  public let label: String
  public let detail: String?
  public let isDefault: Bool
  /// This model's reasoning levels when they differ from its destination's,
  /// so a phone can offer the right levels before a chat exists. Nil when the
  /// destination's levels apply, and from hosts that predate per-model levels.
  public let reasoningOptions: [MobileRemoteReasoningOption]?
  public let defaultReasoningEffort: String?

  public init(
    id: String,
    label: String,
    detail: String?,
    isDefault: Bool,
    reasoningOptions: [MobileRemoteReasoningOption]? = nil,
    defaultReasoningEffort: String? = nil
  ) {
    self.id = id
    self.label = label
    self.detail = detail
    self.isDefault = isDefault
    self.reasoningOptions = reasoningOptions
    self.defaultReasoningEffort = defaultReasoningEffort
  }
}

public struct MobileRemoteThreadConfiguration: Codable, Hashable, Sendable {
  public let threadID: UUID
  public let model: String?
  public let models: [MobileRemoteModelOption]
  public let reasoningEffort: String?
  public let reasoningOptions: [MobileRemoteReasoningOption]
  public let defaultReasoningEffort: String?
  /// A shared room's per-agent choices, one entry per room destination.
  /// Nil for single-agent chats and from hosts that predate room control.
  public let roomDestinations: [MobileRemoteRoomDestinationConfiguration]?

  public init(
    threadID: UUID,
    model: String?,
    models: [MobileRemoteModelOption],
    reasoningEffort: String?,
    reasoningOptions: [MobileRemoteReasoningOption],
    defaultReasoningEffort: String?,
    roomDestinations: [MobileRemoteRoomDestinationConfiguration]? = nil
  ) {
    self.threadID = threadID
    self.model = model
    self.models = models
    self.reasoningEffort = reasoningEffort
    self.reasoningOptions = reasoningOptions
    self.defaultReasoningEffort = defaultReasoningEffort
    self.roomDestinations = roomDestinations
  }
}

/// The models and reasoning levels each destination offers, from the host's
/// cached catalogs. A phone shows them for a new chat at once instead of
/// waiting for the chat's own configuration request.
public struct MobileRemoteDestinationConfigurations: Codable, Hashable, Sendable {
  public let destinations: [MobileRemoteDestinationConfiguration]

  public init(destinations: [MobileRemoteDestinationConfiguration]) {
    self.destinations = destinations
  }
}

public struct MobileRemoteDestinationConfiguration: Codable, Hashable, Sendable {
  public let destinationID: String
  public let models: [MobileRemoteModelOption]
  public let reasoningOptions: [MobileRemoteReasoningOption]
  public let defaultReasoningEffort: String?

  public init(
    destinationID: String,
    models: [MobileRemoteModelOption],
    reasoningOptions: [MobileRemoteReasoningOption],
    defaultReasoningEffort: String?
  ) {
    self.destinationID = destinationID
    self.models = models
    self.reasoningOptions = reasoningOptions
    self.defaultReasoningEffort = defaultReasoningEffort
  }
}

/// One agent's model and reasoning in a shared room. `error` explains why
/// its models are missing, for example a destination that did not answer.
public struct MobileRemoteRoomDestinationConfiguration: Codable, Hashable, Identifiable, Sendable {
  public let destinationID: String
  public let name: String
  public let model: String?
  public let models: [MobileRemoteModelOption]
  public let reasoningEffort: String?
  public let reasoningOptions: [MobileRemoteReasoningOption]
  public let defaultReasoningEffort: String?
  public let error: String?

  public var id: String { destinationID }

  public init(
    destinationID: String,
    name: String,
    model: String?,
    models: [MobileRemoteModelOption],
    reasoningEffort: String?,
    reasoningOptions: [MobileRemoteReasoningOption],
    defaultReasoningEffort: String?,
    error: String? = nil
  ) {
    self.destinationID = destinationID
    self.name = name
    self.model = model
    self.models = models
    self.reasoningEffort = reasoningEffort
    self.reasoningOptions = reasoningOptions
    self.defaultReasoningEffort = defaultReasoningEffort
    self.error = error
  }
}

public struct MobileRemoteUpdateThreadConfigurationRequest: Codable, Hashable, Sendable {
  public let setting: String
  public let value: String?
  /// In a shared room, the agent whose model or reasoning changes.
  public let destinationID: String?

  public init(model: String?, destinationID: String? = nil) {
    setting = "model"
    value = model
    self.destinationID = destinationID
  }

  public init(reasoningEffort: String?, destinationID: String? = nil) {
    setting = "reasoning"
    value = reasoningEffort
    self.destinationID = destinationID
  }

  public init(destinationID: String) {
    setting = "destination"
    value = destinationID
    self.destinationID = nil
  }
}

public struct MobileRemoteReasoningOption: Codable, Hashable, Identifiable, Sendable {
  public let id: String
  public let label: String
  public let detail: String?

  public init(id: String, label: String, detail: String?) {
    self.id = id
    self.label = label
    self.detail = detail
  }
}

public struct MobileRemoteUpdateThreadStateRequest: Codable, Hashable, Sendable {
  public let isPinned: Bool?
  public let isSettled: Bool?

  public init(isPinned: Bool? = nil, isSettled: Bool? = nil) {
    self.isPinned = isPinned
    self.isSettled = isSettled
  }
}

public struct MobileRemoteThreadList: Codable, Hashable, Sendable {
  public let threads: [MobileRemoteThreadSummary]
  public let projects: [MobileRemoteProjectSummary]?
  /// Pass back as `?since=` to receive only what changed. Nil from hosts
  /// that predate change-only lists.
  public let cursor: String?
  /// True when `threads` holds only changed summaries; the client keeps the
  /// rest, removes `removedThreadIDs`, and keeps its projects when
  /// `projects` is nil.
  public let isDelta: Bool?
  public let removedThreadIDs: [UUID]?

  public init(
    threads: [MobileRemoteThreadSummary],
    projects: [MobileRemoteProjectSummary]? = nil,
    cursor: String? = nil,
    isDelta: Bool? = nil,
    removedThreadIDs: [UUID]? = nil
  ) {
    self.threads = threads
    self.projects = projects
    self.cursor = cursor
    self.isDelta = isDelta
    self.removedThreadIDs = removedThreadIDs
  }
}

/// Remembers the thread list each request saw, so a client that already has
/// the list receives only the summaries that changed since its cursor. The
/// journal lives in memory: a restarted host has a new epoch, and a cursor
/// from another epoch (or one older than the retained removals) gets the
/// full list again.
public final class MobileRemoteThreadListJournal: @unchecked Sendable {
  private let lock = NSLock()
  private let epoch = UUID().uuidString.lowercased()
  private var revision = 0
  private var summaries: [UUID: MobileRemoteThreadSummary] = [:]
  private var changedAt: [UUID: Int] = [:]
  private var removedAt: [UUID: Int] = [:]
  private var oldestCompleteRevision = 0
  private var projects: [MobileRemoteProjectSummary]?
  private var projectsChangedAt = 0
  static let removalLimit = 10_000

  public init() {}

  /// Records `list` as the current state and answers relative to `since`.
  public func response(for list: MobileRemoteThreadList, since: String?) -> MobileRemoteThreadList {
    lock.lock()
    defer { lock.unlock() }
    record(list)
    let cursor = "\(epoch).\(revision)"
    guard let since,
          let separator = since.lastIndex(of: "."),
          since[..<separator] == epoch,
          let base = Int(since[since.index(after: separator)...]),
          base >= oldestCompleteRevision, base <= revision
    else {
      return MobileRemoteThreadList(threads: list.threads, projects: list.projects, cursor: cursor)
    }
    return MobileRemoteThreadList(
      threads: list.threads.filter { (changedAt[$0.id] ?? 0) > base },
      projects: projectsChangedAt > base ? list.projects : nil,
      cursor: cursor,
      isDelta: true,
      removedThreadIDs: removedAt.filter { $0.value > base }.map(\.key).sorted { $0.uuidString < $1.uuidString }
    )
  }

  private func record(_ list: MobileRemoteThreadList) {
    var next: [UUID: MobileRemoteThreadSummary] = [:]
    next.reserveCapacity(list.threads.count)
    var changed: [UUID] = []
    for summary in list.threads {
      next[summary.id] = summary
      if summaries[summary.id] != summary { changed.append(summary.id) }
    }
    let removed = summaries.keys.filter { next[$0] == nil }
    let projectsChanged = list.projects != projects
    guard !changed.isEmpty || !removed.isEmpty || projectsChanged else { return }
    revision += 1
    for id in changed {
      changedAt[id] = revision
      removedAt.removeValue(forKey: id)
    }
    for id in removed {
      changedAt.removeValue(forKey: id)
      removedAt[id] = revision
    }
    if projectsChanged {
      projects = list.projects
      projectsChangedAt = revision
    }
    if removedAt.count > Self.removalLimit {
      // Forget the oldest removals; cursors from before them get a full list.
      let kept = removedAt.sorted { $0.value > $1.value }.prefix(Self.removalLimit / 2)
      oldestCompleteRevision = (kept.last?.value ?? revision) - 1
      removedAt = Dictionary(uniqueKeysWithValues: kept.map { ($0.key, $0.value) })
    }
    summaries = next
  }
}

public struct MobileRemoteProjectSummary: Codable, Hashable, Identifiable, Sendable {
  public let id: String
  public let title: String
  public let color: String
  public let threadIDs: [UUID]

  public init(id: String, title: String, color: String, threadIDs: [UUID]) {
    self.id = id
    self.title = title
    self.color = color
    self.threadIDs = threadIDs
  }

  public func contains(_ threadID: UUID) -> Bool {
    threadIDs.contains(threadID)
  }
}

public struct MobileRemoteThreadSummary: Codable, Hashable, Identifiable, Sendable {
  public let id: UUID
  public let title: String
  public let runtime: String
  public let destinationID: String?
  public let destinationName: String?
  public let isSharedRoom: Bool
  public let model: String?
  public let updatedAt: Date
  public let isSettled: Bool
  public let isPinned: Bool
  public let isRunning: Bool
  public let unreadMessageCount: Int
  public let preview: String?
  public let latestAssistantMessageID: UUID?
  public let latestAssistantPreview: String?
  /// The host running (or that last ran) the conversation, e.g. "OpenOrg on press".
  public let executionHostName: String?

  public init(
    id: UUID,
    title: String,
    runtime: String,
    destinationID: String? = nil,
    destinationName: String? = nil,
    isSharedRoom: Bool = false,
    model: String?,
    updatedAt: Date,
    isSettled: Bool,
    isPinned: Bool,
    isRunning: Bool,
    unreadMessageCount: Int,
    preview: String?,
    latestAssistantMessageID: UUID? = nil,
    latestAssistantPreview: String? = nil,
    executionHostName: String? = nil
  ) {
    self.id = id
    self.title = title
    self.runtime = runtime
    self.destinationID = destinationID
    self.destinationName = destinationName
    self.isSharedRoom = isSharedRoom
    self.model = model
    self.updatedAt = updatedAt
    self.isSettled = isSettled
    self.isPinned = isPinned
    self.isRunning = isRunning
    self.unreadMessageCount = unreadMessageCount
    self.preview = preview
    self.latestAssistantMessageID = latestAssistantMessageID
    self.latestAssistantPreview = latestAssistantPreview
    self.executionHostName = executionHostName
  }
}

public struct MobileRemoteThreadDetail: Codable, Hashable, Sendable {
  public let thread: MobileRemoteThreadSummary
  public let messages: [MobileRemoteChatMessage]
  public let activeDestinationName: String?
  public let streamingReply: String
  public let reasoning: String
  public let activities: [MobileRemoteActivity]
  public let connectionState: String
  public let connectionDetail: String?

  public init(
    thread: MobileRemoteThreadSummary,
    messages: [MobileRemoteChatMessage],
    activeDestinationName: String? = nil,
    streamingReply: String,
    reasoning: String,
    activities: [MobileRemoteActivity],
    connectionState: String,
    connectionDetail: String?
  ) {
    self.thread = thread
    self.messages = messages
    self.activeDestinationName = activeDestinationName
    self.streamingReply = streamingReply
    self.reasoning = reasoning
    self.activities = activities
    self.connectionState = connectionState
    self.connectionDetail = connectionDetail
  }
}

public struct MobileRemoteChatMessage: Codable, Hashable, Identifiable, Sendable {
  public let id: UUID
  public let role: String
  public let content: String
  public let attachmentNames: [String]
  public let createdAt: Date
  public let deliveryStatus: String
  public let deliveryKind: String?
  public let sendFailure: String?
  public let authorRuntime: String?
  public let authorDestinationID: String?
  public let authorDestinationName: String?
  public let audience: String?
  public let audienceDestinationNames: [String]?
  public let isRoomDispatchCopy: Bool
  public let roomRoundID: UUID?
  /// Where the message came from and which host handled it, e.g.
  /// "Avi's iPhone via OpenOrg on press · runs on AiroPress".
  public let provenanceCaption: String?
  public let originClient: String?
  public let originDeviceName: String?
  public let receivedByHostName: String?
  public let executionHostName: String?

  public init(
    id: UUID,
    role: String,
    content: String,
    attachmentNames: [String],
    createdAt: Date,
    deliveryStatus: String,
    deliveryKind: String? = nil,
    sendFailure: String?,
    authorRuntime: String? = nil,
    authorDestinationID: String? = nil,
    authorDestinationName: String? = nil,
    audience: String? = nil,
    audienceDestinationNames: [String]? = nil,
    isRoomDispatchCopy: Bool = false,
    roomRoundID: UUID? = nil,
    provenanceCaption: String? = nil,
    originClient: String? = nil,
    originDeviceName: String? = nil,
    receivedByHostName: String? = nil,
    executionHostName: String? = nil
  ) {
    self.provenanceCaption = provenanceCaption
    self.originClient = originClient
    self.originDeviceName = originDeviceName
    self.receivedByHostName = receivedByHostName
    self.executionHostName = executionHostName
    self.id = id
    self.role = role
    self.content = content
    self.attachmentNames = attachmentNames
    self.createdAt = createdAt
    self.deliveryStatus = deliveryStatus
    self.deliveryKind = deliveryKind
    self.sendFailure = sendFailure
    self.authorRuntime = authorRuntime
    self.authorDestinationID = authorDestinationID
    self.authorDestinationName = authorDestinationName
    self.audience = audience
    self.audienceDestinationNames = audienceDestinationNames
    self.isRoomDispatchCopy = isRoomDispatchCopy
    self.roomRoundID = roomRoundID
  }
}

public struct MobileRemoteActivity: Codable, Hashable, Identifiable, Sendable {
  public let id: String
  public let title: String
  public let detail: String?
  public let status: String
  public let updatedAt: Date

  public init(id: String, title: String, detail: String?, status: String, updatedAt: Date) {
    self.id = id
    self.title = title
    self.detail = detail
    self.status = status
    self.updatedAt = updatedAt
  }
}

public enum MobileRemoteActivityPresentation {
  public static func items(from activities: [AIChatRunActivity]) -> [MobileRemoteActivity] {
    AIChatActivityFeed.items(from: activities).map { item in
      MobileRemoteActivity(
        id: item.id,
        title: item.title,
        detail: item.detail,
        status: item.status.rawValue,
        updatedAt: item.updatedAt
      )
    }
  }
}

public struct MobileRemoteMutationResponse: Codable, Hashable, Sendable {
  public let accepted: Bool
  public let threadID: UUID?

  public init(accepted: Bool, threadID: UUID? = nil) {
    self.accepted = accepted
    self.threadID = threadID
  }
}

/// The server's reply to `POST /v1/live-presence`.
public struct MobileRemoteLivePresenceResponse: Codable, Hashable, Sendable {
  public let accepted: Bool

  public init(accepted: Bool) {
    self.accepted = accepted
  }
}

/// Appearance a client asks the host to use for a shared thread page, so a
/// link hosted elsewhere still looks like the sharer's OpenOrg.
public struct MobileRemoteThreadShareRequest: Codable, Hashable, Sendable {
  public let appearanceMode: String?
  public let lightThemeID: String?
  public let darkThemeID: String?

  public init(appearanceMode: String? = nil, lightThemeID: String? = nil, darkThemeID: String? = nil) {
    self.appearanceMode = appearanceMode
    self.lightThemeID = lightThemeID
    self.darkThemeID = darkThemeID
  }
}

/// The host's live link for one thread. `url` is a bearer secret.
public struct MobileRemoteThreadShare: Codable, Hashable, Sendable {
  public let threadID: UUID
  public let isShared: Bool
  public let url: String?
  public let sharedAt: Date?

  public init(threadID: UUID, isShared: Bool, url: String? = nil, sharedAt: Date? = nil) {
    self.threadID = threadID
    self.isShared = isShared
    self.url = url
    self.sharedAt = sharedAt
  }
}

/// `GET /v1/threads/ID/outputs`: the files a thread edited or linked, as shown
/// by the Mac's AI chat Outputs chip. File paths are corpus-relative when the
/// file lives in the host corpus, so the phone can open its synced copy first.
public struct MobileRemoteThreadOutputs: Codable, Hashable, Sendable {
  public let threadID: UUID
  public let folderName: String?
  public let folderDisplayPath: String?
  public let isTruncated: Bool
  public let maxGroups: Int
  public let groups: [MobileRemoteThreadOutputGroup]

  public init(
    threadID: UUID,
    folderName: String?,
    folderDisplayPath: String?,
    isTruncated: Bool,
    maxGroups: Int,
    groups: [MobileRemoteThreadOutputGroup]
  ) {
    self.threadID = threadID
    self.folderName = folderName
    self.folderDisplayPath = folderDisplayPath
    self.isTruncated = isTruncated
    self.maxGroups = maxGroups
    self.groups = groups
  }
}

public struct MobileRemoteThreadOutputGroup: Codable, Hashable, Identifiable, Sendable {
  public let id: String
  public let title: String
  public let isInFolder: Bool
  public let exists: Bool
  public let wasCreated: Bool
  public let editCount: Int
  public let linkCount: Int
  public let activitySummary: String
  public let staleFormats: [String]
  public let lastMessageID: UUID?
  public let files: [MobileRemoteThreadOutputFile]

  public init(
    id: String,
    title: String,
    isInFolder: Bool,
    exists: Bool,
    wasCreated: Bool,
    editCount: Int,
    linkCount: Int,
    activitySummary: String,
    staleFormats: [String],
    lastMessageID: UUID?,
    files: [MobileRemoteThreadOutputFile]
  ) {
    self.id = id
    self.title = title
    self.isInFolder = isInFolder
    self.exists = exists
    self.wasCreated = wasCreated
    self.editCount = editCount
    self.linkCount = linkCount
    self.activitySummary = activitySummary
    self.staleFormats = staleFormats
    self.lastMessageID = lastMessageID
    self.files = files
  }
}

public struct MobileRemoteThreadOutputFile: Codable, Hashable, Identifiable, Sendable {
  /// Corpus-relative when inside the host corpus, otherwise the host's absolute path.
  public let path: String
  public let displayPath: String
  public let fileExtension: String
  public let isInCorpus: Bool
  public let exists: Bool
  public let isSibling: Bool
  public let isPrimary: Bool
  public let isStale: Bool

  public var id: String { path }

  public init(
    path: String,
    displayPath: String,
    fileExtension: String,
    isInCorpus: Bool,
    exists: Bool,
    isSibling: Bool,
    isPrimary: Bool,
    isStale: Bool
  ) {
    self.path = path
    self.displayPath = displayPath
    self.fileExtension = fileExtension
    self.isInCorpus = isInCorpus
    self.exists = exists
    self.isSibling = isSibling
    self.isPrimary = isPrimary
    self.isStale = isStale
  }
}

public struct MobileRemoteWorkspaceSnapshot: Codable, Hashable, Sendable {
  public let updatedAt: Date
  public let agenda: [MobileRemoteAgendaItem]
  public let approvals: [MobileRemoteApprovalItem]
  public let workflows: [MobileRemoteWorkflowItem]
  public let approvalDecisionReceipt: MobileRemoteApprovalDecisionReceipt?
  public let approvalHistory: [MobileRemoteApprovalHistoryItem]?
  /// Pending approvals hidden until their snooze ends. Older hosts omit it.
  public let snoozedApprovals: [MobileRemoteApprovalItem]?

  public init(
    updatedAt: Date = Date(),
    agenda: [MobileRemoteAgendaItem],
    approvals: [MobileRemoteApprovalItem],
    workflows: [MobileRemoteWorkflowItem],
    approvalDecisionReceipt: MobileRemoteApprovalDecisionReceipt? = nil,
    approvalHistory: [MobileRemoteApprovalHistoryItem]? = nil,
    snoozedApprovals: [MobileRemoteApprovalItem]? = nil
  ) {
    self.updatedAt = updatedAt
    self.agenda = agenda
    self.approvals = approvals
    self.workflows = workflows
    self.approvalDecisionReceipt = approvalDecisionReceipt
    self.approvalHistory = approvalHistory
    self.snoozedApprovals = snoozedApprovals
  }
}

/// Read-only decisions from canonical run records, including cancellations by other actors.
public struct MobileRemoteApprovalHistoryItem: Codable, Hashable, Sendable, Identifiable {
  public var id: String { "\(runID):\(approvalID)" }
  public let runID: String
  public let approvalID: String
  public let title: String
  public let status: String
  public let decidedAt: String?
  public let decidedBy: String?
  public let decisionNote: String?
}

/// What the host did with an exact decision, read back from the durable run after the
/// decision and any agent continuation. The phone acknowledges this, not its own request.
public struct MobileRemoteApprovalDecisionReceipt: Codable, Hashable, Sendable {
  public let runID: String
  public let approvalID: String
  public let decision: String
  public let runStatus: String
  public let pendingApprovalCount: Int
  /// One of `MobileRemoteApprovalContinuation`'s raw values.
  public let continuation: String
  /// The provenance key recorded on the approval, when the client supplied one.
  public let receipt: String?
  /// True when this request replayed a decision that was already recorded with the same receipt.
  public let duplicate: Bool

  public init(
    runID: String,
    approvalID: String,
    decision: String,
    runStatus: String,
    pendingApprovalCount: Int,
    continuation: String,
    receipt: String? = nil,
    duplicate: Bool = false
  ) {
    self.runID = runID
    self.approvalID = approvalID
    self.decision = decision
    self.runStatus = runStatus
    self.pendingApprovalCount = pendingApprovalCount
    self.continuation = continuation
    self.receipt = receipt
    self.duplicate = duplicate
  }
}

/// How the requesting agent learns about a decision.
public enum MobileRemoteApprovalContinuation: String, Codable, Sendable {
  /// The host resumed the requesting agent's session.
  case continued
  /// The requesting agent was already resumed for this decision.
  case alreadyContinuing = "already-continuing"
  /// Resuming the agent failed; the run is durably blocked with the reason.
  case continuationFailedBlocked = "continuation-failed-blocked"
  /// Resuming the agent failed and the block could not be recorded.
  case continuationFailed = "continuation-failed"
  /// A requested revision was handed back to the workflow.
  case revisionContinuing = "revision-continuing"
  /// The run still waits on other approvals on the same boundary.
  case awaitingOtherApprovals = "awaiting-other-approvals"
  /// Recorded in the durable run; the requesting agent reads it with `run wait` or `run show`.
  case recorded
}

public struct MobileRemoteAgendaItem: Codable, Hashable, Identifiable, Sendable {
  public let id: String
  public let title: String
  public let todo: String
  public let file: String
  public let line: Int
  public let date: String
  public let kind: String
  public let tags: [String]
  public let body: String
  public let priority: String?
  public let time: String?
  public let effort: String?

  public init(
    id: String,
    title: String,
    todo: String,
    file: String,
    line: Int,
    date: String,
    kind: String,
    tags: [String],
    body: String,
    priority: String?,
    time: String?,
    effort: String?
  ) {
    self.id = id
    self.title = title
    self.todo = todo
    self.file = file
    self.line = line
    self.date = date
    self.kind = kind
    self.tags = tags
    self.body = body
    self.priority = priority
    self.time = time
    self.effort = effort
  }
}

public struct MobileRemoteApprovalItem: Codable, Hashable, Identifiable, Sendable {
  public let id: String
  public let title: String
  public let status: String
  public let todo: String?
  public let level: Int?
  public let file: String
  public let line: Int
  public let sourceID: String?
  public let properties: [String: String]
  public let body: String
  public let tags: [String]
  public let kind: String?
  public let runID: String?
  public let approvalID: String?
  public let fingerprint: String?
  public let action: String?
  public let riskClass: String?
  public let requestedRole: String?
  public let requestedFrom: String?
  public let requestedAt: String?
  public let runGoal: String?
  public let runStatus: String?
  public let runDecisionEffect: String?
  public let priority: String?
  /// ISO time a snoozed approval returns. Present only on `snoozedApprovals` entries.
  public let snoozedUntil: String?

  public init(
    id: String,
    title: String,
    status: String,
    todo: String?,
    level: Int?,
    file: String,
    line: Int,
    sourceID: String?,
    properties: [String: String],
    body: String,
    tags: [String],
    kind: String?,
    runID: String?,
    approvalID: String?,
    fingerprint: String?,
    action: String?,
    riskClass: String?,
    requestedRole: String?,
    requestedFrom: String?,
    requestedAt: String?,
    runGoal: String?,
    runStatus: String?,
    runDecisionEffect: String?,
    priority: String? = nil,
    snoozedUntil: String? = nil
  ) {
    self.id = id
    self.title = title
    self.status = status
    self.todo = todo
    self.level = level
    self.file = file
    self.line = line
    self.sourceID = sourceID
    self.properties = properties
    self.body = body
    self.tags = tags
    self.kind = kind
    self.runID = runID
    self.approvalID = approvalID
    self.fingerprint = fingerprint
    self.action = action
    self.riskClass = riskClass
    self.requestedRole = requestedRole
    self.requestedFrom = requestedFrom
    self.requestedAt = requestedAt
    self.runGoal = runGoal
    self.runStatus = runStatus
    self.runDecisionEffect = runDecisionEffect
    self.priority = priority
    self.snoozedUntil = snoozedUntil
  }
}

/// Snooze (`until` set) or wake (`until == nil`) one queue approval. The approval stays
/// pending; the host hides it from `approvals` and lists it in `snoozedApprovals` until then.
/// The optional exact identity refuses the change if the approval differs from what was shown.
public struct MobileRemoteApprovalSnoozeRequest: Codable, Hashable, Sendable {
  public let until: Date?
  public let runID: String?
  public let approvalID: String?
  public let fingerprint: String?

  public init(until: Date?, runID: String? = nil, approvalID: String? = nil, fingerprint: String? = nil) {
    self.until = until
    self.runID = runID
    self.approvalID = approvalID
    self.fingerprint = fingerprint
  }
}

public struct MobileRemoteWorkflowInput: Codable, Hashable, Identifiable, Sendable {
  public let id: String
  public let description: String
  public let required: Bool
  public let defaultValue: String?

  public init(id: String, description: String, required: Bool, defaultValue: String?) {
    self.id = id
    self.description = description
    self.required = required
    self.defaultValue = defaultValue
  }
}

public struct MobileRemoteWorkflowItem: Codable, Hashable, Identifiable, Sendable {
  public let id: String
  public let title: String
  public let description: String
  public let state: String
  public let riskClass: String
  public let scheduleSummary: String
  public let file: String
  public let agentRef: String?
  public let goalRef: String?
  public let inputs: [MobileRemoteWorkflowInput]

  public init(
    id: String,
    title: String,
    description: String,
    state: String,
    riskClass: String,
    scheduleSummary: String,
    file: String,
    agentRef: String?,
    goalRef: String?,
    inputs: [MobileRemoteWorkflowInput]
  ) {
    self.id = id
    self.title = title
    self.description = description
    self.state = state
    self.riskClass = riskClass
    self.scheduleSummary = scheduleSummary
    self.file = file
    self.agentRef = agentRef
    self.goalRef = goalRef
    self.inputs = inputs
  }
}

public struct MobileRemoteAgendaStatusRequest: Codable, Hashable, Sendable {
  public let status: String

  public init(status: String) {
    self.status = status
  }
}

public struct MobileRemoteApprovalDecisionRequest: Codable, Hashable, Sendable {
  public let decision: String
  public let note: String?
  public let endStatus: String?
  /// Optional exact identity. When present, the host applies the decision only to this
  /// run, approval, and fingerprint, and refuses it if the current approval differs.
  /// Older clients omit these fields and keep the previous behaviour.
  public let runID: String?
  public let approvalID: String?
  public let fingerprint: String?
  /// Optional provenance key recorded on the approval, for example
  /// `audio-approval:<prompt UUID>`. Replaying the same key returns the original
  /// receipt instead of failing or applying again.
  public let receipt: String?

  public init(
    decision: String,
    note: String? = nil,
    endStatus: String? = nil,
    runID: String? = nil,
    approvalID: String? = nil,
    fingerprint: String? = nil,
    receipt: String? = nil
  ) {
    self.decision = decision
    self.note = note
    self.endStatus = endStatus
    self.runID = runID
    self.approvalID = approvalID
    self.fingerprint = fingerprint
    self.receipt = receipt
  }

  /// Receipts are short single-line keys. Anything else is refused rather than recorded.
  public static func normalizedReceipt(_ value: String?) -> String? {
    guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
      return nil
    }
    guard trimmed.count <= 200,
          trimmed.unicodeScalars.allSatisfy({ $0.value >= 0x21 && $0.value < 0x7F })
    else { return nil }
    return trimmed
  }
}

public struct MobileRemoteWorkflowStateRequest: Codable, Hashable, Sendable {
  public let state: String

  public init(state: String) {
    self.state = state
  }
}

public struct MobileRemoteWorkflowRunRequest: Codable, Hashable, Sendable {
  public let inputs: [String: String]

  public init(inputs: [String: String]) {
    self.inputs = inputs
  }
}

public struct MobileRemoteErrorEnvelope: Codable, Hashable, Sendable {
  public let error: String

  public init(error: String) {
    self.error = error
  }
}

public struct MobileRemoteHTTPRequest: Hashable, Sendable {
  public let method: String
  public let path: String
  public let headers: [String: String]
  public let body: Data

  public init(method: String, path: String, headers: [String: String] = [:], body: Data = Data()) {
    self.method = method.uppercased()
    self.path = path
    self.headers = Dictionary(uniqueKeysWithValues: headers.map { ($0.key.lowercased(), $0.value) })
    self.body = body
  }

  public var bearerToken: String? {
    guard let value = headers["authorization"]?.trimmingCharacters(in: .whitespacesAndNewlines),
          value.lowercased().hasPrefix("bearer ")
    else {
      return nil
    }
    return String(value.dropFirst(7)).trimmingCharacters(in: .whitespacesAndNewlines)
  }

  public func decode<T: Decodable>(_ type: T.Type) throws -> T {
    try MobileRemoteProtocol.decoder().decode(type, from: body)
  }
}

public struct MobileRemoteHTTPResponse: Hashable, Sendable {
  public let statusCode: Int
  public let headers: [String: String]
  public let body: Data

  public init(statusCode: Int, headers: [String: String] = [:], body: Data = Data()) {
    self.statusCode = statusCode
    self.headers = headers
    self.body = body
  }

  public static func json<T: Encodable>(_ value: T, statusCode: Int = 200) -> MobileRemoteHTTPResponse {
    do {
      return MobileRemoteHTTPResponse(
        statusCode: statusCode,
        headers: ["Content-Type": "application/json; charset=utf-8"],
        body: try MobileRemoteProtocol.encoder().encode(value)
      )
    } catch {
      return .error("Could not encode the response.", statusCode: 500)
    }
  }

  public static func error(_ message: String, statusCode: Int) -> MobileRemoteHTTPResponse {
    .json(MobileRemoteErrorEnvelope(error: message), statusCode: statusCode)
  }
}

/// A source credential a paired Mac hands to a headless host. The value is
/// the same secret the Mac keeps in Keychain (a token, password, or Google
/// refresh credential); the host stores it outside the corpus.
public struct MobileRemoteSourceCredentialRequest: Codable, Hashable, Sendable {
  public let credential: String

  public init(credential: String) {
    self.credential = credential
  }
}

public struct MobileRemoteSourceCredentialResponse: Codable, Hashable, Sendable {
  public let profileID: String
  public let stored: Bool

  public init(profileID: String, stored: Bool) {
    self.profileID = profileID
    self.stored = stored
  }
}

/// Which source profiles a host holds credentials for (never the values).
public struct MobileRemoteSourceCredentialList: Codable, Hashable, Sendable {
  public let profileIDs: [String]

  public init(profileIDs: [String]) {
    self.profileIDs = profileIDs
  }
}

public struct MobileRemoteSourceSyncResponse: Codable, Hashable, Sendable {
  public let profileID: String
  public let ok: Bool
  public let message: String?

  public init(profileID: String, ok: Bool, message: String?) {
    self.profileID = profileID
    self.ok = ok
    self.message = message
  }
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


// MARK: Corpus access for a phone without a local corpus

/// One readable file in the host corpus, listed for the phone's Files tab.
public struct MobileRemoteCorpusFile: Codable, Hashable, Sendable {
  public let path: String
  public let byteCount: Int64?
  public let modifiedAt: Date?

  public init(path: String, byteCount: Int64?, modifiedAt: Date?) {
    self.path = path
    self.byteCount = byteCount
    self.modifiedAt = modifiedAt
  }
}

public struct MobileRemoteCorpusCatalog: Codable, Hashable, Sendable {
  public let corpusName: String
  /// TODO keyword sequences from the corpus configuration, so the phone's
  /// bundled renderer shows the same states as the host.
  public let todoSequences: [String]
  public let files: [MobileRemoteCorpusFile]

  public init(corpusName: String, todoSequences: [String], files: [MobileRemoteCorpusFile]) {
    self.corpusName = corpusName
    self.todoSequences = todoSequences
    self.files = files
  }
}

public struct MobileRemoteCorpusSearchRequest: Codable, Hashable, Sendable {
  public let query: String
  public let limit: Int?

  public init(query: String, limit: Int? = nil) {
    self.query = query
    self.limit = limit
  }
}

/// A search hit shaped like the phone's own entry model: the enclosing
/// heading (or the file when the match is above every heading).
public struct MobileRemoteCorpusSearchResult: Codable, Hashable, Sendable {
  public let path: String
  /// The enclosing heading's line, or 0 for a whole-file match.
  public let line: Int
  public let title: String
  public let parent: String
  public let nodeID: String
  public let snippet: String

  public init(path: String, line: Int, title: String, parent: String, nodeID: String, snippet: String) {
    self.path = path
    self.line = line
    self.title = title
    self.parent = parent
    self.nodeID = nodeID
    self.snippet = snippet
  }
}

public struct MobileRemoteCorpusSearchResponse: Codable, Hashable, Sendable {
  public let results: [MobileRemoteCorpusSearchResult]

  public init(results: [MobileRemoteCorpusSearchResult]) {
    self.results = results
  }
}

public struct MobileRemoteResolveIDRequest: Codable, Hashable, Sendable {
  public let id: String

  public init(id: String) {
    self.id = id
  }
}

/// The daily note for `date`, written `yyyy-MM-dd` in the phone's calendar.
public struct MobileRemoteDailyNoteRequest: Codable, Hashable, Sendable {
  public let date: String

  public init(date: String) {
    self.date = date
  }
}

public struct MobileRemoteResolvedLocation: Codable, Hashable, Sendable {
  public let path: String
  public let line: Int

  public init(path: String, line: Int) {
    self.path = path
    self.line = line
  }
}

public struct MobileRemoteFileDownloadRequest: Codable, Hashable, Sendable {
  public let path: String

  public init(path: String) {
    self.path = path
  }
}

/// File bytes travel base64-encoded through JSON's default `Data` strategy.
public struct MobileRemoteFileDownload: Codable, Hashable, Sendable {
  public let relativePath: String
  public let modifiedAt: Date?
  public let data: Data

  public init(relativePath: String, modifiedAt: Date?, data: Data) {
    self.relativePath = relativePath
    self.modifiedAt = modifiedAt
    self.data = data
  }
}

/// One Org entry captured on the phone. The phone writes the entry text
/// (heading, planning line, and a `:ID: mobile-ENTRY_ID` property) and the
/// host appends it to the corpus mobile inbox once, however often it is sent.
public struct MobileRemoteCaptureRequest: Codable, Hashable, Sendable {
  public let entryID: String
  public let content: String

  public init(entryID: String, content: String) {
    self.entryID = entryID
    self.content = content
  }
}

/// A file attached to a captured entry, stored under
/// `mobile-inbox-assets/ENTRY_ID/FILENAME`. Sent before its entry.
public struct MobileRemoteCaptureAttachmentRequest: Codable, Hashable, Sendable {
  public let entryID: String
  public let filename: String
  public let data: Data

  public init(entryID: String, filename: String, data: Data) {
    self.entryID = entryID
    self.filename = filename
    self.data = data
  }
}

public struct MobileRemoteCaptureResponse: Codable, Hashable, Sendable {
  public let accepted: Bool
  /// Corpus-relative path of the file that holds the entry.
  public let path: String
  /// The entry was already in the inbox, so nothing was appended.
  public let duplicate: Bool

  public init(accepted: Bool, path: String, duplicate: Bool) {
    self.accepted = accepted
    self.path = path
    self.duplicate = duplicate
  }
}
