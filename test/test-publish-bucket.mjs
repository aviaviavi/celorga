import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  bucketRestrictedAccess,
  normalizeBucketTarget,
  signS3Request,
} from "../dist/publishBucket.js";
import { createBucketGate } from "../dist/bucketGate.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = path.join(repoRoot, "dist", "cli.js");

// AWS Signature Version 4 reference vector (S3 "GET Object" example).
{
  const headers = signS3Request({
    method: "GET",
    url: "https://examplebucket.s3.amazonaws.com/test.txt",
    headers: { Range: "bytes=0-9" },
    payloadHash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    credentials: { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" },
    region: "us-east-1",
    now: new Date("2013-05-24T00:00:00Z"),
  });
  assert.equal(
    headers.authorization,
    "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
  );
}

// Target validation: R2's per-bucket S3 API URL names the bucket; plain HTTP
// is accepted only for loopback test servers.
{
  const target = normalizeBucketTarget({
    endpoint: "https://0123456789abcdef.r2.cloudflarestorage.com/team-links",
    publicBaseUrl: "https://pub-example.r2.dev/",
  });
  assert.deepEqual(target, {
    endpoint: "https://0123456789abcdef.r2.cloudflarestorage.com",
    bucket: "team-links",
    region: "auto",
    publicBaseUrl: "https://pub-example.r2.dev",
    keyPrefix: "p/",
  });
  assert.throws(() => normalizeBucketTarget({ endpoint: "http://storage.example.com", bucket: "team-links", publicBaseUrl: "https://x.example" }), /https/);
  assert.throws(() => normalizeBucketTarget({ endpoint: "https://storage.example.com", bucket: "Bad_Name", publicBaseUrl: "https://x.example" }), /Invalid bucket name/);
  assert.throws(() => normalizeBucketTarget({ endpoint: "https://storage.example.com/a", bucket: "b-bucket", publicBaseUrl: "https://x.example" }), /does not match/);
  assert.throws(() => normalizeBucketTarget({ endpoint: "https://storage.example.com", bucket: "team-links", publicBaseUrl: "https://x.example", keyPrefix: "../up/" }), /key-prefix/);
}

// A minimal S3-compatible store: signed PUT/DELETE under /BUCKET/KEY and
// anonymous GET under /public/KEY.
const objects = new Map();
const requests = [];
const server = http.createServer((request, response) => {
  const chunks = [];
  request.on("data", (chunk) => chunks.push(chunk));
  request.on("end", () => {
    const body = Buffer.concat(chunks);
    const url = new URL(request.url, "http://127.0.0.1");
    requests.push({ method: request.method, path: url.pathname, headers: request.headers });
    if (url.pathname.startsWith("/public/")) {
      const object = objects.get(decodeURIComponent(url.pathname.slice("/public/".length)));
      if (!object || request.method !== "GET") {
        response.writeHead(404).end("missing");
        return;
      }
      response.writeHead(200, { "content-type": object.contentType, "cache-control": object.cacheControl }).end(object.body);
      return;
    }
    const authorization = String(request.headers.authorization || "");
    if (!authorization.startsWith("AWS4-HMAC-SHA256 Credential=AKIDTESTONLY/") || !authorization.includes("/auto/s3/aws4_request")) {
      response.writeHead(403).end("<Error><Code>AccessDenied</Code><Message>bad signature</Message></Error>");
      return;
    }
    assert.equal(request.headers["x-amz-content-sha256"], crypto.createHash("sha256").update(body).digest("hex"));
    assert.ok(!authorization.includes("secret-test-only"));
    if (!url.pathname.startsWith("/test-bucket/")) {
      response.writeHead(404).end("<Error><Code>NoSuchBucket</Code></Error>");
      return;
    }
    const key = decodeURIComponent(url.pathname.slice("/test-bucket/".length));
    const metadataOf = (headers) => Object.fromEntries(
      Object.entries(headers).filter(([name]) => name.startsWith("x-amz-meta-")).map(([name, value]) => [name.slice("x-amz-meta-".length), String(value)]),
    );
    if (request.method === "PUT" && request.headers["x-amz-copy-source"]) {
      assert.equal(request.headers["x-amz-copy-source"], `/test-bucket/${url.pathname.slice("/test-bucket/".length)}`);
      assert.equal(request.headers["x-amz-metadata-directive"], "REPLACE");
      const source = objects.get(key);
      if (!source) {
        response.writeHead(404).end("<Error><Code>NoSuchKey</Code></Error>");
        return;
      }
      objects.set(key, { ...source, contentType: request.headers["content-type"], cacheControl: request.headers["cache-control"], metadata: metadataOf(request.headers) });
      response.writeHead(200).end("<CopyObjectResult><ETag>\"abc124\"</ETag></CopyObjectResult>");
    } else if (request.method === "PUT") {
      objects.set(key, { body, contentType: request.headers["content-type"], cacheControl: request.headers["cache-control"], metadata: metadataOf(request.headers) });
      response.writeHead(200, { etag: '"abc123"' }).end();
    } else if (request.method === "HEAD") {
      const object = objects.get(key);
      if (!object) {
        response.writeHead(404).end();
        return;
      }
      const headers = { "content-type": object.contentType, "content-length": String(object.body.byteLength), etag: '"abc123"' };
      for (const [name, value] of Object.entries(object.metadata ?? {})) headers[`x-amz-meta-${name}`] = value;
      response.writeHead(200, headers).end();
    } else if (request.method === "DELETE") {
      objects.delete(key);
      response.writeHead(204).end();
    } else {
      response.writeHead(405).end();
    }
  });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;

// The real gate Worker in front of the same objects, as an R2 binding would see them.
const gateBucket = {
  async head(key) {
    const object = objects.get(key);
    return object ? { key, size: object.body.byteLength, httpMetadata: { contentType: object.contentType }, customMetadata: object.metadata } : null;
  },
  async get(key) {
    const object = await this.head(key);
    if (!object) return null;
    const bytes = objects.get(key).body;
    return { ...object, body: new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(bytes)); controller.close(); } }) };
  },
};
const gateEnv = { BUCKET: gateBucket, GOOGLE_CLIENT_ID: "1-test.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "gate-secret", SESSION_SECRET: "g".repeat(48) };
const gate = createBucketGate();
let gateEnabled = true;
let gateDropsMetadata = false;
const gateServer = http.createServer(async (request, response) => {
  if (!gateEnabled) {
    response.writeHead(404).end("no gate");
    return;
  }
  const env = gateDropsMetadata
    ? { ...gateEnv, BUCKET: { head: async (k) => ({ ...(await gateBucket.head(k)), customMetadata: {} }), get: async (k) => { const o = await gateBucket.get(k); return o && { ...o, customMetadata: {} }; } } }
    : gateEnv;
  const answer = await gate.fetch(new Request(`http://127.0.0.1${request.url}`, { method: request.method, headers: request.headers }), env);
  response.writeHead(answer.status, Object.fromEntries(answer.headers));
  response.end(Buffer.from(await answer.arrayBuffer()));
});
await new Promise((resolve) => gateServer.listen(0, "127.0.0.1", resolve));
const gateBaseUrl = `http://127.0.0.1:${gateServer.address().port}`;
const endpoint = `http://127.0.0.1:${port}`;
const publicBaseUrl = `${endpoint}/public`;

function runCli(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd: repoRoot,
      env: { ...process.env, CELORGA_BUCKET_ACCESS_KEY_ID: "", CELORGA_BUCKET_SECRET_ACCESS_KEY: "", ...env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

const credentials = { CELORGA_BUCKET_ACCESS_KEY_ID: "AKIDTESTONLY", CELORGA_BUCKET_SECRET_ACCESS_KEY: "secret-test-only" };
const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "celorga-publish-bucket-"));
const sourcePath = path.join(fixtureRoot, "brief.org");
fs.writeFileSync(sourcePath, `#+TITLE: Field Notes\n\n* Summary\n:PROPERTIES:\n:ID: 0f0b5a7e-3a1c-4a52-9a8e-111111111111\n:SECRET: NEVER-PUBLISH\n:END:\nPublic findings.\n`);
const bucketArgs = ["--to", "bucket", "--endpoint", endpoint, "--bucket", "test-bucket", "--public-base-url", publicBaseUrl];

try {
  // Preview never contacts the bucket or needs keys.
  const preview = await runCli(["publish", "document", "--file", sourcePath, ...bucketArgs, "--format", "json"]);
  assert.equal(preview.status, 0, preview.stderr);
  const previewPayload = JSON.parse(preview.stdout);
  assert.equal(previewPayload.applied, false);
  assert.equal(previewPayload.destination.destination, "bucket");
  assert.equal(previewPayload.destination.mediaType, "text/html");
  assert.equal(requests.length, 0);

  // Applying without keys fails before any request.
  const missingKeys = await runCli(["publish", "document", "--file", sourcePath, ...bucketArgs, "--apply", "--format", "json"]);
  assert.notEqual(missingKeys.status, 0);
  assert.match(missingKeys.stderr, /CELORGA_BUCKET_ACCESS_KEY_ID/);
  assert.equal(requests.length, 0);

  // Publish the sealed web page under a new unguessable object ID.
  const published = await runCli(["publish", "document", "--file", sourcePath, ...bucketArgs, "--apply", "--format", "json"], credentials);
  assert.equal(published.status, 0, published.stderr);
  const result = JSON.parse(published.stdout).destination;
  assert.equal(result.action, "create");
  assert.match(result.objectId, /^[A-Za-z0-9_-]{32}$/);
  assert.equal(result.key, `p/${result.objectId}/index.html`);
  assert.equal(result.url, `${publicBaseUrl}/p/${result.objectId}/index.html`);
  const page = await fetch(result.url);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("cache-control"), "no-store, max-age=0");
  assert.equal(page.headers.get("content-type"), "text/html; charset=utf-8");
  const html = await page.text();
  assert.match(html, /Public findings/);
  assert.doesNotMatch(html, /NEVER-PUBLISH/);
  assert.match(html, /Content-Security-Policy/);
  assert.match(html, /noindex/);

  // Republishing the same object as a PDF keeps the link ID and removes the web page.
  const pdfPath = path.join(fixtureRoot, "brief.pdf");
  fs.writeFileSync(pdfPath, "%PDF-1.4\n% synthetic\n%%EOF\n");
  const replaceWithoutFlag = await runCli(["publish", "document", "--file", sourcePath, ...bucketArgs, "--object-id", result.objectId, "--apply"], credentials);
  assert.notEqual(replaceWithoutFlag.status, 0);
  assert.match(replaceWithoutFlag.stderr, /--replace-existing/);
  const replaced = await runCli([
    "publish", "document", "--file", sourcePath, ...bucketArgs,
    "--object-id", result.objectId, "--replace-existing", "--pdf-file", pdfPath, "--apply", "--format", "json",
  ], credentials);
  assert.equal(replaced.status, 0, replaced.stderr);
  const replacedResult = JSON.parse(replaced.stdout).destination;
  assert.equal(replacedResult.action, "replace");
  assert.equal(replacedResult.objectId, result.objectId);
  assert.equal(replacedResult.url, `${publicBaseUrl}/p/${result.objectId}/document.pdf`);
  assert.equal((await fetch(result.url)).status, 404);
  assert.equal((await fetch(replacedResult.url)).status, 200);

  // Revoke previews, then deletes every artifact for the link.
  const revokeArgs = ["publish", "bucket", "revoke", "--endpoint", endpoint, "--bucket", "test-bucket", "--public-base-url", publicBaseUrl, "--object-id", result.objectId];
  const revokePreview = await runCli([...revokeArgs, "--format", "json"]);
  assert.equal(revokePreview.status, 0, revokePreview.stderr);
  assert.equal((await fetch(replacedResult.url)).status, 200);
  const revoked = await runCli([...revokeArgs, "--apply", "--format", "json"], credentials);
  assert.equal(revoked.status, 0, revoked.stderr);
  assert.deepEqual(JSON.parse(revoked.stdout).result.deletedKeys, [`p/${result.objectId}/index.html`, `p/${result.objectId}/document.pdf`]);
  assert.equal((await fetch(replacedResult.url)).status, 404);

  // Check proves write, public read, and delete; a wrong public URL fails clearly.
  const checkArgs = ["publish", "bucket", "check", "--endpoint", `${endpoint}/test-bucket`, "--public-base-url", publicBaseUrl, "--apply", "--format", "json"];
  const checked = await runCli(checkArgs, credentials);
  assert.equal(checked.status, 0, checked.stderr);
  assert.equal(JSON.parse(checked.stdout).result.publiclyReadable, true);
  assert.equal(objects.size, 0);
  const wrongPublic = await runCli(["publish", "bucket", "check", "--endpoint", endpoint, "--bucket", "test-bucket", "--public-base-url", `${endpoint}/elsewhere`, "--apply", "--format", "json"], credentials);
  assert.equal(wrongPublic.status, 0, wrongPublic.stderr);
  assert.equal(JSON.parse(wrongPublic.stdout).result.publiclyReadable, false);
  assert.match(JSON.parse(wrongPublic.stdout).result.detail, /HTTP 403/);
  assert.equal(objects.size, 0);
  const wrongPublicText = await runCli(["publish", "bucket", "check", "--endpoint", endpoint, "--bucket", "test-bucket", "--public-base-url", `${endpoint}/elsewhere`, "--apply"], credentials);
  assert.equal(wrongPublicText.status, 1);
  assert.match(wrongPublicText.stdout, /NOT readable/);

  // Storage errors surface the provider's code without leaking the secret.
  const denied = await runCli(["publish", "document", "--file", sourcePath, ...bucketArgs, "--apply"], { ...credentials, CELORGA_BUCKET_ACCESS_KEY_ID: "WRONGKEY" });
  assert.notEqual(denied.status, 0);
  assert.match(denied.stderr, /HTTP 403\): AccessDenied/);
  assert.doesNotMatch(denied.stderr + denied.stdout, /secret-test-only/);

  // Bucket options are rejected for other destinations.
  const mixed = await runCli(["publish", "document", "--file", sourcePath, "--to", "web", "--out-dir", path.join(fixtureRoot, "web"), "--endpoint", endpoint]);
  assert.notEqual(mixed.status, 0);
  assert.match(mixed.stderr, /require --to bucket/);

  // --- Restricted links through a Celorga gate --------------------------------

  const gateArgs = ["--to", "bucket", "--endpoint", endpoint, "--bucket", "test-bucket", "--public-base-url", gateBaseUrl];

  // --allow is refused when no gate answers at the public base URL (plain BYO bucket).
  const before = objects.size;
  const noGate = await runCli(["publish", "document", "--file", sourcePath, ...bucketArgs, "--allow", "@example.org", "--apply"], credentials);
  assert.notEqual(noGate.status, 0);
  assert.match(noGate.stderr, /root of --public-base-url|No Celorga gate/);
  assert.equal(objects.size, before, "nothing is uploaded when the gate is missing");
  gateEnabled = false;
  const gateDown = await runCli(["publish", "document", "--file", sourcePath, ...gateArgs, "--allow", "@example.org", "--apply"], credentials);
  assert.notEqual(gateDown.status, 0);
  assert.match(gateDown.stderr, /No Celorga gate answers/);
  assert.equal(objects.size, before);
  gateEnabled = true;

  // Invalid entries fail before anything else.
  const badEntry = await runCli(["publish", "document", "--file", sourcePath, ...gateArgs, "--allow", "not-an-email"]);
  assert.notEqual(badEntry.status, 0);
  assert.match(badEntry.stderr, /Invalid email entry/);
  const both = await runCli(["publish", "document", "--file", sourcePath, ...gateArgs, "--object-id", result.objectId, "--replace-existing", "--allow", "@example.org", "--public"]);
  assert.match(both.stderr, /cannot be combined/);
  const publicNew = await runCli(["publish", "document", "--file", sourcePath, ...gateArgs, "--public"]);
  assert.match(publicNew.stderr, /--public only applies when replacing/);

  // Preview describes the access without contacting anything.
  const requestsBefore = requests.length;
  const restrictedPreview = await runCli(["publish", "document", "--file", sourcePath, ...gateArgs, "--allow", "@Example.org,alice@example.com", "--allow", "bob@example.com", "--format", "json"]);
  assert.equal(restrictedPreview.status, 0, restrictedPreview.stderr);
  const previewAccess = JSON.parse(restrictedPreview.stdout).destination.access;
  assert.deepEqual(previewAccess.allow, ["@example.org", "alice@example.com", "bob@example.com"]);
  assert.match(previewAccess.description, /only @example\.org, alice@example\.com, bob@example\.com/);
  assert.equal(requests.length, requestsBefore);

  // Publish restricted: stored as metadata, and the gate asks anonymous viewers to sign in.
  const restricted = await runCli(["publish", "document", "--file", sourcePath, ...gateArgs, "--allow", "@example.org", "--allow", "alice@example.com", "--apply", "--format", "json"], credentials);
  assert.equal(restricted.status, 0, restricted.stderr);
  const restrictedResult = JSON.parse(restricted.stdout).destination;
  assert.deepEqual(restrictedResult.access, { kind: "restricted", allow: ["@example.org", "alice@example.com"] });
  // A gate that serves clean URLs gets the short share link /p/ID.
  assert.equal(restrictedResult.url, `${gateBaseUrl}/p/${restrictedResult.objectId}`);
  assert.equal(restrictedResult.key, `p/${restrictedResult.objectId}/index.html`);
  assert.equal(objects.get(restrictedResult.key).metadata["celorga-allow"], "@example.org, alice@example.com");
  const anonymous = await fetch(restrictedResult.url);
  assert.equal(anonymous.status, 401);
  assert.doesNotMatch(await anonymous.text(), /Public findings/);

  // access show reads it back.
  const accessBase = ["publish", "bucket", "access", "--endpoint", endpoint, "--bucket", "test-bucket", "--public-base-url", gateBaseUrl, "--object-id", restrictedResult.objectId];
  const shown = await runCli([accessBase[0], accessBase[1], accessBase[2], "show", ...accessBase.slice(3), "--format", "json"], credentials);
  assert.equal(shown.status, 0, shown.stderr);
  assert.deepEqual(JSON.parse(shown.stdout).result.access, { kind: "restricted", allow: ["@example.org", "alice@example.com"] });
  const shownText = await runCli(["publish", "bucket", "access", "show", ...accessBase.slice(3)], credentials);
  assert.match(shownText.stdout, /access: only @example\.org, alice@example\.com \(Google sign-in\)/);

  // Replacing the content without --allow keeps the restriction (never silently public).
  const kept = await runCli(["publish", "document", "--file", sourcePath, ...gateArgs, "--object-id", restrictedResult.objectId, "--replace-existing", "--apply", "--format", "json"], credentials);
  assert.equal(kept.status, 0, kept.stderr);
  assert.deepEqual(JSON.parse(kept.stdout).destination.access, { kind: "restricted", allow: ["@example.org", "alice@example.com"] });
  assert.equal(objects.get(restrictedResult.key).metadata["celorga-allow"], "@example.org, alice@example.com");
  assert.equal((await fetch(restrictedResult.url)).status, 401);
  // ...including when switching the link to a PDF.
  const keptPdf = await runCli(["publish", "document", "--file", sourcePath, ...gateArgs, "--object-id", restrictedResult.objectId, "--replace-existing", "--pdf-file", pdfPath, "--apply", "--format", "json"], credentials);
  assert.equal(keptPdf.status, 0, keptPdf.stderr);
  const pdfUrl = JSON.parse(keptPdf.stdout).destination.url;
  assert.equal(pdfUrl, restrictedResult.url, "the link keeps its address when it switches to a PDF");
  assert.equal((await fetch(pdfUrl)).status, 401);
  assert.equal(objects.has(restrictedResult.key), false);

  // access set: preview changes nothing; apply rewrites metadata in place, same URL and content.
  const setPreview = await runCli(["publish", "bucket", "access", "set", ...accessBase.slice(3), "--allow", "carol@example.com", "--format", "json"], credentials);
  assert.equal(setPreview.status, 0, setPreview.stderr);
  const pdfKey = `p/${restrictedResult.objectId}/document.pdf`;
  assert.equal(objects.get(pdfKey).metadata["celorga-allow"], "@example.org, alice@example.com");
  const pdfBytesBefore = Buffer.from(objects.get(pdfKey).body);
  const setApplied = await runCli(["publish", "bucket", "access", "set", ...accessBase.slice(3), "--allow", "carol@example.com", "--apply", "--format", "json"], credentials);
  assert.equal(setApplied.status, 0, setApplied.stderr);
  const setResult = JSON.parse(setApplied.stdout).result;
  assert.deepEqual(setResult.previousAccess, { kind: "restricted", allow: ["@example.org", "alice@example.com"] });
  assert.deepEqual(setResult.access, { kind: "restricted", allow: ["carol@example.com"] });
  assert.equal(setResult.url, pdfUrl);
  assert.equal(objects.get(pdfKey).metadata["celorga-allow"], "carol@example.com");
  assert.equal(objects.get(pdfKey).contentType, "application/pdf");
  assert.equal(objects.get(pdfKey).cacheControl, "no-store, max-age=0");
  assert.deepEqual(Buffer.from(objects.get(pdfKey).body), pdfBytesBefore);
  // --public removes the list; the gate then serves it to anyone.
  const madePublic = await runCli(["publish", "bucket", "access", "set", ...accessBase.slice(3), "--public", "--apply", "--format", "json"], credentials);
  assert.equal(madePublic.status, 0, madePublic.stderr);
  assert.equal(objects.get(pdfKey).metadata["celorga-allow"], undefined);
  const publicPdf = await fetch(pdfUrl);
  assert.equal(publicPdf.status, 200);
  assert.match(publicPdf.headers.get("content-type"), /application\/pdf/);
  // The full key keeps working for links shared before clean URLs.
  assert.equal((await fetch(`${gateBaseUrl}/${pdfKey}`)).status, 200);
  const needsAccess = await runCli(["publish", "bucket", "access", "set", ...accessBase.slice(3)], credentials);
  assert.match(needsAccess.stderr, /requires --allow/);
  const missingLink = await runCli(["publish", "bucket", "access", "show", "--endpoint", endpoint, "--bucket", "test-bucket", "--public-base-url", gateBaseUrl, "--object-id", "A".repeat(32)], credentials);
  assert.match(missingLink.stderr, /No artifact is stored/);

  // A gate that is not bound to this bucket's metadata leaves restricted links open: Celorga deletes the upload and fails.
  gateDropsMetadata = true;
  const keysBefore = new Set(objects.keys());
  const unenforced = await runCli(["publish", "document", "--file", sourcePath, ...gateArgs, "--allow", "@example.org", "--apply"], credentials);
  assert.notEqual(unenforced.status, 0);
  assert.match(unenforced.stderr, /answered HTTP 200 without sign-in.*deleted it/);
  assert.deepEqual(new Set(objects.keys()), keysBefore, "the unprotected upload was removed");
  const unenforcedSet = await runCli(["publish", "bucket", "access", "set", ...accessBase.slice(3), "--allow", "@example.org", "--apply"], credentials);
  assert.notEqual(unenforcedSet.status, 0);
  assert.match(unenforcedSet.stderr, /answered HTTP 200 without sign-in/);
  gateDropsMetadata = false;

  // check detects the gate and proves restricted probes ask for sign-in.
  const gateCheck = await runCli(["publish", "bucket", "check", "--endpoint", endpoint, "--bucket", "test-bucket", "--public-base-url", gateBaseUrl, "--apply", "--format", "json"], credentials);
  assert.equal(gateCheck.status, 0, gateCheck.stderr);
  const gateCheckResult = JSON.parse(gateCheck.stdout).result;
  assert.equal(gateCheckResult.publiclyReadable, true);
  assert.equal(gateCheckResult.gate.detected, true);
  assert.equal(gateCheckResult.gate.signIn, true);
  assert.equal(gateCheckResult.gate.enforcesAllowList, true);
  const plainCheck = JSON.parse((await runCli(checkArgs, credentials)).stdout).result;
  assert.deepEqual(plainCheck.gate, { detected: false });
  gateDropsMetadata = true;
  const brokenGateCheck = await runCli(["publish", "bucket", "check", "--endpoint", endpoint, "--bucket", "test-bucket", "--public-base-url", gateBaseUrl, "--apply"], credentials);
  assert.equal(brokenGateCheck.status, 1);
  assert.match(brokenGateCheck.stdout, /restricted probe did NOT ask for sign-in/);
  gateDropsMetadata = false;
  assert.equal([...objects.keys()].filter((key) => !keysBefore.has(key)).length, 0, "check leaves no probes behind");

  // Allow-list helpers reject oversized lists.
  assert.throws(() => bucketRestrictedAccess(Array.from({ length: 120 }, (_, i) => `person${i}@example-organization.com`)), /longer than 1800 bytes/);
  assert.throws(() => bucketRestrictedAccess([","]), /at least one/);

  // `--to public-link` publishes with the Celorga app's bucket, key, and link
  // list (here a fixture standing in for its preferences and Keychain), so an
  // agent needs no endpoint, key, or object ID.
  {
    const stateFile = path.join(fixtureRoot, "app-state.json");
    const b64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64");
    const configuration = { endpoint, bucket: "test-bucket", region: "auto", publicBaseURL: publicBaseUrl, keyPrefix: "p/", supportsRestrictedLinks: false };
    const otherLink = {
      id: "o".repeat(32), title: "Other", url: `${publicBaseUrl}/p/${"o".repeat(32)}/index.html`, mediaType: "text/html",
      sourcePath: "/elsewhere/other.org", formatRawValue: "html", stableKey: "/elsewhere/other.org\nscope:document\nformat:html",
      targetIdentity: `${endpoint}\ntest-bucket\np/`, bucketName: "test-bucket", createdAt: 1, updatedAt: 1,
    };
    fs.writeFileSync(stateFile, JSON.stringify({ defaults: { "org.celorga.public-bucket.publications": b64([otherLink]) }, keychain: {} }));
    const appEnv = { CELORGA_APP_STATE_FIXTURE: stateFile };
    const appArgs = ["publish", "document", "--file", sourcePath, "--to", "public-link", "--format", "json"];

    const unconfigured = await runCli(appArgs, appEnv);
    assert.notEqual(unconfigured.status, 0);
    assert.match(unconfigured.stderr, /No public bucket is set up in the Celorga app/);

    const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    state.defaults["org.celorga.public-bucket.configuration"] = b64(configuration);
    fs.writeFileSync(stateFile, JSON.stringify(state));
    const requestCount = requests.length;
    const appPreview = await runCli(appArgs, appEnv);
    assert.equal(appPreview.status, 0, appPreview.stderr);
    const appPreviewDestination = JSON.parse(appPreview.stdout).destination;
    assert.equal(appPreviewDestination.action, "create");
    assert.equal(appPreviewDestination.bucket, "test-bucket");
    assert.match(appPreviewDestination.appSettings, /first link/);
    assert.equal(requests.length, requestCount, "a preview contacts nothing");

    const noKey = await runCli([...appArgs, "--apply"], appEnv);
    assert.notEqual(noKey.status, 0);
    assert.match(noKey.stderr, /no access key for its public bucket/);

    state.keychain["Org2Workspace.PublicBucket/s3-access-key"] = JSON.stringify({ accessKeyID: "AKIDTESTONLY", secretAccessKey: "secret-test-only" });
    fs.writeFileSync(stateFile, JSON.stringify(state));
    const appPublished = await runCli([...appArgs, "--apply"], appEnv);
    assert.equal(appPublished.status, 0, appPublished.stderr);
    const appResult = JSON.parse(appPublished.stdout).destination;
    assert.equal(appResult.action, "create");
    assert.equal(appResult.recordedInApp, true);
    assert.doesNotMatch(appPublished.stdout + appPublished.stderr, /secret-test-only/);
    const recorded = JSON.parse(Buffer.from(JSON.parse(fs.readFileSync(stateFile, "utf8")).defaults["org.celorga.public-bucket.publications"], "base64").toString("utf8"));
    assert.deepEqual(recorded.map((link) => link.id), [appResult.objectId, otherLink.id], "the new link is listed first and others are kept");
    assert.equal(recorded[0].stableKey, `${sourcePath}\nscope:document\nformat:html`);
    assert.equal(recorded[0].targetIdentity, `${endpoint}\ntest-bucket\np/`);
    assert.equal(recorded[0].formatRawValue, "html");
    assert.equal(recorded[0].allowList, null);
    assert.equal(typeof recorded[0].createdAt, "number");

    // Publishing again updates the same link in place, as the app would.
    const appAgainPreview = JSON.parse((await runCli(appArgs, appEnv)).stdout).destination;
    assert.equal(appAgainPreview.action, "replace");
    assert.equal(appAgainPreview.objectId, appResult.objectId);
    const appAgain = await runCli([...appArgs, "--apply"], appEnv);
    assert.equal(appAgain.status, 0, appAgain.stderr);
    const againResult = JSON.parse(appAgain.stdout).destination;
    assert.equal(againResult.action, "replace");
    assert.equal(againResult.objectId, appResult.objectId);
    const relisted = JSON.parse(Buffer.from(JSON.parse(fs.readFileSync(stateFile, "utf8")).defaults["org.celorga.public-bucket.publications"], "base64").toString("utf8"));
    assert.equal(relisted.length, 2);
    assert.equal(relisted[0].createdAt, recorded[0].createdAt);
    assert.ok(relisted[0].updatedAt >= recorded[0].updatedAt);

    // Command-line options still win, and --app does not apply to local destinations.
    const webApp = await runCli(["publish", "document", "--file", sourcePath, "--to", "web", "--out-dir", path.join(fixtureRoot, "web"), "--app"], appEnv);
    assert.notEqual(webApp.status, 0);
    assert.match(webApp.stderr, /--app applies to public links/);
  }
} finally {
  server.close();
  gateServer.close();
  fs.rmSync(fixtureRoot, { recursive: true, force: true });
}

console.log("publish bucket tests passed");
