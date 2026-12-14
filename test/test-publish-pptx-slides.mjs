import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { GOOGLE_SLIDES_MIME_TYPE, preparePublishedDocument } from "../dist/publishDocument.js";
import {
  PPTX_MEDIA_TYPE,
  inspectPptx,
  publishPptxToGoogleSlides,
  readSlidesPptxBinding,
  recordSlidesPptxBinding,
} from "../dist/publishPptxSlides.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = path.join(repoRoot, "dist", "cli.js");

// A minimal ZIP writer that deflates its entries, as PowerPoint does.
function deflatedZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, text] of Object.entries(entries)) {
    const nameBytes = Buffer.from(name, "utf8");
    const data = Buffer.from(text, "utf8");
    const compressed = zlib.deflateRawSync(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    locals.push(local, nameBytes, compressed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBytes);
    offset += 30 + nameBytes.length + compressed.length;
  }
  const central = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(entries).length, 8);
  end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, central, end]);
}

function slideXml(title, body, { hidden = false } = {}) {
  return `<?xml version="1.0"?><p:sld xmlns:a="a" xmlns:p="p" xmlns:r="r"${hidden ? " show=\"0\"" : ""}><p:cSld><p:spTree>`
    + `<p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>${title}</a:t></a:r></a:p></p:txBody></p:sp>`
    + `<p:sp><p:txBody><a:p><a:r><a:t>${body}</a:t></a:r></a:p></p:txBody></p:sp>`
    + "</p:spTree></p:cSld></p:sld>";
}

function pptx({ slides, notes = [], creator = "", extra = {} }) {
  const entries = {
    "[Content_Types].xml": `<Types><Override ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/></Types>`,
    "ppt/presentation.xml": `<p:presentation xmlns:p="p" xmlns:r="r"><p:sldIdLst>${slides.map((_, index) => `<p:sldId id="${256 + index}" r:id="rId${index + 2}"/>`).join("")}</p:sldIdLst></p:presentation>`,
    "ppt/_rels/presentation.xml.rels": `<Relationships><Relationship Id="rId1" Type="master" Target="slideMasters/slideMaster1.xml"/>${slides.map((_, index) => `<Relationship Id="rId${index + 2}" Type="slide" Target="slides/slide${index + 1}.xml"/>`).join("")}</Relationships>`,
    "docProps/core.xml": `<cp:coreProperties><dc:title>Deck</dc:title><dc:creator>${creator}</dc:creator><cp:lastModifiedBy></cp:lastModifiedBy></cp:coreProperties>`,
    ...extra,
  };
  slides.forEach((slide, index) => { entries[`ppt/slides/slide${index + 1}.xml`] = slide; });
  notes.forEach((note, index) => { entries[`ppt/notesSlides/notesSlide${index + 1}.xml`] = `<p:notes><a:t>${note}</a:t></p:notes>`; });
  return deflatedZip(entries);
}

const cleanDeck = pptx({
  slides: [slideXml("Quarterly plan", "Ship the widget &amp; measure it"), slideXml("Timeline", "March to June")],
  notes: ["Say hello."],
});

// ------------------------------------------------------------- deck checks

const clean = inspectPptx(cleanDeck);
assert.equal(clean.mediaType, PPTX_MEDIA_TYPE);
assert.equal(clean.slideCount, 2);
assert.equal(clean.speakerNoteCount, 1);
assert.deepEqual(clean.titles, ["Quarterly plan", "Timeline"]);
assert.deepEqual(clean.findings, []);
assert.match(clean.sha256, /^[0-9a-f]{64}$/);

const leaky = inspectPptx(pptx({
  slides: [
    slideXml("Sources", "See /Users/example/notes/plan.org and file:notes/plan.org"),
    slideXml("Draft", "[[id:92ba16ea-a2cb-4c2a-895f-6096a23dfaed][plan]] #+TITLE: Plan", { hidden: true }),
  ],
  notes: ["Recorded in ORG2_PUBLISH_GOOGLE_SLIDES_FILE_ID"],
  creator: "Example Author",
  extra: { "ppt/comments/comment1.xml": "<p:cmLst/>" },
}));
const findings = leaky.findings.join("\n");
assert.match(findings, /slide 1: local file path: \/Users\/example\/notes\/plan\.org/);
assert.match(findings, /slide 1: file link/);
assert.match(findings, /slide 2: Org ID link/);
assert.match(findings, /slide 2: unconverted Org markup/);
assert.match(findings, /slide 2: hidden slide/);
assert.match(findings, /speaker notes notesSlide1\.xml: Celorga property/);
assert.match(findings, /review comments/);
assert.match(findings, /dc:creator is set: Example Author/);
assert.throws(() => inspectPptx(Buffer.from("%PDF-1.7 not a deck")), /Not a PowerPoint file/);
assert.throws(() => inspectPptx(deflatedZip({ "word/document.xml": "<w/>" })), /presentation\.xml is missing/);

