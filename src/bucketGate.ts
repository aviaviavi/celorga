/**
 * Celorga bucket gate: a Cloudflare Worker that serves published artifacts
 * from a private R2 bucket and enforces a per-artifact allow-list.
 *
 * - The bucket has no public access. This Worker reads it through an R2
 *   binding, so the Worker is the only way in.
 * - Each object carries its own policy in custom metadata
 *   (`celorga-allow: @example.org, alice@example.com`). Objects without that
 *   key follow `DEFAULT_ACCESS` ("public" keeps existing links working).
 * - Viewers sign in with Google (OIDC, PKCE, state, nonce). Domain entries
 *   match Google's verified Workspace domain claim (`hd`), never just the
 *   email text. Exact entries match a verified email.
 * - The session cookie records who the viewer is, never what they may open:
 *   the policy is re-read from the object on every request, so changes and
 *   revocations take effect on the next load.
 * - HTML is served with a CSP sandbox (opaque origin), so one artifact's
 *   scripts cannot read other artifacts with the viewer's session.
 *
 * Built to extend to a hosted multi-tenant service: identities are
 * provider-qualified, `celorga-owner` is reserved for per-object ownership,
 * and the gate describes itself at `/_celorga/gate`.
 *
 * This module has no imports and uses only Web APIs available in Workers and
 * Node 20+, so the compiled file is uploaded to Cloudflare unchanged.
 */

export const GATE_ID = "celorga-bucket-gate";
export const GATE_PROTOCOL_VERSION = 1;
export const GATE_ALLOW_METADATA_KEY = "celorga-allow";
/** Reserved for a hosted service: the account that owns an object. Not enforced by a self-hosted gate. */
export const GATE_OWNER_METADATA_KEY = "celorga-owner";
export const GATE_ROUTE_PREFIX = "/_celorga/";
export const GATE_INFO_PATH = "/_celorga/gate";
export const GATE_GOOGLE_START_PATH = "/_celorga/auth/google/start";
export const GATE_GOOGLE_CALLBACK_PATH = "/_celorga/auth/google/callback";
export const GATE_LOGOUT_PATH = "/_celorga/auth/logout";
export const GATE_SESSION_COOKIE = "__Host-celorga-session";
export const GATE_LOGIN_COOKIE = "__Host-celorga-login";
export const GATE_DEFAULT_KEY_PREFIX = "p/";
export const GATE_DEFAULT_SESSION_TTL_SECONDS = 12 * 60 * 60;
export const GATE_MIN_SECRET_LENGTH = 32;

const LOGIN_TTL_SECONDS = 10 * 60;
const CLOCK_SKEW_SECONDS = 60;
const GOOGLE_AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const GOOGLE_ISSUERS = new Set(["https://accounts.google.com", "accounts.google.com"]);
const HTML_SANDBOX =
  "sandbox allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads";
const PUBLIC_CACHE_CONTROL = "no-store, max-age=0";
const PRIVATE_CACHE_CONTROL = "private, no-store, max-age=0";

// ---------------------------------------------------------------------------
// Access policy

export type GateAccessRule = { kind: "email"; email: string } | { kind: "domain"; domain: string };
export type GateAccessPolicy = { kind: "public" } | { kind: "restricted"; rules: GateAccessRule[] };
export type GateDefaultAccess = "public" | "restricted";

/** Who a viewer is. `subject` is provider-qualified (`google:<sub>`) so more providers can be added later. */
export type GateIdentity = {
  provider: "google";
  subject: string;
  email: string;
  emailVerified: boolean;
  hostedDomain?: string | undefined;
};

const DOMAIN_PATTERN = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const EMAIL_LOCAL_PATTERN = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}$/;

