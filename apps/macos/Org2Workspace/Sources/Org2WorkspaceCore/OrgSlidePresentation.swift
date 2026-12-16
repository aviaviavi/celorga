import AppKit
import Observation
import PDFKit
import SwiftUI

/// What a key press asked the presentation to do beyond changing its own state.
enum OrgSlidePresentationKeyResult: Equatable, Sendable {
  case unhandled
  case handled
  case swapDisplays
  case exit
}

/// State of one running slide presentation: the compiled pages, the page on
/// screen, speaker notes, and the talk timer. Windows and views only read it.
@MainActor
@Observable
final class OrgSlidePresentationModel {
  static let notesFontSizes: [CGFloat] = [16, 20, 24, 30, 38, 48]

  let document: PDFDocument
  let pageCount: Int
  /// Speaker notes per page; a page shows the notes of the slide it was compiled from.
  let pageNotes: [String?]
  private(set) var pageIndex: Int
  /// The audience sees a black screen while this is set.
  private(set) var isBlanked = false
  /// With one display, swaps the full-screen slide for the presenter layout.
  var showsPresenterViewOnSingleDisplay = false
  private(set) var notesFontSize: CGFloat = 24
  /// Digits typed so far for "type a number, then Return".
  private(set) var pendingPageNumber = ""

  /// The time the timer and clock labels show. The controller advances it from
  /// an AppKit timer, so only those labels redraw as time passes.
  private(set) var clockNow: Date

  private var timerStartedAt: Date?
  private var timerAccumulated: TimeInterval = 0

  init?(
    pdf: Data,
    notesBySourceLine: [Int: String] = [:],
    startPage: Int = 0,
    now: Date = Date()
  ) {
    guard let document = PDFDocument(data: pdf), document.pageCount > 0 else { return nil }
    self.document = document
    pageCount = document.pageCount
    pageNotes = (0..<document.pageCount).map { index in
      guard !notesBySourceLine.isEmpty,
            let page = document.page(at: index),
            let line = OrgPDFDocumentView.sourceLine(for: page),
            let notes = notesBySourceLine[line]?.trimmingCharacters(in: .whitespacesAndNewlines),
            !notes.isEmpty
      else { return nil }
      return notes
    }
    pageIndex = min(max(0, startPage), document.pageCount - 1)
    clockNow = now
    timerStartedAt = now
  }

  var hasNotes: Bool { pageNotes.contains { $0 != nil } }
  var currentPage: PDFPage? { document.page(at: pageIndex) }
  var nextPage: PDFPage? { pageIndex + 1 < pageCount ? document.page(at: pageIndex + 1) : nil }
  var currentNotes: String? { pageNotes[pageIndex] }
  var canGoBack: Bool { pageIndex > 0 }
  var canGoForward: Bool { pageIndex < pageCount - 1 }
  var positionText: String { "\(pageIndex + 1) / \(pageCount)" }

  func go(to index: Int) {
    pageIndex = min(max(0, index), pageCount - 1)
    isBlanked = false
  }

  func next() { go(to: pageIndex + 1) }
  func previous() { go(to: pageIndex - 1) }
  func toggleBlank() { isBlanked.toggle() }

  func adjustNotesFontSize(larger: Bool) {
    let sizes = Self.notesFontSizes
    let index = sizes.firstIndex(of: notesFontSize) ?? 2
    notesFontSize = sizes[min(max(0, index + (larger ? 1 : -1)), sizes.count - 1)]
  }

  // MARK: Timer

  var isTimerRunning: Bool { timerStartedAt != nil }
  var elapsedText: String { Self.elapsedText(elapsed(at: clockNow)) }

  func tick(_ now: Date = Date()) { clockNow = now }

  func elapsed(at now: Date = Date()) -> TimeInterval {
    timerAccumulated + (timerStartedAt.map { max(0, now.timeIntervalSince($0)) } ?? 0)
  }

  func toggleTimer(now: Date = Date()) {
    if let timerStartedAt {
      timerAccumulated += max(0, now.timeIntervalSince(timerStartedAt))
      self.timerStartedAt = nil
    } else {
      timerStartedAt = now
    }
    clockNow = now
  }

  /// Back to zero; a running timer keeps running.
  func resetTimer(now: Date = Date()) {
    timerAccumulated = 0
    if timerStartedAt != nil { timerStartedAt = now }
    clockNow = now
  }

  nonisolated static func elapsedText(_ elapsed: TimeInterval) -> String {
    let seconds = max(0, Int(elapsed.rounded(.down)))
    let hours = seconds / 3600
    let minutes = (seconds % 3600) / 60
    let rest = seconds % 60
    return hours > 0
      ? String(format: "%d:%02d:%02d", hours, minutes, rest)
      : String(format: "%d:%02d", minutes, rest)
  }

  // MARK: Keyboard

