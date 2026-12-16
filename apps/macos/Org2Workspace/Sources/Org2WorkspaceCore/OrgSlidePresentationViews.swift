import AppKit
import PDFKit
import SwiftUI

enum OrgSlidePresentationRole: Sendable {
  /// The full-screen slides on the display the audience sees.
  case audience
  /// Current slide, next slide, notes and timer on the speaker's display.
  case presenter
  /// The only display: slides, with the presenter layout a key press away.
  case single
}

struct OrgSlidePresentationRootView: View {
  let model: OrgSlidePresentationModel
  let role: OrgSlidePresentationRole
  let exit: @MainActor () -> Void
  let swapDisplays: (@MainActor () -> Void)?

  var body: some View {
    Group {
      switch role {
      case .audience:
        OrgSlideAudienceView(model: model, showsControls: false, exit: exit)
      case .presenter:
        OrgSlidePresenterView(model: model, exit: exit, swapDisplays: swapDisplays)
      case .single:
        if model.showsPresenterViewOnSingleDisplay {
          OrgSlidePresenterView(model: model, exit: exit, swapDisplays: nil)
        } else {
          OrgSlideAudienceView(model: model, showsControls: true, exit: exit)
        }
      }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .background(Color.black)
    .preferredColorScheme(.dark)
    .ignoresSafeArea()
  }
}

/// One PDF page drawn as vectors, scaled to fit, so slides stay sharp at any size.
struct OrgPDFPageCanvas: NSViewRepresentable {
  let page: PDFPage?
  var onClick: (@MainActor () -> Void)? = nil
  var onSecondaryClick: (@MainActor () -> Void)? = nil

  func makeNSView(context: Context) -> OrgPDFPageCanvasView {
    let view = OrgPDFPageCanvasView()
    updateNSView(view, context: context)
    return view
  }

  func updateNSView(_ view: OrgPDFPageCanvasView, context: Context) {
    view.onClick = onClick
    view.onSecondaryClick = onSecondaryClick
    if view.page !== page {
      view.page = page
      view.needsDisplay = true
    }
  }
}

final class OrgPDFPageCanvasView: NSView {
  var page: PDFPage?
  var onClick: (@MainActor () -> Void)?
  var onSecondaryClick: (@MainActor () -> Void)?

  override var isOpaque: Bool { false }

  override func draw(_ dirtyRect: NSRect) {
    guard let page, let context = NSGraphicsContext.current?.cgContext else { return }
    let pageSize = OrgSlidePresentationLayout.displaySize(of: page)
    let rect = OrgSlidePresentationLayout.fitRect(pageSize: pageSize, in: bounds)
    guard rect.width > 0 else { return }
    context.saveGState()
    context.setFillColor(NSColor.white.cgColor)
    context.fill(rect)
    context.clip(to: rect)
    context.translateBy(x: rect.minX, y: rect.minY)
    let scale = rect.width / pageSize.width
    context.scaleBy(x: scale, y: scale)
    context.interpolationQuality = .high
    page.draw(with: .mediaBox, to: context)
    context.restoreGState()
  }

  override func setFrameSize(_ newSize: NSSize) {
    super.setFrameSize(newSize)
    needsDisplay = true
  }

  override func mouseUp(with event: NSEvent) {
    if let onClick { onClick() } else { super.mouseUp(with: event) }
  }

  override func rightMouseUp(with event: NSEvent) {
    if let onSecondaryClick { onSecondaryClick() } else { super.rightMouseUp(with: event) }
  }
}

private struct OrgSlideAudienceView: View {
  let model: OrgSlidePresentationModel
  let showsControls: Bool
  let exit: @MainActor () -> Void
  @State private var controlsVisible = false
  @State private var hideControlsTask: Task<Void, Never>?

