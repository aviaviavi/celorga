import AVFoundation
import CoreAudio
import XCTest
@testable import Org2WorkspaceCore

final class MeetingMicrophoneTests: XCTestCase {
  private let builtIn = MeetingMicrophone(uid: "built-in", name: "Laptop Microphone", transport: .builtIn)
  private let recorder = MeetingMicrophone(uid: "usb-recorder", name: "Podcast Recorder", transport: .wired)
  private let webcam = MeetingMicrophone(uid: "usb-webcam", name: "Desk Webcam", transport: .wired)
  private let headset = MeetingMicrophone(uid: "bt-headset", name: "Wireless Headset", transport: .bluetooth)
  private let phone = MeetingMicrophone(uid: "phone", name: "Phone Microphone", transport: .continuity)
  private let loopback = MeetingMicrophone(uid: "loopback", name: "Loopback Driver", transport: .virtual)

  private func microphone(
    _ base: MeetingMicrophone,
    isSystemDefault: Bool = false,
    isCapturedByAnotherApp: Bool = false
  ) -> MeetingMicrophone {
    MeetingMicrophone(
      uid: base.uid,
      name: base.name,
      transport: base.transport,
      isSystemDefault: isSystemDefault,
      isCapturedByAnotherApp: isCapturedByAnotherApp
    )
  }

  private func rankedNames(
    _ microphones: [MeetingMicrophone],
    preferredName: String? = nil,
    isLidClosed: Bool = false
  ) -> [String] {
    MeetingMicrophoneSelector.ranked(microphones, preferredName: preferredName, isLidClosed: isLidClosed)
      .map(\.name)
  }

  func testClosedLidSkipsTheBuiltInDefaultAndFollowsTheCallMicrophone() {
    // The docked-laptop case: macOS still names the built-in microphone as
    // its input, but the lid is closed and the call is using a USB recorder.
    let names = rankedNames(
      [
        phone,
        webcam,
        microphone(recorder, isCapturedByAnotherApp: true),
        microphone(builtIn, isSystemDefault: true)
      ],
      isLidClosed: true
    )
    XCTAssertEqual(names, ["Podcast Recorder", "Desk Webcam"])
  }

  func testPreferredMicrophoneWinsOverTheCallAndTheSystemDefault() {
    let names = rankedNames(
      [
        microphone(builtIn, isSystemDefault: true),
        microphone(webcam, isCapturedByAnotherApp: true),
        recorder
      ],
      preferredName: "  podcast recorder "
    )
    XCTAssertEqual(names, ["Podcast Recorder", "Desk Webcam", "Laptop Microphone"])
  }

  func testAutomaticChoiceFollowsTheCallThenTheSystemDefaultThenOtherCabledInputs() {
    XCTAssertEqual(
      rankedNames([
        microphone(builtIn, isSystemDefault: true),
        recorder,
        microphone(webcam, isCapturedByAnotherApp: true)
      ]),
      ["Desk Webcam", "Laptop Microphone", "Podcast Recorder"]
    )
    XCTAssertEqual(
      rankedNames([builtIn, recorder, webcam]),
      ["Desk Webcam", "Podcast Recorder", "Laptop Microphone"]
    )
  }

  func testInputsWithSideEffectsAreUsedOnlyWhenSomethingNamesThem() {
    // Opening a Bluetooth headset's microphone drops it to call quality and
    // opening an iPhone's wakes the phone, so neither is a silent fallback.
    XCTAssertEqual(rankedNames([headset, phone, loopback, builtIn]), ["Laptop Microphone"])
    XCTAssertEqual(
      rankedNames([microphone(headset, isSystemDefault: true), phone, builtIn]),
      ["Wireless Headset", "Laptop Microphone"]
    )
    XCTAssertEqual(
      rankedNames([headset, microphone(loopback, isCapturedByAnotherApp: true), builtIn]),
      ["Loopback Driver", "Laptop Microphone"]
    )
    XCTAssertEqual(
      rankedNames([headset, phone, builtIn], preferredName: "Phone Microphone"),
      ["Phone Microphone", "Laptop Microphone"]
    )
  }

  func testARecordingCanStillStartWhenNoInputQualifies() {
    XCTAssertEqual(
      rankedNames([microphone(builtIn, isSystemDefault: true), phone], isLidClosed: true),
      ["Laptop Microphone"]
    )
    XCTAssertEqual(rankedNames([phone], isLidClosed: true), [])
    // A preference for the built-in microphone does not revive it.
    XCTAssertEqual(
      rankedNames([builtIn, recorder], preferredName: "Laptop Microphone", isLidClosed: true),
      ["Podcast Recorder"]
    )
  }

