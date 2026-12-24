import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/**
 * The publishing setup the Celorga app keeps on this Mac, read so an agent
 * can publish with `celorga publish document --app` exactly as the publish
 * sheet does: the public bucket and its access key, the public links this Mac
 * created, and the connected Google accounts.
 *
 * The app stores the bucket settings and its list of public links in its
 * preferences, and the bucket key and Google credentials in Keychain. This
 * module reads them with the macOS `defaults` and `security` tools, passes
 * secrets only in memory, and never prints them. Keychain may ask the person
 * to allow access the first time.
 *
 * Tests point CELORGA_APP_STATE_FIXTURE at a JSON file with the same data:
 * `{ "defaults": { KEY: BASE64 }, "keychain": { "SERVICE/ACCOUNT": TEXT } }`.
 */

export const APP_DEFAULTS_DOMAIN = "org.org2.workspace";
export const APP_PUBLIC_BUCKET_CONFIGURATION_KEY = "org.celorga.public-bucket.configuration";
export const APP_PUBLIC_LINKS_KEY = "org.celorga.public-bucket.publications";
export const APP_PUBLIC_BUCKET_KEYCHAIN = { service: "Org2Workspace.PublicBucket", account: "s3-access-key" } as const;
export const APP_GOOGLE_KEYCHAIN = { service: "Org2Workspace.GoogleDrive", account: "drive.file.oauth-credentials" } as const;
const APP_GOOGLE_LEGACY_KEYCHAIN_ACCOUNT = "drive.file.oauth-credential";

/** Swift's JSONEncoder writes a Date as seconds since 2001-01-01T00:00:00Z. */
const APPLE_REFERENCE_EPOCH_SECONDS = 978_307_200;

export function appleDateToDate(value: unknown): Date | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? new Date((value + APPLE_REFERENCE_EPOCH_SECONDS) * 1000)
    : undefined;
}

export function dateToAppleDate(date: Date): number {
  return date.getTime() / 1000 - APPLE_REFERENCE_EPOCH_SECONDS;
}

export type AppPublicBucketConfiguration = {
  endpoint: string;
  bucket: string;
  region: string;
  publicBaseURL: string;
  keyPrefix: string;
  supportsRestrictedLinks?: boolean;
};

/** One entry of the app's public link list (`PublicBucketPublication`). */
export type AppPublicLink = {
  id: string;
  title: string;
  url: string;
  mediaType: string;
  sourcePath?: string | null;
  formatRawValue?: string | null;
  stableKey?: string | null;
  targetIdentity: string;
  bucketName: string;
  createdAt: number;
  updatedAt: number;
  allowList?: string[] | null;
};

export type AppGoogleCredential = {
  clientID: string;
  clientSecret?: string | null;
  accessToken: string;
  refreshToken: string;
  expirationDate: number;
  scope: string;
  tokenType?: string;
  accountEmail?: string | null;
  accountName?: string | null;
};

type AppStateBackend = {
  readDefaultsData(key: string): Buffer | undefined;
  writeDefaultsData(key: string, data: Buffer): void;
  readKeychain(service: string, account: string): string | undefined;
};

type AppStateFixture = { defaults?: Record<string, string>; keychain?: Record<string, string> };

function fixtureBackend(file: string): AppStateBackend {
  const read = (): AppStateFixture => JSON.parse(fs.readFileSync(file, "utf8")) as AppStateFixture;
  return {
    readDefaultsData(key) {
      const value = read().defaults?.[key];
      return value === undefined ? undefined : Buffer.from(value, "base64");
    },
    writeDefaultsData(key, data) {
      const state = read();
      state.defaults = { ...(state.defaults ?? {}), [key]: data.toString("base64") };
      fs.writeFileSync(file, JSON.stringify(state, null, 2));
    },
    readKeychain(service, account) {
      return read().keychain?.[`${service}/${account}`];
    },
  };
}

