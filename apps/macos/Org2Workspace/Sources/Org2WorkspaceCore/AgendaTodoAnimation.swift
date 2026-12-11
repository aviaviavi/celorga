import Foundation
import SwiftUI

/// A short animation on an agenda row whose TODO state the user just changed.
///
/// The rendered document plays `OrgHTMLEntryEffect` animations, but the
/// agenda list is native SwiftUI and its optimistic update removes a finished
/// task from the list at once. The store records an animation here instead:
/// a row that stays (TODO -> IN_PROGRESS) plays it in place, and a row that
/// leaves (DONE, CANCELED) is shown as a non-interactive "departing" copy at
/// its old position until the animation ends. Departing rows are display-only:
/// they never join `visibleAgendaItems`, so selection, keyboard navigation,
/// and repeated `d` presses ignore them.
struct AgendaTodoAnimation: Identifiable, Equatable, Sendable {
  let id: UInt64
  /// The row as it reads after the change.
  let item: AgendaItem
  let state: OrgTodoVisualState
  /// True when the change removed the row from the agenda.
  let isDeparting: Bool
  /// Where a departing row was shown: its section, the section's position,
  /// and the visible row that followed it (nil when it was last).
  let sectionID: String
  let sectionLabel: String
  let sectionIndex: Int
  let followingItemID: AgendaItem.ID?

  /// How long the row animation runs before a departing row is removed.
  static let duration: TimeInterval = 0.9
}

/// One row of an agenda section as drawn: a live item, or a departing copy.
enum AgendaDisplayRow: Identifiable, Equatable {
  case item(AgendaItem)
  case departing(AgendaTodoAnimation)

  var id: String {
    switch self {
    case .item(let item): item.id
    case .departing(let animation): "departing\u{0}\(animation.id)\u{0}\(animation.item.id)"
    }
  }
}

/// A section as drawn, including departing rows.
struct AgendaDisplayRowSection: Identifiable, Equatable {
  let id: String
  let label: String
  let rows: [AgendaDisplayRow]
}

enum AgendaDisplayRows {
  /// Places each departing row before the row that followed it, or at the
  /// end of its section. A departing row whose section emptied keeps a
  /// section of its own at the section's old position.
  static func sections(
    _ sections: [AgendaDisplaySection],
    animations: [AgendaTodoAnimation]
  ) -> [AgendaDisplayRowSection] {
    let departing = animations.filter(\.isDeparting)
    guard !departing.isEmpty else {
      return sections.map { section in
        AgendaDisplayRowSection(id: section.id, label: section.label, rows: section.items.map { .item($0) })
      }
    }
    let liveIDs = Set(sections.flatMap { $0.items.map(\.id) })
    var result: [AgendaDisplayRowSection] = sections.map { section in
      let sectionDeparting = departing.filter { $0.sectionID == section.id && !liveIDs.contains($0.item.id) }
      guard !sectionDeparting.isEmpty else {
        return AgendaDisplayRowSection(id: section.id, label: section.label, rows: section.items.map { .item($0) })
      }
      let sectionItemIDs = Set(section.items.map(\.id))
      var rows: [AgendaDisplayRow] = []
      for item in section.items {
        for animation in sectionDeparting where animation.followingItemID == item.id {
          rows.append(.departing(animation))
        }
        rows.append(.item(item))
      }
      for animation in sectionDeparting
      where animation.followingItemID.map({ !sectionItemIDs.contains($0) }) ?? true {
        rows.append(.departing(animation))
      }
      return AgendaDisplayRowSection(id: section.id, label: section.label, rows: rows)
    }

    let sectionIDs = Set(sections.map(\.id))
    var orphanSections: [String: (label: String, index: Int, rows: [AgendaDisplayRow])] = [:]
    for animation in departing where !sectionIDs.contains(animation.sectionID) && !liveIDs.contains(animation.item.id) {
      var entry = orphanSections[animation.sectionID]
        ?? (label: animation.sectionLabel, index: animation.sectionIndex, rows: [])
      entry.rows.append(.departing(animation))
      orphanSections[animation.sectionID] = entry
    }
    for (id, entry) in orphanSections.sorted(by: { $0.value.index < $1.value.index }) {
      result.insert(
        AgendaDisplayRowSection(id: id, label: entry.label, rows: entry.rows),
        at: min(max(entry.index, 0), result.count)
      )
    }
    return result
  }
}

