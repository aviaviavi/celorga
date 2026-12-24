import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  appGoogleAccessToken,
  appleDateToDate,
  chooseAppGoogleCredential,
  dateToAppleDate,
  readAppGoogleCredentials,
} from "../dist/appPublishSettings.js";
import { readDrivePublicationBinding, recordDrivePublicationBinding } from "../dist/publishPptxSlides.js";
import { handleMcpMessage } from "../dist/mcpRuntime.js";

// `celorga publish document --app` publishes to Google with the Celorga app's
// connected account and the Drive file recorded in the note, so an agent can
// update a published document the way the app's one-click Update does.
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = path.join(repoRoot, "dist", "cli.js");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "celorga-publish-app-"));

try {
  // Swift's JSONEncoder dates are seconds since 2001-01-01.
  assert.equal(appleDateToDate(0)?.toISOString(), "2001-01-01T00:00:00.000Z");
  assert.equal(dateToAppleDate(new Date("2001-01-02T00:00:00Z")), 86_400);

  // The note's binding uses the app's property names, at the document or a heading.
  const note = "#+TITLE: Brief\n* Plan\nBody.\n";
  const recorded = recordDrivePublicationBinding(note, "google-docs", {
    fileId: "doc-123",
    url: "https://docs.google.com/document/d/doc-123/edit",
    version: "7",
    publishedAt: "2026-12-01T10:00:00Z",
    account: "person@example.com",
    oauthClient: "client-a.apps.googleusercontent.com",
  });
  assert.match(recorded, /^:PROPERTIES:\n:ORG2_PUBLISH_GOOGLE_DOCS_FILE_ID: doc-123\n/);
  assert.deepEqual(readDrivePublicationBinding(recorded, "google-docs"), {
    fileId: "doc-123",
    url: "https://docs.google.com/document/d/doc-123/edit",
    version: "7",
    publishedAt: "2026-12-01T10:00:00Z",
    account: "person@example.com",
    oauthClient: "client-a.apps.googleusercontent.com",
  });
  assert.deepEqual(readDrivePublicationBinding(recorded, "google-sheets"), {});
  const updated = recordDrivePublicationBinding(recorded, "google-docs", { fileId: "doc-123", version: "8" });
  assert.equal(updated.match(/FILE_ID/g)?.length, 1, "updates keys in place");
  assert.equal(readDrivePublicationBinding(updated, "google-docs").version, "8");
  const heading = recordDrivePublicationBinding(note, "google-slides", { fileId: "deck-1" }, 2);
  assert.match(heading, /\* Plan\n:PROPERTIES:\n:ORG2_PUBLISH_GOOGLE_SLIDES_FILE_ID: deck-1\n:END:/);
  assert.equal(readDrivePublicationBinding(heading, "google-slides", 2).fileId, "deck-1");

  // Account choice: named, else the one that published the file, else the only one.
  const work = { clientID: "client-a", accessToken: "a", refreshToken: "r-work", expirationDate: 0, scope: "drive.file", accountEmail: "Person@Example.com" };
  const home = { clientID: "client-a", accessToken: "b", refreshToken: "r-home", expirationDate: 0, scope: "drive.file", accountEmail: "me@home.example" };
  assert.equal(chooseAppGoogleCredential([work, home], { account: "me@home.example" }), home);
  assert.equal(chooseAppGoogleCredential([work, home], { publishedBy: "person@example.com" }), work);
  assert.equal(chooseAppGoogleCredential([home], {}), home);
  assert.throws(() => chooseAppGoogleCredential([work, home], {}), /--google-account/);
  assert.throws(() => chooseAppGoogleCredential([work], { account: "nobody@example.com" }), /no Google account nobody@example.com/);
  assert.throws(() => chooseAppGoogleCredential([], {}), /No Google account is connected/);

  // A saved token is used until a minute before it expires; then it is refreshed.
  const now = new Date("2026-12-24T00:00:00Z");
  const fresh = { ...work, accessToken: "saved-token", expirationDate: dateToAppleDate(new Date(now.getTime() + 10 * 60_000)) };
  assert.equal(await appGoogleAccessToken(fresh, { now, fetchImpl: () => assert.fail("no refresh") }), "saved-token");
  let form;
  const refreshed = await appGoogleAccessToken(
    { ...work, clientSecret: "client-secret", expirationDate: dateToAppleDate(now) },
    {
      now,
      fetchImpl: async (url, init) => {
        assert.equal(url, "https://oauth2.googleapis.com/token");
        form = new URLSearchParams(init.body);
        return { ok: true, status: 200, json: async () => ({ access_token: "new-token" }) };
      },
    },
  );
  assert.equal(refreshed, "new-token");
  assert.equal(form.get("grant_type"), "refresh_token");
  assert.equal(form.get("refresh_token"), "r-work");
  assert.equal(form.get("client_secret"), "client-secret");
  await assert.rejects(
    appGoogleAccessToken(work, { now, fetchImpl: async () => ({ ok: false, status: 400, json: async () => ({ error: "invalid_grant" }) }) }),
    /invalid_grant/,
  );

  // Credentials come from the app's Keychain item (a fixture here).
  const stateFile = path.join(root, "app-state.json");
  fs.writeFileSync(stateFile, JSON.stringify({ keychain: { "Org2Workspace.GoogleDrive/drive.file.oauth-credentials": JSON.stringify([work]) } }));
  assert.deepEqual(readAppGoogleCredentials({ CELORGA_APP_STATE_FIXTURE: stateFile }), [work]);

  // CLI: the preview updates the file the note records, and needs no token.
  const source = path.join(root, "brief.org");
  fs.writeFileSync(source, recorded);
  const env = { ...process.env, CELORGA_APP_STATE_FIXTURE: stateFile, ORG2_GOOGLE_DRIVE_ACCESS_TOKEN: "", CELORGA_GOOGLE_DRIVE_ACCESS_TOKEN: "" };
  const preview = spawnSync(process.execPath, [cliPath, "publish", "document", "--file", source, "--to", "google-docs", "--app", "--format", "json"], { env, encoding: "utf8" });
  assert.equal(preview.status, 0, preview.stderr);
  const destination = JSON.parse(preview.stdout).destination;
  assert.equal(destination.action, "update");
  assert.equal(destination.documentId, "doc-123");
  assert.equal(destination.expectedVersion, "7");
  assert.equal(destination.documentIdSource, "recorded in the note");
  assert.equal(fs.readFileSync(source, "utf8"), recorded, "a preview changes nothing");

  // Applying with no connected account fails before contacting Google.
  fs.writeFileSync(stateFile, JSON.stringify({ keychain: {} }));
  const noAccount = spawnSync(process.execPath, [cliPath, "publish", "document", "--file", source, "--to", "google-docs", "--app", "--apply"], { env, encoding: "utf8" });
  assert.notEqual(noAccount.status, 0);
  assert.match(noAccount.stderr, /No Google account is connected in the Celorga app/);

  // --google-account needs --app, and a new file cannot also name a folder when the note has one.
  const noApp = spawnSync(process.execPath, [cliPath, "publish", "document", "--file", source, "--to", "google-docs", "--google-account", "a@example.com"], { env, encoding: "utf8" });
  assert.match(noApp.stderr, /--google-account requires --app/);
  const folder = spawnSync(process.execPath, [cliPath, "publish", "document", "--file", source, "--to", "google-docs", "--app", "--folder-id", "f1"], { env, encoding: "utf8" });
  assert.match(folder.stderr, /already records doc-123/);

  // MCP: agents without a shell publish through celorga_publish_document.
  fs.writeFileSync(stateFile, JSON.stringify({ keychain: { "Org2Workspace.GoogleDrive/drive.file.oauth-credentials": JSON.stringify([work]) } }));
  process.env.CELORGA_APP_STATE_FIXTURE = stateFile;
  const listed = await handleMcpMessage(root, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
  const tool = listed.result.tools.find((entry) => entry.name === "celorga_publish_document");
  assert.ok(tool, "the publish tool is advertised");
  assert.equal(tool.annotations.openWorldHint, true);
  const readOnlyList = await handleMcpMessage(root, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, { readOnly: true });
  assert.equal(readOnlyList.result.tools.some((entry) => entry.name === "celorga_publish_document"), false);
  const called = await handleMcpMessage(root, {
    jsonrpc: "2.0", id: 3, method: "tools/call",
    params: { name: "celorga_publish_document", arguments: { file: "brief.org", to: "google-docs" } },
  });
  assert.equal(called.error, undefined, JSON.stringify(called.error));
  assert.equal(called.result.structuredContent.applied, false);
  assert.equal(called.result.structuredContent.destination.documentId, "doc-123");
  const outside = await handleMcpMessage(root, {
    jsonrpc: "2.0", id: 4, method: "tools/call",
    params: { name: "celorga_publish_document", arguments: { file: "../elsewhere.org", to: "public-link" } },
  });
  assert.match(outside.error.message, /inside the corpus/);
  delete process.env.CELORGA_APP_STATE_FIXTURE;
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

console.log("publish app settings tests passed");
