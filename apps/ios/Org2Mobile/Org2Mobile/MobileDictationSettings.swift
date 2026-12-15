import SwiftUI
import UIKit

/// Which engine the composer's dictation button uses, and the download state
/// of the on-device speech model. Apple Speech stays the engine until the
/// model is downloaded, and again whenever the model is removed or turned off.
@MainActor
final class MobileDictationModelStore: ObservableObject {
  static let shared = MobileDictationModelStore()

  enum Status: Equatable {
    case notInstalled
    case downloading(fraction: Double, detail: String)
    case installed
    case failed(String)
  }

  private enum DefaultsKey {
    static let isEnabled = "mobileDictation.onDeviceModelEnabled"
    static let downloadRequested = "mobileDictation.downloadRequested"
    static let offerAnswered = "mobileDictation.offerAnswered"
  }

  @Published private(set) var status: Status
  @Published private(set) var installedBytes: Int64 = 0
  /// Off keeps the downloaded model on the phone but dictates with Apple Speech.
  @Published var isEnabled: Bool {
    didSet { defaults.set(isEnabled, forKey: DefaultsKey.isEnabled) }
  }
  /// Set when the model failed to start, so the next dictation works at once.
  @Published private(set) var sessionFailure: String?

  private let defaults: UserDefaults
  private var downloadTask: Task<Void, Never>?
  private var activeDictations = 0
  private var isInBackground = false
  private var observers: [NSObjectProtocol] = []

  private init(defaults: UserDefaults = .standard) {
    self.defaults = defaults
    isEnabled = defaults.object(forKey: DefaultsKey.isEnabled) as? Bool ?? true
    status = MobileParakeetModel.isInstalled ? .installed : .notInstalled
    if status == .installed {
      refreshInstalledBytes()
    }
    let center = NotificationCenter.default
    observers = [
      center.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
        Task { @MainActor in self?.didEnterBackground() }
      },
      center.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
        Task { @MainActor in self?.didBecomeActive() }
      },
      center.addObserver(forName: UIApplication.didReceiveMemoryWarningNotification, object: nil, queue: .main) { [weak self] _ in
        Task { @MainActor in self?.unloadModelIfIdle() }
      }
    ]
  }

  /// True when the next dictation should use the on-device model.
  var usesOnDeviceModel: Bool {
    status == .installed && isEnabled && sessionFailure == nil
  }

  /// The one-time offer shown from the dictation button.
  var shouldOfferDownload: Bool {
    MobileParakeetModel.isSupported && status == .notInstalled
      && !defaults.bool(forKey: DefaultsKey.offerAnswered)
  }

  var isDownloading: Bool {
    if case .downloading = status { return true }
    return false
  }

  func answerOffer(download: Bool) {
    defaults.set(true, forKey: DefaultsKey.offerAnswered)
    if download { self.download() }
  }

  /// Starts or resumes the download. The request is remembered, so a download
  /// cut short by leaving the app continues the next time the app is active.
  func download() {
    guard downloadTask == nil, status != .installed else { return }
    defaults.set(true, forKey: DefaultsKey.downloadRequested)
    defaults.set(true, forKey: DefaultsKey.offerAnswered)
    sessionFailure = nil
    status = .downloading(fraction: 0, detail: "Preparing")
    // iOS suspends the app soon after it leaves the foreground. Ask for the
    // short grace period it offers; partial files resume on the next attempt.
    let grace = BackgroundGrace()
    grace.begin()
    downloadTask = Task {
      let result: Result<Void, Error>
      do {
        try await MobileParakeetEngine.shared.install { progress in
          Task { @MainActor in MobileDictationModelStore.shared.apply(progress) }
        }
        result = .success(())
      } catch {
        result = .failure(error)
      }
      grace.end()
      self.finishDownload(result)
    }
  }

  func cancelDownload() {
    defaults.set(false, forKey: DefaultsKey.downloadRequested)
    downloadTask?.cancel()
    downloadTask = nil
    status = MobileParakeetModel.isInstalled ? .installed : .notInstalled
  }

  func remove() {
    defaults.set(false, forKey: DefaultsKey.downloadRequested)
    downloadTask?.cancel()
    downloadTask = nil
    sessionFailure = nil
    Task {
      do {
        try await MobileParakeetEngine.shared.remove()
        status = .notInstalled
        installedBytes = 0
      } catch {
        status = .failed("The speech model could not be removed: \(error.localizedDescription)")
      }
    }
  }

  /// The model failed to load or run. Dictation uses Apple Speech until the
  /// model is turned on again in Settings or the app restarts.
  func reportFailure(_ error: Error) {
    sessionFailure = error.localizedDescription
  }

  func clearFailure() {
    sessionFailure = nil
  }

  func dictationDidBegin() {
    activeDictations += 1
  }

  func dictationDidEnd() {
    activeDictations = max(0, activeDictations - 1)
    if isInBackground { unloadModelIfIdle() }
  }

  private func apply(_ progress: MobileParakeetEngine.InstallProgress) {
    guard isDownloading else { return }
    let detail: String
    switch progress.phase {
    case .preparing: detail = "Preparing"
    case .downloading: detail = "Downloading"
    case .optimizing: detail = "Optimizing for this iPhone"
    }
    // Progress arrives from several files; never let the bar move backwards.
    var fraction = min(max(progress.fraction, 0), 1)
    if case .downloading(let previous, _) = status { fraction = max(previous, fraction) }
    status = .downloading(fraction: fraction, detail: detail)
  }

  private func finishDownload(_ result: Result<Void, Error>) {
    guard downloadTask != nil else { return }
    downloadTask = nil
    switch result {
    case .success:
      defaults.set(false, forKey: DefaultsKey.downloadRequested)
      status = .installed
      refreshInstalledBytes()
    case .failure(let error):
      if error is MobileParakeetError {
        // Retrying cannot help on a device that cannot run the model.
        defaults.set(false, forKey: DefaultsKey.downloadRequested)
      }
      status = .failed(error.localizedDescription)
    }
  }

  private func refreshInstalledBytes() {
    Task.detached(priority: .utility) {
      let bytes = MobileParakeetModel.installedBytes
      await MainActor.run { self.installedBytes = bytes }
    }
  }

  private func didEnterBackground() {
    isInBackground = true
    unloadModelIfIdle()
  }

  private func didBecomeActive() {
    isInBackground = false
    // Resume a download that iOS suspended, or one that failed off the network.
    if defaults.bool(forKey: DefaultsKey.downloadRequested), downloadTask == nil, status != .installed {
      download()
    }
  }

  /// The model holds several hundred megabytes. Release it when nobody is
  /// dictating so a backgrounded app is not the first one iOS ends.
  private func unloadModelIfIdle() {
    guard activeDictations == 0 else { return }
    Task { await MobileParakeetEngine.shared.unload() }
  }
}

