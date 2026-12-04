import crypto from "node:crypto";
import fs from "node:fs";
import { brandEnv } from "./brandNames.js";
import {
  GATE_DEFAULT_KEY_PREFIX,
  GATE_GOOGLE_CALLBACK_PATH,
  GATE_ID,
  GATE_INFO_PATH,
} from "./bucketGate.js";

/**
 * `celorga publish bucket deploy-gate`: uploads the bucket gate Worker to the
 * user's own Cloudflare account, binds it to their R2 bucket, stores its
 * secrets, and attaches a custom domain. Everything goes through Cloudflare's
 * REST API with a token read from the environment; nothing is written to the
 * corpus and no Celorga service is involved.
 */

export const CLOUDFLARE_API_BASE = "https://api.cloudflare.com/client/v4";
export const CLOUDFLARE_API_TOKEN_ENV = "CLOUDFLARE_API_TOKEN";
export const GATE_GOOGLE_CLIENT_SECRET_ENV = "CELORGA_GATE_GOOGLE_CLIENT_SECRET";
export const GATE_DEFAULT_SCRIPT_NAME = "celorga-gate";
export const GATE_COMPATIBILITY_DATE = "2025-09-01";
const GATE_MODULE_NAME = "bucketGate.js";

export const BUCKET_GATE_DEPLOY_USAGE = `  celorga publish bucket deploy-gate --account-id ID --bucket NAME --hostname HOST --google-client-id ID [--script-name ${GATE_DEFAULT_SCRIPT_NAME}] [--key-prefix p/] [--default-access public|restricted] [--session-ttl SECONDS] [--rotate-session-secret] [--disable-r2-dev] [--apply] [--format text|json]`;

export type CloudflareFetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string | FormData }) => Promise<Response>;

export type GateDeployOptions = {
  accountId: string;
  bucket: string;
  hostname: string;
  googleClientId: string;
  scriptName: string;
  keyPrefix: string;
  defaultAccess: "public" | "restricted";
  sessionTtlSeconds?: number | undefined;
  rotateSessionSecret: boolean;
  disableR2Dev: boolean;
};

export type GateDeployResult = {
  destination: "bucket-gate";
  action: "create" | "update";
  scriptName: string;
  hostname: string;
  publicBaseUrl: string;
  googleRedirectUri: string;
  bucket: string;
  secrets: { GOOGLE_CLIENT_SECRET: "set" | "kept"; SESSION_SECRET: "generated" | "kept" };
  domain: { attached: boolean; zoneId?: string; detail?: string };
  bucketPublicAccess: { r2Dev: "enabled" | "disabled" | "disabled-now" | "unknown"; r2DevDomain?: string; customDomains: string[] };
  gateInfo: { reachable: boolean; signIn?: boolean; detail?: string };
  warnings: string[];
  nextSteps: string[];
};

const HOSTNAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const ACCOUNT_ID = /^[a-f0-9]{32}$/;
const SCRIPT_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const BUCKET_NAME = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const KEY_PREFIX = /^(?:[A-Za-z0-9._-]+\/)*$/;

export function validateGateDeployOptions(options: GateDeployOptions): GateDeployOptions {
  const hostname = options.hostname.trim().toLowerCase().replace(/\.$/, "");
  if (!ACCOUNT_ID.test(options.accountId)) throw new Error("--account-id must be the 32-character Cloudflare account ID");
  if (!BUCKET_NAME.test(options.bucket)) throw new Error(`Invalid R2 bucket name: ${options.bucket}`);
  if (!HOSTNAME.test(hostname)) throw new Error(`--hostname must be a DNS name such as docs.example.com, not ${options.hostname}`);
  if (!SCRIPT_NAME.test(options.scriptName)) throw new Error(`Invalid --script-name: ${options.scriptName}`);
  if (!/^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/.test(options.googleClientId)) {
    throw new Error("--google-client-id must be a Google OAuth client ID ending in .apps.googleusercontent.com");
  }
  if (!KEY_PREFIX.test(options.keyPrefix) || options.keyPrefix.split("/").some((segment) => segment === "." || segment === "..")) {
    throw new Error(`Invalid --key-prefix: ${options.keyPrefix}`);
  }
  if (options.sessionTtlSeconds !== undefined && (!Number.isInteger(options.sessionTtlSeconds) || options.sessionTtlSeconds < 300 || options.sessionTtlSeconds > 30 * 86400)) {
    throw new Error("--session-ttl must be between 300 seconds and 30 days");
  }
  return { ...options, hostname };
}

