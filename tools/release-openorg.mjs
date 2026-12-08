#!/usr/bin/env node

import { spawn, spawnSync } from "node:child_process";
import { SWIFT_TIMING_TESTS } from "./run-swift-tests.mjs";
export { SWIFT_TIMING_TESTS } from "./run-swift-tests.mjs";
import { notarizationAuthentication } from "./openorg-notarization.mjs";
import { releaseBuildCacheRoot } from "./openorg-build-cache.mjs";
export { releaseBuildCacheRoot } from "./openorg-build-cache.mjs";
import { createHash, createSign } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MAC_DMG_ARM64,
  MAC_DMG_ARTIFACTS,
  MAC_DMG_INTEL,
  OPENORG_SPARKLE_ACCOUNT,
  OPENORG_SPARKLE_FEED_BASE,
  OPENORG_SPARKLE_LEGACY_FEED_BASES,
  OPENORG_SPARKLE_PUBLIC_KEY,
  OPENORG_SPARKLE_TARGETS,
  openOrgSparkleDownloadPrefix,
  openOrgSparkleDownloadURL,
} from "./openorg-sparkle.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const rootPackagePath = join(repoRoot, "package.json");
const npmPackageName = JSON.parse(readFileSync(rootPackagePath, "utf8")).name;
// npm pack names scoped tarballs "scope-name-version.tgz".
const npmTarballBaseName = npmPackageName.replace(/^@/, "").replace("/", "-");
const productSiteBase = "https://celorga.io";
const vscodePackageDir = join(repoRoot, "editors", "vscode-org2");
const iosProjectPath = join(repoRoot, "apps", "ios", "Org2Mobile", "Org2Mobile.xcodeproj");
const iosProjectFile = join(iosProjectPath, "project.pbxproj");
const macPackageDir = join(repoRoot, "apps", "macos", "Org2Workspace");

export const RELEASE_PHASES = [
  "preflight",
  "stamp",
  "validate",
  "package",
  "publish",
  "sync",
  "verify",
];

export const TESTFLIGHT = Object.freeze({
  appId: "6797133238",
  internalGroupId: "f7462891-5b0e-4ccf-a3bc-2c2ea2f2540d",
  internalGroupName: "Org2 Internal",
  externalGroupId: "566e8d38-3c80-442c-8b9a-4f7916181149",
  externalGroupName: "OpenOrg Alpha",
  publicLink: "https://testflight.apple.com/join/Yp3hfBng",
  reviewNotes: [
    "OpenOrg has no account system and does not require sign-in, so there are no demo credentials to provide.",
    "All note browsing, reading, and editing can be reviewed without an account.",
    "AI chat is optional and relays requests to a locally installed OpenOrg macOS companion configured by the user; it is not backed by an OpenOrg-hosted account.",
    "The AI chat surface will remain unavailable when no companion is configured, but the rest of the iOS app is fully reviewable.",
  ].join(" "),
});

export function testFlightReviewAttributes() {
  return {
    demoAccountRequired: false,
    notes: TESTFLIGHT.reviewNotes,
  };
}

function currentVersion() {
  return JSON.parse(readFileSync(rootPackagePath, "utf8")).version;
}

function currentIOSBuild() {
  const contents = readFileSync(iosProjectFile, "utf8");
  const match = contents.match(/CURRENT_PROJECT_VERSION = (\d+);/);
  if (!match) throw new Error("Could not find CURRENT_PROJECT_VERSION in the iOS project");
  return Number(match[1]);
}

export function resolveReleaseVersion(requested, baseVersion = currentVersion()) {
  if (/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(requested)) return requested;
  if (!new Set(["patch", "minor", "major"]).has(requested)) {
    throw new Error("Release version must be an exact SemVer or patch, minor, or major");
  }
  const match = baseVersion.match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) throw new Error(`Current package version is not SemVer: ${baseVersion}`);
  let [, major, minor, patch] = match.map(Number);
  if (requested === "major") {
    major += 1;
    minor = 0;
    patch = 0;
  } else if (requested === "minor") {
    minor += 1;
    patch = 0;
  } else {
    patch += 1;
  }
  return `${major}.${minor}.${patch}`;
}

export function parseReleaseOptions(args) {
  const parsed = {
    artifactsDir: "",
    cleanBuildCache: false,
    execute: false,
    help: false,
    iosBuild: currentIOSBuild() + 1,
    notesFile: "",
    restart: false,
    serial: false,
    skipIOS: false,
    skipTestFlightGroups: false,
    through: "verify",
    versionRequest: "",
    whatToTestFile: "",
  };
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    switch (argument) {
      case "--execute": parsed.execute = true; break;
      case "--restart": parsed.restart = true; break;
      case "--clean-build-cache": parsed.cleanBuildCache = true; break;
      case "--serial": parsed.serial = true; break;
      case "--skip-ios": parsed.skipIOS = true; break;
      case "--skip-testflight-groups": parsed.skipTestFlightGroups = true; break;
      case "--artifacts-dir": parsed.artifactsDir = args[++index] ?? ""; break;
      case "--ios-build": parsed.iosBuild = Number(args[++index]); break;
      case "--notes": parsed.notesFile = args[++index] ?? ""; break;
      case "--through": parsed.through = args[++index] ?? ""; break;
      case "--what-to-test": parsed.whatToTestFile = args[++index] ?? ""; break;
      case "--plan": break;
      case "--help":
      case "-h": parsed.help = true; break;
      default:
        if (argument.startsWith("-")) throw new Error(`Unknown release option: ${argument}`);
        if (parsed.versionRequest) throw new Error("Only one release version may be supplied");
        parsed.versionRequest = argument;
    }
  }
  if (!parsed.help && !parsed.versionRequest) {
    throw new Error("Supply an exact version or patch, minor, or major");
  }
  if (!Number.isInteger(parsed.iosBuild) || parsed.iosBuild <= 0) {
    throw new Error("--ios-build must be a positive integer");
  }
  if (!RELEASE_PHASES.includes(parsed.through)) {
    throw new Error(`--through must be one of ${RELEASE_PHASES.join(", ")}`);
  }
  return parsed;
}

