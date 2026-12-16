import AppKit
import PDFKit
import XCTest
@testable import Org2WorkspaceCore

/// Drives real presentation windows on this Mac's display: full screen, keys,
/// and closing. Opt in with CELORGA_LIVE_SLIDE_WINDOW_TEST=1; it takes over the
/// screen for half a minute.
final class SlidePresentationLiveWindowTests: XCTestCase {
  @MainActor
  func testSlideWindowEntersFullScreenTakesKeysAndCloses() throws {
    guard ProcessInfo.processInfo.environment["CELORGA_LIVE_SLIDE_WINDOW_TEST"] == "1" else {
      throw XCTSkip("Set CELORGA_LIVE_SLIDE_WINDOW_TEST=1 to open real presentation windows")
    }
    let app = NSApplication.shared
    app.setActivationPolicy(.regular)
    app.activate(ignoringOtherApps: true)
    pump(1)
    // Behind a locked screen no app becomes active and no window changes
    // Spaces; everything else still runs, and the test is reported as skipped.
    let canChangeSpaces = app.isActive

    // Stands in for the workspace window, with its editor focused.
    let workspace = NSWindow(
      contentRect: NSRect(x: 80, y: 120, width: 700, height: 420),
      styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false
    )
    workspace.isReleasedWhenClosed = false
    let editor = NSTextView(frame: NSRect(x: 0, y: 0, width: 700, height: 420))
    workspace.contentView = editor
    workspace.makeKeyAndOrderFront(nil)
    workspace.makeFirstResponder(editor)
    pump(0.5)

    let controller = OrgSlidePresentationController()
    var exitPage: Int?
    XCTAssertTrue(controller.present(pdf: try makeLivePDF(pages: 6), deckName: "Roadmap") { exitPage = $0 })
    let slides = try XCTUnwrap(visiblePresentationWindow())
    pump(4)
    // What a video call's window picker reads: an on-screen window in the
    // normal layer, with a name, as large as the window really is.
    let record = try XCTUnwrap(windowServerRecord(slides))
    XCTAssertEqual(record[kCGWindowLayer as String] as? Int, 0)
    XCTAssertEqual(record[kCGWindowIsOnscreen as String] as? Bool, true)
    XCTAssertEqual(record[kCGWindowName as String] as? String, "Roadmap — Slide Show")
    let bounds = try XCTUnwrap(record[kCGWindowBounds as String] as? [String: Any])
    XCTAssertEqual(bounds["Width"] as? CGFloat, slides.frame.width)
    XCTAssertEqual(bounds["Height"] as? CGFloat, slides.frame.height)
    if canChangeSpaces {
      XCTAssertTrue(slides.styleMask.contains(.fullScreen))
      XCTAssertEqual(slides.frame.width, slides.screen?.frame.width)
      XCTAssertTrue(slides.isKeyWindow)
    }

    // Arrow keys reach the slides, also with a text view focused inside the window.
    press(124, in: slides)
    press(124, in: slides)
    XCTAssertEqual(controller.model?.pageIndex, 2)
    let notes = NSTextView(frame: NSRect(x: 0, y: 0, width: 10, height: 10))
    slides.contentView?.addSubview(notes)
    XCTAssertTrue(slides.makeFirstResponder(notes))
    press(123, in: slides)
    press(49, characters: " ", in: slides)
    press(6, characters: "z", in: slides)
    XCTAssertEqual(controller.model?.pageIndex, 2)
    XCTAssertEqual(notes.string, "", "A stray letter is not typed into a view of the slide window")
    notes.removeFromSuperview()

    // A key pressed in the workspace window stays with the workspace.
    workspace.makeKeyAndOrderFront(nil)
    pump(1.5)
    press(124, in: workspace)
    press(0, characters: "a", in: workspace)
    XCTAssertEqual(controller.model?.pageIndex, 2)
    XCTAssertEqual(editor.string, "a")

    // Leaving full screen keeps the slides running in an ordinary window.
    slides.makeKeyAndOrderFront(nil)
    pump(1.5)
    if canChangeSpaces {
      slides.toggleFullScreen(nil)
      pump(5)
      XCTAssertFalse(slides.styleMask.contains(.fullScreen), "It does not go back to full screen by itself")
    }
    XCTAssertTrue(slides.isVisible)
    XCTAssertTrue(controller.isPresenting)
    press(124, in: slides)
    XCTAssertEqual(controller.model?.pageIndex, 3)

    // Escape ends the presentation and the window goes away.
    press(53, characters: "\u{1b}", in: slides)
    XCTAssertFalse(controller.isPresenting)
    XCTAssertEqual(exitPage, 3)
    pump(1)
    XCTAssertFalse(slides.isVisible)

    // Ending while the window is still moving into full screen leaves nothing behind.
    XCTAssertTrue(controller.present(pdf: try makeLivePDF(pages: 3)))
    let second = try XCTUnwrap(visiblePresentationWindow())
    pump(0.25)
    controller.exit()
    pump(5)
    XCTAssertFalse(second.isVisible)
    XCTAssertNil(visiblePresentationWindow())

    // Starting again while the last slide window is still leaving its Space
    // (as swapping displays does) ends up full screen all the same.
    XCTAssertTrue(controller.present(pdf: try makeLivePDF(pages: 3)))
    pump(4)
    let third = try XCTUnwrap(visiblePresentationWindow())
    XCTAssertTrue(controller.present(pdf: try makeLivePDF(pages: 3)))
    pump(7)
    let fourth = try XCTUnwrap(visiblePresentationWindow())
    XCTAssertFalse(third.isVisible)
    XCTAssertFalse(fourth === third)
    if canChangeSpaces {
      XCTAssertTrue(fourth.styleMask.contains(.fullScreen))
    }

    // Closing the window (File > Close, the close button) ends the presentation.
    fourth.performClose(nil)
    pump(4)
    XCTAssertFalse(controller.isPresenting)
    XCTAssertFalse(fourth.isVisible)
    workspace.close()
    pump(0.5)

    try XCTSkipUnless(
      canChangeSpaces,
      "The screen is locked or the test app could not become active, so full-screen changes were not exercised"
    )
  }