// ------------------------------------------------------------- note binding

const noteWithDrawer = `:PROPERTIES:
:ID: 11111111-2222-3333-4444-555555555555
:ORG2_PUBLISH_GOOGLE_SLIDES_FILE_ID: slides-old
:CELORGA_PUBLISH_GOOGLE_SLIDES_VERSION: 3
:END:
#+TITLE: Quarterly plan

* Plan
Body.
`;
assert.deepEqual(readSlidesPptxBinding(noteWithDrawer), { fileId: "slides-old", version: "3" });
const recorded = recordSlidesPptxBinding(noteWithDrawer, {
  fileId: "slides-old",
  url: "https://docs.google.com/presentation/d/slides-old/edit",
  version: "9",
  publishedAt: "2026-01-02T03:04:05Z",
  modifiedTime: "2026-01-02T03:04:00.000Z",
  pptxSha256: clean.sha256,
});
assert.equal(recorded.split(":ORG2_PUBLISH_GOOGLE_SLIDES_FILE_ID:").length, 2, "file ID is updated in place");
assert.match(recorded, /:CELORGA_PUBLISH_GOOGLE_SLIDES_VERSION: 9\n/, "an existing CELORGA_ spelling is kept");
assert.doesNotMatch(recorded, /:ORG2_PUBLISH_GOOGLE_SLIDES_VERSION:/);
assert.match(recorded, /:ORG2_PUBLISH_GOOGLE_SLIDES_MODIFIED_TIME: 2026-01-02T03:04:00\.000Z\n:ORG2_PUBLISH_GOOGLE_SLIDES_PPTX_SHA256: [0-9a-f]{64}\n:END:\n#\+TITLE/);
assert.match(recorded, /^:PROPERTIES:\n:ID: 11111111-2222-3333-4444-555555555555\n/);
assert.equal(readSlidesPptxBinding(recorded).modifiedTime, "2026-01-02T03:04:00.000Z");

const bare = recordSlidesPptxBinding("#+TITLE: Plain\n\nText.\n", { fileId: "new-id", url: "https://docs.google.com/presentation/d/new-id/edit" });
assert.match(bare, /^:PROPERTIES:\n:ORG2_PUBLISH_GOOGLE_SLIDES_FILE_ID: new-id\n:ORG2_PUBLISH_GOOGLE_SLIDES_URL: \S+\n:END:\n#\+TITLE: Plain/);

const subtree = recordSlidesPptxBinding("#+TITLE: Talks\n\n* Talk one\nSCHEDULED: <2026-01-05 Mon>\nBody.\n* Talk two\n", { fileId: "talk-one" }, 5);
assert.match(subtree, /\* Talk one\nSCHEDULED: <2026-01-05 Mon>\n:PROPERTIES:\n:ORG2_PUBLISH_GOOGLE_SLIDES_FILE_ID: talk-one\n:END:\nBody\./);
assert.equal(readSlidesPptxBinding(subtree, 5).fileId, "talk-one");
assert.equal(readSlidesPptxBinding(subtree).fileId, undefined);

// ------------------------------------------------------------- Drive uploads

const publication = preparePublishedDocument({ sourceText: "#+TITLE: Quarterly plan\n\n* Plan\nBody.\n", sourcePath: "/tmp/plan.org" });

function fakeDrive(script) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const respond = script(String(url), init, calls);
    return new Response(JSON.stringify(respond.body ?? {}), { status: respond.status ?? 200 });
  };
  return { calls, fetchImpl };
}

const sleeps = [];
const sleep = async (milliseconds) => { sleeps.push(milliseconds); };

