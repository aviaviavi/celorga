import assert from "node:assert/strict";
import crypto from "node:crypto";
import gateDefault, {
  createBucketGate,
  formatGateAllowList,
  gateAccessPolicy,
  gateIdentityAllowed,
  gateAccountBarHtml,
  gateObjectKey,
  parseGateAllowList,
  sanitizeGateReturnPath,
  GATE_ID,
  GATE_LOGIN_COOKIE,
  GATE_SESSION_COOKIE,
} from "../dist/bucketGate.js";

// --- Allow-list parsing and matching -------------------------------------

{
  const rules = parseGateAllowList(" Alice@Example.com, @LinuxFoundation.org  bob@example.com,alice@example.com ");
  assert.deepEqual(rules, [
    { kind: "email", email: "alice@example.com" },
    { kind: "domain", domain: "linuxfoundation.org" },
    { kind: "email", email: "bob@example.com" },
  ]);
  assert.equal(formatGateAllowList(rules), "alice@example.com, @linuxfoundation.org, bob@example.com");
  assert.deepEqual(parseGateAllowList(formatGateAllowList(rules)), rules);
  for (const bad of ["@", "@nodot", "alice", "alice@", "@exa mple.com", "a@b@c.com", "@-bad.com", "<x>@example.com"]) {
    assert.throws(() => parseGateAllowList(bad), /Invalid/, bad);
  }

  const lf = { provider: "google", subject: "google:1", email: "jane@linuxfoundation.org", emailVerified: true, hostedDomain: "linuxfoundation.org" };
  const restricted = { kind: "restricted", rules };
  assert.equal(gateIdentityAllowed(restricted, lf), true, "Workspace domain matches hd");
  assert.equal(gateIdentityAllowed(restricted, { ...lf, email: "ALICE@example.com", hostedDomain: undefined }), true, "exact email, case-insensitive");
  // A domain entry needs Google's verified Workspace claim, not just matching email text.
  assert.equal(gateIdentityAllowed(restricted, { ...lf, hostedDomain: undefined }), false);
  assert.equal(gateIdentityAllowed({ kind: "restricted", rules: parseGateAllowList("@gmail.com") }, { ...lf, email: "x@gmail.com", hostedDomain: undefined }), false);
  assert.equal(gateIdentityAllowed(restricted, { ...lf, emailVerified: false }), false, "unverified email is never allowed");
  assert.equal(gateIdentityAllowed(restricted, null), false);
  assert.equal(gateIdentityAllowed({ kind: "public" }, null), true);

  assert.deepEqual(gateAccessPolicy(undefined, "public"), { kind: "public" });
  assert.deepEqual(gateAccessPolicy({}, "restricted"), { kind: "restricted", rules: [] });
  assert.deepEqual(gateAccessPolicy({ "celorga-allow": "@lf.org" }, "public"), { kind: "restricted", rules: [{ kind: "domain", domain: "lf.org" }] });
  // A malformed list fails closed instead of falling back to public.
  assert.deepEqual(gateAccessPolicy({ "celorga-allow": "@lf.org, not an entry" }, "public"), { kind: "restricted", rules: [] });
  assert.deepEqual(gateAccessPolicy({ "celorga-allow": "" }, "public"), { kind: "restricted", rules: [] });
}

// --- Paths -----------------------------------------------------------------

{
  assert.equal(gateObjectKey("/p/abc/", "p/"), "p/abc/index.html");
  assert.equal(gateObjectKey("/p/abc/document.pdf", "p/"), "p/abc/document.pdf");
  assert.equal(gateObjectKey("/p/abc", "p/"), "p/abc/index.html");
  assert.equal(gateObjectKey("/other/x.html", "p/"), null);
  assert.equal(gateObjectKey("/other/x.html", ""), "other/x.html");
  assert.equal(gateObjectKey("/p/../secret", "p/"), null);
  assert.equal(gateObjectKey("/p/%2e%2e/secret", "p/"), null);
  assert.equal(gateObjectKey("/p//x", "p/"), null);
  assert.equal(gateObjectKey("/p/%ZZ", "p/"), null);
  assert.equal(gateObjectKey("/", ""), null);

  assert.equal(sanitizeGateReturnPath("/p/abc/?x=1"), "/p/abc/?x=1");
  for (const bad of [null, "", "https://evil.example/", "//evil.example/", "/\\evil.example", "/_celorga/auth/logout", "p/abc", "/p/\nabc"]) {
    assert.equal(sanitizeGateReturnPath(bad), "/", String(bad));
  }
}