  var body: some View {
    ZStack {
      OrgPDFPageCanvas(
        page: model.isBlanked ? nil : model.currentPage,
        onClick: { model.next() },
        onSecondaryClick: { model.previous() }
      )
      .accessibilityLabel("Slide \(model.pageIndex + 1) of \(model.pageCount)")
    }
    .overlay(alignment: .bottom) {
      if showsControls, controlsVisible || !model.pendingPageNumber.isEmpty {
        OrgSlidePresentationControlBar(model: model, exit: exit)
          .padding(.bottom, 28)
          .transition(.opacity)
      }
    }
    .onContinuousHover { phase in
      guard showsControls, case .active = phase else { return }
      revealControls()
    }
    .onDisappear { hideControlsTask?.cancel() }
  }

  private func revealControls() {
    if !controlsVisible {
      withAnimation(.easeOut(duration: 0.15)) { controlsVisible = true }
    }
    hideControlsTask?.cancel()
    hideControlsTask = Task { @MainActor in
      try? await Task.sleep(nanoseconds: 2_500_000_000)
      guard !Task.isCancelled else { return }
      withAnimation(.easeIn(duration: 0.3)) { controlsVisible = false }
      NSCursor.setHiddenUntilMouseMoves(true)
    }
  }
}

/// Appears over the full-screen slide when the pointer moves.
private struct OrgSlidePresentationControlBar: View {
  let model: OrgSlidePresentationModel
  let exit: @MainActor () -> Void

  var body: some View {
    HStack(spacing: 14) {
      Button { model.previous() } label: { Image(systemName: "chevron.left") }
        .disabled(!model.canGoBack)
        .help("Previous slide (←)")
      Text(model.pendingPageNumber.isEmpty ? model.positionText : "Go to \(model.pendingPageNumber) ⏎")
        .monospacedDigit()
        .frame(minWidth: 64)
      Button { model.next() } label: { Image(systemName: "chevron.right") }
        .disabled(!model.canGoForward)
        .help("Next slide (→ or Space)")
      Divider().frame(height: 18)
      OrgSlidePresentationTimerLabel(model: model)
        .font(.system(size: 15, weight: .medium))
      Divider().frame(height: 18)
      Button { model.showsPresenterViewOnSingleDisplay = true } label: {
        Image(systemName: "rectangle.split.2x1")
      }
      .help("Show speaker notes, next slide, and timer (N)")
      Button { exit() } label: { Image(systemName: "xmark") }
        .help("End the presentation (Esc)")
    }
    .buttonStyle(.borderless)
    .font(.system(size: 15))
    .foregroundStyle(.white)
    .padding(.horizontal, 18)
    .padding(.vertical, 10)
    .background(.ultraThinMaterial, in: Capsule())
    .overlay(Capsule().stroke(Color.white.opacity(0.18)))
  }
}

private struct OrgSlidePresentationTimerLabel: View {
  let model: OrgSlidePresentationModel

  var body: some View {
    Text(model.elapsedText)
      .monospacedDigit()
      .foregroundStyle(model.isTimerRunning ? Color.white : Color.orange)
      .accessibilityLabel("Elapsed time")
  }
}

private struct OrgSlidePresentationClockLabel: View {
  let model: OrgSlidePresentationModel

  var body: some View {
    Text(model.clockNow, format: .dateTime.hour().minute())
      .monospacedDigit()
      .accessibilityLabel("Current time")
  }
}

private struct OrgSlidePresenterView: View {
  let model: OrgSlidePresentationModel
  let exit: @MainActor () -> Void
  let swapDisplays: (@MainActor () -> Void)?

  var body: some View {
    VStack(spacing: 0) {
      header
      GeometryReader { geometry in
        HStack(alignment: .top, spacing: 24) {
          VStack(alignment: .leading, spacing: 10) {
            caption(model.isBlanked ? "Current slide (audience screen is black)" : "Current slide")
            OrgPDFPageCanvas(
              page: model.currentPage,
              onClick: { model.next() },
              onSecondaryClick: { model.previous() }
            )
            .aspectRatio(slideAspectRatio, contentMode: .fit)
            .opacity(model.isBlanked ? 0.45 : 1)
            Spacer(minLength: 0)
          }
          .frame(width: max(0, geometry.size.width - 24) * 0.6, alignment: .topLeading)

          VStack(alignment: .leading, spacing: 10) {
            caption(model.nextPage == nil ? "End of slides" : "Next")
            Group {
              if let next = model.nextPage {
                OrgPDFPageCanvas(page: next, onClick: { model.next() })
              } else {
                RoundedRectangle(cornerRadius: 6).fill(Color.white.opacity(0.06))
              }
            }
            .aspectRatio(slideAspectRatio, contentMode: .fit)
            .frame(maxHeight: max(80, geometry.size.height * 0.34), alignment: .topLeading)

            caption("Speaker notes")
            notes
          }
          .frame(maxWidth: .infinity, alignment: .leading)
        }
      }
      .padding(24)
    }
    .foregroundStyle(.white)
    .background(Color(white: 0.09))
  }

