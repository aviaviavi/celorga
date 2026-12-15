import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(repo, 'dist', 'cli.js');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'celorga-lint-args-'));

// Two files share an ID. A corpus-wide lint reports the duplicate; linting
// one file by its positional path must check only that file.
fs.writeFileSync(path.join(tmpDir, 'celorga.json'), JSON.stringify({ agendaFiles: ['*.org'] }));
fs.writeFileSync(path.join(tmpDir, 'a.org'), '* A\n:PROPERTIES:\n:ID: shared-id\n:END:\n');
fs.writeFileSync(path.join(tmpDir, 'b.org'), '* B\n:PROPERTIES:\n:ID: shared-id\n:END:\n');

const run = (args) => spawnSync('node', [cli, 'lint', ...args], { cwd: tmpDir, encoding: 'utf8' });
const json = (args) => JSON.parse(execFileSync('node', [cli, 'lint', ...args], { cwd: tmpDir, encoding: 'utf8' }));

const whole = json(['--format', 'json']);
assert.equal(whole.checkedFiles, 2);
assert.ok(whole.issues.some((issue) => issue.rule === 'artifact-id-duplicate'));

const single = json(['a.org', '--format', 'json']);
assert.equal(single.checkedFiles, 1, 'a positional path lints only that file');
assert.equal(single.issues.length, 0);

const dirResult = json([tmpDir, '--format', 'json']);
assert.equal(dirResult.checkedFiles, 2, 'a positional directory works like --dir');

const unknownOption = run(['--bogus']);
assert.equal(unknownOption.status, 2);
assert.match(unknownOption.stderr, /unknown lint option --bogus/);

const missingPath = run(['missing.org']);
assert.equal(missingPath.status, 2);
assert.match(missingPath.stderr, /lint path not found: missing\.org/);

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('lint CLI argument tests: ok');
