import type {
  BlockNode,
  DocumentNode,
  DrawerNode,
  HeadlineNode,
  InlineNode,
  KeywordLineNode,
  ListItemNode,
  ListNode,
  Node,
  ParagraphNode,
  PropertyDrawerNode,
  SrcBlockNode,
  TableNode,
} from "./ast.js";
import { isInlineDollarMath, parseInlinesFromText, parseOrgToCanonicalAst } from "./parser.js";
import { parseOrgColorBindingTarget } from "./colorBinding.js";
import { withNameAliases } from "./brandNames.js";

export type PresentationDiagnostic = {
  severity: "warning" | "error";
  code: string;
  message: string;
  line?: number;
};

export type PresentationMetadata = {
  title: string;
  subtitle?: string;
  author?: string;
  email?: string;
  date?: string;
  language?: string;
  classOptions: string[];
  theme?: string;
  colorTheme?: string;
  fontTheme?: string;
  innerTheme?: string;
  outerTheme?: string;
  latexHeaders: string[];
  frameLevel: number;
  toc: boolean;
};

export type PresentationAstElement = {
  kind: "ast";
  node: Node;
};

export type PresentationGroupElement = {
  kind: "group";
  title: InlineNode[];
  environment: "block" | "note" | "ignoreheading" | "plain";
  columnWidth?: string;
  overlay?: string;
  children: PresentationElement[];
  sourceRange?: SourceRange;
};

export type PresentationElement = PresentationAstElement | PresentationGroupElement;

export type PresentationSlide = {
  title: InlineNode[];
  elements: PresentationElement[];
  fragile: boolean;
  overlay?: string;
  options: string[];
  sourceRange?: SourceRange;
};

export type PresentationSection = {
  title: InlineNode[];
  slides: PresentationSlide[];
  sourceRange?: SourceRange;
};

export type PresentationDocument = {
  metadata: PresentationMetadata;
  sections: PresentationSection[];
  diagnostics: PresentationDiagnostic[];
};

export type BeamerRenderResult = {
  tex: string;
  presentation: PresentationDocument;
  diagnostics: PresentationDiagnostic[];
};

type SourceRange = {
  startLine: number;
  endLine: number;
};

type HeadlineProperties = Record<string, string>;

function sourceRangeOf(value: object): SourceRange | undefined {
  const range = (value as { sourceRange?: SourceRange }).sourceRange;
  if (!range || !Number.isFinite(range.startLine) || !Number.isFinite(range.endLine)) return undefined;
  return range;
}

export function inlinePlainText(nodes: InlineNode[]): string {
  return nodes
    .map((node) => {
      if (node.type === "Text") return node.value;
      if (node.type === "Emphasis") return node.content;
      if (node.type === "Link") return node.descriptionRaw || node.targetRaw;
      if (node.type === "ProgressCookie") return node.raw;
      if (node.type === "Timestamp") return node.raw;
      if (node.type === "TimestampRange") return `${node.start.raw}--${node.end.raw}`;
      if (node.type === "Target") return node.valueRaw;
      if (node.type === "Script") return node.valueRaw;
      if (node.type === "ExportSnippet") return node.valueRaw;
      return node.raw;
    })
    .join("");
}

function firstKeywordValue(doc: DocumentNode, key: string): string | undefined {
  const normalizedKey = key.toUpperCase();
  for (const node of doc.children) {
    if (node.type !== "KeywordLine") continue;
    if (node.keyRaw.trim().toUpperCase() !== normalizedKey) continue;
    const value = node.valueRaw.trim();
    if (value) return value;
  }
  return undefined;
}

function presentationKeyword(keyRaw: string, valueRaw: string): boolean {
  const key = keyRaw.trim().toUpperCase();
  const value = valueRaw.trim().toLowerCase();
  if (key === "LATEX_CLASS" && value.split(/\s+/)[0] === "beamer") return true;
  if (key === "LATEX_CLASS_OPTIONS" && /(^|[^a-z0-9_-])presentation([^a-z0-9_-]|$)/.test(value)) return true;
  if (withNameAliases(["ORG2_DOCUMENT_KIND", "ORG2_PREVIEW", "ORG2_VIEW"]).includes(key)) {
    return ["slides", "presentation", "beamer"].includes(value);
  }
  return key.startsWith("BEAMER_") || key.startsWith("SLIDE_") || key.startsWith("ORG2_SLIDE_") || key.startsWith("CELORGA_SLIDE_");
}

function presentationProperty(keyRaw: string): boolean {
  const key = keyRaw.trim().toUpperCase();
  return key.startsWith("BEAMER_") || key.startsWith("SLIDE_") || key.startsWith("ORG2_SLIDE_") || key.startsWith("CELORGA_SLIDE_");
}

function nodeDeclaresPresentation(node: Node): boolean {
  switch (node.type) {
    case "KeywordLine":
      return presentationKeyword(node.keyRaw, node.valueRaw);
    case "PropertyDrawer":
      return node.properties.some((property) => presentationProperty(property.key));
    case "Drawer":
      return node.nameRaw.trim().toUpperCase() === "PROPERTIES"
        && node.bodyRaw.split("\n").some((line) => {
          const match = /^\s*:([^:\s]+):/.exec(line);
          return Boolean(match?.[1] && presentationProperty(match[1]));
        });
    case "Block": {
      const exportBackend = node.kind === "export"
        ? node.begin.afterKeywordRaw.trim().split(/\s+/)[0]?.toLowerCase()
        : undefined;
      return exportBackend === "beamer"
        || (node.affiliatedKeywords || []).some((keyword) => presentationKeyword(keyword.keyRaw, keyword.valueRaw));
    }
    case "SrcBlock":
    case "Table":
      return (node.affiliatedKeywords || []).some((keyword) => presentationKeyword(keyword.keyRaw, keyword.valueRaw));
    case "Headline":
    case "ListItem":
      return node.children.some(nodeDeclaresPresentation);
    case "List":
      return node.items.some(nodeDeclaresPresentation);
    default:
      return false;
  }
}