/** Parses one allow-list entry: `alice@example.com` or `@example.org` (a Google Workspace domain). */
export function parseGateAccessRule(entry: string): GateAccessRule {
  const value = entry.trim().toLowerCase();
  if (value.startsWith("@")) {
    const domain = value.slice(1);
    if (!DOMAIN_PATTERN.test(domain)) throw new Error(`Invalid domain entry: ${entry}`);
    return { kind: "domain", domain };
  }
  const at = value.lastIndexOf("@");
  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  if (at <= 0 || !EMAIL_LOCAL_PATTERN.test(local) || !DOMAIN_PATTERN.test(domain)) {
    throw new Error(`Invalid email entry: ${entry}`);
  }
  return { kind: "email", email: value };
}

/** Parses a comma- or whitespace-separated allow-list, dropping duplicates. Throws on an invalid entry. */
export function parseGateAllowList(value: string): GateAccessRule[] {
  const seen = new Set<string>();
  const rules: GateAccessRule[] = [];
  for (const entry of value.split(/[\s,]+/)) {
    if (!entry) continue;
    const rule = parseGateAccessRule(entry);
    const key = formatGateAccessRule(rule);
    if (seen.has(key)) continue;
    seen.add(key);
    rules.push(rule);
  }
  return rules;
}

export function formatGateAccessRule(rule: GateAccessRule): string {
  return rule.kind === "domain" ? `@${rule.domain}` : rule.email;
}

/** The metadata value Celorga writes for a restricted object. */
export function formatGateAllowList(rules: GateAccessRule[]): string {
  return rules.map(formatGateAccessRule).join(", ");
}

/**
 * Reads an object's policy from its custom metadata. A present but malformed
 * allow-list fails closed: the object is restricted to nobody.
 */
export function gateAccessPolicy(
  customMetadata: Record<string, string> | undefined,
  defaultAccess: GateDefaultAccess,
): GateAccessPolicy {
  const raw = customMetadata?.[GATE_ALLOW_METADATA_KEY];
  if (raw === undefined) return defaultAccess === "public" ? { kind: "public" } : { kind: "restricted", rules: [] };
  try {
    return { kind: "restricted", rules: parseGateAllowList(raw) };
  } catch {
    return { kind: "restricted", rules: [] };
  }
}

export function gateIdentityAllowed(policy: GateAccessPolicy, identity: GateIdentity | null): boolean {
  if (policy.kind === "public") return true;
  if (!identity || !identity.emailVerified) return false;
  const email = identity.email.toLowerCase();
  const hostedDomain = identity.hostedDomain?.toLowerCase();
  return policy.rules.some((rule) =>
    rule.kind === "email" ? rule.email === email : hostedDomain !== undefined && rule.domain === hostedDomain,
  );
}

// ---------------------------------------------------------------------------
// Environment

/** The subset of Cloudflare's R2 object API the gate uses. */
export type GateObjectHead = {
  key: string;
  size: number;
  httpMetadata?: { contentType?: string | undefined } | undefined;
  customMetadata?: Record<string, string> | undefined;
};
export type GateObjectBody = GateObjectHead & { body: ReadableStream<Uint8Array> };
export type GateBucket = {
  head(key: string): Promise<GateObjectHead | null>;
  get(key: string): Promise<GateObjectBody | null>;
};

export type GateEnv = {
  BUCKET: GateBucket;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  SESSION_SECRET?: string;
  /** "public" (default) or "restricted": access for objects without an allow-list. */
  DEFAULT_ACCESS?: string;
  /** Only keys under this prefix are served. Default "p/"; "" serves the whole bucket. */
  KEY_PREFIX?: string;
  SESSION_TTL_SECONDS?: string;
  /** "false" serves HTML without the CSP sandbox. */
  SANDBOX_HTML?: string;
};

type GateConfig = {
  bucket: GateBucket;
  defaultAccess: GateDefaultAccess;
  keyPrefix: string;
  sessionTtlSeconds: number;
  sandboxHtml: boolean;
  google: { clientId: string; clientSecret: string } | null;
  sessionSecret: string | null;
};

