import AVFoundation
import CoreAudio
import CoreMedia
import Foundation
import IOKit

/// How a microphone reaches the Mac.
public enum MeetingMicrophoneTransport: String, Equatable, Sendable {
  case builtIn
  /// USB, Thunderbolt, and other cabled inputs.
  case wired
  case bluetooth
  /// An iPhone offered as a microphone.
  case continuity
  /// Loopback drivers and aggregate devices.
  case virtual
}

public struct MeetingMicrophone: Equatable, Sendable, Identifiable {
  public let uid: String
  public let name: String
  public let transport: MeetingMicrophoneTransport
  public let isSystemDefault: Bool
  /// Another app, such as the call being recorded, is capturing from this input.
  public let isCapturedByAnotherApp: Bool

  public var id: String { uid }

  public init(
    uid: String,
    name: String,
    transport: MeetingMicrophoneTransport,
    isSystemDefault: Bool = false,
    isCapturedByAnotherApp: Bool = false
  ) {
    self.uid = uid
    self.name = name
    self.transport = transport
    self.isSystemDefault = isSystemDefault
    self.isCapturedByAnotherApp = isCapturedByAnotherApp
  }
}

/// Chooses which input a recording uses. The macOS default input is one signal
/// among several: it can name a microphone that is switched off, such as the
/// built-in microphone of a laptop whose lid is closed.
public enum MeetingMicrophoneSelector {
  /// Inputs worth recording from, best first:
  ///
  /// 1. the microphone named in Settings,
  /// 2. a microphone another app is capturing from (the call's own input),
  /// 3. the macOS default input,
  /// 4. any other cabled microphone, then the built-in one.
  ///
  /// A built-in microphone behind a closed lid is skipped. Bluetooth, iPhone,
  /// and virtual inputs are used only when one of the first three rules names
  /// them, because opening them has side effects: a headset drops to call
  /// quality and an iPhone wakes up. When nothing qualifies, the macOS default
  /// is returned so a recording can still start.
  public static func ranked(
    _ microphones: [MeetingMicrophone],
    preferredName: String?,
    isLidClosed: Bool
  ) -> [MeetingMicrophone] {
    let preferred = normalizedName(preferredName)
    func tier(_ microphone: MeetingMicrophone) -> Int? {
      if microphone.transport == .builtIn && isLidClosed { return nil }
      if let preferred, normalizedName(microphone.name) == preferred { return 0 }
      if microphone.isCapturedByAnotherApp { return 1 }
      if microphone.isSystemDefault { return 2 }
      switch microphone.transport {
      case .wired: return 3
      case .builtIn: return 4
      case .bluetooth, .continuity, .virtual: return nil
      }
    }
    let eligible = microphones
      .compactMap { microphone in tier(microphone).map { (tier: $0, microphone: microphone) } }
      .sorted { left, right in
        if left.tier != right.tier { return left.tier < right.tier }
        if left.microphone.isSystemDefault != right.microphone.isSystemDefault {
          return left.microphone.isSystemDefault
        }
        let leftOrder = transportOrder(left.microphone.transport)
        let rightOrder = transportOrder(right.microphone.transport)
        if leftOrder != rightOrder { return leftOrder < rightOrder }
        if left.microphone.name != right.microphone.name {
          return left.microphone.name.localizedStandardCompare(right.microphone.name) == .orderedAscending
        }
        return left.microphone.uid < right.microphone.uid
      }
      .map(\.microphone)
    if !eligible.isEmpty { return eligible }
    return microphones.filter(\.isSystemDefault)
  }

  /// Whether a process capturing from an input says anything about which
  /// microphone the person is talking into. macOS services that listen in the
  /// background (voice assistants, screen recording) do not; Apple's own call
  /// and browser processes do.
  public static func processIndicatesActiveMicrophone(bundleID: String) -> Bool {
    let trimmed = bundleID.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return false }
    guard trimmed.hasPrefix("com.apple.") else { return true }
    let applePrefixes = [
      "com.apple.WebKit",
      "com.apple.Safari",
      "com.apple.FaceTime",
      "com.apple.avconferenced"
    ]
    return applePrefixes.contains(where: trimmed.hasPrefix)
  }

  private static func transportOrder(_ transport: MeetingMicrophoneTransport) -> Int {
    switch transport {
    case .wired: 0
    case .builtIn: 1
    case .bluetooth: 2
    case .continuity: 3
    case .virtual: 4
    }
  }

  private static func normalizedName(_ name: String?) -> String? {
    guard let name else { return nil }
    let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed.lowercased()
  }
}