export function buildReleasePlan(options, baseVersion = currentVersion()) {
  const version = resolveReleaseVersion(options.versionRequest, baseVersion);
  const artifactsDir = resolve(options.artifactsDir || join("/tmp", `openorg-release-${version}`));
  return {
    artifactsDir,
    buildCache: releaseBuildCacheRoot(),
    checkpoints: join(artifactsDir, "state.json"),
    execute: options.execute,
    serial: options.serial,
    ios: options.skipIOS ? null : {
      appId: TESTFLIGHT.appId,
      build: options.iosBuild,
      groups: [TESTFLIGHT.internalGroupName, TESTFLIGHT.externalGroupName],
      groupAutomation: options.skipTestFlightGroups ? "manual" : "App Store Connect API",
      version,
    },
    phases: [
      { name: "preflight", parallel: ["GitHub auth", "npm registry", "Apple/signing configuration", "Sparkle signing key"] },
      { name: "stamp", parallel: false },
      { name: "validate", once: ["Build shared runtime"], parallel: ["Docs", "Node/full", "VS Code", "Swift"], overlapsWith: "package" },
      { name: "package", after: "Build shared runtime", parallel: ["Celorga arm64 DMG", "Celorga Intel DMG", ...(options.skipIOS ? [] : ["iOS archive"]) ], overlapsWith: "validate" },
      { name: "publish", parallel: ["Git tag workflow + DMGs", ...(options.skipIOS ? [] : ["TestFlight upload + groups"]) ] },
      { name: "sync", parallel: false },
      { name: "verify", parallel: ["npm", "VS Code Marketplace", "GitHub assets", "Scarf redirects", ...(options.skipIOS ? [] : ["TestFlight groups"]) ] },
    ].slice(0, RELEASE_PHASES.indexOf(options.through) + 1).map((phase) => options.serial && ["validate", "package"].includes(phase.name)
      ? { ...phase, serial: phase.parallel, parallel: false, overlapsWith: undefined } : phase),
    safeDefaults: {
      dailyMacAppUntouched: true,
      executeMustBeExplicit: true,
      failClosedOnDirtyTree: true,
      notarizationRequired: true,
      resumable: true,
    },
    version,
  };
}

function usage() {
  return `Usage: node tools/release-openorg.mjs VERSION [options]

VERSION may be an exact SemVer or patch, minor, or major. The default is a read-only plan.

Examples:
  node tools/release-openorg.mjs patch --ios-build 25 --notes /tmp/0.5.3.md
  node tools/release-openorg.mjs patch --ios-build 25 --notes /tmp/0.5.3.md --execute

Options:
  --execute                    Mutate, publish, and resume from checkpoints
  --serial                     Run validation and packaging jobs one at a time
  --restart                    Remove existing phase and job checkpoints before executing
  --clean-build-cache          Discard the persistent Swift release build caches first
  --through PHASE              Stop after preflight|stamp|validate|package|publish|sync|verify
  --artifacts-dir PATH         Artifact, checkpoint, and per-job log directory
  --ios-build NUMBER           TestFlight build number (defaults to current + 1)
  --notes FILE                 Markdown release notes (required with --execute)
  --what-to-test FILE          TestFlight notes (defaults to release notes)
  --skip-ios                   Release desktop/tooling channels only
  --skip-testflight-groups     Upload iOS but leave group assignment/review manual
  --plan                       Explicit alias for the read-only default
  --help                       Show this help`;
}

function atomicWriteJSON(path, value) {
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, JSON.stringify(value, null, 2) + "\n");
  renameSync(temporary, path);
}

function readState(plan, options) {
  mkdirSync(plan.artifactsDir, { recursive: true });
  const statePath = plan.checkpoints;
  if (options.restart) rmSync(statePath, { force: true });
  if (!existsSync(statePath)) {
    const initial = {
      completed: {},
      createdAt: new Date().toISOString(),
      iosBuild: plan.ios?.build ?? null,
      stepCheckpoints: {},
      version: plan.version,
    };
    atomicWriteJSON(statePath, initial);
    return initial;
  }
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  if (state.version !== plan.version || state.iosBuild !== (plan.ios?.build ?? null)) {
    throw new Error(`Checkpoint ${statePath} belongs to a different release; use --restart`);
  }
  if (!state.stepCheckpoints || typeof state.stepCheckpoints !== "object") {
    state.stepCheckpoints = {};
  }
  return state;
}

function markPhaseComplete(plan, state, phase) {
  state.completed[phase] = new Date().toISOString();
  atomicWriteJSON(plan.checkpoints, state);
}

function capture(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? repoRoot,
    encoding: "utf8",
    env: options.env ?? process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.status !== 0 && !options.allowFailure) {
    const detail = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
    throw new Error(detail || `${command} ${args.join(" ")} failed`);
  }
  return {
    ok: result.status === 0,
    stderr: result.stderr?.trim() ?? "",
    stdout: result.stdout?.trim() ?? "",
  };
}

function validationFingerprint() {
  const hash = createHash("sha256");
  hash.update("HEAD\0");
  hash.update(capture("git", ["rev-parse", "HEAD"]).stdout);
  hash.update("\0DIFF\0");
  hash.update(capture("git", ["diff", "--binary", "--no-ext-diff", "HEAD", "--"]).stdout);
  const untracked = capture("git", ["ls-files", "--others", "--exclude-standard", "-z"]).stdout
    .split("\0")
    .filter(Boolean)
    .sort();
  for (const relativePath of untracked) {
    const absolutePath = join(repoRoot, relativePath);
    hash.update("\0UNTRACKED\0");
    hash.update(relativePath);
    hash.update("\0");
    hash.update(lstatSync(absolutePath).isSymbolicLink()
      ? readlinkSync(absolutePath)
      : readFileSync(absolutePath));
  }
  return hash.digest("hex");
}

function safeJobName(name) {
  return name.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-").replaceAll(/^-|-$/g, "");
}