export function gatePublicBaseUrl(hostname: string): string {
  return `https://${hostname}`;
}

export function gateRedirectUri(hostname: string): string {
  return `${gatePublicBaseUrl(hostname)}${GATE_GOOGLE_CALLBACK_PATH}`;
}

/** The compiled Worker shipped with this Celorga build. */
export function readGateWorkerSource(): string {
  return fs.readFileSync(new URL(`./${GATE_MODULE_NAME}`, import.meta.url), "utf8");
}

/** Plain bindings and the upload metadata. Secrets are set separately so redeploys can keep them. */
export function gateWorkerMetadata(options: GateDeployOptions): Record<string, unknown> {
  const bindings: Array<Record<string, string>> = [
    { type: "r2_bucket", name: "BUCKET", bucket_name: options.bucket },
    { type: "plain_text", name: "GOOGLE_CLIENT_ID", text: options.googleClientId },
    { type: "plain_text", name: "DEFAULT_ACCESS", text: options.defaultAccess },
    { type: "plain_text", name: "KEY_PREFIX", text: options.keyPrefix },
  ];
  if (options.sessionTtlSeconds !== undefined) bindings.push({ type: "plain_text", name: "SESSION_TTL_SECONDS", text: String(options.sessionTtlSeconds) });
  return {
    main_module: GATE_MODULE_NAME,
    compatibility_date: GATE_COMPATIBILITY_DATE,
    bindings,
    keep_bindings: ["secret_text"],
    annotations: { "workers/message": `${GATE_ID} deployed by celorga` },
  };
}

class CloudflareApi {
  constructor(
    private readonly token: string,
    private readonly fetchImpl: CloudflareFetch,
  ) {}

  async call<T>(method: string, path: string, body?: unknown, allowStatus: number[] = []): Promise<{ status: number; result?: T; errors: Array<{ code?: number; message?: string }> }> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.token}`, accept: "application/json" };
    let payload: string | FormData | undefined;
    if (body instanceof FormData) payload = body;
    else if (body !== undefined) {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const response = await this.fetchImpl(`${CLOUDFLARE_API_BASE}${path}`, { method, headers, ...(payload !== undefined ? { body: payload } : {}) });
    const parsed = (await response.json().catch(() => ({}))) as { success?: boolean; result?: T; errors?: Array<{ code?: number; message?: string }> };
    const errors = Array.isArray(parsed.errors) ? parsed.errors : [];
    if ((!response.ok || parsed.success === false) && !allowStatus.includes(response.status)) {
      const detail = errors.map((error) => `${error.code ?? ""} ${error.message ?? ""}`.trim()).join("; ") || `HTTP ${response.status}`;
      throw new Error(`Cloudflare ${method} ${path.replace(/\/accounts\/[^/]+/, "/accounts/…")} failed: ${detail.split(this.token).join("[redacted]")}`);
    }
    return { status: response.status, ...(parsed.result !== undefined ? { result: parsed.result } : {}), errors };
  }
}

async function findZoneId(api: CloudflareApi, accountId: string, hostname: string): Promise<string | undefined> {
  const labels = hostname.split(".");
  for (let index = 0; index < labels.length - 1; index += 1) {
    const name = labels.slice(index).join(".");
    const response = await api
      .call<Array<{ id: string; name: string }>>("GET", `/zones?name=${encodeURIComponent(name)}&account.id=${accountId}`)
      .catch(() => undefined);
    const zone = response?.result?.find((candidate) => candidate.name === name);
    if (zone) return zone.id;
  }
  return undefined;
}

export type GateDeployPlan = {
  destination: "bucket-gate";
  scriptName: string;
  hostname: string;
  publicBaseUrl: string;
  googleRedirectUri: string;
  bucket: string;
  bindings: Array<Record<string, string>>;
  steps: string[];
};

export function planGateDeploy(options: GateDeployOptions): GateDeployPlan {
  const metadata = gateWorkerMetadata(options);
  return {
    destination: "bucket-gate",
    scriptName: options.scriptName,
    hostname: options.hostname,
    publicBaseUrl: gatePublicBaseUrl(options.hostname),
    googleRedirectUri: gateRedirectUri(options.hostname),
    bucket: options.bucket,
    bindings: metadata.bindings as Array<Record<string, string>>,
    steps: [
      `upload Worker ${options.scriptName} bound to R2 bucket ${options.bucket}`,
      `store secrets GOOGLE_CLIENT_SECRET (from ${GATE_GOOGLE_CLIENT_SECRET_ENV}, or keep the current one) and SESSION_SECRET (${options.rotateSessionSecret ? "rotate" : "generate once, then keep"})`,
      `attach custom domain ${options.hostname}`,
      options.disableR2Dev ? `turn off the bucket's r2.dev public URL` : "report whether the bucket is still public through r2.dev or a bucket custom domain",
      `read ${gatePublicBaseUrl(options.hostname)}${GATE_INFO_PATH}`,
    ],
  };
}

