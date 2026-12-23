import Foundation
import SwiftUI

public struct NodeConnectionsPayload: Decodable, Sendable {
  public let root: String
  public let scannedFiles: Int
  public let neighborhood: NodeConnectionNeighborhood?
  public let mentions: [NodeUnlinkedMention]
  public let mentionsTruncated: Bool
}

public struct NodeConnectionNeighborhood: Decodable, Sendable {
  public let focus: NodeConnectionNode
  public let depth: Int
  public let truncated: Bool
  public let nodes: [NodeConnectionNode]
  public let edges: [NodeConnectionEdge]
}

public struct NodeConnectionNode: Decodable, Identifiable, Sendable {
  public let id: String
  public let label: String
  public let file: String
  public let line: Int
  public let degreeIn: Int
  public let degreeOut: Int

  public var location: WorkspaceLocation {
    connectionLocation(file: file, line: line, title: label, id: id)
  }
}

public struct NodeConnectionEdge: Decodable, Sendable {
  public let source: String
  public let target: String
  public let count: Int
}

public struct NodeMentionCandidate: Decodable, Identifiable, Sendable {
  public let id: String
  public let label: String
  public let file: String
}

public struct NodeUnlinkedMention: Decodable, Identifiable, Sendable {
  public let id: String
  public let file: String
  public let line: Int
  public let start: Int
  public let end: Int
  public let text: String
  public let context: String
  public let revision: String
  public let candidates: [NodeMentionCandidate]
  public let ambiguous: Bool

  public var location: WorkspaceLocation {
    connectionLocation(file: file, line: line, title: text, id: nil)
  }
}

public struct NodeMentionLinkPayload: Decodable, Sendable {
  public let file: String
  public let applied: Bool
  public let replacement: String
}

private func connectionLocation(file: String, line: Int, title: String, id: String?) -> WorkspaceLocation {
  .search(SearchResult(
    file: file, line: max(1, line), lineEnd: nil, heading: title, headingLine: line,
    headingLevel: nil, headingAncestry: nil, idValue: id, todo: nil, tags: [],
    snippet: title, sourceRange: nil, matchedLines: nil, date: nil
  ))
}

struct NodeConnectionsView: View {
  @Environment(WorkspaceStore.self) private var store
  @State private var payload: NodeConnectionsPayload?
  @State private var error: String?
  @State private var loading = false
  @State private var linking = false
  @State private var depth = 1
  @State private var focusID: String?
  @State private var refreshID = 0
  @State private var query = ""
  @State private var mentions: [NodeUnlinkedMention]?
  @State private var mentionsTruncated = false
  @State private var showsMentions = false

  private var selectionKey: String {
    "\(store.corpusRoot?.path ?? "")|\(store.selectedLocation?.file ?? "")|\(store.selectedLocation?.lineForEditor ?? 1)"
  }

