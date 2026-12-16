import AppKit
import PDFKit
import XCTest
@testable import Org2WorkspaceCore

final class SlidePresentationTests: XCTestCase {
  @MainActor
  func testNavigationStaysInsideTheDeckAndStartsAtThePreviewPage() throws {
    let model = try XCTUnwrap(OrgSlidePresentationModel(
      pdf: try makePresentationPDF(sourceLines: [4, 9, 9, 15]),
      startPage: 2
    ))
    XCTAssertEqual(model.pageCount, 4)
    XCTAssertEqual(model.pageIndex, 2)
    XCTAssertEqual(model.positionText, "3 / 4")

    model.next()
    model.next()
    XCTAssertEqual(model.pageIndex, 3)
    XCTAssertFalse(model.canGoForward)
    XCTAssertNil(model.nextPage)

    model.go(to: -5)
    XCTAssertEqual(model.pageIndex, 0)
    XCTAssertFalse(model.canGoBack)
    XCTAssertNotNil(model.nextPage)

    let pastTheEnd = try XCTUnwrap(OrgSlidePresentationModel(
      pdf: try makePresentationPDF(sourceLines: [4, 9]),
      startPage: 40
    ))
    XCTAssertEqual(pastTheEnd.pageIndex, 1)
    XCTAssertNil(OrgSlidePresentationModel(pdf: Data("not a pdf".utf8)))
  }

  @MainActor
  func testEveryPageOfASlideShowsThatSlidesSpeakerNotes() throws {
    // Lines 9 and 9 are two overlay pages compiled from one slide.
    let model = try XCTUnwrap(OrgSlidePresentationModel(
      pdf: try makePresentationPDF(sourceLines: [4, 9, 9, 15]),
      notesBySourceLine: [9: "Open with the customer story.\n", 15: "   "]
    ))
    XCTAssertTrue(model.hasNotes)
    XCTAssertEqual(
      model.pageNotes,
      [nil, "Open with the customer story.", "Open with the customer story.", nil]
    )
    XCTAssertNil(model.currentNotes)
    model.next()
    XCTAssertEqual(model.currentNotes, "Open with the customer story.")

    let plain = try XCTUnwrap(OrgSlidePresentationModel(
      pdf: try makePresentationPDF(sourceLines: [4, 9])
    ))
    XCTAssertFalse(plain.hasNotes)
  }

  @MainActor
  func testKeysNavigateBlankJumpAndExit() throws {
    let model = try XCTUnwrap(OrgSlidePresentationModel(
      pdf: try makePresentationPDF(sourceLines: Array(1...12))
    ))
    func press(
      _ characters: String,
      _ keyCode: UInt16,
      _ modifiers: NSEvent.ModifierFlags = []
    ) -> OrgSlidePresentationKeyResult {
      model.handleKey(keyCode: keyCode, characters: characters, modifiers: modifiers)
    }

    XCTAssertEqual(press(" ", 49), .handled)
    XCTAssertEqual(press("", 124), .handled)
    XCTAssertEqual(model.pageIndex, 2)
    XCTAssertEqual(press(" ", 49, [.shift]), .handled)
    XCTAssertEqual(press("", 123), .handled)
    XCTAssertEqual(model.pageIndex, 0)
    XCTAssertEqual(press("", 119), .handled)
    XCTAssertEqual(model.pageIndex, 11)
    XCTAssertEqual(press("", 115), .handled)
    XCTAssertEqual(model.pageIndex, 0)

    // Type a slide number, then Return.
    XCTAssertEqual(press("1", 18), .handled)
    XCTAssertEqual(press("0", 29), .handled)
    XCTAssertEqual(model.pendingPageNumber, "10")
    XCTAssertEqual(model.pageIndex, 0)
    XCTAssertEqual(press("\r", 36), .handled)
    XCTAssertEqual(model.pageIndex, 9)
    XCTAssertEqual(model.pendingPageNumber, "")
    // Return alone advances, and a number abandoned for another key is dropped.
    XCTAssertEqual(press("\r", 36), .handled)
    XCTAssertEqual(model.pageIndex, 10)
    XCTAssertEqual(press("3", 20), .handled)
    XCTAssertEqual(press("", 123), .handled)
    XCTAssertEqual(model.pageIndex, 9)
    XCTAssertEqual(press("\r", 36), .handled)
    XCTAssertEqual(model.pageIndex, 10)

    XCTAssertEqual(press("b", 11), .handled)
    XCTAssertTrue(model.isBlanked)
    XCTAssertEqual(press("", 123), .handled)
    XCTAssertFalse(model.isBlanked, "Moving to another slide shows the slides again")

    XCTAssertEqual(press("n", 45), .handled)
    XCTAssertTrue(model.showsPresenterViewOnSingleDisplay)
    XCTAssertEqual(press("+", 24, [.shift]), .handled)
    XCTAssertEqual(model.notesFontSize, 30)
    XCTAssertEqual(press("-", 27), .handled)
    XCTAssertEqual(press("-", 27), .handled)
    XCTAssertEqual(model.notesFontSize, 20)

    XCTAssertEqual(press("x", 7), .swapDisplays)
    XCTAssertEqual(press("\u{1b}", 53), .exit)
    XCTAssertEqual(press("q", 12), .exit)
    // Command shortcuts stay with the menus (Quit, Hide, the app switcher).
    XCTAssertEqual(press("q", 12, [.command]), .unhandled)
    XCTAssertEqual(press("", 124, [.command]), .unhandled)
    XCTAssertEqual(press("z", 6), .unhandled)
  }