export async function deployBucketGate(
  options: GateDeployOptions,
  credentials: { apiToken: string; googleClientSecret?: string | undefined },
  dependencies: { fetchImpl?: CloudflareFetch; workerSource?: string; gateFetch?: (url: string) => Promise<Response>; randomSecret?: () => string } = {},
): Promise<GateDeployResult> {
  const fetchImpl: CloudflareFetch = dependencies.fetchImpl ?? ((url, init) => fetch(url, init));
  const api = new CloudflareApi(credentials.apiToken, fetchImpl);
  const account = `/accounts/${options.accountId}`;
  const script = `${account}/workers/scripts/${options.scriptName}`;
  const warnings: string[] = [];

  // 1. Existing secrets decide whether this is a first deploy and what can be kept.
  const existing = await api.call<Array<{ name: string }>>("GET", `${script}/secrets`, undefined, [404]);
  const isNew = existing.status === 404;
  const secretNames = new Set((existing.result ?? []).map((secret) => secret.name));
  const googleSecret = credentials.googleClientSecret?.trim();
  if (!googleSecret && !secretNames.has("GOOGLE_CLIENT_SECRET")) {
    throw new Error(`The first deploy needs the Google client secret in ${GATE_GOOGLE_CLIENT_SECRET_ENV}`);
  }

  // 2. Upload the Worker module with its bucket binding and plain settings.
  const form = new FormData();
  form.append("metadata", JSON.stringify(gateWorkerMetadata(options)));
  const source = dependencies.workerSource ?? readGateWorkerSource();
  form.append(GATE_MODULE_NAME, new Blob([source], { type: "application/javascript+module" }), GATE_MODULE_NAME);
  await api.call("PUT", script, form);

  // 3. Secrets, through the secrets API so later deploys keep them.
  const putSecret = (name: string, text: string) => api.call("PUT", `${script}/secrets`, { name, text, type: "secret_text" });
  if (googleSecret) await putSecret("GOOGLE_CLIENT_SECRET", googleSecret);
  const generateSession = options.rotateSessionSecret || !secretNames.has("SESSION_SECRET");
  if (generateSession) {
    await putSecret("SESSION_SECRET", dependencies.randomSecret?.() ?? crypto.randomBytes(48).toString("base64url"));
  }

  // 4. Custom domain.
  const domain: GateDeployResult["domain"] = { attached: false };
  const zoneId = await findZoneId(api, options.accountId, options.hostname);
  if (!zoneId) {
    domain.detail = `No Cloudflare zone in this account contains ${options.hostname}. Add the domain to Cloudflare, or attach it to Worker ${options.scriptName} in the dashboard.`;
    warnings.push(domain.detail);
  } else {
    try {
      await api.call("PUT", `${account}/workers/domains`, { hostname: options.hostname, service: options.scriptName, zone_id: zoneId });
      domain.attached = true;
      domain.zoneId = zoneId;
    } catch (error) {
      domain.zoneId = zoneId;
      domain.detail = error instanceof Error ? error.message : String(error);
      warnings.push(`Could not attach ${options.hostname}: ${domain.detail}`);
    }
  }

  // 5. The bucket must not stay reachable around the gate.
  const bucketPath = `${account}/r2/buckets/${options.bucket}`;
  const bucketPublicAccess: GateDeployResult["bucketPublicAccess"] = { r2Dev: "unknown", customDomains: [] };
  try {
    const managed = await api.call<{ domain?: string; enabled?: boolean }>("GET", `${bucketPath}/domains/managed`);
    if (managed.result?.domain) bucketPublicAccess.r2DevDomain = managed.result.domain;
    if (managed.result?.enabled) {
      if (options.disableR2Dev) {
        await api.call("PUT", `${bucketPath}/domains/managed`, { enabled: false });
        bucketPublicAccess.r2Dev = "disabled-now";
      } else {
        bucketPublicAccess.r2Dev = "enabled";
        warnings.push(
          `The bucket is still public at https://${managed.result.domain ?? "its r2.dev URL"}. Anyone with an object's r2.dev URL can bypass the gate. ` +
            "Rerun with --disable-r2-dev once existing r2.dev links are no longer needed.",
        );
      }
    } else {
      bucketPublicAccess.r2Dev = "disabled";
    }
  } catch (error) {
    warnings.push(`Could not read the bucket's r2.dev setting (${error instanceof Error ? error.message : String(error)}); check it in the dashboard.`);
  }
  try {
    const custom = await api.call<{ domains?: Array<{ domain: string; enabled?: boolean }> }>("GET", `${bucketPath}/domains/custom`);
    bucketPublicAccess.customDomains = (custom.result?.domains ?? []).filter((entry) => entry.enabled !== false).map((entry) => entry.domain);
    for (const name of bucketPublicAccess.customDomains) {
      warnings.push(`The bucket is also public at https://${name} (an R2 custom domain), which bypasses the gate. Remove it in the dashboard.`);
    }
  } catch {
    // Reading custom domains needs extra token permissions; the r2.dev check above is the common case.
  }

  // 6. Confirm the gate answers. A new certificate can take a few minutes.
  const gateInfo: GateDeployResult["gateInfo"] = { reachable: false };
  try {
    const gateFetch = dependencies.gateFetch ?? ((url: string) => fetch(url, { headers: { accept: "application/json" } }));
    const response = await gateFetch(`${gatePublicBaseUrl(options.hostname)}${GATE_INFO_PATH}`);
    const info = (await response.json().catch(() => null)) as { gate?: string; signIn?: boolean } | null;
    if (response.ok && info?.gate === GATE_ID) {
      gateInfo.reachable = true;
      gateInfo.signIn = info.signIn === true;
    } else {
      gateInfo.detail = `HTTP ${response.status}`;
    }
  } catch (error) {
    gateInfo.detail = error instanceof Error ? error.message : String(error);
  }
  if (!gateInfo.reachable) {
    warnings.push(`The gate did not answer at ${gatePublicBaseUrl(options.hostname)} yet (${gateInfo.detail}). New domains can take a few minutes; then run publish bucket check.`);
  }

  return {
    destination: "bucket-gate",
    action: isNew ? "create" : "update",
    scriptName: options.scriptName,
    hostname: options.hostname,
    publicBaseUrl: gatePublicBaseUrl(options.hostname),
    googleRedirectUri: gateRedirectUri(options.hostname),
    bucket: options.bucket,
    secrets: { GOOGLE_CLIENT_SECRET: googleSecret ? "set" : "kept", SESSION_SECRET: generateSession ? "generated" : "kept" },
    domain,
    bucketPublicAccess,
    gateInfo,
    warnings,
    nextSteps: [
      `In Google Cloud, add ${gateRedirectUri(options.hostname)} as an authorized redirect URI of the Web client ${options.googleClientId}.`,
      `Use ${gatePublicBaseUrl(options.hostname)} as the public base URL (Settings → Sharing → Public Links, or --public-base-url).`,
      "Run celorga publish bucket check --apply to confirm that restricted links ask for sign-in.",
    ],
  };
}

