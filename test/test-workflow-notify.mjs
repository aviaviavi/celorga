#!/usr/bin/env node
// Quiet automations: a workflow's `notify` setting decides whether each run
// notifies the person. Quiet modes keep runs silent and report a change in the
// automation's health (failing, stopped, recovered) once per transition. This
// test covers the setting's file format and CLI, the run prompt, the health
// replay, the announcement ledger, and the attention digest.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { addAgentRunComment, createAgentRun, iterateAgentRunHeads, renderAgentRunOrg, saveAgentRun, transitionAgentRun } from "../dist/agentRun.js";
import { appleReferenceDateSeconds } from "../dist/openClawThreadState.js";
import { loadWorkflow, parseWorkflowOrg, workflowNotifyRequest, workflowNotifySettings } from "../dist/agentWorkflow.js";
import { buildAttentionDigest } from "../dist/attentionDigest.js";
import {
  evaluateWorkflowRunHealth,
  markWorkflowHealthAnnounced,
  workflowHealthAnnouncedFile,
  workflowHealthRateSample,
  workflowHealthReport,
  workflowHealthTimeLabel,
} from "../dist/workflowHealth.js";

const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "cli.js");
const base = fs.mkdtempSync(path.join(os.tmpdir(), "celorga-workflow-notify-"));
process.env.ORG2_INDEX_HOME = path.join(base, "index-home");
const NOW = new Date("2026-10-26T12:00:00Z");
const minutesAgo = (minutes) => new Date(NOW.getTime() - minutes * 60_000).toISOString();

function corpus(name) {
  const root = path.join(base, name);
  fs.mkdirSync(path.join(root, "notes"), { recursive: true });
  fs.writeFileSync(path.join(root, "celorga.json"), `${JSON.stringify({ corpus: { schema: "org2:corpus:v1", id: `${name}-corpus`, name, kind: "project" }, agendaFiles: ["**/*.org"] }, null, 2)}\n`);
  fs.writeFileSync(path.join(root, "notes", "welcome.org"), "#+TITLE: Welcome\n\n* Notes\n");
  return root;
}

function celorga(root, ...args) {
  return spawnSync(process.execPath, [cli, ...args, "--dir", root, "--json"], { encoding: "utf8" });
}

