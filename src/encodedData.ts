// Files that hold encoded data (for example a hex-encoded screenshot a Beamer
// deck reads line by line) are not notes. Bulk passes such as
// `celorga roam db-sync --apply` leave them alone: inserting an ID drawer at
// the top moves the data their reader expects at a fixed position.

const ENCODED_LINE_PATTERNS = [
  /^[0-9A-Fa-f]{32,}$/,
  /^[A-Za-z0-9+/_-]{40,}={0,2}$/,
];

const ENCODED_SHARE_THRESHOLD = 0.9;

function isEncodedLine(line: string): boolean {
  return ENCODED_LINE_PATTERNS.some((pattern) => pattern.test(line));
}

/** Whether an Org file is essentially encoded data rather than a note. */
export function isEncodedDataOrgText(text: string): boolean {
  let encodedCharacters = 0;
  let otherCharacters = 0;
  for (const rawLine of text.replace(/\r\n/g, "\n").split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^\*+\s/.test(rawLine)) return false;
    if (isEncodedLine(line)) encodedCharacters += line.length;
    else otherCharacters += line.length;
  }
  const total = encodedCharacters + otherCharacters;
  return total > 0 && encodedCharacters / total >= ENCODED_SHARE_THRESHOLD;
}
