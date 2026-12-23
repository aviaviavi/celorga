import Foundation
import SwiftUI

/// What a note is connected to, answered by the warm search worker.
public struct NodeContextPayload: Decodable, Sendable {
  public struct Focus: Decodable, Sendable {
    public let id: String?
    public let title: String
    public let file: String
    public let line: Int
    /// The title and aliases other notes were searched for.
    public let names: [String]
  }

  public let focus: Focus?
  /// Linked with the note, or about it by title, tag, or folder. Newest first.
  public let related: [NodeContextItem]
  public let relatedTotal: Int
  /// Notes that only name it in their text. Newest first.
  public let mentions: [NodeContextItem]
  public let mentionsTotal: Int
  public let backlinks: [BacklinkItem]
}

public struct NodeContextReason: Decodable, Hashable, Sendable {
  public let kind: String
  public let value: String?

  var isLink: Bool { kind == "links-here" || kind == "linked" }

  var label: String? {
    let value = value ?? ""
    switch kind {
    case "links-here": return "Links here"
    case "linked": return "Linked from this note"
    case "title": return "In its title"
    case "tag": return "Tagged \(value)"
    case "folder": return "In \(value)"
    case "topic": return "Topic"
    case "shared-tag": return "Also tagged \(value)"
    default: return nil
    }
  }
}

public struct NodeContextItem: Decodable, Identifiable, Hashable, Sendable {
  public let file: String
  public let relativePath: String
  public let title: String
  public let line: Int
  public let heading: String?
  public let todo: String?
  public let snippet: String
  public let date: String
  public let reasons: [NodeContextReason]
  public let count: Int

  public var id: String { file }

  var isLinked: Bool { reasons.contains(where: \.isLink) }

  /// Why the note is listed, in a few words.
  var reasonText: String {
    let labels = reasons.compactMap(\.label)
    if labels.isEmpty { return count == 1 ? "1 mention" : "\(count) mentions" }
    return labels.prefix(2).joined(separator: " · ")
  }

  func dateText(now: Date = Date(), calendar: Calendar = .current) -> String {
    NodeContextDate.text(date, now: now, calendar: calendar)
  }

  var location: WorkspaceLocation {
    .search(SearchResult(
      file: file, line: max(1, line), lineEnd: nil, heading: heading ?? title, headingLine: line,
      headingLevel: nil, headingAncestry: nil, idValue: nil, todo: todo, tags: [],
      snippet: snippet, sourceRange: nil, matchedLines: nil, date: nil
    ))
  }
}

enum NodeContextDate {
  /// "Today", "Yesterday", "Dec 3", or "Dec 3, 2025".
  static func text(_ raw: String, now: Date, calendar: Calendar) -> String {
    guard let date = parse(raw, calendar: calendar) else { return raw }
    return text(date, now: now, calendar: calendar)
  }

  static func text(_ date: Date, now: Date = Date(), calendar: Calendar = .current) -> String {
    if calendar.isDate(date, inSameDayAs: now) { return "Today" }
    if let yesterday = calendar.date(byAdding: .day, value: -1, to: now), calendar.isDate(date, inSameDayAs: yesterday) {
      return "Yesterday"
    }
    var style = Date.FormatStyle(calendar: calendar, timeZone: calendar.timeZone).month(.abbreviated).day()
    if calendar.component(.year, from: date) != calendar.component(.year, from: now) { style = style.year() }
    return date.formatted(style)
  }

  private static func parse(_ raw: String, calendar: Calendar) -> Date? {
    if raw.contains("T") {
      return try? Date(raw, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true))
    }
    // A plain date is a day in the reader's calendar, not midnight UTC.
    let parts = raw.split(separator: "-").compactMap { Int($0) }
    guard parts.count == 3 else { return nil }
    return calendar.date(from: DateComponents(year: parts[0], month: parts[1], day: parts[2]))
  }
}

extension WorkspaceStore {
  /// Loads the Context pane from the search worker. Returns false when the
  /// worker could not answer, so the caller can fall back to the CLI.
  func loadNodeContext(for location: WorkspaceLocation, corpusRoot: URL, generation: Int) async -> Bool {
    isLoadingBacklinks = true
    defer {
      if generation == backlinksLoadGeneration { isLoadingBacklinks = false }
    }
    let isCurrent = { [weak self] in
      guard let self else { return false }
      return !Task.isCancelled && generation == self.backlinksLoadGeneration && self.selectedLocationMatches(location)
    }
    do {
      let payload = try await cli.nodeContext(
        file: location.file,
        line: location.lineForEditor,
        id: location.idValue?.trimmingCharacters(in: .whitespacesAndNewlines),
        corpusRoot: corpusRoot
      )
      guard isCurrent() else { return true }
      if let focus = payload.focus, let id = focus.id, focus.line == location.lineForEditor {
        applyResolvedID(id, to: location)
      }
      applyNodeContext(payload, generation: generation)
      return true
    } catch {
      return !isCurrent()
    }
  }