function requiredValue(args: string[], index: number, option: string): string {
  const value = args[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${option} requires a value`);
  return value;
}

/** CLI entry for `celorga publish bucket deploy-gate`. */
export async function runPublishBucketDeployGate(args: string[]): Promise<boolean> {
  if (args.includes("--help") || args.includes("-h")) {
    console.error(`Usage:\n${BUCKET_GATE_DEPLOY_USAGE}

Deploys the Celorga bucket gate to your Cloudflare account: uploads the Worker,
binds it to the R2 bucket, stores its secrets, and attaches --hostname.
Reads the Cloudflare API token from ${CLOUDFLARE_API_TOKEN_ENV} (or --api-token-env) and the
Google Web client secret from ${GATE_GOOGLE_CLIENT_SECRET_ENV} (or --google-client-secret-env).
The token needs Workers Scripts Edit, Workers Routes or Custom Domains Edit, Zone Read,
and R2 read/edit (for the r2.dev check). Previews by default.`);
    process.exit(0);
  }
  let accountId = "";
  let bucket = "";
  let hostname = "";
  let googleClientId = "";
  let scriptName = GATE_DEFAULT_SCRIPT_NAME;
  let keyPrefix = GATE_DEFAULT_KEY_PREFIX;
  let defaultAccess: "public" | "restricted" = "public";
  let sessionTtlSeconds: number | undefined;
  let rotateSessionSecret = false;
  let disableR2Dev = false;
  let apiTokenEnv = CLOUDFLARE_API_TOKEN_ENV;
  let googleSecretEnv = GATE_GOOGLE_CLIENT_SECRET_ENV;
  let apply = false;
  let format: "text" | "json" = "text";
  for (let index = 3; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--account-id") accountId = requiredValue(args, index++, argument).trim();
    else if (argument === "--bucket") bucket = requiredValue(args, index++, argument).trim();
    else if (argument === "--hostname") hostname = requiredValue(args, index++, argument);
    else if (argument === "--google-client-id") googleClientId = requiredValue(args, index++, argument).trim();
    else if (argument === "--script-name") scriptName = requiredValue(args, index++, argument).trim();
    else if (argument === "--key-prefix") {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error("--key-prefix requires a value (use \"\" for none)");
      keyPrefix = value;
      index += 1;
    } else if (argument === "--default-access") {
      const value = requiredValue(args, index++, argument);
      if (value !== "public" && value !== "restricted") throw new Error("--default-access must be public or restricted");
      defaultAccess = value;
    } else if (argument === "--session-ttl") sessionTtlSeconds = Number(requiredValue(args, index++, argument));
    else if (argument === "--rotate-session-secret") rotateSessionSecret = true;
    else if (argument === "--disable-r2-dev") disableR2Dev = true;
    else if (argument === "--api-token-env") apiTokenEnv = requiredValue(args, index++, argument);
    else if (argument === "--google-client-secret-env") googleSecretEnv = requiredValue(args, index++, argument);
    else if (argument === "--apply") apply = true;
    else if (argument === "--json") format = "json";
    else if (argument === "--format") {
      const value = requiredValue(args, index++, argument);
      if (value !== "text" && value !== "json") throw new Error("--format must be text or json");
      format = value;
    } else throw new Error(`Unknown publish bucket deploy-gate option: ${argument}`);
  }
  for (const name of [apiTokenEnv, googleSecretEnv]) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`${name} is not an environment variable name`);
  }
  if (!accountId || !bucket || !hostname || !googleClientId) {
    throw new Error("publish bucket deploy-gate requires --account-id, --bucket, --hostname, and --google-client-id");
  }
  const options = validateGateDeployOptions({
    accountId,
    bucket,
    hostname,
    googleClientId,
    scriptName,
    keyPrefix,
    defaultAccess,
    sessionTtlSeconds,
    rotateSessionSecret,
    disableR2Dev,
  });

  let result: GateDeployPlan | GateDeployResult;
  if (!apply) {
    result = planGateDeploy(options);
  } else {
    const apiToken = String(brandEnv(apiTokenEnv) || process.env[apiTokenEnv] || "").trim();
    if (!apiToken) throw new Error(`deploy-gate requires a Cloudflare API token in ${apiTokenEnv}`);
    const googleClientSecret = String(brandEnv(googleSecretEnv) || process.env[googleSecretEnv] || "").trim() || undefined;
    result = await deployBucketGate(options, { apiToken, googleClientSecret });
  }
  const payload = { $schema: "org2:publish-bucket-command-result:v1", applied: apply, result };
  if (format === "json") {
    console.log(JSON.stringify(payload, null, 2));
    return true;
  }
  if (!apply) {
    const plan = result as GateDeployPlan;
    console.log(`would deploy the Celorga gate to ${plan.publicBaseUrl}`);
    for (const step of plan.steps) console.log(`- ${step}`);
    console.log(`Google redirect URI: ${plan.googleRedirectUri}`);
    console.log("preview only; pass --apply to deploy");
    return true;
  }
  const deployed = result as GateDeployResult;
  console.log(`${deployed.action === "create" ? "deployed" : "updated"} gate ${deployed.scriptName} at ${deployed.publicBaseUrl}`);
  console.log(`secrets: GOOGLE_CLIENT_SECRET ${deployed.secrets.GOOGLE_CLIENT_SECRET}, SESSION_SECRET ${deployed.secrets.SESSION_SECRET}`);
  console.log(`domain: ${deployed.domain.attached ? "attached" : "NOT attached"}`);
  console.log(`gate: ${deployed.gateInfo.reachable ? `answering${deployed.gateInfo.signIn ? ", sign-in ready" : ", sign-in NOT ready"}` : "not answering yet"}`);
  for (const warning of deployed.warnings) console.log(`warning: ${warning}`);
  console.log("next:");
  for (const step of deployed.nextSteps) console.log(`- ${step}`);
  return true;
}