function runJob(plan, name, command, args, options = {}) {
  const startedAt = Date.now();
  const logPath = join(plan.artifactsDir, `${safeJobName(name)}.log`);
  console.log(`→ ${name}`);
  const descriptor = openSync(logPath, "a");
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, {
      cwd: options.cwd ?? repoRoot,
      env: options.env ?? process.env,
      stdio: ["ignore", descriptor, descriptor],
    });
    child.once("error", (error) => {
      closeSync(descriptor);
      rejectPromise(error);
    });
    child.once("exit", (code, signal) => {
      closeSync(descriptor);
      if (code === 0) {
        console.log(`✓ ${name} (${((Date.now() - startedAt) / 1000).toFixed(1)}s)`);
        resolvePromise({ logPath, name, durationMs: Date.now() - startedAt });
      } else {
        rejectPromise(new Error(`${name} failed (${signal ?? `exit ${code}`}); see ${logPath}`));
      }
    });
  });
}

export async function runCheckpointedStep(plan, state, scope, fingerprint, key, name, job, isReusable = () => true) {
  state.stepCheckpoints ??= {};
  let checkpoint = state.stepCheckpoints[scope];
  if (!checkpoint || checkpoint.fingerprint !== fingerprint) {
    checkpoint = { completed: {}, fingerprint };
    state.stepCheckpoints[scope] = checkpoint;
  }
  if (checkpoint.completed[key] && await isReusable()) {
    console.log(`↷ ${name} already completed at ${checkpoint.completed[key]}`);
    return { skipped: true };
  }
  const result = await job();
  checkpoint.completed[key] = new Date().toISOString();
  atomicWriteJSON(plan.checkpoints, state);
  return { result, skipped: false };
}

function runValidationJob(plan, state, fingerprint, key, name, command, args, options = {}) {
  return runCheckpointedStep(
    plan,
    state,
    "validate",
    fingerprint,
    key,
    name,
    () => runJob(plan, name, command, args, options),
  );
}

export async function runParallel(jobs, serial = false) {
  if (serial) {
    for (const job of jobs) await job();
    return;
  }
  const results = await Promise.allSettled(jobs.map((job) => job()));
  const failures = results.filter((result) => result.status === "rejected");
  if (failures.length > 0) {
    throw new Error(failures.map((failure) => failure.reason?.message ?? String(failure.reason)).join("\n"));
  }
}

function requireFile(path, label) {
  if (!path || !existsSync(resolve(path))) throw new Error(`${label} file is required and must exist`);
}

function requireCleanMain() {
  const branch = capture("git", ["branch", "--show-current"]).stdout;
  if (branch !== "main") throw new Error(`Release execution requires main; current branch is ${branch}`);
  const status = capture("git", ["status", "--porcelain"]).stdout;
  if (status) throw new Error(`Release execution requires a clean tree:\n${status}`);
  capture("git", ["fetch", "origin", "main", "--tags", "--quiet"]);
  const local = capture("git", ["rev-parse", "HEAD"]).stdout;
  const remote = capture("git", ["rev-parse", "origin/main"]).stdout;
  if (local !== remote) throw new Error("main must be synchronized with origin/main before release execution");
}

async function preflight(plan, options) {
  requireFile(options.notesFile, "Release notes");
  requireCleanMain();
  const notarization = notarizationAuthentication(process.env.OPENORG_NOTARY_KEYCHAIN_PROFILE);
  if (!notarization) throw new Error("A notarization Keychain profile or existing Apple API key is required");
  await runJob(plan, "Apple notarization access", "xcrun", [
    "notarytool", "history", ...notarization.args, "--output-format", "json",
  ]);
  capture(process.execPath, [
    "tools/build-macos-app.mjs",
    "--configuration", "release",
    "--require-google-oauth-client",
    "--print-configuration",
  ]);
  if (!options.skipIOS) appStoreConnectAuthenticationArguments();
  if (!options.skipIOS && !options.skipTestFlightGroups) {
    for (const name of ["OPENORG_ASC_ISSUER_ID", "OPENORG_ASC_KEY_ID", "OPENORG_ASC_PRIVATE_KEY_PATH"]) {
      if (!process.env[name]?.trim()) throw new Error(`${name} is required for reliable TestFlight group assignment`);
    }
    requireFile(process.env.OPENORG_ASC_PRIVATE_KEY_PATH, "App Store Connect private key");
  }
  const tagExists = capture("git", ["rev-parse", "--verify", `refs/tags/${plan.version}`], { allowFailure: true }).ok;
  if (tagExists) throw new Error(`Tag ${plan.version} already exists`);
  const npmExists = capture("npm", ["view", `${npmPackageName}@${plan.version}`, "version"], { allowFailure: true }).ok;
  if (npmExists) throw new Error(`${npmPackageName}@${plan.version} is already published`);
  await runJob(plan, "Resolve Mac updater tools", "swift", ["package", "resolve"], { cwd: macPackageDir });
  const sparkleKey = capture(sparkleTool("generate_keys"), [
    "--account", OPENORG_SPARKLE_ACCOUNT,
    "-p",
  ]).stdout;
  if (sparkleKey !== OPENORG_SPARKLE_PUBLIC_KEY) {
    throw new Error("The Sparkle signing key in Keychain does not match OpenOrg's embedded public key");
  }
  await runParallel([
    () => runJob(plan, "GitHub authentication", "gh", ["auth", "status"]),
    () => runJob(plan, "npm registry reachability", "npm", ["ping"]),
    () => runJob(plan, "Apple signing identities", "security", ["find-identity", "-v", "-p", "codesigning"]),
  ]);
}

function updateIOSVersions(version, build) {
  const source = readFileSync(iosProjectFile, "utf8");
  const updated = source
    .replaceAll(/CURRENT_PROJECT_VERSION = \d+;/g, `CURRENT_PROJECT_VERSION = ${build};`)
    .replaceAll(/MARKETING_VERSION = [^;]+;/g, `MARKETING_VERSION = ${version};`);
  if (!updated.includes(`CURRENT_PROJECT_VERSION = ${build};`)
      || !updated.includes(`MARKETING_VERSION = ${version};`)) {
    throw new Error("iOS project versions could not be stamped");
  }
  writeFileSync(iosProjectFile, updated);
}

