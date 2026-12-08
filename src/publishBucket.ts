import crypto from "node:crypto";
import {
  GATE_ALLOW_METADATA_KEY,
  GATE_ID,
  GATE_INFO_PATH,
  GATE_PROTOCOL_VERSION,
  formatGateAllowList,
  parseGateAllowList,
} from "./bucketGate.js";

/**
 * Public links in a user-owned S3-compatible bucket (Cloudflare R2, Amazon S3,
 * and compatible stores). Celorga uploads one sealed artifact per link under an
 * unguessable object ID and deletes it to revoke the link; no Celorga backend
 * and no inbound connection to the user's Mac are involved.
 */

export const BUCKET_DEFAULT_REGION = "auto";
export const BUCKET_DEFAULT_KEY_PREFIX = "p/";
export const BUCKET_MAX_ARTIFACT_BYTES = 100 * 1024 * 1024;
/** Deleting an object must stop the link, so neither browsers nor CDNs may keep a copy. */
export const BUCKET_CACHE_CONTROL = "no-store, max-age=0";
export const BUCKET_ACCESS_KEY_ID_ENV = "CELORGA_BUCKET_ACCESS_KEY_ID";
export const BUCKET_SECRET_ACCESS_KEY_ENV = "CELORGA_BUCKET_SECRET_ACCESS_KEY";
/** S3 user metadata is limited to 2 KB per object; leave room for the header name. */
export const BUCKET_MAX_ALLOW_LIST_BYTES = 1800;
const METADATA_HEADER_PREFIX = "x-amz-meta-";

const ARTIFACT_FILE_NAMES: Record<string, string> = {
  "text/html": "index.html",
  "application/pdf": "document.pdf",
};

export type BucketTarget = {
  endpoint: string;
  bucket: string;
  region: string;
  publicBaseUrl: string;
  keyPrefix: string;
};

export type BucketTargetInput = {
  endpoint: string;
  bucket?: string | undefined;
  region?: string | undefined;
  publicBaseUrl: string;
  keyPrefix?: string | undefined;
};

export type BucketCredentials = {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string | undefined;
};

export type BucketFetch = (url: string, init: { method: string; headers: Record<string, string>; body?: Uint8Array }) => Promise<Response>;

function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1";
}

function parseHttpsUrl(value: string, option: string): URL {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error(`${option} must be an absolute https:// URL`);
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackHost(url.hostname))) {
    throw new Error(`${option} must use https://`);
  }
  if (url.username || url.password) throw new Error(`${option} must not contain credentials`);
  if (url.search || url.hash) throw new Error(`${option} must not contain a query or fragment`);
  return url;
}

const BUCKET_NAME = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const KEY_PREFIX = /^(?:[A-Za-z0-9._-]+\/)*$/;
const OBJECT_ID = /^[A-Za-z0-9_-]{22,128}$/;
const REGION = /^[a-z0-9-]{1,32}$/;

/**
 * Validates a bucket target. The endpoint may be the S3 API URL that R2 shows
 * for a bucket (`https://ACCOUNT.r2.cloudflarestorage.com/BUCKET`); its single
 * path segment then names the bucket.
 */
export function normalizeBucketTarget(input: BucketTargetInput): BucketTarget {
  const endpointUrl = parseHttpsUrl(input.endpoint, "--endpoint");
  const segments = endpointUrl.pathname.split("/").filter(Boolean);
  if (segments.length > 1) throw new Error("--endpoint must be the storage origin, optionally followed by the bucket name");
  const pathBucket = segments[0] ? decodeURIComponent(segments[0]) : undefined;
  const bucket = (input.bucket ?? pathBucket ?? "").trim();
  if (!bucket) throw new Error("bucket publishing requires --bucket NAME (or an --endpoint URL ending in the bucket name)");
  if (pathBucket && pathBucket !== bucket) throw new Error(`--bucket ${bucket} does not match the bucket in --endpoint (${pathBucket})`);
  if (!BUCKET_NAME.test(bucket) || bucket.includes("..")) throw new Error(`Invalid bucket name: ${bucket}`);
  const region = (input.region ?? BUCKET_DEFAULT_REGION).trim() || BUCKET_DEFAULT_REGION;
  if (!REGION.test(region)) throw new Error(`Invalid --region: ${region}`);
  const publicUrl = parseHttpsUrl(input.publicBaseUrl, "--public-base-url");
  const publicBaseUrl = `${publicUrl.origin}${publicUrl.pathname.replace(/\/+$/, "")}`;
  let keyPrefix = (input.keyPrefix ?? BUCKET_DEFAULT_KEY_PREFIX).trim().replace(/^\/+/, "");
  if (keyPrefix && !keyPrefix.endsWith("/")) keyPrefix += "/";
  if (!KEY_PREFIX.test(keyPrefix) || keyPrefix.split("/").some((segment) => segment === "." || segment === "..")) {
    throw new Error(`Invalid --key-prefix: ${input.keyPrefix}`);
  }
  return { endpoint: endpointUrl.origin, bucket, region, publicBaseUrl, keyPrefix };
}