// --- Fake R2 and Google ------------------------------------------------------

const CLIENT_ID = "test-client.apps.googleusercontent.com";
const CLIENT_SECRET = "test-client-secret";
const SESSION_SECRET = "s".repeat(48);
const ORIGIN = "https://docs.example.com";

class FakeBucket {
  objects = new Map();
  reads = [];
  put(key, text, { contentType = "text/html; charset=utf-8", customMetadata } = {}) {
    this.objects.set(key, { text, contentType, customMetadata });
  }
  #object(key, withBody) {
    const stored = this.objects.get(key);
    if (!stored) return null;
    const bytes = new TextEncoder().encode(stored.text);
    const object = { key, size: bytes.byteLength, httpMetadata: { contentType: stored.contentType }, customMetadata: stored.customMetadata };
    if (withBody) {
      object.body = new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close(); } });
    }
    return object;
  }
  async head(key) { this.reads.push(["head", key]); return this.#object(key, false); }
  async get(key) { this.reads.push(["get", key]); return this.#object(key, true); }
}

const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const { privateKey: rogueKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "key-1", alg: "RS256", use: "sig" };
const b64url = (value) => Buffer.from(value).toString("base64url");

function idToken(claims, { key = privateKey, kid = "key-1", alg = "RS256" } = {}) {
  const head = b64url(JSON.stringify({ alg, kid, typ: "JWT" }));
  const body = b64url(JSON.stringify(claims));
  const signature = crypto.sign("RSA-SHA256", Buffer.from(`${head}.${body}`), key).toString("base64url");
  return `${head}.${body}.${signature}`;
}

let nowMs = Date.parse("2026-12-04T12:00:00Z");
const nowSeconds = () => Math.floor(nowMs / 1000);
const google = {
  pending: new Map(), // code -> { challenge, redirectUri, claims, tokenOptions }
  jwksFetches: 0,
  tokenRequests: [],
};

async function fakeFetch(input, init = {}) {
  const url = new URL(input);
  if (url.href === "https://www.googleapis.com/oauth2/v3/certs") {
    google.jwksFetches += 1;
    return new Response(JSON.stringify({ keys: [jwk] }), { headers: { "cache-control": "public, max-age=3600" } });
  }
  if (url.href === "https://oauth2.googleapis.com/token") {
    assert.equal(init.method, "POST");
    const form = new URLSearchParams(init.body);
    google.tokenRequests.push(Object.fromEntries(form));
    const pending = google.pending.get(form.get("code"));
    if (!pending) return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
    google.pending.delete(form.get("code"));
    const challenge = crypto.createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
    if (
      form.get("client_id") !== CLIENT_ID ||
      form.get("client_secret") !== CLIENT_SECRET ||
      form.get("grant_type") !== "authorization_code" ||
      form.get("redirect_uri") !== pending.redirectUri ||
      challenge !== pending.challenge
    ) {
      return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
    }
    return new Response(JSON.stringify({ id_token: idToken(pending.claims, pending.tokenOptions), access_token: "unused" }));
  }
  throw new Error(`unexpected fetch ${url.href}`);
}

const bucket = new FakeBucket();
const env = {
  BUCKET: bucket,
  GOOGLE_CLIENT_ID: CLIENT_ID,
  GOOGLE_CLIENT_SECRET: CLIENT_SECRET,
  SESSION_SECRET,
};
const gate = createBucketGate({ fetch: fakeFetch, now: () => nowMs });

function request(path, { cookies = {}, method = "GET", testEnv = env } = {}) {
  const cookie = Object.entries(cookies).map(([name, value]) => `${name}=${value}`).join("; ");
  return gate.fetch(new Request(`${ORIGIN}${path}`, { method, headers: cookie ? { cookie } : {}, redirect: "manual" }), testEnv);
}

function setCookies(response) {
  const result = {};
  for (const header of response.headers.getSetCookie()) {
    const [pair, ...attributes] = header.split(";").map((part) => part.trim());
    const index = pair.indexOf("=");
    result[pair.slice(0, index)] = { value: pair.slice(index + 1), attributes };
  }
  return result;
}

/** Runs the whole Google sign-in for `claims`, returning the session cookie value and final response. */
async function signIn(returnPath, claimsFor, tokenOptions) {
  const start = await request(`/_celorga/auth/google/start?return=${encodeURIComponent(returnPath)}`);
  assert.equal(start.status, 302);
  const authorize = new URL(start.headers.get("location"));
  const login = setCookies(start)[GATE_LOGIN_COOKIE];
  const code = crypto.randomBytes(8).toString("hex");
  google.pending.set(code, {
    challenge: authorize.searchParams.get("code_challenge"),
    redirectUri: authorize.searchParams.get("redirect_uri"),
    claims: claimsFor(authorize.searchParams.get("nonce")),
    tokenOptions,
  });
  const callback = await request(
    `/_celorga/auth/google/callback?state=${encodeURIComponent(authorize.searchParams.get("state"))}&code=${code}`,
    { cookies: { [GATE_LOGIN_COOKIE]: login.value } },
  );
  return { start, authorize, callback, session: setCookies(callback)[GATE_SESSION_COOKIE]?.value };
}

const claims = (overrides = {}) => (nonce) => ({
  iss: "https://accounts.google.com",
  aud: CLIENT_ID,
  azp: CLIENT_ID,
  sub: "1001",
  email: "jane@linuxfoundation.org",
  email_verified: true,
  hd: "linuxfoundation.org",
  iat: nowSeconds(),
  exp: nowSeconds() + 3600,
  nonce,
  ...overrides,
});

const SECRET_TEXT = "Q4 board memo: confidential numbers";
bucket.put("p/public1/index.html", "<h1>Hello world</h1>");
bucket.put("p/lf1/index.html", `<title>${SECRET_TEXT}</title><p>${SECRET_TEXT}</p>`, {
  customMetadata: { "celorga-allow": "@linuxfoundation.org, alice@example.com" },
});
bucket.put("p/lf1/document.pdf", "%PDF-1.7 secret", {
  contentType: "application/pdf",
  customMetadata: { "celorga-allow": "@linuxfoundation.org" },
});
bucket.put("private/notes.html", "outside the prefix");

// --- Gate info ---------------------------------------------------------------

{
  const response = await request("/_celorga/gate");
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    gate: GATE_ID,
    protocol: 1,
    allowMetadataKey: "celorga-allow",
    defaultAccess: "public",
    keyPrefix: "p/",
    providers: ["google"],
    signIn: true,
    cleanUrls: true,
  });
  assert.equal(typeof gateDefault.fetch, "function", "default export is a Worker module");
}