function updateVSCodeChangelog(version, notesFile) {
  const path = join(vscodePackageDir, "CHANGELOG.md");
  const source = readFileSync(path, "utf8");
  if (source.includes(`## ${version} -`)) return;
  const marker = "## Unreleased\n";
  if (!source.includes(marker)) throw new Error("VS Code changelog is missing the Unreleased marker");
  const notes = readFileSync(resolve(notesFile), "utf8").trim();
  const date = new Date().toISOString().slice(0, 10);
  writeFileSync(path, source.replace(marker, `${marker}\n## ${version} - ${date}\n\n${notes}\n`));
}

async function stamp(plan, options) {
  await runJob(plan, "Stamp root package", "npm", ["version", plan.version, "--no-git-tag-version", "--allow-same-version"]);
  await runJob(plan, "Stamp VS Code package", "npm", ["--prefix", "editors/vscode-org2", "version", plan.version, "--no-git-tag-version", "--allow-same-version"]);
  if (!options.skipIOS) updateIOSVersions(plan.version, plan.ios.build);
  updateVSCodeChangelog(plan.version, options.notesFile);
}

async function buildSharedRuntime(plan, state) {
  await runValidationJob(plan, state, validationFingerprint(), "build", "Build shared runtime", "npm", ["run", "build"]);
}

function swiftTestArgs(plan, selection) {
  return [
    "-arm64", "swift", "test",
    "--package-path", "apps/macos/Org2Workspace",
    "--scratch-path", join(plan.buildCache, "swift-tests-arm64"),
    "-j", "2",
    ...selection,
  ];
}

const MAX_SWIFT_ISOLATED_RETRIES = 10;

// XCTest failure lines -> SwiftPM filter identifiers (Module.Class/testName).
export function failedSwiftTests(log) {
  const failed = new Set();
  for (const match of log.matchAll(/Test Case '-\[([\w.]+) (\w+)\]' failed/g)) failed.add(`${match[1]}/${match[2]}`);
  return [...failed];
}