  func applyNodeContext(_ payload: NodeContextPayload, generation: Int) {
    backlinks = BacklinksPayload(schema: "org2:backlinks:v1", id: payload.focus?.id ?? "", backlinks: payload.backlinks)
    nodeContext = payload
    nodeContextChats = []
    guard let focus = payload.focus, isNodeContextPanePresented else { return }
    let search = nodeContextChatSearchTask(file: focus.file, name: focus.names.first)
    // Chats come from their own index and never hold up the notes.
    Task { [weak self] in
      let chats = await search.value
      guard let self, generation == self.backlinksLoadGeneration, self.nodeContext != nil else { return }
      self.nodeContextChats = chats
    }
  }

  func selectNodeContextItem(_ item: NodeContextItem) {
    pendingNavigationSource = "backlink"
    select(item.location)
  }
}

struct NodeContextPane: View {
  @Environment(WorkspaceStore.self) private var store

  var body: some View {
    @Bindable var store = store
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 8) {
        Label("Context", systemImage: "sidebar.right")
          .font(.headline)
          .labelStyle(.titleAndIcon)
        if store.isLoadingBacklinks {
          WorkspaceActivityIndicator(size: .small)
        }
        Spacer(minLength: 8)
        Picker("Context view", selection: $store.nodeContextTab) {
          ForEach(NodeContextTab.allCases) { tab in
            Text(tab.title).tag(tab)
          }
        }
        .pickerStyle(.segmented)
        .labelsHidden()
        .fixedSize()
        .accessibilityLabel("Context view")
        Button {
          store.toggleNodeContextPane()
        } label: {
          Label("Hide Context", systemImage: "xmark")
        }
        .labelStyle(.iconOnly)
        .help("Hide context")
      }
      .padding(.horizontal, WorkspaceDesign.contentInset)
      .padding(.vertical, 10)

      Divider()

      ScrollView {
        switch store.nodeContextTab {
        case .overview:
          NodeContextConnections()
        case .connections:
          NodeConnectionsView()
        case .brief:
          NodeContextBrief()
        }
      }
    }
    .background(WorkspaceDesign.barBackground)
  }
}

/// Everything connected to the open note in one list, newest first.
private struct NodeContextConnections: View {
  @Environment(WorkspaceStore.self) private var store
  @State private var showsAllRelated = false
  @State private var showsAllMentions = false

  private static let collapsedRelatedCount = 8
  private static let collapsedMentionCount = 5

  var body: some View {
    @Bindable var store = store
    if let context = store.nodeContext, let focus = context.focus {
      let related = store.nodeContextLinksOnly ? context.related.filter(\.isLinked) : context.related
      LazyVStack(alignment: .leading, spacing: 0) {
        HStack {
          Text(focus.title).font(.callout.weight(.medium)).lineLimit(1)
          Spacer(minLength: 8)
          Toggle("Links only", isOn: $store.nodeContextLinksOnly)
            .toggleStyle(.checkbox)
            .font(.caption)
            .help("Hide notes that are about this but do not link with it")
        }
        .padding(.horizontal, WorkspaceDesign.contentInset)
        .padding(.top, 10)

        if related.isEmpty {
          Text(store.nodeContextLinksOnly ? "No linked notes." : "No linked or related notes.")
            .font(.callout)
            .foregroundStyle(.secondary)
            .padding(WorkspaceDesign.contentInset)
        } else {
          section(
            store.nodeContextLinksOnly ? "Linked notes" : "Related notes",
            total: store.nodeContextLinksOnly ? related.count : context.relatedTotal,
            items: related,
            collapsedCount: Self.collapsedRelatedCount,
            showsAll: $showsAllRelated
          )
        }

        if !store.nodeContextLinksOnly {
          if !store.nodeContextChats.isEmpty {
            NodeContextSectionTitle(title: "Chats", count: nil)
            ForEach(store.nodeContextChats) { chat in
              NodeContextRow(
                title: chat.title,
                date: NodeContextDate.text(chat.matchedAt),
                detail: nil,
                snippet: chat.snippet,
                systemImage: "bubble.left.and.bubble.right",
                help: "Open this chat"
              ) { store.selectAIChatSearchResult(chat) }
            }
          }
          if !context.mentions.isEmpty {
            section(
              "Mentioned in",
              total: context.mentionsTotal,
              items: context.mentions,
              collapsedCount: Self.collapsedMentionCount,
              showsAll: $showsAllMentions
            )
          }
        }
      }
      .padding(.bottom, 10)
      .onChange(of: "\(focus.file):\(focus.line)") { _, _ in
        showsAllRelated = false
        showsAllMentions = false
      }
    } else if let backlinks = store.backlinks, !backlinks.backlinks.isEmpty {
      // The search worker is unavailable; these came from the CLI.
      LazyVStack(alignment: .leading, spacing: 0) {
        NodeContextSectionTitle(title: "Linked notes", count: backlinks.backlinks.count)
        ForEach(backlinks.backlinks) { backlink in
          NodeContextRow(
            title: Org2Display.cleanInline(backlink.srcTitle),
            date: "",
            detail: "Links here",
            snippet: Org2Display.cleanInline(backlink.context),
            systemImage: "link",
            help: store.relativePath(backlink.file)
          ) { store.selectBacklink(backlink) }
        }
      }
    } else {
      Text(store.isLoadingBacklinks ? "Finding connections…" : "Open a note from this corpus to see what it is connected to.")
        .font(.callout)
        .foregroundStyle(.secondary)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(WorkspaceDesign.contentInset)
    }
  }

