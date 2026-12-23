#!/usr/bin/env node
// The Context pane's connections, answered by the warm search worker.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "celorga-node-context-")));
const env = { ...process.env, ORG2_INDEX_HOME: fs.mkdtempSync(path.join(os.tmpdir(), "celorga-node-context-index-")) };
const write = (file, text, modified = "2026-03-01T12:00:00Z") => {
  const full = path.join(root, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
  fs.utimesSync(full, new Date(modified), new Date(modified));
  return full;
};
const SAILING = "11111111-1111-4111-8111-111111111111";
const KNOTS = "22222222-2222-4222-8222-222222222222";
const topic = write("notes/20210101120000-sailing.org",
  `:PROPERTIES:\n:ID: ${SAILING}\n:END:\n#+title: Sailing\n\n* Plans\nSee [[file:gear.org][gear]].\n\n* Knots to learn\n:PROPERTIES:\n:ID: ${KNOTS}\n:END:\nBowline first.\n`);
write("notes/gear.org", "#+title: Gear\n\nRope and gloves.\n");
// Synced copies of old daily notes carry a recent modification time.
write("daily/2021-05-02.org", `* First [[id:${SAILING}][sail]]\n`, "2026-06-01T12:00:00Z");
write("daily/2025-07-04.org", `* TODO Book a [[id:${SAILING}][Sailing]] course\n* Practice [[id:${KNOTS}][knots]]\n`, "2026-06-01T12:00:00Z");
// Never links to the topic: only its folder and tag say what it is about.
const lesson = write("views/sailing/2026-02-10-reading-the-wind.org",
  "#+title: Reading the wind\n#+filetags: :sailing:lesson:\n\nFind the no-go zone.\n");
write("notes/trip.org", "#+title: Harbor trip\n\n* Ideas\nMaybe some sailing if the weather holds.\n* Other\nparasailing does not count\n");
write("notes/code.org", `#+title: Sample\n\n#+begin_src org\n[[id:${SAILING}][Sailing]]\n#+end_src\n`);
write("views/connectors/feed.org", "#+title: Feed\n\nSailing club newsletter\n", "2026-06-02T12:00:00Z");
write("views/node-briefs/sailing.org", `#+title: Sailing brief\n\n[[id:${SAILING}][Sailing]]\n`);
fs.writeFileSync(path.join(root, "celorga.json"), JSON.stringify({ ignorePatterns: ["private/**"] }));
write("private/hidden.org", `#+title: Hidden sailing\n\n[[id:${SAILING}][Sailing]]\n`);
write("notes/plain.org", "#+title: Plain page\n\nLinks to [[file:gear.org]].\n");

const worker = spawn("node", ["dist/search-service.js"], { env, stdio: ["pipe", "pipe", "inherit"] });
const lines = readline.createInterface({ input: worker.stdout })[Symbol.asyncIterator]();
let nextID = 0;
async function ask(request) {
  worker.stdin.write(`${JSON.stringify({ id: String(++nextID), rootDir: root, ...request })}\n`);
  const response = JSON.parse((await lines.next()).value);
  assert.equal(response.error, undefined);
  return response;
}
const names = (items) => items.map((item) => item.relativePath);

try {
  // No index exists yet, so the first request builds one.
  const { nodeContext: page } = await ask({ nodeContext: { file: topic, line: 1 } });
  assert.equal(page.focus.id, SAILING);
  assert.equal(page.focus.title, "Sailing");
  assert.deepEqual(names(page.related), [
    "notes/gear.org", "views/sailing/2026-02-10-reading-the-wind.org", "daily/2025-07-04.org", "daily/2021-05-02.org",
  ], "newest first, by the date a note is about");
  const [gear, wind, course] = page.related;
  assert.deepEqual(gear.reasons.map((reason) => reason.kind), ["linked"]);
  assert.deepEqual(wind.reasons, [{ kind: "tag", value: "sailing" }, { kind: "folder", value: "sailing" }]);
  assert.equal(wind.snippet, "Find the no-go zone.");
  assert.equal(course.count, 2);
  assert.equal(course.todo, "TODO");
  assert.equal(course.snippet, "Book a Sailing course");
  assert.equal(course.date, "2025-07-04");
  // Whole words only. A link inside code is text, not a connection.
  assert.deepEqual(names(page.mentions), ["notes/code.org", "notes/trip.org", "views/connectors/feed.org"], "imported feeds come last");
  assert.equal(page.mentions[1].line, 4);
  assert.equal(page.mentions[1].heading, "Ideas");
  assert.deepEqual(page.backlinks.map((link) => [path.basename(link.file), link.line]), [
    ["2021-05-02.org", 0], ["2025-07-04.org", 0], ["2025-07-04.org", 1], ["sailing.org", 2],
  ]);

  // The CLI resolves the same ID links.
  const cli = JSON.parse(execFileSync("node", ["dist/cli.js", "backlinks", "--id", KNOTS, "--dir", root, "--recursive", "--format", "json"], { encoding: "utf8", env }));
  const { nodeContext: knots } = await ask({ nodeContext: { file: topic, line: 13 } });
  assert.equal(knots.focus.title, "Knots to learn");
  assert.deepEqual(knots.backlinks.map((link) => [link.file, link.line]), cli.backlinks.map((link) => [link.file, link.line]));

  // The unlinked lesson leads back to its topic page.
  const { nodeContext: fromLesson } = await ask({ nodeContext: { file: lesson, line: 1 } });
  assert.deepEqual(fromLesson.related.map((item) => [item.title, item.reasons[0].kind]), [["Sailing", "topic"]]);

  // A page needs no ID, and a heading nothing refers to shows its page.
  const { nodeContext: noID } = await ask({ nodeContext: { file: path.join(root, "notes/gear.org"), line: 3 } });
  assert.equal(noID.focus.id, undefined);
  assert.deepEqual(names(noID.related).sort(), ["notes/20210101120000-sailing.org", "notes/plain.org"]);
  const { nodeContext: quiet } = await ask({ nodeContext: { file: path.join(root, "notes/trip.org"), line: 5 } });
  assert.equal(quiet.focus.title, "Harbor trip");
  const { nodeContext: limited } = await ask({ nodeContext: { id: SAILING.toUpperCase(), limit: 1 } });
  assert.deepEqual([limited.related.length, limited.relatedTotal], [1, 4]);
  const { nodeContext: unknown } = await ask({ nodeContext: { file: path.join(root, "gone.org") } });
  assert.equal(unknown.focus, null);

  // Graph nodes are pages, including pages without an ID.
  const { connections: graph } = await ask({ connections: { file: topic, line: 1 } });
  assert.equal(graph.neighborhood.focus.id, SAILING);
  assert.deepEqual(graph.neighborhood.nodes.map((node) => node.label).sort(), ["2021-05-02", "2025-07-04", "Gear", "Sailing", "Sailing brief"]);
  assert.equal(graph.neighborhood.edges.find((edge) => edge.source.endsWith("2025-07-04.org")).count, 2);
  const gearNode = graph.neighborhood.nodes.find((node) => node.label === "Gear");
  const { connections: walked } = await ask({ connections: { id: gearNode.id, depth: 2 } });
  assert.equal(walked.neighborhood.focus.label, "Gear");
  assert.ok(walked.neighborhood.nodes.some((node) => node.label === "Plain page"));
  assert.ok(walked.neighborhood.nodes.some((node) => node.label === "2021-05-02"));

  // A mention found here can be linked by the guarded CLI edit.
  const { connections: found } = await ask({ connections: { file: topic, line: 1, mentions: true } });
  const mention = found.mentions.find((item) => item.file.endsWith("trip.org"));
  assert.equal(mention.text, "sailing");
  execFileSync("node", ["dist/cli.js", "roam", "mention-link", "--dir", root, "--file", mention.file, "--mention", mention.id,
    "--target", SAILING, "--if-revision", mention.revision, "--apply", "--format", "json"], { encoding: "utf8", env });
  assert.match(fs.readFileSync(mention.file, "utf8"), new RegExp(`some \\[\\[id:${SAILING}\\]\\[sailing\\]\\] if`));

  // An edit shows up after the app's index refresh.
  await ask({ refresh: true });
  const { nodeContext: after } = await ask({ nodeContext: { file: topic, line: 1 } });
  assert.ok(names(after.related).includes("notes/trip.org"));
  assert.deepEqual(names(after.mentions), ["notes/code.org", "views/connectors/feed.org"]);
  console.log("node context tests passed");
} finally {
  worker.kill();
}
