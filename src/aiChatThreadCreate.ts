import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isHostLive, loadActivityHosts, type ActivityHost } from "./activityState.js";
import { aiChatInboxDirectory } from "./aiChatInbox.js";
import { encodedJSONEnvelope, publishJSONEnvelope } from "./aiChatOperationJournal.js";
import { stateDir } from "./brandNames.js";
import { findOpenClawThread, loadOpenClawThreadState } from "./openClawThreadState.js";

export const AI_CHAT_CREATE_THREAD_SCHEMA = "org2:ai-chat-create-thread:v1";

/**
 * Asks one Celorga host to create a new single-agent chat on a destination,
 * optionally with a first prompt. Only the host named by `hostRef` consumes
 * it, so two Macs sharing the corpus never create the same chat twice.
 */
export interface AIChatCreateThreadEnvelope {
  schema: typeof AI_CHAT_CREATE_THREAD_SCHEMA;
  /** Envelope ID; it becomes the first prompt's message ID. */
  id: string;
  /** ID of the chat to create. */
  threadID: string;
  destinationID: string;
  hostRef: string;
  /** Empty when the chat starts without a prompt. */
  content: string;
  title?: string;
  createdAt: string;
  authorLabel: string;
}

export interface QueueAIChatThreadCreateOptions {
  /** Destination ID, @mention, or name. */
  destination: string;
  /** Host ref or host name from `celorga activity hosts`; optional when one live host offers the destination. */
  host?: string;
  message?: string;
  title?: string;
  authorLabel?: string;
  idempotencyKey?: string;
  apply?: boolean;
  now?: Date;
}

export interface QueueAIChatThreadCreateResult {
  applied: boolean;
  changed: boolean;
  deliveryStatus: "preview" | "queued" | "delivered";
  /** A prompt's turn start is never confirmed by queuing; no prompt requests no turn. */
  turnStatus: "not-requested" | "unconfirmed";
  threadID: string;
  host: { hostRef: string; hostName: string; state: string };
  destination: { id: string; label: string };
  file: string;
  envelope: AIChatCreateThreadEnvelope;
}

interface KnownDestination {
  id: string;
  name?: string;
  mention?: string;
}

