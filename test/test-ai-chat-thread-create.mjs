import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { PassThrough } from "node:stream";
import { waitForThread } from "../dist/activityEvents.js";
import { AI_CHAT_CREATE_THREAD_SCHEMA, queueAIChatThreadCreate } from "../dist/aiChatThreadCreate.js";
import { serveMcp } from "../dist/mcpRuntime.js";

async function mcp(root, requests) {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = "";
  output.setEncoding("utf8");
  output.on("data", (chunk) => { text += chunk; });
  const serving = serveMcp(root, input, output);
  input.end(requests.map((request, index) => JSON.stringify({ jsonrpc: "2.0", id: index + 1, ...request })).join("\n") + "\n");
  await serving;
  return text.trim().split("\n").map((line) => JSON.parse(line));
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), "celorga-thread-create-"));
const state = path.join(root, ".org2");
const live = path.join(state, "openclaw-chat.store", "live");
const existingID = "00000000-0000-4000-8000-0000000000e1";
const existing = { id: existingID, runtime: "codex", destinationID: "builtin.codex", updatedAt: 0, messages: [] };
const transcript = path.join(state, "openclaw-chat.json");
function saveThreads(threads) {
  fs.writeFileSync(transcript, JSON.stringify({ version: 6, threads }));
}
function host(writerID, hostRef, hostName, enabledDestinationIDs, updatedAt = new Date().toISOString()) {
  fs.writeFileSync(path.join(live, `${writerID}.json`), JSON.stringify({
    schema: "org2:ai-chat-live-host:v1", writerID, hostRef, hostName, hostKind: "desktop",
    updatedAt, isOnline: true, enabledDestinationIDs, turns: [],
  }));
}
function cli(...args) {
  return spawnSync(process.execPath, [path.resolve("dist/cli.js"), "thread", ...args, "--dir", root], { encoding: "utf8" });
}