/// The hardware facts a recording consults. Tests replace it.
struct MeetingMicrophoneEnvironment: Sendable {
  var microphones: @Sendable () -> [MeetingMicrophone]
  var isLidClosed: @Sendable () -> Bool

  static let live = MeetingMicrophoneEnvironment(
    microphones: { MeetingMicrophoneHardware.microphones() },
    isLidClosed: { MeetingMicrophoneHardware.isLidClosed() }
  )
}

public enum MeetingMicrophoneHardware {
  /// Connected inputs, with the macOS default and the inputs other apps are
  /// capturing from marked.
  public static func microphones() -> [MeetingMicrophone] {
    let system = AudioObjectID(kAudioObjectSystemObject)
    let defaultInput: AudioObjectID = value(system, kAudioHardwarePropertyDefaultInputDevice, initial: 0) ?? 0
    let captured = devicesCapturedByOtherApps()
    return objectList(system, kAudioHardwarePropertyDevices).compactMap { device in
      guard !objectList(device, kAudioDevicePropertyStreams, scope: kAudioObjectPropertyScopeInput).isEmpty else {
        return nil
      }
      let isAlive: UInt32 = value(device, kAudioDevicePropertyDeviceIsAlive, initial: 1) ?? 1
      guard isAlive != 0,
            let uid = string(device, kAudioDevicePropertyDeviceUID), !uid.isEmpty
      else {
        return nil
      }
      let transportCode: UInt32 = value(device, kAudioDevicePropertyTransportType, initial: 0) ?? 0
      return MeetingMicrophone(
        uid: uid,
        name: string(device, kAudioObjectPropertyName) ?? uid,
        transport: transport(forCoreAudioTransportType: transportCode),
        isSystemDefault: device == defaultInput,
        isCapturedByAnotherApp: captured.contains(device)
      )
    }
  }

  public static func transport(forCoreAudioTransportType code: UInt32) -> MeetingMicrophoneTransport {
    switch code {
    case kAudioDeviceTransportTypeBuiltIn:
      .builtIn
    case kAudioDeviceTransportTypeBluetooth, kAudioDeviceTransportTypeBluetoothLE:
      .bluetooth
    case kAudioDeviceTransportTypeContinuityCaptureWired, kAudioDeviceTransportTypeContinuityCaptureWireless:
      .continuity
    case kAudioDeviceTransportTypeVirtual, kAudioDeviceTransportTypeAggregate, kAudioDeviceTransportTypeUnknown:
      .virtual
    default:
      .wired
    }
  }

  /// A laptop switches its built-in microphone off while the lid is closed.
  public static func isLidClosed() -> Bool {
    let service = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOPMrootDomain"))
    guard service != 0 else { return false }
    defer { IOObjectRelease(service) }
    let property = IORegistryEntryCreateCFProperty(
      service,
      "AppleClamshellState" as CFString,
      kCFAllocatorDefault,
      0
    )?.takeRetainedValue()
    return (property as? Bool) ?? false
  }

  private static func devicesCapturedByOtherApps() -> Set<AudioObjectID> {
    guard #available(macOS 14.2, *) else { return [] }
    let system = AudioObjectID(kAudioObjectSystemObject)
    let ownProcess = getpid()
    var devices = Set<AudioObjectID>()
    for process in objectList(system, kAudioHardwarePropertyProcessObjectList) {
      let isRunningInput: UInt32 = value(process, kAudioProcessPropertyIsRunningInput, initial: 0) ?? 0
      guard isRunningInput != 0 else { continue }
      let processID: pid_t = value(process, kAudioProcessPropertyPID, initial: -1) ?? -1
      guard processID != ownProcess else { continue }
      let bundleID = string(process, kAudioProcessPropertyBundleID) ?? ""
      guard MeetingMicrophoneSelector.processIndicatesActiveMicrophone(bundleID: bundleID) else { continue }
      devices.formUnion(
        objectList(process, kAudioProcessPropertyDevices, scope: kAudioObjectPropertyScopeInput)
      )
    }
    return devices
  }

