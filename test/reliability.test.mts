import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';

const entry = resolve('scripts/rulebook.mjs');
interface Fixture {
  root: string;
  run: (...args: string[]) => string;
  reject: (...args: string[]) => string;
}
function project(t: TestContext): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'rulebook-reliability-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '.git'));
  function execute(success: boolean, args: string[]): string {
    const result = spawnSync(process.execPath, [entry, ...args], {
      cwd: root, encoding: 'utf8', env: { HOME: root, PATH: process.env['PATH'], NODE_V8_COVERAGE: process.env['NODE_V8_COVERAGE'] },
    });
    assert.equal(result.status, success ? 0 : 1, result.stdout + result.stderr);
    return result.stdout + result.stderr;
  }
  return { root, run: (...args) => execute(true, args), reject: (...args) => execute(false, args) };
}

test('managed Copilot retirement preserves handwritten content', t => {
  const { root, run } = project(t);
  const file = join(root, '.github/copilot-instructions.md');
  mkdirSync(join(root, '.github'));
  const notes = 'Personal notes  \r\n';
  writeFileSync(file, notes);
  run('init', '--harnesses', 'codex,copilot', '--agents-md-mode', 'managed-section');
  run('remove', 'core');
  assert.equal(readFileSync(file, 'utf8'), notes);
});

test('managed blocks preserve suffix, indentation, and no-op manifest timestamps', t => {
  const { root, run } = project(t);
  run('init', '--agents-md-mode', 'managed-section');
  const file = join(root, 'AGENTS.md');
  const manifest = join(root, '.rules/.manifest.json');
  const timestamp = statSync(manifest).mtimeMs;
  const original = readFileSync(file, 'utf8') + '\n    indented notes\n';
  writeFileSync(file, original);
  run('sync');
  assert.equal(readFileSync(file, 'utf8'), original);
  assert.equal(statSync(manifest).mtimeMs, timestamp);
  run('sync', '--check');
});

test('Copilot-only content is absent from shared instructions', t => {
  const { root, run } = project(t);
  run('init', '--harnesses', 'codex,copilot');
  run('upsert', 'notes', '--mode', 'always', '--harness', 'copilot', '--body', 'Copilot exclusive');
  assert.match(readFileSync(join(root, '.github/copilot-instructions.md'), 'utf8'), /Copilot exclusive/);
  assert.doesNotMatch(readFileSync(join(root, 'AGENTS.md'), 'utf8'), /Copilot exclusive/);
});

test('invalid create and replacement preserve canonical state', t => {
  const { root, run, reject } = project(t);
  run('init');
  const core = join(root, '.rules/core.md');
  const original = readFileSync(core);
  const args = ['--mode', 'always', '--body', 'Example', '--id', 'duplicate'];
  run('upsert', 'one', ...args);
  assert.match(reject('upsert', 'two', ...args), /collides/);
  assert.equal(existsSync(join(root, '.rules/two.md')), false);
  assert.match(reject('upsert', 'core', ...args), /collides/);
  assert.deepEqual(readFileSync(core), original);
  run('sync', '--check');
});

test('Codex budget counts the longest chain, with overrides shadowing defaults', t => {
  const { root, run, reject } = project(t);
  run('init');
  for (const dir of ['a', 'b']) {
    mkdirSync(join(root, dir));
    writeFileSync(join(root, dir, 'AGENTS.md'), 'x'.repeat(17000));
  }
  run('audit');
  mkdirSync(join(root, 'a/c'));
  writeFileSync(join(root, 'a/c/AGENTS.md'), 'y'.repeat(17000));
  assert.match(reject('audit'), /codex_combined_agents_md_cap/);
  writeFileSync(join(root, 'a/AGENTS.override.md'), '');
  run('audit');
});

test('standalone sync rejects unknown flags before applying changes', t => {
  const { root, run } = project(t);
  run('init', '--embed-sync');
  const result = spawnSync(process.execPath, ['.rules/sync.mjs', '--pull'], { cwd: root, encoding: 'utf8' });
  assert.match(result.stderr, /hub sync/);
  assert.equal(result.status, 1);
});

test('partial shared targeting is rejected before modifying the original rule', t => {
  const { root, run, reject } = project(t);
  run('init');
  const file = join(root, '.rules/core.md');
  const original = readFileSync(file);
  assert.match(reject('upsert', 'core', '--mode', 'always', '--harness', 'codex', '--body', 'Private to Codex'), /shared by/);
  assert.deepEqual(readFileSync(file), original);
});

