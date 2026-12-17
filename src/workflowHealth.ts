// Automation health: one state per workflow, derived from its run history.
//
// A quiet automation (`notify.mode` other than `every-run`) does not notify
// for each run. Instead the person hears about a change in health: the
// automation started failing, stopped attempting its schedule, or recovered.
// Health is a deterministic replay of the workflow's finished runs and its
// schedule, so it needs no stored state and can explain itself. The only
// durable record is which state was last announced, so that one transition
// produces one notice.
import crypto from "node:crypto";
import fs from "node:fs";
import {
  iterateAgentRunHeads,
  loadAgentRun,
  type AgentRunHead,
} from "./agentRun.js";
import {
  listWorkflows,
  workflowMissedScheduleOccurrences,
  workflowNotifySettings,
  type AgentWorkflow,
  type AgentWorkflowState,
  type ResolvedWorkflowNotify,
} from "./agentWorkflow.js";
import { automationHostRef } from "./automationHost.js";
import { stateDir } from "./brandNames.js";
import { loadGoalSnapshot } from "./coordination.js";
import { guardedWriteFile, readGuardedFile } from "./guardedFile.js";

export const WORKFLOW_HEALTH_SCHEMA = "org2:workflow-health:v1" as const;
export const WORKFLOW_HEALTH_ANNOUNCED_SCHEMA = "org2:workflow-health-announced:v1" as const;
/** A failing automation is healthy again after this many successful runs in a row. */
export const WORKFLOW_HEALTH_RECOVERY_SUCCESSES = 3;
/** How many of the latest failed runs a health record and its notice cite. */
export const WORKFLOW_HEALTH_RECENT_FAILURES = 3;

export type WorkflowHealthState = "healthy" | "failing" | "stopped";
export type WorkflowHealthNoticeKind = "failing" | "stopped" | "recovered";

/** A finished run, oldest first, as the health replay sees it. */
export interface WorkflowRunOutcome {
  id: string;
  at: string;
  failed: boolean;
}

export interface WorkflowRunHealth {
  failing: boolean;
  /** When the current failing episode began. */
  since?: string;
  /** When the latest failing episode ended. */
  recoveredAt?: string;
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  /** The latest runs, at most `window` of them. */
  recent: { size: number; failed: number };
  lastSuccessAt?: string;
  lastFailureAt?: string;
}

export interface WorkflowHealthFailure {
  runId: string;
  at: string;
  failure?: string;
}

export interface WorkflowHealthNotice {
  workflowId: string;
  kind: WorkflowHealthNoticeKind;
  /** False for a recovery the person chose not to hear about; it is still recorded as announced. */
  post: boolean;
  fingerprint: string;
  title: string;
  /** Org text for one chat message. */
  body: string;
}

export interface WorkflowHealthAnnouncement {
  state: WorkflowHealthState;
  since?: string;
  fingerprint: string;
  announcedAt: string;
}

export interface WorkflowHealth {
  workflowId: string;
  title: string;
  workflowState: AgentWorkflowState;
  notify: ResolvedWorkflowNotify;
  state: WorkflowHealthState;
  /** When the current failing or stopped state began. */
  since?: string;
  /** Why the automation is in this state, as one sentence. */
  reason: string;
  /** One line for lists and notices. */
  summary: string;
  runs: {
    finished: number;
    open: number;
    recent: { size: number; failed: number };
    consecutiveFailures: number;
    consecutiveSuccesses: number;
  };
  lastAttemptAt?: string;
  lastSuccessAt?: string;
  lastFailureAt?: string;
  recoveredAt?: string;
  recentFailures: WorkflowHealthFailure[];
  /** Identity of this state: it changes when the state or its start does. */
  fingerprint: string;
  announced?: WorkflowHealthAnnouncement;
}

export interface WorkflowHealthReport {
  schema: typeof WORKFLOW_HEALTH_SCHEMA;
  generatedAt: string;
  /** The host that owns this corpus's automations and posts health notices. */
  hostRef: string;
  workflows: WorkflowHealth[];
  /** Health changes not yet announced, for automations that notify on change. */
  notices: WorkflowHealthNotice[];
  announcedFile: string;
  announcedRevision: string | null;
}

