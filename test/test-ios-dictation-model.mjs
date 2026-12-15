// Runs the iOS app's Parakeet dictation engine end to end on this Mac:
// downloads the model, feeds it a spoken paragraph in real time through the
// shipped session, and checks the previews and the final transcript.
//
// Opt-in (npm run test:ios-dictation-model): it downloads about 465 MB the
// first time and builds FluidAudio. Core ML cannot run the model on Intel
// Macs, so the test needs Apple silicon. The model is kept under
// ~/Library/Caches/celorga-dictation-probe between runs.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const arm64 = spawnSync("/usr/sbin/sysctl", ["-n", "hw.optional.arm64"], { encoding: "utf8" }).stdout?.trim() === "1";
if (process.platform !== "darwin" || !arm64) {
  console.log("iOS dictation model test skipped (needs an Apple silicon Mac)");
  process.exit(0);
}

const spoken = "Okay, here is what I want you to do next. First, open the release notes and check whether "
  + "the migration steps mention the new settings page. If they don't, add a short paragraph that explains "
  + "where the toggle lives and what it does. Then look at the failing test in the mobile navigation suite. "
  + "I think it broke when we renamed the sidebar button, but I'm not completely sure, so please confirm "
  + "before you change anything. Finally, send me a summary and tell me whether the build passed.";

const packagePath = resolve("tools/ios-dictation-probe");
const work = mkdtempSync(join(tmpdir(), "celorga-dictation-probe-"));
const home = join(homedir(), "Library", "Caches", "celorga-dictation-probe");
mkdirSync(home, { recursive: true });
try {
  const text = join(work, "spoken.txt");
  const audio = join(work, "spoken.aiff");
  writeFileSync(text, spoken);
  execFileSync("say", ["-o", audio, "-f", text]);
  const native = (command, args) => ["/usr/bin/arch", ["-arm64", command, ...args]];
  const [swift, buildArgs] = native("swift", ["build", "-c", "release", "-j", "2", "--disable-keychain", "--package-path", packagePath]);
  execFileSync(swift, buildArgs, { stdio: "inherit" });
  const [arch, runArgs] = native(join(packagePath, ".build", "release", "probe"), [audio, text]);
  const result = spawnSync(arch, runArgs, {
    stdio: "inherit",
    // Keep the model out of the real Application Support folder.
    env: { ...process.env, CFFIXED_USER_HOME: home },
    timeout: 30 * 60_000,
  });
  assert.equal(result.status, 0, "The iOS dictation probe failed");
} finally {
  rmSync(work, { recursive: true, force: true });
}