function gateConfig(env: GateEnv): GateConfig {
  const defaultAccess = (env.DEFAULT_ACCESS ?? "public").trim().toLowerCase() === "restricted" ? "restricted" : "public";
  const ttl = Number.parseInt(env.SESSION_TTL_SECONDS ?? "", 10);
  const clientId = env.GOOGLE_CLIENT_ID?.trim() ?? "";
  const clientSecret = env.GOOGLE_CLIENT_SECRET?.trim() ?? "";
  const sessionSecret = env.SESSION_SECRET ?? "";
  return {
    bucket: env.BUCKET,
    defaultAccess,
    keyPrefix: env.KEY_PREFIX ?? GATE_DEFAULT_KEY_PREFIX,
    sessionTtlSeconds: Number.isFinite(ttl) && ttl > 0 ? Math.min(ttl, 30 * 24 * 60 * 60) : GATE_DEFAULT_SESSION_TTL_SECONDS,
    sandboxHtml: (env.SANDBOX_HTML ?? "true").trim().toLowerCase() !== "false",
    google: clientId && clientSecret ? { clientId, clientSecret } : null,
    sessionSecret: sessionSecret.length >= GATE_MIN_SECRET_LENGTH ? sessionSecret : null,
  };
}

function signInConfigured(config: GateConfig): boolean {
  return config.google !== null && config.sessionSecret !== null;
}

// ---------------------------------------------------------------------------
// Encoding and signing helpers

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecode(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) throw new Error("invalid base64url");
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function randomToken(byteLength = 32): string {
  return base64UrlEncode(crypto.getRandomValues(new Uint8Array(byteLength)));
}

async function sha256Base64Url(value: string): Promise<string> {
  return base64UrlEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value))));
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

/** `<payload>.<signature>`; the purpose is signed too, so a login cookie can never pass as a session. */
async function signValue(secret: string, purpose: string, payload: unknown): Promise<string> {
  const body = base64UrlEncode(encoder.encode(JSON.stringify(payload)));
  const signature = await crypto.subtle.sign("HMAC", await hmacKey(secret), encoder.encode(`${purpose}.${body}`));
  return `${body}.${base64UrlEncode(new Uint8Array(signature))}`;
}

async function verifyValue<T>(secret: string, purpose: string, value: string | undefined): Promise<T | null> {
  if (!value) return null;
  const parts = value.split(".");
  if (parts.length !== 2) return null;
  const [body, signature] = parts as [string, string];
  try {
    const valid = await crypto.subtle.verify(
      "HMAC",
      await hmacKey(secret),
      base64UrlDecode(signature),
      encoder.encode(`${purpose}.${body}`),
    );
    if (!valid) return null;
    return JSON.parse(decoder.decode(base64UrlDecode(body))) as T;
  } catch {
    return null;
  }
}

function constantTimeEqual(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  return difference === 0;
}

function readCookie(request: Request, name: string): string | undefined {
  const header = request.headers.get("cookie");
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return undefined;
}

function cookieHeader(name: string, value: string, maxAgeSeconds: number): string {
  return `${name}=${value}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; Secure; SameSite=Lax`;
}

// ---------------------------------------------------------------------------
// Sessions

type SessionPayload = {
  v: 1;
  p: "google";
  sub: string;
  email: string;
  ev: boolean;
  hd?: string;
  iat: number;
  exp: number;
};

type LoginPayload = {
  v: 1;
  state: string;
  nonce: string;
  verifier: string;
  ret: string;
  exp: number;
};

async function readSession(request: Request, config: GateConfig, nowSeconds: number): Promise<GateIdentity | null> {
  if (!config.sessionSecret) return null;
  const payload = await verifyValue<SessionPayload>(config.sessionSecret, "session", readCookie(request, GATE_SESSION_COOKIE));
  if (!payload || payload.v !== 1 || payload.p !== "google" || typeof payload.exp !== "number" || payload.exp <= nowSeconds) {
    return null;
  }
  if (typeof payload.sub !== "string" || typeof payload.email !== "string") return null;
  return {
    provider: "google",
    subject: payload.sub,
    email: payload.email,
    emailVerified: payload.ev === true,
    hostedDomain: typeof payload.hd === "string" ? payload.hd : undefined,
  };
}

// ---------------------------------------------------------------------------
// Google ID token verification