  func testBackgroundListenersDoNotCountAsTheCallMicrophone() {
    XCTAssertTrue(MeetingMicrophoneSelector.processIndicatesActiveMicrophone(bundleID: "com.example.calls"))
    XCTAssertTrue(MeetingMicrophoneSelector.processIndicatesActiveMicrophone(bundleID: "com.apple.WebKit.GPU"))
    XCTAssertTrue(MeetingMicrophoneSelector.processIndicatesActiveMicrophone(bundleID: "com.apple.FaceTime"))
    XCTAssertFalse(MeetingMicrophoneSelector.processIndicatesActiveMicrophone(bundleID: "com.apple.corespeechd"))
    XCTAssertFalse(MeetingMicrophoneSelector.processIndicatesActiveMicrophone(bundleID: "com.apple.replayd"))
    XCTAssertFalse(MeetingMicrophoneSelector.processIndicatesActiveMicrophone(bundleID: "  "))
  }

  func testCoreAudioTransportTypesMapToMicrophoneTransports() {
    XCTAssertEqual(
      MeetingMicrophoneHardware.transport(forCoreAudioTransportType: kAudioDeviceTransportTypeBuiltIn),
      .builtIn
    )
    XCTAssertEqual(
      MeetingMicrophoneHardware.transport(forCoreAudioTransportType: kAudioDeviceTransportTypeUSB),
      .wired
    )
    XCTAssertEqual(
      MeetingMicrophoneHardware.transport(forCoreAudioTransportType: kAudioDeviceTransportTypeBluetoothLE),
      .bluetooth
    )
    XCTAssertEqual(
      MeetingMicrophoneHardware.transport(
        forCoreAudioTransportType: kAudioDeviceTransportTypeContinuityCaptureWireless
      ),
      .continuity
    )
    XCTAssertEqual(
      MeetingMicrophoneHardware.transport(forCoreAudioTransportType: kAudioDeviceTransportTypeAggregate),
      .virtual
    )
  }

  func testAnInputThatNeverDeliversSoundIsLeftAfterThreeSeconds() {
    var monitor = MeetingMicrophoneSilenceMonitor()
    let rate = 16_000.0
    XCTAssertFalse(
      monitor.shouldLeaveInput(
        afterFrames: 32_000, containingSignal: false, sampleRate: rate, isBuiltInBehindClosedLid: { false }
      )
    )
    XCTAssertTrue(
      monitor.shouldLeaveInput(
        afterFrames: 16_000, containingSignal: false, sampleRate: rate, isBuiltInBehindClosedLid: { false }
      )
    )
  }

  func testAnInputThatHasDeliveredSoundIsKeptThroughLaterSilence() {
    // Exact zeros after real sound are usually a hardware mute. Moving to
    // another microphone then would record someone who muted themselves.
    var monitor = MeetingMicrophoneSilenceMonitor()
    let rate = 16_000.0
    XCTAssertFalse(
      monitor.shouldLeaveInput(
        afterFrames: 1_600, containingSignal: true, sampleRate: rate, isBuiltInBehindClosedLid: { false }
      )
    )
    for _ in 0..<10 {
      XCTAssertFalse(
        monitor.shouldLeaveInput(
          afterFrames: 16_000, containingSignal: false, sampleRate: rate, isBuiltInBehindClosedLid: { false }
        )
      )
    }
  }

  func testClosingTheLidMidRecordingLeavesTheBuiltInMicrophone() {
    var monitor = MeetingMicrophoneSilenceMonitor()
    let rate = 16_000.0
    _ = monitor.shouldLeaveInput(
      afterFrames: 1_600, containingSignal: true, sampleRate: rate, isBuiltInBehindClosedLid: { true }
    )
    XCTAssertFalse(
      monitor.shouldLeaveInput(
        afterFrames: 16_000, containingSignal: false, sampleRate: rate, isBuiltInBehindClosedLid: { true }
      )
    )
    XCTAssertTrue(
      monitor.shouldLeaveInput(
        afterFrames: 32_000, containingSignal: false, sampleRate: rate, isBuiltInBehindClosedLid: { true }
      )
    )
    // A new input starts with a clean slate.
    monitor.reset()
    XCTAssertFalse(monitor.hasHeardSignal)
    XCTAssertEqual(monitor.silentFrames, 0)
  }

