// One-line hub update notices: the journal, one cursor per terminal, and every surface that prints them.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { collectHubChangeEvents, fanOutHubChange, onLifecycleEvent, safeLocalPull } from '../lib/hub-fanout.mjs';
import { pullHubRules } from '../lib/hub.mjs';
import { collectTerminalNotices, noticesDir, oneLine, publishHubNotices, readHubNotices } from '../lib/hub-notices.mjs';
import { handleRpc } from '../lib/mcp.mjs';
import { GitHubClient } from '../lib/transports/github-repo.mjs';
import { HUB_NAME, HUB_REMOTE, HUB_REPO, TESTING_RULE, hubFiles, makeSandbox, makeSubscriberCheckout, startMockGitHub } from './helpers/mock-github.mjs';

const CLI = fileURLToPath(new URL('../scripts/rulebook.mjs', import.meta.url));
const HOOK = fileURLToPath(new URL('../scripts/hook.mjs', import.meta.url));
const NEW_TESTING_RULE = TESTING_RULE.replace('every bug fix.', 'every bug fix and every new feature.');

async function makeWorld(t, subscribers = ['acme/app-one']) {
  const github = await startMockGitHub();
  t.after(() => github.stop());
  const sandbox = makeSandbox(github);
  t.after(() => fs.rmSync(sandbox.base, { recursive: true, force: true }));
  await github.seed({ [HUB_REPO]: { files: hubFiles({ subscribers }) } });
  const roots = {};
  const seeds = {};
  for (const repo of subscribers) {
    const checkout = makeSubscriberCheckout(sandbox, repo);
    roots[repo] = checkout.root;
    seeds[repo] = { files: checkout.files };
  }
  await github.seed(seeds);
  const deliver = (options = {}) => {
    const { events } = collectHubChangeEvents({ hubNames: [HUB_NAME], remote: HUB_REMOTE, origin: 'test', env: sandbox.env });
    return fanOutHubChange(events, {
      env: sandbox.env,
      client: new GitHubClient({ env: sandbox.env, mutationDelayMs: 0 }),
      settings: { localPull: 'off' },
      ...options,
    });
  };
  return { github, sandbox, env: sandbox.env, roots, deliver };
}

const notice = (repoRoot, text, kind = 'committed') => ({ kind, repoRoot, repo: 'acme/app-one', hub: HUB_NAME, revision: 'abc1234', text });
const lines = (request) => collectTerminalNotices(request).lines;

test('a notice is one line, kept in a journal, and shown once to each terminal that was already open', async (t) => {
  const { env, roots, sandbox } = await makeWorld(t);
  const root = roots['acme/app-one'];
  const other = path.join(sandbox.base, 'other-repo');
  fs.mkdirSync(path.join(other, '.rules'), { recursive: true });

  assert.equal(oneLine('rulebook:  two\n lines\tand   spaces '), 'rulebook: two lines and spaces');
  assert.ok(oneLine('x'.repeat(500)).length <= 240);

  // The first look sets a terminal's starting point: it does not replay old news.
  publishHubNotices([notice(root, 'rulebook: before any terminal opened')], env);
  assert.deepEqual(lines({ repoRoot: root, terminalId: 'a', env }), []);
  assert.deepEqual(lines({ repoRoot: root, terminalId: 'b', env }), []);
  assert.deepEqual(lines({ repoRoot: root, terminalId: 'a', channel: 'model', env }), []);

  publishHubNotices([notice(root, 'rulebook: 1 rule file updated from team-hub · committed to main abc1234'), notice(other, 'rulebook: for another repository')], env);

  const expected = ['rulebook: 1 rule file updated from team-hub · committed to main abc1234'];
  assert.deepEqual(lines({ repoRoot: root, terminalId: 'a', env }), expected);
  assert.deepEqual(lines({ repoRoot: root, terminalId: 'a', env }), [], 'shown once');
  assert.deepEqual(lines({ repoRoot: root, terminalId: 'b', env }), expected, 'every open terminal shows it');
  assert.deepEqual(lines({ repoRoot: root, terminalId: 'a', channel: 'model', env }), expected, 'the model is told separately from the person');
  assert.deepEqual(lines({ repoRoot: other, terminalId: 'a', env }), [], 'a first look in another repository starts there');
  assert.deepEqual(lines({ repoRoot: null, terminalId: 'a', env }), []);

  // A terminal that opens later starts from now.
  assert.deepEqual(lines({ repoRoot: root, terminalId: 'late', env }), []);
  assert.equal(readHubNotices({ repoRoot: root, env }).length, 2);

  // The same news published twice is written once; two notices in one millisecond are both shown.
  const again = notice(root, 'rulebook: 1 rule file updated from team-hub · committed to main abc1234');
  assert.deepEqual(publishHubNotices([again], env), []);
  const burst = publishHubNotices([notice(root, 'rulebook: first of two')], env, 1);
  assert.deepEqual(lines({ repoRoot: root, terminalId: 'a', env }), ['rulebook: first of two']);
  assert.equal(publishHubNotices([notice(root, 'rulebook: second of two')], env, 1)[0].atMs, burst[0].atMs, 'journal time never runs backwards');
  assert.deepEqual(lines({ repoRoot: root, terminalId: 'a', env }), ['rulebook: second of two']);
});