function escapeRegExp(value) {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function swiftTimingJob(plan, isolatedRetries = []) {
  const filter = [SWIFT_TIMING_TESTS, ...isolatedRetries.map((id) => `${escapeRegExp(id)}$`)].join("|");
  return { key: "swift-timing", name: "Swift timing suite", command: "/usr/bin/arch", args: swiftTestArgs(plan, ["--skip-build", "--no-parallel", "--filter", filter]) };
}

// Run the concurrent Swift lane. Individual test-case failures (typically
// wall-clock assertions under load) are deferred to the isolated timing lane
// instead of failing the release; compile errors, crashes, or broad breakage
// still fail immediately.
async function runSwiftCorrectnessLane(plan, state, job) {
  try {
    await runJob(plan, job.name, job.command, job.args);
    return [];
  } catch (error) {
    const log = readFileSync(join(plan.artifactsDir, `${safeJobName(job.name)}.log`), "utf8");
    const failed = failedSwiftTests(log.slice(log.lastIndexOf("Test Suite 'All tests' started") + 1 || 0));
    if (failed.length === 0 || failed.length > MAX_SWIFT_ISOLATED_RETRIES) throw error;
    console.warn(`${job.name}: ${failed.length} test case(s) failed under load; rerunning them in isolation: ${failed.join(", ")}`);
    return failed;
  }
}

export function validationJobs(plan, fingerprint, cpuCount = availableParallelism()) {
  // Packaging compiles Swift concurrently, so leave it half of the machine.
  const nodeWorkers = plan.serial ? "2" : String(Math.max(2, Math.floor(cpuCount / 2)));
  const swiftWorkers = String(Math.max(1, Math.min(4, Math.floor(cpuCount / 4))));
  return [
    { key: "docs", name: "Documentation contract", command: "npm", args: ["run", "docs:check:built"] },
    { key: "node", name: "Node full suite", command: process.execPath, args: [
      "tools/run-tests-parallel.mjs", "test:built",
      "--jobs", nodeWorkers,
      "--report", join(plan.artifactsDir, "node-tests.json"),
    ] },
    { key: "vscode", name: "VS Code suite", command: "npm", args: ["test"], options: { cwd: vscodePackageDir } },
    // The Node suite only plans Mac packaging; it never builds Swift, so the
    // Swift suite can run alongside it. Its arm64 scratch directory is
    // persistent and private to release validation, which keeps the XCTest
    // runner off the packaging lanes' architecture caches while staying
    // incremental across releases.
    { key: "swift", name: "Swift suite", command: "/usr/bin/arch", args: swiftTestArgs(plan, [...(plan.serial ? ["--no-parallel"] : ["--parallel", "--num-workers", swiftWorkers]), "--skip", SWIFT_TIMING_TESTS]) },
  ];
}

async function validate(plan, _options, state) {
  await buildSharedRuntime(plan, state);
  const fingerprint = validationFingerprint();
  await runParallel(validationJobs(plan, fingerprint).map((job) => () => (job.key === "swift"
    ? runCheckpointedStep(plan, state, "validate", fingerprint, job.key, job.name, async () => {
      state.stepCheckpoints.validate.swiftIsolatedRetries = await runSwiftCorrectnessLane(plan, state, job);
    })
    : runValidationJob(plan, state, fingerprint, job.key, job.name, job.command, job.args, job.options))), plan.serial);
  // Timing budgets are only meaningful without the concurrent lanes' load.
  // The build is already warm, so this costs seconds; one retry absorbs
  // residual packaging load and is logged rather than hidden.
  const isolatedRetries = state.stepCheckpoints.validate?.swiftIsolatedRetries ?? [];
  const timing = swiftTimingJob(plan, isolatedRetries);
  await runCheckpointedStep(plan, state, "validate", fingerprint, timing.key, timing.name,
    () => withRetry(timing.name, 2, () => runJob(plan, timing.name, timing.command, timing.args), { delayMs: 30_000 }));
  for (const id of isolatedRetries) console.warn(`FLAKY Swift test (failed under load, passed in isolation): ${id}`);
  await runValidationJob(plan, state, fingerprint, "generated", "Generated artifact check", "npm", ["run", "check:generated:built"]);
  await runValidationJob(plan, state, fingerprint, "npm-pack", "npm pack preview", "npm", ["pack", "--dry-run", "--json"]);
}

function writeExportOptions(plan) {
  const path = join(plan.artifactsDir, "ExportOptions.plist");
  writeFileSync(path, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>destination</key><string>upload</string>
<key>manageAppVersionAndBuildNumber</key><false/>
<key>method</key><string>app-store-connect</string>
<key>signingStyle</key><string>automatic</string>
<key>teamID</key><string>9MW3N969TR</string>
</dict></plist>\n`);
  return path;
}

export function reusableMacArtifact(file, version, architecture) {
  try {
    const metadata = JSON.parse(readFileSync(file.replace(/\.dmg$/, ".json"), "utf8"));
    return metadata.version === version && metadata.architecture === architecture && metadata.notarized === true
      && metadata.sha256 === createHash("sha256").update(readFileSync(file)).digest("hex");
  } catch { return false; }
}

export function reusableIOSArchive(archivePath, version, build, captureCommand = capture) {
  try {
    // Archive plists contain dates, which plutil cannot convert to JSON.
    const property = (name) => captureCommand("plutil", [
      "-extract", `ApplicationProperties.${name}`, "raw", "-o", "-", join(archivePath, "Info.plist"),
    ]).stdout;
    if (property("CFBundleShortVersionString") !== version || property("CFBundleVersion") !== String(build)) return false;
    const appPath = join(archivePath, "Products", property("ApplicationPath"));
    return existsSync(join(appPath, "Info.plist"))
      && captureCommand("codesign", ["--verify", "--deep", "--strict", appPath], { allowFailure: true }).ok;
  } catch { return false; }
}

async function packageArtifacts(plan, options, state) {
  const fingerprint = validationFingerprint();
  const packageJob = (key, name, command, args, reusable) => runCheckpointedStep(
    plan, state, "package", fingerprint, key, name,
    () => runJob(plan, name, command, args), reusable,
  );
  const armDMG = join(plan.artifactsDir, MAC_DMG_ARM64);
  const intelDMG = join(plan.artifactsDir, MAC_DMG_INTEL);
  const jobs = [
    () => packageJob("arm64", "Celorga arm64 DMG", process.execPath, [
      "tools/package-openorg-macos.mjs", "--architecture", "arm64", "--output", armDMG,
      "--require-notarization", "--force", "--skip-runtime-build",
      "--swift-scratch-path", join(plan.buildCache, "swift-release-arm64"),
    ], () => reusableMacArtifact(armDMG, plan.version, "arm64")),
    () => packageJob("intel", "Celorga Intel DMG", process.execPath, [
      "tools/package-openorg-macos.mjs", "--architecture", "x86_64", "--output", intelDMG,
      "--require-notarization", "--force", "--skip-runtime-build",
      "--swift-scratch-path", join(plan.buildCache, "swift-release-x86_64"),
    ], () => reusableMacArtifact(intelDMG, plan.version, "x86_64")),
  ];
  if (!options.skipIOS) {
    const archivePath = join(plan.artifactsDir, "Celorga.xcarchive");
    jobs.push(() => packageJob("ios", "iOS release archive", "xcodebuild", [
      "-project", iosProjectPath,
      "-scheme", "Org2Mobile",
      "-configuration", "Release",
      "-destination", "generic/platform=iOS",
      "-archivePath", archivePath,
      "-derivedDataPath", join(plan.artifactsDir, "ios-derived-data"),
      "-jobs", "2",
      "archive",
      `MARKETING_VERSION=${plan.version}`,
      `CURRENT_PROJECT_VERSION=${plan.ios.build}`,
      "-allowProvisioningUpdates",
      ...appStoreConnectAuthenticationArguments(),
    ], () => reusableIOSArchive(archivePath, plan.version, plan.ios.build)));
    writeExportOptions(plan);
  }
  await runParallel(jobs, plan.serial);
}

function releaseFiles(options) {
  const files = [
    "package.json",
    "package-lock.json",
    "editors/vscode-org2/package.json",
    "editors/vscode-org2/package-lock.json",
    "editors/vscode-org2/CHANGELOG.md",
  ];
  if (!options.skipIOS) files.push("apps/ios/Org2Mobile/Org2Mobile.xcodeproj/project.pbxproj");
  return files;
}

function ensureReleaseCommitAndTag(plan, options) {
  const tag = capture("git", ["rev-parse", "--verify", `refs/tags/${plan.version}`], { allowFailure: true });
  if (!tag.ok) {
    capture("git", ["add", "--", ...releaseFiles(options)]);
    const staged = capture("git", ["diff", "--cached", "--quiet"], { allowFailure: true });
    if (!staged.ok) capture("git", ["commit", "-m", `Release Celorga ${plan.version}`]);
    capture("git", ["push", "origin", "main"]);
    capture("git", ["tag", "-a", plan.version, "-m", `Celorga ${plan.version}`]);
    capture("git", ["push", "origin", plan.version]);
  } else {
    capture("git", ["push", "origin", "main"]);
    capture("git", ["push", "origin", plan.version]);
  }
}

async function waitForGitHubWorkflow(plan) {
  const deadline = Date.now() + 45 * 60_000;
  while (Date.now() < deadline) {
    const result = capture("gh", ["run", "list", "--workflow", "release-packages.yml", "--limit", "30", "--json", "databaseId,headBranch,event,status,conclusion"]);
    const run = JSON.parse(result.stdout).find((candidate) => candidate.headBranch === plan.version && candidate.event === "push");
    if (run) {
      await runJob(plan, "GitHub release workflow", "gh", ["run", "watch", String(run.databaseId), "--exit-status"]);
      return;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 10_000));
  }
  throw new Error(`Timed out waiting for the ${plan.version} GitHub release workflow`);
}

function releaseBody(plan, options) {
  const notes = readFileSync(resolve(options.notesFile), "utf8").trim();
  const manifests = MAC_DMG_ARTIFACTS.map((dmg) => dmg.replace(/\.dmg$/, ".json")).map((name) => {
    const manifest = JSON.parse(readFileSync(join(plan.artifactsDir, name), "utf8"));
    return `- \`${manifest.sha256}  ${name.replace(".json", ".dmg")}\``;
  });
  const path = join(plan.artifactsDir, "release-body.md");
  writeFileSync(path, `${notes}\n\n## macOS checksums\n\n${manifests.join("\n")}\n`);
  return path;
}

