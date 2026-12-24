import AppKit
import SwiftUI
import XCTest
@testable import Org2WorkspaceCore

/// Notes with embedded base64 images hold lines of hundreds of thousands of
/// characters without a space. Highlighting one used to block the main thread
/// for minutes, so these budgets are generous: they catch only runaway scans.
@MainActor
final class OrgLongLineEditingTests: XCTestCase {
  private static func base64Line(_ byteCount: Int) -> String {
    var state: UInt64 = 42
    let bytes = (0..<byteCount).map { _ -> UInt8 in
      state = state &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407
      return UInt8(truncatingIfNeeded: state >> 33)
    }
    return #"<img src="data:image/jpeg;base64,"# + Data(bytes).base64EncodedString() + #"">"#
  }

  private static let document = """
  #+title: Card

  * Photos
  #+begin_src html
  \(base64Line(135_000))
  <p>between</p>
  \(base64Line(112_000))
  #+end_src

  * Notes
  See notes/plan.org:12 for details.
  """

  private func assertFast(
    _ label: String,
    seconds: Double = 5,
    line: UInt = #line,
    _ work: () throws -> Void
  ) rethrows {
    let start = CACurrentMediaTime()
    try work()
    let elapsed = CACurrentMediaTime() - start
    print("long-line \(label): \(Int(elapsed * 1_000)) ms")
    XCTAssertLessThan(elapsed, seconds, label, line: line)
  }

  func testFilePathScanFindsPathsWithoutScanningEmbeddedData() {
    let text = Self.document as NSString
    assertFast("highlight") {
      let links = OrgSyntaxHighlighter.tokens(in: Self.document)
        .filter { $0.kind == .link }
        .map { text.substring(with: $0.range) }
      XCTAssertEqual(links, ["notes/plan.org:12"])
    }
    assertFast("inline links") {
      XCTAssertEqual(
        OrgEditableInlineLinkSet(rawText: Self.document).links.map(\.target),
        ["notes/plan.org:12"]
      )
    }
    assertFast("chat references") {
      let references = AIChatFileReference.extract(from: Self.document)
      XCTAssertEqual(references.map(\.path), ["notes/plan.org"])
      XCTAssertEqual(references.map(\.line), [12])
    }
    // A home-relative path needs no slash, and delimiters end a path.
    let mixed = #"~name.org ("/a/b.org:3") [x](n/o.md) é/w.org"# as NSString
    let mixedLinks = OrgSyntaxHighlighter.tokens(in: mixed as String)
      .filter { $0.kind == .link }
      .map { mixed.substring(with: $0.range) }
    for path in ["~name.org", "/a/b.org:3", "n/o.md", "/w.org"] {
      XCTAssertTrue(mixedLinks.contains(path), "\(path) in \(mixedLinks)")
    }
  }

  func testEditingANoteWithEmbeddedImagesStaysResponsive() async throws {
    for prose in [false, true] {
      let mode = prose ? "prose" : "source"
      var bound = Self.document
      let editor = OrgSyntaxTextEditor(
        text: Binding(get: { bound }, set: { bound = $0 }),
        monospaced: !prose,
        showsScrollers: true,
        textPublishing: .deferred(milliseconds: 50),
        liveHighlighting: true,
        incrementalHighlighting: true,
        incrementalHighlightingDelayMilliseconds: 20,
        concealsSyntax: prose,
        orgWritingCommands: !prose,
        textChecking: .spellingAndGrammar,
        proseController: prose ? OrgProseEditorController() : nil,
        lineNumbers: prose ? .off : .absolute
      )
      let window = NSWindow(
        contentRect: NSRect(x: 0, y: 0, width: 900, height: 700),
        styleMask: [.titled],
        backing: .buffered,
        defer: false
      )
      window.isReleasedWhenClosed = false
      defer { window.close() }
      let host = NSHostingView(rootView: editor)
      try assertFast("\(mode) open") {
        window.contentView = host
        window.orderFrontRegardless()
        host.layoutSubtreeIfNeeded()
        window.displayIfNeeded()
      }
      let textView = try XCTUnwrap(Self.syntaxTextView(in: host))
      let source = Self.document as NSString
      for (place, target) in [("photo", "base64,"), ("between", "between"), ("notes", "details.")] {
        let location = NSMaxRange((textView.string as NSString).range(of: target))
        XCTAssertLessThanOrEqual(location, textView.string.utf16.count)
        assertFast("\(mode) type in \(place)") {
          textView.setSelectedRange(NSRange(location: location, length: 0))
          textView.scrollRangeToVisible(textView.selectedRange())
          textView.insertText("x", replacementRange: textView.selectedRange())
          window.displayIfNeeded()
        }
        // The delayed highlight, publish, and scroll work also runs on main.
        let start = CACurrentMediaTime()
        try await Task.sleep(for: .milliseconds(400))
        window.displayIfNeeded()
        let elapsed = CACurrentMediaTime() - start
        print("long-line \(mode) settle \(place): \(Int(elapsed * 1_000)) ms")
        XCTAssertLessThan(elapsed, 5, "\(mode) settling after typing in \(place)")
      }
      XCTAssertEqual(textView.string.utf16.count, source.length + 3)
      XCTAssertEqual(bound.utf16.count, source.length + 3, "the edits reach the document")
    }
  }

  private static func syntaxTextView(in view: NSView) -> OrgSyntaxTextView? {
    if let textView = view as? OrgSyntaxTextView { return textView }
    for subview in view.subviews {
      if let match = syntaxTextView(in: subview) { return match }
    }
    return nil
  }
}