type Jwk = JsonWebKey & { kid?: string };
type GoogleIdTokenClaims = {
  iss?: unknown;
  aud?: unknown;
  azp?: unknown;
  sub?: unknown;
  exp?: unknown;
  iat?: unknown;
  nonce?: unknown;
  email?: unknown;
  email_verified?: unknown;
  hd?: unknown;
};

export type GateFetch = (input: string, init?: RequestInit) => Promise<Response>;

export type GateOptions = {
  fetch?: GateFetch;
  /** Milliseconds since the epoch. */
  now?: () => number;
};

class GoogleKeys {
  private keys: Jwk[] = [];
  private expiresAt = 0;

  constructor(private readonly fetchImpl: GateFetch, private readonly now: () => number) {}

  async key(kid: string): Promise<Jwk | undefined> {
    if (this.now() >= this.expiresAt || !this.keys.some((key) => key.kid === kid)) await this.refresh();
    return this.keys.find((key) => key.kid === kid);
  }

  private async refresh(): Promise<void> {
    const response = await this.fetchImpl(GOOGLE_JWKS_URL);
    if (!response.ok) throw new Error(`Google signing keys answered HTTP ${response.status}`);
    const body = (await response.json()) as { keys?: Jwk[] };
    this.keys = Array.isArray(body.keys) ? body.keys : [];
    const maxAge = /max-age=(\d+)/.exec(response.headers.get("cache-control") ?? "");
    this.expiresAt = this.now() + Math.min(Number(maxAge?.[1] ?? 3600), 24 * 3600) * 1000;
  }
}

async function verifyGoogleIdToken(
  idToken: string,
  keys: GoogleKeys,
  options: { clientId: string; nonce: string; nowSeconds: number },
): Promise<GateIdentity> {
  const parts = idToken.split(".");
  if (parts.length !== 3) throw new Error("malformed ID token");
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
  const header = JSON.parse(decoder.decode(base64UrlDecode(headerPart))) as { alg?: unknown; kid?: unknown };
  if (header.alg !== "RS256" || typeof header.kid !== "string") throw new Error("unsupported ID token algorithm");
  const jwk = await keys.key(header.kid);
  if (!jwk) throw new Error("unknown ID token signing key");
  const key = await crypto.subtle.importKey(
    "jwk",
    { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    base64UrlDecode(signaturePart),
    encoder.encode(`${headerPart}.${payloadPart}`),
  );
  if (!valid) throw new Error("ID token signature is invalid");
  const claims = JSON.parse(decoder.decode(base64UrlDecode(payloadPart))) as GoogleIdTokenClaims;
  if (typeof claims.iss !== "string" || !GOOGLE_ISSUERS.has(claims.iss)) throw new Error("ID token issuer is not Google");
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audiences.includes(options.clientId)) throw new Error("ID token audience does not match");
  if (audiences.length > 1 && claims.azp !== options.clientId) throw new Error("ID token authorized party does not match");
  if (typeof claims.exp !== "number" || claims.exp + CLOCK_SKEW_SECONDS <= options.nowSeconds) throw new Error("ID token expired");
  if (typeof claims.iat !== "number" || claims.iat - CLOCK_SKEW_SECONDS > options.nowSeconds) throw new Error("ID token issued in the future");
  if (typeof claims.nonce !== "string" || !constantTimeEqual(claims.nonce, options.nonce)) throw new Error("ID token nonce does not match");
  if (typeof claims.sub !== "string" || !claims.sub) throw new Error("ID token has no subject");
  if (typeof claims.email !== "string" || !claims.email) throw new Error("ID token has no email");
  return {
    provider: "google",
    subject: `google:${claims.sub}`,
    email: claims.email.toLowerCase(),
    emailVerified: claims.email_verified === true || claims.email_verified === "true",
    hostedDomain: typeof claims.hd === "string" && claims.hd ? claims.hd.toLowerCase() : undefined,
  };
}

// ---------------------------------------------------------------------------
// Pages

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);
}