function macBackend(domain: string): AppStateBackend {
  const run = (command: string, args: string[], input?: string | Buffer) =>
    spawnSync(command, args, { input, encoding: "buffer", timeout: 30_000, maxBuffer: 64 * 1024 * 1024 });
  return {
    readDefaultsData(key) {
      const exported = run("/usr/bin/defaults", ["export", domain, "-"]);
      if (exported.status !== 0 || !exported.stdout?.length) return undefined;
      const extracted = run("/usr/bin/plutil", ["-extract", key, "raw", "-o", "-", "-"], exported.stdout);
      if (extracted.status !== 0) return undefined;
      // `plutil -extract … raw` prints a data value as base64.
      const text = extracted.stdout.toString("utf8").trim();
      return text ? Buffer.from(text, "base64") : undefined;
    },
    writeDefaultsData(key, data) {
      // Written through cfprefsd, so a running app reads the new value.
      const written = run("/usr/bin/defaults", ["write", domain, key, "-data", data.toString("hex")]);
      if (written.status !== 0) {
        throw new Error(`Could not update the Celorga app's public link list: ${written.stderr?.toString("utf8").trim() || "defaults failed"}`);
      }
    },
    readKeychain(service, account) {
      const found = run("/usr/bin/security", ["find-generic-password", "-s", service, "-a", account, "-w"]);
      if (found.status !== 0) return undefined;
      const text = found.stdout.toString("utf8").replace(/\n$/, "");
      // `security -w` prints binary data as hex.
      if (/^[0-9a-f]+$/i.test(text) && text.length % 2 === 0 && !text.startsWith("{") && !text.startsWith("[")) {
        const decoded = Buffer.from(text, "hex").toString("utf8");
        if (decoded.startsWith("{") || decoded.startsWith("[")) return decoded;
      }
      return text;
    },
  };
}

function backend(env: NodeJS.ProcessEnv = process.env): AppStateBackend {
  const fixture = String(env.CELORGA_APP_STATE_FIXTURE || "").trim();
  if (fixture) return fixtureBackend(path.resolve(fixture));
  if (process.platform !== "darwin") {
    throw new Error("--app reads the Celorga app's publishing setup, which is available only on a Mac running the Celorga app");
  }
  return macBackend(String(env.CELORGA_APP_DEFAULTS_DOMAIN || "").trim() || APP_DEFAULTS_DOMAIN);
}

function parseJson<T>(data: Buffer | string | undefined): T | undefined {
  if (data === undefined) return undefined;
  try {
    return JSON.parse(typeof data === "string" ? data : data.toString("utf8")) as T;
  } catch {
    return undefined;
  }
}

/** The app's public bucket, normalized the way the app does (`PublicBucketConfiguration.normalized`). */
export function readAppPublicBucketConfiguration(env: NodeJS.ProcessEnv = process.env): AppPublicBucketConfiguration | undefined {
  const raw = parseJson<Partial<AppPublicBucketConfiguration>>(backend(env).readDefaultsData(APP_PUBLIC_BUCKET_CONFIGURATION_KEY));
  if (!raw || typeof raw.endpoint !== "string" || typeof raw.publicBaseURL !== "string") return undefined;
  const region = String(raw.region ?? "").trim();
  const configuration = {
    endpoint: raw.endpoint.trim(),
    bucket: String(raw.bucket ?? "").trim(),
    region: region || "auto",
    publicBaseURL: raw.publicBaseURL.trim(),
    keyPrefix: String(raw.keyPrefix ?? "p/").trim(),
    supportsRestrictedLinks: raw.supportsRestrictedLinks === true,
  };
  return configuration.endpoint && configuration.publicBaseURL ? configuration : undefined;
}

/** `PublicBucketConfiguration.identity`: which bucket holds a link's objects. */
export function appPublicBucketIdentity(configuration: AppPublicBucketConfiguration): string {
  return [configuration.endpoint, configuration.bucket, configuration.keyPrefix].join("\n");
}

export function appPublicBucketDisplayName(configuration: AppPublicBucketConfiguration): string {
  if (configuration.bucket) return configuration.bucket;
  try {
    return new URL(configuration.endpoint).pathname.split("/").filter(Boolean).pop() || "Public bucket";
  } catch {
    return "Public bucket";
  }
}

export function readAppPublicBucketCredentials(
  env: NodeJS.ProcessEnv = process.env,
): { accessKeyId: string; secretAccessKey: string } | undefined {
  const raw = parseJson<{ accessKeyID?: string; secretAccessKey?: string }>(
    backend(env).readKeychain(APP_PUBLIC_BUCKET_KEYCHAIN.service, APP_PUBLIC_BUCKET_KEYCHAIN.account),
  );
  const accessKeyId = String(raw?.accessKeyID ?? "").trim();
  const secretAccessKey = String(raw?.secretAccessKey ?? "").trim();
  return accessKeyId && secretAccessKey ? { accessKeyId, secretAccessKey } : undefined;
}