export function newBucketObjectId(): string {
  return crypto.randomBytes(24).toString("base64url");
}

export function validateBucketObjectId(objectId: string): string {
  if (!OBJECT_ID.test(objectId)) throw new Error("--object-id must be 22-128 URL-safe characters (A-Z, a-z, 0-9, _ and -)");
  return objectId;
}

export function bucketArtifactFileName(mediaType: string): string {
  const name = ARTIFACT_FILE_NAMES[mediaType];
  if (!name) throw new Error(`Unsupported bucket artifact media type: ${mediaType}`);
  return name;
}

export function bucketObjectKey(target: BucketTarget, objectId: string, mediaType: string): string {
  return `${target.keyPrefix}${validateBucketObjectId(objectId)}/${bucketArtifactFileName(mediaType)}`;
}

export function bucketPublicUrl(target: BucketTarget, key: string): string {
  return `${target.publicBaseUrl}/${encodeKey(key)}`;
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
}

function encodeKey(key: string): string {
  return key.split("/").map(encodeRfc3986).join("/");
}

function bucketObjectUrl(target: BucketTarget, key: string): string {
  return `${target.endpoint}/${encodeRfc3986(target.bucket)}/${encodeKey(key)}`;
}

function sha256Hex(value: Uint8Array | string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function hmac(key: crypto.BinaryLike, value: string): Buffer {
  return crypto.createHmac("sha256", key).update(value).digest();
}

function amzDate(now: Date): string {
  return now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

/**
 * AWS Signature Version 4 for an S3 request. Returns the headers to send:
 * the caller's headers plus x-amz-date, x-amz-content-sha256, and
 * Authorization. Host is signed from the URL; fetch sends the same value.
 */
export function signS3Request(options: {
  method: string;
  url: string;
  headers?: Record<string, string>;
  payloadHash: string;
  credentials: BucketCredentials;
  region: string;
  now?: Date;
}): Record<string, string> {
  const url = new URL(options.url);
  const timestamp = amzDate(options.now ?? new Date());
  const day = timestamp.slice(0, 8);
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(options.headers ?? {})) headers[name.toLowerCase()] = String(value).trim();
  headers["x-amz-date"] = timestamp;
  headers["x-amz-content-sha256"] = options.payloadHash;
  if (options.credentials.sessionToken) headers["x-amz-security-token"] = options.credentials.sessionToken;
  const signed: Record<string, string> = { ...headers, host: url.host };
  const names = Object.keys(signed).sort();
  const canonicalQuery = [...url.searchParams.entries()]
    .map(([key, value]) => [encodeRfc3986(key), encodeRfc3986(value)] as const)
    .sort(([a, av], [b, bv]) => (a === b ? (av < bv ? -1 : av > bv ? 1 : 0) : a < b ? -1 : 1))
    .map(([key, value]) => `${key}=${value}`)
    .join("&");
  const canonicalRequest = [
    options.method.toUpperCase(),
    url.pathname || "/",
    canonicalQuery,
    names.map((name) => `${name}:${signed[name]}\n`).join(""),
    names.join(";"),
    options.payloadHash,
  ].join("\n");
  const scope = `${day}/${options.region}/s3/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", timestamp, scope, sha256Hex(canonicalRequest)].join("\n");
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${options.credentials.secretAccessKey}`, day), options.region), "s3"), "aws4_request");
  const signature = crypto.createHmac("sha256", signingKey).update(stringToSign).digest("hex");
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${options.credentials.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`;
  return headers;
}

function requestBody(value: Uint8Array): ArrayBuffer {
  const bytes = new Uint8Array(value.byteLength);
  bytes.set(value);
  return bytes.buffer;
}

const defaultFetch: BucketFetch = (url, init) =>
  fetch(url, {
    method: init.method,
    headers: init.headers,
    ...(init.body ? { body: requestBody(init.body) } : {}),
    redirect: "error",
  });

async function bucketError(response: Response, operation: string, credentials: BucketCredentials): Promise<Error> {
  const body = (await response.text().catch(() => "")).slice(0, 2_000);
  const code = /<Code>([^<]*)<\/Code>/.exec(body)?.[1];
  const message = /<Message>([^<]*)<\/Message>/.exec(body)?.[1];
  let detail = [code, message].filter(Boolean).join(": ") || body.trim().slice(0, 300);
  for (const secret of [credentials.secretAccessKey, credentials.sessionToken]) {
    if (secret) detail = detail.split(secret).join("[redacted]");
  }
  return new Error(`Bucket ${operation} failed (HTTP ${response.status})${detail ? `: ${detail}` : ""}`);
}

export async function putBucketObject(
  target: BucketTarget,
  credentials: BucketCredentials,
  key: string,
  body: Uint8Array,
  mediaType: string,
  fetchImpl: BucketFetch = defaultFetch,
  metadata: Record<string, string> = {},
): Promise<{ key: string; etag?: string }> {
  if (body.byteLength > BUCKET_MAX_ARTIFACT_BYTES) throw new Error(`Bucket artifacts are limited to ${BUCKET_MAX_ARTIFACT_BYTES} bytes`);
  const url = bucketObjectUrl(target, key);
  const headers = signS3Request({
    method: "PUT",
    url,
    headers: { ...artifactHeaders(key, mediaType), ...metadataHeaders(metadata) },
    payloadHash: sha256Hex(body),
    credentials,
    region: target.region,
  });
  const response = await fetchImpl(url, { method: "PUT", headers, body });
  if (!response.ok) throw await bucketError(response, "upload", credentials);
  await response.arrayBuffer().catch(() => undefined);
  const etag = response.headers.get("etag")?.replace(/"/g, "") || undefined;
  return { key, ...(etag ? { etag } : {}) };
}

function storedContentType(mediaType: string): string {
  return mediaType === "text/html" ? "text/html; charset=utf-8" : mediaType;
}

function artifactHeaders(key: string, mediaType: string): Record<string, string> {
  const fileName = key.slice(key.lastIndexOf("/") + 1);
  return {
    "cache-control": BUCKET_CACHE_CONTROL,
    "content-disposition": `inline; filename="${fileName}"`,
    "content-type": storedContentType(mediaType),
  };
}

function metadataHeaders(metadata: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(metadata)) {
    if (!/^[a-z0-9-]+$/.test(name) || !/^[\x20-\x7e]*$/.test(value)) throw new Error(`Invalid bucket metadata: ${name}`);
    headers[`${METADATA_HEADER_PREFIX}${name}`] = value;
  }
  return headers;
}

// ---------------------------------------------------------------------------
// Access (enforced by a Celorga gate in front of the bucket)

/** Who can open a link. Restricted links need a Celorga gate at the public base URL. */
export type BucketAccess = { kind: "public" } | { kind: "restricted"; allow: string[] };

/** Parses `--allow` values (each may hold several comma-separated entries) into a restricted access. */
export function bucketRestrictedAccess(entries: string[]): BucketAccess {
  const rules = parseGateAllowList(entries.join(","));
  if (rules.length === 0) throw new Error("--allow needs at least one email address or @domain");
  const allow = formatGateAllowList(rules);
  if (Buffer.byteLength(allow) > BUCKET_MAX_ALLOW_LIST_BYTES) {
    throw new Error(`The allow-list is longer than ${BUCKET_MAX_ALLOW_LIST_BYTES} bytes; use @domain entries for large groups`);
  }
  return { kind: "restricted", allow: rules.map((rule) => (rule.kind === "domain" ? `@${rule.domain}` : rule.email)) };
}

function accessMetadata(access: BucketAccess): Record<string, string> {
  return access.kind === "restricted" ? { [GATE_ALLOW_METADATA_KEY]: access.allow.join(", ") } : {};
}

/** Reads access from stored metadata. A malformed list is reported as restricted to nobody, as the gate treats it. */
export function bucketAccessFromMetadata(metadata: Record<string, string>): BucketAccess {
  const raw = metadata[GATE_ALLOW_METADATA_KEY];
  if (raw === undefined) return { kind: "public" };
  try {
    return { kind: "restricted", allow: parseGateAllowList(raw).map((rule) => (rule.kind === "domain" ? `@${rule.domain}` : rule.email)) };
  } catch {
    return { kind: "restricted", allow: [] };
  }
}

export function describeBucketAccess(access: BucketAccess): string {
  if (access.kind === "public") return "anyone with the link";
  return access.allow.length ? `only ${access.allow.join(", ")} (Google sign-in)` : "nobody (the stored allow-list is invalid)";
}

export type BucketObjectHead = { key: string; contentType: string; metadata: Record<string, string>; bytes?: number; etag?: string };

export async function headBucketObject(
  target: BucketTarget,
  credentials: BucketCredentials,
  key: string,
  fetchImpl: BucketFetch = defaultFetch,
): Promise<BucketObjectHead | null> {
  const url = bucketObjectUrl(target, key);
  const headers = signS3Request({ method: "HEAD", url, payloadHash: sha256Hex(""), credentials, region: target.region });
  const response = await fetchImpl(url, { method: "HEAD", headers });
  await response.arrayBuffer().catch(() => undefined);
  if (response.status === 404) return null;
  if (!response.ok) throw await bucketError(response, "metadata read", credentials);
  const metadata: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    const lower = name.toLowerCase();
    if (lower.startsWith(METADATA_HEADER_PREFIX)) metadata[lower.slice(METADATA_HEADER_PREFIX.length)] = value;
  });
  const length = Number(response.headers.get("content-length"));
  const etag = response.headers.get("etag")?.replace(/"/g, "") || undefined;
  return {
    key,
    contentType: response.headers.get("content-type") || "application/octet-stream",
    metadata,
    ...(Number.isFinite(length) && response.headers.has("content-length") ? { bytes: length } : {}),
    ...(etag ? { etag } : {}),
  };
}

/** Rewrites an object's metadata in place (S3 CopyObject onto itself), keeping its content and URL. */
export async function replaceBucketObjectMetadata(
  target: BucketTarget,
  credentials: BucketCredentials,
  key: string,
  mediaType: string,
  metadata: Record<string, string>,
  fetchImpl: BucketFetch = defaultFetch,
): Promise<void> {
  const url = bucketObjectUrl(target, key);
  const headers = signS3Request({
    method: "PUT",
    url,
    headers: {
      ...artifactHeaders(key, mediaType),
      ...metadataHeaders(metadata),
      "x-amz-copy-source": `/${encodeRfc3986(target.bucket)}/${encodeKey(key)}`,
      "x-amz-metadata-directive": "REPLACE",
    },
    payloadHash: sha256Hex(""),
    credentials,
    region: target.region,
  });
  const response = await fetchImpl(url, { method: "PUT", headers });
  if (!response.ok) throw await bucketError(response, "access change", credentials);
  // CopyObject can answer 200 with an error document.
  const body = await response.text().catch(() => "");
  if (/<Error>/.test(body)) throw new Error(`Bucket access change failed: ${/<Code>([^<]*)<\/Code>/.exec(body)?.[1] ?? "unknown error"}`);
}

/** What `/_celorga/gate` reports. */
export type BucketGateInfo = {
  gate: string;
  protocol: number;
  allowMetadataKey: string;
  defaultAccess: string;
  keyPrefix: string;
  providers: string[];
  signIn: boolean;
  /** The gate serves PREFIX/ID without the artifact's file name. */
  cleanUrls: boolean;
};

function gateOrigin(target: BucketTarget): string {
  return new URL(target.publicBaseUrl).origin;
}

/** Fetches the gate description at the public base URL, or null when no Celorga gate answers there. */
export async function fetchBucketGateInfo(target: BucketTarget, fetchImpl: BucketFetch = defaultFetch): Promise<BucketGateInfo | null> {
  let response: Response;
  try {
    response = await fetchImpl(`${gateOrigin(target)}${GATE_INFO_PATH}`, { method: "GET", headers: { accept: "application/json" } });
  } catch {
    return null;
  }
  if (!response.ok) {
    await response.arrayBuffer().catch(() => undefined);
    return null;
  }
  const info = (await response.json().catch(() => null)) as Partial<BucketGateInfo> | null;
  if (!info || info.gate !== GATE_ID) return null;
  return {
    gate: info.gate,
    protocol: Number(info.protocol),
    allowMetadataKey: String(info.allowMetadataKey ?? ""),
    defaultAccess: String(info.defaultAccess ?? ""),
    keyPrefix: String(info.keyPrefix ?? ""),
    providers: Array.isArray(info.providers) ? info.providers.map(String) : [],
    signIn: info.signIn === true,
    cleanUrls: info.cleanUrls === true,
  };
}

/**
 * The address to share for a link. A gate that serves clean URLs at the root
 * of the public base URL gets PREFIX/ID; a plain bucket needs the full key,
 * because buckets do not resolve index documents.
 */
export function bucketShareUrl(target: BucketTarget, objectId: string, key: string, gate: BucketGateInfo | null): string {
  const base = new URL(target.publicBaseUrl);
  const atRoot = base.pathname === "/" || base.pathname === "";
  if (gate?.cleanUrls && atRoot) return `${target.publicBaseUrl}/${encodeKey(`${target.keyPrefix}${validateBucketObjectId(objectId)}`)}`;
  return bucketPublicUrl(target, key);
}

/**
 * Refuses to restrict a link unless a compatible gate serves this bucket's
 * keys at the public base URL. Without one, an allow-list would be stored but
 * nobody would enforce it.
 */
export async function requireBucketGate(target: BucketTarget, fetchImpl: BucketFetch = defaultFetch): Promise<BucketGateInfo> {
  const base = new URL(target.publicBaseUrl);
  if (base.pathname !== "/" && base.pathname !== "") {
    throw new Error(`Restricted links need a Celorga gate at the root of --public-base-url; ${target.publicBaseUrl} has a path`);
  }
  const info = await fetchBucketGateInfo(target, fetchImpl);
  if (!info) {
    throw new Error(
      `No Celorga gate answers at ${gateOrigin(target)}${GATE_INFO_PATH}. Restricted links need one in front of the bucket ` +
        "(see celorga publish bucket deploy-gate); without it the allow-list would not be enforced.",
    );
  }
  if (info.protocol !== GATE_PROTOCOL_VERSION) throw new Error(`The gate speaks protocol ${info.protocol}; this Celorga supports ${GATE_PROTOCOL_VERSION}`);
  if (info.allowMetadataKey !== GATE_ALLOW_METADATA_KEY) throw new Error(`The gate reads ${info.allowMetadataKey}, not ${GATE_ALLOW_METADATA_KEY}`);
  if (!info.signIn) throw new Error("The gate is deployed but sign-in is not configured (Google client or session secret missing)");
  if (!target.keyPrefix.startsWith(info.keyPrefix)) {
    throw new Error(`The gate serves keys under "${info.keyPrefix}", but links are stored under "${target.keyPrefix}"`);
  }
  return info;
}

/**
 * Confirms, from outside and without a session, that the link behaves as
 * intended: a restricted link must ask for sign-in (401), a public one must load.
 */
export async function probeBucketLinkAccess(
  url: string,
  access: BucketAccess,
  fetchImpl: BucketFetch = defaultFetch,
): Promise<{ ok: boolean; status: number }> {
  const response = await fetchImpl(url, { method: "GET", headers: { "cache-control": "no-cache" } });
  await response.arrayBuffer().catch(() => undefined);
  return { ok: access.kind === "restricted" ? response.status === 401 : response.ok, status: response.status };
}

export async function deleteBucketObject(
  target: BucketTarget,
  credentials: BucketCredentials,
  key: string,
  fetchImpl: BucketFetch = defaultFetch,
): Promise<void> {
  const url = bucketObjectUrl(target, key);
  const headers = signS3Request({ method: "DELETE", url, payloadHash: sha256Hex(""), credentials, region: target.region });
  const response = await fetchImpl(url, { method: "DELETE", headers });
  // S3 and R2 answer 204 whether or not the object existed.
  if (!response.ok && response.status !== 404) throw await bucketError(response, "delete", credentials);
  await response.arrayBuffer().catch(() => undefined);
}

export type BucketPublishResult = {
  destination: "bucket";
  action: "create" | "replace";
  objectId: string;
  key: string;
  url: string;
  mediaType: string;
  bytes: number;
  artifactHash: string;
  bucket: string;
  endpoint: string;
  cacheControl: string;
  access: BucketAccess;
  etag?: string;
};

/** The access currently stored for a link, or null when it holds no artifact. */
export async function readBucketLinkAccess(options: {
  target: BucketTarget;
  credentials: BucketCredentials;
  objectId: string;
  fetchImpl?: BucketFetch;
}): Promise<{ key: string; mediaType: string; access: BucketAccess; url: string } | null> {
  const objectId = validateBucketObjectId(options.objectId);
  for (const mediaType of Object.keys(ARTIFACT_FILE_NAMES)) {
    const key = bucketObjectKey(options.target, objectId, mediaType);
    const head = await headBucketObject(options.target, options.credentials, key, options.fetchImpl);
    if (head) return { key, mediaType, access: bucketAccessFromMetadata(head.metadata), url: bucketPublicUrl(options.target, key) };
  }
  return null;
}

export async function publishArtifactToBucket(options: {
  target: BucketTarget;
  credentials: BucketCredentials;
  objectId?: string | undefined;
  body: Uint8Array;
  mediaType: string;
  /** Omitted: new links are public and replacements keep their current access. */
  access?: BucketAccess | undefined;
  fetchImpl?: BucketFetch;
}): Promise<BucketPublishResult> {
  const objectId = options.objectId ? validateBucketObjectId(options.objectId) : newBucketObjectId();
  const key = bucketObjectKey(options.target, objectId, options.mediaType);
  let access = options.access;
  if (!access && options.objectId) {
    // Replacing content must never quietly make a restricted link public.
    const current = await readBucketLinkAccess({ target: options.target, credentials: options.credentials, objectId, fetchImpl: options.fetchImpl });
    access = current?.access;
  }
  access ??= { kind: "public" };
  const gate = access.kind === "restricted"
    ? await requireBucketGate(options.target, options.fetchImpl)
    : await fetchBucketGateInfo(options.target, options.fetchImpl);
  const uploaded = await putBucketObject(
    options.target,
    options.credentials,
    key,
    options.body,
    options.mediaType,
    options.fetchImpl,
    accessMetadata(access),
  );
  // A link keeps one artifact: replacing a web page with a PDF (or the
  // reverse) must not leave the other format reachable.
  for (const other of Object.keys(ARTIFACT_FILE_NAMES)) {
    if (other !== options.mediaType) {
      await deleteBucketObject(options.target, options.credentials, bucketObjectKey(options.target, objectId, other), options.fetchImpl);
    }
  }
  const url = bucketShareUrl(options.target, objectId, key, gate);
  if (access.kind === "restricted") {
    const probe = await probeBucketLinkAccess(url, access, options.fetchImpl);
    if (!probe.ok) {
      await deleteBucketObject(options.target, options.credentials, key, options.fetchImpl);
      throw new Error(
        `The link answered HTTP ${probe.status} without sign-in instead of asking viewers to sign in, so Celorga deleted it. ` +
          "Check that the gate is bound to this bucket.",
      );
    }
  }
  return {
    destination: "bucket",
    action: options.objectId ? "replace" : "create",
    objectId,
    key,
    url,
    mediaType: options.mediaType,
    bytes: options.body.byteLength,
    artifactHash: `sha256:${sha256Hex(options.body)}`,
    bucket: options.target.bucket,
    endpoint: options.target.endpoint,
    cacheControl: BUCKET_CACHE_CONTROL,
    access,
    ...(uploaded.etag ? { etag: uploaded.etag } : {}),
  };
}

/** Changes who can open an existing link without changing its content or URL. */
export async function setBucketLinkAccess(options: {
  target: BucketTarget;
  credentials: BucketCredentials;
  objectId: string;
  access: BucketAccess;
  fetchImpl?: BucketFetch;
}): Promise<{ destination: "bucket"; action: "access"; objectId: string; key: string; url: string; previousAccess: BucketAccess; access: BucketAccess }> {
  const current = await readBucketLinkAccess(options);
  if (!current) throw new Error(`No artifact is stored for object ${options.objectId}`);
  const gate = options.access.kind === "restricted"
    ? await requireBucketGate(options.target, options.fetchImpl)
    : await fetchBucketGateInfo(options.target, options.fetchImpl);
  const url = bucketShareUrl(options.target, options.objectId, current.key, gate);
  await replaceBucketObjectMetadata(
    options.target,
    options.credentials,
    current.key,
    current.mediaType,
    accessMetadata(options.access),
    options.fetchImpl,
  );
  if (options.access.kind === "restricted") {
    const probe = await probeBucketLinkAccess(url, options.access, options.fetchImpl);
    if (!probe.ok) {
      throw new Error(`The allow-list was stored, but the link answered HTTP ${probe.status} without sign-in. Check the gate before sharing it.`);
    }
  }
  return {
    destination: "bucket",
    action: "access",
    objectId: options.objectId,
    key: current.key,
    url,
    previousAccess: current.access,
    access: options.access,
  };
}

/** Deletes every artifact a link could hold. Deleting a missing object succeeds. */
export async function revokeBucketPublication(options: {
  target: BucketTarget;
  credentials: BucketCredentials;
  objectId: string;
  fetchImpl?: BucketFetch;
}): Promise<{ destination: "bucket"; action: "revoke"; objectId: string; deletedKeys: string[] }> {
  const objectId = validateBucketObjectId(options.objectId);
  const keys = Object.keys(ARTIFACT_FILE_NAMES).map((mediaType) => bucketObjectKey(options.target, objectId, mediaType));
  for (const key of keys) await deleteBucketObject(options.target, options.credentials, key, options.fetchImpl);
  return { destination: "bucket", action: "revoke", objectId, deletedKeys: keys };
}

/**
 * Proves the configuration end to end: upload a probe, read it back through
 * the public base URL, and delete it.
 */
export async function checkBucketTarget(options: {
  target: BucketTarget;
  credentials: BucketCredentials;
  fetchImpl?: BucketFetch;
}): Promise<{
  destination: "bucket";
  writable: true;
  publiclyReadable: boolean;
  deleted: true;
  probeUrl: string;
  gate: { detected: false } | { detected: true; signIn: boolean; enforcesAllowList: boolean; info: BucketGateInfo };
  detail?: string;
}> {
  const fetchImpl = options.fetchImpl ?? defaultFetch;
  const key = `${options.target.keyPrefix}${newBucketObjectId()}/index.html`;
  const marker = `celorga-bucket-check ${newBucketObjectId()}`;
  const body = new TextEncoder().encode(`<!doctype html><meta charset="utf-8"><meta name="robots" content="noindex"><title>Celorga check</title>${marker}`);
  await putBucketObject(options.target, options.credentials, key, body, "text/html", fetchImpl);
  const probeUrl = bucketPublicUrl(options.target, key);
  let publiclyReadable = false;
  let detail: string | undefined;
  try {
    const response = await fetchImpl(probeUrl, { method: "GET", headers: { "cache-control": "no-cache" } });
    const text = await response.text();
    publiclyReadable = response.ok && text.includes(marker);
    if (!publiclyReadable) {
      detail = response.ok
        ? "The public base URL answered, but not with the uploaded probe. Check that it points at this bucket."
        : `The public base URL answered HTTP ${response.status}. Turn on public access for the bucket (for R2, its r2.dev URL or a custom domain) and use that URL.`;
    }
  } catch (error) {
    detail = `Could not reach the public base URL: ${error instanceof Error ? error.message : String(error)}`;
  } finally {
    await deleteBucketObject(options.target, options.credentials, key, fetchImpl);
  }
  // With a gate in front, also prove that a restricted object asks for sign-in.
  const info = await fetchBucketGateInfo(options.target, fetchImpl);
  let gate: { detected: false } | { detected: true; signIn: boolean; enforcesAllowList: boolean; info: BucketGateInfo } = { detected: false };
  if (info) {
    const restrictedKey = `${options.target.keyPrefix}${newBucketObjectId()}/index.html`;
    const restricted: BucketAccess = { kind: "restricted", allow: ["@celorga-check.invalid"] };
    await putBucketObject(options.target, options.credentials, restrictedKey, body, "text/html", fetchImpl, accessMetadata(restricted));
    let enforcesAllowList = false;
    try {
      enforcesAllowList = (await probeBucketLinkAccess(bucketPublicUrl(options.target, restrictedKey), restricted, fetchImpl)).ok;
    } catch {
      enforcesAllowList = false;
    } finally {
      await deleteBucketObject(options.target, options.credentials, restrictedKey, fetchImpl);
    }
    gate = { detected: true, signIn: info.signIn, enforcesAllowList, info };
  }
  return { destination: "bucket", writable: true, publiclyReadable, deleted: true, probeUrl, gate, ...(detail ? { detail } : {}) };
}
