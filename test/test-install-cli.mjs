import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// tools/install-cli.sh builds a commit into its own folder, points shims that
// use the node on PATH at it, and keeps earlier builds for switching back.
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const script = path.join(repoRoot, "tools", "install-cli.sh");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "celorga-install-cli-"));
try {
  const fixture = path.join(root, "fixture");
  const git = (...args) => {
    const result = spawnSync("git", args, { cwd: fixture, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  fs.mkdirSync(path.join(fixture, "dist"), { recursive: true });
  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  const version = (label) => {
    fs.writeFileSync(path.join(fixture, "dist", "cli.js"), `console.log("${label}", process.argv.slice(2).join(" "));\n`);
    fs.writeFileSync(path.join(fixture, "dist", "lsp.js"), `console.log("lsp ${label}");\n`);
    git("add", "-A");
    git("commit", "--quiet", "-m", label);
    return git("rev-parse", "--short=8", "HEAD");
  };

  const builds = path.join(root, "builds");
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "org2"), "#!/bin/sh\necho other org2\n", { mode: 0o755 });
  const install = (...args) => spawnSync("sh", [script, "--repo", fixture, "--skip-build", ...args], {
    encoding: "utf8",
    env: { ...process.env, HOME: root, CELORGA_CLI_BUILDS: builds, CELORGA_BIN_DIR: bin, PATH: `${bin}:${process.env.PATH}` },
  });
  const run = (name, ...args) => spawnSync(path.join(bin, name), args, { encoding: "utf8" }).stdout.trim();

  const first = version("v1");
  const installed = install();
  assert.equal(installed.status, 0, installed.stderr);
  assert.match(installed.stdout, new RegExp(`celorga now runs ${first}`));
  assert.equal(run("celorga", "agenda"), "v1 agenda");
  assert.equal(run("celorga-lsp"), "lsp v1");
  assert.equal(fs.readlinkSync(path.join(builds, "current")), path.join(builds, first));
  assert.match(fs.readFileSync(path.join(bin, "celorga"), "utf8"), /exec node ".*\/current\/dist\/cli\.js" "\$@"/, "the shim uses the node on PATH");
  assert.equal(run("org2"), "other org2", "a command the script did not install is left alone");
  assert.match(installed.stderr, /leaving .*org2 alone/);

  const second = version("v2");
  const updated = install();
  assert.equal(updated.status, 0, updated.stderr);
  assert.equal(run("celorga"), "v2");
  assert.ok(fs.existsSync(path.join(builds, first, "dist", "cli.js")), "the earlier build is kept");
  assert.match(updated.stdout, new RegExp(`to switch back: ln -sfn "${path.join(builds, first).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`));

  // An explicit ref installs that commit; an already-built commit is reused.
  const pinned = install("--ref", first);
  assert.equal(pinned.status, 0, pinned.stderr);
  assert.match(pinned.stdout, /already built/);
  assert.equal(run("celorga"), "v1");
  assert.equal(fs.readdirSync(builds).filter((name) => name.startsWith(".incoming")).length, 0);
  assert.notEqual(first, second);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

console.log("install-cli tests passed");