  private static func address(
    _ selector: AudioObjectPropertySelector,
    _ scope: AudioObjectPropertyScope
  ) -> AudioObjectPropertyAddress {
    AudioObjectPropertyAddress(mSelector: selector, mScope: scope, mElement: kAudioObjectPropertyElementMain)
  }

  private static func value<T>(
    _ object: AudioObjectID,
    _ selector: AudioObjectPropertySelector,
    scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal,
    initial: T
  ) -> T? {
    var propertyAddress = address(selector, scope)
    var result = initial
    var size = UInt32(MemoryLayout<T>.size)
    let status = withUnsafeMutablePointer(to: &result) {
      AudioObjectGetPropertyData(object, &propertyAddress, 0, nil, &size, $0)
    }
    return status == noErr ? result : nil
  }

  private static func objectList(
    _ object: AudioObjectID,
    _ selector: AudioObjectPropertySelector,
    scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal
  ) -> [AudioObjectID] {
    var propertyAddress = address(selector, scope)
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(object, &propertyAddress, 0, nil, &size) == noErr, size > 0 else {
      return []
    }
    var objects = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
    guard AudioObjectGetPropertyData(object, &propertyAddress, 0, nil, &size, &objects) == noErr else {
      return []
    }
    return Array(objects.prefix(Int(size) / MemoryLayout<AudioObjectID>.size))
  }

  private static func string(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector) -> String? {
    var propertyAddress = address(selector, kAudioObjectPropertyScopeGlobal)
    var result: Unmanaged<CFString>?
    var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    let status = withUnsafeMutablePointer(to: &result) {
      AudioObjectGetPropertyData(object, &propertyAddress, 0, nil, &size, $0)
    }
    guard status == noErr, let result else { return nil }
    return result.takeRetainedValue() as String
  }
}

/// Mono 16-bit samples as they are written to the recording.
enum MeetingMicrophoneSamples {
  /// Averages interleaved channels into one.
  static func mono(fromInterleaved samples: UnsafeBufferPointer<Int16>, channels: Int) -> [Int16] {
    guard channels > 1 else { return Array(samples) }
    let frames = samples.count / channels
    var mono = [Int16](repeating: 0, count: frames)
    for frame in 0..<frames {
      var sum = 0
      for channel in 0..<channels {
        sum += Int(samples[frame * channels + channel])
      }
      mono[frame] = Int16(sum / channels)
    }
    return mono
  }

  static func mono(fromInterleaved samples: UnsafeBufferPointer<Float32>, channels: Int) -> [Int16] {
    let channels = max(1, channels)
    let frames = samples.count / channels
    var mono = [Int16](repeating: 0, count: frames)
    for frame in 0..<frames {
      var sum: Float32 = 0
      for channel in 0..<channels {
        sum += samples[frame * channels + channel]
      }
      mono[frame] = int16(fromUnit: sum / Float32(channels))
    }
    return mono
  }

  /// Averages one buffer per channel into one channel.
  static func mono(fromPlanar channels: [[Int16]]) -> [Int16] {
    guard let frames = channels.map(\.count).min(), frames > 0 else { return [] }
    guard channels.count > 1 else { return Array(channels[0].prefix(frames)) }
    return (0..<frames).map { frame in
      Int16(channels.reduce(0) { $0 + Int($1[frame]) } / channels.count)
    }
  }

  static func int16(fromUnit value: Float32) -> Int16 {
    guard value.isFinite else { return 0 }
    return Int16((max(-1, min(1, value)) * Float32(Int16.max)).rounded())
  }

  /// Changes the sample rate by linear interpolation. The capture output
  /// already delivers the recording's rate; this only keeps a file coherent
  /// if an input ever arrives at another one.
  static func resampled(_ samples: [Int16], from sourceRate: Double, to targetRate: Double) -> [Int16] {
    guard sourceRate > 0, targetRate > 0, sourceRate != targetRate, !samples.isEmpty else { return samples }
    let count = Int((Double(samples.count) * targetRate / sourceRate).rounded())
    guard count > 0 else { return [] }
    let step = sourceRate / targetRate
    return (0..<count).map { index in
      let position = Double(index) * step
      let lower = min(samples.count - 1, Int(position))
      let upper = min(samples.count - 1, lower + 1)
      let fraction = position - Double(lower)
      return Int16((Double(samples[lower]) * (1 - fraction) + Double(samples[upper]) * fraction).rounded())
    }
  }

