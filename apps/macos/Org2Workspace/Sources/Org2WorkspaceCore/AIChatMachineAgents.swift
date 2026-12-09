import Darwin
import Foundation

/// How another host can run this machine's agent harnesses over SSH. A host
/// publishes it in its presence record so the other hosts sharing the corpus,
/// and the phones paired with them, can offer "Codex · Studio" as a
/// destination of its own instead of each host's ambiguous local "Codex".
public struct AIChatHostMachine: Codable, Sendable, Equatable {
  /// The machine's readable name ("Studio").
  public var name: String
  /// `user@host` that reaches the machine over SSH.
  public var sshTarget: String
  /// The corpus checkout on that machine; `~/` expands there.
  public var corpusPath: String
  /// Runtimes (`AIChatRuntime` raw values) the machine runs through a local
  /// destination and another host can drive over SSH.
  public var runtimes: [String]

  public init(name: String, sshTarget: String, corpusPath: String, runtimes: [String]) {
    self.name = name
    self.sshTarget = sshTarget
    self.corpusPath = corpusPath
    self.runtimes = runtimes
  }
}

/// This machine's name and, when it accepts SSH, the address other hosts can
/// use. Detected off the main actor because it touches the network stack.
public struct AIChatLocalMachine: Sendable, Equatable {
  public var name: String
  public var sshTarget: String?

  public init(name: String, sshTarget: String?) {
    self.name = name
    self.sshTarget = sshTarget
  }

  public var key: String? {
    sshTarget.flatMap(AIChatMachineAgent.machineKey(sshTarget:))
      ?? AIChatMachineAgent.machineKey(name: name)
  }

  /// Every key an SSH destination pointing at this machine could carry: its
  /// SSH host and its machine name.
  public var keys: Set<String> {
    Set([
      sshTarget.flatMap(AIChatMachineAgent.machineKey(sshTarget:)),
      AIChatMachineAgent.machineKey(name: name),
    ].compactMap { $0 })
  }
}

/// An agent harness on another machine that this host can drive over SSH:
/// one destination per harness and machine, such as "Codex · Studio".
public struct AIChatMachineAgent: Identifiable, Equatable, Sendable {
  public let machineName: String
  public let machineKey: String
  public let runtime: AIChatRuntime
  public let adapter: AIChatDestinationAdapter
  public let sshTarget: String
  public let corpusPath: String
  public let isOnline: Bool
  /// The @mention the destination gets when added, unique among this host's
  /// destinations and the other suggestions.
  public internal(set) var mention: String

  public init(
    machineName: String,
    machineKey: String,
    runtime: AIChatRuntime,
    adapter: AIChatDestinationAdapter,
    sshTarget: String,
    corpusPath: String,
    isOnline: Bool,
    mention: String? = nil
  ) {
    self.machineName = machineName
    self.machineKey = machineKey
    self.runtime = runtime
    self.adapter = adapter
    self.sshTarget = sshTarget
    self.corpusPath = corpusPath
    self.isOnline = isOnline
    self.mention = mention ?? Self.defaultMention(runtime: runtime, machineKey: machineKey)
  }

  /// Stable across hosts, so every host that adds the same agent creates the
  /// same destination and threads keep routing to it wherever they continue.
  public var id: String { Self.destinationID(machineKey: machineKey, runtime: runtime) }
  public var name: String { "\(runtime.title) · \(machineName)" }
  public var systemImage: String { adapter.systemImage }

  public var destination: AIChatDestinationConfiguration {
    AIChatDestinationConfiguration(
      id: id,
      name: name,
      mention: mention,
      adapter: adapter,
      endpoint: sshTarget,
      workspaceRoot: corpusPath
    )
  }

  public static func destinationID(machineKey: String, runtime: AIChatRuntime) -> String {
    "machine.\(machineKey).\(runtime.agentProfileValue)"
  }