// --- Public objects behave like today's links, served through the gate ------

{
  const response = await request("/p/public1/");
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "<h1>Hello world</h1>");
  assert.equal(response.headers.get("cache-control"), "no-store, max-age=0");
  assert.match(response.headers.get("content-security-policy"), /^sandbox allow-scripts/);
  assert.doesNotMatch(response.headers.get("content-security-policy"), /allow-same-origin/);
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");

  const head = await request("/p/public1/index.html", { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), String("<h1>Hello world</h1>".length));
  assert.equal(await head.text(), "");

  // Share links may omit the file name.
  const clean = await request("/p/public1");
  assert.equal(clean.status, 200);
  assert.equal(await clean.text(), "<h1>Hello world</h1>");
  bucket.put("p/pdfonly/document.pdf", "%PDF-1.7 public", { contentType: "application/pdf" });
  const cleanPdf = await request("/p/pdfonly");
  assert.equal(cleanPdf.status, 200);
  assert.equal(cleanPdf.headers.get("content-type"), "application/pdf");
  assert.equal((await request("/p/pdfonly/")).status, 404, "only a link without a trailing slash falls back to the PDF");
  assert.equal((await request("/p/missing")).status, 404);

  const unsandboxed = await request("/p/public1/", { testEnv: { ...env, SANDBOX_HTML: "false" } });
  assert.equal(unsandboxed.headers.get("content-security-policy"), null);

  assert.equal((await request("/private/notes.html")).status, 404, "keys outside KEY_PREFIX are not served");
  assert.equal((await request("/private/notes.html", { testEnv: { ...env, KEY_PREFIX: "" } })).status, 200);
  assert.equal((await request("/p/missing/")).status, 404);
  assert.equal((await request("/p/../private/notes.html")).status, 404);
  assert.equal((await request("/")).status, 404);
  assert.equal((await request("/_celorga/unknown")).status, 404);
  assert.equal((await request("/p/public1/", { method: "PUT" })).status, 405);
  assert.equal((await request("/p/public1/", { method: "DELETE" })).status, 405);
}

