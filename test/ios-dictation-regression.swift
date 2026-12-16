import AVFoundation
import Foundation

// Compiled with apps/ios/Org2Mobile/Org2Mobile/MobileDictationSession.swift by
// test/test-ios-transcript.mjs. A scripted recognizer stands in for the
// Parakeet model, so these checks cover the session's own policy: capture
// from the first moment, previews while speaking, and one final pass.

struct ScriptedFailure: Error {}

actor ScriptedRecognizerLog {
  private(set) var transcribedCounts: [Int] = []
  private(set) var prepareCalls = 0
  func recordPrepare() { prepareCalls += 1 }
  func record(_ count: Int) { transcribedCounts.append(count) }
}

struct ScriptedRecognizer: MobileDictationRecognizer {
  let log = ScriptedRecognizerLog()
  var loadTime: Duration = .milliseconds(20)
  var passTime: Duration = .milliseconds(5)
  var failsToLoad = false

  func prepare() async throws {
    await log.recordPrepare()
    try? await Task.sleep(for: loadTime)
    if failsToLoad { throw ScriptedFailure() }
  }

  func makeRecording() -> any MobileDictationRecording {
    Recording(log: log, passTime: passTime)
  }

  struct Recording: MobileDictationRecording {
    let log: ScriptedRecognizerLog
    let passTime: Duration

    func transcribe(_ samples: [Float]) async throws -> String {
      try? await Task.sleep(for: passTime)
      await log.record(samples.count)
      return "  heard \(samples.count)  "
    }
  }
}

@MainActor
final class Observed {
  var previews: [String] = []
  var failures = 0
}

func expect(_ condition: @autoclosure () -> Bool, _ message: String) {
  guard condition() else {
    FileHandle.standardError.write(Data("ios dictation regression failed: \(message)\n".utf8))
    exit(1)
  }
}

@MainActor
func makeSession(_ recognizer: ScriptedRecognizer, _ observed: Observed) -> MobileDictationSession {
  MobileDictationSession(
    recognizer: recognizer,
    previewInterval: .milliseconds(10),
    onPreview: { observed.previews.append($0) },
    onFailure: { _ in observed.failures += 1 }
  )
}

/// Waits until `condition` holds, for at most `timeout`. A single fixed sleep
/// is not a bound on the session's work: the system may coalesce the session's
/// short timers with the test's own sleep, so they wake together and the test
/// checks before the session has run.
@MainActor
func eventually(within timeout: Duration = .seconds(2), _ condition: () -> Bool) async {
  let clock = ContinuousClock()
  let deadline = clock.now + timeout
  while !condition(), clock.now < deadline {
    try? await Task.sleep(for: .milliseconds(5))
  }
}

func tone(frames: Int, sampleRate: Double, channels: AVAudioChannelCount, offset: Int) -> AVAudioPCMBuffer {
  let format = AVAudioFormat(
    commonFormat: .pcmFormatFloat32, sampleRate: sampleRate, channels: channels, interleaved: false)!
  let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(frames))!
  buffer.frameLength = AVAudioFrameCount(frames)
  for channel in 0..<Int(channels) {
    let data = buffer.floatChannelData![channel]
    for frame in 0..<frames {
      data[frame] = 0.5 * Float(sin(2 * Double.pi * 440 * Double(offset + frame) / sampleRate))
    }
  }
  return buffer
}

