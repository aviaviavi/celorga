import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { isEncodedDataOrgText } from "../dist/encodedData.js";

// `roam db-sync --apply` gives notes a file ID but leaves files that hold
// only encoded data alone: a Beamer deck read a hex screenshot from a fixed
// line, and an inserted ID drawer broke the deck ("Invalid screenshot").
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(repo, "dist", "cli.js");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "celorga-roam-db-sync-"));

try {
  const hexRow = "ffd8ffe000104a46494600010100000100010000ffdb0043000806060706050806".repeat(3);
  const screenshot = [
    "#+TITLE: Sample screen",
    "#+SOURCE: https://example.com/post",
    "Screenshot, JPEG, encoded as hexadecimal for Beamer.",
    "#+begin_example",
    ...Array.from({ length: 40 }, () => hexRow),
    "#+end_example",
    "",
  ].join("\n");
  fs.mkdirSync(path.join(tmpDir, "images"));
  fs.writeFileSync(path.join(tmpDir, "images", "screen.org"), screenshot);
  fs.writeFileSync(path.join(tmpDir, "note.org"), "#+TITLE: Note\n\nOrdinary prose.\n");
  // A property drawer after the title is the file's ID: db-sync must not
  // prepend a second drawer.
  const titledFirst = "#+TITLE: Titled\n#+FILETAGS: :demo:\n:PROPERTIES:\n:ID: 11111111-2222-4333-8444-555555555555\n:END:\n\nProse.\n* Heading\n";
  const titledGap = "#+TITLE: Gap\n\n:PROPERTIES:\n:ID: 66666666-7777-4888-9999-000000000000\n:END:\nProse.\n";
  fs.writeFileSync(path.join(tmpDir, "titled-first.org"), titledFirst);
  fs.writeFileSync(path.join(tmpDir, "titled-gap.org2"), titledGap);
  // A heading's ID is not a file ID.
  fs.writeFileSync(path.join(tmpDir, "heading-only.org"), "#+TITLE: H\n* Heading\n:PROPERTIES:\n:ID: heading-id\n:END:\n");

  assert.equal(isEncodedDataOrgText(screenshot), true);
  assert.equal(isEncodedDataOrgText("#+TITLE: Note\n\nOrdinary prose.\n"), false);
  assert.equal(
    isEncodedDataOrgText(`* Heading\n${hexRow}\n${hexRow}\n`),
    false,
    "a file with headings is a note even when it embeds data",
  );

  const result = JSON.parse(execFileSync(process.execPath, [
    cli, "roam", "db-sync", "--dir", tmpDir, "--recursive", "--apply", "--format", "json",
  ], { encoding: "utf8" }));
  assert.equal(result.appliedCount, 2);
  assert.deepEqual(result.missingFileIds.map((file) => path.basename(file)).sort(), ["heading-only.org", "note.org"]);
  assert.equal(fs.readFileSync(path.join(tmpDir, "titled-first.org"), "utf8"), titledFirst);
  assert.equal(fs.readFileSync(path.join(tmpDir, "titled-gap.org2"), "utf8"), titledGap);
  assert.deepEqual(result.skippedEncodedDataFiles.map((file) => path.basename(file)), ["screen.org"]);
  assert.equal(fs.readFileSync(path.join(tmpDir, "images", "screen.org"), "utf8"), screenshot);
  assert.match(fs.readFileSync(path.join(tmpDir, "note.org"), "utf8"), /^:PROPERTIES:\n:ID: [0-9a-f-]{36}\n:END:\n/);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log("roam db-sync tests passed");