  @ViewBuilder
  private func section(
    _ title: String, total: Int, items: [NodeContextItem], collapsedCount: Int, showsAll: Binding<Bool>
  ) -> some View {
    NodeContextSectionTitle(title: title, count: total)
    ForEach(showsAll.wrappedValue ? items : Array(items.prefix(collapsedCount))) { item in
      NodeContextRow(
        title: item.title,
        date: item.dateText(),
        detail: item.reasonText,
        snippet: item.snippet,
        todo: item.todo,
        systemImage: item.isLinked ? "link" : "doc.text",
        help: "\(item.relativePath):\(item.line)"
      ) { store.selectNodeContextItem(item) }
      .contextMenu {
        WorkspaceLocationContextMenu(location: item.location, select: { store.selectNodeContextItem(item) }) {
          Label("Open", systemImage: "doc.text")
        }
      }
    }
    if !showsAll.wrappedValue, items.count > collapsedCount {
      Button(items.count < total ? "Show \(items.count) newest of \(total)" : "Show all \(total)") {
        showsAll.wrappedValue = true
      }
      .buttonStyle(.link)
      .font(.caption)
      .padding(.horizontal, WorkspaceDesign.contentInset)
      .padding(.vertical, 6)
    }
  }
}

private struct NodeContextSectionTitle: View {
  let title: String
  let count: Int?

  var body: some View {
    HStack(spacing: 6) {
      Text(title)
      if let count { Text("\(count)").foregroundStyle(.tertiary).monospacedDigit() }
    }
    .font(.caption.weight(.semibold))
    .foregroundStyle(.secondary)
    .accessibilityElement(children: .combine)
    .accessibilityAddTraits(.isHeader)
    .padding(.horizontal, WorkspaceDesign.contentInset)
    .padding(.top, 14)
    .padding(.bottom, 4)
  }
}

private struct NodeContextRow: View {
  let title: String
  let date: String
  let detail: String?
  let snippet: String
  var todo: String? = nil
  let systemImage: String
  let help: String
  let open: () -> Void
  @State private var isHovered = false

  var body: some View {
    Button(action: open) {
      HStack(alignment: .firstTextBaseline, spacing: 8) {
        Image(systemName: systemImage)
          .font(.caption)
          .foregroundStyle(.tertiary)
          .frame(width: 16)
        VStack(alignment: .leading, spacing: 2) {
          HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(title).font(.callout.weight(.medium)).lineLimit(1)
            Spacer(minLength: 0)
            Text(date).font(.caption).foregroundStyle(.secondary).monospacedDigit().fixedSize()
          }
          if !snippet.isEmpty {
            Text(snippet).font(.caption).foregroundStyle(.secondary).lineLimit(2)
          }
          if detail != nil || todo != nil {
            HStack(spacing: 6) {
              if let todo { Text(todo).fontWeight(.semibold).foregroundStyle(WorkspaceDesign.signalAccent) }
              if let detail { Text(detail).foregroundStyle(WorkspaceDesign.structuralAccent) }
            }
            .font(.caption2)
            .lineLimit(1)
          }
        }
        .multilineTextAlignment(.leading)
      }
      .padding(.horizontal, WorkspaceDesign.contentInset)
      .padding(.vertical, 6)
      .frame(maxWidth: .infinity, alignment: .leading)
      .contentShape(Rectangle())
      .background(isHovered ? WorkspaceDesign.controlFill : .clear)
    }
    .buttonStyle(.plain)
    .onHover { isHovered = $0 }
    .help(help)
  }
}