interface AnnouncedLedger {
  schema: typeof WORKFLOW_HEALTH_ANNOUNCED_SCHEMA;
  workflows: Record<string, WorkflowHealthAnnouncement>;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** Local time as `Dec 12 17:39`, with the year when it is not the current one. */
export function workflowHealthTimeLabel(iso: string, now: Date): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const year = date.getFullYear() === now.getFullYear() ? "" : ` ${date.getFullYear()}`;
  return `${MONTHS[date.getMonth()]} ${date.getDate()}${year} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function clip(text: string, limit: number): string {
  const compact = text.replace(/\s+/gu, " ").trim();
  return compact.length > limit ? `${compact.slice(0, limit - 1)}…` : compact;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/**
 * The fewest recent runs the failure rate is judged on, so that one failure
 * among a handful of runs does not read as a high rate.
 */
export function workflowHealthRateSample(settings: Pick<ResolvedWorkflowNotify, "window" | "consecutiveFailures">): number {
  return Math.min(settings.window, Math.max(settings.consecutiveFailures + 1, Math.ceil(settings.window / 2)));
}

/**
 * Replays finished runs, oldest first. The automation starts failing on a
 * failed run that makes `consecutiveFailures` in a row, or that pushes the
 * failures among the recent runs above `failureRate` percent. It is healthy
 * again after WORKFLOW_HEALTH_RECOVERY_SUCCESSES successes in a row; the rate
 * then counts only runs from that recovery on, so an old bad stretch cannot
 * immediately mark it failing again.
 */
export function evaluateWorkflowRunHealth(
  outcomes: readonly WorkflowRunOutcome[],
  settings: Pick<ResolvedWorkflowNotify, "consecutiveFailures" | "failureRate" | "window">,
): WorkflowRunHealth {
  const sample = workflowHealthRateSample(settings);
  let failing = false;
  let since: string | undefined;
  let recoveredAt: string | undefined;
  let episodeStart = 0;
  let consecutiveFailures = 0;
  let consecutiveSuccesses = 0;
  let streakStartedAt: string | undefined;
  let lastSuccessAt: string | undefined;
  let lastFailureAt: string | undefined;
  for (const [index, outcome] of outcomes.entries()) {
    if (outcome.failed) {
      consecutiveFailures += 1;
      consecutiveSuccesses = 0;
      if (consecutiveFailures === 1) streakStartedAt = outcome.at;
      lastFailureAt = outcome.at;
    } else {
      consecutiveSuccesses += 1;
      consecutiveFailures = 0;
      lastSuccessAt = outcome.at;
    }
    if (!failing && outcome.failed) {
      const from = Math.max(episodeStart, index - settings.window + 1);
      const size = index - from + 1;
      let failed = 0;
      for (let cursor = from; cursor <= index; cursor += 1) if (outcomes[cursor]!.failed) failed += 1;
      if (consecutiveFailures >= settings.consecutiveFailures) {
        failing = true;
        since = streakStartedAt;
      } else if (size >= sample && failed * 100 > settings.failureRate * size) {
        failing = true;
        since = outcome.at;
      }
    } else if (failing && !outcome.failed && consecutiveSuccesses >= WORKFLOW_HEALTH_RECOVERY_SUCCESSES) {
      failing = false;
      since = undefined;
      recoveredAt = outcome.at;
      episodeStart = index - consecutiveSuccesses + 1;
    }
  }
  const recent = outcomes.slice(-settings.window);
  return {
    failing,
    ...(since ? { since } : {}),
    ...(recoveredAt ? { recoveredAt } : {}),
    consecutiveFailures,
    consecutiveSuccesses,
    recent: { size: recent.length, failed: recent.filter((outcome) => outcome.failed).length },
    ...(lastSuccessAt ? { lastSuccessAt } : {}),
    ...(lastFailureAt ? { lastFailureAt } : {}),
  };
}

function healthFingerprint(workflowId: string, state: WorkflowHealthState, since: string | undefined): string {
  return `wfh_${crypto.createHash("sha256").update(JSON.stringify([workflowId, state, since ?? null])).digest("hex").slice(0, 24)}`;
}

/** A schedule that a goal drives is held and released by that goal, so silence is not a stop. */
function scheduleIsGoalDriven(root: string, workflow: AgentWorkflow): boolean {
  if (!workflow.goalRef) return false;
  try { return loadGoalSnapshot(root, workflow.goalRef).value.drive?.workflowRef === workflow.id; } catch { return false; }
}

function stoppedSchedule(
  root: string,
  workflow: AgentWorkflow,
  settings: ResolvedWorkflowNotify,
  now: Date,
): { since: string; missed: number } | null {
  if (workflow.state !== "active" || scheduleIsGoalDriven(root, workflow)) return null;
  let stopped: { since: string; missed: number } | null = null;
  for (const trigger of workflow.triggers) {
    // An event gate decides whether an occurrence runs at all, so a gated schedule may be quiet on purpose.
    if (trigger.type !== "schedule" || !trigger.enabled || trigger.gate) continue;
    const missed = workflowMissedScheduleOccurrences(workflow, trigger, { now: now.toISOString(), limit: settings.stoppedAfterIntervals });
    if (!missed || missed.missed < settings.stoppedAfterIntervals) return null;
    if (!stopped || missed.since > stopped.since) stopped = missed;
  }
  return stopped;
}

function outcomeTime(head: AgentRunHead): string {
  return head.completedAt || head.updatedAt;
}

function workflowHealth(
  root: string,
  workflow: AgentWorkflow,
  heads: readonly AgentRunHead[],
  now: Date,
): WorkflowHealth {
  const settings = workflowNotifySettings(workflow);
  const finished = heads
    .filter((head) => head.status === "completed" || head.status === "failed")
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id));
  const outcomes = finished.map((head) => ({ id: head.id, at: outcomeTime(head), failed: head.status === "failed" }));
  const runHealth = evaluateWorkflowRunHealth(outcomes, settings);
  const open = heads.filter((head) => ["queued", "running", "waiting-approval", "blocked"].includes(head.status)).length;
  const lastAttemptAt = heads.reduce<string | undefined>((latest, head) => !latest || head.createdAt > latest ? head.createdAt : latest, undefined);
  const stopped = stoppedSchedule(root, workflow, settings, now);
  const state: WorkflowHealthState = stopped ? "stopped" : runHealth.failing ? "failing" : "healthy";
  const since = stopped ? stopped.since : runHealth.since;
  const label = (iso: string) => workflowHealthTimeLabel(iso, now);
  const { recent } = runHealth;
  const failureLine = runHealth.consecutiveFailures >= settings.consecutiveFailures
    ? `${plural(runHealth.consecutiveFailures, "run")} in a row failed`
    : `${recent.failed} of the last ${plural(recent.size, "run")} failed`;
  const lastSuccess = runHealth.lastSuccessAt ? `last success ${label(runHealth.lastSuccessAt)}` : "no successful run on record";
  let reason: string;
  let summary: string;
  if (stopped) {
    const missed = `${stopped.missed === settings.stoppedAfterIntervals ? "at least " : ""}${plural(stopped.missed, "scheduled run")}`;
    reason = `No attempt since ${label(stopped.since)}; ${missed} did not start${open ? ` and ${plural(open, "earlier attempt")} ${open === 1 ? "is" : "are"} still open` : ""}`;
    summary = [`Stopped since ${label(stopped.since)}`, `${missed} did not start`, ...(runHealth.failing ? [failureLine] : []), lastSuccess].join(" · ");
  } else if (runHealth.failing) {
    reason = failureLine.charAt(0).toUpperCase() + failureLine.slice(1);
    summary = [`Failing since ${label(runHealth.since!)}`, `${recent.failed} of the last ${plural(recent.size, "run")} failed`, lastSuccess].join(" · ");
  } else if (!outcomes.length) {
    reason = "No run has finished yet";
    summary = "No finished runs yet";
  } else {
    reason = `${recent.size - recent.failed} of the last ${plural(recent.size, "run")} succeeded`;
    summary = [
      runHealth.recoveredAt ? `Healthy since ${label(runHealth.recoveredAt)}` : "Healthy",
      `${recent.size - recent.failed} of the last ${plural(recent.size, "run")} succeeded`,
    ].join(" · ");
  }
  const recentFailures = finished
    .filter((head) => head.status === "failed")
    .slice(-WORKFLOW_HEALTH_RECENT_FAILURES)
    .reverse()
    .map((head): WorkflowHealthFailure => {
      let failure: string | undefined;
      // The failure text lives in the run's machine state; only these few runs are read in full.
      if (state !== "healthy") try { failure = loadAgentRun(root, head.id).failure; } catch { failure = undefined; }
      return { runId: head.id, at: outcomeTime(head), ...(failure ? { failure: clip(failure, 240) } : {}) };
    });
  return {
    workflowId: workflow.id,
    title: workflow.title,
    workflowState: workflow.state,
    notify: settings,
    state,
    ...(since ? { since } : {}),
    reason,
    summary,
    runs: {
      finished: outcomes.length,
      open,
      recent,
      consecutiveFailures: runHealth.consecutiveFailures,
      consecutiveSuccesses: runHealth.consecutiveSuccesses,
    },
    ...(lastAttemptAt ? { lastAttemptAt } : {}),
    ...(runHealth.lastSuccessAt ? { lastSuccessAt: runHealth.lastSuccessAt } : {}),
    ...(runHealth.lastFailureAt ? { lastFailureAt: runHealth.lastFailureAt } : {}),
    ...(runHealth.recoveredAt ? { recoveredAt: runHealth.recoveredAt } : {}),
    recentFailures,
    fingerprint: healthFingerprint(workflow.id, state, since),
  };
}

export function workflowHealthAnnouncedFile(root: string): string {
  return stateDir(root, "workflow-health", "announced.json");
}

function readAnnounced(root: string): { ledger: AnnouncedLedger; revision: string | null; file: string } {
  const file = workflowHealthAnnouncedFile(root);
  if (!fs.existsSync(file)) return { ledger: { schema: WORKFLOW_HEALTH_ANNOUNCED_SCHEMA, workflows: {} }, revision: null, file };
  const snapshot = readGuardedFile(file);
  let parsed: Partial<AnnouncedLedger>;
  try {
    parsed = JSON.parse(snapshot.content) as Partial<AnnouncedLedger>;
  } catch (error) {
    throw new Error(`workflow health ledger is not valid JSON: ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const workflows = parsed.workflows && typeof parsed.workflows === "object" ? parsed.workflows : {};
  return { ledger: { schema: WORKFLOW_HEALTH_ANNOUNCED_SCHEMA, workflows }, revision: snapshot.revision, file };
}