  @MainActor
  func testTimerRunsFromTheStartAndPausesAndResets() throws {
    let start = Date(timeIntervalSinceReferenceDate: 1_000)
    let model = try XCTUnwrap(OrgSlidePresentationModel(
      pdf: try makePresentationPDF(sourceLines: [1]),
      now: start
    ))
    XCTAssertTrue(model.isTimerRunning)
    XCTAssertEqual(model.elapsed(at: start.addingTimeInterval(65)), 65)

    model.toggleTimer(now: start.addingTimeInterval(65))
    XCTAssertFalse(model.isTimerRunning)
    XCTAssertEqual(model.elapsed(at: start.addingTimeInterval(500)), 65)

    model.toggleTimer(now: start.addingTimeInterval(500))
    XCTAssertEqual(model.elapsed(at: start.addingTimeInterval(510)), 75)

    model.resetTimer(now: start.addingTimeInterval(510))
    XCTAssertTrue(model.isTimerRunning)
    XCTAssertEqual(model.elapsed(at: start.addingTimeInterval(513)), 3)

    XCTAssertEqual(
      model.handleKey(keyCode: 17, characters: "t", modifiers: [], now: start.addingTimeInterval(513)),
      .handled
    )
    model.resetTimer(now: start.addingTimeInterval(600))
    XCTAssertFalse(model.isTimerRunning)
    XCTAssertEqual(model.elapsed(at: start.addingTimeInterval(900)), 0)

    // The labels read the model's clock, which an AppKit timer advances.
    model.toggleTimer(now: start.addingTimeInterval(900))
    XCTAssertEqual(model.elapsedText, "0:00")
    model.tick(start.addingTimeInterval(961))
    XCTAssertEqual(model.elapsedText, "1:01")
    XCTAssertEqual(model.clockNow, start.addingTimeInterval(961))

    XCTAssertEqual(OrgSlidePresentationModel.elapsedText(0), "0:00")
    XCTAssertEqual(OrgSlidePresentationModel.elapsedText(65.9), "1:05")
    XCTAssertEqual(OrgSlidePresentationModel.elapsedText(3_725), "1:02:05")
  }

