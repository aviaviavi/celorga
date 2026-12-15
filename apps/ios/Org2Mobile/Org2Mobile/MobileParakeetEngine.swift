import CoreML
import FluidAudio
import Foundation

/// The on-device dictation model: NVIDIA Parakeet TDT 0.6B v2 (English),
/// converted to Core ML by Fluid Inference and run through FluidAudio. It is
/// the model family Fluid Voice uses on the Mac. See third_party/fluidaudio.
enum MobileParakeetModel {
  static let version: AsrModelVersion = .v2
  /// Preprocessor, encoder, decoder, joint network, and vocabulary.
  static let approximateDownloadBytes: Int64 = 465_000_000

  /// Models live outside the default FluidAudio cache so the folder can be
  /// excluded from device backups and removed as one unit.
  static var rootDirectory: URL {
    FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
      .appendingPathComponent("SpeechModels", isDirectory: true)
  }

  /// FluidAudio resolves a model from `<parent>/<repository folder>`.
  static var directory: URL {
    rootDirectory.appendingPathComponent(
      AsrModels.defaultCacheDirectory(for: version).lastPathComponent,
      isDirectory: true
    )
  }

  /// Core ML cannot run this model on Intel processors (it crashes inside the
  /// system's x86 kernels), which rules out the iOS Simulator on an Intel Mac.
  /// Every iPhone and iPad is arm64.
  static var isSupported: Bool {
    #if arch(arm64)
    return true
    #else
    return false
    #endif
  }

  static var isInstalled: Bool {
    isSupported && AsrModels.modelsExist(at: directory, version: version)
  }

  static var installedBytes: Int64 {
    guard
      let enumerator = FileManager.default.enumerator(
        at: rootDirectory,
        includingPropertiesForKeys: [.totalFileAllocatedSizeKey, .isRegularFileKey]
      )
    else { return 0 }
    var total: Int64 = 0
    for case let url as URL in enumerator {
      let values = try? url.resourceValues(forKeys: [.totalFileAllocatedSizeKey, .isRegularFileKey])
      if values?.isRegularFile == true {
        total += Int64(values?.totalFileAllocatedSize ?? 0)
      }
    }
    return total
  }
}

enum MobileParakeetError: LocalizedError {
  case notInstalled
  case unsupportedDevice

  var errorDescription: String? {
    switch self {
    case .unsupportedDevice:
      return "The speech model cannot run on this device."
    case .notInstalled:
      return "The speech model is not downloaded."
    }
  }
}

/// Owns the loaded Parakeet model. One instance serves every composer, so the
/// model is in memory at most once.
actor MobileParakeetEngine: MobileDictationRecognizer {
  static let shared = MobileParakeetEngine()

  struct InstallProgress: Sendable {
    enum Phase: Sendable { case preparing, downloading, optimizing }
    let fraction: Double
    let phase: Phase
  }

  private var manager: AsrManager?
  private var loadTask: Task<AsrManager, Error>?
  private var activeTranscriptions = 0
  private var unloadWhenIdle = false

  /// Downloads the model files, resuming a partial download, and compiles them
  /// for this device. Safe to call again after an interruption.
  func install(progress: @escaping @Sendable (InstallProgress) -> Void) async throws {
    guard MobileParakeetModel.isSupported else { throw MobileParakeetError.unsupportedDevice }
    let fileManager = FileManager.default
    var root = MobileParakeetModel.rootDirectory
    try fileManager.createDirectory(at: root, withIntermediateDirectories: true)
    // A model that can be downloaded again does not belong in device backups.
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try? root.setResourceValues(values)

    try await AsrModels.download(
      to: MobileParakeetModel.directory,
      version: MobileParakeetModel.version,
      progressHandler: { update in
        let phase: InstallProgress.Phase
        switch update.phase {
        case .listing: phase = .preparing
        case .downloading: phase = .downloading
        case .compiling: phase = .optimizing
        }
        progress(InstallProgress(fraction: update.fractionCompleted, phase: phase))
      }
    )
  }

  /// Unloads the model and deletes its files.
  func remove() throws {
    loadTask?.cancel()
    loadTask = nil
    releaseManager()
    let root = MobileParakeetModel.rootDirectory
    if FileManager.default.fileExists(atPath: root.path) {
      try FileManager.default.removeItem(at: root)
    }
  }

  func prepare() async throws {
    _ = try await loadedManager()
  }

  /// Frees the model's memory, now or as soon as a running pass finishes.
  /// The next dictation loads it again.
  func unload() {
    guard activeTranscriptions == 0, loadTask == nil else {
      unloadWhenIdle = true
      return
    }
    releaseManager()
  }

  private func releaseManager() {
    unloadWhenIdle = false
    guard let released = manager else { return }
    manager = nil
    Task { await released.cleanup() }
  }

  nonisolated func makeRecording() -> any MobileDictationRecording {
    Recording(engine: self)
  }

  private func loadedManager() async throws -> AsrManager {
    if let manager { return manager }
    if let loadTask { return try await loadTask.value }
    guard MobileParakeetModel.isInstalled else { throw MobileParakeetError.notInstalled }
    let task = Task<AsrManager, Error> {
      let models = try await AsrModels.load(
        from: MobileParakeetModel.directory,
        version: MobileParakeetModel.version
      )
      let manager = AsrManager(config: .default)
      try await manager.loadModels(models)
      return manager
    }
    loadTask = task
    defer { loadTask = nil }
    let loaded = try await task.value
    manager = loaded
    return loaded
  }

  fileprivate func transcribe(_ samples: [Float], reuse: BatchWindowReuseContext) async throws -> String {
    let manager = try await loadedManager()
    activeTranscriptions += 1
    defer {
      activeTranscriptions -= 1
      if unloadWhenIdle, activeTranscriptions == 0 {
        releaseManager()
      }
    }
    var decoderState = try TdtDecoderState(decoderLayers: await manager.decoderLayerCount)
    let result = try await manager.transcribe(samples, decoderState: &decoderState, reuse: reuse)
    return result.text
  }

  /// Previews re-transcribe the recording as it grows. The reuse context lets
  /// FluidAudio skip windows it already decoded, so a preview costs about one
  /// model window however long the dictation runs.
  private struct Recording: MobileDictationRecording {
    let engine: MobileParakeetEngine
    let reuse = BatchWindowReuseContext(maximumEntries: 32)

    func transcribe(_ samples: [Float]) async throws -> String {
      try await engine.transcribe(samples, reuse: reuse)
    }
  }
}