function noticeBody(health: WorkflowHealth, kind: WorkflowHealthNoticeKind, now: Date): string {
  const headline = kind === "recovered"
    ? `*${health.title} is healthy again.*`
    : kind === "stopped"
      ? `*${health.title} has stopped running.*`
      : `*${health.title} is failing.*`;
  const lines = [`${headline} ${health.reason}.`, "", health.summary];
  if (kind !== "recovered" && health.recentFailures.length) {
    lines.push("", "Latest failed runs:");
    for (const failure of health.recentFailures) {
      lines.push(`- =${failure.runId}= (${workflowHealthTimeLabel(failure.at, now)})${failure.failure ? `: ${failure.failure}` : ""}`);
    }
  }
  lines.push("", kind === "recovered"
    ? "Runs stay silent while it is healthy."
    : "Runs stay silent. You will not hear about this again unless the state changes.");
  return lines.join("\n");
}

/**
 * The notice a health state still owes, if any. Only automations that notify
 * on change announce health. An unhealthy state is announced once: again only
 * after the state changes, or a new episode begins after the last notice.
 */
export function pendingWorkflowHealthNotice(
  health: WorkflowHealth,
  announced: WorkflowHealthAnnouncement | undefined,
  now: Date = new Date(),
): WorkflowHealthNotice | null {
  if (health.notify.mode !== "on-change") return null;
  let kind: WorkflowHealthNoticeKind;
  if (health.state === "healthy") {
    if (!announced || announced.state === "healthy") return null;
    kind = "recovered";
  } else {
    const newEpisode = Boolean(announced && health.since && Date.parse(health.since) > Date.parse(announced.announcedAt));
    if (announced && announced.state === health.state && !newEpisode) return null;
    kind = health.state;
  }
  return {
    workflowId: health.workflowId,
    kind,
    post: kind !== "recovered" || health.notify.recovered,
    fingerprint: health.fingerprint,
    title: kind === "recovered" ? `${health.title} is healthy again` : kind === "stopped" ? `${health.title} has stopped running` : `${health.title} is failing`,
    body: noticeBody(health, kind, now),
  };
}