  /// Width over height of the deck's pages, so each slide box hugs its slide.
  private var slideAspectRatio: CGFloat {
    guard let page = model.currentPage else { return 16.0 / 9.0 }
    let size = OrgSlidePresentationLayout.displaySize(of: page)
    return size.height > 0 ? size.width / size.height : 16.0 / 9.0
  }

  private var header: some View {
    HStack(spacing: 18) {
      OrgSlidePresentationTimerLabel(model: model)
        .font(.system(size: 34, weight: .semibold))
      Button { model.toggleTimer() } label: {
        Image(systemName: model.isTimerRunning ? "pause.fill" : "play.fill")
      }
      .help(model.isTimerRunning ? "Pause the timer (T)" : "Resume the timer (T)")
      Button { model.resetTimer() } label: { Image(systemName: "arrow.counterclockwise") }
        .help("Reset the timer (R)")

      Spacer()

      Button { model.previous() } label: { Image(systemName: "chevron.left") }
        .disabled(!model.canGoBack)
        .help("Previous slide (←)")
      Text(model.pendingPageNumber.isEmpty ? model.positionText : "Go to \(model.pendingPageNumber) ⏎")
        .font(.system(size: 20, weight: .medium))
        .monospacedDigit()
      Button { model.next() } label: { Image(systemName: "chevron.right") }
        .disabled(!model.canGoForward)
        .help("Next slide (→ or Space)")

      Spacer()

      OrgSlidePresentationClockLabel(model: model)
        .font(.system(size: 20, weight: .medium))
        .foregroundStyle(.secondary)
      Button { model.toggleBlank() } label: {
        Image(systemName: model.isBlanked ? "eye.slash.fill" : "eye")
      }
      .help(model.isBlanked ? "Show the slides again (B)" : "Black out the audience screen (B)")
      if let swapDisplays {
        Button { swapDisplays() } label: { Image(systemName: "rectangle.2.swap") }
          .help("Swap the slides and this view between displays (X)")
      } else {
        Button { model.showsPresenterViewOnSingleDisplay = false } label: {
          Image(systemName: "rectangle.inset.filled")
        }
        .help("Back to the full-screen slide (N)")
      }
      Button { exit() } label: { Image(systemName: "xmark") }
        .help("End the presentation (Esc)")
    }
    .buttonStyle(.borderless)
    .font(.system(size: 17))
    .padding(.horizontal, 24)
    .padding(.vertical, 14)
    .background(Color(white: 0.14))
  }

  private var notes: some View {
    ScrollView {
      Group {
        if let notes = model.currentNotes {
          Text(notes)
            .textSelection(.enabled)
        } else {
          Text(model.hasNotes ? "No notes for this slide." : Self.noNotesHint)
            .foregroundStyle(.secondary)
        }
      }
      .font(.system(size: model.notesFontSize))
      .lineSpacing(model.notesFontSize * 0.25)
      .frame(maxWidth: .infinity, alignment: .leading)
      .padding(.trailing, 6)
    }
    .id(model.pageIndex)
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
  }

  private static let noNotesHint =
    "This deck has no speaker notes. Add a heading with :SLIDE_ROLE: note under a slide to see its text here."

  private func caption(_ text: String) -> some View {
    Text(text.uppercased())
      .font(.system(size: 11, weight: .semibold))
      .kerning(0.8)
      .foregroundStyle(.secondary)
  }
}