test('global conflicting edits do not modify rules or manifest', t => {
  const { root, run, reject } = project(t);
  run('init', '--global', '--harnesses', 'codex');
  const base = join(root, '.config/rulebook');
  const flags = ['--global', '--mode', 'always', '--id', 'duplicate', '--body', 'Examples'];
  run('upsert', 'one', ...flags);
  const manifest = join(base, '.manifest.json');
  const timestamp = statSync(manifest).mtimeMs;
  assert.match(reject('upsert', 'two', ...flags), /collides/);
  assert.equal(existsSync(join(base, 'rules/two.md')), false);
  run('sync', '--global');
  assert.equal(statSync(manifest).mtimeMs, timestamp);
});

test('rejected removal preserves source when another projection conflicts', t => {
  const { root, run, reject } = project(t);
  run('init');
  const file = join(root, '.rules/core.md');
  const original = readFileSync(file);
  writeFileSync(join(root, '.rules/bad.md'), '---\nmode: invalid\n---\nOops');
  assert.match(reject('remove', 'core'), /mode/);
  assert.deepEqual(readFileSync(file), original);
});

test('ambiguous managed markers stop synchronization without edits', t => {
  const { root, run, reject } = project(t);
  run('init', '--agents-md-mode', 'managed-section');
  const file = join(root, 'AGENTS.md');
  const original = readFileSync(file, 'utf8') + '<!-- rulebook:end -->\n';
  writeFileSync(file, original);
  assert.match(reject('sync'), /Ambiguous Rulebook/);
  assert.equal(readFileSync(file, 'utf8'), original);
});

test('read-only simulation and impact use local snapshots without syncing', t => {
  const { root, run, reject } = project(t);
  run('init');
  const manifest = join(root, '.rules/.manifest.json');
  const timestamp = statSync(manifest).mtimeMs;
  assert.match(run('simulate', '--harness', 'codex', '--file', 'source.ts'), /"relevance": "included"/);
  assert.match(run('impact', '--hub', 'unsubscribed'), /"workspaces": \[\]/);
  assert.match(reject('impact'), /Specify --hub/);
  assert.match(reject('simulate'), /exactly one/);
  assert.match(reject('simulate', '--harness', 'invalid'), /not enabled/);
  assert.equal(statSync(manifest).mtimeMs, timestamp);
});

test('lifecycle metadata survives edits and offline checks enforce relationships', t => {
  const { root, run, reject } = project(t);
  run('init', '--embed-sync');
  const args = ['--mode', 'always', '--body', 'Managed rule'];
  run('upsert', 'feature', ...args, '--owner', 'Team', '--requires', 'core', '--review-after', '2020-01-01');
  run('upsert', 'feature', ...args);
  const file = join(root, '.rules/feature.md');
  assert.match(readFileSync(file, 'utf8'), /owner: Team/);
  assert.match(run('audit'), /review due/);
  assert.match(reject('remove', 'core'), /missing required rule/);
  assert.match(reject('upsert', 'core', ...args, '--requires', 'feature'), /cyclic requires/);
  assert.match(reject('upsert', 'bad', ...args, '--status', 'unknown'), /invalid status/);
  writeFileSync(file, '---\nmode: always\nrequires: [missing]\n---\nExample');
  const offline = spawnSync(process.execPath, ['.rules/sync.mjs', '--check'], { cwd: root, encoding: 'utf8' });
  assert.equal(offline.status, 1);
  assert.match(offline.stderr, /missing required rule/);
});

test('a late filesystem failure reverts the canonical file and earlier projections', t => {
  const { root, run, reject } = project(t);
  run('init', '--harnesses', 'claude,antigravity,codex');
  const manifest = join(root, '.rules/.manifest.json');
  const original = readFileSync(manifest);
  const instructions = readFileSync(join(root, 'AGENTS.md'));
  const blocked = join(root, '.claude/rules');
  mkdirSync(join(root, '.claude'), { recursive: true });
  writeFileSync(blocked, 'handwritten');
  assert.match(reject('upsert', 'sample', '--mode', 'glob', '--path', '*.ts', '--body', 'Example'), /EEXIST|ENOTDIR/);
  assert.equal(existsSync(join(root, '.rules/sample.md')), false);
  assert.equal(existsSync(join(root, '.agents/rules/sample.md')), false);
  assert.deepEqual(readFileSync(join(root, 'AGENTS.md')), instructions);
  assert.deepEqual(readFileSync(manifest), original);
  assert.equal(readFileSync(blocked, 'utf8'), 'handwritten');
});