// --- Restricted object, signed out: sign-in page without any content --------

{
  const response = await request("/p/lf1/");
  assert.equal(response.status, 401);
  const html = await response.text();
  assert.match(html, /Sign in with Google/);
  assert.match(html, /<svg role="img" aria-label="Celorga"/);
  assert.ok(!html.includes(SECRET_TEXT), "the sign-in page never shows the title or content");
  assert.match(html, /\/_celorga\/auth\/google\/start\?return=%2Fp%2Flf1%2F/);
  assert.match(response.headers.get("cache-control"), /no-store/);

  // With DEFAULT_ACCESS=restricted, objects without a list are restricted to nobody.
  const strict = await request("/p/public1/", { testEnv: { ...env, DEFAULT_ACCESS: "restricted" } });
  assert.equal(strict.status, 401);
}

// --- Sign-in start: PKCE, state, nonce, and a signed short-lived login cookie --

{
  const start = await request("/_celorga/auth/google/start?return=https%3A%2F%2Fevil.example%2F");
  const authorize = new URL(start.headers.get("location"));
  assert.equal(authorize.origin + authorize.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
  assert.equal(authorize.searchParams.get("client_id"), CLIENT_ID);
  assert.equal(authorize.searchParams.get("redirect_uri"), `${ORIGIN}/_celorga/auth/google/callback`);
  assert.equal(authorize.searchParams.get("scope"), "openid email profile");
  assert.equal(authorize.searchParams.get("code_challenge_method"), "S256");
  assert.equal(authorize.searchParams.get("prompt"), "select_account");
  assert.ok(authorize.searchParams.get("state").length >= 40);
  assert.ok(authorize.searchParams.get("nonce").length >= 40);
  assert.ok(!authorize.searchParams.has("client_secret"));
  const login = setCookies(start)[GATE_LOGIN_COOKIE];
  assert.deepEqual(login.attributes, ["Path=/", "Max-Age=600", "HttpOnly", "Secure", "SameSite=Lax"]);
}

// --- Full sign-in for an LF account, then access ----------------------------

let janeSession;
{
  const { callback, session } = await signIn("/p/lf1/", claims());
  assert.equal(callback.status, 302);
  assert.equal(callback.headers.get("location"), "/p/lf1/");
  const cookies = setCookies(callback);
  assert.equal(cookies[GATE_LOGIN_COOKIE].value, "", "the login cookie is cleared");
  assert.ok(cookies[GATE_SESSION_COOKIE].attributes.includes("HttpOnly"));
  assert.ok(cookies[GATE_SESSION_COOKIE].attributes.includes("Secure"));
  assert.ok(cookies[GATE_SESSION_COOKIE].attributes.includes(`Max-Age=${12 * 3600}`));
  janeSession = session;
  const accountPath = "/_celorga/account?return=%2Fp%2Flf1%2F";
  assert.equal((await request(accountPath)).status, 401);
  const account = await request(accountPath, { cookies: { [GATE_SESSION_COOKIE]: session } });
  assert.equal(account.status, 200);
  assert.match(account.headers.get("cache-control"), /no-store/);
  const accountHtml = await account.text();
  assert.ok(accountHtml.includes("jane@linuxfoundation.org"));
  assert.match(accountHtml, /Switch account/);
  assert.match(accountHtml, /href="\/p\/lf1\/"/);
  // Restricted pages name the signed-in account instead of a generic label.
  const bar = gateAccountBarHtml(new URL("https://docs.example.com/p/lf1?x=1"), "jane<b>@linuxfoundation.org");
  assert.ok(bar.includes("Signed in as jane&#60;b&#62;@linuxfoundation.org"), bar);
  assert.ok(bar.includes('href="https://docs.example.com/_celorga/account?return=%2Fp%2Flf1%3Fx%3D1"'), bar);

  const tokenRequest = google.tokenRequests.at(-1);
  assert.equal(tokenRequest.client_secret, CLIENT_SECRET, "the secret goes only to Google's token endpoint");

  const page = await request("/p/lf1/", { cookies: { [GATE_SESSION_COOKIE]: janeSession } });
  assert.equal(page.status, 200);
  assert.ok((await page.text()).includes(SECRET_TEXT));
  assert.equal(page.headers.get("cache-control"), "private, no-store, max-age=0");
  assert.match(page.headers.get("content-security-policy"), /sandbox allow-scripts.*; frame-ancestors 'none'/);
  assert.equal(page.headers.get("x-robots-tag"), "noindex");

  const pdf = await request("/p/lf1/document.pdf", { cookies: { [GATE_SESSION_COOKIE]: janeSession } });
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers.get("content-type"), "application/pdf");
  assert.doesNotMatch(pdf.headers.get("content-security-policy"), /sandbox/, "PDFs are not sandboxed (browser viewers refuse)");

  // Returning visits reuse the cached signing keys and never call Google.
  const fetchesBefore = google.jwksFetches + google.tokenRequests.length;
  await request("/p/lf1/", { cookies: { [GATE_SESSION_COOKIE]: janeSession } });
  assert.equal(google.jwksFetches + google.tokenRequests.length, fetchesBefore);
}