extension WorkspaceStore {
  /// Records the row animation for a TODO change the user made. Call it
  /// before `optimisticallyUpdateAgendaItem`, while the row is still listed.
  func beginAgendaTodoAnimation(itemID: AgendaItem.ID?, keyword: String) {
    guard let itemID else { return }
    guard let sectionIndex = agendaDisplaySections.firstIndex(where: { section in
      section.items.contains { $0.id == itemID }
    }) else { return }
    let section = agendaDisplaySections[sectionIndex]
    guard let itemIndex = section.items.firstIndex(where: { $0.id == itemID }) else { return }
    let item = section.items[itemIndex]
    let following = section.items.index(after: itemIndex) < section.items.endIndex
      ? section.items[section.items.index(after: itemIndex)].id
      : nil

    agendaTodoAnimationCounter &+= 1
    let animation = AgendaTodoAnimation(
      id: agendaTodoAnimationCounter,
      item: item.replacing(todo: keyword),
      state: OrgTodoVisualState.classify(keyword, sequences: corpusTodoSequences) ?? .open,
      isDeparting: Self.isTerminalTodoStatus(keyword),
      sectionID: section.id,
      sectionLabel: section.label,
      sectionIndex: sectionIndex,
      followingItemID: following
    )
    agendaTodoAnimations.removeAll { $0.item.id == itemID }
    agendaTodoAnimations.append(animation)

    let animationID = animation.id
    Task { @MainActor [weak self] in
      try? await Task.sleep(nanoseconds: UInt64(AgendaTodoAnimation.duration * 1_000_000_000))
      guard let self else { return }
      withAnimation(.easeOut(duration: 0.18)) {
        self.agendaTodoAnimations.removeAll { $0.id == animationID }
      }
    }
  }

  /// The in-place animation for a live agenda row, if one is playing.
  func agendaTodoAnimation(forLiveItem item: AgendaItem) -> AgendaTodoAnimation? {
    agendaTodoAnimations.last { !$0.isDeparting && $0.item.id == item.id && $0.item.todo == item.todo }
  }
}

/// The TODO pill's celebration: the pill pops, and a finished state adds a
/// ring and a burst of dots, matching the rendered document's effect.
struct AgendaTodoPillEffect: View {
  let animation: AgendaTodoAnimation
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var started = false

  var body: some View {
    ZStack {
      if !reduceMotion, animation.state != .open {
        Circle()
          .stroke(tint, lineWidth: 2)
          .frame(width: 28, height: 28)
          .scaleEffect(started ? 1.6 : 0.3)
          .opacity(started ? 0 : 0.85)
        ForEach(0..<8, id: \.self) { index in
          let angle = Double(index) / 8 * 2 * .pi
          Circle()
            .fill(tint)
            .frame(width: 5, height: 5)
            .scaleEffect(started ? 0.4 : 1)
            .offset(
              x: started ? cos(angle) * 22 : 0,
              y: started ? sin(angle) * 22 : 0
            )
            .opacity(started ? 0 : 1)
        }
      }
    }
    .allowsHitTesting(false)
    .accessibilityHidden(true)
    .onAppear {
      guard !reduceMotion else { return }
      withAnimation(.easeOut(duration: 0.56)) { started = true }
    }
  }

  private var tint: Color {
    animation.state == .canceled ? .secondary : WorkspaceDesign.themed(.done)
  }
}

/// Scales the TODO pill through the same pop as the rendered document.
struct AgendaTodoPillPop: ViewModifier {
  let animation: AgendaTodoAnimation?
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var scale: CGFloat = 1

  func body(content: Content) -> some View {
    content
      .scaleEffect(scale)
      .onAppear(perform: play)
      .onChange(of: animation?.id) { play() }
  }

  private func play() {
    guard animation != nil, !reduceMotion else { return }
    scale = 1
    withAnimation(.easeOut(duration: 0.14)) { scale = 1.28 }
    withAnimation(.spring(response: 0.32, dampingFraction: 0.45).delay(0.14)) { scale = 1 }
  }
}

/// A line drawn across a finished row's title from left to right.
struct AgendaTodoTitleSweep: View {
  let animation: AgendaTodoAnimation
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var progress: CGFloat = 0
  @State private var opacity: Double = 0.95

  var body: some View {
    if animation.state != .open, !reduceMotion {
      Rectangle()
        .fill(animation.state == .canceled ? Color.secondary : WorkspaceDesign.themed(.done))
        .frame(height: 2)
        .clipShape(RoundedRectangle(cornerRadius: 1))
        .scaleEffect(x: progress, y: 1, anchor: .leading)
        .opacity(opacity)
        .allowsHitTesting(false)
        .accessibilityHidden(true)
        .onAppear {
          withAnimation(.timingCurve(0.4, 0, 0.2, 1, duration: 0.34)) { progress = 1 }
          withAnimation(.easeOut(duration: 0.28).delay(0.5)) { opacity = 0 }
        }
    }
  }
}

/// Fades a departing row out after its celebration.
struct AgendaDepartingRowFade: ViewModifier {
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var opacity: Double = 1

  func body(content: Content) -> some View {
    content
      .opacity(opacity)
      .allowsHitTesting(false)
      .onAppear {
        withAnimation(.easeIn(duration: reduceMotion ? 0.2 : 0.28).delay(reduceMotion ? 0.3 : 0.58)) {
          opacity = 0
        }
      }
  }
}