function command(root, ...args) {
  const result = celorga(root, ...args);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

/** Writes one finished run of a workflow; `minutes` is how long ago it was created. */
function finishedRun(root, workflowId, minutes, failed, reason = "The nightly import could not reach the source.", threadId = undefined) {
  const createdAt = minutesAgo(minutes);
  const finishedAt = minutesAgo(minutes - 1);
  let run = createAgentRun({ title: `Attempt ${minutes}`, goal: "Run the automation.", workflowId, workflowVersion: "1.0.0", now: createdAt });
  run = transitionAgentRun(run, "running", { now: createdAt });
  if (threadId) run = addAgentRunComment(run, "Celorga Automation Scheduler", `AI chat thread: ${threadId}`, createdAt);
  run = failed
    ? transitionAgentRun(run, "failed", { reason, now: finishedAt })
    : transitionAgentRun(run, "completed", { summary: "Finished the pass.", now: finishedAt });
  saveAgentRun(root, run, { expectedRevision: null });
  return run;
}

const outcomes = (pattern) => [...pattern].map((mark, index) => ({ id: `run-${index}`, at: minutesAgo((pattern.length - index) * 60), failed: mark === "x" }));
const DEFAULTS = { consecutiveFailures: 3, failureRate: 30, window: 20 };

try {
  // ---- The reply line a quiet run uses to ask for attention ----
  assert.equal(workflowNotifyRequest("Done.\nORG2_NOTIFY: a new lead appeared"), "a new lead appeared");
  assert.equal(workflowNotifyRequest("  ORG2_NOTIFY:   needs a decision  \nmore"), "needs a decision");
  assert.equal(workflowNotifyRequest("I would write `ORG2_NOTIFY: reason` if needed."), null, "embedded text is not a request");
  assert.equal(workflowNotifyRequest("ORG2_NOTIFY:"), null, "a request needs a reason");
  assert.equal(workflowNotifyRequest("All quiet."), null);

  // ---- The health replay ----
  assert.equal(workflowHealthRateSample(DEFAULTS), 10);
  assert.equal(evaluateWorkflowRunHealth(outcomes("....xx"), DEFAULTS).failing, false, "two failures in a row are below the default streak");
  const streak = evaluateWorkflowRunHealth(outcomes("....xxx"), DEFAULTS);
  assert.equal(streak.failing, true);
  assert.equal(streak.since, outcomes("....xxx")[4].at, "a streak has been failing since its first failed run");
  assert.equal(streak.consecutiveFailures, 3);
  // One failure in three runs is 33%, but too few runs to judge a rate.
  assert.equal(evaluateWorkflowRunHealth(outcomes("..x"), DEFAULTS).failing, false);
  // Three failures in ten runs is exactly 30%, which is not more than 30%.
  assert.equal(evaluateWorkflowRunHealth(outcomes("x...x....x"), DEFAULTS).failing, false);
  const rate = evaluateWorkflowRunHealth(outcomes("x..x..x..x"), DEFAULTS);
  assert.equal(rate.failing, true, "four failures in ten runs is above 30%");
  assert.equal(rate.since, outcomes("x..x..x..x")[9].at, "a rate has been failing since the run that crossed it");
  assert.deepEqual(rate.recent, { size: 10, failed: 4 });
  // A person who tolerates more failures raises the thresholds.
  assert.equal(evaluateWorkflowRunHealth(outcomes("x..x..x..x"), { consecutiveFailures: 3, failureRate: 50, window: 20 }).failing, false);
  // One or two successes do not end a failing episode; three in a row do.
  assert.equal(evaluateWorkflowRunHealth(outcomes("xxx.."), DEFAULTS).failing, true);
  const recovered = evaluateWorkflowRunHealth(outcomes("xxx..."), DEFAULTS);
  assert.equal(recovered.failing, false);
  assert.equal(recovered.recoveredAt, outcomes("xxx...")[5].at);
  // After a recovery the old bad stretch no longer counts toward the rate,
  // so a single later failure does not flip the state back.
  assert.equal(evaluateWorkflowRunHealth(outcomes("xxxxxxxx...x...."), DEFAULTS).failing, false);
  assert.equal(evaluateWorkflowRunHealth(outcomes("xxxxxxxx...xxx"), DEFAULTS).failing, true, "a new streak after recovery fails again");

  // ---- The setting in the workflow file and the CLI ----
  const root = corpus("settings");
  command(root, "workflow", "create", "nightly-import", "--title", "Nightly import", "--prompt", "Import last night's records.",
    "--destination-ref", "builtin.codex", "--schedule", "every 1h", "--now", minutesAgo(600));
  const everyRun = loadWorkflow(root, "nightly-import");
  assert.equal(everyRun.notify, undefined, "an automation notifies for every run unless told otherwise");
  assert.equal(workflowNotifySettings(everyRun).mode, "every-run");
  const file = path.join(root, "workflows", "nightly-import.org");
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /:NOTIFY:/);
  const loudPrompt = command(root, "workflow", "run", "nightly-import").prompt;
  assert.doesNotMatch(loudPrompt, /ORG2_WORKFLOW_NOTIFY|ORG2_NOTIFY/);

  const quiet = command(root, "workflow", "notify", "nightly-import", "--mode", "on-change", "--tell-me-when", "a record fails validation");
  assert.deepEqual(quiet.notify, {
    mode: "on-change", consecutiveFailures: 3, failureRate: 30, window: 20, stoppedAfterIntervals: 3, recovered: false,
    tellMeWhen: "a record fails validation",
  });
  assert.match(fs.readFileSync(file, "utf8"), /^:NOTIFY: on-change$/m, "the mode is a readable property");
  const quietPrompt = command(root, "workflow", "run", "nightly-import").prompt;
  assert.match(quietPrompt, /^ORG2_WORKFLOW_NOTIFY: on-change$/m);
  assert.match(quietPrompt, /The person asked to be told when: a record fails validation/);
  assert.match(quietPrompt, /`ORG2_NOTIFY: reason`/);

  // Thresholds and the recovered notice are editable; other settings are kept.
  const tuned = command(root, "workflow", "notify", "nightly-import", "--failures", "5", "--failure-rate", "50", "--window", "10", "--stopped-after", "4", "--recovered", "on");
  assert.deepEqual(tuned.notify, {
    mode: "on-change", consecutiveFailures: 5, failureRate: 50, window: 10, stoppedAfterIntervals: 4, recovered: true,
    tellMeWhen: "a record fails validation",
  });
  assert.equal(command(root, "workflow", "notify", "nightly-import").notify.recovered, true, "no flags only prints the settings");
  command(root, "workflow", "notify", "nightly-import", "--clear-tell-me-when", "--recovered", "off");
  assert.equal(loadWorkflow(root, "nightly-import").notify.tellMeWhen, undefined);

  // Re-saving the schedule keeps the notification settings; --notify changes only the mode.
  command(root, "workflow", "schedule", "nightly-import", "--cron", "0 * * * *");
  assert.equal(loadWorkflow(root, "nightly-import").notify.mode, "on-change");
  command(root, "workflow", "schedule", "nightly-import", "--cron", "0 * * * *", "--notify", "needs-me");
  const needsMe = loadWorkflow(root, "nightly-import");
  assert.equal(needsMe.notify.mode, "needs-me");
  assert.equal(needsMe.notify.consecutiveFailures, 5);
  const needsMePrompt = command(root, "workflow", "run", "nightly-import").prompt;
  assert.match(needsMePrompt, /^ORG2_WORKFLOW_NOTIFY: needs-me$/m);
  assert.match(needsMePrompt, /Only if you need an answer or a decision/);

  // The readable property is an authoring field: editing it changes the mode.
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(":NOTIFY: needs-me", ":NOTIFY: every-run"));
  assert.equal(loadWorkflow(root, "nightly-import").notify.mode, "every-run");
  assert.throws(() => parseWorkflowOrg(fs.readFileSync(file, "utf8").replace(":NOTIFY: every-run", ":NOTIFY: sometimes")), /notify\.mode/);

  for (const args of [["--mode", "sometimes"], ["--failure-rate", "0"], ["--failure-rate", "101"], ["--window", "1"], ["--recovered", "maybe"], ["--tell-me-when", "x", "--clear-tell-me-when"]]) {
    const rejected = celorga(root, "workflow", "notify", "nightly-import", ...args);
    assert.notEqual(rejected.status, 0, `workflow notify ${args.join(" ")} must be rejected`);
  }
  const created = command(root, "workflow", "create", "lead-watch", "--title", "Lead watch", "--prompt", "Check for new leads.", "--destination-ref", "builtin.codex", "--notify", "on-change");
  assert.equal(created.workflow.notify.mode, "on-change");

  // ---- Run heads: lifecycle fields without parsing every machine-state block ----
  const headsRoot = corpus("heads");
  const first = finishedRun(headsRoot, "nightly-import", 120, true);
  const second = finishedRun(headsRoot, "nightly-import", 60, false);
  const runsDir = path.join(headsRoot, ".org2", "runs");
  // A sync conflict copy and a legacy duplicate carry a run's ID under another file name.
  fs.copyFileSync(path.join(runsDir, `${first.id}.org`), path.join(runsDir, `${first.id}.sync-conflict-20261026-000000-ABCDEFG.org`));
  fs.copyFileSync(path.join(runsDir, `${second.id}.org`), path.join(runsDir, `${second.id}.org2`));
  // An older record without a title heads its file with the whole goal; when
  // that is longer than the bytes read, the record is parsed in full.
  let long = createAgentRun({ goal: `Summarize ${"a very long instruction ".repeat(400)}`, workflowId: "nightly-import", now: minutesAgo(30) });
  long = transitionAgentRun(transitionAgentRun(long, "running", { now: minutesAgo(30) }), "failed", { reason: "Too long.", now: minutesAgo(29) });
  delete long.title;
  assert.ok(renderAgentRunOrg(long).indexOf(":END:") > 4_096);
  saveAgentRun(headsRoot, long, { expectedRevision: null });
  const heads = [...iterateAgentRunHeads(headsRoot)].sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  assert.deepEqual(heads.map((head) => [head.id, head.status, head.workflowId]), [
    [first.id, "failed", "nightly-import"],
    [second.id, "completed", "nightly-import"],
    [long.id, "failed", "nightly-import"],
  ]);
  assert.equal(heads[1].completedAt, second.completedAt);

  // ---- Health, notices, and the announcement ledger ----
  const healthRoot = corpus("health");
  const create = (id, title, ...extra) => command(healthRoot, "workflow", "create", id, "--title", title, "--prompt", "Do the work.",
    "--destination-ref", "builtin.codex", "--state", "draft", ...extra);
  create("failing-quiet", "Record import", "--notify", "on-change");
  create("failing-loud", "Loud import");
  create("failing-needs-me", "Decision desk", "--notify", "needs-me");
  create("steady", "Steady sweep", "--notify", "on-change");
  for (const id of ["failing-quiet", "failing-loud", "failing-needs-me"]) {
    finishedRun(healthRoot, id, 300, false);
    finishedRun(healthRoot, id, 240, true);
    finishedRun(healthRoot, id, 180, true);
    finishedRun(healthRoot, id, 120, true, "The source rejected the import credentials.");
  }
  for (const minutes of [300, 240, 180]) finishedRun(healthRoot, "steady", minutes, false);

  let report = workflowHealthReport(healthRoot, { now: NOW });
  const health = (id) => report.workflows.find((item) => item.workflowId === id);
  assert.equal(health("failing-quiet").state, "failing");
  assert.equal(health("failing-quiet").since, minutesAgo(239));
  assert.equal(health("failing-quiet").reason, "3 runs in a row failed");
  assert.equal(health("failing-quiet").summary,
    `Failing since ${workflowHealthTimeLabel(minutesAgo(239), NOW)} · 3 of the last 4 runs failed · last success ${workflowHealthTimeLabel(minutesAgo(299), NOW)}`);
  assert.deepEqual(health("failing-quiet").runs, { finished: 4, open: 0, recent: { size: 4, failed: 3 }, consecutiveFailures: 3, consecutiveSuccesses: 0 });
  assert.equal(health("failing-quiet").recentFailures.length, 3);
  assert.equal(health("failing-quiet").recentFailures[0].failure, "The source rejected the import credentials.");
  assert.equal(health("steady").state, "healthy");
  assert.equal(health("failing-loud").state, "failing", "health is reported for every automation");
  // Only an automation that notifies on change announces its health.
  assert.deepEqual(report.notices.map((notice) => [notice.workflowId, notice.kind, notice.post]), [["failing-quiet", "failing", true]]);
  const notice = report.notices[0];
  assert.equal(notice.title, "Record import is failing");
  assert.match(notice.body, /^\*Record import is failing\.\* 3 runs in a row failed\.$/m);
  assert.match(notice.body, /The source rejected the import credentials\./);
  assert.equal(notice.fingerprint, health("failing-quiet").fingerprint);

  const single = command(healthRoot, "workflow", "health", "failing-quiet", "--now", NOW.toISOString());
  assert.equal(single.schema, "org2:workflow-health:v1");
  assert.deepEqual(single.workflows.map((item) => item.workflowId), ["failing-quiet"]);
  assert.equal(single.notices.length, 1);
  assert.notEqual(celorga(healthRoot, "workflow", "health", "no-such-automation").status, 0);

  // Marking is a preview until --apply, and a stale fingerprint is not recorded.
  const mark = (...args) => command(healthRoot, "workflow", "health", "--now", NOW.toISOString(), ...args);
  const preview = mark("--mark-announced", `failing-quiet=${notice.fingerprint}`);
  assert.equal(preview.applied, false);
  assert.equal(preview.marked.length, 1);
  assert.equal(fs.existsSync(workflowHealthAnnouncedFile(healthRoot)), false);
  const stale = mark("--mark-announced", "failing-quiet=wfh_000000000000000000000000", "--apply");
  assert.equal(stale.applied, false);
  assert.match(stale.skipped[0].reason, /changed after the notice was read/);
  const notOwner = mark("--mark-announced", `failing-quiet=${notice.fingerprint}`, "--host-ref", "another-host", "--apply");
  assert.equal(notOwner.status, "not-owner", "only the automation host records announcements");
  const applied = mark("--mark-announced", `failing-quiet=${notice.fingerprint}`, "--apply");
  assert.equal(applied.applied, true);
  assert.deepEqual(applied.marked, [{ workflowId: "failing-quiet", fingerprint: notice.fingerprint, state: "failing" }]);

  // The same failing state is announced once, however long it lasts.
  finishedRun(healthRoot, "failing-quiet", 60, true);
  report = workflowHealthReport(healthRoot, { now: NOW });
  assert.equal(health("failing-quiet").state, "failing");
  assert.equal(health("failing-quiet").announced.state, "failing");
  assert.deepEqual(report.notices, []);

  // Recovery is recorded without a message unless the person asked for recovered notices.
  const later = new Date(NOW.getTime() + 6 * 3_600_000);
  const laterAgo = (minutes) => Math.round((NOW.getTime() - later.getTime()) / 60_000) + minutes;
  for (const minutes of [50, 40]) finishedRun(healthRoot, "failing-quiet", laterAgo(minutes), false);
  assert.equal(workflowHealthReport(healthRoot, { now: later }).notices.length, 0, "two successes do not end the failing state");
  finishedRun(healthRoot, "failing-quiet", laterAgo(30), false);
  report = workflowHealthReport(healthRoot, { now: later });
  assert.equal(health("failing-quiet").state, "healthy");
  assert.match(health("failing-quiet").summary, /^Healthy since /);
  assert.deepEqual(report.notices.map((item) => [item.kind, item.post]), [["recovered", false]]);
  command(healthRoot, "workflow", "notify", "failing-quiet", "--recovered", "on");
  report = workflowHealthReport(healthRoot, { now: later });
  assert.deepEqual(report.notices.map((item) => [item.kind, item.post, item.title]), [["recovered", true, "Record import is healthy again"]]);
  assert.equal(markWorkflowHealthAnnounced(healthRoot, [{ workflowId: "failing-quiet", fingerprint: report.notices[0].fingerprint }], { now: later, apply: true }).applied, true);
  assert.deepEqual(workflowHealthReport(healthRoot, { now: later }).notices, []);

  // A new failing episode after the last announcement is announced again.
  for (const minutes of [20, 15, 10]) finishedRun(healthRoot, "failing-quiet", laterAgo(minutes), true);
  report = workflowHealthReport(healthRoot, { now: later });
  assert.deepEqual(report.notices.map((item) => item.kind), ["failing"]);

  // Switching a failing automation to on-change announces the state it is already in.
  command(healthRoot, "workflow", "notify", "failing-loud", "--mode", "on-change");
  report = workflowHealthReport(healthRoot, { now: later });
  assert.deepEqual(report.notices.map((item) => item.workflowId).sort(), ["failing-loud", "failing-quiet"]);

  // ---- Stopped: an active schedule that no longer attempts its occurrences ----
  const stoppedRoot = corpus("stopped");
  for (const [id, schedule] of [["hourly", "every 1h"], ["cron-hourly", "0 * * * *"], ["weekly", "0 9 * * 1"], ["paused-hourly", "every 1h"]]) {
    command(stoppedRoot, "workflow", "create", id, "--title", `Sweep ${id}`, "--prompt", "Sweep.", "--destination-ref", "builtin.codex",
      "--schedule", schedule, "--timezone", "UTC", "--notify", "on-change", "--now", minutesAgo(60 * 24 * 3));
    // The last attempt started four hours ago.
    command(stoppedRoot, "workflow", "run", id, "--trigger", "schedule", "--scheduled-for", minutesAgo(240));
  }
  command(stoppedRoot, "workflow", "pause", "paused-hourly");
  report = workflowHealthReport(stoppedRoot, { now: NOW });
  assert.equal(health("hourly").state, "stopped");
  assert.equal(health("hourly").since, minutesAgo(240));
  assert.match(health("hourly").summary, /^Stopped since .* · at least 3 scheduled runs did not start/);
  assert.match(health("hourly").reason, /1 earlier attempt is still open/);
  assert.equal(health("cron-hourly").state, "stopped");
  assert.equal(health("weekly").state, "healthy", "a weekly schedule has missed nothing in four hours");
  assert.equal(health("paused-hourly").state, "healthy", "a paused automation is not expected to run");
  assert.deepEqual(report.notices.map((item) => [item.workflowId, item.kind]), [["cron-hourly", "stopped"], ["hourly", "stopped"]]);
  assert.match(report.notices[1].body, /^\*Sweep hourly has stopped running\.\*/);
  // Three hours is exactly three missed hourly occurrences; two is not enough.
  assert.equal(workflowHealthReport(stoppedRoot, { now: new Date(NOW.getTime() - 61 * 60_000), workflowId: "hourly" }).workflows[0].state, "healthy");
  command(stoppedRoot, "workflow", "notify", "hourly", "--stopped-after", "6");
  assert.equal(workflowHealthReport(stoppedRoot, { now: NOW, workflowId: "hourly" }).workflows[0].state, "healthy");
  // A new attempt ends the stopped state.
  command(stoppedRoot, "workflow", "run", "cron-hourly", "--trigger", "schedule", "--scheduled-for", minutesAgo(1));
  assert.equal(workflowHealthReport(stoppedRoot, { now: NOW, workflowId: "cron-hourly" }).workflows[0].state, "healthy");

  // ---- Attention digest: one item per unhealthy state, not one per failed run ----
  const digestRoot = corpus("digest");
  const automation = (id, title, ...extra) => command(digestRoot, "workflow", "create", id, "--title", title, "--prompt", "Do the work.",
    "--destination-ref", "builtin.codex", "--state", "draft", ...extra);
  automation("quiet-import", "Quiet import", "--notify", "on-change");
  automation("silent-desk", "Silent desk", "--notify", "needs-me");
  automation("loud-import", "Loud import");
  const failedRuns = {};
  for (const id of ["quiet-import", "silent-desk", "loud-import"]) {
    failedRuns[id] = [30, 20, 10].map((minutes) => finishedRun(digestRoot, id, minutes, true).id);
  }
  // Run chats of the quiet automation: one whose turn failed while its chat
  // was still open, and one whose reply asked for the person and stayed unread.
  const CHAT = { failedTurn: "AAAAAAAA-0000-4000-8000-0000000000A1", asked: "BBBBBBBB-0000-4000-8000-0000000000B2", loudFailedTurn: "CCCCCCCC-0000-4000-8000-0000000000C3" };
  finishedRun(digestRoot, "quiet-import", 9, true, "The destination refused the connection.", CHAT.failedTurn);
  finishedRun(digestRoot, "quiet-import", 8, false, undefined, CHAT.asked);
  finishedRun(digestRoot, "loud-import", 7, true, "The destination refused the connection.", CHAT.loudFailedTurn);
  const stamp = (minutes) => appleReferenceDateSeconds(new Date(NOW.getTime() - minutes * 60_000));
  const chat = (id, title, messages, extra = {}) => ({
    id, title, createdAt: stamp(10), updatedAt: stamp(6), sessionKey: `agent:main:${id}`, messages,
    isPinned: false, isArchived: false, unreadMessageCount: 0, runtime: "codex", destinationID: "builtin.codex", ...extra,
  });
  const prompt = (id, extra = {}) => ({ id, role: "user", content: "Run the automation.", createdAt: stamp(9), deliveryStatus: "sent", ...extra });
  fs.mkdirSync(path.join(digestRoot, ".org2"), { recursive: true });
  fs.writeFileSync(path.join(digestRoot, ".org2", "openclaw-chat.json"), JSON.stringify({ version: 6, selectedThreadID: null, threads: [
    chat(CHAT.failedTurn, "Automation: Quiet import", [prompt("P1", { deliveryStatus: "failed", sendFailure: "The destination refused the connection." })], { storedLatestDeliveryNeedsAttention: true }),
    chat(CHAT.asked, "Automation: Quiet import", [prompt("P2"), { id: "R2", role: "assistant", content: "Found one.\nORG2_NOTIFY: a record failed validation", createdAt: stamp(6), deliveryStatus: "sent" }], { unreadMessageCount: 1 }),
    chat(CHAT.loudFailedTurn, "Automation: Loud import", [prompt("P3", { deliveryStatus: "failed", sendFailure: "The destination refused the connection." })], { storedLatestDeliveryNeedsAttention: true }),
  ] }));

  let digest = await buildAttentionDigest({ root: digestRoot, now: NOW });
  const replies = digest.items.filter((item) => item.category === "reply").map((item) => item.ref).sort();
  assert.deepEqual(replies, [`thread:${CHAT.asked}`, `thread:${CHAT.loudFailedTurn}`].sort(),
    "a quiet run's failed turn is left to health; a quiet run that asked for the person is still listed");
  const failed = digest.items.filter((item) => item.category === "failed");
  const refs = failed.map((item) => item.ref);
  for (const runId of failedRuns["loud-import"]) assert.ok(refs.includes(`run:${runId}`), "an every-run automation still lists each failed run");
  for (const runId of [...failedRuns["quiet-import"], ...failedRuns["silent-desk"]]) assert.ok(!refs.includes(`run:${runId}`), "a quiet automation's failed runs are not listed one by one");
  const healthItems = failed.filter((item) => item.ref.startsWith("workflow:"));
  assert.deepEqual(healthItems.map((item) => [item.ref, item.title]), [["workflow:quiet-import", "Quiet import"]], "needs-me reports no health");
  assert.match(healthItems[0].summary, /^Failing since .* · 4 of the last 5 runs failed · last success /);
  assert.equal(healthItems[0].command, `celorga workflow health quiet-import --dir ${digestRoot}`);
  assert.equal(healthItems[0].delivered, false);

  // Once delivered, the same failing state does not interrupt again, even after more failed runs.
  await buildAttentionDigest({ root: digestRoot, now: NOW, markDelivered: true, apply: true });
  finishedRun(digestRoot, "quiet-import", 5, true);
  digest = await buildAttentionDigest({ root: digestRoot, now: NOW });
  const again = digest.items.filter((item) => item.ref === "workflow:quiet-import");
  assert.equal(again.length, 1);
  assert.equal(again[0].delivered, true, "the failing state keeps its fingerprint while it lasts");
  assert.equal(digest.interrupt, false);
  // The morning brief still carries the one line.
  const brief = await buildAttentionDigest({ root: digestRoot, now: NOW, mode: "brief" });
  assert.ok(brief.notification.fingerprints.includes(again[0].fingerprint));

  console.log("workflow notify tests passed");
} finally {
  fs.rmSync(base, { recursive: true, force: true });
}