{
  // Create: Drive converts the upload; modifiedTime moves once, then settles.
  const times = ["2026-02-01T10:00:01.000Z", "2026-02-01T10:00:04.000Z", "2026-02-01T10:00:04.000Z"];
  let reads = 0;
  const drive = fakeDrive((url, init) => {
    if (init.method === "POST") return { body: { id: "slides-new", mimeType: GOOGLE_SLIDES_MIME_TYPE } };
    const modifiedDate = times[Math.min(reads++, times.length - 1)];
    return { body: { id: "slides-new", title: "Quarterly plan", mimeType: GOOGLE_SLIDES_MIME_TYPE, modifiedDate, version: "4", alternateLink: "https://docs.google.com/presentation/d/slides-new/edit?usp=drivesdk" } };
  });
  const result = await publishPptxToGoogleSlides(publication, clean, { accessToken: "test-token", fetchImpl: drive.fetchImpl, sleep, settleIntervalMs: 10, settleLimitMs: 100 });
  assert.equal(drive.calls[0].init.method, "POST");
  assert.match(drive.calls[0].url, /upload\/drive\/v3\/files\?uploadType=multipart/);
  const body = Buffer.from(drive.calls[0].init.body);
  assert.ok(body.includes(Buffer.from(`"mimeType":"${GOOGLE_SLIDES_MIME_TYPE}"`)));
  assert.ok(body.includes(Buffer.from(`Content-Type: ${PPTX_MEDIA_TYPE}`)));
  assert.ok(body.includes(cleanDeck), "the PowerPoint bytes are uploaded unchanged");
  assert.equal(result.action, "create");
  assert.equal(result.fileId, "slides-new");
  assert.equal(result.binding.modifiedTime, "2026-02-01T10:00:04.000Z", "records modifiedTime only after it settles");
  assert.equal(result.binding.pptxSha256, clean.sha256);
  assert.equal(result.binding.url, "https://docs.google.com/presentation/d/slides-new/edit?usp=drivesdk");
  assert.equal(drive.calls.filter((call) => call.init.method === "GET").length, 3);
}

function replaceScript({ comments = [], modifiedDate = "2026-02-01T10:00:04.000Z", mimeType = GOOGLE_SLIDES_MIME_TYPE } = {}) {
  return fakeDrive((url, init) => {
    if (url.includes("/comments?")) return { body: { comments } };
    if (init.method === "PUT") return { body: { id: "slides-old", mimeType } };
    return { body: { id: "slides-old", title: "Quarterly plan", mimeType, modifiedDate, version: "12", etag: "\"etag-1\"", alternateLink: "https://docs.google.com/presentation/d/slides-old/edit", capabilities: { canEdit: true } } };
  });
}
const binding = { fileId: "slides-old", modifiedTime: "2026-02-01T10:00:04Z", pptxSha256: "0".repeat(64) };

{
  // Replace in place: guarded by comments, Slides edits, and the ETag.
  const drive = replaceScript();
  const result = await publishPptxToGoogleSlides(publication, clean, { accessToken: "test-token", fetchImpl: drive.fetchImpl, sleep, documentId: "slides-old", binding, settleIntervalMs: 10, settleLimitMs: 100 });
  const put = drive.calls.find((call) => call.init.method === "PUT");
  assert.match(put.url, /upload\/drive\/v2\/files\/slides-old\?uploadType=multipart/);
  assert.equal(put.init.headers["if-match"], "\"etag-1\"");
  assert.ok(Buffer.from(put.init.body).includes(cleanDeck));
  assert.equal(result.action, "update");
  assert.equal(result.fileId, "slides-old");
  assert.equal(result.version, "12");
}

{
  const drive = replaceScript({ comments: [{ id: "c1" }] });
  await assert.rejects(
    publishPptxToGoogleSlides(publication, clean, { accessToken: "test-token", fetchImpl: drive.fetchImpl, sleep, documentId: "slides-old", binding }),
    /has comments/,
  );
  assert.equal(drive.calls.some((call) => call.init.method === "PUT"), false);
}

{
  const edited = { modifiedDate: "2026-02-03T09:00:00.000Z" };
  const drive = replaceScript(edited);
  await assert.rejects(
    publishPptxToGoogleSlides(publication, clean, { accessToken: "test-token", fetchImpl: drive.fetchImpl, sleep, documentId: "slides-old", binding }),
    /edited after the last upload.*--discard-slides-edits/,
  );
  assert.equal(drive.calls.some((call) => call.init.method === "PUT"), false);
  const allowed = replaceScript(edited);
  await publishPptxToGoogleSlides(publication, clean, { accessToken: "test-token", fetchImpl: allowed.fetchImpl, sleep, documentId: "slides-old", binding, discardSlidesEdits: true, settleIntervalMs: 10, settleLimitMs: 100 });
  assert.equal(allowed.calls.some((call) => call.init.method === "PUT"), true);
}

