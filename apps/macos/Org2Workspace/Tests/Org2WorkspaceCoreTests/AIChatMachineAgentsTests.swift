import XCTest
@testable import Org2WorkspaceCore

@MainActor
final class AIChatMachineAgentsTests: XCTestCase {
  private func record(
    hostRef: String,
    hostName: String,
    kind: AIChatHostIdentity.Kind = .desktop,
    updatedAt: Date = Date(),
    machine: AIChatHostMachine?
  ) -> AIChatLiveHostRecord {
    AIChatLiveHostRecord(
      writerID: "writer-\(hostRef)",
      host: AIChatHostIdentity(ref: hostRef, name: hostName, kind: kind),
      updatedAt: updatedAt,
      machine: machine
    )
  }

  private func makeStore(_ suite: String) throws -> (WorkspaceStore, URL, () -> Void) {
    let root = FileManager.default.temporaryDirectory
      .appendingPathComponent("celorga-machine-agents-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    let suiteName = "AIChatMachineAgentsTests.\(suite).\(UUID().uuidString)"
    let defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
    let store = WorkspaceStore(
      defaults: defaults,
      aiChatTranscriptURL: root.appendingPathComponent("chat.json"),
      legacyDefaultsDomains: []
    )
    store.setCorpusRoot(root, persistsDefault: false)
    return (store, root, {
      try? FileManager.default.removeItem(at: root)
      UserDefaults().removePersistentDomain(forName: suiteName)
    })
  }

  func testMachineKeysNameTheMachineAnSSHTargetReaches() {
    XCTAssertEqual(AIChatMachineAgent.machineKey(sshTarget: "builder@studio.example.ts.net"), "studio")
    XCTAssertEqual(AIChatMachineAgent.machineKey(sshTarget: "studio"), "studio")
    XCTAssertEqual(AIChatMachineAgent.machineKey(sshTarget: "ssh://builder@Studio.local:22"), "studio")
    XCTAssertEqual(AIChatMachineAgent.machineKey(sshTarget: "builder@100.64.0.7"), "100-64-0-7")
    XCTAssertNil(AIChatMachineAgent.machineKey(sshTarget: "  "))
  }

  func testOnlySSHReachableLocalHarnessesAreAdvertised() {
    var claude = AIChatDestinationConfiguration.defaults.first { $0.adapter == .claudeLocal }!
    claude.isEnabled = true
    let destinations = [
      AIChatDestinationConfiguration.defaults[0],
      claude,
      AIChatDestinationConfiguration(name: "OpenCode", mention: "opencode", adapter: .openCodeLocal),
      AIChatDestinationConfiguration(name: "Remote Pi", mention: "pi-remote", adapter: .piRemote, endpoint: "lab"),
      AIChatDestinationConfiguration(name: "Anthropic", mention: "anthropic", adapter: .anthropic),
    ]
    // Remote and provider destinations do not run on this machine. Claude
    // Code is reachable over SSH through Remote Claude Code.
    XCTAssertEqual(AIChatMachineAgent.advertisedRuntimes(destinations), ["claude", "codex", "openCode"])
  }

  func testAvailableAgentsAreOnePerHarnessAndMachine() {
    let now = Date()
    let studio = AIChatHostMachine(
      name: "Studio",
      sshTarget: "builder@studio.example.ts.net",
      corpusPath: "~/notes",
      runtimes: ["codex", "openCode"]
    )
    let records = [
      // A desktop app and a server on the same machine count once.
      record(hostRef: "desktop-studio", hostName: "Studio", updatedAt: now, machine: studio),
      record(
        hostRef: "server-studio",
        hostName: "Celorga on studio",
        kind: .server,
        updatedAt: now.addingTimeInterval(-5),
        machine: AIChatHostMachine(name: "studio", sshTarget: "builder@studio.example.ts.net", corpusPath: "~/notes", runtimes: ["pi"])
      ),
      record(
        hostRef: "desktop-laptop",
        hostName: "Laptop",
        updatedAt: now.addingTimeInterval(-3_600),
        machine: AIChatHostMachine(name: "Laptop", sshTarget: "builder@laptop.example.ts.net", corpusPath: "~/notes", runtimes: ["codex", "claude"])
      ),
      // This machine is never offered to itself.
      record(
        hostRef: "server-here",
        hostName: "Celorga on here",
        kind: .server,
        updatedAt: now,
        machine: AIChatHostMachine(name: "here", sshTarget: "builder@here.example.ts.net", corpusPath: "~/notes", runtimes: ["codex"])
      ),
      // Hosts that do not accept SSH publish no machine.
      record(hostRef: "desktop-old", hostName: "Old", updatedAt: now, machine: nil),
    ]
    let existing = AIChatDestinationConfiguration.defaults + [
      // Already configured by hand: Studio's OpenCode.
      AIChatDestinationConfiguration(
        id: "hand-made",
        name: "Studio OpenCode",
        mention: "opencode-remote",
        adapter: .openCodeRemote,
        endpoint: "studio.example.ts.net"
      ),
      // Owns the mention the laptop's Codex would get.
      AIChatDestinationConfiguration(name: "Other", mention: "codex-laptop", adapter: .anthropic),
    ]

    let agents = AIChatMachineAgent.available(
      records: records,
      localMachineKeys: ["here"],
      destinations: existing,
      now: now,
      freshness: 150
    )

    XCTAssertEqual(agents.map(\.id), [
      "machine.laptop.claude",
      "machine.laptop.codex",
      "machine.studio.codex",
      "machine.studio.pi",
    ])
    let laptopClaude = agents[0]
    XCTAssertEqual(laptopClaude.name, "Claude Code · Laptop")
    XCTAssertEqual(laptopClaude.mention, "claude-laptop")
    XCTAssertEqual(laptopClaude.destination.adapter, .claudeRemote)
    XCTAssertEqual(laptopClaude.destination.endpoint, "builder@laptop.example.ts.net")
    XCTAssertEqual(laptopClaude.destination.workspaceRoot, "~/notes")
    let laptop = agents[1]
    XCTAssertEqual(laptop.name, "Codex · Laptop")
    XCTAssertEqual(laptop.mention, "codex-laptop-2")
    XCTAssertFalse(laptop.isOnline)
    let studioCodex = agents[2]
    XCTAssertTrue(studioCodex.isOnline)
    XCTAssertEqual(studioCodex.mention, "codex-studio")
    XCTAssertEqual(studioCodex.destination.adapter, .codexManagedRemote)
    XCTAssertEqual(studioCodex.destination.endpoint, "builder@studio.example.ts.net")
    XCTAssertEqual(studioCodex.destination.workspaceRoot, "~/notes")
    XCTAssertEqual(agents[3].destination.adapter, .piRemote)

    XCTAssertEqual(
      AIChatMachineAgent.machineName(
        for: existing.first { $0.id == "hand-made" }!,
        localMachineName: "here",
        records: records
      ),
      "Studio",
      "an SSH destination groups under the name its machine publishes"
    )
    XCTAssertEqual(
      AIChatMachineAgent.machineName(for: existing[0], localMachineName: "here", records: records),
      "here"
    )
    XCTAssertNil(AIChatMachineAgent.machineName(
      for: existing.first { $0.adapter == .anthropic }!,
      localMachineName: "here",
      records: records
    ))
  }

  func testPresenceRecordsFromOlderBuildsDecodeWithoutAMachine() throws {
    let decoder = JSONDecoder()
    decoder.dateDecodingStrategy = .iso8601
    let old = """
    {"schema":"org2:ai-chat-live-host:v1","writerID":"w","hostRef":"h","hostName":"Old",
     "hostKind":"desktop","updatedAt":"2026-01-01T00:00:00Z","isOnline":true,
     "enabledDestinationIDs":["builtin.codex"],"turns":[]}
    """
    XCTAssertNil(try decoder.decode(AIChatLiveHostRecord.self, from: Data(old.utf8)).machine)

    let encoder = JSONEncoder()
    encoder.dateEncodingStrategy = .iso8601
    let machine = AIChatHostMachine(name: "Studio", sshTarget: "builder@studio", corpusPath: "~/notes", runtimes: ["codex"])
    let current = record(hostRef: "h", hostName: "Studio", machine: machine)
    let decoded = try decoder.decode(AIChatLiveHostRecord.self, from: encoder.encode(current))
    XCTAssertEqual(decoded.machine, machine)
  }

  func testPresenceAdvertisesThisMachineOnlyWhenItAcceptsSSHAndTheUserAllowsIt() throws {
    let (store, root, cleanup) = try makeStore("presence")
    defer { cleanup() }
    store.aiChatLocalMachine = AIChatLocalMachine(name: "Studio", sshTarget: nil)
    XCTAssertNil(store.currentAIChatLiveRecord().machine)

    store.aiChatLocalMachine = AIChatLocalMachine(name: "Studio", sshTarget: "builder@studio.example.ts.net")
    let machine = try XCTUnwrap(store.currentAIChatLiveRecord().machine)
    XCTAssertEqual(machine.name, "Studio")
    XCTAssertEqual(machine.sshTarget, "builder@studio.example.ts.net")
    XCTAssertEqual(machine.runtimes, ["codex"])
    XCTAssertEqual(
      machine.corpusPath,
      WorkspaceStore.homeRelativePath(root.standardizedFileURL.path)
    )

    store.aiChatAdvertisesMachineOverSSH = false
    XCTAssertNil(store.currentAIChatLiveRecord().machine)
  }

  func testMentioningAnotherMachinesAgentAddsItAndRoutesTheRoomToIt() throws {
    let (store, _, cleanup) = try makeStore("room")
    defer { cleanup() }
    store.aiChatLocalMachine = AIChatLocalMachine(name: "here", sshTarget: "builder@here.example.ts.net")
    store.aiChatRemoteLiveHosts = [record(
      hostRef: "desktop-studio",
      hostName: "Studio",
      machine: AIChatHostMachine(
        name: "Studio",
        sshTarget: "builder@studio.example.ts.net",
        corpusPath: "~/notes",
        runtimes: ["codex"]
      )
    )]
    XCTAssertEqual(store.aiChatMachineAgents.map(\.mention), ["codex-studio"])

    store.createAIChatSharedRoom()
    let roomID = try XCTUnwrap(store.selectedAIChatThreadID)
    _ = store.submitAIChatMessage("@codex-studio check the build", attachments: [], in: roomID)

    let destination = try XCTUnwrap(store.aiChatDestination(id: "machine.studio.codex"))
    XCTAssertEqual(destination.name, "Codex · Studio")
    XCTAssertEqual(destination.adapter, .codexManagedRemote)
    XCTAssertEqual(destination.endpoint, "builder@studio.example.ts.net")
    XCTAssertEqual(destination.workspaceRoot, "~/notes")
    XCTAssertTrue(store.aiChatMachineAgents.isEmpty, "an added agent is no longer a suggestion")
    let sent = store.aiChatMessages(for: roomID).filter { $0.role == .user }
    XCTAssertEqual(sent.map(\.targetDestinationID), ["machine.studio.codex"])
    XCTAssertTrue(store.aiChatThread(withID: roomID)?.roomDestinationIDs.contains("machine.studio.codex") == true)

    // Adding it again reuses the destination.
    XCTAssertEqual(store.addAIChatMachineAgent(id: "machine.studio.codex"), "machine.studio.codex")
    XCTAssertEqual(store.aiChatDestinations.filter { $0.adapter == .codexManagedRemote }.count, 1)
  }

  func testPhonesSeeEveryAgentGroupedByMachine() throws {
    let (store, _, cleanup) = try makeStore("mobile")
    defer { cleanup() }
    store.aiChatLocalMachine = AIChatLocalMachine(name: "here", sshTarget: nil)
    store.aiChatRemoteLiveHosts = [
      record(
        hostRef: "desktop-studio",
        hostName: "Studio",
        machine: AIChatHostMachine(name: "Studio", sshTarget: "builder@studio", corpusPath: "~/notes", runtimes: ["codex"])
      ),
      record(
        hostRef: "desktop-laptop",
        hostName: "Laptop",
        updatedAt: Date().addingTimeInterval(-3_600),
        machine: AIChatHostMachine(name: "Laptop", sshTarget: "builder@laptop", corpusPath: "~/notes", runtimes: ["codex"])
      ),
    ]

    let destinations = store.mobileRemoteAIDestinations()
    let codex = try XCTUnwrap(destinations.first { $0.id == AIChatDestinationConfiguration.localCodexID })
    XCTAssertEqual(codex.machineName, "here")
    XCTAssertNil(codex.isAvailableToAdd)
    let studio = try XCTUnwrap(destinations.first { $0.id == "machine.studio.codex" })
    XCTAssertEqual(studio.machineName, "Studio")
    XCTAssertEqual(studio.mention, "codex-studio")
    XCTAssertEqual(studio.isAvailableToAdd, true)
    XCTAssertFalse(destinations.contains { $0.id == "machine.laptop.codex" }, "offline machines are not offered")

    // Choosing it from the phone adds it on the host.
    XCTAssertEqual(store.addAIChatMachineAgent(id: "machine.studio.codex"), "machine.studio.codex")
    XCTAssertNil(store.mobileRemoteAIDestinations().first { $0.id == "machine.studio.codex" }?.isAvailableToAdd)
  }

  func testAnSSHDestinationForThisMachineRunsTheLocalHarness() {
    let studioCodex = AIChatDestinationConfiguration(
      id: "machine.studio.codex",
      name: "Codex · Studio",
      mention: "codex-studio",
      adapter: .codexManagedRemote,
      endpoint: "builder@studio.example.ts.net",
      workspaceRoot: "~/notes"
    )
    let onStudio = AIChatMachineAgent.runningLocally(studioCodex, machineKeys: ["studio"])
    XCTAssertEqual(onStudio.adapter, .codexLocal)
    XCTAssertEqual(onStudio.id, studioCodex.id)
    XCTAssertEqual(onStudio.mention, "codex-studio")
    XCTAssertEqual(onStudio.endpoint, "")
    XCTAssertEqual(
      AIChatMachineAgent.runningLocally(studioCodex, machineKeys: ["laptop"]),
      studioCodex,
      "another machine still reaches Studio over SSH"
    )
    for (remote, local) in [
      (AIChatDestinationAdapter.openCodeRemote, AIChatDestinationAdapter.openCodeLocal),
      (.piRemote, .piLocal),
      (.antigravityRemote, .antigravityLocal),
    ] {
      var destination = studioCodex
      destination.adapter = remote
      XCTAssertEqual(AIChatMachineAgent.runningLocally(destination, machineKeys: ["studio"]).adapter, local)
    }
  }

  func testTheStoreRunsItsOwnMachinesDestinationsLocally() throws {
    let (store, _, cleanup) = try makeStore("local")
    defer { cleanup() }
    store.aiChatLocalMachine = AIChatLocalMachine(name: "Studio", sshTarget: "builder@studio.example.ts.net")
    store.updateAIChatDestination(AIChatDestinationConfiguration(
      id: "machine.studio.opencode",
      name: "OpenCode · Studio",
      mention: "opencode-studio",
      adapter: .openCodeRemote,
      endpoint: "builder@studio.example.ts.net",
      workspaceRoot: "~/notes"
    ))
    store.updateAIChatDestination(AIChatDestinationConfiguration(
      id: "machine.laptop.codex",
      name: "Codex · Laptop",
      mention: "codex-laptop",
      adapter: .codexManagedRemote,
      endpoint: "builder@laptop.example.ts.net",
      workspaceRoot: "~/notes"
    ))

    XCTAssertEqual(store.aiChatDestination(id: "machine.studio.opencode")?.adapter, .openCodeLocal)
    XCTAssertEqual(store.aiChatDestination(id: "machine.laptop.codex")?.adapter, .codexManagedRemote)
    // The stored and shared configuration keeps the SSH form for other hosts.
    XCTAssertEqual(
      store.aiChatDestinations.first { $0.id == "machine.studio.opencode" }?.adapter,
      .openCodeRemote
    )
    XCTAssertEqual(
      store.aiChatMachineName(for: store.aiChatDestinations.first { $0.id == "machine.studio.opencode" }!),
      "Studio"
    )
  }
}
