import Foundation

/// Names a chat from its first message, instantly and without a model.
///
/// Messages are often dictated, so the first sentence can be throat-clearing.
/// The title is the most informative early sentence, preferring one that asks
/// for something, with its own wording kept so it reads as a phrase.
enum AIChatHeuristicTitle {
  static let maximumLength = 60
  private static let maximumSourceLength = 4_000
  private static let maximumSentences = 14

  static func title(from content: String) -> String {
    let context = AIChatContextPresentation(content)
    let userText = clean(context.userText)
    if contentWords(userText).isEmpty, let attached = context.contexts.first?.title {
      return finish(attached)
    }
    var best: (score: Double, text: String)?
    var position = 0
    for raw in sentences(userText) where position < maximumSentences {
      guard !contentWords(raw).isEmpty else { continue }
      let (text, isRequest) = strippingLeadIns(removingSpokenFiller(raw))
      let wordCount = Set(contentWords(text)).count
      let firstWord = text.split(separator: " ").first.map { $0.lowercased() } ?? ""
      var score = Double(min(wordCount, 6)) - 0.6 * Double(position)
      if isRequest || requestVerbs.contains(firstWord) { score += 2.5 }
      if aside.matches(raw) { score -= 4 }
      if wordCount < 2 { score -= 3 }
      position += 1
      if best == nil || score > best!.score { best = (score, text) }
    }
    return best.map { finish($0.text) } ?? ""
  }

  // MARK: - Steps

  private static func clean(_ text: String) -> String {
    var result = String(text.prefix(maximumSourceLength))
      .replacingOccurrences(of: "’", with: "'")
      .replacingOccurrences(of: "“", with: "\"")
      .replacingOccurrences(of: "”", with: "\"")
    for (pattern, replacement) in cleanup { result = pattern.replace(in: result, with: replacement) }
    return result
  }

  private static func sentences(_ text: String) -> [String] {
    // A period inside a word, as in "chess.com", does not end a sentence.
    sentenceBreak.replace(in: text, with: "\n").components(separatedBy: "\n")
  }

  private static func removingSpokenFiller(_ sentence: String) -> String {
    var result = sentence
    for pattern in spokenFiller { result = pattern.replace(in: result, with: " ") }
    return whitespace.replace(in: result, with: " ")
  }

  private static func strippingLeadIns(_ sentence: String) -> (text: String, isRequest: Bool) {
    var text = sentence.trimmingCharacters(in: edgeCharacters)
    var isRequest = false
    var changed = true
    while changed {
      changed = false
      for (patterns, marksRequest) in [(openers, false), (requestPhrases, true)] {
        for pattern in patterns {
          let next = pattern.replace(in: text, with: "").trimmingCharacters(in: edgeCharacters)
          // Keep an opener that is all the sentence says.
          guard next.count < text.count, !contentWords(next).isEmpty else { continue }
          guard pattern.matches(text) else { continue }
          text = next
          changed = true
          isRequest = isRequest || marksRequest
        }
      }
    }
    return (text, isRequest)
  }