  private var requestKey: String {
    "\(selectionKey)|\(focusID ?? "")|\(depth)|\(refreshID)|\(store.selectedEntrySource?.text.hashValue ?? 0)"
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      HStack(spacing: 8) {
        Text(payload?.neighborhood?.focus.label ?? "Graph").font(.callout.weight(.medium)).lineLimit(1)
        if let focus = payload?.neighborhood?.focus, focusID != nil {
          Button { store.select(focus.location) } label: { Label("Open source", systemImage: "doc.text") }
            .labelStyle(.iconOnly)
            .help("Open \(focus.label)")
          Button("Current note") { focusID = nil }
            .help("Return to the open note")
        }
        Spacer(minLength: 8)
        Picker("Neighborhood depth", selection: $depth) {
          Text("1 hop").tag(1)
          Text("2 hops").tag(2)
        }
        .pickerStyle(.segmented)
        .labelsHidden()
        .fixedSize()
        Button {
          refreshID += 1
        } label: { Label("Refresh connections", systemImage: "arrow.clockwise") }
          .labelStyle(.iconOnly)
          .disabled(loading || linking)
          .help("Load the graph again")
      }
      .controlSize(.small)
      if loading && payload == nil { ProgressView("Loading connections…").font(.caption) }
      if let error {
        Text(error).font(.callout).foregroundStyle(.red).textSelection(.enabled)
      }
      if let graph = payload?.neighborhood {
        graphContent(graph)
      } else if !loading {
        Text("Open a note from this corpus to see its graph.")
          .font(.callout).foregroundStyle(.secondary)
      }
    }
    .padding(.horizontal, WorkspaceDesign.contentInset)
    .padding(.vertical, 10)
    .task(id: requestKey) { await refresh() }
    .task(id: "\(requestKey)|\(showsMentions)") { await loadMentions() }
    .onChange(of: selectionKey) { _, _ in focusID = nil; query = "" }
  }

  @ViewBuilder private func graphContent(_ graph: NodeConnectionNeighborhood) -> some View {
    NodeNeighborhoodDrawing(graph: graph, select: { focusID = $0 })
      .frame(height: 300)
      .background(.quaternary.opacity(0.35), in: RoundedRectangle(cornerRadius: 12))
      .help("Click a node to explore it. Drag nodes to arrange the graph. Arrows point to linked notes.")
    if graph.nodes.count == 1 {
      Text("No linked notes yet.").font(.callout).foregroundStyle(.secondary)
    }
    if graph.truncated {
      Text("Showing the 60 newest notes. Explore a neighbor to continue.").font(.caption).foregroundStyle(.secondary)
    }
    TextField("Find a visible node", text: $query)
      .textFieldStyle(.roundedBorder)
    ForEach(graph.nodes.filter { query.isEmpty || $0.label.localizedCaseInsensitiveContains(query) }) { node in
      HStack(alignment: .top) {
        Button {
          focusID = node.id
        } label: {
          VStack(alignment: .leading, spacing: 2) {
            Text(node.label).lineLimit(2)
            Text("\(node.degreeIn) incoming · \(node.degreeOut) outgoing").font(.caption2).foregroundStyle(.secondary)
          }
        }.buttonStyle(.plain)
        Spacer()
        Button { store.select(node.location) } label: { Image(systemName: "arrow.up.right.square") }
          .help("Open \(node.label) at line \(node.line)")
          .accessibilityLabel("Open \(node.label)")
      }
    }
    Divider()
    DisclosureGroup(isExpanded: $showsMentions) {
      VStack(alignment: .leading, spacing: 10) {
        Text("Exact titles and aliases in other files. Each action links only the occurrence shown.")
          .font(.caption).foregroundStyle(.secondary)
        if let mentions {
          if mentions.isEmpty {
            Text("No unlinked mentions found.").font(.callout).foregroundStyle(.secondary)
          }
          ForEach(mentions) { mention in
            mentionRow(mention)
          }
          if mentionsTruncated {
            Text("Showing the newest mentions. Link and refresh to continue.").font(.caption).foregroundStyle(.secondary)
          }
        } else {
          ProgressView("Finding mentions…").font(.caption)
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .padding(.top, 6)
    } label: {
      Text("Unlinked mentions").font(.headline)
    }
  }

  private func mentionRow(_ mention: NodeUnlinkedMention) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      Text(mention.context).font(.callout).textSelection(.enabled)
      Button { store.select(mention.location) } label: {
        Label("\(store.relativePath(mention.file)):\(mention.line)", systemImage: "doc.text")
          .font(.caption).lineLimit(2)
      }.buttonStyle(.plain)
      if mention.ambiguous {
        Menu("Choose target for ‘\(mention.text)’…") {
          ForEach(mention.candidates) { candidate in
            Button("\(candidate.label) — \(store.relativePath(candidate.file)) [\(candidate.id)]") {
              link(mention, target: candidate.id)
            }
          }
        }
        .help("This title or alias has multiple targets; choose the intended note")
        .disabled(linking || loading)
      } else if let candidate = mention.candidates.first {
        Button("Link ‘\(mention.text)’", systemImage: "link") { link(mention, target: candidate.id) }
          .disabled(linking || loading)
      }
    }
    .padding(10)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(.quaternary.opacity(0.4), in: RoundedRectangle(cornerRadius: 8))
  }

  @MainActor private func refresh() async {
    guard let root = store.corpusRoot, let location = store.selectedLocation else {
      payload = nil
      return
    }
    let key = requestKey
    loading = true
    error = nil
    defer { if key == requestKey { loading = false } }
    do {
      let result: NodeConnectionsPayload
      if store.cli.hasSearchService {
        result = try await store.cli.nodeConnections(serviceRequest(location), corpusRoot: root)
      } else {
        result = try await store.cli.runJSON(commandArguments(root: root, location: location))
      }
      guard !Task.isCancelled, key == requestKey else { return }
      payload = result
    } catch {
      guard !Task.isCancelled, key == requestKey else { return }
      self.error = error.localizedDescription
      payload = nil
    }
  }

  /// Finding linkable mentions parses the files that name this note, so it
  /// runs only while the section is open.
  @MainActor private func loadMentions() async {
    mentions = nil
    mentionsTruncated = false
    guard showsMentions, let root = store.corpusRoot, let location = store.selectedLocation else { return }
    let key = requestKey
    do {
      let result: NodeConnectionsPayload
      if store.cli.hasSearchService {
        var request = serviceRequest(location)
        request.mentions = true
        result = try await store.cli.nodeConnections(request, corpusRoot: root)
      } else {
        result = try await store.cli.runJSON(commandArguments(root: root, location: location))
      }
      guard !Task.isCancelled, key == requestKey else { return }
      mentions = result.mentions
      mentionsTruncated = result.mentionsTruncated
    } catch {
      guard !Task.isCancelled, key == requestKey else { return }
      mentions = []
      self.error = error.localizedDescription
    }
  }

  private func serviceRequest(_ location: WorkspaceLocation) -> NodeContextServiceRequest {
    var request = NodeContextServiceRequest(depth: depth)
    if let focusID { request.id = focusID }
    else {
      request.file = location.file
      request.line = location.lineForEditor
    }
    return request
  }

  private func commandArguments(root: URL, location: WorkspaceLocation) -> [String] {
    let arguments = ["roam", "connections", "--dir", root.path, "--depth", "\(depth)", "--format", "json"]
    if let focusID { return arguments + ["--id", focusID] }
    return arguments + ["--file", location.file, "--line", "\(location.lineForEditor)"]
  }

  private func link(_ mention: NodeUnlinkedMention, target: String) {
    guard let root = store.corpusRoot?.path else { return }
    linking = true
    error = nil
    Task { @MainActor in
      defer { linking = false }
      do {
        try await store.linkConnectionMention(mention, target: target, root: root)
        refreshID += 1
      } catch {
        self.error = error.localizedDescription
      }
    }
  }
}

