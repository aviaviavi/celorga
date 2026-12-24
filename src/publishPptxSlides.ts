import crypto from "node:crypto";
import zlib from "node:zlib";
import { nameAliases } from "./brandNames.js";
import {
  GOOGLE_DRIVE_MULTIPART_MAX_BYTES,
  GOOGLE_SLIDES_MIME_TYPE,
  GOOGLE_SLIDES_PUBLICATION_SCHEMA,
  PUBLISHED_DOCUMENT_SCHEMA,
  type GoogleWorkspacePublicationResult,
  type PreparedPublishedDocument,
} from "./publishDocument.js";
import {
  computeSubtreeRange,
  findDrawerInLines,
  isHeadlineLine,
  isPlanningLine,
  upsertHeadlinePropertyInLines,
} from "./sourceLines.js";

/**
 * Publishing a prebuilt PowerPoint deck to Google Slides.
 *
 * Drive converts the uploaded PowerPoint file to Google Slides. Replacing the
 * media of an existing Slides file keeps its ID and link. The deck text is
 * checked for content that should not leave the corpus, and the Slides file is
 * recorded in the note so a later publish replaces it in place.
 */

export const PPTX_MEDIA_TYPE = "application/vnd.openxmlformats-officedocument.presentationml.presentation" as const;
export const GOOGLE_SLIDES_PROPERTY_STEM = "ORG2_PUBLISH_GOOGLE_SLIDES" as const;

const MAX_XML_ENTRY_BYTES = 32 * 1024 * 1024;

type ZipEntry = { name: string; method: number; compressedSize: number; size: number; localOffset: number };