  private static func finish(_ sentence: String) -> String {
    var text = sentence
    for range in clauseBreak.ranges(in: text) where contentWords(String(text[..<range.lowerBound])).count >= 3 {
      text = String(text[..<range.lowerBound])
      break
    }
    if text.count > maximumLength {
      let prefix = text.prefix(maximumLength + 1)
      text = String(prefix.lastIndex(of: " ").map { prefix[..<$0] } ?? prefix.prefix(maximumLength))
    }
    var words = text.split(separator: " ")
    while words.count > 2, let last = words.last,
          stopWords.contains(last.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: ",.'\""))) {
      words.removeLast()
    }
    text = words.joined(separator: " ").trimmingCharacters(in: CharacterSet(charactersIn: " ,;:-\"'("))
    return text.prefix(1).uppercased() + text.dropFirst()
  }

  private static func contentWords(_ text: String) -> [String] {
    word.ranges(in: text).compactMap { range in
      let value = text[range].lowercased()
      return value.count > 1 && !stopWords.contains(value.trimmingCharacters(in: CharacterSet(charactersIn: ".-'"))) ? value : nil
    }
  }

  // MARK: - Vocabulary

  /// A compiled, case-insensitive pattern.
  private struct Pattern: @unchecked Sendable {
    let expression: NSRegularExpression

    init(_ pattern: String, options: NSRegularExpression.Options = []) {
      expression = try! NSRegularExpression(pattern: pattern, options: options.union(.caseInsensitive))
    }

    private func fullRange(_ text: String) -> NSRange { NSRange(text.startIndex..., in: text) }

    func matches(_ text: String) -> Bool {
      expression.firstMatch(in: text, range: fullRange(text)) != nil
    }

    func ranges(in text: String) -> [Range<String.Index>] {
      expression.matches(in: text, range: fullRange(text)).compactMap { Range($0.range, in: text) }
    }

    func replace(in text: String, with template: String) -> String {
      expression.stringByReplacingMatches(in: text, range: fullRange(text), withTemplate: template)
    }
  }

  private static let edgeCharacters = CharacterSet(charactersIn: " \t#*-_`\"',;:()")
  private static let whitespace = Pattern(#"\s+"#)
  private static let word = Pattern(#"\w[\w'./@+-]*"#)
  private static let sentenceBreak = Pattern(#"[.!?]+(?=\s|$)|;\s"#)
  private static let clauseBreak = Pattern(
    #", | - | — |: |\(|\s(?=(?:because|but|so that|which|since|and then|while|if|where)\b)"#
  )
  private static let cleanup: [(Pattern, String)] = [
    // Leading @mentions address an agent; they are not the topic.
    (Pattern(#"^\s*(?:@[\w.-]+[,:]?\s+)+"#), ""),
    (Pattern(#"```.*?(?:```|$)"#, options: .dotMatchesLineSeparators), " "),
    (Pattern(#"<image[^>]*>"#), " "),
    (Pattern(#"\[\[[^\]\n]+\]\[([^\]\n]+)\]\]"#), "$1"),
    (Pattern(#"\[([^\]\n]+)\]\([^)\n]+\)"#), "$1"),
    (Pattern(#"https?://\S+"#), " ")
  ]
  private static let spokenFiller = [
    Pattern(#",?\s*\b(?:you know|i mean|um+|uh+)\b,?"#),
    Pattern(#"\b(?:like|basically|actually|really|just|kind of|sort of|maybe),? (?=\w)(?!that\b)"#)
  ]
  private static let openers = [
    #"(?:ok(?:ay)?|so|yeah|yep|yes|sure|well|um+|uh+|hey|hi|hello|alright|right|great|cool|thanks|thank you|please|also|and|but|now|actually|basically|anyway|like|you know|i mean|honestly)\b[,.!:;\s]*"#,
    #"(?:god ?damn(?: it)?|damn(?: it)?|fuck(?:ing)?|shit|ugh+|jesus)\b[,.!\s]*"#,
    #"sure,? let'?s do that to start\b[,\s]*"#,
    #"while you(?:'re| are) (?:doing|at) (?:that|it)\b[,\s]*"#,
    #"(?:i think|i guess|i feel like|it seems like|it looks like|i was wondering if|i(?:'m| am) wondering if)\b[,\s]*"#,
    #"it would be (?:good|great|nice) (?:to|if)\b\s*"#
  ].map { Pattern("^" + $0) }
  private static let requestPhrases = [
    #"(?:can|could|would|will) (?:you|we)(?: please)?(?: just)?\b\s*"#,
    #"(?:i(?:'d| would) (?:like|love)|i want|i need|we need|we should|you should|i(?:'m| am) trying|help me|let'?s|let us)(?: (?:you|us|me))?(?: to)?\b\s*"#,
    #"(?:please|go ahead and|try to|do i have|is there|are there|have you been|figure out(?: a way)?(?: to)?|give me|tell me|show me|make me)\b\s*"#
  ].map { Pattern("^" + $0) }
  /// Remarks about the message itself, or its writer's mood.
  private static let aside = Pattern(
    #"\b(?:annoyed|recording|recorded|sorry|the words here|consider the situation|the idea that i just had|keep in mind)\b"#
  )
  private static let requestVerbs: Set<String> = Set("""
    add approve build change check clean compare create debug deploy design draft evaluate explain export find fix \
    generate implement improve investigate look make merge migrate move open plan prepare process publish read rebuild \
    remove rename research review run schedule search send set ship summarize sync test update upgrade write
    """.split(whereSeparator: \.isWhitespace).map(String.init))
  private static let stopWords: Set<String> = Set("""
    a able about again all also am an and any are as at be been but by can could did do does doing for from get go going \
    had has have having he her here him his how i i'd i'll i'm i've if in into is isn't it it's its just let let's like \
    make me more my need no not now of ok on one or our out really should so some something stuff than that that's the \
    their them then there there's these they thing things this those to too up us very want was way we we're were what \
    what's when where which while who why will with would yeah yes you you're your yours
    """.split(whereSeparator: \.isWhitespace).map(String.init))
}

/// The title an agent gives a chat. While a chat still has an automatic name,
/// its prompt asks the agent to end the reply with this line; Celorga removes
/// the line and renames the chat.
enum AIChatAgentTitle {
  static let prefix = "ORG2_THREAD_TITLE:"

  static let instruction = """
  This chat still has an automatic name. End this reply with one last line, =\(prefix) TITLE=, where TITLE names the subject in 3 to 8 plain words the user would search for later (the specific thing, project, or person; no quotes, no "Help with"). Celorga removes the line and renames the chat; do not mention it.
  """

  /// Splits the title line off a finished reply. The line counts only at the
  /// very end, so quoted or explained text is left alone.
  static func extract(from reply: String) -> (reply: String, title: String?) {
    let trimmed = reply.trimmingCharacters(in: .whitespacesAndNewlines)
    let lineStart = trimmed.lastIndex(of: "\n").map { trimmed.index(after: $0) } ?? trimmed.startIndex
    let line = trimmed[lineStart...].trimmingCharacters(in: CharacterSet(charactersIn: " \t=~*"))
    guard line.hasPrefix(prefix) else { return (reply, nil) }
    let body = trimmed[..<lineStart].trimmingCharacters(in: .whitespacesAndNewlines)
    // A reply with nothing else in it is shown as it came.
    guard !body.isEmpty else { return (reply, nil) }
    let title = line.dropFirst(prefix.count).trimmingCharacters(in: CharacterSet(charactersIn: " \t\"“”=~*."))
    return (body, title.isEmpty || title == "TITLE" ? nil : title)
  }

  /// Hides the line, complete or partly written, while a reply streams.
  static func hidingLine(in text: String) -> String {
    guard let start = text.range(of: "ORG2_THREAD", options: .backwards) else { return text }
    let lineStart = text[..<start.lowerBound].lastIndex(of: "\n").map { text.index(after: $0) } ?? text.startIndex
    let lead = text[lineStart..<start.lowerBound].trimmingCharacters(in: CharacterSet(charactersIn: " \t=~*"))
    let line = text[start.lowerBound...]
    guard lead.isEmpty, !line.contains("\n"), line.hasPrefix(prefix) || prefix.hasPrefix(line) else { return text }
    return String(text[..<lineStart])
  }
}