  static func defaultMention(runtime: AIChatRuntime, machineKey: String) -> String {
    AIChatDestinationConfiguration.normalizedMention("\(runtime.agentProfileValue)-\(machineKey)")
  }

  /// The SSH adapter that drives `runtime` on another machine, or nil when
  /// the runtime cannot be reached over SSH.
  public static func sshAdapter(for runtime: AIChatRuntime) -> AIChatDestinationAdapter? {
    switch runtime {
    case .codex: .codexManagedRemote
    case .openCode: .openCodeRemote
    case .pi: .piRemote
    case .antigravity: .antigravityRemote
    case .claude: .claudeRemote
    case .openClaw: nil
    }
  }

  /// The local adapter that runs the same harness as an SSH adapter.
  public static func localAdapter(forSSH adapter: AIChatDestinationAdapter) -> AIChatDestinationAdapter? {
    switch adapter {
    case .codexManagedRemote: .codexLocal
    case .openCodeRemote: .openCodeLocal
    case .piRemote: .piLocal
    case .antigravityRemote: .antigravityLocal
    case .claudeRemote: .claudeLocal
    default: nil
    }
  }

  /// Whether an SSH harness destination points at the machine with these keys.
  public static func targetsMachine(
    _ destination: AIChatDestinationConfiguration,
    keys: Set<String>
  ) -> Bool {
    guard isSSHHarness(destination.adapter),
          let key = machineKey(sshTarget: destination.endpoint)
    else { return false }
    return keys.contains(key)
  }

  /// The destination as this machine runs it. An SSH harness destination
  /// that points at this machine, such as "Codex · Studio" used on Studio,
  /// runs the local harness instead of connecting to itself over SSH. Its ID,
  /// name, and mention stay the same, so the conversation and its session
  /// continue; both paths keep sessions in the same user account.
  public static func runningLocally(
    _ destination: AIChatDestinationConfiguration,
    machineKeys: Set<String>
  ) -> AIChatDestinationConfiguration {
    guard targetsMachine(destination, keys: machineKeys),
          let local = localAdapter(forSSH: destination.adapter)
    else { return destination }
    var result = destination
    result.adapter = local
    result.endpoint = ""
    result.workspaceRoot = ""
    return result
  }

  static func isLocalHarness(_ adapter: AIChatDestinationAdapter) -> Bool {
    switch adapter {
    case .codexLocal, .claudeLocal, .piLocal, .openCodeLocal, .antigravityLocal: true
    default: false
    }
  }

  static func isSSHHarness(_ adapter: AIChatDestinationAdapter) -> Bool {
    switch adapter {
    case .codexManagedRemote, .openCodeRemote, .piRemote, .antigravityRemote, .claudeRemote: true
    default: false
    }
  }

  /// Runtimes that `destinations` run on this machine and another host can
  /// drive over SSH.
  public static func advertisedRuntimes(_ destinations: [AIChatDestinationConfiguration]) -> [String] {
    var runtimes: [String] = []
    for destination in destinations where destination.isEnabled && isLocalHarness(destination.adapter) {
      guard sshAdapter(for: destination.runtime) != nil,
            !runtimes.contains(destination.runtime.rawValue)
      else { continue }
      runtimes.append(destination.runtime.rawValue)
    }
    return runtimes.sorted()
  }

  /// A short, stable key for the machine an SSH target or alias reaches:
  /// `builder@studio.example.ts.net` and `studio` both give `studio`.
  public static func machineKey(sshTarget: String) -> String? {
    var host = Substring(sshTarget.trimmingCharacters(in: .whitespacesAndNewlines))
    if host.hasPrefix("ssh://") { host = host.dropFirst("ssh://".count) }
    if let at = host.lastIndex(of: "@") { host = host[host.index(after: at)...] }
    if let slash = host.firstIndex(of: "/") { host = host[..<slash] }
    if !host.hasPrefix("["), host.filter({ $0 == ":" }).count == 1,
       let colon = host.firstIndex(of: ":") {
      host = host[..<colon]
    }
    let trimmed = host.trimmingCharacters(in: CharacterSet(charactersIn: "[]."))
    guard !trimmed.isEmpty else { return nil }
    let isAddress = trimmed.contains(":")
      || trimmed.allSatisfy { $0.isNumber || $0 == "." }
    let label = isAddress ? trimmed : String(trimmed.split(separator: ".").first ?? "")
    return machineKey(name: label.replacingOccurrences(of: ".", with: "-").replacingOccurrences(of: ":", with: "-"))
  }

