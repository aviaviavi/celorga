import AVFoundation
import Foundation

// Drives the iOS app's dictation engine and session with a recording, the way
// the composer does: microphone-sized buffers arrive in real time, previews
// follow the growing recording, and one final pass produces the text.
//
// Usage: probe AUDIO_FILE REFERENCE_TEXT_FILE
// The first run downloads the speech model (about 465 MB).

@MainActor
final class PreviewLog {
  var previews: [(seconds: Double, text: String)] = []
}

func words(_ text: String) -> [String] {
  text.lowercased()
    .components(separatedBy: CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "'")).inverted)
    .filter { !$0.isEmpty }
}

/// Share of the reference's words found, in order, in the transcript.
func wordRecall(reference: [String], transcript: [String]) -> Double {
  guard !reference.isEmpty else { return 1 }
  var previous = [Int](repeating: 0, count: transcript.count + 1)
  for referenceWord in reference {
    var current = [Int](repeating: 0, count: transcript.count + 1)
    for (index, word) in transcript.enumerated() {
      current[index + 1] = referenceWord == word ? previous[index] + 1 : max(previous[index + 1], current[index])
    }
    previous = current
  }
  return Double(previous[transcript.count]) / Double(reference.count)
}

func fail(_ message: String) -> Never {
  FileHandle.standardError.write(Data("ios dictation probe failed: \(message)\n".utf8))
  exit(1)
}

@main
struct Probe {
  @MainActor
  static func main() async throws {
    setvbuf(stdout, nil, _IOLBF, 0)
    guard CommandLine.arguments.count == 3 else { fail("usage: probe AUDIO_FILE REFERENCE_TEXT_FILE") }
    guard MobileParakeetModel.isSupported else { fail("Core ML cannot run the speech model on an Intel Mac") }
    let reference = words(try String(contentsOfFile: CommandLine.arguments[2], encoding: .utf8))

    let installStart = Date()
    try await MobileParakeetEngine.shared.install { _ in }
    guard MobileParakeetModel.isInstalled else { fail("the model is not installed after install()") }
    print(String(format: "Model ready in %.1f s (%lld MB on disk)",
      Date().timeIntervalSince(installStart), MobileParakeetModel.installedBytes / 1_000_000))

    let file = try AVAudioFile(forReading: URL(fileURLWithPath: CommandLine.arguments[1]))
    let format = file.processingFormat
    let duration = Double(file.length) / format.sampleRate
    let log = PreviewLog()
    let start = Date()
    let session = MobileDictationSession(
      recognizer: MobileParakeetEngine.shared,
      onPreview: { log.previews.append((Date().timeIntervalSince(start), $0)) },
      onFailure: { fail("the model did not load: \($0.localizedDescription)") }
    )
    session.start()
    while file.framePosition < file.length {
      guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 1_024) else { break }
      try file.read(into: buffer, frameCount: 1_024)
      session.audio.append(buffer)
      try await Task.sleep(for: .seconds(Double(buffer.frameLength) / format.sampleRate))
    }
    let previewsWhileSpeaking = log.previews
    let finishStart = Date()
    guard case .success(let text) = await session.finish() else { fail("the final pass failed") }
    let finalSeconds = Date().timeIntervalSince(finishStart)

    print(String(format: "Recording: %.1f s. First preview after %.1f s; %d previews while speaking.",
      duration, previewsWhileSpeaking.first?.seconds ?? -1, previewsWhileSpeaking.count))
    print(String(format: "Final pass: %.2f s", finalSeconds))
    print("Transcript: \(text)")

    let recall = wordRecall(reference: reference, transcript: words(text))
    print(String(format: "Word recall against the spoken text: %.1f%%", recall * 100))
    guard recall >= 0.9 else { fail("word recall \(recall) is below 0.9") }
    guard previewsWhileSpeaking.count >= 3 else { fail("fewer than 3 previews arrived while speaking") }
    let lastPreview = previewsWhileSpeaking.last?.text ?? ""
    guard words(lastPreview).count >= reference.count / 2 else {
      fail("the last preview covers too little of the recording: \(lastPreview)")
    }

    // The next dictation reuses the loaded model; unloading and reloading works.
    let second = MobileDictationSession(
      recognizer: MobileParakeetEngine.shared, onPreview: { _ in }, onFailure: { _ in })
    second.audio.append(samples: Array(session.audio.snapshot().prefix(MobileDictationAudioBuffer.sampleRate * 6)))
    let secondStart = Date()
    guard case .success(let secondText) = await second.finish(), !secondText.isEmpty else {
      fail("a second dictation with the model loaded produced no text")
    }
    print(String(format: "Second dictation (6 s, model loaded): %.2f s", Date().timeIntervalSince(secondStart)))
    await MobileParakeetEngine.shared.unload()
    let reloadStart = Date()
    try await MobileParakeetEngine.shared.prepare()
    print(String(format: "Reload after unload: %.2f s", Date().timeIntervalSince(reloadStart)))
    print("iOS dictation engine transcribed a live recording with previews and a final pass")
  }
}
