/**
 * Reading a Markdown file as Org for the document preview.
 *
 * The app renders every document through the Org pipeline. A Markdown file read
 * as Org shows its links as literal `[label](target)` text, loses its `#`
 * headings (Org comments) and turns `* item` lists into headings. This rewrites
 * the common Markdown constructs into their Org equivalents. It keeps one
 * output line per input line, so source line numbers, citations, and
 * click-to-source still point at the Markdown file.
 */

export function isMarkdownPath(filePath: string | undefined | null): boolean {
  return /\.(?:md|markdown|mdx|mkd)$/i.test(String(filePath ?? ""));
}

const FENCE = /^(\s*)(`{3,}|~{3,})\s*([^\s`]*)?.*$/;

export function markdownToOrg(input: string): string {
  const lines = input.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let fence: { marker: string; indent: string } | undefined;
  let frontMatter = lines[0]?.trim() === "---";
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (frontMatter) {
      // YAML front matter becomes Org comment lines; its closing --- ends it.
      if (index > 0 && /^(?:---|\.\.\.)\s*$/.test(line)) frontMatter = false;
      out.push(line.trim() === "" ? "#" : `# ${line}`);
      continue;
    }
    if (fence) {
      const close = FENCE.exec(line);
      if (close && close[2]!.startsWith(fence.marker[0]!) && close[2]!.length >= fence.marker.length && line.trim() === close[2]) {
        out.push(`${fence.indent}#+end_src`);
        fence = undefined;
      } else {
        out.push(line);
      }
      continue;
    }
    const open = FENCE.exec(line);
    if (open) {
      fence = { marker: open[2]!, indent: open[1] ?? "" };
      out.push(`${fence.indent}#+begin_src${open[3] ? ` ${open[3]}` : ""}`);
      continue;
    }
    out.push(convertLine(line));
  }
  return out.join("\n");
}

function convertLine(line: string): string {
  const heading = /^ {0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/.exec(line);
  if (heading) return `${"*".repeat(heading[1]!.length)} ${convertInline(heading[2]!)}`;
  if (/^ {0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/.test(line)) return "-----";
  // Org tables need + between columns in the rule under the header.
  if (/^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)+\|?\s*$/.test(line)) {
    const indent = /^\s*/.exec(line)![0];
    const cells = line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|");
    return `${indent}|${cells.map(() => "---").join("+")}|`;
  }
  // `* item` would be an Org heading; `+ item` and `- item` already are list items.
  const bullet = /^(\s*)\*(\s+)(.*)$/.exec(line);
  if (bullet) return `${bullet[1]}-${bullet[2]}${convertInline(bullet[3]!)}`;
  const quote = /^(\s*)>\s?(.*)$/.exec(line);
  if (quote) return `${quote[1]}  ${convertInline(quote[2]!)}`;
  return convertInline(line);
}

/** Rewrites inline Markdown outside code spans. */
function convertInline(text: string): string {
  const parts = text.split(/(`+[^`]*`+)/);
  return parts.map((part, index) => {
    if (index % 2 === 1) return part;
    return part
      // Images and links; a target may be wrapped in <...> and carry a "title".
      .replace(/!\[([^\]\n]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g, (_, _alt: string, target: string) => `[[${target}]]`)
      .replace(/\[([^\]\n]+)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g, (_, label: string, target: string) => `[[${target}][${label}]]`)
      .replace(/<((?:https?|mailto):[^>\s]+)>/g, (_, target: string) => `[[${target}]]`)
      .replace(/(\*\*|__)(?=\S)([^\n]*?\S)\1/g, (_, _marker: string, body: string) => `\u0001${body}\u0001`)
      .replace(/(^|[^\w*])\*(?=[^\s*])([^*\n]*?[^\s*])\*(?![\w*])/g, (_, before: string, body: string) => `${before}/${body}/`)
      .replace(/(^|[^\w])_(?=[^\s_])([^_\n]*?[^\s_])_(?!\w)/g, (_, before: string, body: string) => `${before}/${body}/`)
      .replace(/~~(?=\S)([^\n]*?\S)~~/g, (_, body: string) => `+${body}+`)
      .replace(/\u0001/g, "*");
  }).join("");
}