  static func machineKey(name: String) -> String? {
    let key = AIChatDestinationConfiguration.normalizedMention(name)
    return key == "agent" && !name.lowercased().contains("agent") ? nil : key
  }

  /// Agents on other machines, from their hosts' presence records, that this
  /// host has not configured yet. A machine running both a desktop app and a
  /// server appears once. Records older than `maximumAge` are ignored.
  public static func available(
    records: [AIChatLiveHostRecord],
    localMachineKeys: Set<String>,
    destinations: [AIChatDestinationConfiguration],
    now: Date = Date(),
    freshness: TimeInterval,
    maximumAge: TimeInterval = 30 * 24 * 60 * 60
  ) -> [AIChatMachineAgent] {
    var newestByMachine: [String: AIChatLiveHostRecord] = [:]
    var onlineMachines: Set<String> = []
    for record in records {
      guard let machine = record.machine,
            let key = machineKey(sshTarget: machine.sshTarget),
            !localMachineKeys.contains(key),
            now.timeIntervalSince(record.updatedAt) <= maximumAge
      else { continue }
      if record.isRoutable(now: now, within: freshness) { onlineMachines.insert(key) }
      if let existing = newestByMachine[key], existing.updatedAt >= record.updatedAt { continue }
      newestByMachine[key] = record
    }
    var usedMentions = Set(destinations.map { $0.mention.lowercased() })
    var agents: [AIChatMachineAgent] = []
    for key in newestByMachine.keys.sorted() {
      guard let record = newestByMachine[key], let machine = record.machine else { continue }
      // Runtimes any of the machine's hosts offer, newest record first.
      var runtimes = machine.runtimes
      for other in records where other.machine.flatMap({ machineKey(sshTarget: $0.sshTarget) }) == key {
        for runtime in other.machine?.runtimes ?? [] where !runtimes.contains(runtime) {
          runtimes.append(runtime)
        }
      }
      for rawRuntime in runtimes.sorted() {
        guard let runtime = AIChatRuntime(rawValue: rawRuntime),
              let adapter = sshAdapter(for: runtime)
        else { continue }
        let id = destinationID(machineKey: key, runtime: runtime)
        let configured = destinations.contains { destination in
          destination.id == id
            || (destination.adapter == adapter
              && machineKey(sshTarget: destination.endpoint) == key)
        }
        guard !configured else { continue }
        var agent = AIChatMachineAgent(
          machineName: machine.name,
          machineKey: key,
          runtime: runtime,
          adapter: adapter,
          sshTarget: machine.sshTarget,
          corpusPath: machine.corpusPath,
          isOnline: onlineMachines.contains(key)
        )
        agent.mention = uniqueMention(agent.mention, used: usedMentions)
        usedMentions.insert(agent.mention)
        agents.append(agent)
      }
    }
    return agents
  }

  static func uniqueMention(_ base: String, used: Set<String>) -> String {
    var mention = base
    var suffix = 1
    while used.contains(mention.lowercased()) {
      suffix += 1
      mention = "\(base)-\(suffix)"
    }
    return mention
  }