// --- Exact-email entry, wrong account, and changing the list ----------------

{
  const { session: aliceSession } = await signIn("/p/lf1/", claims({ sub: "2002", email: "Alice@Example.com", hd: undefined }));
  assert.equal((await request("/p/lf1/", { cookies: { [GATE_SESSION_COOKIE]: aliceSession } })).status, 200);
  assert.equal((await request("/p/lf1/document.pdf", { cookies: { [GATE_SESSION_COOKIE]: aliceSession } })).status, 403);

  const { session: bobSession } = await signIn("/p/lf1/", claims({ sub: "3003", email: "bob@gmail.com", hd: undefined }));
  const denied = await request("/p/lf1/", { cookies: { [GATE_SESSION_COOKIE]: bobSession } });
  assert.equal(denied.status, 403);
  const html = await denied.text();
  assert.ok(!html.includes(SECRET_TEXT));
  assert.match(html, /bob@gmail\.com/);
  assert.match(html, /Switch account/);
  assert.match(html, /method="post" action="\/_celorga\/auth\/logout\?return=%2Fp%2Flf1%2F"/);

  // A personal account using a Workspace-looking address but without hd is not a domain match.
  const { session: spoof } = await signIn("/p/lf1/document.pdf", claims({ sub: "4004", email: "mallory@linuxfoundation.org", hd: undefined }));
  assert.equal((await request("/p/lf1/document.pdf", { cookies: { [GATE_SESSION_COOKIE]: spoof } })).status, 403);

  // Unverified email: signed in, but never allowed.
  const { session: unverified } = await signIn("/p/lf1/", claims({ sub: "5005", email: "alice@example.com", email_verified: false, hd: undefined }));
  assert.equal((await request("/p/lf1/", { cookies: { [GATE_SESSION_COOKIE]: unverified } })).status, 403);

  // Adding Bob takes effect on the next request with the same cookie.
  bucket.objects.get("p/lf1/index.html").customMetadata = { "celorga-allow": "@linuxfoundation.org, alice@example.com, bob@gmail.com" };
  assert.equal((await request("/p/lf1/", { cookies: { [GATE_SESSION_COOKIE]: bobSession } })).status, 200);
  // Removing Jane's domain locks her out immediately.
  bucket.objects.get("p/lf1/index.html").customMetadata = { "celorga-allow": "bob@gmail.com" };
  assert.equal((await request("/p/lf1/", { cookies: { [GATE_SESSION_COOKIE]: janeSession } })).status, 403);
  bucket.objects.get("p/lf1/index.html").customMetadata = { "celorga-allow": "@linuxfoundation.org, alice@example.com" };
}