@main
struct DictationRegression {
  @MainActor
  static func main() async {
    // Microphone buffers arrive at the hardware rate in small pieces. The
    // recording must come out as continuous 16 kHz mono audio.
    for channels in [AVAudioChannelCount(1), 2] {
      let audio = MobileDictationAudioBuffer()
      var offset = 0
      while offset < 48_000 {
        audio.append(tone(frames: 1_024, sampleRate: 48_000, channels: channels, offset: offset))
        offset += 1_024
      }
      let samples = audio.snapshot()
      let expected = Int(Double(offset) / 3)
      expect(abs(samples.count - expected) < 400, "\(channels)-channel 48 kHz audio became \(samples.count) samples, expected about \(expected)")
      let body = samples.dropFirst(800).dropLast(800)
      let rms = (body.reduce(Float(0)) { $0 + $1 * $1 } / Float(body.count)).squareRoot()
      expect(abs(rms - 0.3536) < 0.02, "\(channels)-channel tone level changed to \(rms)")
      // A restarted filter shows as a jump between neighboring samples; a
      // 440 Hz tone at 16 kHz moves at most about 0.09 per sample.
      let largestStep = zip(body, body.dropFirst()).map { abs($0 - $1) }.max() ?? 0
      expect(largestStep < 0.12, "\(channels)-channel audio has a discontinuity of \(largestStep)")
    }

    // Previews cover the recording so far; the final pass covers all of it.
    do {
      let recognizer = ScriptedRecognizer()
      let observed = Observed()
      let session = makeSession(recognizer, observed)
      session.audio.append(samples: [Float](repeating: 0.1, count: 20_000))
      session.start()
      await eventually { observed.previews.last == "heard 20000" }
      expect(observed.previews.last == "heard 20000", "no preview of the first audio: \(observed.previews)")
      let previewsBeforeMoreAudio = observed.previews.count
      try? await Task.sleep(for: .milliseconds(60))
      expect(observed.previews.count == previewsBeforeMoreAudio, "unchanged audio was transcribed again")
      session.audio.append(samples: [Float](repeating: 0.1, count: 12_000))
      await eventually { observed.previews.last == "heard 32000" }
      expect(observed.previews.last == "heard 32000", "preview did not follow new audio: \(observed.previews)")
      session.audio.append(samples: [Float](repeating: 0.1, count: 4_000))
      let previewsAtFinish = observed.previews.count
      let result = await session.finish()
      guard case .success(let text) = result else { expect(false, "final pass failed"); return }
      expect(text == "heard 36000", "final pass returned \(text)")
      try? await Task.sleep(for: .milliseconds(80))
      expect(observed.previews.count <= previewsAtFinish, "a preview arrived after the final pass began")
      expect(observed.failures == 0, "a working recognizer reported failure")
    }

    // Speech during a slow model load is kept, and Send can finish before any preview.
    do {
      let recognizer = ScriptedRecognizer(loadTime: .milliseconds(200))
      let observed = Observed()
      let session = makeSession(recognizer, observed)
      session.start()
      session.audio.append(samples: [Float](repeating: 0.1, count: 48_000))
      try? await Task.sleep(for: .milliseconds(20))
      let result = await session.finish()
      guard case .success(let text) = result else { expect(false, "final pass failed during load"); return }
      expect(text == "heard 48000", "audio captured during model load was lost: \(text)")
      expect(observed.previews.isEmpty, "preview delivered after finish")
    }

    // A word is shorter than the model's minimum input; it is padded, not dropped.
    do {
      let recognizer = ScriptedRecognizer()
      let observed = Observed()
      let session = makeSession(recognizer, observed)
      session.start()
      session.audio.append(samples: [Float](repeating: 0.1, count: 3_000))
      let result = await session.finish()
      guard case .success(let text) = result else { expect(false, "short recording failed"); return }
      expect(text == "heard \(MobileDictationSession.minimumSamples)", "short recording was not padded: \(text)")
    }

    // Nothing recorded: no model work, empty text.
    do {
      let recognizer = ScriptedRecognizer()
      let observed = Observed()
      let session = makeSession(recognizer, observed)
      let result = await session.finish()
      guard case .success(let text) = result else { expect(false, "empty recording failed"); return }
      expect(text.isEmpty, "empty recording produced text")
      let counts = await recognizer.log.transcribedCounts
      expect(counts.isEmpty, "empty recording ran the model")
    }

    // A model that cannot load is reported once, while the person can still react.
    do {
      let recognizer = ScriptedRecognizer(failsToLoad: true)
      let observed = Observed()
      let session = makeSession(recognizer, observed)
      session.audio.append(samples: [Float](repeating: 0.1, count: 20_000))
      session.start()
      await eventually { observed.failures > 0 }
      expect(observed.failures == 1, "load failure reported \(observed.failures) times")
      expect(observed.previews.isEmpty, "a failed model produced a preview")
      if case .success = await session.finish() { expect(false, "final pass succeeded without a model") }
    }

    // Cancel is silent.
    do {
      let recognizer = ScriptedRecognizer(loadTime: .milliseconds(60))
      let observed = Observed()
      let session = makeSession(recognizer, observed)
      session.audio.append(samples: [Float](repeating: 0.1, count: 20_000))
      session.start()
      session.cancel()
      try? await Task.sleep(for: .milliseconds(160))
      expect(observed.previews.isEmpty && observed.failures == 0, "a cancelled session called back")
    }

    print("iOS dictation session keeps early audio, previews the growing recording, and ends with one final pass")
  }
}
