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

enum OrgSlidePresentationWindowStyle: Equatable, Sendable {
  /// An ordinary titled window that enters its own full-screen Space.
  case fullScreen
  /// An ordinary titled window filling the usable area of its display.
  case window
  /// A borderless window over one whole display, above the menu bar.
  case displayCover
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

  /// How each window is put on screen. The slides are an ordinary window in
  /// its own full-screen Space, so a video call can share that window and gets
  /// its real size; the presenter view is an ordinary window beside the call.
  /// When several displays share one Space, a full-screen window would black
  /// out the other displays, so each window covers its display instead.
  nonisolated static func windowStyles(
    displayCount: Int,
    displaysHaveSeparateSpaces: Bool
  ) -> (audience: OrgSlidePresentationWindowStyle, presenter: OrgSlidePresentationWindowStyle?) {
    guard displayCount > 1 else { return (.fullScreen, nil) }
    return displaysHaveSeparateSpaces ? (.fullScreen, .window) : (.displayCover, .displayCover)
  }

  /// Whether a key press belongs to the presentation and not to the workspace.
  /// Windows that cover the displays hide everything else in the app, so they
  /// take every key; otherwise one of the presentation's windows must be key.
  nonisolated static func presentationOwnsKeyDown(
    keyWindowIsPresentation: Bool,
    coversDisplays: Bool
  ) -> Bool {
    keyWindowIsPresentation || coversDisplays
  }

  /// Whether a key the presentation owns stops there. Keys it has no use for
  /// are dropped too, so typing never reaches a view inside the window; menu
  /// and system shortcuts (Command, Control, Option, Fn) carry on.
  nonisolated static func consumesKeyDown(
    _ result: OrgSlidePresentationKeyResult,
    modifiers: NSEvent.ModifierFlags
  ) -> Bool {
    guard result == .unhandled else { return true }
    return modifiers.intersection([.command, .control, .option, .function]).isEmpty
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
  private var audienceWindow: OrgSlidePresentationWindow?
  private var presenterWindow: OrgSlidePresentationWindow?
  private var observers: [NSObjectProtocol] = []
  private var keyMonitor: Any?
  private var clockTimer: Timer?
  private var onExit: (@MainActor (Int) -> Void)?
  private var homeScreenNumber: NSNumber?
  private var displaysSwapped = false
  private var deckName = ""
  /// Set while the windows cover whole displays and hide the rest of the app.
  private var coversDisplays = false
  /// The displays the current windows were laid out for.
  private var shownDisplays: [String] = []

  var isPresenting: Bool { model != nil }

  /// Starts presenting. `onExit` receives the page that was showing at the end.
  @discardableResult
  func present(
    pdf: Data,
    notesBySourceLine: [Int: String] = [:],
    startPage: Int = 0,
    deckName: String = "",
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
    self.deckName = deckName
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

    // The presentation reads its own keys. Going through whichever view has
    // focus would lose them to a text view, in these windows or the workspace.
    keyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
      guard let self, self.ownsKeyDown(event) else { return event }
      return self.handleOwnedKeyDown(event) ? nil : event
    }

    let center = NotificationCenter.default
    observers = [
      center.addObserver(
        forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main
      ) { [weak self] _ in
        MainActor.assumeIsolated { self?.displaysChanged() }
      },
      // Let another app come to the front (a demo, a browser) without windows
      // that cover a display hiding it; they return to the top with Celorga.
      center.addObserver(
        forName: NSApplication.didResignActiveNotification, object: nil, queue: .main
      ) { [weak self] _ in
        MainActor.assumeIsolated { self?.setCoverLevel(.normal) }
      },
      center.addObserver(
        forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main
      ) { [weak self] _ in
        MainActor.assumeIsolated { self?.setCoverLevel(Self.coverLevel) }
      },
    ]
    return true
  }

  func exit() {
    guard let model else { return }
    let lastPage = model.pageIndex
    observers.forEach(NotificationCenter.default.removeObserver)
    observers = []
    if let keyMonitor { NSEvent.removeMonitor(keyMonitor) }
    keyMonitor = nil
    clockTimer?.invalidate()
    clockTimer = nil
    self.model = nil
    closeWindows()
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
    model != nil && handleOwnedKeyDown(event)
  }

  /// For the workspace's own key monitor: nil while the key belongs to the
  /// workspace, otherwise whether the presentation used it. A key the
  /// presentation owns never reaches a workspace shortcut.
  func handleWorkspaceKeyDown(_ event: NSEvent) -> Bool? {
    guard ownsKeyDown(event) else { return nil }
    return handleOwnedKeyDown(event)
  }

  private func ownsKeyDown(_ event: NSEvent) -> Bool {
    guard model != nil else { return false }
    let keyWindow = event.window ?? NSApplication.shared.keyWindow
    return OrgSlidePresentationLayout.presentationOwnsKeyDown(
      keyWindowIsPresentation: keyWindow != nil
        && (keyWindow === audienceWindow || keyWindow === presenterWindow),
      coversDisplays: coversDisplays
    )
  }