  func testChannelsAreAveragedIntoOne() {
    let stereo: [Int16] = [100, 300, -200, 0, Int16.max, Int16.max]
    let mono = stereo.withUnsafeBufferPointer {
      MeetingMicrophoneSamples.mono(fromInterleaved: $0, channels: 2)
    }
    XCTAssertEqual(mono, [200, -100, Int16.max])

    let floats: [Float32] = [0.5, 0.5, -1, -1, 2, 2, .nan, .nan]
    let converted = floats.withUnsafeBufferPointer {
      MeetingMicrophoneSamples.mono(fromInterleaved: $0, channels: 2)
    }
    XCTAssertEqual(converted, [16_384, -Int16.max, Int16.max, 0])

    XCTAssertEqual(MeetingMicrophoneSamples.mono(fromPlanar: [[10, 20, 30], [30, 40]]), [20, 30])
    XCTAssertEqual(MeetingMicrophoneSamples.mono(fromPlanar: [[7, 8]]), [7, 8])
    XCTAssertEqual(MeetingMicrophoneSamples.mono(fromPlanar: []), [])
  }

  func testResamplingKeepsDurationAndLeavesMatchingRatesAlone() {
    let samples = [Int16](repeating: 1_000, count: 48_000)
    XCTAssertEqual(MeetingMicrophoneSamples.resampled(samples, from: 48_000, to: 16_000).count, 16_000)
    XCTAssertEqual(MeetingMicrophoneSamples.resampled(samples, from: 48_000, to: 16_000).first, 1_000)
    XCTAssertEqual(MeetingMicrophoneSamples.resampled([1, 2, 3], from: 16_000, to: 16_000), [1, 2, 3])
  }

  func testMeterReportsSilenceAndFullScale() {
    XCTAssertEqual(MeetingMicrophoneSamples.meterSnapshot(of: []), .silent)
    XCTAssertEqual(MeetingMicrophoneSamples.meterSnapshot(of: [0, 0, 0]).peakLevel, 0)
    let loud = MeetingMicrophoneSamples.meterSnapshot(of: [Int16.max, -Int16.max])
    XCTAssertEqual(loud.peakLevel, 1, accuracy: 0.001)
    XCTAssertEqual(loud.averageLevel, 1, accuracy: 0.001)
  }

  func testRecordingIsAReadableWAVBeforeAndAfterItIsFinished() throws {
    let directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("meeting-microphone-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let url = directory.appendingPathComponent("recording.wav")

    let writer = try MeetingWAVFileWriter(url: url, sampleRate: 16_000)
    XCTAssertEqual(try AVAudioFile(forReading: url).length, 0)

    // An interrupted recording keeps what was captured: the header is
    // brought up to date every two seconds of audio.
    try writer.append([Int16](repeating: 1_200, count: 16_000))
    try writer.append([Int16](repeating: -1_200, count: 16_000))
    XCTAssertEqual(try AVAudioFile(forReading: url).length, 32_000)

    try writer.append([Int16](repeating: 600, count: 8_000))
    XCTAssertEqual(writer.duration, 2.5, accuracy: 0.0001)
    try writer.finish()

    let file = try AVAudioFile(forReading: url)
    XCTAssertEqual(file.fileFormat.sampleRate, 16_000)
    XCTAssertEqual(file.fileFormat.channelCount, 1)
    XCTAssertEqual(file.length, 40_000)
    XCTAssertFalse(MeetingArtifactWriter.audioIsDigitalSilence(at: url))
    XCTAssertEqual(MeetingArtifactWriter.audioDuration(at: url) ?? 0, 2.5, accuracy: 0.0001)
  }

  func testRecordingAdoptsTheDeliveredSampleRateOnlyBeforeAudioIsWritten() throws {
    let directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("meeting-microphone-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let url = directory.appendingPathComponent("recording.wav")

    let writer = try MeetingWAVFileWriter(url: url, sampleRate: 16_000)
    try writer.adoptSampleRate(48_000)
    try writer.append([Int16](repeating: 0, count: 48_000))
    try writer.adoptSampleRate(44_100)
    try writer.finish()

    let file = try AVAudioFile(forReading: url)
    XCTAssertEqual(file.fileFormat.sampleRate, 48_000)
    XCTAssertEqual(file.length, 48_000)
    XCTAssertTrue(MeetingArtifactWriter.audioIsDigitalSilence(at: url))
  }

  @MainActor
  func testRecorderReportsNoActiveRecordingBeforeItStarts() {
    let recorder = MeetingAudioRecorder()
    XCTAssertNil(recorder.microphoneName)
    XCTAssertEqual(recorder.inputMeterSnapshot, .silent)
    XCTAssertThrowsError(try recorder.stopRecording()) { error in
      XCTAssertEqual(error as? MeetingRecorderError, .notRecording)
    }
    XCTAssertThrowsError(try recorder.pauseRecording())
    XCTAssertThrowsError(try recorder.resumeRecording())
    XCTAssertEqual(MeetingRecorderError.noMicrophone.errorDescription, "No microphone is connected.")
  }
}