// --- Revoke: delete the object ------------------------------------------------

{
  bucket.put("p/revoke1/index.html", SECRET_TEXT, { customMetadata: { "celorga-allow": "@linuxfoundation.org" } });
  assert.equal((await request("/p/revoke1/", { cookies: { [GATE_SESSION_COOKIE]: janeSession } })).status, 200);
  bucket.objects.delete("p/revoke1/index.html");
  assert.equal((await request("/p/revoke1/", { cookies: { [GATE_SESSION_COOKIE]: janeSession } })).status, 404);
}

// --- Cookie tampering and expiry ---------------------------------------------

{
  const [body, signature] = janeSession.split(".");
  const payload = JSON.parse(Buffer.from(body, "base64url").toString());
  const forged = b64url(JSON.stringify({ ...payload, email: "ceo@linuxfoundation.org" }));
  assert.equal((await request("/p/lf1/", { cookies: { [GATE_SESSION_COOKIE]: `${forged}.${signature}` } })).status, 401);
  assert.equal((await request("/p/lf1/", { cookies: { [GATE_SESSION_COOKIE]: "garbage" } })).status, 401);

  // A session signed with another gate's secret is rejected.
  const otherGate = { ...env, SESSION_SECRET: "o".repeat(48) };
  assert.equal((await request("/p/lf1/", { cookies: { [GATE_SESSION_COOKIE]: janeSession }, testEnv: otherGate })).status, 401);

  // A login cookie can't be replayed as a session (purpose is signed).
  const start = await request("/_celorga/auth/google/start?return=%2F");
  const login = setCookies(start)[GATE_LOGIN_COOKIE].value;
  assert.equal((await request("/p/lf1/", { cookies: { [GATE_SESSION_COOKIE]: login } })).status, 401);

  const saved = nowMs;
  nowMs += 12 * 3600 * 1000 + 1000;
  assert.equal((await request("/p/lf1/", { cookies: { [GATE_SESSION_COOKIE]: janeSession } })).status, 401, "sessions expire");
  nowMs = saved;
}

// --- Callback failures --------------------------------------------------------

async function expectFailedSignIn(label, mutate) {
  const start = await request("/_celorga/auth/google/start?return=%2Fp%2Flf1%2F");
  const authorize = new URL(start.headers.get("location"));
  const login = setCookies(start)[GATE_LOGIN_COOKIE].value;
  const code = crypto.randomBytes(8).toString("hex");
  const pending = {
    challenge: authorize.searchParams.get("code_challenge"),
    redirectUri: authorize.searchParams.get("redirect_uri"),
    claims: claims()(authorize.searchParams.get("nonce")),
    tokenOptions: undefined,
  };
  const ctx = { state: authorize.searchParams.get("state"), code, login, pending };
  mutate(ctx);
  google.pending.set(code, ctx.pending);
  const cookies = ctx.login === null ? {} : { [GATE_LOGIN_COOKIE]: ctx.login };
  const callback = await request(`/_celorga/auth/google/callback?state=${encodeURIComponent(ctx.state)}&code=${ctx.code}`, { cookies });
  assert.equal(callback.status, 400, label);
  assert.equal(setCookies(callback)[GATE_SESSION_COOKIE], undefined, `${label}: no session`);
  assert.match(await callback.text(), /Try again/);
}