  /// The machine a destination's harness runs on, for grouping pickers by
  /// machine. Local harnesses run on this machine; SSH harnesses on their
  /// SSH host, named the way that host names itself when it publishes
  /// presence. Providers and gateways without a host return nil.
  public static func machineName(
    for destination: AIChatDestinationConfiguration,
    localMachineName: String,
    records: [AIChatLiveHostRecord]
  ) -> String? {
    if isLocalHarness(destination.adapter) { return localMachineName }
    if targetsMachine(destination, keys: Set([machineKey(name: localMachineName)].compactMap { $0 })) {
      return localMachineName
    }
    if isSSHHarness(destination.adapter),
       let key = machineKey(sshTarget: destination.endpoint),
       let machine = records
        .filter({ $0.machine.flatMap { machineKey(sshTarget: $0.sshTarget) } == key })
        .max(by: { $0.updatedAt < $1.updatedAt })?
        .machine {
      return machine.name
    }
    return destination.harnessHostName
  }
}

// MARK: - Detecting this machine

enum AIChatLocalMachineDetector {
  /// This machine's name and SSH address. Reports an address only when an SSH
  /// server accepts connections here, preferring the tailnet name, then the
  /// tailnet address, then the Bonjour name.
  static func detect() -> AIChatLocalMachine {
    let name = Host.current().localizedName?.trimmingCharacters(in: .whitespacesAndNewlines)
    let hostName = ProcessInfo.processInfo.hostName
    let machineName = (name?.isEmpty == false ? name : nil)
      ?? String(hostName.split(separator: ".").first ?? Substring(hostName))
    guard acceptsSSH() else { return AIChatLocalMachine(name: machineName, sshTarget: nil) }
    let addresses = MobileRemoteCoordinator.tailscaleIPv4Addresses()
    let host = addresses.lazy.compactMap(tailnetName(for:)).first
      ?? addresses.first
      ?? (hostName.isEmpty ? nil : hostName)
    return AIChatLocalMachine(
      name: machineName,
      sshTarget: host.map { "\(NSUserName())@\($0)" }
    )
  }

  /// Whether something accepts TCP connections on the loopback SSH port.
  static func acceptsSSH(port: UInt16 = 22) -> Bool {
    let descriptor = socket(AF_INET, SOCK_STREAM, 0)
    guard descriptor >= 0 else { return false }
    defer { close(descriptor) }
    var address = sockaddr_in()
    address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
    address.sin_family = sa_family_t(AF_INET)
    address.sin_port = port.bigEndian
    address.sin_addr.s_addr = inet_addr("127.0.0.1")
    let result = withUnsafePointer(to: &address) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
        connect(descriptor, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
      }
    }
    return result == 0
  }

  /// The MagicDNS name of a tailnet address, when the tailnet resolves it.
  static func tailnetName(for address: String) -> String? {
    var socketAddress = sockaddr_in()
    socketAddress.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
    socketAddress.sin_family = sa_family_t(AF_INET)
    guard inet_pton(AF_INET, address, &socketAddress.sin_addr) == 1 else { return nil }
    var buffer = [CChar](repeating: 0, count: Int(NI_MAXHOST))
    let status = withUnsafePointer(to: &socketAddress) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
        getnameinfo(
          $0,
          socklen_t(MemoryLayout<sockaddr_in>.size),
          &buffer,
          socklen_t(buffer.count),
          nil,
          0,
          NI_NAMEREQD
        )
      }
    }
    guard status == 0 else { return nil }
    let bytes = buffer.prefix { $0 != 0 }.map { UInt8(bitPattern: $0) }
    let name = String(decoding: bytes, as: UTF8.self)
      .trimmingCharacters(in: CharacterSet(charactersIn: "."))
    return name.lowercased().hasSuffix(".ts.net") ? name : nil
  }
}

// MARK: - Store

extension WorkspaceStore {
  nonisolated static let aiChatAdvertisesMachineKey = "Org2Workspace.aiChat.advertisesMachineOverSSH.v1"
  static let aiChatLocalMachineRefreshInterval: TimeInterval = 10 * 60

