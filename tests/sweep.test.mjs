// Bug sweep: CLI settings, version, and other fixes found by reading the code.   node --test tests/sweep.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { VERSION, loadConfig } from '../scripts/lib.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const AJ = path.join(ROOT, 'scripts', 'aj.mjs');
const tmp = (p = 'aj-sweep-') => fs.mkdtempSync(path.join(os.tmpdir(), p));
const aj = (cwd, args, env = {}) => spawnSync(process.execPath, [AJ, ...args], {
  cwd, encoding: 'utf8', env: { ...process.env, CLAUDECODE: '', ...env },
});

/** A stand-in judge CLI: a node script that prints whatever `body` returns. POSIX only (needs a shebang). */
export function fakeBin(dir, name, body) {
  const f = path.join(dir, name);
  fs.writeFileSync(f, `#!${process.execPath}\n${body}\n`);
  fs.chmodSync(f, 0o755);
  return f;
}
const posix = process.platform !== 'win32';
const PASS_VERDICT = { claims: [], checked: 0, verdict: 'PASS', summary: 'nothing to check' };

test('VERSION matches SKILL.md and plugin.json', () => {
  const skill = fs.readFileSync(path.join(ROOT, 'SKILL.md'), 'utf8').match(/version:\s*"([\d.]+)"/)[1];
  const plugin = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).version;
  assert.equal(VERSION, skill);
  assert.equal(VERSION, plugin);
});

test('set takes on/off for every yes/no key, not only web', () => {
  const dir = tmp();
  for (const [k, v] of [['soft-notes', 'off'], ['url-repair', 'false'], ['judge-progress', 'no'], ['web', 'off']]) {
    const r = aj(dir, ['set', k, v]);
    assert.equal(r.status, 0, `${k}: ${r.stderr}`);
  }
  const cfg = loadConfig(dir);
  assert.equal(cfg.soft_notes, false);
  assert.equal(cfg.url_repair, false);
  assert.equal(cfg.judge_progress, false);
  assert.equal(cfg.web, false);
  assert.equal(aj(dir, ['set', 'soft-notes', 'maybe']).status, 1);
  assert.equal(aj(dir, ['set', 'soft-min-confidence', '0.6']).status, 0);
  assert.equal(loadConfig(dir).soft_min_confidence, 0.6);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a bad number never reaches the config (NaN would be saved as null and stop all judging)', () => {
  const dir = tmp();
  assert.equal(aj(dir, ['set', 'max-interrupts', 'abc']).status, 1);
  assert.equal(aj(dir, ['set', 'max-interrupts', '-1']).status, 1);
  assert.equal(aj(dir, ['on', '--platform', 'codex', '--runner', 'codex', '--max-interrupts', 'two'], { ASSUMPTION_JUDGE_CODEX: '/nonexistent' }).status, 1);
  assert.equal(loadConfig(dir).max_interrupts, 2);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('check validates the model against the runner it will use, not the saved one', { skip: !posix }, () => {
  const dir = tmp();
  const agy = fakeBin(dir, 'agy', `process.stdout.write(JSON.stringify({ status: 'SUCCESS', structured_output: ${JSON.stringify(PASS_VERDICT)} }));`);
  fs.writeFileSync(path.join(dir, 'r.txt'), 'The server listens on port 9090.');
  const r = aj(dir, ['check', '--runner', 'agy', '--model', 'gemini-3-flash', '--reply-file', 'r.txt'], { ASSUMPTION_JUDGE_AGY: agy });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /PASS/);
  fs.rmSync(dir, { recursive: true, force: true });
});