  private func handleOwnedKeyDown(_ event: NSEvent) -> Bool {
    guard let model else { return false }
    let result = model.handleKey(
      keyCode: event.keyCode,
      characters: event.charactersIgnoringModifiers,
      modifiers: event.modifierFlags
    )
    switch result {
    case .unhandled, .handled:
      break
    case .swapDisplays:
      swapDisplays()
    case .exit:
      exit()
    }
    return OrgSlidePresentationLayout.consumesKeyDown(result, modifiers: event.modifierFlags)
  }

  // MARK: Windows

  /// Above the menu bar and the Dock, for windows that cover a display.
  private static let coverLevel = NSWindow.Level(rawValue: NSWindow.Level.mainMenu.rawValue + 1)

  private static func screenNumber(_ screen: NSScreen) -> NSNumber? {
    screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber
  }

  /// Laying the windows out again closes and reopens the full-screen Space,
  /// so a screen change only does that for a different set of displays (or,
  /// for covering windows, a different size).
  private static func displaySignature(_ screens: [NSScreen], includingFrames: Bool) -> [String] {
    screens.map { screen in
      let number = screenNumber(screen)?.stringValue ?? "?"
      return includingFrames ? "\(number) \(screen.frame)" : number
    }
  }

  private func displaysChanged() {
    guard model != nil,
          Self.displaySignature(NSScreen.screens, includingFrames: coversDisplays) != shownDisplays
    else { return }
    showWindows()
  }

  private func closeWindows() {
    audienceWindow?.retire()
    presenterWindow?.retire()
    audienceWindow = nil
    presenterWindow = nil
  }

  private func setCoverLevel(_ level: NSWindow.Level) {
    guard coversDisplays else { return }
    audienceWindow?.level = level
    presenterWindow?.level = level
  }

  private func windowTitle(_ kind: String) -> String {
    deckName.isEmpty ? kind : "\(deckName) — \(kind)"
  }

  private func showWindows() {
    guard let model else { return }
    closeWindows()
    let screens = NSScreen.screens
    let styles = OrgSlidePresentationLayout.windowStyles(
      displayCount: screens.count,
      displaysHaveSeparateSpaces: NSScreen.screensHaveSeparateSpaces
    )
    coversDisplays = styles.audience == .displayCover
    shownDisplays = Self.displaySignature(screens, includingFrames: coversDisplays)
    guard !screens.isEmpty else { return }
    let home = screens.firstIndex { Self.screenNumber($0) == homeScreenNumber } ?? 0
    let assignment = OrgSlidePresentationLayout.displayAssignment(
      displayCount: screens.count,
      homeDisplay: home,
      swapped: displaysSwapped
    )
    let exit: @MainActor () -> Void = { [weak self] in self?.exit() }
    let swap: @MainActor () -> Void = { [weak self] in self?.swapDisplays() }

    if let presenterIndex = assignment.presenter, let presenterStyle = styles.presenter {
      let audience = makeWindow(
        style: styles.audience,
        on: screens[assignment.audience],
        title: windowTitle("Slide Show"),
        content: OrgSlidePresentationRootView(model: model, role: .audience, exit: exit, swapDisplays: swap)
      )
      let presenter = makeWindow(
        style: presenterStyle,
        on: screens[presenterIndex],
        title: windowTitle("Presenter View"),
        content: OrgSlidePresentationRootView(model: model, role: .presenter, exit: exit, swapDisplays: swap)
      )
      audienceWindow = audience
      presenterWindow = presenter
      // The speaker's keys and clicks start in the presenter view, also once
      // the slides have settled into their full-screen Space.
      audience.onEnteredFullScreen = { [weak presenter] in presenter?.makeKeyAndOrderFront(nil) }
      audience.orderFrontRegardless()
      presenter.makeKeyAndOrderFront(nil)
      if styles.audience == .fullScreen { audience.enterFullScreen() }
    } else {
      let audience = makeWindow(
        style: styles.audience,
        on: screens[assignment.audience],
        title: windowTitle("Slide Show"),
        content: OrgSlidePresentationRootView(model: model, role: .single, exit: exit, swapDisplays: nil)
      )
      audienceWindow = audience
      audience.makeKeyAndOrderFront(nil)
      if styles.audience == .fullScreen { audience.enterFullScreen() }
    }
  }

  private func makeWindow(
    style: OrgSlidePresentationWindowStyle,
    on screen: NSScreen,
    title: String,
    content: OrgSlidePresentationRootView
  ) -> OrgSlidePresentationWindow {
    let frame = style == .displayCover ? screen.frame : screen.visibleFrame
    let window = OrgSlidePresentationWindow.make(style: style, frame: frame, title: title)
    window.keyHandler = { [weak self] event in self?.handleKeyDown(event) ?? false }
    window.onUserClose = { [weak self] in self?.exit() }
    if style == .displayCover {
      window.level = NSApplication.shared.isActive ? Self.coverLevel : .normal
    }
    let host = NSHostingView(rootView: content)
    // The window keeps the size it is given; the slide scales to fit it.
    host.sizingOptions = []
    window.contentView = host
    window.setFrame(frame, display: true)
    return window
  }
}

