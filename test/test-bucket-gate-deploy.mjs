import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  deployBucketGate,
  gateWorkerMetadata,
  planGateDeploy,
  readGateWorkerSource,
  validateGateDeployOptions,
} from "../dist/bucketGateDeploy.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const TOKEN = "cf-token-test-only";
const CLIENT_ID = "123456789012-abcdef.apps.googleusercontent.com";

const baseOptions = validateGateDeployOptions({
  accountId: ACCOUNT,
  bucket: "team-links",
  hostname: "Docs.Example.com.",
  googleClientId: CLIENT_ID,
  scriptName: "celorga-gate",
  keyPrefix: "p/",
  defaultAccess: "public",
  rotateSessionSecret: false,
  disableR2Dev: false,
});
assert.equal(baseOptions.hostname, "docs.example.com");

// Validation.
for (const [patch, pattern] of [
  [{ accountId: "nope" }, /account-id/],
  [{ hostname: "https://docs.example.com" }, /hostname/],
  [{ googleClientId: "abc" }, /google-client-id/],
  [{ bucket: "Bad_Bucket" }, /bucket name/],
  [{ keyPrefix: "../x/" }, /key-prefix/],
  [{ sessionTtlSeconds: 10 }, /session-ttl/],
]) {
  assert.throws(() => validateGateDeployOptions({ ...baseOptions, ...patch }), pattern);
}

// The shipped Worker is an ES module with a default export, and the metadata binds the bucket.
const source = readGateWorkerSource();
assert.match(source, /export default createBucketGate\(\)/);
assert.doesNotMatch(source, /^import /m, "the Worker has no imports, so it uploads as one module");
const metadata = gateWorkerMetadata(baseOptions);
assert.equal(metadata.main_module, "bucketGate.js");
assert.deepEqual(metadata.keep_bindings, ["secret_text"]);
assert.deepEqual(metadata.bindings, [
  { type: "r2_bucket", name: "BUCKET", bucket_name: "team-links" },
  { type: "plain_text", name: "GOOGLE_CLIENT_ID", text: CLIENT_ID },
  { type: "plain_text", name: "DEFAULT_ACCESS", text: "public" },
  { type: "plain_text", name: "KEY_PREFIX", text: "p/" },
]);
assert.ok(!JSON.stringify(metadata).includes("secret_text\",\"name"), "secrets are never part of the upload metadata");

const plan = planGateDeploy(baseOptions);
assert.equal(plan.publicBaseUrl, "https://docs.example.com");
assert.equal(plan.googleRedirectUri, "https://docs.example.com/_celorga/auth/google/callback");

// --- Fake Cloudflare API ------------------------------------------------------

function fakeCloudflare({ existingSecrets = null, zone = true, r2Dev = { domain: "pub-abc.r2.dev", enabled: true }, customDomains = [], domainFails = false } = {}) {
  const calls = [];
  const state = { secrets: existingSecrets ? new Set(existingSecrets) : null, secretValues: {}, r2Dev: { ...r2Dev }, script: null, domains: [] };
  const json = (status, result, success = status < 400, errors = []) =>
    new Response(JSON.stringify({ success, result, errors, messages: [] }), { status, headers: { "content-type": "application/json" } });
  const fetchImpl = async (url, init) => {
    assert.equal(init.headers.authorization, `Bearer ${TOKEN}`);
    const parsed = new URL(url);
    assert.equal(parsed.origin + "/client/v4", "https://api.cloudflare.com/client/v4");
    const route = parsed.pathname.replace("/client/v4", "");
    calls.push({ method: init.method, route, search: parsed.search, body: init.body });
    const script = `/accounts/${ACCOUNT}/workers/scripts/celorga-gate`;
    if (init.method === "GET" && route === `${script}/secrets`) {
      return state.secrets ? json(200, [...state.secrets].map((name) => ({ name, type: "secret_text" }))) : json(404, null, false, [{ code: 10007, message: "workers.api.error.script_not_found" }]);
    }
    if (init.method === "PUT" && route === script) {
      assert.ok(init.body instanceof FormData);
      const meta = JSON.parse(init.body.get("metadata"));
      const module = init.body.get("bucketGate.js");
      assert.equal(module.type, "application/javascript+module");
      state.script = { meta, source: await module.text() };
      state.secrets ??= new Set();
      return json(200, { id: "celorga-gate" });
    }
    if (init.method === "PUT" && route === `${script}/secrets`) {
      const body = JSON.parse(init.body);
      assert.equal(body.type, "secret_text");
      if (!state.script) return json(404, null, false, [{ code: 10007, message: "script not found" }]);
      state.secrets.add(body.name);
      state.secretValues[body.name] = body.text;
      return json(200, { name: body.name, type: "secret_text" });
    }
    if (init.method === "GET" && route === "/zones") {
      const name = parsed.searchParams.get("name");
      assert.equal(parsed.searchParams.get("account.id"), ACCOUNT);
      return json(200, zone && name === "example.com" ? [{ id: "zone-123", name: "example.com" }] : []);
    }
    if (init.method === "PUT" && route === `/accounts/${ACCOUNT}/workers/domains`) {
      if (domainFails) return json(409, null, false, [{ code: 100117, message: `hostname already has externally managed DNS records; token ${TOKEN}` }]);
      state.domains.push(JSON.parse(init.body));
      return json(200, { id: "domain-1" });
    }
    if (route === `/accounts/${ACCOUNT}/r2/buckets/team-links/domains/managed`) {
      if (init.method === "GET") return json(200, { bucketId: "b", ...state.r2Dev });
      state.r2Dev.enabled = JSON.parse(init.body).enabled;
      return json(200, { bucketId: "b", ...state.r2Dev });
    }
    if (init.method === "GET" && route === `/accounts/${ACCOUNT}/r2/buckets/team-links/domains/custom`) {
      return json(200, { domains: customDomains });
    }
    throw new Error(`unexpected Cloudflare call ${init.method} ${route}`);
  };
  return { calls, state, fetchImpl };
}

