import Foundation

/// Soft-highlights every match of a pane's find query, so the reader can see
/// where all the matches are while WebKit's find selection (or the selected
/// chat message) marks the current one.
///
/// The script uses the CSS Custom Highlight API, so it never changes the DOM.
/// Line mapping, outline drag, copy, and live patches see the same nodes they
/// rendered. On a WebKit without the API it does nothing.
enum WorkspaceFindHighlight {
  /// Highlight registry names, also used by the injected style.
  static let matchName = "org2-find-match"
  static let currentName = "org2-find-current"
  /// Bounds the work on very large pages.
  static let maximumMatches = 5000

  /// Defines `org2FindHighlight(query, current)`. `query` is matched without
  /// regard to case, like WebKit find in these panes. Matches inside
  /// `current`, an element or `null`, get the stronger current highlight.
  /// Returns the number of matches highlighted.
  static let functionSource = """
  function org2FindHighlight(query, current) {
    const registry = (typeof CSS !== 'undefined') ? CSS.highlights : undefined;
    if (!registry || typeof Highlight === 'undefined') return 0;
    registry.delete('\(matchName)');
    registry.delete('\(currentName)');
    const raw = String(query || '');
    if (!raw.trim() || !document.body) return 0;
    const needle = raw.toLocaleLowerCase();
    if (!document.getElementById('org2-find-highlight-style')) {
      const style = document.createElement('style');
      style.id = 'org2-find-highlight-style';
      style.textContent = '::highlight(\(matchName)){background-color:rgba(255,204,0,.32);color:inherit}'
        + '::highlight(\(currentName)){background-color:rgba(255,170,0,.78);color:inherit}';
      (document.head || document.documentElement).appendChild(style);
    }
    const all = [], strong = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const parent = node.parentElement;
        if (!parent || parent.closest('script,style,noscript,template,textarea,input')) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    let node;
    while ((node = walker.nextNode()) && all.length < \(maximumMatches)) {
      const text = node.nodeValue;
      if (!text || text.length < needle.length) continue;
      const lower = text.toLocaleLowerCase();
      // Case folding that changes length would misplace the ranges.
      if (lower.length !== text.length) continue;
      const inCurrent = !!current && current.contains(node);
      let index = lower.indexOf(needle);
      while (index !== -1 && all.length < \(maximumMatches)) {
        const range = document.createRange();
        range.setStart(node, index);
        range.setEnd(node, index + needle.length);
        (inCurrent ? strong : all).push(range);
        index = lower.indexOf(needle, index + needle.length);
      }
    }
    if (all.length) registry.set('\(matchName)', new Highlight(...all));
    if (strong.length) registry.set('\(currentName)', new Highlight(...strong));
    return all.length + strong.length;
  }
  """

  /// For `callAsyncJavaScript` with a `query` argument; returns the count.
  static let applyScript = functionSource + "\nreturn org2FindHighlight(query, null);"

  /// For `evaluateJavaScript` on pages that we did not render.
  static func evaluationScript(query: String) -> String {
    let data = (try? JSONEncoder().encode([query])) ?? Data("[\"\"]".utf8)
    let argument = String(decoding: data, as: UTF8.self)
    return "(() => { \(functionSource)\nreturn org2FindHighlight(\(argument)[0], null); })()"
  }
}