test('when nothing changed, a look costs no file write and prints nothing', async (t) => {
  const { env, roots } = await makeWorld(t);
  const root = roots['acme/app-one'];
  assert.deepEqual(lines({ repoRoot: root, terminalId: 'a', env }), []);
  const cursor = fs.readdirSync(path.join(noticesDir(env), 'terminals')).map((name) => path.join(noticesDir(env), 'terminals', name))[0];
  const before = fs.statSync(cursor);
  for (let i = 0; i < 5; i += 1) assert.deepEqual(lines({ repoRoot: root, terminalId: 'a', env }), []);
  const after = fs.statSync(cursor);
  assert.equal(after.ino, before.ino, 'the cursor file is not rewritten');
  assert.equal(fs.readFileSync(cursor, 'utf8').includes('"cursorMs"'), true);

  // A notice that arrives later is still found.
  publishHubNotices([notice(root, 'rulebook: later news')], env);
  assert.deepEqual(lines({ repoRoot: root, terminalId: 'a', env }), ['rulebook: later news']);
});

test('a terminal is told when the rule files in its checkout change', async (t) => {
  const { github, env, roots } = await makeWorld(t);
  const root = roots['acme/app-one'];
  assert.deepEqual(lines({ repoRoot: root, terminalId: 'a', env }), []);

  await github.commit(HUB_REPO, { files: { 'rules/global/testing.md': NEW_TESTING_RULE } });
  const pulled = pullHubRules({ repoRoot: root, scope: 'project', fetch: true, env });
  assert.equal(pulled.ok, true);
  assert.deepEqual(lines({ repoRoot: root, terminalId: 'a', env }), ['rulebook: rules updated here · 1 changed from team-hub · global/testing.md']);
  assert.deepEqual(lines({ repoRoot: root, terminalId: 'a', env }), []);
});

test('after a delivery, every surface prints the same line: command line, hooks, and the MCP server', async (t) => {
  const { github, env, roots, deliver } = await makeWorld(t);
  const root = roots['acme/app-one'];
  const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8' });
  const hook = (event, harness, sessionId) =>
    spawnSync(process.execPath, [HOOK, event, '--harness', harness], {
      env,
      cwd: root,
      encoding: 'utf8',
      input: JSON.stringify({ session_id: sessionId, cwd: root, tool_name: 'Bash', tool_input: { command: 'ls' } }),
    });
  const mcp = async (name, args) => {
    const res = await handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, { defaultCwd: root, env });
    return JSON.parse(res.result.content[0].text);
  };

  // Every surface looks once before the change.
  assert.equal(cli('hub', 'notices', '--repo', root, '--terminal', 'shell').stdout, '');
  hook('session-start', 'claude', 'claude-1');
  hook('session-start', 'antigravity', 'agy-1');
  assert.deepEqual((await mcp('hub_notices', { repo_path: root, channel: 'user' })).lines, []);
  assert.equal('hubNotices' in (await mcp('rules_status', { repo_path: root })), false);

  await github.commit(HUB_REPO, { files: { 'rules/global/testing.md': NEW_TESTING_RULE } });
  const run = await deliver();
  assert.deepEqual(run.counts, { committed: 1 });
  const short = run.results[0].commit.slice(0, 7);
  const line = `rulebook: 1 rule file updated from team-hub · committed to main ${short} · run git pull here`;

  // Command line: plain text, and JSON on request.
  assert.equal(cli('hub', 'notices', '--repo', root, '--terminal', 'shell').stdout, `${line}\n`);
  assert.equal(cli('hub', 'notices', '--repo', root, '--terminal', 'shell').stdout, '');
  assert.deepEqual(JSON.parse(cli('hub', 'notices', '--repo', root, '--terminal', 'shell-json', '--json').stdout).lines, []);

  // Claude Code command hook: systemMessage for the person, additionalContext for the model.
  const claude = JSON.parse(hook('post-tool', 'claude', 'claude-1').stdout);
  assert.equal(claude.systemMessage, line);
  assert.equal(claude.hookSpecificOutput.hookEventName, 'PostToolUse');
  assert.equal(claude.hookSpecificOutput.additionalContext, line);
  assert.equal(hook('post-tool', 'claude', 'claude-1').stdout, '');

  // Antigravity command hook: the line itself.
  assert.equal(hook('post-tool', 'antigravity', 'agy-1').stdout, `${line}\n`);

  // MCP: the tool the Claude Code mod polls, then any other tool result for harnesses without hooks.
  assert.deepEqual((await mcp('hub_notices', { repo_path: root, channel: 'user' })).lines, [line]);
  assert.deepEqual((await mcp('rules_status', { repo_path: root })).hubNotices, [line]);
  assert.equal('hubNotices' in (await mcp('rules_status', { repo_path: root })), false);

  // Switched off, a hook prints nothing.
  publishHubNotices([notice(root, 'rulebook: more news')], env);
  const quiet = spawnSync(process.execPath, [HOOK, 'post-tool', '--harness', 'antigravity'], {
    env: { ...env, RULEBOOK_NO_HUB_NOTICES: '1' },
    cwd: root,
    encoding: 'utf8',
    input: JSON.stringify({ session_id: 'agy-1', cwd: root, tool_name: 'Bash', tool_input: { command: 'ls' } }),
  });
  assert.equal(quiet.stdout, '');
});