function sparkleTool(name) {
  const path = join(macPackageDir, ".build", "artifacts", "sparkle", "Sparkle", "bin", name);
  if (!existsSync(path)) {
    throw new Error(`Sparkle tool ${name} is missing. Run swift package resolve in ${macPackageDir}.`);
  }
  return path;
}

async function generateSparkleAppcasts(plan, options) {
  const tool = sparkleTool("generate_appcast");
  for (const target of OPENORG_SPARKLE_TARGETS) {
    const staging = join(plan.artifactsDir, `sparkle-${target.architecture}`);
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });
    const archive = join(staging, target.artifact);
    copyFileSync(join(plan.artifactsDir, target.artifact), archive);
    copyFileSync(resolve(options.notesFile), archive.replace(/\.dmg$/, ".md"));
    await runJob(plan, `Sign ${target.architecture} update feed`, tool, [
      "--account", OPENORG_SPARKLE_ACCOUNT,
      "--download-url-prefix", openOrgSparkleDownloadPrefix(plan.version),
      "--link", `${productSiteBase}/downloads.html`,
      "--embed-release-notes",
      "--maximum-versions", "1",
      staging,
    ]);
    const generated = join(staging, target.output);
    if (!existsSync(generated)) throw new Error(`Sparkle did not generate ${target.output}`);
    const contents = readFileSync(generated, "utf8");
    const expectedURL = openOrgSparkleDownloadURL(plan.version, target.artifact);
    if (!contents.includes(`enclosure url="${expectedURL}"`)
        || !contents.includes("sparkle:edSignature=")
        || !contents.includes("sparkle-signatures:")) {
      throw new Error(`Generated ${target.output} is missing its Scarf release URL or signature`);
    }
    writeFileSync(join(repoRoot, "docs", "site", "assets", target.output), contents);
  }
}

export async function withRetry(label, attempts, job, { delayMs = 15_000, sleep } = {}) {
  const wait = sleep ?? ((ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms)));
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await job(attempt);
    } catch (error) {
      lastError = error;
      if (attempt === attempts) break;
      const backoff = delayMs * 2 ** (attempt - 1);
      console.warn(`${label} attempt ${attempt} failed; retrying in ${Math.round(backoff / 1000)}s: ${error.message ?? error}`);
      await wait(backoff);
    }
  }
  throw lastError;
}

async function publishGitHub(plan, options, state) {
  await generateSparkleAppcasts(plan, options);
  await waitForGitHubWorkflow(plan);
  // Each ~240 MB DMG uploads independently with bounded retry and its own
  // checkpoint, so a transient GitHub 5xx on one asset never repeats the other.
  await runParallel(MAC_DMG_ARTIFACTS.map((artifact) => () => runCheckpointedStep(
    plan, state, "publish", plan.version, `upload-${artifact}`, `Upload ${artifact}`,
    () => withRetry(`Upload ${artifact}`, 4, () => runJob(plan, `Upload ${artifact}`, "gh", [
      "release", "upload", plan.version, join(plan.artifactsDir, artifact), "--clobber",
    ])),
  )));
  await runJob(plan, "Apply release notes", "gh", ["release", "edit", plan.version, "--notes-file", releaseBody(plan, options)]);
}

function base64URL(value) {
  return Buffer.from(value).toString("base64url");
}

export function appStoreConnectAuthenticationArguments(environment = process.env) {
  const names = ["OPENORG_ASC_PRIVATE_KEY_PATH", "OPENORG_ASC_KEY_ID", "OPENORG_ASC_ISSUER_ID"];
  const values = names.map((name) => environment[name]?.trim());
  if (!values.some(Boolean)) return [];
  for (const [index, name] of names.entries()) {
    if (!values[index]) throw new Error(`${name} is required when an App Store Connect API key is configured`);
  }
  requireFile(values[0], "App Store Connect private key");
  return ["-authenticationKeyPath", resolve(values[0]), "-authenticationKeyID", values[1], "-authenticationKeyIssuerID", values[2]];
}

function appStoreConnectToken() {
  const issuer = process.env.OPENORG_ASC_ISSUER_ID.trim();
  const keyId = process.env.OPENORG_ASC_KEY_ID.trim();
  const privateKey = readFileSync(resolve(process.env.OPENORG_ASC_PRIVATE_KEY_PATH.trim()), "utf8");
  const now = Math.floor(Date.now() / 1000);
  const header = base64URL(JSON.stringify({ alg: "ES256", kid: keyId, typ: "JWT" }));
  const payload = base64URL(JSON.stringify({ aud: "appstoreconnect-v1", exp: now + 1_200, iss: issuer, iat: now }));
  const input = `${header}.${payload}`;
  const signer = createSign("SHA256");
  signer.update(input);
  signer.end();
  const signature = signer.sign({ dsaEncoding: "ieee-p1363", key: privateKey }).toString("base64url");
  return `${input}.${signature}`;
}