  func testSlidesGoToTheOtherDisplayAndFitWithoutDistortion() {
    var assignment = OrgSlidePresentationLayout.displayAssignment(
      displayCount: 1, homeDisplay: 0, swapped: false
    )
    XCTAssertEqual(assignment.audience, 0)
    XCTAssertNil(assignment.presenter)

    assignment = OrgSlidePresentationLayout.displayAssignment(
      displayCount: 2, homeDisplay: 0, swapped: false
    )
    XCTAssertEqual(assignment.audience, 1)
    XCTAssertEqual(assignment.presenter, 0)

    assignment = OrgSlidePresentationLayout.displayAssignment(
      displayCount: 2, homeDisplay: 1, swapped: false
    )
    XCTAssertEqual(assignment.audience, 0)
    XCTAssertEqual(assignment.presenter, 1)

    assignment = OrgSlidePresentationLayout.displayAssignment(
      displayCount: 3, homeDisplay: 1, swapped: true
    )
    XCTAssertEqual(assignment.audience, 1)
    XCTAssertEqual(assignment.presenter, 0)

    // A 16:9 slide on a 16:10 display is letterboxed, on an ultrawide one pillarboxed.
    XCTAssertEqual(
      OrgSlidePresentationLayout.fitRect(
        pageSize: CGSize(width: 160, height: 90),
        in: CGRect(x: 0, y: 0, width: 1600, height: 1000)
      ),
      CGRect(x: 0, y: 50, width: 1600, height: 900)
    )
    XCTAssertEqual(
      OrgSlidePresentationLayout.fitRect(
        pageSize: CGSize(width: 160, height: 90),
        in: CGRect(x: 0, y: 0, width: 2000, height: 900)
      ),
      CGRect(x: 200, y: 0, width: 1600, height: 900)
    )
    XCTAssertEqual(
      OrgSlidePresentationLayout.fitRect(pageSize: .zero, in: CGRect(x: 0, y: 0, width: 10, height: 10)),
      .zero
    )
  }

  func testSlidesAreAnOrdinaryFullScreenWindowUnlessDisplaysShareOneSpace() {
    var styles = OrgSlidePresentationLayout.windowStyles(displayCount: 1, displaysHaveSeparateSpaces: true)
    XCTAssertEqual(styles.audience, .fullScreen)
    XCTAssertNil(styles.presenter)
    // One display has nothing to black out, whatever the Spaces setting.
    styles = OrgSlidePresentationLayout.windowStyles(displayCount: 1, displaysHaveSeparateSpaces: false)
    XCTAssertEqual(styles.audience, .fullScreen)
    XCTAssertNil(styles.presenter)

    styles = OrgSlidePresentationLayout.windowStyles(displayCount: 2, displaysHaveSeparateSpaces: true)
    XCTAssertEqual(styles.audience, .fullScreen)
    XCTAssertEqual(styles.presenter, .window)

    // A full-screen window would black out the presenter's display.
    styles = OrgSlidePresentationLayout.windowStyles(displayCount: 2, displaysHaveSeparateSpaces: false)
    XCTAssertEqual(styles.audience, .displayCover)
    XCTAssertEqual(styles.presenter, .displayCover)
  }

  @MainActor
  func testSlideWindowIsOneAVideoCallCanPickAndCapture() {
    let frame = NSRect(x: 40, y: 40, width: 800, height: 500)
    for style in [OrgSlidePresentationWindowStyle.fullScreen, .window] {
      let window = OrgSlidePresentationWindow.make(style: style, frame: frame, title: "Roadmap — Slide Show")
      // Window pickers list titled windows at the normal level, and capture
      // them at the frame the window server has for them.
      XCTAssertEqual(window.level, .normal)
      XCTAssertTrue(window.styleMask.contains(.titled))
      XCTAssertTrue(window.styleMask.contains(.resizable))
      XCTAssertEqual(window.title, "Roadmap — Slide Show")
      XCTAssertEqual(window.sharingType, .readOnly)
      XCTAssertTrue(window.collectionBehavior.contains(.fullScreenPrimary))
      XCTAssertFalse(window.collectionBehavior.contains(.fullScreenAuxiliary))
      XCTAssertEqual(window.tabbingMode, .disallowed)
      XCTAssertFalse(window.isRestorable)
      XCTAssertTrue(window.canBecomeKey)
      XCTAssertFalse(window.isVisible)
    }

    let cover = OrgSlidePresentationWindow.make(style: .displayCover, frame: frame, title: "Slide Show")
    XCTAssertEqual(cover.styleMask, [.borderless])
    XCTAssertEqual(cover.frame, frame)
    XCTAssertTrue(cover.collectionBehavior.contains(.fullScreenAuxiliary))
    XCTAssertTrue(cover.canBecomeKey)
  }