try {
  fs.mkdirSync(live, { recursive: true });
  saveThreads([existing]);
  const existingBytes = fs.readFileSync(transcript, "utf8");
  fs.writeFileSync(path.join(state, "ai-chat-destinations.json"), JSON.stringify({
    schema: "org2:ai-chat-destinations:v1",
    destinations: [
      { id: "builtin.codex", mention: "codex", isEnabled: true },
      { id: "5f0c2a8e-7d1b-4c63-9a2e-1b8f4d6e0a71", name: "Codex on press", mention: "codex-press", isEnabled: true },
    ],
  }));
  host("11111111-1111-4111-8111-111111111111", "desktop-press", "press", ["builtin.codex", "5f0c2a8e-7d1b-4c63-9a2e-1b8f4d6e0a71"]);
  host("22222222-2222-4222-8222-222222222222", "desktop-mba", "Avi-MBA", ["builtin.codex"]);

  // Preview names the host, destination, and new thread without writing anything.
  const args = ["create", "--destination", "@codex-press", "--message", "Reply OK only.", "--title", "Release check", "--idempotency-key", "probe"];
  const preview = cli(...args, "--json");
  assert.equal(preview.status, 0, preview.stderr);
  const planned = JSON.parse(preview.stdout);
  assert.equal(planned.deliveryStatus, "preview");
  assert.equal(planned.turnStatus, "unconfirmed");
  assert.equal(planned.envelope.schema, AI_CHAT_CREATE_THREAD_SCHEMA);
  assert.equal(planned.envelope.destinationID, "5f0c2a8e-7d1b-4c63-9a2e-1b8f4d6e0a71");
  assert.equal(planned.envelope.hostRef, "desktop-press", "the only online host offering the destination is chosen");
  assert.equal(planned.envelope.title, "Release check");
  assert.equal(planned.envelope.authorLabel, "CLI");
  assert.notEqual(planned.threadID, existingID);
  assert.equal(planned.threadID, planned.envelope.threadID);
  assert.equal(fs.existsSync(planned.file), false);

  const applied = cli(...args, "--apply");
  assert.equal(applied.status, 0, applied.stderr);
  assert.equal(applied.stdout.split("\n")[0], planned.threadID, "the new thread ID prints first for scripts");
  assert.match(applied.stdout, /queued new chat on press \(desktop-press, online\)/);
  const bytes = fs.readFileSync(planned.file, "utf8");
  assert.equal(JSON.parse(bytes).threadID, planned.threadID);
  assert.equal(fs.readFileSync(transcript, "utf8"), existingBytes, "existing chats are untouched");

  // A queued first prompt is a user send, never an agent reply, and the new
  // thread is waitable before Celorga creates it.
  const wait = await waitForThread(root, planned.threadID, "reply", { since: new Date(0), timeoutSeconds: 0.1, intervalMs: 10 });
  assert.equal(wait.outcome, "timeout");

  const duplicate = cli(...args, "--apply");
  assert.equal(duplicate.status, 0, duplicate.stderr);
  assert.match(duplicate.stdout, /already queued new chat/);
  assert.equal(fs.readFileSync(planned.file, "utf8"), bytes);
  assert.throws(() => queueAIChatThreadCreate(root, {
    destination: "codex-press", message: "Something else", title: "Release check", idempotencyKey: "probe", apply: true,
  }), /already queues a different chat creation/);

  // Once Celorga has created the chat, a retry reports it as delivered.
  fs.unlinkSync(planned.file);
  saveThreads([existing, { id: planned.threadID.toUpperCase(), runtime: "codex", destinationID: planned.envelope.destinationID, updatedAt: 0, messages: [] }]);
  const delivered = cli(...args, "--apply", "--json");
  assert.equal(delivered.status, 0, delivered.stderr);
  assert.equal(JSON.parse(delivered.stdout).deliveryStatus, "delivered");
  assert.equal(fs.existsSync(planned.file), false);
  saveThreads([existing]);

  // Without --message the request creates an empty chat and asks for no turn.
  const empty = queueAIChatThreadCreate(root, { destination: "5f0c2a8e-7d1b-4c63-9a2e-1b8f4d6e0a71" });
  assert.equal(empty.envelope.content, "");
  assert.equal(empty.turnStatus, "not-requested");
  assert.notEqual(empty.threadID, planned.threadID);

  // Two hosts offer builtin.codex, so the caller must pick one.
  const ambiguous = cli("create", "--destination", "codex", "--apply");
  assert.notEqual(ambiguous.status, 0);
  assert.match(ambiguous.stderr, /more than one online Celorga host offers destination builtin\.codex; pass --host/);
  const picked = cli("create", "--destination", "codex", "--host", "avi-mba", "--json");
  assert.equal(picked.status, 0, picked.stderr);
  assert.equal(JSON.parse(picked.stdout).envelope.hostRef, "desktop-mba");

  for (const [extra, pattern] of [
    [["--destination", "nope"], /unknown AI chat destination: nope/],
    [["--destination", "codex-press", "--host", "Avi-MBA"], /does not have destination/],
    [["--destination", "codex", "--host", "elsewhere"], /unknown Celorga host: elsewhere/],
    [["--destination", "codex", "--host", "press", "--request-turn", "codex"], /does not accept --request-turn/],
    [[existingID, "--destination", "codex", "--host", "press"], /takes no thread ID/],
    [[], /--destination is required/],
  ]) {
    const rejected = cli("create", ...extra, "--apply");
    assert.notEqual(rejected.status, 0, extra.join(" "));
    assert.match(rejected.stderr, pattern);
  }

  // A host that stopped heartbeating can still be named; nothing picks it implicitly.
  host("22222222-2222-4222-8222-222222222222", "desktop-mba", "Avi-MBA", ["builtin.codex"], "2026-01-01T00:00:00Z");
  const implicit = cli("create", "--destination", "codex", "--json");
  assert.equal(implicit.status, 0, implicit.stderr);
  assert.equal(JSON.parse(implicit.stdout).envelope.hostRef, "desktop-press");

  const [tools, created] = await mcp(root, [
    { method: "tools/list" },
    { method: "tools/call", params: { name: "celorga_thread_create", arguments: { destination: "codex-press", message: "Over to you.", author: "Research agent", idempotencyKey: "mcp-new" } } },
  ]);
  assert.ok(tools.result.tools.some((tool) => tool.name === "celorga_thread_create"));
  const mcpQueued = JSON.parse(created.result.content[0].text);
  assert.equal(mcpQueued.applied, true);
  assert.equal(mcpQueued.envelope.authorLabel, "Research agent");
  assert.equal(mcpQueued.envelope.hostRef, "desktop-press");
  assert.equal(fs.existsSync(mcpQueued.file), true);
  console.log("thread create CLI tests passed");
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