test('a pull request that waits says why, and a lifecycle event never starts a remote check when that is off', async (t) => {
  const { github, env, roots, deliver } = await makeWorld(t, ['acme/app-one', 'acme/app-two']);
  await github.configure('acme/app-one', { protection: 'checks-required', autoMergeAllowed: true });
  await github.configure('acme/app-two', { protection: 'checks-required' });
  for (const root of Object.values(roots)) assert.deepEqual(lines({ repoRoot: root, terminalId: 'a', env }), []);

  await github.commit(HUB_REPO, { files: { 'rules/global/testing.md': NEW_TESTING_RULE } });
  await deliver();
  const one = onLifecycleEvent({ point: 'test', repoRoot: roots['acme/app-one'], terminalId: 'a', env });
  assert.deepEqual(one.lines, ['rulebook: 1 rule file from team-hub waiting · PR #1 merges itself when checks pass']);
  assert.deepEqual(one.refresh, { started: false, reason: 'RULEBOOK_HUB_FANOUT=off' });
  assert.deepEqual(lines({ repoRoot: roots['acme/app-two'], terminalId: 'a', env }), [
    'rulebook: 1 rule file from team-hub waiting · PR #1 needs a person: https://github.com/acme/app-two/pull/1',
  ]);

  // Told once, even when the same delivery runs again.
  await deliver();
  assert.deepEqual(lines({ repoRoot: roots['acme/app-one'], terminalId: 'a', env }), []);
});

test('a clean checkout on the default branch is fast-forwarded; work in progress is never touched', async (t) => {
  const { sandbox, env } = await makeWorld(t, []);
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const origin = path.join(sandbox.base, 'origin.git');
  const upstream = path.join(sandbox.base, 'upstream');
  const local = path.join(sandbox.base, 'local');
  execFileSync('git', ['init', '--bare', '-b', 'main', origin], { env, stdio: 'ignore' });
  execFileSync('git', ['clone', '--quiet', origin, upstream], { env, stdio: 'ignore' });
  fs.writeFileSync(path.join(upstream, 'AGENTS.md'), 'v1\n');
  git(upstream, 'add', '.');
  git(upstream, 'commit', '--quiet', '-m', 'v1');
  git(upstream, 'push', '--quiet', 'origin', 'HEAD:main');
  execFileSync('git', ['clone', '--quiet', origin, local], { env, stdio: 'ignore' });

  const push = (text) => {
    fs.writeFileSync(path.join(upstream, 'AGENTS.md'), text);
    git(upstream, 'commit', '--quiet', '-am', text.trim());
    git(upstream, 'push', '--quiet', 'origin', 'HEAD:main');
  };

  push('v2\n');
  assert.deepEqual(safeLocalPull(local, 'main', env), { root: local, pulled: true, reason: '' });
  assert.equal(fs.readFileSync(path.join(local, 'AGENTS.md'), 'utf8'), 'v2\n');

  push('v3\n');
  fs.writeFileSync(path.join(local, 'notes.txt'), 'work in progress\n');
  assert.equal(safeLocalPull(local, 'main', env).reason, 'uncommitted changes');
  fs.rmSync(path.join(local, 'notes.txt'));
  git(local, 'checkout', '--quiet', '-b', 'feat/thing');
  assert.equal(safeLocalPull(local, 'main', env).reason, 'on branch feat/thing');
  assert.equal(fs.readFileSync(path.join(local, 'AGENTS.md'), 'utf8'), 'v2\n', 'the feature branch is left alone');
  assert.equal(safeLocalPull(sandbox.base, 'main', env).reason, 'not a git checkout');
});