function page(status: number, title: string, bodyHtml: string, headers: Record<string, string> = {}): Response {
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${escapeHtml(title)}</title>
<style>
:root{color-scheme:light dark}
body{margin:0;min-height:100vh;display:grid;place-items:center;font:16px/1.5 -apple-system,system-ui,sans-serif;background:Canvas;color:CanvasText}
main{max-width:26rem;padding:2rem;text-align:center}
h1{font-size:1.35rem;margin:0 0 .5rem}
p{margin:.5rem 0;opacity:.8}
.actions{margin-top:1.25rem;display:flex;gap:.6rem;justify-content:center;flex-wrap:wrap}
a.button,button{font:inherit;padding:.55rem 1rem;border-radius:.5rem;border:1px solid #8884;background:transparent;color:inherit;text-decoration:none;cursor:pointer}
a.primary{background:#1a73e8;border-color:#1a73e8;color:#fff}
form{margin:0}
</style></head><body><main>${brand}${bodyHtml}</main></body></html>`;
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": PRIVATE_CACHE_CONTROL,
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      ...headers,
    },
  });
}

// The gate is a single uploaded module. Keep its inline mark in sync with
// docs/brand/celorga/logo-light.svg and use the page foreground in dark mode.
const brand = `<svg role="img" aria-label="Celorga" viewBox="240 65 480 470" width="54" height="54" xmlns="http://www.w3.org/2000/svg">
  <path d="M627.7 162.1 A180 180 0 1 0 627.7 437.9" fill="none" stroke="currentColor" stroke-width="80" stroke-linecap="round"/>
  <path d="M622 352V248 M667 326L577 274 M577 326L667 274" fill="none" stroke="#14b8a6" stroke-width="26" stroke-linecap="round"/>
</svg>`;

function startUrl(returnPath: string): string {
  return `${GATE_GOOGLE_START_PATH}?return=${encodeURIComponent(returnPath)}`;
}

function signInPage(returnPath: string): Response {
  return page(
    401,
    "Sign in to view",
    `<h1>Sign in to view</h1>
<p>This document is shared with specific people.</p>
<div class="actions"><a class="button primary" href="${escapeHtml(startUrl(returnPath))}">Sign in with Google</a></div>`,
  );
}

function forbiddenPage(identity: GateIdentity, returnPath: string): Response {
  return page(
    403,
    "You don't have access",
    `<h1>You don't have access</h1>
<p>You're signed in as <strong>${escapeHtml(identity.email)}</strong>.</p>
<p>Ask the person who shared this link to add you, or switch to another account.</p>
<div class="actions"><a class="button primary" href="${escapeHtml(startUrl(returnPath))}">Switch account</a>
<form method="post" action="${GATE_LOGOUT_PATH}?return=${escapeHtml(encodeURIComponent(returnPath))}"><button type="submit">Sign out</button></form></div>`,
  );
}

function notFoundPage(): Response {
  return page(404, "Not found", `<h1>Not found</h1><p>This link doesn't exist or is no longer shared.</p>`);
}

function unavailablePage(): Response {
  return page(
    503,
    "Sign-in unavailable",
    `<h1>Sign-in unavailable</h1><p>This document is shared with specific people, but this gate isn't configured for sign-in yet.</p>`,
  );
}

function signInFailedPage(returnPath: string, headers: Record<string, string>): Response {
  return page(
    400,
    "Sign-in didn't finish",
    `<h1>Sign-in didn't finish</h1><p>Google sign-in was cancelled or expired.</p>
<div class="actions"><a class="button primary" href="${escapeHtml(startUrl(returnPath))}">Try again</a></div>`,
    headers,
  );
}

function redirect(location: string, cookies: string[] = []): Response {
  const headers = new Headers({ location, "cache-control": PRIVATE_CACHE_CONTROL, "referrer-policy": "no-referrer" });
  for (const cookie of cookies) headers.append("set-cookie", cookie);
  return new Response(null, { status: 302, headers });
}

// ---------------------------------------------------------------------------
// Request handling

/** Accepts only same-origin paths outside the gate's own routes. */
export function sanitizeGateReturnPath(value: string | null | undefined): string {
  if (!value || value.length > 2048) return "/";
  if (!value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return "/";
  if (/[\u0000-\u001f\u007f]/.test(value)) return "/";
  if (value.startsWith(GATE_ROUTE_PREFIX)) return "/";
  return value;
}

/** Maps a request path to an object key, or null when it must not be served. */
export function gateObjectKey(pathname: string, keyPrefix: string): string | null {
  let path: string;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (!path.startsWith("/")) return null;
  let key = path.slice(1);
  if (!key) return null;
  if (key.endsWith("/")) key += "index.html";
  // A share link may omit the file name: /p/ID serves p/ID/index.html.
  else if (!key.slice(key.lastIndexOf("/") + 1).includes(".")) key += "/index.html";
  if (!/^[A-Za-z0-9._~/-]+$/.test(key)) return null;
  if (key.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) return null;
  if (keyPrefix && !key.startsWith(keyPrefix)) return null;
  return key;
}

/** Whether a request path names a link without its file name, such as /p/ID. */
function gateCleanPath(pathname: string): boolean {
  return !pathname.endsWith("/") && !pathname.slice(pathname.lastIndexOf("/") + 1).includes(".");
}

const ACCOUNT_PATH = "/_celorga/account";

// Cloudflare provides a streaming HTML parser. Node callers can still serve
// the original bytes when running without the Workers runtime.
declare const HTMLRewriter: {
  new(): {
    on(selector: string, handlers: { element(element: { prepend(html: string, options: { html: boolean }): void }): void }): {
      transform(response: Response): Response;
    };
  };
};

/**
 * The bar a restricted page shows its viewer: who they are signed in as, as a
 * link to the gate's account page. The only code an author can put in a
 * Celorga-published page runs in opaque-origin preview frames, which cannot
 * read this bar, and whoever runs the gate can already see who signs in, so
 * naming the account here reveals nothing new.
 */
export function gateAccountBarHtml(url: URL, email: string): string {
  const href = new URL(ACCOUNT_PATH, url.origin);
  href.searchParams.set("return", url.pathname + url.search);
  // An absolute URL, independent of the document's base.
  return `<nav aria-label="Viewer account" style="text-align:right;padding:6px 12px;font:13px system-ui"><a target="_blank" rel="noopener noreferrer" href="${escapeHtml(href.href)}">Signed in as ${escapeHtml(email)}</a></nav>`;
}

function withAccountLink(response: Response, url: URL, identity: GateIdentity): Response {
  if (typeof HTMLRewriter === "undefined" || !/^text\/html\b/i.test(response.headers.get("content-type") ?? "")) return response;
  response.headers.delete("content-length");
  if (!response.body) return response;
  const link = gateAccountBarHtml(url, identity.email);
  return new HTMLRewriter().on("body", {
    element(body) { body.prepend(link, { html: true }); },
  }).transform(response);
}

function contentTypeFor(object: GateObjectHead): string {
  const declared = object.httpMetadata?.contentType;
  if (declared) return declared;
  if (object.key.endsWith(".html")) return "text/html; charset=utf-8";
  if (object.key.endsWith(".pdf")) return "application/pdf";
  return "application/octet-stream";
}

function objectResponse(object: GateObjectHead, body: ReadableStream<Uint8Array> | null, policy: GateAccessPolicy, config: GateConfig): Response {
  const contentType = contentTypeFor(object);
  const headers: Record<string, string> = {
    "content-type": contentType,
    "cache-control": policy.kind === "public" ? PUBLIC_CACHE_CONTROL : PRIVATE_CACHE_CONTROL,
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  };
  if (typeof object.size === "number") headers["content-length"] = String(object.size);
  const csp: string[] = [];
  if (config.sandboxHtml && /^text\/html\b/i.test(contentType)) csp.push(HTML_SANDBOX);
  if (policy.kind === "restricted") {
    csp.push("frame-ancestors 'none'");
    headers["x-robots-tag"] = "noindex";
  }
  if (csp.length) headers["content-security-policy"] = csp.join("; ");
  return new Response(body, { status: 200, headers });
}

async function serveObject(request: Request, url: URL, config: GateConfig, nowSeconds: number): Promise<Response> {
  const key = gateObjectKey(url.pathname, config.keyPrefix);
  if (!key) return notFoundPage();
  const isHead = request.method === "HEAD";
  // One read per request: the policy comes from the same object version as the body.
  const read = (objectKey: string) => (isHead ? config.bucket.head(objectKey) : config.bucket.get(objectKey));
  let object = await read(key);
  // A link without a file name may hold a PDF instead of a web page.
  if (!object && gateCleanPath(url.pathname)) object = await read(key.replace(/index\.html$/, "document.pdf"));
  if (!object) return notFoundPage();
  const body = isHead ? null : (object as GateObjectBody).body;
  const policy = gateAccessPolicy(object.customMetadata, config.defaultAccess);
  if (policy.kind === "public") return objectResponse(object, body, policy, config);

  const returnPath = sanitizeGateReturnPath(`${url.pathname}${url.search}`);
  const deny = async (response: Response): Promise<Response> => {
    await body?.cancel().catch(() => undefined);
    return response;
  };
  if (!signInConfigured(config)) return deny(unavailablePage());
  const identity = await readSession(request, config, nowSeconds);
  if (!identity) return deny(signInPage(returnPath));
  if (!gateIdentityAllowed(policy, identity)) return deny(forbiddenPage(identity, returnPath));
  return withAccountLink(objectResponse(object, body, policy, config), url, identity);
}

function callbackUrl(url: URL): string {
  return `${url.origin}${GATE_GOOGLE_CALLBACK_PATH}`;
}

async function startGoogleSignIn(url: URL, config: GateConfig, nowSeconds: number): Promise<Response> {
  if (!config.google || !config.sessionSecret) return unavailablePage();
  const login: LoginPayload = {
    v: 1,
    state: randomToken(),
    nonce: randomToken(),
    verifier: randomToken(48),
    ret: sanitizeGateReturnPath(url.searchParams.get("return")),
    exp: nowSeconds + LOGIN_TTL_SECONDS,
  };
  const authorize = new URL(GOOGLE_AUTHORIZE_URL);
  authorize.search = new URLSearchParams({
    client_id: config.google.clientId,
    redirect_uri: callbackUrl(url),
    response_type: "code",
    scope: "openid email profile",
    state: login.state,
    nonce: login.nonce,
    code_challenge: await sha256Base64Url(login.verifier),
    code_challenge_method: "S256",
    prompt: "select_account",
  }).toString();
  return redirect(authorize.toString(), [
    cookieHeader(GATE_LOGIN_COOKIE, await signValue(config.sessionSecret, "login", login), LOGIN_TTL_SECONDS),
  ]);
}

async function finishGoogleSignIn(
  request: Request,
  url: URL,
  config: GateConfig,
  nowSeconds: number,
  fetchImpl: GateFetch,
  keys: GoogleKeys,
): Promise<Response> {
  if (!config.google || !config.sessionSecret) return unavailablePage();
  const clearLogin = cookieHeader(GATE_LOGIN_COOKIE, "", 0);
  const login = await verifyValue<LoginPayload>(config.sessionSecret, "login", readCookie(request, GATE_LOGIN_COOKIE));
  const returnPath = sanitizeGateReturnPath(login?.ret);
  const failed = () => signInFailedPage(returnPath, { "set-cookie": clearLogin });
  const state = url.searchParams.get("state") ?? "";
  const code = url.searchParams.get("code") ?? "";
  if (!login || login.v !== 1 || login.exp <= nowSeconds || !state || !code || !constantTimeEqual(state, login.state)) {
    return failed();
  }

  const tokenResponse = await fetchImpl(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: config.google.clientId,
      client_secret: config.google.clientSecret,
      redirect_uri: callbackUrl(url),
      code_verifier: login.verifier,
    }).toString(),
  });
  if (!tokenResponse.ok) return failed();
  const token = (await tokenResponse.json().catch(() => ({}))) as { id_token?: unknown };
  if (typeof token.id_token !== "string") return failed();

  let identity: GateIdentity;
  try {
    identity = await verifyGoogleIdToken(token.id_token, keys, { clientId: config.google.clientId, nonce: login.nonce, nowSeconds });
  } catch {
    return failed();
  }
  const session: SessionPayload = {
    v: 1,
    p: "google",
    sub: identity.subject,
    email: identity.email,
    ev: identity.emailVerified,
    ...(identity.hostedDomain ? { hd: identity.hostedDomain } : {}),
    iat: nowSeconds,
    exp: nowSeconds + config.sessionTtlSeconds,
  };
  return redirect(returnPath, [
    clearLogin,
    cookieHeader(GATE_SESSION_COOKIE, await signValue(config.sessionSecret, "session", session), config.sessionTtlSeconds),
  ]);
}