export function isPresentationDocument(doc: DocumentNode): boolean {
  return doc.children.some(nodeDeclaresPresentation);
}

function keywordValues(doc: DocumentNode, ...keys: string[]): string[] {
  const normalizedKeys = new Set(keys.map((key) => key.toUpperCase()));
  return doc.children
    .filter((node): node is KeywordLineNode => node.type === "KeywordLine")
    .filter((node) => normalizedKeys.has(node.keyRaw.trim().toUpperCase()))
    .map((node) => node.valueRaw.trim())
    .filter(Boolean);
}

function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  const normalized = String(value || "").trim().toLowerCase();
  if (!normalized) return fallback;
  if (["t", "true", "yes", "on", "1"].includes(normalized)) return true;
  if (["nil", "false", "no", "off", "0"].includes(normalized)) return false;
  return fallback;
}

function parseOptions(value: string | undefined): Map<string, string> {
  const result = new Map<string, string>();
  for (const token of String(value || "").trim().split(/\s+/)) {
    const match = /^([^:\s]+):(.*)$/.exec(token);
    if (match) result.set(match[1]!.toLowerCase(), match[2] || "");
  }
  return result;
}

function parseClassOptions(raw: string | undefined): string[] {
  return String(raw || "")
    .trim()
    .replace(/^\[/, "")
    .replace(/\]$/, "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

function parseTheme(raw: string | undefined): string | undefined {
  const value = String(raw || "").trim();
  if (!value) return undefined;
  const bracket = value.indexOf("[");
  return (bracket >= 0 ? value.slice(0, bracket) : value).trim() || undefined;
}

function presentationMetadata(doc: DocumentNode): PresentationMetadata {
  const options = parseOptions(firstKeywordValue(doc, "OPTIONS"));
  const frameLevelRaw =
    firstKeywordValue(doc, "CELORGA_SLIDE_LEVEL") ||
    firstKeywordValue(doc, "ORG2_SLIDE_LEVEL") ||
    firstKeywordValue(doc, "SLIDE_LEVEL") ||
    firstKeywordValue(doc, "BEAMER_FRAME_LEVEL") ||
    options.get("h");
  const parsedFrameLevel = Number.parseInt(String(frameLevelRaw || "2"), 10);
  const frameLevel = Number.isFinite(parsedFrameLevel) && parsedFrameLevel > 0 ? parsedFrameLevel : 2;

  return {
    title: firstKeywordValue(doc, "TITLE") || "Untitled presentation",
    subtitle: firstKeywordValue(doc, "SUBTITLE"),
    author: firstKeywordValue(doc, "AUTHOR"),
    email: firstKeywordValue(doc, "EMAIL"),
    date: firstKeywordValue(doc, "DATE"),
    language: firstKeywordValue(doc, "LANGUAGE"),
    classOptions: parseClassOptions(firstKeywordValue(doc, "LATEX_CLASS_OPTIONS")),
    theme: parseTheme(firstKeywordValue(doc, "BEAMER_THEME")),
    colorTheme: parseTheme(firstKeywordValue(doc, "BEAMER_COLOR_THEME")),
    fontTheme: parseTheme(firstKeywordValue(doc, "BEAMER_FONT_THEME")),
    innerTheme: parseTheme(firstKeywordValue(doc, "BEAMER_INNER_THEME")),
    outerTheme: parseTheme(firstKeywordValue(doc, "BEAMER_OUTER_THEME")),
    latexHeaders: keywordValues(doc, "LATEX_HEADER", "BEAMER_HEADER"),
    frameLevel,
    toc: parseBoolean(options.get("toc"), false),
  };
}

function drawerProperties(drawer: DrawerNode): HeadlineProperties {
  const result: HeadlineProperties = {};
  if (drawer.nameRaw.trim().toUpperCase() !== "PROPERTIES") return result;
  for (const line of drawer.bodyRaw.split("\n")) {
    const match = /^\s*:([^:\s]+):\s*(.*?)\s*$/.exec(line);
    if (match) result[match[1]!.toUpperCase()] = match[2] || "";
  }
  return result;
}

function propertyDrawerProperties(drawer: PropertyDrawerNode): HeadlineProperties {
  const result: HeadlineProperties = {};
  for (const property of drawer.properties) {
    result[property.key.trim().toUpperCase()] = property.value.trim();
  }
  return result;
}

function splitHeadlineMetadata(headline: HeadlineNode): {
  properties: HeadlineProperties;
  body: Node[];
} {
  const properties: HeadlineProperties = {};
  const body: Node[] = [];
  for (const child of headline.children) {
    if (child.type === "PropertyDrawer") {
      Object.assign(properties, propertyDrawerProperties(child));
      continue;
    }
    if (child.type === "Drawer" && child.nameRaw.trim().toUpperCase() === "PROPERTIES") {
      Object.assign(properties, drawerProperties(child));
      continue;
    }
    body.push(child);
  }
  return { properties, body };
}

function normalizeOverlay(raw: string | undefined): string | undefined {
  const value = String(raw || "").trim();
  if (!value) return undefined;
  if ((value.startsWith("<") && value.endsWith(">")) || (value.startsWith("[") && value.endsWith("]"))) {
    return value;
  }
  return `<${value}>`;
}

function normalizeColumnWidth(raw: string | undefined): string | undefined {
  const value = String(raw || "").trim();
  if (!value) return undefined;
  if (/^(?:0(?:\.\d+)?|1(?:\.0+)?)$/.test(value)) return value;
  if (/^\d+(?:\.\d+)?%$/.test(value)) {
    const percent = Number.parseFloat(value);
    if (Number.isFinite(percent) && percent > 0 && percent <= 100) {
      return String(percent / 100);
    }
  }
  return value;
}

function groupEnvironment(
  headline: HeadlineNode,
  properties: HeadlineProperties,
  diagnostics: PresentationDiagnostic[],
): PresentationGroupElement["environment"] {
  const raw =
    properties.SLIDE_ROLE ||
    properties.SLIDE_ENV ||
    properties.BEAMER_ENV ||
    "";
  const normalized = raw.trim().toLowerCase();
  if (normalized === "note" || headline.tags?.some((tag) => tag.toLowerCase() === "b_note")) return "note";
  if (normalized === "ignoreheading") return "ignoreheading";
  if (!normalized || normalized === "block") return "block";
  if (normalized === "plain") return "plain";
  diagnostics.push({
    severity: "warning",
    code: "unsupported-slide-environment",
    message: `Unsupported slide environment "${raw}"; rendering it as a block.`,
    line: sourceRangeOf(headline)?.startLine,
  });
  return "block";
}

function compileElements(nodes: Node[], diagnostics: PresentationDiagnostic[]): PresentationElement[] {
  return nodes.map((node): PresentationElement => {
    if (node.type !== "Headline") return { kind: "ast", node };
    const { properties, body } = splitHeadlineMetadata(node);
    return {
      kind: "group",
      title: node.title,
      environment: groupEnvironment(node, properties, diagnostics),
      columnWidth: normalizeColumnWidth(properties.SLIDE_COLUMN || properties.BEAMER_COL),
      overlay: normalizeOverlay(properties.SLIDE_REVEAL || properties.BEAMER_ACT),
      children: compileElements(body, diagnostics),
      sourceRange: sourceRangeOf(node),
    };
  });
}

function nodeNeedsFragile(node: Node): boolean {
  if (node.type === "SrcBlock") return true;
  if (node.type === "Block" && (node.kind === "example" || node.kind === "verse")) return true;
  if (node.type === "Headline") return node.children.some(nodeNeedsFragile);
  if (node.type === "List") return node.items.some((item) => item.children.some(nodeNeedsFragile));
  if (node.type === "ListItem") return node.children.some(nodeNeedsFragile);
  return false;
}

function elementsNeedFragile(elements: PresentationElement[]): boolean {
  return elements.some((element) =>
    element.kind === "group" ? elementsNeedFragile(element.children) : nodeNeedsFragile(element.node),
  );
}

function compileSlide(headline: HeadlineNode, diagnostics: PresentationDiagnostic[]): PresentationSlide {
  const { properties, body } = splitHeadlineMetadata(headline);
  const elements = compileElements(body, diagnostics);
  const options = String(properties.BEAMER_OPT || properties.SLIDE_OPTIONS || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  return {
    title: headline.title,
    elements,
    fragile: elementsNeedFragile(elements),
    overlay: normalizeOverlay(properties.BEAMER_ACT || properties.SLIDE_REVEAL),
    options,
    sourceRange: sourceRangeOf(headline),
  };
}

// Org drops headlines tagged with an exclude tag (=noexport= unless
// #+EXCLUDE_TAGS: says otherwise) and COMMENT headlines, with their subtrees.
function presentationExcludeTags(doc: DocumentNode): Set<string> {
  const values = keywordValues(doc, "EXCLUDE_TAGS");
  const tags = values.flatMap((value) => value.split(/[\s:]+/)).filter(Boolean);
  return new Set(tags.length > 0 ? tags : ["noexport"]);
}

function pruneExcludedHeadlines(nodes: Node[], excludeTags: Set<string>): Node[] {
  const result: Node[] = [];
  for (const node of nodes) {
    if (node.type !== "Headline") {
      result.push(node);
      continue;
    }
    if (node.commented || (node.tags ?? []).some((tag) => excludeTags.has(tag))) continue;
    result.push({ ...node, children: pruneExcludedHeadlines(node.children, excludeTags) });
  }
  return result;
}

function hasExportableBody(nodes: Node[]): boolean {
  return nodes.some((node) => {
    if (node.type === "Headline" || node.type === "Planning" || node.type === "Clock") return false;
    if (node.type === "CommentLine" || node.type === "PropertyDrawer" || node.type === "Drawer") return false;
    if (node.type === "KeywordLine" || node.type === "DirectiveLine") return false;
    if (node.type === "Text") return node.value.trim().length > 0;
    if (node.type === "Paragraph") return inlinePlainText(node.children).trim().length > 0;
    return true;
  });
}

function collectFrameHeadlines(nodes: Node[], frameLevel: number): HeadlineNode[] {
  const result: HeadlineNode[] = [];
  for (const node of nodes) {
    if (node.type !== "Headline") continue;
    if (node.level === frameLevel) result.push(node);
    else if (node.level < frameLevel) result.push(...collectFrameHeadlines(node.children, frameLevel));
  }
  return result;
}

export function compilePresentation(sourceDocument: DocumentNode): PresentationDocument {
  const metadata = presentationMetadata(sourceDocument);
  const doc: DocumentNode = {
    ...sourceDocument,
    children: pruneExcludedHeadlines(sourceDocument.children, presentationExcludeTags(sourceDocument)),
  };
  const diagnostics: PresentationDiagnostic[] = [];
  const sections: PresentationSection[] = [];
  const sectionLevel = Math.max(1, metadata.frameLevel - 1);
  const topHeadlines = doc.children.filter((node): node is HeadlineNode => node.type === "Headline");

  if (metadata.frameLevel === 1) {
    sections.push({
      title: [],
      slides: topHeadlines
        .filter((headline) => headline.level === 1)
        .map((headline) => compileSlide(headline, diagnostics)),
    });
  } else {
    for (const headline of topHeadlines) {
      if (headline.level !== sectionLevel) continue;
      const slides = collectFrameHeadlines(headline.children, metadata.frameLevel)
        .map((frame) => compileSlide(frame, diagnostics));
      const sectionTitle = inlinePlainText(headline.title).trim() || "(untitled)";
      const line = sourceRangeOf(headline)?.startLine;
      if (hasExportableBody(splitHeadlineMetadata(headline).body)) {
        diagnostics.push({
          severity: "warning",
          code: "section-body-dropped",
          message: slides.length === 0
            ? `Section "${sectionTitle}" has no level-${metadata.frameLevel} slide headlines, so its body is not exported. Put the text under a level-${metadata.frameLevel} heading, or tag the section :noexport:.`
            : `Text directly under section "${sectionTitle}" is not exported. Move it under a level-${metadata.frameLevel} slide heading.`,
          ...(line ? { line } : {}),
        });
      } else if (slides.length === 0) {
        diagnostics.push({
          severity: "warning",
          code: "empty-section",
          message: `Section "${sectionTitle}" has no level-${metadata.frameLevel} slide headlines and exports as an empty section.`,
          ...(line ? { line } : {}),
        });
      }
      sections.push({
        title: headline.title,
        slides,
        sourceRange: sourceRangeOf(headline),
      });
    }

    const unsectionedFrames = collectFrameHeadlines(
      doc.children.filter((node) => node.type !== "Headline" || node.level !== sectionLevel),
      metadata.frameLevel,
    );
    if (unsectionedFrames.length > 0) {
      sections.unshift({
        title: [],
        slides: unsectionedFrames.map((frame) => compileSlide(frame, diagnostics)),
      });
    }
  }

  if (sections.every((section) => section.slides.length === 0)) {
    diagnostics.push({
      severity: "error",
      code: "no-slides",
      message: `No level-${metadata.frameLevel} slide headlines were found.`,
    });
  }

  return { metadata, sections, diagnostics };
}

const latexUnicodeReplacements: Record<string, string> = {
  "←": "\\ensuremath{\\leftarrow}",
  "→": "\\ensuremath{\\rightarrow}",
  "↔": "\\ensuremath{\\leftrightarrow}",
  "↑": "\\ensuremath{\\uparrow}",
  "↓": "\\ensuremath{\\downarrow}",
  "↖": "\\ensuremath{\\nwarrow}",
  "↗": "\\ensuremath{\\nearrow}",
  "↘": "\\ensuremath{\\searrow}",
  "↙": "\\ensuremath{\\swarrow}",
  "⇐": "\\ensuremath{\\Leftarrow}",
  "⇒": "\\ensuremath{\\Rightarrow}",
  "⇔": "\\ensuremath{\\Leftrightarrow}",
  "≤": "\\ensuremath{\\leq}",
  "≥": "\\ensuremath{\\geq}",
  "≠": "\\ensuremath{\\neq}",
  "≈": "\\ensuremath{\\approx}",
  "±": "\\ensuremath{\\pm}",
  "×": "\\ensuremath{\\times}",
  "÷": "\\ensuremath{\\div}",
  "∞": "\\ensuremath{\\infty}",
  "∅": "\\ensuremath{\\varnothing}",
  "∈": "\\ensuremath{\\in}",
  "∉": "\\ensuremath{\\notin}",
  "✓": "\\ensuremath{\\checkmark}",
  "✔": "\\ensuremath{\\checkmark}",
  "✗": "\\ensuremath{\\times}",
  "✘": "\\ensuremath{\\times}",
  "•": "\\textbullet{}",
  "…": "\\ldots{}",
  "–": "\\textendash{}",
  "—": "\\textemdash{}",
  "−": "\\ensuremath{-}",
};

function replaceLatexUnicode(value: string): string {
  return Array.from(value)
    .map((character) => latexUnicodeReplacements[character] || character)
    .join("");
}

function escapeLatexText(value: string): string {
  const specialCharacterReplacements: Record<string, string> = {
    "\\": "\\textbackslash{}",
    "{": "\\{",
    "}": "\\}",
    "$": "\\$",
    "&": "\\&",
    "#": "\\#",
    "_": "\\_",
    "%": "\\%",
    "~": "\\textasciitilde{}",
    "^": "\\textasciicircum{}",
  };
  return Array.from(value)
    .map((character) =>
      latexUnicodeReplacements[character] ||
      specialCharacterReplacements[character] ||
      character,
    )
    .join("");
}

function renderText(value: string): string {
  // Pass math through, but only $...$ spans that meet Org's border rules, so
  // prose such as "$38,000 to $25,000" keeps its dollar signs.
  const mathPattern = /\$[^$\n]+\$|\\\([^]*?\\\)|\\\[[^]*?\\\]/g;
  let rendered = "";
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = mathPattern.exec(value))) {
    const part = match[0];
    const end = match.index + part.length;
    if (part.startsWith("$") && !isInlineDollarMath(value, match.index, part.slice(1, -1), end)) {
      mathPattern.lastIndex = match.index + 1;
      continue;
    }
    rendered += escapeLatexText(value.slice(last, match.index)) + replaceLatexUnicode(part);
    last = end;
  }
  return rendered + escapeLatexText(value.slice(last));
}

function escapeLatexUrl(value: string): string {
  return value
    .replace(/\\/g, "/")
    .replace(/%/g, "\\%")
    .replace(/#/g, "\\#")
    .replace(/\{/g, "\\{")
    .replace(/\}/g, "\\}");
}

function renderInline(node: InlineNode): string {
  if (node.type === "Text") return renderText(node.value);
  if (node.type === "Timestamp") return renderText(node.raw);
  if (node.type === "TimestampRange") return `${renderText(node.start.raw)}--${renderText(node.end.raw)}`;
  if (node.type === "ProgressCookie") return renderText(node.raw);
  if (node.type === "Entity") return replaceLatexUnicode(node.raw);
  if (node.type === "LatexFragment") return replaceLatexUnicode(node.raw);
  if (node.type === "ExportSnippet") {
    return node.backendRaw.toLowerCase() === "latex" ? replaceLatexUnicode(node.valueRaw) : "";
  }
  if (node.type === "LineBreak") return "\\\\";
  if (node.type === "Script") {
    const body = renderText(node.valueRaw);
    return node.kind === "subscript" ? `\\textsubscript{${body}}` : `\\textsuperscript{${body}}`;
  }
  if (node.type === "FootnoteReference") {
    if (node.definitionRaw !== undefined) return `\\footnote{${renderText(node.definitionRaw)}}`;
    return `\\textsuperscript{${renderText(node.labelRaw || "fn")}}`;
  }
  if (node.type === "Citation") return renderText(node.raw);
  if (node.type === "Target") return `\\hypertarget{${escapeLatexUrl(node.valueRaw)}}{}`;
  if (node.type === "Emphasis") {
    const body = node.kind === "code" || node.kind === "verbatim"
      ? escapeLatexText(node.content)
      : renderText(node.content);
    if (node.kind === "bold") return `\\textbf{${body}}`;
    if (node.kind === "italic") return `\\emph{${body}}`;
    if (node.kind === "underline") return `\\uline{${body}}`;
    if (node.kind === "strike") return `\\sout{${body}}`;
    return `\\texttt{${body}}`;
  }

  const colorBinding = node.descriptionRaw !== undefined
    ? parseOrgColorBindingTarget(node.targetRaw)
    : null;
  if (colorBinding) {
    let body = renderText(node.descriptionRaw || "");
    if (colorBinding.foreground) {
      body = `\\textcolor[HTML]{${colorBinding.foreground.hex.toUpperCase()}}{${body}}`;
    }
    if (colorBinding.background) {
      body = `\\colorbox[HTML]{${colorBinding.background.hex.toUpperCase()}}{${body}}`;
    }
    return body;
  }

  const target = node.targetRaw.replace(/^file:/i, "");
  const url = escapeLatexUrl(target);
  if (node.descriptionRaw !== undefined) {
    return `\\href{${url}}{${renderInlines(parseInlinesFromText(node.descriptionRaw))}}`;
  }
  if (/^(?:https?|mailto):/i.test(target)) return `\\url{${url}}`;
  return `\\path{${escapeLatexUrl(target)}}`;
}

function renderInlines(nodes: InlineNode[]): string {
  return nodes.map(renderInline).join("");
}

function isImageTarget(targetRaw: string): boolean {
  const withoutQuery = targetRaw.replace(/^file:/i, "").split(/[?#]/, 1)[0] || "";
  return /\.(?:png|jpe?g|gif|svg|pdf|webp)$/i.test(withoutQuery);
}

function imageOnlyLink(paragraph: ParagraphNode): InlineNode & { type: "Link" } | null {
  const meaningful = paragraph.children.filter((node) => node.type !== "Text" || node.value.trim().length > 0);
  if (meaningful.length !== 1 || meaningful[0]?.type !== "Link") return null;
  return isImageTarget(meaningful[0].targetRaw) ? meaningful[0] : null;
}

function parseLatexImageOptions(raw: string | undefined): string {
  const value = String(raw || "").trim();
  const options: string[] = [];
  for (const key of ["width", "height", "scale"]) {
    const match = new RegExp(`(?:^|\\s):${key}\\s+([^\\s]+)`, "i").exec(value);
    if (match) options.push(`${key}=${match[1]}`);
  }
  return options.length > 0 ? options.join(",") : "width=.9\\linewidth";
}

function renderParagraph(node: ParagraphNode, latexAttributes?: string): string {
  const imageLink = imageOnlyLink(node);
  if (imageLink) {
    const target = imageLink.targetRaw.replace(/^file:/i, "");
    const options = parseLatexImageOptions(latexAttributes);
    return [
      "\\begin{center}",
      `\\includegraphics[${options}]{\\detokenize{${target}}}`,
      "\\end{center}",
    ].join("\n");
  }
  return renderInlines(node.children);
}

function renderListItem(item: ListItemNode): string {
  const checkbox = item.checkbox === "checked"
    ? "[x] "
    : item.checkbox === "unchecked"
      ? "[ ] "
      : item.checkbox === "indeterminate"
        ? "[-] "
        : "";
  const body = renderAstNodes(item.children).trim();
  if (item.descriptionTag) {
    return `\\item[${renderInlines(item.descriptionTag)}] ${escapeLatexText(checkbox)}${body}`;
  }
  const ordinal = item.ordinal !== undefined ? `[${item.ordinal}.]` : "";
  const counter = item.counter !== undefined ? `\\setcounter{enumi}{${Math.max(0, item.counter - 1)}}\n` : "";
  return `${counter}\\item${ordinal} ${escapeLatexText(checkbox)}${body}`;
}

function renderList(node: ListNode): string {
  const environment = node.items.length > 0 && node.items.every((item) => item.descriptionTag)
    ? "description"
    : node.ordered
      ? "enumerate"
      : "itemize";
  return [
    `\\begin{${environment}}`,
    ...node.items.map(renderListItem),
    `\\end{${environment}}`,
  ].join("\n");
}

// Short tables keep natural-width =l= columns. When the cells add up to more
// than fits on a slide, the table becomes a full-width =tabularx=: short
// columns stay =l= and long ones become wrapping =X= columns, so long text
// stays on the slide. =#+ATTR_LATEX: :align SPEC= overrides the column spec
// of a plain =tabular=, as in Org. A deck whose header redefines =\tabular=
// (to restyle every table) keeps plain =tabular= for wide tables too, so its
// styling still applies.
const TABLE_NATURAL_WIDTH_CHARACTERS = 60;
const TABLE_SHORT_COLUMN_CHARACTERS = 16;

type TableLayout = { environment: "tabular" | "tabularx"; spec: string };

// Set while a deck renders: its header redefines =\tabular=.
let headerRedefinesTabular = false;

export function latexHeadersRedefineTabular(headers: readonly string[]): boolean {
  return headers.some((header) =>
    /\\(?:renewcommand|providecommand|newcommand|DeclareRobustCommand|def|gdef|edef|xdef|let)\s*\*?\s*\{?\s*\\tabular(?![A-Za-z@*])/.test(header)
    || /\\renewenvironment\s*\*?\s*\{\s*tabular\s*\}/.test(header),
  );
}

function tableLayout(rows: Array<{ cells: string[] }>, columnCount: number, latexAttributes?: string): TableLayout {
  const align = /(?:^|\s):align\s+(.+?)(?=\s+:[A-Za-z-]+(?:\s|$)|\s*$)/i.exec(String(latexAttributes || ""))?.[1];
  if (align) return { environment: "tabular", spec: align };
  if (headerRedefinesTabular) return { environment: "tabular", spec: "l".repeat(columnCount) };
  const widths = Array.from({ length: columnCount }, (_, index) =>
    Math.max(1, ...rows.map((row) => (row.cells[index] || "").trim().length)),
  );
  const total = widths.reduce((sum, width) => sum + width, 0);
  if (total <= TABLE_NATURAL_WIDTH_CHARACTERS) return { environment: "tabular", spec: "l".repeat(columnCount) };
  const longest = Math.max(...widths);
  const spec = widths
    .map((width) =>
      width > TABLE_SHORT_COLUMN_CHARACTERS || width === longest ? ">{\\raggedright\\arraybackslash}X" : "l",
    )
    .join("");
  return { environment: "tabularx", spec };
}

function tableLatexAttributes(node: TableNode): string | undefined {
  const keyword = (node.affiliatedKeywords ?? []).find((candidate) => candidate.keyRaw.trim().toUpperCase() === "ATTR_LATEX");
  return keyword?.valueRaw.trim();
}

function renderTable(node: TableNode, latexAttributes?: string): string {
  const rows = node.rows.filter((row) => row.type === "TableRow");
  const columnCount = Math.max(1, ...rows.map((row) => row.cells.length));
  const layout = tableLayout(rows, columnCount, tableLatexAttributes(node) ?? latexAttributes);
  const renderedRows: string[] = [];
  for (const row of node.rows) {
    if (row.type === "TableHline") {
      renderedRows.push("\\hline");
      continue;
    }
    const cells = Array.from({ length: columnCount }, (_, index) => {
      const contents = row.contents?.[index] ?? parseInlinesFromText(row.cells[index] || "");
      return renderInlines(contents);
    });
    renderedRows.push(`${cells.join(" & ")}\\\\[0pt]`);
  }
  return [
    "\\begin{center}",
    layout.environment === "tabularx"
      ? `\\begin{tabularx}{\\linewidth}{${layout.spec}}`
      : `\\begin{tabular}{${layout.spec}}`,
    ...renderedRows,
    `\\end{${layout.environment}}`,
    "\\end{center}",
  ].join("\n");
}

function stripCommonIndent(value: string): string {
  const lines = value.replace(/\r\n/g, "\n").split("\n");
  const indents = lines
    .filter((line) => line.trim().length > 0)
    .map((line) => /^ */.exec(line)?.[0].length || 0);
  const commonIndent = indents.length > 0 ? Math.min(...indents) : 0;
  return lines.map((line) => line.slice(Math.min(commonIndent, line.length))).join("\n").replace(/\n+$/, "");
}

function renderLiteralBlock(value: string): string {
  const body = stripCommonIndent(value);
  const mappedCharacters = Array.from(new Set(Array.from(body)))
    .filter((character) => Boolean(latexUnicodeReplacements[character]));
  if (mappedCharacters.length === 0) {
    return `\\begin{verbatim}\n${body}\n\\end{verbatim}`;
  }

  const literate = mappedCharacters
    .map((character) => `{${character}}{{${latexUnicodeReplacements[character]}}}1`)
    .join("");
  return [
    `\\begin{lstlisting}[basicstyle=\\ttfamily,columns=fullflexible,keepspaces=true,showstringspaces=false,literate=${literate}]`,
    body,
    "\\end{lstlisting}",
  ].join("\n");
}

function renderSourceBlock(node: SrcBlockNode): string {
  return renderLiteralBlock(node.bodyRaw);
}

function renderBlock(node: BlockNode): string {
  if (node.kind === "comment") return "";
  if (node.kind === "export") {
    const backend = node.begin.afterKeywordRaw.trim().toLowerCase();
    return backend === "beamer" || backend === "latex" ? node.bodyRaw.trim() : "";
  }
  if (node.kind === "example" || node.kind === "verse") {
    return renderLiteralBlock(node.bodyRaw);
  }
  const innerDoc = parseOrgToCanonicalAst(node.bodyRaw);
  const body = renderAstNodes(innerDoc.children).trim();
  const environment = node.kind === "quote" ? "quote" : node.kind === "center" ? "center" : undefined;
  if (!environment) return body;
  return `\\begin{${environment}}\n${body}\n\\end{${environment}}`;
}

function renderKeyword(node: KeywordLineNode): string {
  const key = node.keyRaw.trim().toUpperCase();
  if (key === "LATEX" || key === "BEAMER") return node.valueRaw.trim();
  return "";
}

function renderAstNode(node: Node, latexAttributes?: string): string {
  if (node.type === "Paragraph") return renderParagraph(node, latexAttributes);
  if (node.type === "List") return renderList(node);
  if (node.type === "ListItem") return renderListItem(node);
  if (node.type === "SrcBlock") return renderSourceBlock(node);
  if (node.type === "Block") return renderBlock(node);
  if (node.type === "DynamicBlock") {
    return renderAstNodes(parseOrgToCanonicalAst(node.bodyRaw).children);
  }
  if (node.type === "FixedWidth") {
    return renderLiteralBlock(node.lines.map((line) => line.valueRaw).join("\n"));
  }
  if (node.type === "HorizontalRule") return "\\noindent\\rule{\\linewidth}{0.4pt}";
  if (node.type === "LatexEnvironment") {
    return [node.beginRaw, node.bodyRaw.replace(/\n$/, ""), node.endRaw].filter(Boolean).join("\n");
  }
  if (node.type === "DiarySexp") return renderLiteralBlock(node.raw);
  if (node.type === "FootnoteDefinition") {
    return `\\hypertarget{fn-${escapeLatexUrl(node.labelRaw)}}{}\\textsuperscript{${escapeLatexText(node.labelRaw)}} ${renderInlines(node.children)}`;
  }
  if (node.type === "Table") return renderTable(node, latexAttributes);
  if (node.type === "KeywordLine") return renderKeyword(node);
  if (node.type === "Text") return renderText(node.value);
  if (node.type === "Headline") return renderAstNodes(node.children);
  return "";
}

function renderAstNodes(nodes: Node[]): string {
  const rendered: string[] = [];
  let latexAttributes: string | undefined;
  let suppressNextResult = false;

  for (const node of nodes) {
    if (node.type === "KeywordLine") {
      const key = node.keyRaw.trim().toUpperCase();
      if (key === "ATTR_LATEX") {
        latexAttributes = node.valueRaw.trim();
        continue;
      }
      if (key === "RESULTS") {
        suppressNextResult = true;
        continue;
      }
    }

    if (suppressNextResult && node.type === "Paragraph" && imageOnlyLink(node)) {
      suppressNextResult = false;
      latexAttributes = undefined;
      continue;
    }
    suppressNextResult = false;

    const value = renderAstNode(node, latexAttributes).trim();
    latexAttributes = undefined;
    if (value) rendered.push(value);
  }
  return rendered.join("\n\n");
}

function renderGroup(
  group: PresentationGroupElement,
  diagnostics: PresentationDiagnostic[],
  hideHeading = false,
): string {
  if (group.environment === "note") {
    const noteBody = renderPresentationElements(group.children, diagnostics).trim();
    const title = renderInlines(group.title);
    const body = [title, noteBody].filter(Boolean).join("\n\n");
    return `\\note{${body}}`;
  }

  if (group.environment === "ignoreheading") {
    return renderPresentationElements(group.children, diagnostics, true);
  }

  const body = renderPresentationElements(group.children, diagnostics).trim();
  if (group.environment === "plain" || hideHeading) return body;
  const overlay = group.overlay || "";
  return `\\begin{block}${overlay}{${renderInlines(group.title)}}\n${body}\n\\end{block}`;
}

function renderPresentationElements(
  elements: PresentationElement[],
  diagnostics: PresentationDiagnostic[],
  hideGroupHeadings = false,
): string {
  const rendered: string[] = [];
  let index = 0;

  while (index < elements.length) {
    const element = elements[index]!;
    if (element.kind === "ast") {
      const nodes: Node[] = [];
      while (index < elements.length) {
        const candidate = elements[index]!;
        if (candidate.kind !== "ast") break;
        nodes.push(candidate.node);
        index += 1;
      }
      const value = renderAstNodes(nodes).trim();
      if (value) rendered.push(value);
      continue;
    }

    if (element.kind === "group" && element.columnWidth) {
      const columns: PresentationGroupElement[] = [];
      while (index < elements.length) {
        const candidate = elements[index]!;
        if (candidate.kind !== "group" || !candidate.columnWidth) break;
        columns.push(candidate);
        index += 1;
      }
      rendered.push([
        "\\begin{columns}",
        ...columns.flatMap((column) => [
          `\\begin{column}{${column.columnWidth}\\columnwidth}`,
          renderGroup(column, diagnostics, hideGroupHeadings),
          "\\end{column}",
        ]),
        "\\end{columns}",
      ].join("\n"));
      continue;
    }

    rendered.push(renderGroup(element, diagnostics, hideGroupHeadings));
    index += 1;
  }

  return rendered.filter(Boolean).join("\n\n");
}

function slugify(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "slide";
}

function renderSlide(
  slide: PresentationSlide,
  diagnostics: PresentationDiagnostic[],
  index: number,
): string {
  const title = renderInlines(slide.title);
  const label = `org2:${index + 1}-${slugify(inlinePlainText(slide.title))}`;
  const options = [`label={${label}}`, ...slide.options];
  if (slide.fragile && !options.some((option) => option.toLowerCase() === "fragile")) options.push("fragile");
  const optionText = options.length > 0 ? `[${options.join(",")}]` : "";
  const overlay = slide.overlay || "";
  const body = renderPresentationElements(slide.elements, diagnostics).trim();
  const sourceLine = slide.sourceRange?.startLine;
  const sourceMarker = sourceLine
    ? `\\makebox[0pt][l]{\\href{org2-source-line://${sourceLine}}{\\phantom{\\rule{1pt}{1pt}}}}`
    : "";
  return `\\begin{frame}${overlay}${optionText}{${title}}\n${sourceMarker}\n${body}\n\\end{frame}`;
}

export type PresentationSpeakerNote = {
  /** Source line of the slide headline, the same line its pages carry as an org2-source-line link. */
  line: number;
  title: string;
  notes: string;
};

function plainListItem(item: ListItemNode, marker: string, indent: string): string[] {
  const tag = item.descriptionTag ? `${inlinePlainText(item.descriptionTag).trim()}: ` : "";
  const lines = plainTextLines(item.children, `${indent}  `);
  const first = (lines.shift() ?? "").trimStart();
  return [`${indent}${marker} ${tag}${first}`.trimEnd(), ...lines];
}

function plainTextLines(nodes: Node[], indent = ""): string[] {
  const lines: string[] = [];
  const literal = (raw: string) => {
    for (const line of raw.replace(/\n+$/, "").split("\n")) lines.push(`${indent}${line.trim()}`.trimEnd());
  };
  for (const node of nodes) {
    if (node.type === "Paragraph") {
      const text = inlinePlainText(node.children).replace(/\s+/g, " ").trim();
      if (text) lines.push(`${indent}${text}`);
    } else if (node.type === "Text") {
      const text = node.value.replace(/\s+/g, " ").trim();
      if (text) lines.push(`${indent}${text}`);
    } else if (node.type === "List") {
      node.items.forEach((item, index) => {
        lines.push(...plainListItem(item, node.ordered ? `${item.ordinal ?? index + 1}.` : "•", indent));
      });
    } else if (node.type === "ListItem") {
      lines.push(...plainListItem(node, "•", indent));
    } else if (node.type === "SrcBlock") {
      literal(node.bodyRaw);
    } else if (node.type === "Block") {
      if (node.kind === "comment" || node.kind === "export") continue;
      if (node.kind === "example" || node.kind === "verse") literal(node.bodyRaw);
      else lines.push(...plainTextLines(parseOrgToCanonicalAst(node.bodyRaw).children, indent));
    } else if (node.type === "FixedWidth") {
      literal(node.lines.map((line) => line.valueRaw).join("\n"));
    } else if (node.type === "Table") {
      for (const row of node.rows) {
        if (row.type === "TableRow") lines.push(`${indent}${row.cells.map((cell) => cell.trim()).join(" | ")}`.trimEnd());
      }
    } else if (node.type === "Headline") {
      const title = inlinePlainText(node.title).trim();
      if (title) lines.push(`${indent}${title}`);
      lines.push(...plainTextLines(node.children, indent));
    }
  }
  return lines;
}

function plainElementBlocks(elements: PresentationElement[]): string[] {
  const blocks: string[] = [];
  for (const element of elements) {
    if (element.kind === "ast") {
      const text = plainTextLines([element.node]).join("\n");
      if (text) blocks.push(text);
      continue;
    }
    const title = inlinePlainText(element.title).trim();
    if (title) blocks.push(title);
    blocks.push(...plainElementBlocks(element.children));
  }
  return blocks;
}

function collectNoteBlocks(elements: PresentationElement[], blocks: string[]): void {
  for (const element of elements) {
    if (element.kind !== "group") continue;
    if (element.environment !== "note") {
      collectNoteBlocks(element.children, blocks);
      continue;
    }
    // Same content as the Beamer \note: the note heading, then its body. A
    // heading that only labels the note ("Notes") says nothing to the speaker.
    const title = inlinePlainText(element.title).trim();
    if (title && !/^(?:speaker\s+)?notes?:?$/i.test(title)) blocks.push(title);
    blocks.push(...plainElementBlocks(element.children));
  }
}

/**
 * Speaker notes as plain text, one entry per slide that has any. A presenter
 * view pairs an entry with the PDF pages that link to the same source line.
 */
export function presentationSpeakerNotes(presentation: PresentationDocument): PresentationSpeakerNote[] {
  const result: PresentationSpeakerNote[] = [];
  for (const section of presentation.sections) {
    for (const slide of section.slides) {
      const line = slide.sourceRange?.startLine;
      if (!line) continue;
      const blocks: string[] = [];
      collectNoteBlocks(slide.elements, blocks);
      const notes = blocks.join("\n\n").trim();
      if (notes) result.push({ line, title: inlinePlainText(slide.title).trim(), notes });
    }
  }
  return result;
}

function renderThemeCommand(command: string, value: string | undefined): string {
  return value ? `\\${command}{${escapeLatexText(value)}}` : "";
}

export function renderPresentationToBeamer(doc: DocumentNode): BeamerRenderResult {
  const presentation = compilePresentation(doc);
  const previousHeaderRedefinesTabular = headerRedefinesTabular;
  headerRedefinesTabular = latexHeadersRedefineTabular(presentation.metadata.latexHeaders);
  try {
    return renderCompiledPresentationToBeamer(presentation);
  } finally {
    headerRedefinesTabular = previousHeaderRedefinesTabular;
  }
}

function renderCompiledPresentationToBeamer(presentation: PresentationDocument): BeamerRenderResult {
  const diagnostics = presentation.diagnostics;
  const metadata = presentation.metadata;
  const classOptions = metadata.classOptions.length > 0 ? `[${metadata.classOptions.join(",")}]` : "";
  const author = metadata.author ? renderText(metadata.author) : "";
  const title = renderInlines(parseInlinesFromText(metadata.title));
  let slideIndex = 0;
  const documentBody: string[] = [];

  for (const section of presentation.sections) {
    if (section.title.length > 0) {
      documentBody.push(`\\section{${renderInlines(section.title)}}`);
    }
    for (const slide of section.slides) {
      documentBody.push(renderSlide(slide, diagnostics, slideIndex));
      slideIndex += 1;
    }
  }

  const preamble = [
    "% Generated by Celorga. Edit the Org source, not this file.",
    `\\documentclass${classOptions}{beamer}`,
    "\\usepackage[utf8]{inputenc}",
    "\\usepackage[T1]{fontenc}",
    "\\usepackage{graphicx}",
    "\\usepackage{array}",
    "\\usepackage{tabularx}",
    "\\usepackage[normalem]{ulem}",
    "\\usepackage{amsmath}",
    "\\usepackage{amssymb}",
    "\\usepackage{xcolor}",
    "\\usepackage{hyperref}",
    "\\usepackage{listings}",
    ...metadata.latexHeaders,
    renderThemeCommand("usetheme", metadata.theme),
    renderThemeCommand("usecolortheme", metadata.colorTheme),
    renderThemeCommand("usefonttheme", metadata.fontTheme),
    renderThemeCommand("useinnertheme", metadata.innerTheme),
    renderThemeCommand("useoutertheme", metadata.outerTheme),
    `\\author{${author}}`,
    `\\date{${metadata.date ? renderText(metadata.date) : "\\today"}}`,
    `\\title{${title}}`,
    metadata.subtitle ? `\\subtitle{${renderInlines(parseInlinesFromText(metadata.subtitle))}}` : "",
  ].filter(Boolean);

  const frontMatter = [
    "\\maketitle",
    metadata.toc
      ? "\\begin{frame}{Outline}\n\\tableofcontents\n\\end{frame}"
      : "",
  ].filter(Boolean);

  const tex = [
    ...preamble,
    "\\begin{document}",
    ...frontMatter,
    ...documentBody,
    "\\end{document}",
    "",
  ].join("\n");

  return { tex, presentation, diagnostics };
}