function zipEntries(bytes: Buffer): Map<string, ZipEntry> {
  const minimumEnd = Math.max(0, bytes.length - 22 - 0xffff);
  let end = -1;
  for (let offset = bytes.length - 22; offset >= minimumEnd; offset -= 1) {
    if (bytes.readUInt32LE(offset) === 0x06054b50) {
      end = offset;
      break;
    }
  }
  if (end < 0) throw new Error("Not a PowerPoint file: no ZIP directory");
  const count = bytes.readUInt16LE(end + 10);
  let offset = bytes.readUInt32LE(end + 16);
  const entries = new Map<string, ZipEntry>();
  for (let index = 0; index < count; index += 1) {
    if (offset + 46 > bytes.length || bytes.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error("Not a PowerPoint file: damaged ZIP directory");
    }
    const nameLength = bytes.readUInt16LE(offset + 28);
    const extraLength = bytes.readUInt16LE(offset + 30);
    const commentLength = bytes.readUInt16LE(offset + 32);
    const name = bytes.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
    entries.set(name, {
      name,
      method: bytes.readUInt16LE(offset + 10),
      compressedSize: bytes.readUInt32LE(offset + 20),
      size: bytes.readUInt32LE(offset + 24),
      localOffset: bytes.readUInt32LE(offset + 42),
    });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

function zipText(bytes: Buffer, entry: ZipEntry): string {
  if (entry.size > MAX_XML_ENTRY_BYTES) throw new Error(`PowerPoint part ${entry.name} is too large to check`);
  const local = entry.localOffset;
  if (local + 30 > bytes.length || bytes.readUInt32LE(local) !== 0x04034b50) {
    throw new Error(`Not a PowerPoint file: damaged entry ${entry.name}`);
  }
  const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
  const data = bytes.subarray(start, start + entry.compressedSize);
  if (entry.method === 0) return data.toString("utf8");
  if (entry.method === 8) return zlib.inflateRawSync(data, { maxOutputLength: MAX_XML_ENTRY_BYTES }).toString("utf8");
  throw new Error(`PowerPoint part ${entry.name} uses unsupported ZIP compression ${entry.method}`);
}

function decodeXml(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, decimal: string) => String.fromCodePoint(parseInt(decimal, 10)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function textRuns(xml: string): string[] {
  return [...xml.matchAll(/<a:t(?:\s[^>]*)?>([^<]*)<\/a:t>/g)].map((match) => decodeXml(match[1] ?? ""));
}

/** Text that should not reach a shared deck: local paths, corpus-only links, and Org source. */
const DECK_TEXT_FINDINGS: Array<[RegExp, string]> = [
  [/(?:\/Users|\/home)\/[^\s<"]+|\b[A-Za-z]:\\Users\\[^\s<"]+/, "local file path"],
  [/\bfile:[^\s<"]+/, "file link"],
  [/\bid:[0-9a-f]{8}-[0-9a-f]{4}-/i, "Org ID link"],
  [/\b(?:ORG2|CELORGA)_[A-Z][A-Z0-9_]*/, "Celorga property"],
  [/(?:^|\s)#\+[A-Za-z_]+:|:PROPERTIES:|\b(?:SCHEDULED|DEADLINE|CLOSED):\s*[<[]/, "unconverted Org markup"],
];

export type PptxInspection = {
  mediaType: typeof PPTX_MEDIA_TYPE;
  bytes: Buffer;
  byteLength: number;
  sha256: string;
  slideCount: number;
  speakerNoteCount: number;
  titles: string[];
  /** Each slide's text, runs joined and whitespace collapsed. */
  slideTexts: string[];
  /**
   * SHA-256 of every slide's text and shape and picture counts. Two Google
   * exports of an unchanged Slides file give the same value; comments do not
   * change it.
   */
  contentSha256: string;
  /** Reasons the deck must not be published as it is. */
  findings: string[];
};

/** Reads a PowerPoint file and checks the text that would be shared. */
export function inspectPptx(input: Buffer): PptxInspection {
  const bytes = Buffer.from(input);
  if (bytes.length < 22 || bytes.readUInt32LE(0) !== 0x04034b50) throw new Error("Not a PowerPoint file: expected a .pptx (ZIP) file");
  const entries = zipEntries(bytes);
  const presentation = entries.get("ppt/presentation.xml");
  const presentationRels = entries.get("ppt/_rels/presentation.xml.rels");
  if (!presentation || !presentationRels) throw new Error("Not a PowerPoint file: ppt/presentation.xml is missing");

  const findings: string[] = [];
  const contentTypes = entries.get("[Content_Types].xml");
  if (contentTypes && /macroEnabled/i.test(zipText(bytes, contentTypes))) findings.push("the file is macro-enabled (.pptm)");
  if ([...entries.keys()].some((name) => /vbaProject\.bin$/i.test(name))) findings.push("the file contains a macro project");

  const targets = new Map<string, string>();
  for (const match of zipText(bytes, presentationRels).matchAll(/<Relationship\b[^>]*>/g)) {
    const id = /\bId="([^"]+)"/.exec(match[0])?.[1];
    const target = /\bTarget="([^"]+)"/.exec(match[0])?.[1];
    if (id && target) targets.set(id, target);
  }
  const slideParts = [...zipText(bytes, presentation).matchAll(/<p:sldId\b[^>]*\br:id="([^"]+)"/g)]
    .map((match) => targets.get(match[1] ?? ""))
    .filter((target): target is string => Boolean(target))
    .map((target) => target.startsWith("/") ? target.slice(1) : `ppt/${target.replace(/^\.\//, "")}`);

  const check = (where: string, texts: string[]) => {
    for (const text of texts) {
      for (const [pattern, label] of DECK_TEXT_FINDINGS) {
        const found = pattern.exec(text);
        if (found) findings.push(`${where}: ${label}: ${found[0].trim().slice(0, 60)}`);
      }
    }
  };

  const titles: string[] = [];
  const slideTexts: string[] = [];
  const content = crypto.createHash("sha256");
  slideParts.forEach((part, index) => {
    const entry = entries.get(part);
    if (!entry) throw new Error(`Not a PowerPoint file: slide part ${part} is missing`);
    const xml = zipText(bytes, entry);
    const texts = textRuns(xml);
    const titleShape = /<p:sp\b(?:(?!<\/p:sp>)[\s\S])*?<p:ph\b[^>]*type="(?:title|ctrTitle)"[\s\S]*?<\/p:sp>/.exec(xml);
    titles.push((titleShape ? textRuns(titleShape[0]).join("") : texts[0] || "").trim());
    const slideText = texts.join(" ").split(/\s+/).filter(Boolean).join(" ");
    slideTexts.push(slideText);
    const shapes = (xml.match(/<p:sp\b/g) ?? []).length;
    const pictures = (xml.match(/<p:pic\b/g) ?? []).length;
    content.update(`${index + 1}\u0000${shapes}\u0000${pictures}\u0000${slideText}\u0001`);
    if (/<p:sld\b[^>]*\bshow="(?:0|false)"/.test(xml)) findings.push(`slide ${index + 1}: hidden slide (its content is still shared)`);
    check(`slide ${index + 1}`, texts);
  });

  const notes = [...entries.keys()].filter((name) => /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(name)).sort();
  for (const name of notes) check(`speaker notes ${name.replace(/^.*\//, "")}`, textRuns(zipText(bytes, entries.get(name)!)));
  if ([...entries.keys()].some((name) => /^ppt\/comments\//.test(name))) findings.push("the file contains PowerPoint review comments");

  const core = entries.get("docProps/core.xml");
  if (core) {
    const xml = zipText(bytes, core);
    for (const tag of ["dc:creator", "cp:lastModifiedBy"]) {
      const value = decodeXml(new RegExp(`<${tag}(?:\\s[^>]*)?>([^<]*)</${tag}>`).exec(xml)?.[1] ?? "").trim();
      if (value) findings.push(`file property ${tag} is set: ${value.slice(0, 60)}`);
    }
  }

  return {
    mediaType: PPTX_MEDIA_TYPE,
    bytes,
    byteLength: bytes.length,
    sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
    slideCount: slideParts.length,
    speakerNoteCount: notes.length,
    titles,
    slideTexts,
    contentSha256: content.digest("hex"),
    findings,
  };
}

// ---------------------------------------------------------------- note binding

export type SlidesPptxBinding = {
  fileId?: string;
  url?: string;
  version?: string;
  publishedAt?: string;
  /** Drive modifiedTime read after the last upload settled; a later value means someone edited the file in Slides. */
  modifiedTime?: string;
  /** SHA-256 of the PowerPoint file last uploaded; present only for decks published with --pptx-file. */
  pptxSha256?: string;
  /**
   * contentSha256 of Google's PowerPoint export of the Slides file right after
   * the upload. Drive moves modifiedTime for comments and for its own
   * conversion; a matching export shows the slides themselves are unchanged.
   */
  slidesContentSha256?: string;
};

const BINDING_KEYS: Record<keyof SlidesPptxBinding, string> = {
  fileId: `${GOOGLE_SLIDES_PROPERTY_STEM}_FILE_ID`,
  url: `${GOOGLE_SLIDES_PROPERTY_STEM}_URL`,
  version: `${GOOGLE_SLIDES_PROPERTY_STEM}_VERSION`,
  publishedAt: `${GOOGLE_SLIDES_PROPERTY_STEM}_PUBLISHED_AT`,
  modifiedTime: `${GOOGLE_SLIDES_PROPERTY_STEM}_MODIFIED_TIME`,
  pptxSha256: `${GOOGLE_SLIDES_PROPERTY_STEM}_PPTX_SHA256`,
  slidesContentSha256: `${GOOGLE_SLIDES_PROPERTY_STEM}_CONTENT_SHA256`,
};

type DrawerTarget = { lines: string[]; headingIndex?: number; drawer?: { start: number; end: number } };

function drawerTarget(sourceText: string, line?: number): DrawerTarget {
  const lines = sourceText.split("\n");
  if (line !== undefined) {
    let headingIndex = Math.min(Math.max(line - 1, 0), lines.length - 1);
    while (headingIndex >= 0 && !isHeadlineLine(lines[headingIndex] ?? "")) headingIndex -= 1;
    if (headingIndex < 0) throw new Error(`No heading at or above line ${line}`);
    let start = headingIndex + 1;
    while (start < lines.length && isPlanningLine(lines[start] ?? "")) start += 1;
    const drawer = findDrawerInLines(lines, start, computeSubtreeRange(lines, headingIndex).endExclusive, "PROPERTIES");
    return { lines, headingIndex, ...(drawer && drawer.terminated && drawer.start === start ? { drawer } : {}) };
  }
  const first = lines.findIndex((text) => text.trim() !== "" && !/^#\s/.test(text) && text.trim() !== "#");
  if (first < 0 || lines[first]!.trim().toUpperCase() !== ":PROPERTIES:") return { lines };
  const firstHeading = lines.findIndex(isHeadlineLine);
  const drawer = findDrawerInLines(lines, first, firstHeading < 0 ? lines.length : firstHeading, "PROPERTIES");
  return { lines, ...(drawer && drawer.terminated ? { drawer } : {}) };
}

function drawerValue(target: DrawerTarget, key: string): string | undefined {
  if (!target.drawer) return undefined;
  for (const alias of nameAliases(key)) {
    const prefix = `:${alias}:`;
    for (let index = target.drawer.start + 1; index < target.drawer.end; index += 1) {
      const text = (target.lines[index] ?? "").trim();
      if (text.toUpperCase().startsWith(prefix)) return text.slice(prefix.length).trim() || undefined;
    }
  }
  return undefined;
}

/** The Google Slides file recorded on the document (or on the heading at `line`). */
export function readSlidesPptxBinding(sourceText: string, line?: number): SlidesPptxBinding {
  const target = drawerTarget(sourceText.replace(/\r\n?/g, "\n"), line);
  const binding: SlidesPptxBinding = {};
  for (const [field, key] of Object.entries(BINDING_KEYS) as Array<[keyof SlidesPptxBinding, string]>) {
    const value = drawerValue(target, key);
    if (value) binding[field] = value;
  }
  return binding;
}

/** Records the Slides file in the document's (or heading's) property drawer, updating existing keys in place. */
export function recordSlidesPptxBinding(sourceText: string, binding: SlidesPptxBinding, line?: number): string {
  return recordDrawerProperties(
    sourceText,
    (Object.entries(BINDING_KEYS) as Array<[keyof SlidesPptxBinding, string]>).map(([field, key]) => [key, binding[field]]),
    line,
  );
}

/** Sets non-empty values in the document's (or heading's) property drawer, updating existing keys in place. */
function recordDrawerProperties(sourceText: string, entries: Array<readonly [string, string | undefined]>, line?: number): string {
  const lineEnding = sourceText.includes("\r\n") ? "\r\n" : "\n";
  const target = drawerTarget(sourceText.replace(/\r\n?/g, "\n"), line);
  const { lines } = target;
  const values = entries
    .map(([key, value]) => [key, String(value ?? "").replace(/[\r\n]+/g, " ").trim()] as const)
    .filter(([, value]) => value !== "");
  if (target.headingIndex !== undefined) {
    for (const [key, value] of values) upsertHeadlinePropertyInLines(lines, target.headingIndex, key, value);
    return lines.join(lineEnding);
  }
  if (!target.drawer) {
    lines.splice(0, 0, ":PROPERTIES:", ...values.map(([key, value]) => `:${key}: ${value}`), ":END:");
    return lines.join(lineEnding);
  }
  let end = target.drawer.end;
  for (const [key, value] of values) {
    let replaced = false;
    for (const alias of nameAliases(key)) {
      const prefix = `:${alias}:`;
      for (let index = target.drawer.start + 1; index < end && !replaced; index += 1) {
        if ((lines[index] ?? "").trim().toUpperCase().startsWith(prefix)) {
          lines[index] = `${prefix} ${value}`;
          replaced = true;
        }
      }
      if (replaced) break;
    }
    if (!replaced) {
      lines.splice(end, 0, `:${key}: ${value}`);
      end += 1;
    }
  }
  return lines.join(lineEnding);
}

/**
 * The Drive file a Google destination last published from this document or
 * heading, in the same properties the Celorga app reads and writes
 * (ORG2_PUBLISH_GOOGLE_DOCS_FILE_ID and so on).
 */
export type DrivePublicationBinding = {
  fileId?: string;
  url?: string;
  version?: string;
  publishedAt?: string;
  account?: string;
  oauthClient?: string;
};

export const GOOGLE_DRIVE_PROPERTY_STEMS = {
  "google-docs": "ORG2_PUBLISH_GOOGLE_DOCS",
  "google-slides": GOOGLE_SLIDES_PROPERTY_STEM,
  "google-sheets": "ORG2_PUBLISH_GOOGLE_SHEETS",
  "google-drive-pdf": "ORG2_PUBLISH_GOOGLE_DRIVE_PDF",
} as const;

const DRIVE_BINDING_SUFFIXES: Record<keyof DrivePublicationBinding, string> = {
  fileId: "FILE_ID",
  url: "URL",
  version: "VERSION",
  publishedAt: "PUBLISHED_AT",
  account: "ACCOUNT",
  oauthClient: "OAUTH_CLIENT",
};

export function readDrivePublicationBinding(
  sourceText: string,
  destination: keyof typeof GOOGLE_DRIVE_PROPERTY_STEMS,
  line?: number,
): DrivePublicationBinding {
  const target = drawerTarget(sourceText.replace(/\r\n?/g, "\n"), line);
  const stem = GOOGLE_DRIVE_PROPERTY_STEMS[destination];
  const binding: DrivePublicationBinding = {};
  for (const [field, suffix] of Object.entries(DRIVE_BINDING_SUFFIXES) as Array<[keyof DrivePublicationBinding, string]>) {
    const value = drawerValue(target, `${stem}_${suffix}`);
    if (value) binding[field] = value;
  }
  return binding;
}

export function recordDrivePublicationBinding(
  sourceText: string,
  destination: keyof typeof GOOGLE_DRIVE_PROPERTY_STEMS,
  binding: DrivePublicationBinding,
  line?: number,
): string {
  const stem = GOOGLE_DRIVE_PROPERTY_STEMS[destination];
  return recordDrawerProperties(
    sourceText,
    (Object.entries(DRIVE_BINDING_SUFFIXES) as Array<[keyof DrivePublicationBinding, string]>)
      .map(([field, suffix]) => [`${stem}_${suffix}`, binding[field]]),
    line,
  );
}

// ---------------------------------------------------------------- Google Drive

type DriveV2File = {
  id?: string;
  title?: string;
  mimeType?: string;
  modifiedDate?: string;
  version?: string | number;
  alternateLink?: string;
  etag?: string;
  labels?: { trashed?: boolean };
  capabilities?: { canEdit?: boolean };
  lastModifyingUser?: { displayName?: string; isAuthenticatedUser?: boolean };
};

const V2_FIELDS = "id,title,mimeType,modifiedDate,version,alternateLink,etag,labels(trashed),capabilities(canEdit),lastModifyingUser(displayName,isAuthenticatedUser)";

/**
 * Where one comment thread sits after a replacement.
 *
 * Drive keeps comments, anchors included, when the media of a Slides file is
 * replaced. A deck converted from PowerPoint names its slides p1, p2, ... by
 * position, so a comment stays on the slide with the same number, whatever
 * that slide holds after the replacement.
 */
export type SlidesCommentLanding = {
  author: string;
  resolved: boolean;
  /** The comment text, whitespace collapsed and cut to 70 characters. */
  comment: string;
  /** The 1-based slide number the comment is anchored to, when the anchor names one. */
  slide?: number;
  /** The anchored Slides page when it is not a numbered slide (pN). */
  anchorPage?: string;
  /** That slide's title in the Slides file now; absent when the current deck could not be read. */
  oldTitle?: string;
  /** That slide's title in the uploaded deck; absent when the new deck has fewer slides. */
  newTitle?: string;
  /** True when the slide's title differs between the two decks, so the comment may sit on unrelated content. */
  titleChanged?: boolean;
  afterReplace: string;
};

export type SlidesPptxRemoteState = {
  fileId: string;
  name?: string;
  url?: string;
  version?: string;
  modifiedTime?: string;
  lastModifiedBy?: string;
  comments: boolean;
  /** Every comment thread (resolved ones included) and where it lands after the replacement. */
  commentThreads?: SlidesCommentLanding[];
  /** Why the current deck's slide titles are missing from commentThreads, when they are. */
  oldTitlesUnavailable?: string;
  /** Set when the slides changed in Google Slides after the recorded upload. */
  editedSinceLastUpload?: boolean;
  /** Why a later modifiedTime was not counted as a Slides edit. */
  modifiedWithoutSlideEdits?: string;
  /** Reasons a replacement is refused. */
  blocked: string[];
  etag?: string;
};

export type SlidesPptxDriveOptions = {
  accessToken: string;
  fetchImpl?: typeof fetch;
  /** Waits between metadata reads while Drive finishes converting; injectable for tests. */
  sleep?: (milliseconds: number) => Promise<void>;
  settleIntervalMs?: number;
  settleLimitMs?: number;
};

function driveRequest(options: SlidesPptxDriveOptions) {
  const accessToken = String(options.accessToken || "").trim();
  if (!accessToken) throw new Error("Google Slides publishing requires an access token");
  const request = options.fetchImpl || globalThis.fetch;
  if (typeof request !== "function") throw new Error("Google Slides publishing requires a fetch implementation");
  return {
    authorization: `Bearer ${accessToken}`,
    async json<T>(url: string, init: RequestInit, operation: string): Promise<T> {
      const response = await request(url, init);
      const body = await response.text();
      if (!response.ok) {
        const detail = body.trim().slice(0, 1_000).split(accessToken).join("[redacted]");
        throw Object.assign(new Error(`Google Drive ${operation} failed (${response.status})${detail ? `: ${detail}` : ""}`), { status: response.status });
      }
      try {
        const parsed: unknown = body ? JSON.parse(body) : {};
        if (!parsed || typeof parsed !== "object") throw new Error("not an object");
        return parsed as T;
      } catch {
        throw new Error(`Google Drive ${operation} returned invalid JSON`);
      }
    },
    async bytes(url: string, init: RequestInit, operation: string): Promise<Buffer> {
      const response = await request(url, init);
      if (!response.ok) {
        const detail = (await response.text()).trim().slice(0, 1_000).split(accessToken).join("[redacted]");
        throw new Error(`Google Drive ${operation} failed (${response.status})${detail ? `: ${detail}` : ""}`);
      }
      return Buffer.from(await response.arrayBuffer());
    },
  };
}

type DriveComment = {
  author?: { displayName?: string };
  content?: string;
  resolved?: boolean;
  anchor?: string;
  deleted?: boolean;
};

const MAX_COMMENT_PAGES = 50;

/** Every comment thread on the file, resolved ones included. */
async function commentThreads(drive: ReturnType<typeof driveRequest>, fileId: string): Promise<DriveComment[]> {
  const threads: DriveComment[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_COMMENT_PAGES; page += 1) {
    const query = new URLSearchParams({
      includeDeleted: "false",
      pageSize: "100",
      fields: "nextPageToken,comments(author(displayName),content,resolved,anchor,deleted)",
      ...(pageToken ? { pageToken } : {}),
    });
    const body = await drive.json<{ comments?: DriveComment[]; nextPageToken?: string }>(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}/comments?${query}`,
      { method: "GET", headers: { authorization: drive.authorization } },
      "comment check",
    );
    threads.push(...(Array.isArray(body.comments) ? body.comments : []).filter((comment) => !comment.deleted));
    pageToken = body.nextPageToken;
    if (!pageToken) return threads;
  }
  throw new Error(`Google Drive returned more than ${MAX_COMMENT_PAGES * 100} comments for ${fileId}; refusing to guess where they land`);
}

/** The Slides file as it is now, read from a PowerPoint export. */
async function exportCurrentDeck(drive: ReturnType<typeof driveRequest>, fileId: string): Promise<PptxInspection> {
  const query = new URLSearchParams({ mimeType: PPTX_MEDIA_TYPE });
  const bytes = await drive.bytes(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}/export?${query}`,
    { method: "GET", headers: { authorization: drive.authorization } },
    "export of the current deck",
  );
  return inspectPptx(bytes);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function quoteTitle(title: string | undefined): string {
  return title ? `"${title}"` : "(untitled)";
}

/** Where a comment sits after the replacement; see SlidesCommentLanding. */
export function slidesCommentLanding(thread: DriveComment, newTitles: string[], oldTitles?: string[]): SlidesCommentLanding {
  let anchor: { page?: unknown; pages?: unknown } = {};
  try {
    const parsed: unknown = JSON.parse(thread.anchor || "{}");
    if (parsed && typeof parsed === "object") anchor = parsed as typeof anchor;
  } catch {
    // An unreadable anchor is treated as not tied to a slide.
  }
  const page = typeof anchor.page === "string"
    ? anchor.page
    : Array.isArray(anchor.pages) && typeof anchor.pages[0] === "string" ? anchor.pages[0] : undefined;
  // A slide is pN; a shape on it is pN_iM.
  const match = /^p(\d+)(?:_i\d+)?$/.exec(page ?? "") ?? (page ? null : /"p(\d+)(?:_i\d+)?"/.exec(thread.anchor ?? ""));
  const slide = match ? Number(match[1]) : undefined;
  const base = {
    author: thread.author?.displayName ?? "",
    resolved: Boolean(thread.resolved),
    comment: (thread.content ?? "").split(/\s+/).filter(Boolean).join(" ").slice(0, 70),
  };
  if (slide === undefined) {
    return {
      ...base,
      ...(page ? { anchorPage: page } : {}),
      afterReplace: page ? `not tied to a numbered slide (anchored to Slides page ${page})` : "not tied to a slide",
    };
  }
  const oldTitle = oldTitles && slide <= oldTitles.length ? oldTitles[slide - 1] : undefined;
  const newTitle = slide <= newTitles.length ? newTitles[slide - 1] : undefined;
  const titleChanged = oldTitles !== undefined && newTitle !== undefined && oldTitle !== newTitle;
  const now = oldTitles === undefined ? "" : oldTitle === undefined ? ", which the current deck does not have" : `, now ${quoteTitle(oldTitle)}`;
  const after = newTitle === undefined ? "the new deck does not have that slide" : `after the replacement ${quoteTitle(newTitle)}`;
  return {
    ...base,
    slide,
    ...(oldTitle !== undefined ? { oldTitle } : {}),
    ...(newTitle !== undefined ? { newTitle } : {}),
    ...(oldTitles !== undefined ? { titleChanged } : {}),
    afterReplace: `slide ${slide}${now}; ${after}${titleChanged ? " (different slide)" : ""}`,
  };
}

function slidesLink(fileId: string): string {
  return `https://docs.google.com/presentation/d/${encodeURIComponent(fileId)}/edit`;
}

async function readV2File(drive: ReturnType<typeof driveRequest>, fileId: string): Promise<DriveV2File> {
  const query = new URLSearchParams({ supportsAllDrives: "true", fields: V2_FIELDS });
  return await drive.json<DriveV2File>(
    `https://www.googleapis.com/drive/v2/files/${encodeURIComponent(fileId)}?${query}`,
    { method: "GET", headers: { authorization: drive.authorization } },
    "metadata check",
  );
}

export type SlidesPptxTargetCheckOptions = SlidesPptxDriveOptions & {
  discardSlidesEdits?: boolean;
  /** Replace even though the file has comments; each stays on the slide with the same number. */
  keepComments?: boolean;
  /** Slide titles of the deck about to be uploaded, used to show where each comment lands. */
  newTitles?: string[];
};

/**
 * Reads the Slides file a replacement would overwrite and lists what blocks it:
 * not a Slides file, trashed, not editable, has comments (unless keepComments),
 * or edited in Slides since the recorded upload. When the file has comments,
 * each thread is listed with the slide it stays on and that slide's title in
 * the current and the new deck.
 */
export async function checkSlidesPptxTarget(
  fileId: string,
  binding: SlidesPptxBinding,
  options: SlidesPptxTargetCheckOptions,
): Promise<SlidesPptxRemoteState> {
  const drive = driveRequest(options);
  const current = await readV2File(drive, fileId);
  const blocked: string[] = [];
  if (current.mimeType !== GOOGLE_SLIDES_MIME_TYPE) blocked.push(`the target file is ${current.mimeType || "of an unknown type"}, not a Google Slides file`);
  if (current.labels?.trashed) blocked.push("the Google Slides file is in the trash");
  if (current.capabilities?.canEdit === false) blocked.push("the connected Google account cannot edit the Google Slides file");
  const threads = await commentThreads(drive, fileId);
  const hasComments = threads.length > 0;
  const recordedFor = binding.fileId === fileId ? binding.modifiedTime : undefined;
  const modifiedSinceLastUpload = recordedFor !== undefined && current.modifiedDate !== undefined
    ? Date.parse(current.modifiedDate) !== Date.parse(recordedFor)
    : undefined;
  // One export serves both the comment titles and the edit check.
  let exported: Promise<PptxInspection> | undefined;
  const exportOnce = () => (exported ??= exportCurrentDeck(drive, fileId));
  let landings: SlidesCommentLanding[] | undefined;
  let oldTitlesUnavailable: string | undefined;
  if (hasComments) {
    let oldTitles: string[] | undefined;
    if (current.mimeType === GOOGLE_SLIDES_MIME_TYPE && threads.some((thread) => /"p\d+(?:_i\d+)?"/.test(thread.anchor ?? ""))) {
      try {
        oldTitles = (await exportOnce()).titles;
      } catch (error) {
        oldTitlesUnavailable = `the current deck's slide titles could not be read: ${errorText(error)}`.slice(0, 300);
      }
    }
    landings = threads.map((thread) => slidesCommentLanding(thread, options.newTitles ?? [], oldTitles));
    if (!options.keepComments) {
      const count = `${threads.length} comment thread${threads.length === 1 ? "" : "s"}`;
      blocked.push(`the Google Slides file has ${count}; a replacement keeps each on the slide with the same number, whatever that slide then holds (see the comment list); pass --keep-comments to replace anyway`);
    }
  }
  // Comments and the tail of Drive's own conversion move modifiedTime too, so a
  // later time is an edit only when the slides themselves differ from the export
  // recorded after the upload.
  let editedSinceLastUpload = modifiedSinceLastUpload;
  let modifiedWithoutSlideEdits: string | undefined;
  if (modifiedSinceLastUpload && binding.fileId === fileId && binding.slidesContentSha256 && current.mimeType === GOOGLE_SLIDES_MIME_TYPE) {
    try {
      if ((await exportOnce()).contentSha256 === binding.slidesContentSha256) {
        editedSinceLastUpload = false;
        modifiedWithoutSlideEdits = `Drive changed the file at ${current.modifiedDate}, but the slides match the last upload (a comment or Drive's own conversion)`;
      }
    } catch {
      // Without an export, a later modifiedTime still counts as an edit.
    }
  }
  if (editedSinceLastUpload && !options.discardSlidesEdits) {
    const who = current.lastModifyingUser?.displayName ? ` by ${current.lastModifyingUser.displayName}` : "";
    blocked.push(`the Google Slides file was edited after the last upload (${current.modifiedDate}${who}); pass --discard-slides-edits to overwrite those edits`);
  }
  return {
    fileId,
    ...(current.title ? { name: current.title } : {}),
    url: current.alternateLink || slidesLink(fileId),
    ...(current.version !== undefined ? { version: String(current.version) } : {}),
    ...(current.modifiedDate ? { modifiedTime: current.modifiedDate } : {}),
    ...(current.lastModifyingUser?.displayName ? { lastModifiedBy: current.lastModifyingUser.displayName } : {}),
    comments: hasComments,
    ...(landings ? { commentThreads: landings } : {}),
    ...(oldTitlesUnavailable ? { oldTitlesUnavailable } : {}),
    ...(editedSinceLastUpload !== undefined ? { editedSinceLastUpload } : {}),
    ...(modifiedWithoutSlideEdits ? { modifiedWithoutSlideEdits } : {}),
    blocked,
    ...(current.etag ? { etag: current.etag } : {}),
  };
}

/** Drive keeps moving modifiedTime for a few seconds after converting an upload; read it once two reads agree. */
async function settledFile(drive: ReturnType<typeof driveRequest>, fileId: string, options: SlidesPptxDriveOptions): Promise<DriveV2File> {
  const sleep = options.sleep ?? ((milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  const interval = options.settleIntervalMs ?? 4_000;
  const limit = options.settleLimitMs ?? 40_000;
  let current = await readV2File(drive, fileId);
  for (let waited = 0; waited < limit; waited += interval) {
    await sleep(interval);
    const again = await readV2File(drive, fileId);
    if (again.modifiedDate === current.modifiedDate && String(again.version ?? "") === String(current.version ?? "")) return again;
    current = again;
  }
  return current;
}

function multipart(boundary: string, metadata: Record<string, unknown>, media: Buffer): ArrayBuffer {
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: ${PPTX_MEDIA_TYPE}\r\n\r\n`),
    media,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const bytes = new Uint8Array(body.length);
  bytes.set(body);
  return bytes.buffer;
}

/**
 * Drive v2's ETag follows modifiedTime, and the media half of a multipart PUT
 * can move it before the If-Match on the metadata half is checked: Drive then
 * answers 412 although it has stored the new slides. Read the file back and,
 * when its slides are the uploaded deck's, set the properties in a second call.
 */
async function recoverPreconditionFailure(
  drive: ReturnType<typeof driveRequest>,
  fileId: string,
  deck: PptxInspection,
  properties: Array<{ key: string; value: string; visibility: string }>,
  before: SlidesPptxRemoteState,
  failure: Error,
  options: SlidesPptxDriveOptions,
): Promise<DriveV2File> {
  const refuse = (why: string) => new Error(`${failure.message}\nThe Google Slides file does not hold the new deck (${why}); nothing was recorded. Preview again before retrying.`);
  const settled = await settledFile(drive, fileId, options);
  if (before.modifiedTime && settled.modifiedDate && Date.parse(settled.modifiedDate) === Date.parse(before.modifiedTime)) {
    throw refuse("the file has not changed since the check");
  }
  let current: PptxInspection;
  try {
    current = await exportCurrentDeck(drive, fileId);
  } catch (error) {
    throw refuse(`its slides could not be read back: ${errorText(error)}`.slice(0, 400));
  }
  if (current.slideCount !== deck.slideCount) throw refuse(`it has ${current.slideCount} slides, the deck ${deck.slideCount}`);
  const differs = deck.slideTexts.findIndex((text, index) => text !== current.slideTexts[index]);
  if (differs >= 0) throw refuse(`slide ${differs + 1} has different text`);
  const query = new URLSearchParams({ supportsAllDrives: "true", fields: V2_FIELDS });
  return await drive.json<DriveV2File>(
    `https://www.googleapis.com/drive/v2/files/${encodeURIComponent(fileId)}?${query}`,
    {
      method: "PATCH",
      headers: { authorization: drive.authorization, "content-type": "application/json; charset=UTF-8" },
      body: JSON.stringify({ properties }),
    },
    "property update after the replacement",
  );
}

export type PublishPptxToGoogleSlidesOptions = SlidesPptxDriveOptions & {
  /** Slides file to replace in place; omitted creates a new Slides file. */
  documentId?: string;
  folderId?: string;
  binding?: SlidesPptxBinding;
  discardSlidesEdits?: boolean;
  /** Replace even though the Slides file has comments; each stays on the slide with the same number. */
  keepComments?: boolean;
};

export type PptxGoogleSlidesPublicationResult = GoogleWorkspacePublicationResult & {
  inputMediaType: typeof PPTX_MEDIA_TYPE;
  /** Comment threads kept on the replaced file, with the slide each one sits on. */
  commentThreads?: SlidesCommentLanding[];
  /** Set when a failed replacement turned out to have landed and was completed. */
  recovered?: string;
  /** What to record in the note so the next publish replaces this file. */
  binding: Required<Pick<SlidesPptxBinding, "fileId" | "url" | "publishedAt" | "pptxSha256">> & SlidesPptxBinding;
};

/** Uploads the PowerPoint file as a new Google Slides file, or replaces an existing one in place. */
export async function publishPptxToGoogleSlides(
  publication: PreparedPublishedDocument,
  deck: PptxInspection,
  options: PublishPptxToGoogleSlidesOptions,
): Promise<PptxGoogleSlidesPublicationResult> {
  if (deck.findings.length) throw new Error(`The PowerPoint file has findings; fix them before publishing:\n- ${deck.findings.join("\n- ")}`);
  if (deck.byteLength > GOOGLE_DRIVE_MULTIPART_MAX_BYTES) {
    throw new Error(`Google Slides publishing currently supports PowerPoint files up to ${GOOGLE_DRIVE_MULTIPART_MAX_BYTES} bytes; this one is ${deck.byteLength}. Compress its images and rebuild it.`);
  }
  const drive = driveRequest(options);
  const boundary = `org2-${deck.sha256.slice(0, 24)}`;
  const appProperties = {
    org2Schema: PUBLISHED_DOCUMENT_SCHEMA,
    org2SourceHash: publication.sourceHash,
    org2ProjectionHash: publication.projectionHash,
    org2ArtifactHash: deck.sha256,
    org2Destination: "google-slides",
  };

  let action: "create" | "update";
  let fileId: string;
  let kept: SlidesCommentLanding[] | undefined;
  let recovered: string | undefined;
  if (options.documentId) {
    const state = await checkSlidesPptxTarget(options.documentId, options.binding ?? {}, { ...options, newTitles: deck.titles });
    kept = state.commentThreads;
    if (state.blocked.length) throw new Error(`Refusing to replace the Google Slides file ${options.documentId}:\n- ${state.blocked.join("\n- ")}`);
    if (!state.etag) throw new Error("Google Drive did not return an ETag for the Google Slides file; refusing an unguarded replacement");
    const query = new URLSearchParams({ uploadType: "multipart", supportsAllDrives: "true", fields: V2_FIELDS });
    const properties = Object.entries(appProperties).map(([key, value]) => ({ key, value, visibility: "PRIVATE" }));
    let updated: DriveV2File;
    try {
      updated = await drive.json<DriveV2File>(
        `https://www.googleapis.com/upload/drive/v2/files/${encodeURIComponent(options.documentId)}?${query}`,
        {
          method: "PUT",
          headers: { authorization: drive.authorization, "content-type": `multipart/related; boundary=${boundary}`, "if-match": state.etag },
          body: multipart(boundary, { properties }, deck.bytes),
        },
        "update",
      );
    } catch (error) {
      if ((error as { status?: unknown }).status !== 412) throw error;
      updated = await recoverPreconditionFailure(drive, options.documentId, deck, properties, state, error as Error, options);
      recovered = "Drive answered 412 (If-Match) but had already replaced the slides with this deck; the publish properties were set in a second call";
    }
    action = "update";
    fileId = updated.id || options.documentId;
  } else {
    const query = new URLSearchParams({ uploadType: "multipart", supportsAllDrives: "true", fields: "id,mimeType" });
    const created = await drive.json<{ id?: string; mimeType?: string }>(
      `https://www.googleapis.com/upload/drive/v3/files?${query}`,
      {
        method: "POST",
        headers: { authorization: drive.authorization, "content-type": `multipart/related; boundary=${boundary}` },
        body: multipart(boundary, {
          name: publication.manifest.title,
          mimeType: GOOGLE_SLIDES_MIME_TYPE,
          appProperties,
          ...(options.folderId ? { parents: [options.folderId] } : {}),
        }, deck.bytes),
      },
      "create",
    );
    if (!created.id) throw new Error("Google Drive did not return a file ID");
    action = "create";
    fileId = created.id;
  }

  const settled = await settledFile(drive, fileId, options);
  if (settled.mimeType && settled.mimeType !== GOOGLE_SLIDES_MIME_TYPE) {
    throw new Error(`Google Drive stored ${fileId} as ${settled.mimeType}, not Google Slides`);
  }
  let slidesContentSha256: string | undefined;
  try {
    slidesContentSha256 = (await exportCurrentDeck(drive, fileId)).contentSha256;
  } catch {
    // The next publish falls back to comparing modifiedTime alone.
  }
  const url = settled.alternateLink || slidesLink(fileId);
  const version = settled.version !== undefined ? String(settled.version) : undefined;
  return {
    $schema: GOOGLE_SLIDES_PUBLICATION_SCHEMA,
    destination: "google-slides",
    action,
    fileId,
    name: settled.title || publication.manifest.title,
    ...(version ? { version } : {}),
    ...(settled.modifiedDate ? { modifiedTime: settled.modifiedDate } : {}),
    webViewLink: url,
    sourceHash: publication.sourceHash,
    projectionHash: publication.projectionHash,
    artifactHash: deck.sha256,
    inputMediaType: PPTX_MEDIA_TYPE,
    ...(kept ? { commentThreads: kept } : {}),
    ...(recovered ? { recovered } : {}),
    binding: {
      fileId,
      url,
      ...(version ? { version } : {}),
      publishedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
      ...(settled.modifiedDate ? { modifiedTime: settled.modifiedDate } : {}),
      pptxSha256: deck.sha256,
      ...(slidesContentSha256 ? { slidesContentSha256 } : {}),
    },
  };
}
