import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const root = join(import.meta.dirname, '..');
const helper = join(root, 'scripts/check-lifecycle.mts');

test('Forge checks staged metadata independently of working files and validates the vendor tree', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'rulebook-forge-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '--quiet');
  cpSync(join(root, '.forge'), join(cwd, '.forge'), { recursive: true });
  mkdirSync(join(cwd, '.claude-plugin'));
  writeFileSync(join(cwd, '.claude-plugin/plugin.json'), '{"name":"rulebook","version":"1.0.0"}');
  writeFileSync(join(cwd, 'vendor.json'), '{"output":[".claude-plugin"]}');
  const lock = join(cwd, 'package-lock.json');
  writeFileSync(lock, '{"lockfileVersion":3,"version":"1.0.0","packages":{"":{"version":"1.0.0"}}}');
  git('add', '.');
  const tree = git('write-tree');

  writeFileSync(lock, '{"version":"1.0.1"}');
  execFileSync(process.execPath, [helper], { cwd });
  git('add', 'package-lock.json');
  const mismatch = spawnSync(process.execPath, [helper], { cwd, encoding: 'utf8' });
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stderr, /Version mismatch.*package-lock.json/);

  execFileSync(process.execPath, [helper, '--pre-push'], {
    cwd, input: `refs/heads/main ${tree} refs/heads/main ${'0'.repeat(40)}\n`,
  });
});