const gateUp = async () => new Response(JSON.stringify({ gate: "celorga-bucket-gate", protocol: 1, signIn: true }), { status: 200 });

// First deploy: Google secret required.
{
  const cf = fakeCloudflare();
  await assert.rejects(
    deployBucketGate(baseOptions, { apiToken: TOKEN }, { fetchImpl: cf.fetchImpl, gateFetch: gateUp }),
    /first deploy needs the Google client secret in CELORGA_GATE_GOOGLE_CLIENT_SECRET/,
  );
  assert.equal(cf.state.script, null, "nothing is uploaded without the secret");
}

// First deploy end to end.
{
  const cf = fakeCloudflare();
  const result = await deployBucketGate(
    baseOptions,
    { apiToken: TOKEN, googleClientSecret: "google-secret-test" },
    { fetchImpl: cf.fetchImpl, gateFetch: gateUp, randomSecret: () => "session-secret-generated-xxxxxxxxxxxxxxxxxxxxx" },
  );
  assert.equal(result.action, "create");
  assert.equal(cf.state.script.source, source, "uploads the compiled Worker unchanged");
  assert.deepEqual(cf.state.script.meta.bindings, metadata.bindings);
  assert.deepEqual(cf.state.secretValues, { GOOGLE_CLIENT_SECRET: "google-secret-test", SESSION_SECRET: "session-secret-generated-xxxxxxxxxxxxxxxxxxxxx" });
  assert.deepEqual(result.secrets, { GOOGLE_CLIENT_SECRET: "set", SESSION_SECRET: "generated" });
  assert.deepEqual(cf.state.domains, [{ hostname: "docs.example.com", service: "celorga-gate", zone_id: "zone-123" }]);
  assert.equal(result.domain.attached, true);
  // Secrets are only stored after the script exists.
  const order = cf.calls.map((call) => `${call.method} ${call.route.split("/").slice(-1)[0]}`);
  assert.ok(order.indexOf("PUT celorga-gate") < order.indexOf("PUT secrets"));
  // The r2.dev URL bypasses the gate: reported, not silently changed.
  assert.equal(result.bucketPublicAccess.r2Dev, "enabled");
  assert.equal(cf.state.r2Dev.enabled, true);
  assert.ok(result.warnings.some((warning) => /pub-abc\.r2\.dev.*bypass the gate.*--disable-r2-dev/.test(warning)));
  assert.equal(result.gateInfo.reachable, true);
  assert.equal(result.gateInfo.signIn, true);
  assert.equal(result.googleRedirectUri, "https://docs.example.com/_celorga/auth/google/callback");
  assert.ok(result.nextSteps[0].includes(result.googleRedirectUri));
  assert.ok(!JSON.stringify(result).includes("google-secret-test"), "secrets never appear in the result");
  assert.ok(!JSON.stringify(result).includes("session-secret-generated"));
}