  static func meterSnapshot(of samples: [Int16]) -> MeetingInputMeterSnapshot {
    guard !samples.isEmpty else { return .silent }
    var sumSquares = 0.0
    var peak = 0.0
    for sample in samples {
      let value = Double(sample) / Double(Int16.max)
      sumSquares += value * value
      peak = max(peak, abs(value))
    }
    let rms = sqrt(sumSquares / Double(samples.count))
    let averageDecibels = Float(20 * log10(max(rms, 0.000_001)))
    let peakDecibels = Float(20 * log10(max(peak, 0.000_001)))
    return MeetingInputMeterSnapshot(
      averageLevel: MeetingAudioRecorder.normalizedMeterLevel(fromDecibels: averageDecibels),
      peakLevel: MeetingAudioRecorder.normalizedMeterLevel(fromDecibels: peakDecibels),
      averagePowerDecibels: averageDecibels,
      peakPowerDecibels: peakDecibels
    )
  }
}

/// Decides when a recording should leave an input that delivers nothing.
///
/// A dead input delivers exact zeros; a quiet room never does. An input that
/// has delivered sound is kept through later silence, because that silence is
/// usually a deliberate hardware mute. The built-in microphone is the
/// exception: closing the lid switches it off mid-recording.
struct MeetingMicrophoneSilenceMonitor: Equatable, Sendable {
  static let deadInputSeconds = 3.0

  private(set) var hasHeardSignal = false
  private(set) var silentFrames = 0

  mutating func reset() {
    hasHeardSignal = false
    silentFrames = 0
  }

  /// Returns true when the input should be treated as dead.
  mutating func shouldLeaveInput(
    afterFrames frames: Int,
    containingSignal: Bool,
    sampleRate: Double,
    isBuiltInBehindClosedLid: () -> Bool
  ) -> Bool {
    guard !containingSignal else {
      hasHeardSignal = true
      silentFrames = 0
      return false
    }
    silentFrames += frames
    guard Double(silentFrames) >= Self.deadInputSeconds * sampleRate else { return false }
    // Ask again after another interval rather than on every buffer.
    silentFrames = 0
    return !hasHeardSignal || isBuiltInBehindClosedLid()
  }
}

/// Writes a mono 16-bit PCM WAV file whose header stays current, so a
/// recording interrupted by a crash or power loss remains readable.
final class MeetingWAVFileWriter {
  static let headerByteCount = 44

  private let handle: FileHandle
  private(set) var sampleRate: Int
  private(set) var frameCount = 0
  private var framesAtLastHeaderUpdate = 0

  var duration: TimeInterval {
    sampleRate > 0 ? Double(frameCount) / Double(sampleRate) : 0
  }

  init(url: URL, sampleRate: Int) throws {
    self.sampleRate = sampleRate
    try Self.header(sampleRate: sampleRate, frameCount: 0).write(to: url, options: .atomic)
    handle = try FileHandle(forWritingTo: url)
    try handle.seekToEnd()
  }

  /// Adopts the rate the input actually delivers. Only possible before any
  /// audio has been written.
  func adoptSampleRate(_ rate: Int) throws {
    guard frameCount == 0, rate > 0, rate != sampleRate else { return }
    sampleRate = rate
    try writeHeader()
  }

  func append(_ samples: [Int16]) throws {
    guard !samples.isEmpty else { return }
    let data = samples.withUnsafeBufferPointer { Data(buffer: $0) }
    try handle.write(contentsOf: data)
    frameCount += samples.count
    if frameCount - framesAtLastHeaderUpdate >= sampleRate * 2 {
      try writeHeader()
    }
  }

  func finish() throws {
    try writeHeader()
    try handle.close()
  }

  private func writeHeader() throws {
    try handle.seek(toOffset: 0)
    try handle.write(contentsOf: Self.header(sampleRate: sampleRate, frameCount: frameCount))
    try handle.seekToEnd()
    framesAtLastHeaderUpdate = frameCount
  }