async function ascRequest(path, options = {}) {
  const response = await fetch(`https://api.appstoreconnect.apple.com${path}`, {
    method: options.method ?? "GET",
    headers: {
      Authorization: `Bearer ${appStoreConnectToken()}`,
      ...(options.body ? { "Content-Type": "application/json" } : {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const text = await response.text();
  const body = text ? JSON.parse(text) : null;
  if (!response.ok && !(options.acceptConflict && response.status === 409)) {
    throw new Error(`App Store Connect ${response.status} ${path}: ${text}`);
  }
  return body;
}

async function findTestFlightBuild(plan) {
  const query = new URLSearchParams({
    "filter[app]": TESTFLIGHT.appId,
    "filter[version]": String(plan.ios.build),
    include: "preReleaseVersion",
    limit: "10",
  });
  const response = await ascRequest(`/v1/builds?${query}`);
  return response.data?.find((build) => String(build.attributes?.version) === String(plan.ios.build)) ?? null;
}

async function waitForTestFlightBuild(plan) {
  const deadline = Date.now() + 50 * 60_000;
  while (Date.now() < deadline) {
    const build = await findTestFlightBuild(plan);
    if (build?.attributes?.processingState === "VALID") return build;
    if (build?.attributes?.processingState === "FAILED") throw new Error("TestFlight processing failed");
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 20_000));
  }
  throw new Error(`Timed out waiting for TestFlight build ${plan.ios.build}`);
}

async function addBuildToGroup(buildId, groupId) {
  await ascRequest(`/v1/betaGroups/${groupId}/relationships/builds`, {
    acceptConflict: true,
    body: { data: [{ id: buildId, type: "builds" }] },
    method: "POST",
  });
}

async function upsertWhatToTest(buildId, value) {
  const response = await ascRequest(`/v1/builds/${buildId}/betaBuildLocalizations`);
  const localization = response.data?.find((candidate) => candidate.attributes?.locale === "en-US");
  if (localization) {
    await ascRequest(`/v1/betaBuildLocalizations/${localization.id}`, {
      body: { data: { attributes: { whatsNew: value }, id: localization.id, type: "betaBuildLocalizations" } },
      method: "PATCH",
    });
    return;
  }
  await ascRequest("/v1/betaBuildLocalizations", {
    body: { data: {
      attributes: { locale: "en-US", whatsNew: value },
      relationships: { build: { data: { id: buildId, type: "builds" } } },
      type: "betaBuildLocalizations",
    } },
    method: "POST",
  });
}

async function updateBetaReviewDetails() {
  const response = await ascRequest(`/v1/apps/${TESTFLIGHT.appId}/betaAppReviewDetail`);
  const detail = response.data;
  if (!detail?.id) throw new Error("App Store Connect did not return beta app review details");
  await ascRequest(`/v1/betaAppReviewDetails/${detail.id}`, {
    body: { data: {
      attributes: testFlightReviewAttributes(),
      id: detail.id,
      type: "betaAppReviewDetails",
    } },
    method: "PATCH",
  });
  return detail.id;
}

async function submitBetaReview(buildId) {
  await ascRequest("/v1/betaAppReviewSubmissions", {
    acceptConflict: true,
    body: { data: {
      relationships: { build: { data: { id: buildId, type: "builds" } } },
      type: "betaAppReviewSubmissions",
    } },
    method: "POST",
  });
}

async function publishTestFlight(plan, options, state) {
  const authentication = appStoreConnectAuthenticationArguments();
  // A successful upload is checkpointed so a resumed release never re-uploads
  // the same build number (App Store Connect rejects the duplicate) while
  // Apple is still processing it.
  await runCheckpointedStep(plan, state, "publish", plan.version, "testflight-upload", "Upload iOS build", async () => {
    const existing = authentication.length || !options.skipTestFlightGroups ? await findTestFlightBuild(plan) : null;
    if (existing) return;
    await runJob(plan, "Upload iOS build", "xcodebuild", [
      "-exportArchive",
      "-archivePath", join(plan.artifactsDir, "Celorga.xcarchive"),
      "-exportPath", join(plan.artifactsDir, "ios-export"),
      "-exportOptionsPlist", join(plan.artifactsDir, "ExportOptions.plist"),
      "-allowProvisioningUpdates",
      ...authentication,
    ]);
  });
  let build;
  if (options.skipTestFlightGroups) {
    console.warn("TestFlight upload complete; group assignment was explicitly left manual.");
    return;
  }
  build = await waitForTestFlightBuild(plan);
  const whatToTest = readFileSync(resolve(options.whatToTestFile || options.notesFile), "utf8").trim().slice(0, 4_000);
  await upsertWhatToTest(build.id, whatToTest);
  await updateBetaReviewDetails();
  await addBuildToGroup(build.id, TESTFLIGHT.internalGroupId);
  await addBuildToGroup(build.id, TESTFLIGHT.externalGroupId);
  await submitBetaReview(build.id);
  writeFileSync(join(plan.artifactsDir, "testflight-build.json"), JSON.stringify({
    buildId: build.id,
    externalGroupId: TESTFLIGHT.externalGroupId,
    internalGroupId: TESTFLIGHT.internalGroupId,
    version: plan.version,
  }, null, 2) + "\n");
  console.log(`✓ TestFlight build ${plan.ios.build} assigned to internal and external groups`);
}

async function publish(plan, options, state) {
  ensureReleaseCommitAndTag(plan, options);
  await runParallel([
    () => publishGitHub(plan, options, state),
    ...(!options.skipIOS ? [() => publishTestFlight(plan, options, state)] : []),
  ]);
}

async function synchronize(plan) {
  await runJob(plan, "Synchronize release downloads", process.execPath, [
    "tools/sync-release-downloads.mjs", "--release", plan.version, "--apply-page", "--apply-release-notes",
  ]);
  await runJob(plan, "Publish documentation site", "npm", ["run", "celorga", "--", "publish", "docs-site", "--config", "celorga.json"]);
  capture("git", [
    "add", "--",
    "docs/site/downloads.org",
    "docs/site/assets/appcast-arm64.xml",
    "docs/site/assets/appcast-intel.xml",
    "site",
  ]);
  const staged = capture("git", ["diff", "--cached", "--quiet"], { allowFailure: true });
  if (!staged.ok) capture("git", ["commit", "-m", `Publish Celorga ${plan.version} download surfaces`]);
  capture("git", ["push", "origin", "main"]);
}

async function verifyScarf(plan) {
  for (const artifact of MAC_DMG_ARTIFACTS) {
    const expected = `https://github.com/aviaviavi/celorga/releases/download/${plan.version}/${artifact}`;
    const response = await fetch(`https://org2.gateway.scarf.sh/downloads/${plan.version}/${artifact}`, { redirect: "manual" });
    if (response.status < 300 || response.status >= 400 || response.headers.get("location") !== expected) {
      throw new Error(`Scarf redirect mismatch for ${artifact}: ${response.status} ${response.headers.get("location")}`);
    }
  }
}

async function verifySparkleAppcasts(plan) {
  // Builds shipped before the Celorga rename poll the legacy host, so every
  // feed base must advertise the release.
  for (const feedBase of [OPENORG_SPARKLE_FEED_BASE, ...OPENORG_SPARKLE_LEGACY_FEED_BASES]) {
    for (const target of OPENORG_SPARKLE_TARGETS) {
      const feedURL = `${feedBase}/${target.output}`;
      const response = await fetch(feedURL);
      if (!response.ok) throw new Error(`Sparkle feed ${feedURL} returned ${response.status}`);
      const contents = await response.text();
      const expectedURL = openOrgSparkleDownloadURL(plan.version, target.artifact);
      if (!contents.includes(`enclosure url="${expectedURL}"`)
          || !contents.includes("sparkle:edSignature=")
          || !contents.includes("sparkle-signatures:")) {
        throw new Error(`Sparkle feed ${feedURL} does not advertise signed ${plan.version} through Scarf`);
      }
    }
  }
  console.log(`✓ Sparkle feeds advertise ${plan.version}`);
}

async function pollUntil(label, timeoutMs, check) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      if (await check()) {
        console.log(`✓ ${label}`);
        return;
      }
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 15_000));
  }
  throw new Error(`${label} did not converge before timeout${lastError ? `: ${lastError.message}` : ""}`);
}