  func testPresentationTakesKeysInItsOwnWindowsWhateverHasFocusThere() {
    // Its window is key: the keys are the presentation's, whichever view in
    // that window has focus.
    XCTAssertTrue(OrgSlidePresentationLayout.presentationOwnsKeyDown(
      keyWindowIsPresentation: true, coversDisplays: false
    ))
    // The speaker switched to the workspace window to show something there.
    XCTAssertFalse(OrgSlidePresentationLayout.presentationOwnsKeyDown(
      keyWindowIsPresentation: false, coversDisplays: false
    ))
    // Covering windows hide the workspace, so a key must not land in it.
    XCTAssertTrue(OrgSlidePresentationLayout.presentationOwnsKeyDown(
      keyWindowIsPresentation: false, coversDisplays: true
    ))

    let arrowFlags: NSEvent.ModifierFlags = [.function, .numericPad]
    XCTAssertTrue(OrgSlidePresentationLayout.consumesKeyDown(.handled, modifiers: arrowFlags))
    XCTAssertTrue(OrgSlidePresentationLayout.consumesKeyDown(.exit, modifiers: []))
    XCTAssertTrue(OrgSlidePresentationLayout.consumesKeyDown(.swapDisplays, modifiers: []))
    // A letter with no meaning is dropped, not typed into a view or beeped at.
    XCTAssertTrue(OrgSlidePresentationLayout.consumesKeyDown(.unhandled, modifiers: []))
    XCTAssertTrue(OrgSlidePresentationLayout.consumesKeyDown(.unhandled, modifiers: [.shift]))
    // Menu and system shortcuts carry on: Quit, Close, Enter Full Screen.
    XCTAssertFalse(OrgSlidePresentationLayout.consumesKeyDown(.unhandled, modifiers: [.command]))
    XCTAssertFalse(OrgSlidePresentationLayout.consumesKeyDown(.unhandled, modifiers: [.control, .command]))
    XCTAssertFalse(OrgSlidePresentationLayout.consumesKeyDown(.unhandled, modifiers: [.function]))
  }

  @MainActor
  func testArrowKeyEventsMoveTheSlidesWithTheirRealModifierFlags() throws {
    let model = try XCTUnwrap(OrgSlidePresentationModel(
      pdf: try makePresentationPDF(sourceLines: Array(1...5))
    ))
    // Arrow keys arrive with Fn and numeric-pad flags and a private-use character.
    let arrowFlags: NSEvent.ModifierFlags = [.function, .numericPad]
    XCTAssertEqual(model.handleKey(keyCode: 124, characters: "\u{F703}", modifiers: arrowFlags), .handled)
    XCTAssertEqual(model.handleKey(keyCode: 125, characters: "\u{F701}", modifiers: arrowFlags), .handled)
    XCTAssertEqual(model.pageIndex, 2)
    XCTAssertEqual(model.handleKey(keyCode: 123, characters: "\u{F702}", modifiers: arrowFlags), .handled)
    XCTAssertEqual(model.handleKey(keyCode: 126, characters: "\u{F700}", modifiers: arrowFlags), .handled)
    XCTAssertEqual(model.pageIndex, 0)
  }