  /// This host's machine as published in its presence record, or nil when
  /// it does not accept SSH, has no corpus, or the user turned it off.
  func currentAIChatHostMachine() -> AIChatHostMachine? {
    guard aiChatAdvertisesMachineOverSSH,
          let machine = aiChatLocalMachine,
          let sshTarget = machine.sshTarget,
          let corpusRoot
    else { return nil }
    let runtimes = AIChatMachineAgent.advertisedRuntimes(aiChatDestinations)
    guard !runtimes.isEmpty else { return nil }
    return AIChatHostMachine(
      name: machine.name,
      sshTarget: sshTarget,
      corpusPath: Self.homeRelativePath(corpusRoot.standardizedFileURL.path),
      runtimes: runtimes
    )
  }

  nonisolated static func homeRelativePath(_ path: String) -> String {
    let home = NSHomeDirectory()
    guard !home.isEmpty, path.hasPrefix(home + "/") else { return path }
    return "~/" + path.dropFirst(home.count + 1)
  }

  /// Detects this machine's SSH address now and then; publishing presence
  /// calls it, and a change republishes.
  func refreshAIChatLocalMachineIfNeeded(now: Date = Date()) {
    guard !Self.isRunningUnitTests,
          !isDetectingAIChatLocalMachine,
          aiChatLocalMachineCheckedAt.map({ now.timeIntervalSince($0) >= Self.aiChatLocalMachineRefreshInterval }) ?? true
    else { return }
    isDetectingAIChatLocalMachine = true
    aiChatLocalMachineCheckedAt = now
    Task { @MainActor [weak self] in
      let detected = await Task.detached(priority: .utility) {
        AIChatLocalMachineDetector.detect()
      }.value
      guard let self else { return }
      self.isDetectingAIChatLocalMachine = false
      guard detected != self.aiChatLocalMachine else { return }
      let previousKeys = self.aiChatLocalMachineKeys
      self.aiChatLocalMachine = detected
      self.resetAIChatClientsWhoseMachineChanged(previousKeys: previousKeys)
      self.publishAIChatLivePresenceIfNeeded(force: true)
    }
  }

  /// Keys that name this machine in SSH destinations. Until detection
  /// finishes, the host name stands in, so a turn recovered at launch does
  /// not connect to this machine over SSH. Tests describe the machine
  /// explicitly instead of inheriting the test host's name.
  var aiChatLocalMachineKeys: Set<String> {
    var keys = aiChatLocalMachine?.keys ?? []
    if !Self.isRunningUnitTests,
       let key = AIChatMachineAgent.machineKey(name: Self.fallbackLocalMachineName) {
      keys.insert(key)
    }
    return keys
  }

  nonisolated static let isRunningUnitTests = NSClassFromString("XCTestCase") != nil

  /// Clients built before this machine was identified may connect to it
  /// over SSH; rebuild the ones whose routing changed.
  func resetAIChatClientsWhoseMachineChanged(previousKeys: Set<String>) {
    let keys = aiChatLocalMachineKeys
    guard keys != previousKeys else { return }
    for destination in aiChatDestinations
    where AIChatMachineAgent.targetsMachine(destination, keys: keys)
      != AIChatMachineAgent.targetsMachine(destination, keys: previousKeys) {
      invalidateCodexClient(forDestinationID: destination.id)
      invalidateCLIChatClient(forDestinationID: destination.id)
      removeCachedAIChatConfiguration(destinationID: destination.id)
    }
  }

  /// Agents on other machines sharing this corpus that this host can add as
  /// destinations, such as "Codex · Studio".
  public var aiChatMachineAgents: [AIChatMachineAgent] {
    AIChatMachineAgent.available(
      records: aiChatRemoteLiveHosts,
      localMachineKeys: aiChatLocalMachineKeys,
      destinations: aiChatDestinations,
      freshness: aiChatLiveFreshnessInterval
    )
  }

