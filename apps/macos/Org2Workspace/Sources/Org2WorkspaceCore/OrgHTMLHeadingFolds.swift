import Foundation

/// Remembers which headings are folded in each rendered document, so a file
/// opens with the folds it had when you left it, in any tab and after a
/// relaunch.
///
/// A heading is identified by its title path (its own title and its parent
/// headings' titles, without TODO keywords, priorities, numbers or tags), not
/// by its line, so folds survive edits elsewhere in the file and TODO state
/// changes. Only files with folds are stored, and only the most recently
/// changed files are kept.
@MainActor
final class OrgHTMLHeadingFoldMemory {
  static let shared = OrgHTMLHeadingFoldMemory(defaults: .standard)

  static let defaultsKey = "org2.documentFoldedHeadings.v1"
  static let fileLimit = 300

  private let defaults: UserDefaults
  /// Folded heading keys by absolute file path.
  private var foldedKeysByFile: [String: [String]]
  /// Files in least to most recently changed order.
  private var recentFiles: [String]

  init(defaults: UserDefaults) {
    self.defaults = defaults
    let stored = defaults.dictionary(forKey: Self.defaultsKey)
    let files = stored?["files"] as? [String: [String]] ?? [:]
    foldedKeysByFile = files
    recentFiles = (stored?["order"] as? [String] ?? []).filter { files[$0] != nil }
  }

  func foldedKeys(for file: String) -> [String] {
    foldedKeysByFile[file] ?? []
  }

  func setHeading(_ key: String, folded: Bool, in file: String) {
    guard !key.isEmpty, !file.isEmpty else { return }
    var keys = foldedKeysByFile[file] ?? []
    if folded {
      guard !keys.contains(key) else { return }
      keys.append(key)
    } else {
      guard let index = keys.firstIndex(of: key) else { return }
      keys.remove(at: index)
    }
    recentFiles.removeAll { $0 == file }
    if keys.isEmpty {
      foldedKeysByFile.removeValue(forKey: file)
    } else {
      foldedKeysByFile[file] = keys
      recentFiles.append(file)
    }
    while recentFiles.count > Self.fileLimit {
      foldedKeysByFile.removeValue(forKey: recentFiles.removeFirst())
    }
    defaults.set(["files": foldedKeysByFile, "order": recentFiles], forKey: Self.defaultsKey)
  }
}

enum OrgHTMLHeadingFolds {
  static let messageHandlerName = "org2HeadingFold"

  /// Installs `window.__org2HeadingFoldKey` and `window.__org2ApplyHeadingFolds`
  /// and reports each user fold or unfold of a heading to the app.
  static let installationScript = """
  (() => {
    if (window.__org2HeadingFoldsInstalled) return;
    window.__org2HeadingFoldsInstalled = true;
    const decorations = '.org2-headline-number, .org2-todo, .org2-priority, .org2-comment-keyword, .org2-tags, .org2-heading-ai-action, .org2-heading-start-work, .org2-heading-mark-done, .org2-heading-work';
    const titleOf = (details) => {
      const heading = details.querySelector(':scope > summary > h1, :scope > summary > h2, :scope > summary > h3, :scope > summary > h4, :scope > summary > h5, :scope > summary > h6');
      if (!heading) return '';
      const clone = heading.cloneNode(true);
      clone.querySelectorAll(decorations).forEach((element) => element.remove());
      return (clone.textContent || '').replace(/\\s+/g, ' ').trim();
    };
    const keyOf = (details) => {
      const parts = [];
      for (let entry = details; entry; entry = entry.parentElement?.closest('details.org2-headline')) {
        parts.unshift(titleOf(entry));
      }
      return parts.join('\\u001f');
    };
    window.__org2HeadingFoldKey = keyOf;
    window.__org2ApplyHeadingFolds = (keys) => {
      if (!Array.isArray(keys) || keys.length === 0) return 0;
      const wanted = new Set(keys);
      const lastTitles = new Set(keys.map((key) => key.split('\\u001f').pop()));
      let folded = 0;
      for (const details of document.querySelectorAll('details.org2-headline[open]')) {
        if (!lastTitles.has(titleOf(details))) continue;
        if (!wanted.has(keyOf(details))) continue;
        details.open = false;
        folded += 1;
      }
      return folded;
    };
    document.addEventListener('toggle', (event) => {
      const details = event.target;
      if (!(details instanceof HTMLDetailsElement) || !details.classList.contains('org2-headline')) return;
      const key = keyOf(details);
      if (!key) return;
      window.webkit?.messageHandlers?.\(messageHandlerName)?.postMessage({ key, folded: !details.open });
    }, true);
  })();
  """

  static func applyInvocation(keys: [String]) -> String? {
    guard !keys.isEmpty,
          let data = try? JSONSerialization.data(withJSONObject: keys),
          let json = String(data: data, encoding: .utf8)
    else { return nil }
    return "window.__org2ApplyHeadingFolds?.(\(json));"
  }
}