  func testSpeakerNotesDecodeFromTheRendererFile() {
    let json = Data(#"{"slides":[{"line":44,"title":"Intro","notes":"Say hello."},{"line":60,"title":"End","notes":"Thank them."}]}"#.utf8)
    XCTAssertEqual(
      WorkspaceStore.slideSpeakerNotes(fromJSON: json),
      [44: "Say hello.", 60: "Thank them."]
    )
    XCTAssertEqual(WorkspaceStore.slideSpeakerNotes(fromJSON: nil), [:])
    XCTAssertEqual(WorkspaceStore.slideSpeakerNotes(fromJSON: Data("{".utf8)), [:])
  }

  func testOrg2CLIAsksTheSlideRendererForSpeakerNotes() async throws {
    let root = FileManager.default.temporaryDirectory
      .appendingPathComponent("org2-slide-notes-cli-\(UUID().uuidString)", isDirectory: true)
    let dist = root.appendingPathComponent("dist", isDirectory: true)
    try FileManager.default.createDirectory(at: dist, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }

    try """
    const fs = require("fs");
    const args = process.argv.slice(2);
    fs.readFileSync(0);
    fs.writeFileSync(args[args.indexOf("--notes-output") + 1], JSON.stringify({
      slides: [{ line: 3, title: "Draft slide", notes: "Pause here." }],
    }));
    process.stdout.write("%PDF-1.4\\n");
    """.write(
      to: dist.appendingPathComponent("render-presentation-pdf.js"),
      atomically: true,
      encoding: .utf8
    )

    let notesFile = root.appendingPathComponent("notes.json")
    let pdf = try await Org2CLI(repoRoot: root).renderPresentationPDF(
      "#+TITLE: Unsaved\n* Section\n** Draft slide\n",
      sourcePath: "/tmp/unsaved-talk.org2",
      notesOutput: notesFile
    )
    XCTAssertTrue(pdf.starts(with: Data("%PDF".utf8)))
    XCTAssertEqual(
      WorkspaceStore.slideSpeakerNotes(fromJSON: try Data(contentsOf: notesFile)),
      [3: "Pause here."]
    )
  }

  @MainActor
  func testPresentingNeedsACompiledDeckAndAPresentationOwnsTheKeyboard() throws {
    let store = WorkspaceStore(
      cli: Org2CLI(repoRoot: FileManager.default.temporaryDirectory)
    )
    XCTAssertFalse(store.canPresentSlides)
    store.presentSlides()
    XCTAssertFalse(store.isPresentingSlides)

    // No presentation is running, so a slide key is not claimed on its behalf.
    XCTAssertFalse(store.slidePresentation.handleKeyDown(presentationKeyDown("", keyCode: 124)))
    XCTAssertNil(store.slidePresentation.handleWorkspaceKeyDown(presentationKeyDown("", keyCode: 124)))
  }
}

private func makePresentationPDF(sourceLines: [Int]) throws -> Data {
  let document = PDFDocument()
  for (index, sourceLine) in sourceLines.enumerated() {
    let image = NSImage(size: NSSize(width: 320, height: 180))
    image.lockFocus()
    NSColor(calibratedWhite: CGFloat(index + 1) / CGFloat(sourceLines.count + 1), alpha: 1).setFill()
    NSRect(origin: .zero, size: image.size).fill()
    image.unlockFocus()
    let page = try XCTUnwrap(PDFPage(image: image))
    let marker = PDFAnnotation(
      bounds: NSRect(x: 0, y: 0, width: 1, height: 1),
      forType: .link,
      withProperties: nil
    )
    marker.url = URL(string: "org2-source-line://\(sourceLine)")
    page.addAnnotation(marker)
    document.insert(page, at: index)
  }
  return try XCTUnwrap(document.dataRepresentation())
}

private func presentationKeyDown(
  _ characters: String,
  keyCode: UInt16,
  modifiers: NSEvent.ModifierFlags = []
) -> NSEvent {
  NSEvent.keyEvent(
    with: .keyDown,
    location: .zero,
    modifierFlags: modifiers,
    timestamp: 0,
    windowNumber: 0,
    context: nil,
    characters: characters,
    charactersIgnoringModifiers: characters,
    isARepeat: false,
    keyCode: keyCode
  )!
}