  func handleKey(
    keyCode: UInt16,
    characters: String?,
    modifiers: NSEvent.ModifierFlags,
    now: Date = Date()
  ) -> OrgSlidePresentationKeyResult {
    let modifiers = modifiers.intersection([.command, .option, .control, .shift])
    if modifiers == [.shift], keyCode == 49 {
      pendingPageNumber = ""
      previous()
      return .handled
    }
    // Leave Command, Option and Control combinations to the menus and the system.
    guard modifiers.subtracting(.shift).isEmpty else { return .unhandled }

    let character = (characters ?? "").lowercased()
    if character.count == 1, let digit = character.first, digit.isASCII, digit.isNumber {
      pendingPageNumber = String((pendingPageNumber + character).suffix(4))
      return .handled
    }
    let typedNumber = Int(pendingPageNumber)
    pendingPageNumber = ""

    switch keyCode {
    case 53: // Escape
      return .exit
    case 36, 76: // Return, Enter
      if let typedNumber { go(to: typedNumber - 1) } else { next() }
      return .handled
    case 124, 125, 121, 49: // Right, Down, Page Down, Space
      next()
      return .handled
    case 123, 126, 116, 51: // Left, Up, Page Up, Delete
      previous()
      return .handled
    case 115: // Home
      go(to: 0)
      return .handled
    case 119: // End
      go(to: pageCount - 1)
      return .handled
    default:
      break
    }

    switch character {
    case "q":
      return .exit
    case "b", ".":
      toggleBlank()
    case "n":
      showsPresenterViewOnSingleDisplay.toggle()
    case "t":
      toggleTimer(now: now)
    case "r":
      resetTimer(now: now)
    case "x":
      return .swapDisplays
    case "+", "=":
      adjustNotesFontSize(larger: true)
    case "-":
      adjustNotesFontSize(larger: false)
    default:
      return .unhandled
    }
    return .handled
  }
}

enum OrgSlidePresentationLayout {
  /// Which display shows the slides and which shows the presenter view. With one
  /// display the slides take it and there is no separate presenter display.
  nonisolated static func displayAssignment(
    displayCount: Int,
    homeDisplay: Int,
    swapped: Bool
  ) -> (audience: Int, presenter: Int?) {
    guard displayCount > 1 else { return (0, nil) }
    let home = min(max(0, homeDisplay), displayCount - 1)
    let other = (0..<displayCount).first { $0 != home } ?? home
    return swapped ? (home, other) : (other, home)
  }

  /// The largest rectangle with the page's aspect ratio centred in `bounds`.
  nonisolated static func fitRect(pageSize: CGSize, in bounds: CGRect) -> CGRect {
    guard pageSize.width > 0, pageSize.height > 0, bounds.width > 0, bounds.height > 0 else {
      return .zero
    }
    let scale = min(bounds.width / pageSize.width, bounds.height / pageSize.height)
    let size = CGSize(width: pageSize.width * scale, height: pageSize.height * scale)
    return CGRect(
      x: bounds.midX - size.width / 2,
      y: bounds.midY - size.height / 2,
      width: size.width,
      height: size.height
    )
  }

  nonisolated static func displaySize(of page: PDFPage) -> CGSize {
    let bounds = page.bounds(for: .mediaBox)
    return abs(page.rotation) % 180 == 90
      ? CGSize(width: bounds.height, height: bounds.width)
      : bounds.size
  }
}

/// Runs a presentation: a full-screen slide window, plus a presenter window on
/// the other display when there is one.
@MainActor
final class OrgSlidePresentationController {
  private(set) var model: OrgSlidePresentationModel?
  private var audienceWindow: NSWindow?
  private var presenterWindow: NSWindow?
  private var observers: [NSObjectProtocol] = []
  private var clockTimer: Timer?
  private var onExit: (@MainActor (Int) -> Void)?
  private var homeScreenNumber: NSNumber?
  private var displaysSwapped = false

  var isPresenting: Bool { model != nil }

  /// Starts presenting. `onExit` receives the page that was showing at the end.
  @discardableResult
  func present(
    pdf: Data,
    notesBySourceLine: [Int: String] = [:],
    startPage: Int = 0,
    onExit: (@MainActor (Int) -> Void)? = nil
  ) -> Bool {
    exit()
    guard let model = OrgSlidePresentationModel(
      pdf: pdf,
      notesBySourceLine: notesBySourceLine,
      startPage: startPage
    ) else { return false }
    self.model = model
    self.onExit = onExit
    displaysSwapped = false
    let home = NSApplication.shared.keyWindow?.screen
      ?? NSApplication.shared.mainWindow?.screen
      ?? NSScreen.main
    homeScreenNumber = home.flatMap(Self.screenNumber)
    showWindows()

    let timer = Timer(timeInterval: 0.5, repeats: true) { [weak self] _ in
      MainActor.assumeIsolated { self?.model?.tick() }
    }
    RunLoop.main.add(timer, forMode: .common)
    clockTimer = timer

    let center = NotificationCenter.default
    observers = [
      center.addObserver(
        forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main
      ) { [weak self] _ in
        MainActor.assumeIsolated { self?.showWindows() }
      },
      // Let another app come to the front (a demo, a browser) without the
      // slides covering it; they return to the top with Celorga.
      center.addObserver(
        forName: NSApplication.didResignActiveNotification, object: nil, queue: .main
      ) { [weak self] _ in
        MainActor.assumeIsolated { self?.setWindowLevel(.normal) }
      },
      center.addObserver(
        forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main
      ) { [weak self] _ in
        MainActor.assumeIsolated { self?.setWindowLevel(Self.presentationLevel) }
      },
    ]
    return true
  }