  static func header(sampleRate: Int, frameCount: Int) -> Data {
    let bytesPerFrame = 2
    let dataBytes = UInt32(clamping: frameCount * bytesPerFrame)
    var data = Data(capacity: headerByteCount)
    func append<T: FixedWidthInteger>(_ value: T) {
      withUnsafeBytes(of: value.littleEndian) { data.append(contentsOf: $0) }
    }
    data.append(contentsOf: Array("RIFF".utf8))
    append(UInt32(clamping: UInt64(dataBytes) + UInt64(headerByteCount - 8)))
    data.append(contentsOf: Array("WAVE".utf8))
    data.append(contentsOf: Array("fmt ".utf8))
    append(UInt32(16))
    append(UInt16(1))
    append(UInt16(1))
    append(UInt32(sampleRate))
    append(UInt32(sampleRate * bytesPerFrame))
    append(UInt16(bytesPerFrame))
    append(UInt16(16))
    data.append(contentsOf: Array("data".utf8))
    append(dataBytes)
    return data
  }
}

/// Records one microphone to a WAV file and moves to another input when the
/// current one is dead or unplugged. The file keeps one continuous timeline
/// across a change of input.
final class MeetingMicrophoneCapture: NSObject, AVCaptureAudioDataOutputSampleBufferDelegate, @unchecked Sendable {
  static let sampleRate = 16_000

  private struct Shared {
    var microphone: MeetingMicrophone?
    var inputGeneration = 0
    var isPaused = false
    var isFinished = false
    var isChangingInput = false
    var snapshot = MeetingInputMeterSnapshot.silent
  }

  private let audioURL: URL
  private let preferredName: String?
  private let environment: MeetingMicrophoneEnvironment
  private let sessionQueue = DispatchQueue(label: "org.celorga.meeting-microphone.session")
  private let sampleQueue = DispatchQueue(label: "org.celorga.meeting-microphone.samples")
  private let lock = NSLock()
  private var shared = Shared()

  // Owned by sessionQueue.
  private let session = AVCaptureSession()
  private let output = AVCaptureAudioDataOutput()
  private var input: AVCaptureDeviceInput?
  private var triedUIDs: Set<String> = []
  private var firstAttachedUID: String?
  private var sessionRestartsRemaining = 5
  private var observers: [NSObjectProtocol] = []

  // Owned by sampleQueue.
  private var writer: MeetingWAVFileWriter?
  private var silence = MeetingMicrophoneSilenceMonitor()
  private var observedGeneration = 0

  init(audioURL: URL, preferredName: String?, environment: MeetingMicrophoneEnvironment = .live) {
    self.audioURL = audioURL
    self.preferredName = preferredName
    self.environment = environment
  }

  var microphone: MeetingMicrophone? {
    lock.withLock { shared.microphone }
  }

  var inputMeterSnapshot: MeetingInputMeterSnapshot {
    lock.withLock { shared.isPaused ? .silent : shared.snapshot }
  }

