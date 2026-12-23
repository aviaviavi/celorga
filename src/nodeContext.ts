// What a note is connected to, answered from the in-memory search index so the
// app's Context pane opens without rescanning the corpus.
import fs from "node:fs";
import path from "node:path";
import { configFilePath } from "./brandNames.js";
import { loadConfig, shouldIgnore } from "./config.js";
import { isRoamLinkifyGenericLabel, normalizeRoamLinkLabel, parseRoamAliasTokens, type RoamLinkifyCandidate } from "./roam.js";
import { findUnlinkedMentions, type RoamMention } from "./roamConnections.js";
import { idLinkTargetId } from "./linkSearch.js";
import type { Org2SearchIndex, Org2SearchIndexFile, Org2SearchIndexHeading } from "./searchIndex.js";

export const NODE_CONTEXT_SCHEMA = "org2:node-context:v1";

export type NodeContextRequest = {
  file?: string;
  /** 1-based source line; the enclosing ID-backed heading becomes the focus. */
  line?: number;
  id?: string;
  /** Rows returned per list. */
  limit?: number;
};

/** Why a file is listed. The first reason is the strongest. */
export type NodeContextReason = {
  kind: "links-here" | "linked" | "title" | "tag" | "folder" | "topic" | "shared-tag" | "mention";
  /** The tag, folder, or topic title that matched. */
  value?: string;
};

export type NodeContextItem = {
  file: string;
  relativePath: string;
  title: string;
  /** 1-based line of the newest evidence. */
  line: number;
  heading?: string;
  todo?: string;
  snippet: string;
  /** YYYY-MM-DD or an ISO timestamp; what the lists are sorted by. */
  date: string;
  reasons: NodeContextReason[];
  /** Links or mentions found in this file. */
  count: number;
};

export type NodeContextBacklink = { srcId: string | null; srcTitle: string; file: string; line: number; context: string };

export type NodeContextPayload = {
  $schema: typeof NODE_CONTEXT_SCHEMA;
  focus: { id?: string; title: string; file: string; line: number; names: string[] } | null;
  /** Linked with the focus, or about it by title, tag, or folder. Newest first. */
  related: NodeContextItem[];
  relatedTotal: number;
  /** Files that only name the focus in their text. Newest first. */
  mentions: NodeContextItem[];
  mentionsTotal: number;
  backlinks: NodeContextBacklink[];
};

export type NodeConnectionNode = {
  id: string; label: string; file: string; line: number; lineEnd: number;
  degreeIn: number; degreeOut: number; degree: number;
};
export type NodeConnectionEdge = { source: string; target: string; count: number };
export type NodeNeighborhood = {
  focus: NodeConnectionNode; depth: number; truncated: boolean;
  nodes: NodeConnectionNode[]; edges: NodeConnectionEdge[];
};

type FileLink = { line: number; kind: "id" | "file" | "wiki"; target: string };
type FileFacts = {
  id?: string;
  /** The ID exactly as the note writes it. */
  rawId?: string;
  title: string;
  aliases: string[];
  tags: string[];
  /** Date written in the file or its name, if any. */
  date?: string;
  links: FileLink[];
  /** Folder names below the corpus root, normalized. */
  folders: string[];
};
type ResolvedLink = { from: Org2SearchIndexFile; line: number; to: Org2SearchIndexFile; toHeading?: Org2SearchIndexHeading };
type IndexFacts = {
  /** Indexed files the corpus does not ignore. */
  files: Org2SearchIndexFile[];
  byPath: Map<string, Org2SearchIndexFile>;
  byId: Map<string, { file: Org2SearchIndexFile; heading?: Org2SearchIndexHeading }>;
  byLabel: Map<string, Set<Org2SearchIndexFile>>;
  tagFiles: Map<string, Set<Org2SearchIndexFile>>;
  incoming: Map<Org2SearchIndexFile, ResolvedLink[]>;
  outgoing: Map<Org2SearchIndexFile, ResolvedLink[]>;
};