function gateInfo(config: GateConfig): Response {
  return new Response(
    JSON.stringify({
      gate: GATE_ID,
      protocol: GATE_PROTOCOL_VERSION,
      allowMetadataKey: GATE_ALLOW_METADATA_KEY,
      defaultAccess: config.defaultAccess,
      keyPrefix: config.keyPrefix,
      providers: signInConfigured(config) ? ["google"] : [],
      signIn: signInConfigured(config),
      // Serves /p/ID for p/ID/index.html or p/ID/document.pdf.
      cleanUrls: true,
    }),
    {
      status: 200,
      headers: { "content-type": "application/json", "cache-control": PUBLIC_CACHE_CONTROL, "x-content-type-options": "nosniff" },
    },
  );
}

export type BucketGate = { fetch(request: Request, env: GateEnv): Promise<Response> };

export function createBucketGate(options: GateOptions = {}): BucketGate {
  const fetchImpl: GateFetch = options.fetch ?? ((input, init) => fetch(input, init));
  const now = options.now ?? (() => Date.now());
  const keys = new GoogleKeys(fetchImpl, now);
  return {
    async fetch(request: Request, env: GateEnv): Promise<Response> {
      try {
        const config = gateConfig(env);
        const url = new URL(request.url);
        const nowSeconds = Math.floor(now() / 1000);
        const path = url.pathname;
        if (path === GATE_LOGOUT_PATH) {
          if (request.method !== "POST") return page(405, "Method not allowed", "<h1>Method not allowed</h1>", { allow: "POST" });
          return redirect(sanitizeGateReturnPath(url.searchParams.get("return")), [cookieHeader(GATE_SESSION_COOKIE, "", 0)]);
        }
        if (request.method !== "GET" && request.method !== "HEAD") {
          return page(405, "Method not allowed", "<h1>Method not allowed</h1>", { allow: "GET, HEAD" });
        }
        if (path === ACCOUNT_PATH) {
          const returnPath = sanitizeGateReturnPath(url.searchParams.get("return"));
          const identity = await readSession(request, config, nowSeconds);
          if (!identity) return signInPage(returnPath);
          return page(200, "Your Google account", `<h1>Your Google account</h1>
<p>Signed in as <strong>${escapeHtml(identity.email)}</strong></p>
<div class="actions"><a class="button primary" href="${escapeHtml(startUrl(returnPath))}">Switch account</a>
<a class="button" href="${escapeHtml(returnPath)}">Return to document</a></div>`);
        }
        if (path === GATE_INFO_PATH) return gateInfo(config);
        if (path === GATE_GOOGLE_START_PATH) return startGoogleSignIn(url, config, nowSeconds);
        if (path === GATE_GOOGLE_CALLBACK_PATH) return finishGoogleSignIn(request, url, config, nowSeconds, fetchImpl, keys);
        if (path.startsWith(GATE_ROUTE_PREFIX)) return notFoundPage();
        return serveObject(request, url, config, nowSeconds);
      } catch {
        return page(500, "Something went wrong", "<h1>Something went wrong</h1><p>Try again in a moment.</p>");
      }
    },
  };
}

export default createBucketGate();