  func start() async throws {
    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
      sessionQueue.async {
        continuation.resume(with: Result { try self.startOnSessionQueue() })
      }
    }
  }

  func pause() {
    lock.withLock { shared.isPaused = true }
    sessionQueue.sync { session.stopRunning() }
  }

  func resume() throws {
    let isRunning = sessionQueue.sync { () -> Bool in
      session.startRunning()
      return session.isRunning
    }
    guard isRunning else { throw MeetingRecorderError.startFailed }
    lock.withLock { shared.isPaused = false }
  }

  /// Stops capture and returns the recorded duration, which excludes pauses.
  func stop() -> TimeInterval {
    lock.withLock { shared.isFinished = true }
    sessionQueue.sync {
      observers.forEach(NotificationCenter.default.removeObserver)
      observers = []
      session.stopRunning()
    }
    return sampleQueue.sync {
      let duration = writer?.duration ?? 0
      try? writer?.finish()
      writer = nil
      return duration
    }
  }

  private func startOnSessionQueue() throws {
    let writer = try MeetingWAVFileWriter(url: audioURL, sampleRate: Self.sampleRate)
    sampleQueue.sync { self.writer = writer }

    output.audioSettings = [
      AVFormatIDKey: Int(kAudioFormatLinearPCM),
      AVSampleRateKey: Self.sampleRate,
      AVLinearPCMBitDepthKey: 16,
      AVLinearPCMIsFloatKey: false,
      AVLinearPCMIsBigEndianKey: false,
      AVLinearPCMIsNonInterleaved: false
    ]
    output.setSampleBufferDelegate(self, queue: sampleQueue)
    guard session.canAddOutput(output) else { throw MeetingRecorderError.startFailed }
    session.addOutput(output)

    guard attachBestInput(excluding: []) else {
      sampleQueue.sync {
        try? self.writer?.finish()
        self.writer = nil
      }
      throw MeetingRecorderError.noMicrophone
    }
    session.startRunning()
    guard session.isRunning else {
      sampleQueue.sync {
        try? self.writer?.finish()
        self.writer = nil
      }
      throw MeetingRecorderError.startFailed
    }
    observeHardware()
  }

  /// Attaches the best-ranked input that opens, skipping `excluding`.
  private func attachBestInput(excluding excluded: Set<String>) -> Bool {
    let ranked = MeetingMicrophoneSelector.ranked(
      environment.microphones(),
      preferredName: preferredName,
      isLidClosed: environment.isLidClosed()
    ).filter { !excluded.contains($0.uid) }
    for candidate in ranked where attach(candidate) {
      return true
    }
    // Core Audio listed nothing usable; let AVFoundation name its default.
    if excluded.isEmpty, firstAttachedUID == nil, let device = AVCaptureDevice.default(for: .audio) {
      return attach(
        MeetingMicrophone(uid: device.uniqueID, name: device.localizedName, transport: .wired)
      )
    }
    return false
  }

  private func attach(_ microphone: MeetingMicrophone) -> Bool {
    // An input that will not open counts as tried, so it is not retried on
    // every silence check.
    triedUIDs.insert(microphone.uid)
    guard let device = AVCaptureDevice(uniqueID: microphone.uid),
          let newInput = try? AVCaptureDeviceInput(device: device)
    else {
      return false
    }
    session.beginConfiguration()
    let previous = input
    if let previous { session.removeInput(previous) }
    guard session.canAddInput(newInput) else {
      if let previous, session.canAddInput(previous) { session.addInput(previous) }
      session.commitConfiguration()
      return false
    }
    session.addInput(newInput)
    session.commitConfiguration()
    input = newInput
    if firstAttachedUID == nil { firstAttachedUID = microphone.uid }
    lock.withLock {
      shared.microphone = microphone
      shared.inputGeneration += 1
    }
    return true
  }

  /// Moves to the next input. When every input has been tried and found
  /// silent, returns to the first one in case it wakes up; an input plugged
  /// in later is untried and is picked up by the next silence check.
  private func leaveCurrentInput(becauseItWasUnplugged unplugged: Bool) {
    defer { lock.withLock { shared.isChangingInput = false } }
    guard !lock.withLock({ shared.isFinished }) else { return }
    let currentUID = lock.withLock { shared.microphone?.uid }
    if attachBestInput(excluding: triedUIDs) { return }
    if unplugged {
      _ = attachBestInput(excluding: Set([currentUID].compactMap { $0 }))
      return
    }
    guard let firstAttachedUID, firstAttachedUID != currentUID,
          let first = environment.microphones().first(where: { $0.uid == firstAttachedUID })
    else {
      return
    }
    _ = attach(first)
  }

  /// A recording whose only input was unplugged resumes when one returns.
  private func reattachAfterReconnection() {
    guard !lock.withLock({ shared.isFinished }), let input, !input.device.isConnected else { return }
    _ = attachBestInput(excluding: [])
  }

  private func observeHardware() {
    let center = NotificationCenter.default
    observers.append(
      center.addObserver(forName: AVCaptureDevice.wasDisconnectedNotification, object: nil, queue: nil) {
        [weak self] notification in
        guard let self, let uid = (notification.object as? AVCaptureDevice)?.uniqueID else { return }
        let shouldLeave = self.lock.withLock { () -> Bool in
          guard self.shared.microphone?.uid == uid, !self.shared.isChangingInput, !self.shared.isFinished else {
            return false
          }
          self.shared.isChangingInput = true
          return true
        }
        guard shouldLeave else { return }
        self.sessionQueue.async { self.leaveCurrentInput(becauseItWasUnplugged: true) }
      }
    )
    observers.append(
      center.addObserver(forName: AVCaptureDevice.wasConnectedNotification, object: nil, queue: nil) {
        [weak self] _ in
        guard let self else { return }
        self.sessionQueue.async { self.reattachAfterReconnection() }
      }
    )
    observers.append(
      center.addObserver(forName: AVCaptureSession.runtimeErrorNotification, object: session, queue: nil) {
        [weak self] _ in
        guard let self else { return }
        self.sessionQueue.async {
          let state = self.lock.withLock { (self.shared.isPaused, self.shared.isFinished) }
          guard !state.0, !state.1, !self.session.isRunning, self.sessionRestartsRemaining > 0 else { return }
          self.sessionRestartsRemaining -= 1
          self.session.startRunning()
        }
      }
    )
  }

  func captureOutput(
    _ output: AVCaptureOutput,
    didOutput sampleBuffer: CMSampleBuffer,
    from connection: AVCaptureConnection
  ) {
    let state = lock.withLock { (shared.isPaused, shared.isFinished, shared.inputGeneration, shared.microphone) }
    guard !state.0, !state.1, let writer else { return }
    if state.2 != observedGeneration {
      observedGeneration = state.2
      silence.reset()
    }
    guard let delivered = Self.monoSamples(from: sampleBuffer), !delivered.samples.isEmpty else { return }
    do {
      try writer.adoptSampleRate(Int(delivered.sampleRate.rounded()))
      let samples = MeetingMicrophoneSamples.resampled(
        delivered.samples,
        from: delivered.sampleRate,
        to: Double(writer.sampleRate)
      )
      try writer.append(samples)
      let snapshot = MeetingMicrophoneSamples.meterSnapshot(of: samples)
      lock.withLock { shared.snapshot = snapshot }

      let shouldLeave = silence.shouldLeaveInput(
        afterFrames: samples.count,
        containingSignal: samples.contains { $0 != 0 },
        sampleRate: Double(writer.sampleRate),
        isBuiltInBehindClosedLid: { state.3?.transport == .builtIn && self.environment.isLidClosed() }
      )
      guard shouldLeave else { return }
      let canChange = lock.withLock { () -> Bool in
        guard !shared.isChangingInput else { return false }
        shared.isChangingInput = true
        return true
      }
      guard canChange else { return }
      sessionQueue.async { self.leaveCurrentInput(becauseItWasUnplugged: false) }
    } catch {
      // A failed write loses this buffer only; the next one is still tried.
    }
  }

  /// Reads a delivered buffer as mono 16-bit samples with its sample rate.
  static func monoSamples(from sampleBuffer: CMSampleBuffer) -> (samples: [Int16], sampleRate: Double)? {
    guard let formatDescription = CMSampleBufferGetFormatDescription(sampleBuffer),
          let description = CMAudioFormatDescriptionGetStreamBasicDescription(formatDescription)?.pointee,
          description.mFormatID == kAudioFormatLinearPCM
    else {
      return nil
    }
    let isFloat = description.mFormatFlags & kAudioFormatFlagIsFloat != 0
    let isPlanar = description.mFormatFlags & kAudioFormatFlagIsNonInterleaved != 0
    let isBigEndian = description.mFormatFlags & kAudioFormatFlagIsBigEndian != 0
    let bits = Int(description.mBitsPerChannel)
    let channels = max(1, Int(description.mChannelsPerFrame))
    guard !isBigEndian, (isFloat && bits == 32) || (!isFloat && bits == 16) else { return nil }

    let samples: [Int16]? = try? sampleBuffer.withAudioBufferList { bufferList, _ in
      var planes: [[Int16]] = []
      for buffer in bufferList {
        guard let data = buffer.mData else { continue }
        let byteCount = Int(buffer.mDataByteSize)
        let channelsInBuffer = isPlanar ? 1 : channels
        if isFloat {
          let values = UnsafeBufferPointer(
            start: data.assumingMemoryBound(to: Float32.self),
            count: byteCount / MemoryLayout<Float32>.size
          )
          planes.append(MeetingMicrophoneSamples.mono(fromInterleaved: values, channels: channelsInBuffer))
        } else {
          let values = UnsafeBufferPointer(
            start: data.assumingMemoryBound(to: Int16.self),
            count: byteCount / MemoryLayout<Int16>.size
          )
          planes.append(MeetingMicrophoneSamples.mono(fromInterleaved: values, channels: channelsInBuffer))
        }
      }
      return MeetingMicrophoneSamples.mono(fromPlanar: planes)
    }
    guard let samples else { return nil }
    return (samples, description.mSampleRate)
  }
}