// Both caches die with the objects they describe. A refresh keeps unchanged
// file objects, so only changed files are read again.
const factsByFile = new WeakMap<Org2SearchIndexFile, FileFacts>();
const factsByIndex = new WeakMap<Org2SearchIndex, IndexFacts>();

const LINK_RE = /\[\[([^\]\n]+?)\](?:\[[^\]\n]*\])?\]/g;
const BARE_ID_RE = /\bid:([0-9a-f]{8}-[0-9a-f-]{27})\b/gi;
const HEADER_LINES = 60;
/** A tag on more files than this says little about any one of them. */
const SHARED_TAG_MAX_FILES = 40;
/** Prefix of a graph node ID that names a page without a stable ID. */
const PAGE_KEY = "file:";
const DEFAULT_LIMIT = 40;
const MAX_LIMIT = 200;
const SNIPPET_LENGTH = 220;
const GENERIC_NAMES = new Set([
  "agenda", "archive", "celorga workflow package", "context", "daily", "details", "draft", "drafts", "inbox", "index", "log",
  "meetings", "misc", "moved", "note", "notes", "overview", "project", "org2 workflow package", "projects", "readme", "references", "summary", "tasks", "test", "todo", "todos",
  "today", "transcript", "untitled", "views",
]);

function words(raw: string): string {
  return raw.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

/** Link markup reduced to its visible label. */
function plainText(raw: string): string {
  return raw
    .replace(/\[\[[^\]\n]+?\]\[([^\]\n]*)\]\]/g, "$1")
    .replace(/\[\[([^\]\n]+?)\]\]/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function stemTitle(filePath: string): string {
  const stem = path.basename(filePath).replace(/\.(org2|org)$/i, "");
  // Roam-style names start with a 14-digit creation stamp.
  return stem.replace(/^\d{14}[-_]/, "").replace(/_/g, " ").trim() || stem;
}

function isoDate(raw: string | undefined): string | undefined {
  const match = /(\d{4})-(\d{2})-(\d{2})/.exec(raw ?? "");
  if (!match) return undefined;
  const value = match[0];
  return Number.isNaN(Date.parse(value)) ? undefined : value;
}

function fileFacts(file: Org2SearchIndexFile): FileFacts {
  const cached = factsByFile.get(file);
  if (cached) return cached;
  const facts: FileFacts = {
    title: "", aliases: [], tags: [], links: [],
    folders: file.relativePath.split(/[\\/]/).slice(0, -1).map(words).filter(Boolean),
  };
  const firstHeading = file.headings?.[0]?.line ?? file.lines.findIndex((line) => /^\*+\s/.test(line));
  const headerEnd = Math.min(file.lines.length, HEADER_LINES, firstHeading >= 0 ? firstHeading : Infinity);
  for (let index = 0; index < headerEnd; index += 1) {
    const line = file.lines[index]!.trim();
    const property = /^:([^:\s]+):\s*(.*)$/.exec(line);
    const keyword = property ? null : /^#\+([^:\s]+):\s*(.*)$/.exec(line);
    const key = (property?.[1] ?? keyword?.[1] ?? "").toLowerCase();
    const value = (property?.[2] ?? keyword?.[2] ?? "").trim();
    if (!key || !value) continue;
    if (key === "id") { facts.rawId ??= value; facts.id ??= value.toLowerCase(); }
    else if (key === "title" && keyword) facts.title ||= plainText(value);
    else if (/^roam_alias(es)?$/.test(key)) facts.aliases.push(...parseRoamAliasTokens(value));
    else if (key === "filetags" && keyword) facts.tags.push(...value.split(/[:\s]+/).filter(Boolean).map((tag) => tag.toLowerCase()));
    else if (key === "date" && keyword) facts.date ??= isoDate(value);
  }
  facts.title ||= stemTitle(file.path);
  facts.date = isoDate(/^\d{4}-\d{2}-\d{2}/.exec(path.basename(file.path))?.[0]) ?? facts.date;
  collectLinks(file, facts.links);
  factsByFile.set(file, facts);
  return facts;
}