{
  const drive = replaceScript({ mimeType: "application/vnd.google-apps.document" });
  await assert.rejects(
    publishPptxToGoogleSlides(publication, clean, { accessToken: "test-token", fetchImpl: drive.fetchImpl, sleep, documentId: "slides-old", binding }),
    /not a Google Slides file/,
  );
  await assert.rejects(
    publishPptxToGoogleSlides(publication, leaky, { accessToken: "test-token", fetchImpl: drive.fetchImpl, sleep }),
    /has findings/,
  );
}

// ------------------------------------------------------------- CLI

const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "celorga-publish-pptx-"));
try {
  const note = path.join(fixtureRoot, "plan.org");
  const deckPath = path.join(fixtureRoot, "plan.pptx");
  const leakyPath = path.join(fixtureRoot, "leaky.pptx");
  fs.writeFileSync(note, recorded);
  fs.writeFileSync(deckPath, cleanDeck);
  fs.writeFileSync(leakyPath, pptx({ slides: [slideXml("Plan", "file:notes/plan.org")] }));
  const run = (...args) => spawnSync(process.execPath, [cliPath, "publish", "document", "--file", note, ...args], {
    cwd: fixtureRoot,
    encoding: "utf8",
    env: { ...process.env, ORG2_GOOGLE_DRIVE_ACCESS_TOKEN: "", CELORGA_GOOGLE_DRIVE_ACCESS_TOKEN: "" },
  });

  const preview = run("--to", "google-slides", "--pptx-file", deckPath, "--format", "json");
  assert.equal(preview.status, 0, preview.stderr || preview.stdout);
  const payload = JSON.parse(preview.stdout);
  assert.equal(payload.applied, false);
  assert.equal(payload.destination.action, "update");
  assert.equal(payload.destination.documentId, "slides-old");
  assert.equal(payload.destination.documentIdSource, "recorded in the note");
  assert.equal(payload.destination.inputMediaType, PPTX_MEDIA_TYPE);
  assert.equal(payload.destination.pptx.slides, 2);
  assert.equal(payload.destination.remote.checked, false);
  assert.deepEqual(payload.destination.blocked, []);
  assert.equal(fs.readFileSync(note, "utf8"), recorded, "a preview does not write the note");

  const text = run("--to", "google-slides", "--pptx-file", deckPath);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /destination: replace Google Slides slides-old in place \(recorded in the note\)/);

  const blocked = run("--to", "google-slides", "--pptx-file", leakyPath, "--format", "json");
  assert.equal(blocked.status, 2);
  assert.match(JSON.parse(blocked.stdout).destination.blocked.join("\n"), /file link/);

  const wrongDestination = run("--to", "google-docs", "--pptx-file", deckPath);
  assert.notEqual(wrongDestination.status, 0);
  assert.match(wrongDestination.stderr, /--pptx-file only applies to --to google-slides/);

  const folderOnRecorded = run("--to", "google-slides", "--pptx-file", deckPath, "--folder-id", "folder-1");
  assert.notEqual(folderOnRecorded.status, 0);
  assert.match(folderOnRecorded.stderr, /--folder-id only applies to a new Slides file/);

  const generatedOverPptx = run("--to", "google-slides", "--document-id", "slides-old", "--replace-existing", "--format", "json");
  assert.notEqual(generatedOverPptx.status, 0);
  assert.match(generatedOverPptx.stderr, /was published from a PowerPoint file; pass --pptx-file/);

  const missingToken = run("--to", "google-slides", "--pptx-file", deckPath, "--apply");
  assert.notEqual(missingToken.status, 0);
  assert.match(missingToken.stderr, /requires ORG2_GOOGLE_DRIVE_ACCESS_TOKEN/);
  assert.equal(fs.readFileSync(note, "utf8"), recorded);
} finally {
  fs.rmSync(fixtureRoot, { recursive: true, force: true });
}

console.log("Google Slides PowerPoint publishing tests passed");