struct NodeNeighborhoodDrawing: View {
  let graph: NodeConnectionNeighborhood
  let select: (String) -> Void
  @State private var moved: [String: CGPoint] = [:]
  private static let outerRingCount = 10

  var body: some View {
    GeometryReader { geometry in
      let points = positions(size: geometry.size)
      // Nodes arrive nearest and newest first; label as many as fit.
      let labeled = Set(graph.nodes.prefix(Self.outerRingCount + 1).map(\.id))
      ZStack {
        Canvas { context, _ in
          for edge in graph.edges {
            guard let start = points[edge.source], let end = points[edge.target] else { continue }
            let angle = atan2(end.y - start.y, end.x - start.x)
            let tip = CGPoint(x: end.x - cos(angle) * 26, y: end.y - sin(angle) * 26)
            var path = Path()
            path.move(to: start); path.addLine(to: tip)
            path.move(to: CGPoint(x: tip.x - cos(angle - 0.5) * 9, y: tip.y - sin(angle - 0.5) * 9))
            path.addLine(to: tip)
            path.addLine(to: CGPoint(x: tip.x - cos(angle + 0.5) * 9, y: tip.y - sin(angle + 0.5) * 9))
            context.stroke(path, with: .color(.secondary.opacity(0.45)), lineWidth: 1.3)
          }
        }.allowsHitTesting(false)
        ForEach(graph.nodes) { node in
          if let point = points[node.id] {
            Button { select(node.id) } label: {
              VStack(spacing: 3) {
                Circle().fill(node.id == graph.focus.id ? Color.accentColor : Color.secondary)
                  .frame(width: node.id == graph.focus.id ? 20 : 13, height: node.id == graph.focus.id ? 20 : 13)
                if labeled.contains(node.id) {
                  Text(node.label).font(.caption2).lineLimit(2).multilineTextAlignment(.center)
                    .padding(2).background(.regularMaterial, in: RoundedRectangle(cornerRadius: 3))
                }
              }
              .frame(width: labeled.contains(node.id) ? 86 : 18)
              .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help("Explore \(node.label)")
            .accessibilityLabel("Explore \(node.label)")
            .position(point)
            .simultaneousGesture(DragGesture(minimumDistance: 5, coordinateSpace: .named("neighborhood")).onChanged { drag in
              moved[node.id] = CGPoint(x: min(max(44, drag.location.x), geometry.size.width - 44), y: min(max(28, drag.location.y), geometry.size.height - 28))
            })
          }
        }
      }
      .coordinateSpace(name: "neighborhood")
    }
    .onChange(of: graph.focus.id) { _, _ in moved = [:] }
  }

  private func positions(size: CGSize) -> [String: CGPoint] {
    var positions = moved
    let neighbors = graph.nodes.filter { $0.id != graph.focus.id }
    let centerX: CGFloat = size.width / 2
    let centerY: CGFloat = size.height / 2
    if positions[graph.focus.id] == nil { positions[graph.focus.id] = CGPoint(x: centerX, y: centerY) }
    let radiusX: CGFloat = max(20, centerX - 48)
    let radiusY: CGFloat = centerY - 35
    // The first nodes ring the edge with labels; the rest are dots inside.
    let rings = [Array(neighbors.prefix(Self.outerRingCount)), Array(neighbors.dropFirst(Self.outerRingCount))]
    for (ring, nodes) in rings.enumerated() {
      let scale: CGFloat = ring == 0 ? 1 : 0.55
      let count = Double(max(nodes.count, 1))
      for (index, node) in nodes.enumerated() where positions[node.id] == nil {
        let angle: Double = Double(index) / count * Double.pi * 2 - Double.pi / 2
        let x: CGFloat = centerX + CGFloat(cos(angle)) * radiusX * scale
        let y: CGFloat = centerY + CGFloat(sin(angle)) * radiusY * scale
        positions[node.id] = CGPoint(x: x, y: y)
      }
    }
    return positions
  }
}
