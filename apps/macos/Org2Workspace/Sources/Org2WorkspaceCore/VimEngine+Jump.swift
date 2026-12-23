import Foundation

/// One labeled jump target on screen, as EasyMotion and avy draw them.
struct VimJumpHint: Equatable, Sendable {
  let location: Int
  let label: String
}

/// Line-number options `:set number` and `:set relativenumber` control.
struct VimLineNumberOptions: Equatable, Sendable {
  var number: Bool
  var relativeNumber: Bool
}

extension VimEngine {
  /// Home row first, then the rows above and below, as EasyMotion orders them.
  static let jumpLabelAlphabet: [Character] = Array("asdfghjklqwertyuiopzxcvbnm")

  /// Prefix-free labels for `count` targets: single letters while they last,
  /// then two-letter labels behind the last letters of the alphabet, so
  /// typing one letter never cuts off a longer label. At most 676 labels.
  static func jumpLabels(count: Int) -> [String] {
    let alphabet = jumpLabelAlphabet.map(String.init)
    let size = alphabet.count
    guard count > 0 else { return [] }
    if count <= size { return Array(alphabet.prefix(count)) }
    var prefixes = 1
    while prefixes < size, (size - prefixes) + prefixes * size < count { prefixes += 1 }
    let singles = Array(alphabet.prefix(size - prefixes))
    var labels = singles
    for prefix in alphabet.suffix(prefixes) {
      for letter in alphabet {
        labels.append(prefix + letter)
      }
    }
    return Array(labels.prefix(count))
  }

  /// Every visible occurrence of `argument`, nearest to the cursor first.
  /// A lowercase letter also matches its uppercase form.
  func jumpTargets(for argument: VimKey) -> [Int] {
    let needle = Self.literal(argument)
    guard !needle.isEmpty, let host else { return [] }
    let text = self.text
    let visible = host.vimVisibleCharacterRange()
    let lower = max(0, min(visible.location, text.length))
    let upper = max(lower, min(visible.location + visible.length, text.length))
    let caseInsensitive = needle == needle.lowercased() && needle != needle.uppercased()
    let origin = cursor
    var targets: [Int] = []
    var location = lower
    while location < upper {
      let range = text.rangeOfComposedCharacterSequence(at: location)
      let character = text.substring(with: range)
      let matches = caseInsensitive ? character.lowercased() == needle : character == needle
      if matches, location != origin { targets.append(location) }
      location = range.location + max(1, range.length)
    }
    return targets.sorted { abs($0 - origin) < abs($1 - origin) || abs($0 - origin) == abs($1 - origin) && $0 < $1 }
  }

  /// `gs{char}`: labels every visible `{char}`; typing a label jumps there.
  func beginJump(to argument: VimKey) {
    let targets = jumpTargets(for: argument)
    guard !targets.isEmpty else {
      fail("No visible \"\(Self.literal(argument))\"")
      return
    }
    if targets.count == 1 {
      jump(to: targets[0])
      return
    }
    let labels = Self.jumpLabels(count: targets.count)
    jumpHints = zip(targets, labels).map { VimJumpHint(location: $0, label: $1) }
    jumpTyped = ""
    setMessage("Jump: type a label")
    host?.vimShowJumpHints(jumpHints, typed: jumpTyped)
  }

  /// Narrows the labels by one typed key. Esc, or a key no label starts
  /// with, cancels.
  func handleJumpKey(_ key: VimKey) -> Bool {
    guard key.count == 1, key != " " else {
      cancelJump()
      if key != "<Esc>" && key != "<C-c>" && key != "<C-[>" { host?.vimBeep() }
      return true
    }
    let typed = jumpTyped + key
    let remaining = jumpHints.filter { $0.label.hasPrefix(typed) }
    if let exact = remaining.first(where: { $0.label == typed }) {
      cancelJump()
      jump(to: exact.location)
    } else if remaining.isEmpty {
      cancelJump()
      fail("No label \"\(typed)\"")
    } else {
      jumpTyped = typed
      setMessage("Jump: type a label")
      host?.vimShowJumpHints(remaining, typed: typed)
    }
    return true
  }

  func cancelJump() {
    guard !jumpHints.isEmpty else { return }
    jumpHints = []
    jumpTyped = ""
    message = nil
    host?.vimShowJumpHints([], typed: "")
  }

  private func jump(to location: Int) {
    let origin = cursor
    pushJump(from: origin)
    if mode.isVisual {
      visualCursor = min(max(0, location), text.length)
      curswant = nil
      showVisualSelection()
    } else {
      setCursor(location)
    }
  }

  /// Applies `:set number`, `:set relativenumber`, and their `no`, `!`, and
  /// `inv` forms to `options`. Returns false for any other option.
  static func applyLineNumberSetting(_ name: String, to options: inout VimLineNumberOptions) -> Bool {
    switch name {
    case "nu", "number": options.number = true
    case "nonu", "nonumber": options.number = false
    case "nu!", "number!", "invnu", "invnumber": options.number.toggle()
    case "rnu", "relativenumber": options.relativeNumber = true
    case "nornu", "norelativenumber": options.relativeNumber = false
    case "rnu!", "relativenumber!", "invrnu", "invrelativenumber": options.relativeNumber.toggle()
    default: return false
    }
    return true
  }
}