  /// The machine a destination's agent runs on ("Studio", "Laptop"), or
  /// nil for providers and gateways that are not tied to one.
  public func aiChatMachineName(for destination: AIChatDestinationConfiguration) -> String? {
    AIChatMachineAgent.machineName(
      for: destination,
      localMachineName: aiChatLocalMachine?.name ?? Self.fallbackLocalMachineName,
      records: aiChatRemoteLiveHosts
    )
  }

  /// This machine's host name without its domain, read once.
  nonisolated static let fallbackLocalMachineName: String = {
    let hostName = ProcessInfo.processInfo.hostName
    return String(hostName.split(separator: ".").first ?? Substring(hostName))
  }()

  /// Adds the agent as a destination (shared through the corpus when that is
  /// on) and returns its ID. An equivalent destination that already exists
  /// is reused.
  @discardableResult
  public func addAIChatMachineAgent(_ agent: AIChatMachineAgent) -> String? {
    if let existing = aiChatDestinations.first(where: { destination in
      destination.id == agent.id
        || (destination.adapter == agent.adapter
          && AIChatMachineAgent.machineKey(sshTarget: destination.endpoint) == agent.machineKey)
    }) {
      return existing.id
    }
    var agent = agent
    agent.mention = AIChatMachineAgent.uniqueMention(
      agent.mention,
      used: Set(aiChatDestinations.map { $0.mention.lowercased() })
    )
    updateAIChatDestination(agent.destination)
    return aiChatDestination(id: agent.id) == nil ? nil : agent.id
  }

  /// Adds the suggested agent with this destination ID, if there is one.
  @discardableResult
  public func addAIChatMachineAgent(id: String) -> String? {
    if enabledAIChatDestinations.contains(where: { $0.id == id }) { return id }
    guard let agent = aiChatMachineAgents.first(where: { $0.id == id }) else { return nil }
    return addAIChatMachineAgent(agent)
  }

  /// Adds every suggested machine agent that `text` @mentions and no
  /// configured destination answers to, so "@codex-studio" works in a
  /// shared room before anyone set that destination up.
  func addAIChatMachineAgentsMentioned(in text: String) {
    guard text.contains("@") else { return }
    let tokens = AIChatDestinationRouting.mentionTokens(in: text)
    guard !tokens.isEmpty else { return }
    let agents = aiChatMachineAgents
    guard !agents.isEmpty else { return }
    for token in tokens {
      guard AIChatDestinationRouting.destination(forMention: token, enabled: enabledAIChatDestinations) == nil,
            let agent = agents.first(where: { $0.mention.lowercased() == token })
      else { continue }
      addAIChatMachineAgent(agent)
    }
  }

  /// Restores machine agents a conversation uses that this host lacks, for
  /// example after another host added them while corpus sharing was off.
  func addAIChatMachineAgentsUsed(byThreadID threadID: UUID) {
    guard let thread = aiChatThread(withID: threadID) else { return }
    for id in [thread.destinationID] + thread.roomDestinationIDs
    where id.hasPrefix("machine.") && aiChatDestination(id: id) == nil {
      addAIChatMachineAgent(id: id)
    }
  }

  /// Destinations a paired phone can choose: configured ones, then agents on
  /// other online machines that the host adds when the phone first uses them.
  public func mobileRemoteAIDestinations() -> [MobileRemoteAIDestination] {
    let configured = enabledAIChatDestinations.map { destination in
      MobileRemoteAIDestination(
        id: destination.id,
        name: destination.name,
        mention: destination.mention,
        runtime: destination.runtime.rawValue,
        machineName: aiChatMachineName(for: destination)
      )
    }
    let addable = aiChatMachineAgents.filter(\.isOnline).map { agent in
      MobileRemoteAIDestination(
        id: agent.id,
        name: agent.name,
        mention: agent.mention,
        runtime: agent.runtime.rawValue,
        machineName: agent.machineName,
        isAvailableToAdd: true
      )
    }
    return configured + addable
  }
}