// Redeploy keeps both secrets unless asked; --disable-r2-dev turns off r2.dev; bucket custom domains warn.
{
  const cf = fakeCloudflare({ existingSecrets: ["GOOGLE_CLIENT_SECRET", "SESSION_SECRET"], customDomains: [{ domain: "files.example.com", enabled: true }] });
  const result = await deployBucketGate({ ...baseOptions, disableR2Dev: true }, { apiToken: TOKEN }, { fetchImpl: cf.fetchImpl, gateFetch: gateUp });
  assert.equal(result.action, "update");
  assert.deepEqual(result.secrets, { GOOGLE_CLIENT_SECRET: "kept", SESSION_SECRET: "kept" });
  assert.deepEqual(cf.state.secretValues, {}, "no secret is rewritten");
  assert.equal(result.bucketPublicAccess.r2Dev, "disabled-now");
  assert.equal(cf.state.r2Dev.enabled, false);
  assert.deepEqual(result.bucketPublicAccess.customDomains, ["files.example.com"]);
  assert.ok(result.warnings.some((warning) => /files\.example\.com.*bypasses the gate/.test(warning)));

  const rotated = await deployBucketGate({ ...baseOptions, rotateSessionSecret: true }, { apiToken: TOKEN }, { fetchImpl: cf.fetchImpl, gateFetch: gateUp, randomSecret: () => "rotated" });
  assert.deepEqual(rotated.secrets, { GOOGLE_CLIENT_SECRET: "kept", SESSION_SECRET: "generated" });
  assert.equal(cf.state.secretValues.SESSION_SECRET, "rotated");
}

// Missing zone, a failed domain attach, and an unreachable gate become warnings, with the token redacted.
{
  const cf = fakeCloudflare({ zone: false, r2Dev: { domain: "pub-abc.r2.dev", enabled: false } });
  const result = await deployBucketGate(baseOptions, { apiToken: TOKEN, googleClientSecret: "s" }, {
    fetchImpl: cf.fetchImpl,
    gateFetch: async () => { throw new Error("getaddrinfo ENOTFOUND docs.example.com"); },
  });
  assert.equal(result.domain.attached, false);
  assert.match(result.domain.detail, /No Cloudflare zone/);
  assert.equal(result.bucketPublicAccess.r2Dev, "disabled");
  assert.equal(result.gateInfo.reachable, false);
  assert.ok(result.warnings.some((warning) => /did not answer.*ENOTFOUND/.test(warning)));

  const failing = fakeCloudflare({ domainFails: true });
  const failed = await deployBucketGate(baseOptions, { apiToken: TOKEN, googleClientSecret: "s" }, { fetchImpl: failing.fetchImpl, gateFetch: gateUp });
  assert.equal(failed.domain.attached, false);
  assert.match(failed.domain.detail, /externally managed DNS/);
  assert.ok(!JSON.stringify(failed).includes(TOKEN), "the API token is redacted from errors");
}

// API failures on the upload stop the deploy with Cloudflare's message.
{
  const fetchImpl = async (url, init) => {
    if (init.method === "GET") return new Response(JSON.stringify({ success: false, errors: [{ code: 10007, message: "not found" }] }), { status: 404 });
    return new Response(JSON.stringify({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }), { status: 403 });
  };
  await assert.rejects(
    deployBucketGate(baseOptions, { apiToken: TOKEN, googleClientSecret: "s" }, { fetchImpl, gateFetch: gateUp }),
    /Cloudflare PUT \/accounts\/…\/workers\/scripts\/celorga-gate failed: 10000 Authentication error/,
  );
}

// CLI: preview needs no token; apply without a token fails before any request.
{
  const cli = path.join(repoRoot, "dist", "cli.js");
  const args = ["publish", "bucket", "deploy-gate", "--account-id", ACCOUNT, "--bucket", "team-links", "--hostname", "docs.example.com", "--google-client-id", CLIENT_ID];
  const env = { ...process.env, CLOUDFLARE_API_TOKEN: "", CELORGA_GATE_GOOGLE_CLIENT_SECRET: "" };
  const preview = spawnSync(process.execPath, [cli, ...args, "--format", "json"], { env, encoding: "utf8" });
  assert.equal(preview.status, 0, preview.stderr);
  const payload = JSON.parse(preview.stdout);
  assert.equal(payload.applied, false);
  assert.equal(payload.result.googleRedirectUri, "https://docs.example.com/_celorga/auth/google/callback");
  const text = spawnSync(process.execPath, [cli, ...args], { env, encoding: "utf8" });
  assert.match(text.stdout, /would deploy the Celorga gate to https:\/\/docs\.example\.com/);
  assert.match(text.stdout, /preview only/);
  const noToken = spawnSync(process.execPath, [cli, ...args, "--apply"], { env, encoding: "utf8" });
  assert.notEqual(noToken.status, 0);
  assert.match(noToken.stderr, /Cloudflare API token in CLOUDFLARE_API_TOKEN/);
  const missing = spawnSync(process.execPath, [cli, "publish", "bucket", "deploy-gate", "--account-id", ACCOUNT], { env, encoding: "utf8" });
  assert.match(missing.stderr, /requires --account-id, --bucket, --hostname, and --google-client-id/);
}

console.log("bucket gate deploy tests passed");