function collectLinks(file: Org2SearchIndexFile, links: FileLink[]): void {
  let inBlock = false;
  for (let index = 0; index < file.lines.length; index += 1) {
    const line = file.lines[index]!;
    // Links in code and embedded apps are data, not connections.
    if (line.includes("#+")) {
      if (/^\s*#\+begin_(src|example|export|comment)\b/i.test(line)) { inBlock = true; continue; }
      if (/^\s*#\+end_(src|example|export|comment)\b/i.test(line)) { inBlock = false; continue; }
    }
    if (inBlock) continue;
    const hasBracket = line.includes("[[");
    if (!hasBracket && !line.includes("id:")) continue;
    let rest = line;
    if (hasBracket) {
      LINK_RE.lastIndex = 0;
      rest = line.replace(LINK_RE, (_whole, rawTarget: string) => {
        const target = rawTarget.trim();
        const id = idLinkTargetId(target);
        if (id) links.push({ line: index, kind: "id", target: id.toLowerCase() });
        else if (/^file:/i.test(target) || /^\.{0,2}\//.test(target)) {
          const value = target.replace(/^file:/i, "").replace(/::.*$/, "").trim();
          if (/\.(org2|org)$/i.test(value)) links.push({ line: index, kind: "file", target: value });
        } else if (!/^[a-z][a-z0-9+.-]*:/i.test(target) && !/^[#*~(]/.test(target)) {
          links.push({ line: index, kind: "wiki", target: normalizeRoamLinkLabel(target) });
        }
        return " ";
      });
    }
    BARE_ID_RE.lastIndex = 0;
    for (const match of rest.matchAll(BARE_ID_RE)) links.push({ line: index, kind: "id", target: match[1]!.toLowerCase() });
  }
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/** The corpus's `ignorePatterns`, which connections honor and search does not. */
function notIgnored(rootDir: string): (file: Org2SearchIndexFile) => boolean {
  const configFile = configFilePath(rootDir);
  let patterns: string[] = [];
  try {
    if (fs.existsSync(configFile)) patterns = loadConfig(configFile).ignorePatterns ?? [];
  } catch {
    // An unreadable configuration is reported by the commands that own it.
  }
  if (patterns.length === 0) return () => true;
  return (file) => {
    const parts = path.relative(rootDir, file.path).split(path.sep);
    return !parts.some((_part, index) => shouldIgnore(parts.slice(0, index + 1).join(path.sep), patterns));
  };
}

function indexFacts(index: Org2SearchIndex): IndexFacts {
  const cached = factsByIndex.get(index);
  if (cached) return cached;
  const facts: IndexFacts = {
    files: index.files.filter(notIgnored(index.rootDir)),
    byPath: new Map(), byId: new Map(), byLabel: new Map(), tagFiles: new Map(), incoming: new Map(), outgoing: new Map(),
  };
  const addTo = <T>(map: Map<string, Set<T>>, key: string, value: T) => {
    const set = map.get(key);
    if (set) set.add(value);
    else map.set(key, new Set([value]));
  };
  for (const file of facts.files) {
    const own = fileFacts(file);
    facts.byPath.set(file.path, file);
    if (own.id && !facts.byId.has(own.id)) facts.byId.set(own.id, { file });
    for (const heading of file.headings ?? []) {
      const id = heading.id?.toLowerCase();
      if (id && !facts.byId.has(id)) facts.byId.set(id, { file, heading });
    }
    for (const label of [own.title, ...own.aliases]) addTo(facts.byLabel, normalizeRoamLinkLabel(label), file);
    for (const tag of own.tags) addTo(facts.tagFiles, tag, file);
  }
  for (const file of facts.files) {
    for (const link of fileFacts(file).links) {
      let target: { file: Org2SearchIndexFile; heading?: Org2SearchIndexHeading } | undefined;
      if (link.kind === "id") target = facts.byId.get(link.target);
      else if (link.kind === "file") {
        const found = [path.resolve(path.dirname(file.path), link.target), path.resolve(index.rootDir, link.target)]
          .map((candidate) => facts.byPath.get(candidate)).find(Boolean);
        target = found && { file: found };
      } else {
        const named = facts.byLabel.get(link.target);
        if (named?.size === 1) target = { file: [...named][0]! };
      }
      if (!target) continue;
      const resolved: ResolvedLink = { from: file, line: link.line, to: target.file, ...(target.heading ? { toHeading: target.heading } : {}) };
      push(facts.outgoing, file, resolved);
      push(facts.incoming, target.file, resolved);
    }
  }
  factsByIndex.set(index, facts);
  return facts;
}

/** Reads links and header fields ahead of the first Context request. */
export function warmNodeContext(index: Org2SearchIndex): void {
  indexFacts(index);
}

type Focus = {
  file: Org2SearchIndexFile;
  /** Absent when the whole file is the focus. */
  heading?: Org2SearchIndexHeading;
  id?: string;
  rawId?: string;
  title: string;
  names: string[];
};

function enclosingHeading(
  file: Org2SearchIndexFile, line: number, accept: (heading: Org2SearchIndexHeading) => boolean = () => true,
): Org2SearchIndexHeading | undefined {
  let found: Org2SearchIndexHeading | undefined;
  for (const heading of file.headings ?? []) {
    if (heading.line > line) break;
    if (heading.endLine >= line && accept(heading)) found = heading;
  }
  return found;
}

function resolveFocus(facts: IndexFacts, request: NodeContextRequest): Focus | null {
  let file: Org2SearchIndexFile | undefined;
  let heading: Org2SearchIndexHeading | undefined;
  if (request.id) {
    const found = facts.byId.get(request.id.toLowerCase());
    file = found?.file;
    heading = found?.heading;
  }
  if (!file && request.file) {
    file = facts.byPath.get(path.resolve(request.file));
    const line = Math.max(1, Math.trunc(Number(request.line) || 1)) - 1;
    // Line 1 is how the app opens a whole page.
    if (file && line > 0) heading = enclosingHeading(file, line, (candidate) => candidate.line === line || Boolean(candidate.id));
  }
  if (!file) return null;
  return heading ? headingFocus(file, heading) : fileFocus(file);
}

function usableNames(labels: string[]): string[] {
  const names = labels.map((label) => plainText(label)).filter((label) =>
    label.length >= 3 && /\p{L}/u.test(label) && !/^\d{4}-\d{2}-\d{2}/.test(label)
    && !GENERIC_NAMES.has(label.toLowerCase()) && !isRoamLinkifyGenericLabel(label));
  return [...new Set(names)];
}

function fileFocus(file: Org2SearchIndexFile): Focus {
  const own = fileFacts(file);
  return { file, id: own.id, rawId: own.rawId, title: own.title, names: usableNames([own.title, ...own.aliases]) };
}

function headingFocus(file: Org2SearchIndexFile, heading: Org2SearchIndexHeading): Focus {
  const title = plainText(heading.title);
  return { file, heading, id: heading.id?.toLowerCase(), rawId: heading.id, title, names: usableNames([title]) };
}

const isWordCharacter = (character: string | undefined) => character !== undefined && /[\p{L}\p{N}_]/u.test(character);

/** Whole-word occurrences of a lower-cased name in lower-cased text. */
function* wholeWordOffsets(text: string, name: string): Iterable<number> {
  for (let at = text.indexOf(name); at >= 0; at = text.indexOf(name, at + name.length)) {
    if (!isWordCharacter(text[at - 1]) && !isWordCharacter(text[at + name.length])) yield at;
  }
}

function isMetadataLine(line: string): boolean {
  return /^\s*(#\+|:[^:\s]+:|#\s|$)/.test(line) || /^\s*(SCHEDULED|DEADLINE|CLOSED):/.test(line);
}

function snippet(line: string, names: string[]): string {
  const text = plainText(line.replace(/^\s*(\*+|[-+]|\d+[.)])\s+/, ""));
  if (text.length <= SNIPPET_LENGTH) return text;
  const lower = text.toLowerCase();
  const at = Math.max(0, ...names.map((name) => lower.indexOf(name.toLowerCase())));
  const start = Math.max(0, Math.min(at - 60, text.length - SNIPPET_LENGTH));
  return `${start > 0 ? "…" : ""}${text.slice(start, start + SNIPPET_LENGTH).trim()}${start + SNIPPET_LENGTH < text.length ? "…" : ""}`;
}

function openingLine(file: Org2SearchIndexFile): number {
  let inBlock = false;
  let fallback = 0;
  for (let index = 0; index < Math.min(file.lines.length, 200); index += 1) {
    const line = file.lines[index]!;
    if (/^\s*#\+begin_/i.test(line)) inBlock = true;
    if (!inBlock && !isMetadataLine(line)) {
      if (!/^\*+\s/.test(line)) return index;
      fallback ||= index;
    }
    if (/^\s*#\+end_/i.test(line)) inBlock = false;
  }
  return fallback;
}

function fileDate(file: Org2SearchIndexFile): string {
  return fileFacts(file).date ?? new Date(file.modifiedMs).toISOString();
}

/** When the text at a line was written: its entry's own date, else the file's. */
function evidenceDate(file: Org2SearchIndexFile, line: number): string {
  const whole = fileDate(file);
  const entry = isoDate(enclosingHeading(file, line)?.date);
  // A future or later date is a plan written in the file, not when it was written.
  return entry && entry < whole.slice(0, 10) ? entry : whole;
}

type Evidence = { reasons: Map<string, NodeContextReason>; lines: Set<number>; fileLevel: boolean };

export function nodeContext(
  index: Org2SearchIndex,
  request: NodeContextRequest,
  lowerText: (file: Org2SearchIndexFile) => string = (file) => file.lines.join("\n").toLowerCase(),
): NodeContextPayload {
  const facts = indexFacts(index);
  const focus = resolveFocus(facts, request);
  if (!focus) {
    return { $schema: NODE_CONTEXT_SCHEMA, focus: null, related: [], relatedTotal: 0, mentions: [], mentionsTotal: 0, backlinks: [] };
  }
  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.trunc(Number(request.limit) || DEFAULT_LIMIT)));
  const payload = contextForFocus(index, facts, focus, limit, lowerText);
  // A heading nothing refers to still belongs to a page that has context.
  if (focus.heading && payload.relatedTotal + payload.mentionsTotal === 0) {
    return contextForFocus(index, facts, fileFocus(focus.file), limit, lowerText);
  }
  return payload;
}

function contextForFocus(
  index: Org2SearchIndex, facts: IndexFacts, focus: Focus, limit: number,
  lowerText: (file: Org2SearchIndexFile) => string,
): NodeContextPayload {
  const related = new Map<Org2SearchIndexFile, Evidence>();
  const add = (file: Org2SearchIndexFile, reason: NodeContextReason, line?: number) => {
    if (file === focus.file || isGeneratedAboutFocus(file)) return;
    let evidence = related.get(file);
    if (!evidence) related.set(file, evidence = { reasons: new Map(), lines: new Set(), fileLevel: false });
    if (!evidence.reasons.has(reason.kind)) evidence.reasons.set(reason.kind, reason);
    if (line === undefined) evidence.fileLevel = true;
    else evidence.lines.add(line);
  };

  const inFocus = (line: number) => !focus.heading || (line >= focus.heading.line && line <= focus.heading.endLine);
  const incoming = (facts.incoming.get(focus.file) ?? []).filter((link) =>
    link.from !== focus.file && (!focus.heading || (link.toHeading !== undefined && inFocus(link.toHeading.line))));
  for (const link of incoming) add(link.from, { kind: "links-here" }, link.line);
  for (const link of facts.outgoing.get(focus.file) ?? []) {
    if (inFocus(link.line)) add(link.to, { kind: "linked" });
  }

  const names = focus.names.map((name) => words(name)).filter(Boolean);
  if (names.length > 0) {
    for (const file of facts.files) {
      if (file === focus.file) continue;
      const own = fileFacts(file);
      const title = ` ${words(own.title)} ${words(stemTitle(file.path))} `;
      for (const name of names) {
        if (title.includes(` ${name} `)) add(file, { kind: "title" });
        const tag = own.tags.find((candidate) => words(candidate) === name);
        if (tag) add(file, { kind: "tag", value: tag });
        const folder = own.folders.find((candidate) => ` ${candidate} `.includes(` ${name} `));
        if (folder) add(file, { kind: "folder", value: folder });
      }
    }
  }
  if (!focus.heading) {
    const own = fileFacts(focus.file);
    for (const topic of new Set([...own.tags.map(words), ...own.folders])) {
      if (!topic || GENERIC_NAMES.has(topic)) continue;
      const named = facts.byLabel.get(topic);
      if (named && named.size <= 3) for (const file of named) add(file, { kind: "topic", value: topic });
    }
    for (const tag of own.tags) {
      const tagged = facts.tagFiles.get(tag);
      if (tagged && tagged.size <= SHARED_TAG_MAX_FILES) for (const file of tagged) add(file, { kind: "shared-tag", value: tag });
    }
  }

  const relatedItems = [...related].map(([file, evidence]) => makeItem(index, focus, file, evidence));
  const mentions: NodeContextItem[] = [];
  const lowerNames = focus.names.map((name) => name.toLowerCase());
  if (lowerNames.length > 0) {
    for (const file of facts.files) {
      if (file === focus.file || related.has(file) || isGeneratedAboutFocus(file)) continue;
      const text = lowerText(file);
      if (!lowerNames.some((name) => text.includes(name))) continue;
      const lines = mentionLines(file, text, lowerNames);
      if (lines.size === 0) continue;
      mentions.push(makeItem(index, focus, file, {
        reasons: new Map([["mention", { kind: "mention" }]]), lines, fileLevel: false,
      }));
    }
  }
  relatedItems.sort(newestFirst);
  // Imported feeds are rewritten on every sync, so their dates say nothing.
  mentions.sort((left, right) => Number(isImported(left)) - Number(isImported(right)) || newestFirst(left, right));

  const backlinks = incoming.map((link): NodeContextBacklink => {
    const heading = enclosingHeading(link.from, link.line);
    const withId = enclosingHeading(link.from, link.line, (candidate) => Boolean(candidate.id));
    return {
      srcId: (withId?.id ?? fileFacts(link.from).id ?? null)?.toLowerCase() ?? null,
      srcTitle: heading?.title ?? fileFacts(link.from).title,
      file: link.from.path,
      line: link.line,
      context: snippet(link.from.lines[link.line] ?? "", focus.names),
    };
  }).sort((left, right) => left.file.localeCompare(right.file) || left.line - right.line);

  return {
    $schema: NODE_CONTEXT_SCHEMA,
    focus: {
      ...(focus.rawId ? { id: focus.rawId } : {}),
      title: focus.title,
      file: focus.file.path,
      line: (focus.heading?.line ?? 0) + 1,
      names: focus.names,
    },
    related: relatedItems.slice(0, limit),
    relatedTotal: relatedItems.length,
    mentions: mentions.slice(0, limit),
    mentionsTotal: mentions.length,
    backlinks,
  };
}

function newestFirst(left: NodeContextItem, right: NodeContextItem): number {
  return right.date.localeCompare(left.date) || left.relativePath.localeCompare(right.relativePath);
}

function isImported(item: NodeContextItem): boolean {
  return /^(raw|views\/connectors)\//.test(item.relativePath.replace(/\\/g, "/"));
}

/** Generated briefs restate the note; the pane shows its brief separately. */
function isGeneratedAboutFocus(file: Org2SearchIndexFile): boolean {
  return file.relativePath.replace(/\\/g, "/").startsWith("views/node-briefs/");
}

function mentionLines(file: Org2SearchIndexFile, text: string, names: string[]): Set<number> {
  const offsets = names.flatMap((name) => [...wholeWordOffsets(text, name)]).sort((left, right) => left - right);
  const lines = new Set<number>();
  let line = 0;
  let next = text.indexOf("\n");
  for (const offset of offsets) {
    while (next >= 0 && next < offset) { line += 1; next = text.indexOf("\n", next + 1); }
    const source = file.lines[line];
    if (source !== undefined && !/^\s*(#\+|:[^:\s]+:)/.test(source)) lines.add(line);
  }
  return lines;
}

function makeItem(index: Org2SearchIndex, focus: Focus, file: Org2SearchIndexFile, evidence: Evidence): NodeContextItem {
  let line = -1;
  let date = "";
  for (const candidate of evidence.lines) {
    const candidateDate = evidenceDate(file, candidate);
    if (candidateDate > date) { line = candidate; date = candidateDate; }
  }
  if (evidence.fileLevel) date = fileDate(file);
  if (line < 0) line = openingLine(file);
  const heading = enclosingHeading(file, line);
  const headingTitle = heading && plainText(heading.title);
  return {
    file: file.path,
    relativePath: path.relative(index.rootDir, file.path) || file.relativePath,
    title: fileFacts(file).title,
    line: evidence.lines.size > 0 ? line + 1 : 1,
    ...(headingTitle && evidence.lines.size > 0 ? { heading: headingTitle } : {}),
    ...(heading?.todo && !heading.todoTerminal && evidence.lines.size > 0 ? { todo: heading.todo } : {}),
    // A heading's own title leaves out the TODO state and tags shown elsewhere.
    snippet: snippet(heading?.line === line ? heading.title : file.lines[line] ?? "", focus.names),
    date,
    reasons: [...evidence.reasons.values()],
    count: Math.max(1, evidence.lines.size),
  };
}

/**
 * The bounded local graph around a note, with the shape `roam connections`
 * returns. Nodes are pages, so links written under a heading still connect its
 * page; only a focused heading stands for itself.
 */
export function nodeNeighborhood(
  index: Org2SearchIndex, request: NodeContextRequest & { depth?: number }, limit = 60,
): NodeNeighborhood | null {
  const facts = indexFacts(index);
  const depth = request.depth === 2 ? 2 : 1;
  const focus = request.id?.startsWith(PAGE_KEY)
    ? resolveFocus(facts, { file: request.id.slice(PAGE_KEY.length) })
    : resolveFocus(facts, request);
  if (!focus) return null;
  const focusHeading = focus.heading?.id ? focus.heading : undefined;
  const located = new Map<string, Org2SearchIndexFile>();
  // A page without an ID is still a place links come from; name it by path.
  const pageKey = (file: Org2SearchIndexFile) => fileFacts(file).id ?? `${PAGE_KEY}${file.path}`;
  const keyAt = (file: Org2SearchIndexFile, line: number | undefined): string => {
    const key = focusHeading && file === focus.file && line !== undefined && line >= focusHeading.line && line <= focusHeading.endLine
      ? focusHeading.id!.toLowerCase() : pageKey(file);
    if (!located.has(key)) located.set(key, file);
    return key;
  };
  const focusKey = keyAt(focus.file, focusHeading?.line);

  type Edge = NodeConnectionEdge & { links: Set<string> };
  const edges = new Map<string, Edge>();
  const walked = new Set<string>();
  const neighborsOf = (key: string): string[] => {
    if (walked.has(key)) return [];
    walked.add(key);
    const file = located.get(key)!;
    const found = new Set<string>();
    for (const link of [...(facts.incoming.get(file) ?? []), ...(facts.outgoing.get(file) ?? [])]) {
      const source = keyAt(link.from, link.line);
      const target = keyAt(link.to, link.toHeading?.line);
      if (source === target || (source !== key && target !== key)) continue;
      found.add(source === key ? target : source);
      const edgeKey = `${source}\t${target}`;
      let edge = edges.get(edgeKey);
      if (!edge) edges.set(edgeKey, edge = { source, target, count: 0, links: new Set() });
      edge.links.add(`${link.from.path}:${link.line}`);
      edge.count = edge.links.size;
    }
    return [...found];
  };

  const included = new Set([focusKey]);
  let frontier = [focusKey];
  let truncated = false;
  for (let level = 0; level < depth; level += 1) {
    const next = new Set(frontier.flatMap(neighborsOf).filter((key) => !included.has(key)));
    // When there are too many, the newest notes are the useful ones.
    const ranked = [...next].sort((left, right) =>
      fileDate(located.get(right)!).localeCompare(fileDate(located.get(left)!)) || left.localeCompare(right));
    const room = Math.max(0, limit - included.size);
    if (ranked.length > room) truncated = true;
    frontier = ranked.slice(0, room);
    for (const key of frontier) included.add(key);
  }
  // Links among the outermost notes are not found by walking outward.
  for (const key of frontier) neighborsOf(key);

  const nodes = [...included].map((key): NodeConnectionNode => {
    const file = located.get(key)!;
    const heading = key === focusKey ? focusHeading : undefined;
    let degreeIn = 0;
    let degreeOut = 0;
    for (const edge of edges.values()) {
      if (edge.target === key) degreeIn += edge.count;
      if (edge.source === key) degreeOut += edge.count;
    }
    return {
      id: key,
      label: heading ? plainText(heading.title) : fileFacts(file).title,
      file: file.path,
      line: (heading?.line ?? 0) + 1,
      lineEnd: (heading?.endLine ?? file.lines.length - 1) + 1,
      degreeIn, degreeOut, degree: degreeIn + degreeOut,
    };
  });
  return {
    focus: nodes[0]!, depth, truncated, nodes,
    edges: [...edges.values()].filter((edge) => included.has(edge.source) && included.has(edge.target))
      .map(({ source, target, count }) => ({ source, target, count })),
  };
}

const MENTION_LIMIT = 200;
const MENTION_FILE_LIMIT = 25;

/** Exact unlinked mentions the person can turn into links, newest files first. */
export function linkableMentions(
  index: Org2SearchIndex, request: NodeContextRequest, lowerText: (file: Org2SearchIndexFile) => string,
): { mentions: RoamMention[]; truncated: boolean } {
  const facts = indexFacts(index);
  const focus = resolveFocus(facts, request);
  if (!focus?.id) return { mentions: [], truncated: false };
  const own = fileFacts(focus.file);
  const labels = focus.heading ? [plainText(focus.heading.title)] : [own.title, ...own.aliases];
  const candidates = new Map<string, RoamLinkifyCandidate[]>();
  for (const label of labels) {
    const key = normalizeRoamLinkLabel(label);
    const named = [...(facts.byLabel.get(key) ?? [])].filter((file) => file !== focus.file)
      .flatMap((file) => { const { id, title } = fileFacts(file); return id ? [{ id, label: title, file: file.path }] : []; });
    candidates.set(key, [{ id: focus.id, label, file: focus.file.path }, ...named]);
  }
  const names = [...candidates.keys()];
  const files = facts.files
    .filter((file) => file !== focus.file && !/^raw[\\/]/.test(file.relativePath) && names.some((name) => lowerText(file).includes(name)))
    .sort((left, right) => fileDate(right).localeCompare(fileDate(left)) || left.path.localeCompare(right.path));
  const mentions: RoamMention[] = [];
  for (const file of files.slice(0, MENTION_FILE_LIMIT)) {
    let content: string;
    try {
      // The edit guard compares against the exact bytes on disk.
      content = fs.readFileSync(file.path, "utf8");
    } catch {
      continue;
    }
    mentions.push(...findUnlinkedMentions(content, file.path, candidates, focus.id));
    if (mentions.length >= MENTION_LIMIT) break;
  }
  return {
    mentions: mentions.slice(0, MENTION_LIMIT),
    truncated: mentions.length > MENTION_LIMIT || files.length > MENTION_FILE_LIMIT,
  };
}