  @MainActor
  private func visiblePresentationWindow() -> OrgSlidePresentationWindow? {
    NSApplication.shared.windows.compactMap { $0 as? OrgSlidePresentationWindow }.first { $0.isVisible }
  }

  @MainActor
  private func pump(_ seconds: TimeInterval) {
    let end = Date().addingTimeInterval(seconds)
    while Date() < end {
      if let event = NSApplication.shared.nextEvent(
        matching: .any, until: Date().addingTimeInterval(0.05), inMode: .default, dequeue: true
      ) {
        NSApplication.shared.sendEvent(event)
      }
    }
  }

  @MainActor
  private func press(_ keyCode: UInt16, characters: String? = nil, in window: NSWindow) {
    let arrows: [UInt16: String] = [123: "\u{F702}", 124: "\u{F703}", 125: "\u{F701}", 126: "\u{F700}"]
    let text = characters ?? arrows[keyCode] ?? ""
    let event = NSEvent.keyEvent(
      with: .keyDown,
      location: .zero,
      modifierFlags: arrows[keyCode] == nil ? [] : [.function, .numericPad],
      timestamp: ProcessInfo.processInfo.systemUptime,
      windowNumber: window.windowNumber,
      context: nil,
      characters: text,
      charactersIgnoringModifiers: text,
      isARepeat: false,
      keyCode: keyCode
    )!
    NSApplication.shared.postEvent(event, atStart: false)
    pump(0.3)
  }

  @MainActor
  private func windowServerRecord(_ window: NSWindow) -> [String: Any]? {
    let list = CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(window.windowNumber))
    return (list as? [[String: Any]])?.first
  }
}

private func makeLivePDF(pages: Int) throws -> Data {
  let document = PDFDocument()
  for index in 0..<pages {
    let image = NSImage(size: NSSize(width: 320, height: 180))
    image.lockFocus()
    NSColor(calibratedHue: CGFloat(index) / CGFloat(pages), saturation: 0.6, brightness: 0.9, alpha: 1).setFill()
    NSRect(origin: .zero, size: image.size).fill()
    image.unlockFocus()
    document.insert(try XCTUnwrap(PDFPage(image: image)), at: index)
  }
  return try XCTUnwrap(document.dataRepresentation())
}