/// Holds iOS's short background grace period for a running download.
@MainActor
private final class BackgroundGrace {
  private var identifier = UIBackgroundTaskIdentifier.invalid

  func begin() {
    identifier = UIApplication.shared.beginBackgroundTask(withName: "Speech model download") { [weak self] in
      Task { @MainActor in self?.end() }
    }
  }

  func end() {
    guard identifier != .invalid else { return }
    UIApplication.shared.endBackgroundTask(identifier)
    identifier = .invalid
  }
}

/// Settings › Dictation.
struct MobileDictationSettingsSection: View {
  @ObservedObject private var store = MobileDictationModelStore.shared
  @State private var isConfirmingRemoval = false

  var body: some View {
    Section {
      switch store.status {
      case .notInstalled:
        LabeledContent("Engine", value: "Apple Speech")
        if MobileParakeetModel.isSupported {
          Button("Download Speech Model (\(Self.downloadSize))") { store.download() }
        }
      case .downloading(let fraction, let detail):
        VStack(alignment: .leading, spacing: 6) {
          ProgressView(value: fraction) {
            Text("\(detail) \(Int((fraction * 100).rounded()))%")
              .font(.subheadline)
          }
          Text("Keep Celorga open. Dictation uses Apple Speech until this finishes.")
            .font(.footnote)
            .foregroundStyle(.secondary)
        }
        Button("Cancel Download", role: .cancel) { store.cancelDownload() }
      case .installed:
        Toggle("Use on-device speech model", isOn: $store.isEnabled)
        LabeledContent("Engine", value: store.usesOnDeviceModel ? "Parakeet" : "Apple Speech")
        if store.installedBytes > 0 {
          LabeledContent(
            "Space used",
            value: ByteCountFormatter.string(fromByteCount: store.installedBytes, countStyle: .file)
          )
        }
        if let failure = store.sessionFailure {
          Text("The speech model could not start, so dictation is using Apple Speech: \(failure)")
            .font(.footnote)
            .foregroundStyle(.secondary)
          Button("Try the Speech Model Again") { store.clearFailure() }
        }
        Button("Remove Speech Model", role: .destructive) { isConfirmingRemoval = true }
      case .failed(let message):
        LabeledContent("Engine", value: "Apple Speech")
        Text(message)
          .font(.footnote)
          .foregroundStyle(.secondary)
        Button("Try Download Again") { store.download() }
      }
    } header: {
      Text("Dictation")
    } footer: {
      Text("The speech model transcribes the microphone button's dictation on this iPhone; audio never leaves it. It is English only. Without it, dictation uses Apple Speech. Model: NVIDIA Parakeet TDT 0.6B v2 (CC BY 4.0), converted by Fluid Inference and run with FluidAudio.")
    }
    .confirmationDialog(
      "Remove the speech model?",
      isPresented: $isConfirmingRemoval,
      titleVisibility: .visible
    ) {
      Button("Remove", role: .destructive) { store.remove() }
      Button("Cancel", role: .cancel) {}
    } message: {
      Text("Dictation goes back to Apple Speech. You can download the model again here.")
    }
  }

  static var downloadSize: String {
    ByteCountFormatter.string(fromByteCount: MobileParakeetModel.approximateDownloadBytes, countStyle: .file)
  }
}

/// The first tap on a dictation button offers the speech model once. Either
/// answer starts the dictation the person asked for, with Apple Speech.
private struct MobileDictationDownloadOffer: ViewModifier {
  @Binding var isPresented: Bool
  let startDictation: () -> Void

  func body(content: Content) -> some View {
    content.alert("Better dictation is available", isPresented: $isPresented) {
      Button("Download") {
        MobileDictationModelStore.shared.answerOffer(download: true)
        startDictation()
      }
      Button("Not Now", role: .cancel) {
        MobileDictationModelStore.shared.answerOffer(download: false)
        startDictation()
      }
    } message: {
      Text("Celorga can transcribe on this iPhone with Parakeet, the speech model Fluid Voice uses on the Mac. It is a \(MobileDictationSettingsSection.downloadSize) download and English only. Dictation uses Apple Speech until it is ready. You can change this in Settings.")
    }
  }
}

extension View {
  func mobileDictationDownloadOffer(
    isPresented: Binding<Bool>,
    startDictation: @escaping () -> Void
  ) -> some View {
    modifier(MobileDictationDownloadOffer(isPresented: isPresented, startDictation: startDictation))
  }
}