function uuidFor(key: string): string {
  const bytes = crypto.createHash("sha256").update(key).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function sharedDestinations(corpusRoot: string): KnownDestination[] {
  try {
    const raw = JSON.parse(fs.readFileSync(stateDir(corpusRoot, "ai-chat-destinations.json"), "utf8")) as {
      destinations?: unknown;
    };
    if (!Array.isArray(raw.destinations)) return [];
    return raw.destinations.flatMap((item): KnownDestination[] => {
      if (!item || typeof item !== "object") return [];
      const record = item as Record<string, unknown>;
      if (typeof record.id !== "string" || !record.id.trim()) return [];
      return [{
        id: record.id.trim(),
        ...(typeof record.name === "string" && record.name.trim() ? { name: record.name.trim() } : {}),
        ...(typeof record.mention === "string" && record.mention.trim() ? { mention: record.mention.trim() } : {}),
      }];
    });
  } catch {
    return [];
  }
}

function destinationLabel(destination: KnownDestination): string {
  const mention = destination.mention ? `@${destination.mention.replace(/^@/u, "")}` : undefined;
  return [destination.name, mention].filter(Boolean).join(" ") || destination.id;
}

function resolveDestination(corpusRoot: string, hosts: ActivityHost[], raw: string): KnownDestination {
  const token = raw.trim();
  if (!token) throw new Error("--destination is required");
  const known = sharedDestinations(corpusRoot);
  for (const id of hosts.flatMap((host) => host.enabledDestinationIDs)) {
    if (!known.some((item) => item.id === id)) known.push({ id });
  }
  const wanted = token.replace(/^@/u, "").toLowerCase();
  const exact = known.filter((item) => item.id === token);
  const matches = exact.length ? exact : known.filter((item) =>
    item.id.toLowerCase() === wanted
    || item.mention?.replace(/^@/u, "").toLowerCase() === wanted
    || item.name?.toLowerCase() === wanted);
  if (matches.length === 1) return matches[0]!;
  const listing = known.map((item) => `${item.id} (${destinationLabel(item)})`).join(", ") || "none";
  if (matches.length > 1) {
    throw new Error(`destination ${token} is ambiguous; pass a destination ID: ${matches.map((item) => item.id).join(", ")}`);
  }
  throw new Error(`unknown AI chat destination: ${token}. Known destinations: ${listing}. No chat was queued.`);
}

function hostListing(hosts: ActivityHost[]): string {
  return hosts.map((host) => `${host.hostName} (${host.hostRef}, ${host.state})`).join(", ") || "none";
}

function resolveHost(hosts: ActivityHost[], raw: string | undefined, destinationID: string): ActivityHost {
  const token = raw?.trim();
  if (token) {
    const lowered = token.toLowerCase();
    const exact = hosts.filter((host) => host.hostRef === token);
    const matches = exact.length ? exact : hosts.filter((host) =>
      host.hostRef.toLowerCase() === lowered || host.hostName.toLowerCase() === lowered);
    if (matches.length > 1) {
      throw new Error(`host ${token} is ambiguous; pass a host ref: ${matches.map((host) => host.hostRef).join(", ")}`);
    }
    const host = matches[0];
    if (!host) throw new Error(`unknown Celorga host: ${token}. Known hosts: ${hostListing(hosts)}. No chat was queued.`);
    if (!host.enabledDestinationIDs.includes(destinationID)) {
      throw new Error(`${host.hostName} does not have destination ${destinationID} enabled. No chat was queued.`);
    }
    return host;
  }
  const candidates = hosts.filter((host) => isHostLive(host) && !host.draining
    && host.enabledDestinationIDs.includes(destinationID));
  if (candidates.length === 1) return candidates[0]!;
  if (candidates.length === 0) {
    throw new Error(`no online Celorga host offers destination ${destinationID}; pass --host HOST. Known hosts: ${hostListing(hosts)}. No chat was queued.`);
  }
  throw new Error(`more than one online Celorga host offers destination ${destinationID}; pass --host with one of: ${hostListing(candidates)}. No chat was queued.`);
}

function sameEnvelope(left: AIChatCreateThreadEnvelope, right: AIChatCreateThreadEnvelope): boolean {
  return left.schema === right.schema
    && left.id === right.id
    && left.threadID === right.threadID
    && left.destinationID === right.destinationID
    && left.hostRef === right.hostRef
    && left.content === right.content
    && left.title === right.title
    && left.authorLabel === right.authorLabel;
}

/**
 * Previews or queues a request for a Celorga host to create a new chat. It
 * never changes an existing chat. The Celorga app on the chosen host creates
 * the chat when it drains the inbox and, with a prompt, starts its first turn
 * through the same queue as `thread send`.
 */
export function queueAIChatThreadCreate(
  corpusRoot: string,
  options: QueueAIChatThreadCreateOptions,
): QueueAIChatThreadCreateResult {
  const now = options.now || new Date();
  if (!Number.isFinite(now.getTime())) throw new Error("AI chat creation time must be valid");
  const content = (options.message ?? "").trim();
  if (options.message !== undefined && !content) throw new Error("--message must not be empty");
  if (content.length > 200_000) throw new Error("AI chat message content exceeds 200000 characters");
  const title = options.title?.trim().replace(/\s+/gu, " ");
  if (options.title !== undefined && !title) throw new Error("--title must not be empty");
  if (title && title.length > 200) throw new Error("--title exceeds 200 characters");
  const authorLabel = options.authorLabel?.trim() || "CLI";
  if (authorLabel.length > 200) throw new Error("AI chat message author exceeds 200 characters");

  const hosts = loadActivityHosts(corpusRoot, now);
  const destination = resolveDestination(corpusRoot, hosts, options.destination);
  if (destination.id.length > 200) throw new Error("AI chat destination ID exceeds 200 characters");
  const host = resolveHost(hosts, options.host, destination.id);

  const idempotencyKey = options.idempotencyKey?.trim();
  const threadID = idempotencyKey ? uuidFor(`create-thread\u0000${idempotencyKey}`) : crypto.randomUUID();
  const id = idempotencyKey ? uuidFor(`create-thread-message\u0000${idempotencyKey}`) : crypto.randomUUID();
  const envelope: AIChatCreateThreadEnvelope = {
    schema: AI_CHAT_CREATE_THREAD_SCHEMA,
    id,
    threadID,
    destinationID: destination.id,
    hostRef: host.hostRef,
    content,
    ...(title ? { title } : {}),
    createdAt: now.toISOString(),
    authorLabel,
  };
  const file = path.join(aiChatInboxDirectory(corpusRoot), `${id}.json`);
  const result = (applied: boolean, changed: boolean, deliveryStatus: QueueAIChatThreadCreateResult["deliveryStatus"],
    payload: AIChatCreateThreadEnvelope): QueueAIChatThreadCreateResult => ({
    applied,
    changed,
    deliveryStatus,
    turnStatus: payload.content ? "unconfirmed" : "not-requested",
    threadID: payload.threadID,
    host: { hostRef: host.hostRef, hostName: host.hostName, state: host.state },
    destination: { id: destination.id, label: destinationLabel(destination) },
    file,
    envelope: payload,
  });

  if (idempotencyKey) {
    const state = loadOpenClawThreadState(corpusRoot, { hydrateThreadID: threadID });
    const existing = findOpenClawThread(state, threadID);
    if (existing) {
      // Presence of the chat confirms creation only, never a started turn.
      if (existing.destinationID !== destination.id || existing.isSharedRoom === true) {
        throw new Error(`AI chat idempotency key already created a different chat: ${existing.id}`);
      }
      return result(false, false, "delivered", envelope);
    }
  }
  encodedJSONEnvelope(envelope);
  if (!options.apply) return result(false, true, "preview", envelope);
  const published = publishJSONEnvelope(file, envelope, sameEnvelope, "chat creation");
  return result(published.applied, published.applied, "queued", published.payload);
}