await expectFailedSignIn("state mismatch", (ctx) => { ctx.state = "x".repeat(43); });
await expectFailedSignIn("missing login cookie", (ctx) => { ctx.login = null; });
await expectFailedSignIn("tampered login cookie", (ctx) => { ctx.login = ctx.login.replace(/^./, (c) => (c === "A" ? "B" : "A")); });
await expectFailedSignIn("PKCE verifier mismatch", (ctx) => { ctx.pending.challenge = "wrong"; });
await expectFailedSignIn("wrong audience", (ctx) => { ctx.pending.claims.aud = "someone-else"; });
await expectFailedSignIn("wrong issuer", (ctx) => { ctx.pending.claims.iss = "https://evil.example"; });
await expectFailedSignIn("nonce mismatch", (ctx) => { ctx.pending.claims.nonce = "replayed"; });
await expectFailedSignIn("expired token", (ctx) => { ctx.pending.claims.exp = nowSeconds() - 3600; });
await expectFailedSignIn("rogue signature", (ctx) => { ctx.pending.tokenOptions = { key: rogueKey }; });
await expectFailedSignIn("unknown key id", (ctx) => { ctx.pending.tokenOptions = { kid: "nope" }; });
await expectFailedSignIn("alg none", (ctx) => { ctx.pending.tokenOptions = { alg: "none" }; });
await expectFailedSignIn("google error", (ctx) => { ctx.code = "unknown-code"; });
{
  const saved = nowMs;
  await expectFailedSignIn("expired login cookie", () => { nowMs += 11 * 60 * 1000; });
  nowMs = saved;
}

// Return paths are sanitized end to end: a hostile return lands on "/".
{
  const { callback } = await signIn("//evil.example/", claims());
  assert.equal(callback.headers.get("location"), "/");
}

// --- Sign out -----------------------------------------------------------------

{
  assert.equal((await request("/_celorga/auth/logout?return=%2Fp%2Flf1%2F")).status, 405, "sign-out needs POST");
  const out = await request("/_celorga/auth/logout?return=%2Fp%2Flf1%2F", { method: "POST" });
  assert.equal(out.status, 302);
  assert.equal(out.headers.get("location"), "/p/lf1/");
  assert.equal(setCookies(out)[GATE_SESSION_COOKIE].value, "");
}

// --- Misconfigured gate fails closed for restricted links only ----------------

{
  const weak = { BUCKET: bucket, GOOGLE_CLIENT_ID: CLIENT_ID, GOOGLE_CLIENT_SECRET: CLIENT_SECRET, SESSION_SECRET: "short" };
  const restricted = await request("/p/lf1/", { testEnv: weak, cookies: { [GATE_SESSION_COOKIE]: janeSession } });
  assert.equal(restricted.status, 503);
  assert.ok(!(await restricted.text()).includes(SECRET_TEXT));
  assert.equal((await request("/p/public1/", { testEnv: weak })).status, 200);
  assert.equal((await request("/_celorga/auth/google/start", { testEnv: { BUCKET: bucket, SESSION_SECRET } })).status, 503);
  const info = await (await request("/_celorga/gate", { testEnv: weak })).json();
  assert.equal(info.signIn, false);
  assert.deepEqual(info.providers, []);
}

// --- Denied responses don't leave the object body unread ---------------------

{
  let cancelled = false;
  const tracking = {
    async head() { return null; },
    async get(key) {
      return {
        key, size: 3, httpMetadata: { contentType: "text/html" }, customMetadata: { "celorga-allow": "@lf.org" },
        body: new ReadableStream({ cancel() { cancelled = true; } }),
      };
    },
  };
  const response = await request("/p/x/", { testEnv: { ...env, BUCKET: tracking } });
  assert.equal(response.status, 401);
  assert.equal(cancelled, true);
}

console.log("bucket gate tests passed");