export interface WorkflowHealthOptions {
  now?: Date;
  /** Report only this workflow. */
  workflowId?: string;
  /** Skip the run scan unless a workflow is quiet; callers that only serve quiet automations pass this. */
  quietOnly?: boolean;
}

/** Health for every workflow in the corpus, or for one. Reads only. */
export function workflowHealthReport(root: string, options: WorkflowHealthOptions = {}): WorkflowHealthReport {
  const now = options.now ?? new Date();
  let workflows = listWorkflows(root);
  if (options.workflowId) {
    workflows = workflows.filter((workflow) => workflow.id === options.workflowId);
    if (!workflows.length) throw new Error(`workflow not found: ${options.workflowId}`);
  }
  if (options.quietOnly) workflows = workflows.filter((workflow) => workflowNotifySettings(workflow).mode !== "every-run");
  const announced = readAnnounced(root);
  const wanted = new Set(workflows.map((workflow) => workflow.id));
  const headsByWorkflow = new Map<string, AgentRunHead[]>();
  if (wanted.size) {
    for (const head of iterateAgentRunHeads(root)) {
      if (!head.workflowId || !wanted.has(head.workflowId)) continue;
      const list = headsByWorkflow.get(head.workflowId);
      if (list) list.push(head);
      else headsByWorkflow.set(head.workflowId, [head]);
    }
  }
  const report: WorkflowHealth[] = [];
  const notices: WorkflowHealthNotice[] = [];
  for (const workflow of workflows) {
    const entry = announced.ledger.workflows[workflow.id];
    const health = workflowHealth(root, workflow, headsByWorkflow.get(workflow.id) ?? [], now);
    if (entry) health.announced = entry;
    report.push(health);
    const notice = pendingWorkflowHealthNotice(health, entry, now);
    if (notice) notices.push(notice);
  }
  return {
    schema: WORKFLOW_HEALTH_SCHEMA,
    generatedAt: now.toISOString(),
    hostRef: automationHostRef(root),
    workflows: report,
    notices,
    announcedFile: announced.file,
    announcedRevision: announced.revision,
  };
}