export function readAppPublicLinks(env: NodeJS.ProcessEnv = process.env): AppPublicLink[] {
  const raw = parseJson<unknown>(backend(env).readDefaultsData(APP_PUBLIC_LINKS_KEY));
  return Array.isArray(raw)
    ? raw.filter((entry): entry is AppPublicLink =>
        Boolean(entry) && typeof entry === "object" && typeof (entry as AppPublicLink).id === "string")
    : [];
}

export function writeAppPublicLinks(links: AppPublicLink[], env: NodeJS.ProcessEnv = process.env): void {
  backend(env).writeDefaultsData(APP_PUBLIC_LINKS_KEY, Buffer.from(JSON.stringify(links), "utf8"));
}

/**
 * The app's key for "this document or subtree in this format", which makes a
 * second publish update the same link (`localDocumentPublicationStableKey`).
 */
export function appPublicationStableKey(sourceFile: string, line: number | undefined, format: string): string {
  return [path.resolve(sourceFile), `scope:${line ?? "document"}`, `format:${format}`].join("\n");
}

export function readAppGoogleCredentials(env: NodeJS.ProcessEnv = process.env): AppGoogleCredential[] {
  const store = backend(env);
  const valid = (entry: unknown): entry is AppGoogleCredential =>
    Boolean(entry) && typeof entry === "object"
    && typeof (entry as AppGoogleCredential).refreshToken === "string"
    && typeof (entry as AppGoogleCredential).clientID === "string";
  const list = parseJson<unknown>(store.readKeychain(APP_GOOGLE_KEYCHAIN.service, APP_GOOGLE_KEYCHAIN.account));
  if (Array.isArray(list)) return list.filter(valid);
  const legacy = parseJson<unknown>(store.readKeychain(APP_GOOGLE_KEYCHAIN.service, APP_GOOGLE_LEGACY_KEYCHAIN_ACCOUNT));
  return valid(legacy) ? [legacy] : [];
}

/**
 * Picks the Google account to publish with: the one named, else the one that
 * published the file, else the only connected account.
 */
export function chooseAppGoogleCredential(
  credentials: AppGoogleCredential[],
  options: { account?: string | undefined; publishedBy?: string | undefined },
): AppGoogleCredential {
  const email = (value: string | null | undefined) => String(value ?? "").trim().toLowerCase();
  const connected = credentials.map((credential) => email(credential.accountEmail) || "an account with no saved email");
  if (!credentials.length) {
    throw new Error("No Google account is connected in the Celorga app on this Mac. Connect one in the publish sheet, or set a token in the environment.");
  }
  for (const wanted of [options.account, options.publishedBy]) {
    const target = email(wanted);
    if (!target) continue;
    const match = credentials.find((credential) => email(credential.accountEmail) === target);
    if (match) return match;
    if (wanted === options.account) {
      throw new Error(`The Celorga app has no Google account ${target} connected. Connected: ${connected.join(", ")}`);
    }
  }
  if (credentials.length === 1) return credentials[0]!;
  throw new Error(`Several Google accounts are connected in the Celorga app; choose one with --google-account EMAIL (${connected.join(", ")})`);
}

export type GoogleTokenFetch = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

export const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";

/** A current access token for the credential, refreshed with Google when the saved one expires within a minute. */
export async function appGoogleAccessToken(
  credential: AppGoogleCredential,
  options: { now?: Date; fetchImpl?: GoogleTokenFetch; tokenEndpoint?: string } = {},
): Promise<string> {
  const now = options.now ?? new Date();
  const expires = appleDateToDate(credential.expirationDate);
  if (credential.accessToken && expires && expires.getTime() - now.getTime() > 60_000) return credential.accessToken;
  const form = new URLSearchParams({
    client_id: credential.clientID,
    refresh_token: credential.refreshToken,
    grant_type: "refresh_token",
  });
  if (credential.clientSecret) form.set("client_secret", credential.clientSecret);
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as GoogleTokenFetch);
  const response = await fetchImpl(options.tokenEndpoint ?? GOOGLE_TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });
  const body = await response.json().catch(() => ({})) as { access_token?: unknown; error?: unknown; error_description?: unknown };
  if (!response.ok || typeof body.access_token !== "string" || !body.access_token) {
    const reason = typeof body.error_description === "string" ? body.error_description : typeof body.error === "string" ? body.error : `HTTP ${response.status}`;
    throw new Error(`Google refused to refresh the Celorga app's credential (${reason}). Reconnect the account in the publish sheet.`);
  }
  return body.access_token;
}