/// A window of a running presentation. Except when it has to cover a display,
/// it is an ordinary titled window at the normal level, which is what a video
/// call's window picker lists and captures at its real size.
final class OrgSlidePresentationWindow: NSWindow, NSWindowDelegate {
  var keyHandler: (@MainActor (NSEvent) -> Bool)?
  /// The person closed the window (the close button, or File > Close).
  var onUserClose: (@MainActor () -> Void)?
  var onEnteredFullScreen: (@MainActor () -> Void)?

  private var wantsFullScreen = false
  private var fullScreenAttempts = 0
  private var isChangingFullScreen = false
  private var isRetired = false
  private var didClose = false
  private var didFinishRetiring = false
  /// Windows on their way out stay alive until AppKit is done with them.
  private static var retiring: Set<OrgSlidePresentationWindow> = []

  static func make(
    style: OrgSlidePresentationWindowStyle,
    frame: NSRect,
    title: String
  ) -> OrgSlidePresentationWindow {
    let window = OrgSlidePresentationWindow(
      contentRect: frame,
      styleMask: style == .displayCover
        ? [.borderless]
        : [.titled, .closable, .miniaturizable, .resizable],
      backing: .buffered,
      defer: false
    )
    window.title = title
    window.isReleasedWhenClosed = false
    window.backgroundColor = .black
    window.isOpaque = true
    window.hidesOnDeactivate = false
    window.animationBehavior = .none
    window.isRestorable = false
    window.tabbingMode = .disallowed
    window.appearance = NSAppearance(named: .darkAqua)
    window.delegate = window
    switch style {
    case .fullScreen, .window:
      window.collectionBehavior = [.fullScreenPrimary]
      window.contentMinSize = NSSize(width: 640, height: 400)
    case .displayCover:
      window.hasShadow = false
      // Allowed beside a full-screen main window.
      window.collectionBehavior = [.fullScreenAuxiliary, .ignoresCycle]
    }
    return window
  }

  override var canBecomeKey: Bool { true }
  override var canBecomeMain: Bool { true }

  /// The presentation's key monitor sees keys first; what it passes on stays silent.
  override func keyDown(with event: NSEvent) {
    _ = keyHandler?(event)
  }

  /// Moves the window into its own full-screen Space. AppKit drops the request
  /// while another of the app's windows is changing Spaces, so it is repeated
  /// until it takes or the person leaves full screen themselves.
  func enterFullScreen() {
    wantsFullScreen = true
    fullScreenAttempts = 0
    attemptFullScreen()
  }

  private func attemptFullScreen() {
    guard wantsFullScreen, !isRetired, isVisible, !isChangingFullScreen,
          !styleMask.contains(.fullScreen), fullScreenAttempts < 3
    else { return }
    fullScreenAttempts += 1
    toggleFullScreen(nil)
    Task { @MainActor [weak self] in
      try? await Task.sleep(nanoseconds: 1_500_000_000)
      self?.attemptFullScreen()
    }
  }

  /// Closes the window for good. A window that is part-way into or out of
  /// full screen closes when that change ends.
  func retire() {
    guard !isRetired else { return }
    isRetired = true
    wantsFullScreen = false
    keyHandler = nil
    onUserClose = nil
    onEnteredFullScreen = nil
    Self.retiring.insert(self)
    if isChangingFullScreen {
      // In case AppKit never reports the end of the change.
      Task { @MainActor in
        try? await Task.sleep(nanoseconds: 3_000_000_000)
        self.finishRetiring()
      }
    } else {
      finishRetiring()
    }
  }

  private func finishRetiring() {
    guard !didFinishRetiring else { return }
    didFinishRetiring = true
    if !didClose { close() }
    // Leaving a full-screen Space animates after the close.
    Task { @MainActor in
      try? await Task.sleep(nanoseconds: 3_000_000_000)
      self.contentView = nil
      Self.retiring.remove(self)
    }
  }

  private func fullScreenChangeEnded() {
    isChangingFullScreen = false
    if isRetired { finishRetiring() }
  }

  func windowWillEnterFullScreen(_ notification: Notification) {
    isChangingFullScreen = true
  }

  func windowDidEnterFullScreen(_ notification: Notification) {
    fullScreenChangeEnded()
    onEnteredFullScreen?()
  }

  func windowDidFailToEnterFullScreen(_ window: NSWindow) {
    fullScreenChangeEnded()
  }

  func windowWillExitFullScreen(_ notification: Notification) {
    // The person chose a window over full screen; the slides keep running in it.
    isChangingFullScreen = true
    wantsFullScreen = false
  }

  func windowDidExitFullScreen(_ notification: Notification) {
    fullScreenChangeEnded()
  }

  func windowDidFailToExitFullScreen(_ window: NSWindow) {
    fullScreenChangeEnded()
  }

  func windowWillClose(_ notification: Notification) {
    didClose = true
    let onUserClose = self.onUserClose
    self.onUserClose = nil
    onUserClose?()
  }
}
