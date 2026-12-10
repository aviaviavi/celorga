import Foundation

/// One entry in a "Status" / "Todo Status" menu.
struct TodoStatusMenuOption: Equatable, Sendable, Identifiable {
  let keyword: String
  let title: String
  var id: String { keyword }

  /// The built-in status this keyword maps to, if any. Custom keywords such
  /// as BLOCKED have none and are written with `todo set --keyword`.
  var builtInStatus: TodoEditStatus? { TodoStatusMenu.builtInStatus(for: keyword) }
}

/// The TODO states that status menus offer, in the corpus's cycling order.
///
/// Menus used to list a fixed TODO / In Progress / Done / Canceled set, so a
/// keyword added under Settings → TODO States (for example BLOCKED) never
/// appeared. They now follow the effective corpus sequences.
enum TodoStatusMenu {
  static let builtInOptions: [TodoStatusMenuOption] = [
    TodoStatusMenuOption(keyword: "TODO", title: "TODO"),
    TodoStatusMenuOption(keyword: "IN_PROGRESS", title: "In Progress"),
    TodoStatusMenuOption(keyword: "DONE", title: "Done"),
    TodoStatusMenuOption(keyword: "CANCELED", title: "Canceled"),
  ]

  static func options(sequences: [Org2TodoSequence]) -> [TodoStatusMenuOption] {
    var keywords: [String] = []
    for keyword in sequences.flatMap(\.keywords) {
      let trimmed = keyword.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !trimmed.isEmpty, !keywords.contains(trimmed) else { continue }
      keywords.append(trimmed)
    }
    // CANCELLED is the British spelling of CANCELED; offer only one.
    if keywords.contains("CANCELED") { keywords.removeAll { $0 == "CANCELLED" } }
    guard !keywords.isEmpty else { return builtInOptions }
    return keywords.map { keyword in
      TodoStatusMenuOption(
        keyword: keyword,
        title: builtInOptions.first { $0.keyword == keyword }?.title ?? keyword
      )
    }
  }

  static func builtInStatus(for keyword: String) -> TodoEditStatus? {
    switch keyword {
    case "TODO": .todo
    case "IN_PROGRESS": .inProgress
    case "DONE": .done
    case "CANCELED": .canceled
    default: nil
    }
  }
}