async function verify(plan, options) {
  await runParallel([
    () => pollUntil("npm public version", 10 * 60_000, async () => (
      capture("npm", ["view", `${npmPackageName}@latest`, "version"], { allowFailure: true }).stdout === plan.version
    )),
    async () => {
      const result = capture("npx", ["@vscode/vsce", "show", "AviPress.org2-vscode", "--json"], {
        allowFailure: true,
        cwd: vscodePackageDir,
      });
      if (result.ok && result.stdout) {
        const extension = JSON.parse(result.stdout);
        if (extension.versions?.[0]?.version === plan.version) {
          console.log(`✓ VS Code Marketplace public version`);
          return;
        }
      }
      console.warn(`VS Code Marketplace has not exposed ${plan.version} yet; catalog propagation is a non-blocking follow-up.`);
    },
    async () => {
      const release = JSON.parse(capture("gh", ["release", "view", plan.version, "--json", "assets,tagName,url"]).stdout);
      const names = new Set(release.assets.map((asset) => asset.name));
      for (const expected of [...MAC_DMG_ARTIFACTS, `${npmTarballBaseName}-${plan.version}.tgz`, `org2-vscode-${plan.version}.vsix`]) {
        if (!names.has(expected)) throw new Error(`GitHub Release is missing ${expected}`);
      }
      console.log(`✓ GitHub Release ${release.url}`);
    },
    () => verifyScarf(plan),
    () => verifySparkleAppcasts(plan),
    ...(!options.skipIOS && !options.skipTestFlightGroups ? [async () => {
      const build = await findTestFlightBuild(plan);
      if (!build || build.attributes?.processingState !== "VALID") throw new Error("TestFlight build is not valid");
      console.log(`✓ TestFlight build ${plan.ios.build}`);
    }] : []),
  ]);
  await runJob(plan, "Release download drift check", process.execPath, ["tools/sync-release-downloads.mjs", "--check"]);
  const status = capture("git", ["status", "--porcelain"]).stdout;
  if (status) throw new Error(`Release finished with repository changes:\n${status}`);
  const local = capture("git", ["rev-parse", "HEAD"]).stdout;
  const remote = capture("git", ["rev-parse", "origin/main"]).stdout;
  if (local !== remote) throw new Error("Release finished with main out of sync with origin/main");
}

async function runPhase(plan, options, state, phase, implementation) {
  console.log(`\n=== ${phase} ===`);
  const startedAt = Date.now();
  await implementation(plan, options, state);
  markPhaseComplete(plan, state, phase);
  console.log(`=== ${phase} complete (${((Date.now() - startedAt) / 60_000).toFixed(1)} min) ===`);
}

async function executePlan(plan, options) {
  const state = readState(plan, options);
  if (options.cleanBuildCache) rmSync(plan.buildCache, { force: true, recursive: true });
  const implementations = { preflight, stamp, validate, package: packageArtifacts, publish, sync: synchronize, verify };
  const phases = RELEASE_PHASES.slice(0, RELEASE_PHASES.indexOf(options.through) + 1);
  const releaseStartedAt = Date.now();
  for (let index = 0; index < phases.length; index += 1) {
    const phase = phases[index];
    if (state.completed[phase]) {
      console.log(`↷ ${phase} already completed at ${state.completed[phase]}`);
      continue;
    }
    // Packaging needs only the shared runtime build, not the test results, so
    // it overlaps validation. Nothing is published until both phases pass,
    // and each phase keeps its own checkpoint for resumption.
    if (!plan.serial && phase === "validate" && phases[index + 1] === "package" && !state.completed.package) {
      await buildSharedRuntime(plan, state);
      await runParallel([
        () => runPhase(plan, options, state, "validate", validate),
        () => runPhase(plan, options, state, "package", packageArtifacts),
      ]);
      index += 1;
      continue;
    }
    await runPhase(plan, options, state, phase, implementations[phase]);
  }
  console.log(`\nRelease elapsed in this invocation: ${((Date.now() - releaseStartedAt) / 60_000).toFixed(1)} min`);
  console.log(`\nRelease ${plan.version} completed through ${options.through}.`);
  console.log(`State and logs: ${plan.artifactsDir}`);
}

async function main() {
  const options = parseReleaseOptions(process.argv.slice(2));
  if (options.help) {
    console.log(usage());
    return;
  }
  const plan = buildReleasePlan(options);
  if (!options.execute) {
    console.log(JSON.stringify(plan, null, 2));
    console.log("\nRead-only plan. Add --execute to mutate or publish anything.");
    return;
  }
  requireFile(options.notesFile, "Release notes");
  await executePlan(plan, options);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
