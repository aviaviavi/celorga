import AVFoundation
import Foundation

/// A speech model that turns a recording into text. The dictation session is
/// written against this protocol so its capture, preview, and final-pass
/// policy can be tested without Core ML or a downloaded model.
protocol MobileDictationRecognizer: Sendable {
  /// Loads the model if it is not in memory. Safe to call repeatedly and
  /// concurrently; microphone capture is already running while this waits.
  func prepare() async throws
  /// State for one recording that is transcribed repeatedly while it grows.
  func makeRecording() -> any MobileDictationRecording
}

protocol MobileDictationRecording: Sendable {
  /// Text for the whole recording so far: 16 kHz mono samples from its start.
  func transcribe(_ samples: [Float]) async throws -> String
}

/// Collects microphone audio as 16 kHz mono samples.
///
/// `AVAudioEngine` calls `append` on its audio queue and reuses the buffer
/// after the callback returns, so conversion happens inside the call. One
/// converter is kept for the whole recording: resampling each tap buffer on
/// its own would restart the filter at every buffer edge.
final class MobileDictationAudioBuffer: @unchecked Sendable {
  static let sampleRate = 16_000

  private let lock = NSLock()
  private var samples: [Float] = []
  private var converter: AVAudioConverter?
  private var converterInputFormat: AVAudioFormat?
  private let outputFormat = AVAudioFormat(
    commonFormat: .pcmFormatFloat32,
    sampleRate: Double(MobileDictationAudioBuffer.sampleRate),
    channels: 1,
    interleaved: false
  )!

  func append(_ buffer: AVAudioPCMBuffer) {
    guard buffer.frameLength > 0 else { return }
    lock.lock()
    defer { lock.unlock() }
    let inputFormat = buffer.format
    if converter == nil || converterInputFormat != inputFormat {
      converter = AVAudioConverter(from: inputFormat, to: outputFormat)
      converterInputFormat = inputFormat
    }
    guard let converter else { return }
    let ratio = outputFormat.sampleRate / inputFormat.sampleRate
    let capacity = AVAudioFrameCount((Double(buffer.frameLength) * ratio).rounded(.up)) + 256
    guard let output = AVAudioPCMBuffer(pcmFormat: outputFormat, frameCapacity: capacity) else { return }

    // The converter calls the input block synchronously inside convert(...).
    // `noDataNow` (not `endOfStream`) keeps its filter state for the next buffer.
    let supplied = SuppliedFlag()
    var error: NSError?
    let status = converter.convert(to: output, error: &error) { _, inputStatus in
      if supplied.take() {
        inputStatus.pointee = .haveData
        return buffer
      }
      inputStatus.pointee = .noDataNow
      return nil
    }
    guard status != .error, output.frameLength > 0, let channel = output.floatChannelData?[0] else { return }
    samples.append(contentsOf: UnsafeBufferPointer(start: channel, count: Int(output.frameLength)))
  }

  /// Appends samples that are already 16 kHz mono.
  func append(samples newSamples: [Float]) {
    lock.lock()
    samples.append(contentsOf: newSamples)
    lock.unlock()
  }

  var count: Int {
    lock.lock()
    defer { lock.unlock() }
    return samples.count
  }

  func snapshot() -> [Float] {
    lock.lock()
    defer { lock.unlock() }
    return samples
  }

  private final class SuppliedFlag: @unchecked Sendable {
    private var available = true
    func take() -> Bool {
      defer { available = false }
      return available
    }
  }
}

/// One dictation with an on-device model: microphone audio comes in, a
/// preview of the whole recording is refreshed while the person speaks, and
/// one final pass over the complete recording produces the text that is kept.
///
/// The model may still be loading when capture starts. Audio is collected
/// from the first moment, so nothing said during the load is lost.
@MainActor
final class MobileDictationSession {
  /// Shorter recordings are padded with silence; the model rejects tiny inputs.
  nonisolated static let minimumSamples = MobileDictationAudioBuffer.sampleRate
  /// A preview needs enough audio to contain a word.
  nonisolated static let minimumPreviewSamples = MobileDictationAudioBuffer.sampleRate / 2

  nonisolated let audio = MobileDictationAudioBuffer()

  private let recognizer: any MobileDictationRecognizer
  private let previewInterval: Duration
  private let onPreview: @MainActor (String) -> Void
  private let onFailure: @MainActor (Error) -> Void
  private var recording: (any MobileDictationRecording)?
  private var previewTask: Task<Void, Never>?
  private var isEnded = false

  init(
    recognizer: any MobileDictationRecognizer,
    previewInterval: Duration = .milliseconds(700),
    onPreview: @escaping @MainActor (String) -> Void,
    onFailure: @escaping @MainActor (Error) -> Void
  ) {
    self.recognizer = recognizer
    self.previewInterval = previewInterval
    self.onPreview = onPreview
    self.onFailure = onFailure
  }

  /// Loads the model and refreshes the preview until `finish` or `cancel`.
  func start() {
    guard previewTask == nil, !isEnded else { return }
    previewTask = Task { [weak self] in
      await self?.runPreviews()
    }
  }

  private func runPreviews() async {
    do {
      try await recognizer.prepare()
    } catch {
      // Tell the owner now instead of letting the person talk into a
      // recording that can never be transcribed.
      if !isEnded, !Task.isCancelled { onFailure(error) }
      return
    }
    guard !isEnded, !Task.isCancelled else { return }
    let recording = recognizer.makeRecording()
    self.recording = recording
    var previewedCount = 0
    while !isEnded, !Task.isCancelled {
      let samples = audio.snapshot()
      if samples.count >= Self.minimumPreviewSamples, samples.count != previewedCount {
        previewedCount = samples.count
        // A failed preview is not fatal: the final pass reports real errors.
        if let text = try? await recording.transcribe(Self.padded(samples)),
          !isEnded, !Task.isCancelled
        {
          onPreview(text.trimmingCharacters(in: .whitespacesAndNewlines))
        }
      }
      try? await Task.sleep(for: previewInterval)
    }
  }

  /// Stops previews and transcribes the complete recording once. Call after
  /// microphone capture has stopped. Later previews are never delivered.
  func finish() async -> Result<String, Error> {
    isEnded = true
    previewTask?.cancel()
    let samples = audio.snapshot()
    guard !samples.isEmpty else { return .success("") }
    do {
      // The model may still be loading; a preview pass may still be running.
      // Both finish before this pass, which the recognizer serializes.
      try await recognizer.prepare()
      let recording = self.recording ?? recognizer.makeRecording()
      let text = try await recording.transcribe(Self.padded(samples))
      return .success(text.trimmingCharacters(in: .whitespacesAndNewlines))
    } catch {
      return .failure(error)
    }
  }

  func cancel() {
    isEnded = true
    previewTask?.cancel()
    previewTask = nil
  }

  nonisolated static func padded(_ samples: [Float]) -> [Float] {
    guard samples.count < minimumSamples else { return samples }
    return samples + [Float](repeating: 0, count: minimumSamples - samples.count)
  }
}