export interface MarkWorkflowHealthAnnouncedResult {
  schema: "org2:workflow-health-announced-result:v1";
  applied: boolean;
  marked: Array<{ workflowId: string; fingerprint: string; state: WorkflowHealthState }>;
  /** Requests whose state changed since the notice was read; they are announced on the next check. */
  skipped: Array<{ workflowId: string; fingerprint: string; reason: string }>;
  file: string;
  revision: string | null;
}

/**
 * Records that the pending notice for each named workflow was delivered. The
 * fingerprint must still match the pending notice, so a state that changed in
 * between is announced on its own.
 */
export function markWorkflowHealthAnnounced(
  root: string,
  requests: ReadonlyArray<{ workflowId: string; fingerprint: string }>,
  options: { now?: Date; apply?: boolean } = {},
): MarkWorkflowHealthAnnouncedResult {
  const now = options.now ?? new Date();
  const report = workflowHealthReport(root, { now, quietOnly: true });
  const pending = new Map(report.notices.map((notice) => [notice.workflowId, notice]));
  const healthById = new Map(report.workflows.map((health) => [health.workflowId, health]));
  const announced = readAnnounced(root);
  const marked: MarkWorkflowHealthAnnouncedResult["marked"] = [];
  const skipped: MarkWorkflowHealthAnnouncedResult["skipped"] = [];
  const workflows = { ...announced.ledger.workflows };
  for (const request of requests) {
    const notice = pending.get(request.workflowId);
    const health = healthById.get(request.workflowId);
    if (!notice || !health) {
      skipped.push({ ...request, reason: "no notice is pending for this workflow" });
    } else if (notice.fingerprint !== request.fingerprint) {
      skipped.push({ ...request, reason: "the automation's health changed after the notice was read" });
    } else {
      workflows[request.workflowId] = {
        state: health.state,
        ...(health.since ? { since: health.since } : {}),
        fingerprint: health.fingerprint,
        announcedAt: now.toISOString(),
      };
      marked.push({ workflowId: request.workflowId, fingerprint: request.fingerprint, state: health.state });
    }
  }
  let revision = announced.revision;
  if (options.apply && marked.length) {
    const ledger: AnnouncedLedger = { schema: WORKFLOW_HEALTH_ANNOUNCED_SCHEMA, workflows };
    revision = guardedWriteFile(announced.file, `${JSON.stringify(ledger, null, 2)}\n`, { expectedRevision: announced.revision }).revision;
  }
  return {
    schema: "org2:workflow-health-announced-result:v1",
    applied: Boolean(options.apply && marked.length),
    marked,
    skipped,
    file: announced.file,
    revision,
  };
}

/** Plain-text rendering for terminals; JSON remains the contract. */
export function renderWorkflowHealthText(report: WorkflowHealthReport): string {
  if (!report.workflows.length) return "No automations.";
  const lines: string[] = [];
  for (const health of report.workflows) {
    lines.push(`${health.state}\t${health.workflowId}\t${health.notify.mode}\t${health.summary}`);
    if (health.state !== "healthy") {
      lines.push(`  ${health.reason}`);
      for (const failure of health.recentFailures) lines.push(`  failed ${failure.runId}\t${failure.at}${failure.failure ? `\t${failure.failure}` : ""}`);
    }
  }
  for (const notice of report.notices) lines.push(`notice pending\t${notice.workflowId}\t${notice.kind}${notice.post ? "" : " (recorded without a message)"}\t${notice.fingerprint}`);
  return lines.join("\n");
}