  func exit() {
    guard let model else { return }
    let lastPage = model.pageIndex
    observers.forEach(NotificationCenter.default.removeObserver)
    observers = []
    clockTimer?.invalidate()
    clockTimer = nil
    closeWindows()
    self.model = nil
    NSCursor.setHiddenUntilMouseMoves(false)
    let onExit = self.onExit
    self.onExit = nil
    onExit?(lastPage)
  }

  func swapDisplays() {
    guard NSScreen.screens.count > 1 else { return }
    displaysSwapped.toggle()
    showWindows()
  }

  /// Returns whether the presentation used the key.
  func handleKeyDown(_ event: NSEvent) -> Bool {
    guard let model else { return false }
    switch model.handleKey(
      keyCode: event.keyCode,
      characters: event.charactersIgnoringModifiers,
      modifiers: event.modifierFlags
    ) {
    case .unhandled:
      return false
    case .handled:
      return true
    case .swapDisplays:
      swapDisplays()
      return true
    case .exit:
      exit()
      return true
    }
  }

  // MARK: Windows

  private static let presentationLevel = NSWindow.Level(rawValue: NSWindow.Level.mainMenu.rawValue + 1)

  private static func screenNumber(_ screen: NSScreen) -> NSNumber? {
    screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber
  }

  private func closeWindows() {
    for window in [audienceWindow, presenterWindow] {
      window?.orderOut(nil)
      window?.contentView = nil
    }
    audienceWindow = nil
    presenterWindow = nil
  }

  private func setWindowLevel(_ level: NSWindow.Level) {
    audienceWindow?.level = level
    presenterWindow?.level = level
  }

  private func showWindows() {
    guard let model else { return }
    closeWindows()
    let screens = NSScreen.screens
    guard !screens.isEmpty else { return }
    let home = screens.firstIndex { Self.screenNumber($0) == homeScreenNumber } ?? 0
    let assignment = OrgSlidePresentationLayout.displayAssignment(
      displayCount: screens.count,
      homeDisplay: home,
      swapped: displaysSwapped
    )
    let exit: @MainActor () -> Void = { [weak self] in self?.exit() }
    let swap: @MainActor () -> Void = { [weak self] in self?.swapDisplays() }

    if let presenterIndex = assignment.presenter {
      audienceWindow = makeWindow(
        on: screens[assignment.audience],
        content: OrgSlidePresentationRootView(model: model, role: .audience, exit: exit, swapDisplays: swap)
      )
      audienceWindow?.orderFrontRegardless()
      presenterWindow = makeWindow(
        on: screens[presenterIndex],
        content: OrgSlidePresentationRootView(model: model, role: .presenter, exit: exit, swapDisplays: swap)
      )
      presenterWindow?.makeKeyAndOrderFront(nil)
    } else {
      audienceWindow = makeWindow(
        on: screens[assignment.audience],
        content: OrgSlidePresentationRootView(model: model, role: .single, exit: exit, swapDisplays: nil)
      )
      audienceWindow?.makeKeyAndOrderFront(nil)
    }
  }

  private func makeWindow(on screen: NSScreen, content: OrgSlidePresentationRootView) -> NSWindow {
    let window = OrgSlidePresentationWindow(
      contentRect: screen.frame,
      styleMask: [.borderless],
      backing: .buffered,
      defer: false
    )
    window.keyHandler = { [weak self] event in self?.handleKeyDown(event) ?? false }
    window.isReleasedWhenClosed = false
    window.backgroundColor = .black
    window.isOpaque = true
    window.hasShadow = false
    window.hidesOnDeactivate = false
    window.animationBehavior = .none
    // Above the menu bar and the Dock, and allowed beside a full-screen main window.
    window.level = NSApplication.shared.isActive ? Self.presentationLevel : .normal
    window.collectionBehavior = [.fullScreenAuxiliary, .ignoresCycle]
    window.contentView = NSHostingView(rootView: content)
    window.setFrame(screen.frame, display: true)
    return window
  }
}

final class OrgSlidePresentationWindow: NSWindow {
  var keyHandler: (@MainActor (NSEvent) -> Bool)?

  override var canBecomeKey: Bool { true }
  override var canBecomeMain: Bool { true }

  /// Keys normally arrive through the workspace key monitor; this covers a
  /// presentation that outlives the main window. Unused keys stay silent.
  override func keyDown(with event: NSEvent) {
    _ = keyHandler?(event)
  }
}
