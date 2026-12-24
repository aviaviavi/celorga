import Foundation

/// Finds file paths with a regular expression whose cost is quadratic in the
/// length of an unbroken run of characters. Embedded base64 data puts hundreds
/// of thousands of characters in one run, which would block the caller for
/// minutes, so each run is searched separately and oversized runs are skipped.
///
/// The pattern must not match whitespace or any of `])"'`<>`. A match then
/// always lies inside one run, and results equal those of a whole-text search.
enum OrgFilePathScanner {
  /// macOS limits paths to 1,024 bytes; this leaves room for text around one.
  static let maximumRunUTF16Length = 2_048

  private static let pathStart = CharacterSet(charactersIn: "/~")
  private static let runRegex = try! NSRegularExpression(pattern: #"[^\s\]\)"'`<>]+"#)

  static func matches(of regex: NSRegularExpression, in text: String) -> [NSTextCheckingResult] {
    let nsText = text as NSString
    var matches: [NSTextCheckingResult] = []
    runRegex.enumerateMatches(
      in: text,
      range: NSRange(location: 0, length: nsText.length)
    ) { run, _, _ in
      guard let range = run?.range,
            range.length <= maximumRunUTF16Length,
            nsText.rangeOfCharacter(from: pathStart, options: [], range: range).location != NSNotFound
      else { return }
      matches += regex.matches(in: text, options: .withTransparentBounds, range: range)
    }
    return matches
  }
}
