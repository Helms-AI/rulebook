// Hub change fan-out, against an in-memory GitHub. Hub sources stay at the default (streaming only).

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { collectHubChangeEvents, fanOutHubChange, maybeStartPendingRefresh, readFanoutRuns, runPendingRefresh } from '../lib/hub-fanout.mjs';
import { acquireRefreshLease, collectTerminalNotices, readPendingCheckState } from '../lib/hub-notices.mjs';
import { buildHubFanoutWorkflow } from '../lib/hub-workflow.mjs';
import { GitHubClient } from '../lib/transports/github-repo.mjs';
import {
  HUB_NAME,
  HUB_REMOTE,
  HUB_REPO,
  TESTING_RULE,
  hubFiles,
  makeSandbox,
  makeSubscriberCheckout,
  startMockGitHub,
} from './helpers/mock-github.mjs';

const CLI = fileURLToPath(new URL('../scripts/rulebook.mjs', import.meta.url));
const NEW_TESTING_RULE = TESTING_RULE.replace('every bug fix.', 'every bug fix and every new feature.');
const HUB_RULE_FILE = `.rules/hub/${HUB_NAME}/global/testing.md`;

/**
 * A mock GitHub holding one hub and its subscriber repositories, each seeded from a real
 * Rulebook checkout that is already in sync with the hub.
 */
async function makeWorld(t, { subscribers, hub = {}, repoOptions = {} }) {
  const github = await startMockGitHub();
  t.after(() => github.stop());
  const sandbox = makeSandbox(github);
  t.after(() => fs.rmSync(sandbox.base, { recursive: true, force: true }));
  await github.seed({ [HUB_REPO]: { files: hubFiles({ subscribers, ...hub }) } });
  const checkouts = {};
  const seeds = {};
  for (const repo of subscribers) {
    const options = repoOptions[repo] ?? {};
    checkouts[repo] = makeSubscriberCheckout(sandbox, repo, { extraFiles: options.extraFiles });
    const files = options.filterFiles ? Object.fromEntries(Object.entries(checkouts[repo].files).filter(([rel]) => options.filterFiles(rel))) : checkouts[repo].files;
    seeds[repo] = { files, ...(options.repo ?? {}) };
  }
  await github.seed(seeds);
  const deliver = (options = {}) => {
    const { events, errors } = collectHubChangeEvents({ hubNames: [HUB_NAME], remote: HUB_REMOTE, origin: 'test', env: sandbox.env });
    assert.deepEqual(errors, []);
    return fanOutHubChange(events, {
      env: sandbox.env,
      client: new GitHubClient({ env: sandbox.env, mutationDelayMs: 0 }),
      settings: { localPull: 'off' },
      ...options,
    });
  };
  return { github, sandbox, env: sandbox.env, checkouts, deliver };
}

const statusOf = (run, repo) => run.results.find((result) => result.repo === repo)?.status;
const writes = (state) => state.requests.filter((request) => request.method !== 'GET' && request.path !== '/graphql');

test('a hub rule change is committed to the default branch of every subscriber, once', async (t) => {
  const { github, deliver } = await makeWorld(t, { subscribers: ['acme/app-one', 'acme/app-two'] });

  // Nothing has changed yet: no repository is touched.
  const before = await deliver();
  assert.equal(before.ok, true, JSON.stringify(before, null, 2));
  assert.deepEqual(before.counts, { unchanged: 2 });

  await github.commit(HUB_REPO, { files: { 'rules/global/testing.md': NEW_TESTING_RULE }, message: 'tighten the testing rule' });
  await github.resetRequests();
  const run = await deliver();
  assert.equal(run.ok, true, JSON.stringify(run, null, 2));
  assert.deepEqual(run.counts, { committed: 2 });

  const state = await github.state();
  for (const repo of ['acme/app-one', 'acme/app-two']) {
    const { files, headMessage, pulls } = state.repos[repo];
    assert.match(headMessage, /^chore\(rules\): sync team-hub rule updates/);
    assert.equal(files[HUB_RULE_FILE], NEW_TESTING_RULE);
    assert.match(files['AGENTS.md'], /every new feature/);
    assert.match(files['.rules/hub-lock.json'], /"sha256"/);
    assert.deepEqual(pulls, []);
    const result = run.results.find((item) => item.repo === repo);
    assert.deepEqual(result.ruleFiles, [`hub/${HUB_NAME}/global/testing.md`]);
    assert.ok(result.files.includes(HUB_RULE_FILE));
    assert.ok(result.files.includes('AGENTS.md'));
    assert.equal(result.commit, state.repos[repo].head);
  }

  // A second run finds every repository current and writes nothing.
  await github.resetRequests();
  const again = await deliver();
  assert.deepEqual(again.counts, { unchanged: 2 });
  const after = await github.state();
  assert.deepEqual(writes(after), []);
  assert.equal(after.requests.some((request) => request.path.includes('/app-one/tarball/')), false);
});

test('a hub commit that changes none of a repository\'s files leaves that repository alone', async (t) => {
  const { github, deliver } = await makeWorld(t, { subscribers: ['acme/app-one'] });

  // A new rule that no pack lists: the hub moved, the subscriber's files did not.
  await github.commit(HUB_REPO, {
    files: { 'rules/stacks/unlisted.md': '---\ndescription: "Not in any pack"\nmode: always\n---\n\nUnused.\n' },
    message: 'add a rule nobody subscribes to',
  });
  await github.resetRequests();
  const run = await deliver();
  assert.deepEqual(run.counts, { unchanged: 1 });

  const state = await github.state();
  assert.deepEqual(writes(state), []);
  assert.equal(state.requests.some((request) => request.path.includes('/app-one/tarball/')), false);
  assert.equal(state.repos['acme/app-one'].commitCount, 1);
});

test('a protected default branch gets a pull request that is merged at once', async (t) => {
  const { github, deliver } = await makeWorld(t, {
    subscribers: ['acme/app-one'],
    repoOptions: { 'acme/app-one': { repo: { protection: 'pr-required' } } },
  });
  await github.commit(HUB_REPO, { files: { 'rules/global/testing.md': NEW_TESTING_RULE } });
  const run = await deliver();
  assert.equal(run.ok, true, JSON.stringify(run, null, 2));
  assert.equal(statusOf(run, 'acme/app-one'), 'pr-merged');

  const repo = (await github.state()).repos['acme/app-one'];
  assert.equal(repo.files[HUB_RULE_FILE], NEW_TESTING_RULE);
  assert.equal(repo.pulls.length, 1);
  assert.equal(repo.pulls[0].merged, true);
  assert.equal('rulebook/hub-sync' in repo.branches, false, 'the delivery branch is removed after the merge');
});

test('when checks must pass first, the pull request is set to merge by itself and is not rebuilt on a rerun', async (t) => {
  const { github, deliver } = await makeWorld(t, {
    subscribers: ['acme/app-one', 'acme/app-two'],
    repoOptions: {
      'acme/app-one': { repo: { protection: 'checks-required', autoMergeAllowed: true } },
      'acme/app-two': { repo: { protection: 'checks-required', autoMergeAllowed: false } },
    },
  });
  await github.commit(HUB_REPO, { files: { 'rules/global/testing.md': NEW_TESTING_RULE } });
  const run = await deliver();
  assert.equal(run.ok, true, JSON.stringify(run, null, 2));
  assert.equal(statusOf(run, 'acme/app-one'), 'pr-auto-merge');
  assert.equal(statusOf(run, 'acme/app-two'), 'pr-open');

  const first = await github.state();
  const one = first.repos['acme/app-one'];
  assert.equal(one.pulls[0].autoMerge, 'SQUASH');
  assert.equal(one.pulls[0].state, 'open');
  assert.match(one.pulls[0].title, /^chore\(rules\): sync team-hub/);
  assert.notEqual(one.files[HUB_RULE_FILE], NEW_TESTING_RULE, 'the default branch waits for the checks');
  assert.equal(first.repos['acme/app-two'].pulls[0].autoMerge, null);

  // Same hub state again: one pull request, the same branch head, so its checks are not restarted.
  const again = await deliver();
  assert.equal(statusOf(again, 'acme/app-one'), 'pr-auto-merge');
  const second = await github.state();
  assert.equal(second.repos['acme/app-one'].pulls.length, 1);
  assert.equal(second.repos['acme/app-one'].branches['rulebook/hub-sync'], one.branches['rulebook/hub-sync']);
});

test('delivery modes: pr leaves a pull request, notify writes nothing, a repository can switch delivery off', async (t) => {
  const { github, deliver, checkouts } = await makeWorld(t, { subscribers: ['acme/app-one', 'acme/app-two'] });
  await github.commit(HUB_REPO, { files: { 'rules/global/testing.md': NEW_TESTING_RULE } });

  await github.resetRequests();
  const dry = await deliver({ dryRun: true });
  assert.deepEqual(dry.counts, { 'would-update': 2 });
  const notified = await deliver({ delivery: 'notify' });
  assert.deepEqual(notified.counts, { notified: 2 });
  assert.deepEqual(writes(await github.state()), []);

  // app-two opts out in its own committed config.
  const config = JSON.parse(checkouts['acme/app-two'].files['.rules/config.json']);
  await github.commit('acme/app-two', {
    files: { '.rules/config.json': `${JSON.stringify({ ...config, hubSync: { delivery: 'off' } }, null, 2)}\n` },
  });
  const run = await deliver({ delivery: null, settings: { localPull: 'off', onChange: 'pr' } });
  assert.equal(statusOf(run, 'acme/app-one'), 'pr-open');
  assert.equal(statusOf(run, 'acme/app-two'), 'skipped');
  const state = await github.state();
  assert.equal(state.repos['acme/app-one'].pulls[0].state, 'open');
  assert.equal(state.repos['acme/app-two'].pulls.length, 0);
});

test('a default branch that moves during delivery is read again and the update lands on top', async (t) => {
  const { github, deliver } = await makeWorld(t, { subscribers: ['acme/app-one'] });
  await github.commit(HUB_REPO, { files: { 'rules/global/testing.md': NEW_TESTING_RULE } });
  await github.race('acme/app-one', { 'src/other.txt': 'pushed by someone else\n' });
  const run = await deliver();
  assert.equal(statusOf(run, 'acme/app-one'), 'committed', JSON.stringify(run, null, 2));
  const repo = (await github.state()).repos['acme/app-one'];
  assert.equal(repo.files['src/other.txt'], 'pushed by someone else\n');
  assert.equal(repo.files[HUB_RULE_FILE], NEW_TESTING_RULE);
});

test('repositories that cannot or should not be written are skipped with a reason', async (t) => {
  const { github, deliver } = await makeWorld(t, {
    subscribers: ['acme/archived', 'acme/read-only', 'acme/plain', 'acme/missing'].slice(0, 2),
    repoOptions: {
      'acme/archived': { repo: { archived: true } },
      'acme/read-only': { repo: { permission: 'READ' } },
    },
  });
  await github.seed({ 'acme/plain': { files: { 'README.md': '# no rulebook here\n' } } });
  await github.commit(HUB_REPO, { files: { 'rules/global/testing.md': NEW_TESTING_RULE } });
  await github.resetRequests();
  const run = await deliver({ repos: ['acme/plain', 'acme/missing'] });
  assert.equal(run.ok, true);
  const reason = (repo) => run.results.find((result) => result.repo === repo)?.reason ?? '';
  assert.match(reason('acme/archived'), /archived/);
  assert.match(reason('acme/read-only'), /cannot write/);
  assert.match(reason('acme/plain'), /no \.rules\/config\.json/);
  assert.match(reason('acme/missing'), /Could not resolve|not found/i);
  assert.deepEqual(run.counts, { skipped: 4 });
  assert.deepEqual(writes(await github.state()), []);
});

test('files the repository ignores are not committed, and file modes are kept', async (t) => {
  const goRule = '---\ndescription: "Go style"\nmode: glob\npaths:\n  - "**/*.go"\n---\n\nRun gofmt.\n';
  const ignoresClaude = (rel) => !rel.startsWith('.claude/');
  const { github, deliver } = await makeWorld(t, {
    subscribers: ['acme/app-one', 'acme/app-two'],
    repoOptions: {
      'acme/app-one': { repo: { modes: { '.rules/sync.mjs': '100755' } } },
      'acme/app-two': { extraFiles: { '.gitignore': '.claude/\n' }, filterFiles: ignoresClaude },
    },
  });
  await github.commit(HUB_REPO, { files: hubFiles({ subscribers: ['acme/app-one', 'acme/app-two'], extraRules: { 'stacks/go.md': goRule } }) });
  const run = await deliver();
  assert.deepEqual(run.counts, { committed: 2 }, JSON.stringify(run, null, 2));

  const state = await github.state();
  const one = Object.keys(state.repos['acme/app-one'].files);
  const two = Object.keys(state.repos['acme/app-two'].files);
  assert.ok(one.some((rel) => rel.startsWith('.claude/rules/') && rel.includes('go')), 'the new projection is committed where it is tracked');
  assert.equal(two.some((rel) => rel.startsWith('.claude/')), false, 'ignored projections stay out of the commit');
  assert.ok(two.includes(`.rules/hub/${HUB_NAME}/stacks/go.md`));
  if ('.rules/sync.mjs' in state.repos['acme/app-one'].files) {
    assert.equal(state.repos['acme/app-one'].modes['.rules/sync.mjs'], '100755');
  }
});

test('delivery stops at the GitHub rate limit and says until when', async (t) => {
  const { github, deliver, env } = await makeWorld(t, { subscribers: ['acme/app-one', 'acme/app-two'] });
  await github.commit(HUB_REPO, { files: { 'rules/global/testing.md': NEW_TESTING_RULE } });

  // Enough budget to read the hub and the repositories, then GitHub refuses.
  const { events } = collectHubChangeEvents({ hubNames: [HUB_NAME], remote: HUB_REMOTE, origin: 'test', env });
  await github.rate({ exhaustAfter: 1 });
  const run = await fanOutHubChange(events, { env, client: new GitHubClient({ env, mutationDelayMs: 0 }), settings: { localPull: 'off' } });
  assert.equal(run.ok, false);
  assert.match(run.error, /rate limit/i);
  assert.equal(run.results.every((result) => result.status === 'skipped' || result.status === 'failed'), true, JSON.stringify(run.results));
  assert.deepEqual(writes(await github.state()), []);

  // The reserve is respected too: a nearly empty window is not spent on delivery.
  await github.rate({ exhaustAfter: -1, remaining: 50 });
  const low = await fanOutHubChange(events, { env, client: new GitHubClient({ env, mutationDelayMs: 0 }), settings: { localPull: 'off', rateLimitReserve: 200 } });
  assert.equal(low.ok, false);
  assert.match(low.error, /rate limit/i);
  assert.deepEqual(writes(await github.state()), []);
});

test('a hub change made elsewhere is found by one conditional request, and delivered once', async (t) => {
  const { github, env } = await makeWorld(t, { subscribers: ['acme/app-one'] });
  const client = () => new GitHubClient({ env, mutationDelayMs: 0 });
  const hubRequests = (state) => state.requests.filter((request) => request.path.startsWith(`/repos/${HUB_REPO}/`));

  // First check: learn the hub's head and confirm every subscriber is current.
  const first = await runPendingRefresh({ env, client: client() });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.deepEqual([first.hubsChecked, first.hubsChanged], [1, [HUB_NAME]]);
  assert.deepEqual(first.run.counts, { unchanged: 1 });

  // Nothing moved: one request that GitHub answers "not modified", which costs no rate limit.
  await github.resetRequests();
  const remainingBefore = (await github.state()).rate.remaining;
  const quiet = await runPendingRefresh({ env, client: client() });
  assert.deepEqual([quiet.ok, quiet.hubsChecked, quiet.hubsChanged, quiet.run], [true, 1, [], null]);
  const afterQuiet = await github.state();
  assert.deepEqual(afterQuiet.requests, [{ method: 'GET', path: `/repos/${HUB_REPO}/commits/HEAD` }]);
  assert.equal(afterQuiet.rate.remaining, remainingBefore);

  // Someone merges a rule change in the hub on GitHub. The next check delivers it.
  await github.commit(HUB_REPO, { files: { 'rules/global/testing.md': NEW_TESTING_RULE }, message: 'merged on github.com' });
  const moved = await runPendingRefresh({ env, client: client() });
  assert.equal(moved.ok, true, JSON.stringify(moved));
  assert.deepEqual(moved.hubsChanged, [HUB_NAME]);
  assert.deepEqual(moved.run.counts, { committed: 1 });
  assert.equal(moved.run.origin, 'lifecycle');
  assert.equal((await github.state()).repos['acme/app-one'].files[HUB_RULE_FILE], NEW_TESTING_RULE);

  // Delivered once: the following check is quiet again.
  await github.resetRequests();
  const settled = await runPendingRefresh({ env, client: client() });
  assert.deepEqual([settled.hubsChanged, settled.run], [[], null]);
  assert.equal(hubRequests(await github.state()).length, 1);
  assert.equal(readFanoutRuns({ limit: 10, env }).length, 2, 'only the runs that looked at repositories are recorded');
});

test('only one process checks at a time, and no check starts before it is due or during a rate-limit wait', async (t) => {
  const { github, env } = await makeWorld(t, { subscribers: ['acme/app-one'] });
  const background = { ...env, RULEBOOK_HUB_FANOUT: 'background' };
  let nowMs = Date.now();
  const later = (seconds) => (nowMs += seconds * 1000);

  // Another process holds the lease: this one does nothing and sends nothing.
  const lease = acquireRefreshLease(env);
  assert.equal(lease.acquired, true);
  await github.resetRequests();
  const blocked = await runPendingRefresh({ env, client: new GitHubClient({ env, mutationDelayMs: 0 }) });
  assert.match(blocked.reason, /another process is already checking/);
  assert.deepEqual((await github.state()).requests, []);
  lease.release();

  assert.deepEqual(maybeStartPendingRefresh({ env, nowMs: later(60) }), { started: false, reason: 'RULEBOOK_HUB_FANOUT=off' });

  // A check that hits the rate limit records the wait; nothing starts until it is over.
  await github.commit(HUB_REPO, { files: { 'rules/global/testing.md': NEW_TESTING_RULE } });
  await github.rate({ exhaustAfter: 1 });
  const limited = await runPendingRefresh({ env, client: new GitHubClient({ env, mutationDelayMs: 0 }), nowMs: later(60) });
  assert.equal(limited.ok, false);
  assert.match(limited.reason, /rate limit/i);
  const state = readPendingCheckState(env);
  assert.ok(state.rate.backoffUntilMs > Date.now());
  assert.equal(Object.values(state.hubs)[0].attempts, 1);
  assert.equal(Object.values(state.hubs)[0].processedRevision === Object.values(state.hubs)[0].revision, false);
  await github.resetRequests();
  assert.deepEqual(maybeStartPendingRefresh({ env: background, nowMs: later(600) }), { started: false, reason: 'waiting for the GitHub rate limit' });
  assert.deepEqual((await github.state()).requests, []);
});

test('the background check runs in its own process, once, however many sessions ask', async (t) => {
  const { github, env } = await makeWorld(t, { subscribers: ['acme/app-one'] });
  const background = { ...env, RULEBOOK_HUB_FANOUT: 'background', RULEBOOK_GITHUB_WRITE_DELAY_MS: '0' };
  await github.commit(HUB_REPO, { files: { 'rules/global/testing.md': NEW_TESTING_RULE } });
  let nowMs = Date.now() + 3_600_000;

  assert.deepEqual(maybeStartPendingRefresh({ env: background, nowMs }), { started: true, reason: '' });
  // A second session asks a moment later: the slot is already claimed.
  nowMs += 11_000;
  assert.deepEqual(maybeStartPendingRefresh({ env: background, nowMs }), { started: false, reason: 'not due yet' });

  const deadline = Date.now() + 20_000;
  let delivered = false;
  while (!delivered && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    delivered = (await github.state()).repos['acme/app-one'].files[HUB_RULE_FILE] === NEW_TESTING_RULE;
  }
  assert.equal(delivered, true, 'the detached check delivered the hub change');
  // Wait for the detached process to record its result, so nothing outlives the test.
  while (Date.now() < deadline) {
    const hub = Object.values(readPendingCheckState(env).hubs)[0];
    if (hub && hub.processedRevision === hub.revision) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const hub = Object.values(readPendingCheckState(env).hubs)[0];
  assert.equal(hub.processedRevision, hub.revision);
  assert.equal((await github.state()).repos['acme/app-one'].pulls.length, 0);
});

test('changing a hub rule from the command line delivers it to subscribers in the same command', async (t) => {
  const { github, env, checkouts } = await makeWorld(t, { subscribers: ['acme/app-one'] });
  const root = checkouts['acme/app-one'].root;
  assert.deepEqual(collectTerminalNotices({ repoRoot: root, terminalId: 'shell', env }).lines, []);

  const args = ['hub', 'store', 'global/testing.md', '--remote', HUB_REMOTE, '--mode', 'always', '--pack', 'base', '--repo', root,
    '--description', 'Team testing standard', '--body', 'Write a regression test for every bug fix and every new feature.'];
  const run = (extra) => spawnSync(process.execPath, [CLI, ...args], { env: { ...env, RULEBOOK_GITHUB_WRITE_DELAY_MS: '0', ...extra }, encoding: 'utf8' });

  // Switched off, the write still lands in the hub and says why nothing was delivered.
  const off = JSON.parse(run({}).stdout);
  assert.equal(off.ok, true);
  assert.deepEqual(off.fanout, { started: false, mode: 'off', reason: 'RULEBOOK_HUB_FANOUT=off' });

  const changed = spawnSync(process.execPath, [CLI, ...args.slice(0, -1), 'Write a regression test for every bug fix. Keep tests fast.'], {
    env: { ...env, RULEBOOK_GITHUB_WRITE_DELAY_MS: '0', RULEBOOK_HUB_FANOUT: 'inline' },
    encoding: 'utf8',
  });
  assert.equal(changed.status, 0, changed.stderr);
  const stored = JSON.parse(changed.stdout);
  assert.equal(stored.fanout.started, true);
  assert.equal(stored.fanout.mode, 'inline');
  assert.deepEqual(stored.fanout.result.counts, { committed: 1 });

  const state = await github.state();
  assert.match(state.repos[HUB_REPO].files['rules/global/testing.md'], /Keep tests fast\./);
  assert.match(state.repos['acme/app-one'].files[HUB_RULE_FILE], /Keep tests fast\./);
  assert.match(state.repos['acme/app-one'].files['AGENTS.md'], /Keep tests fast\./);
  const [line] = collectTerminalNotices({ repoRoot: root, terminalId: 'shell', env }).lines;
  assert.match(line, /^rulebook: 1 rule file updated from team-hub · committed to main [0-9a-f]{7} · run git pull here \(not pulled: uncommitted changes\)$/);
});

test('a clean local checkout is fast-forwarded after delivery and its terminal says "pulled here"', async (t) => {
  const { github, sandbox, env, checkouts, deliver } = await makeWorld(t, { subscribers: ['acme/app-one'] });
  const root = checkouts['acme/app-one'].root;
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

  // Stand a local bare repository in for github.com, so the pull needs no network.
  const bare = path.join(sandbox.base, 'app-one.git');
  execFileSync('git', ['init', '--bare', '-b', 'main', bare], { env, stdio: 'ignore' });
  git(root, 'add', '-A');
  git(root, 'commit', '--quiet', '-m', 'initial');
  git(root, 'push', '--quiet', bare, 'HEAD:main');
  git(root, 'config', `url.${bare}.insteadOf`, 'https://github.com/acme/app-one.git');
  const upstream = path.join(sandbox.base, 'upstream');
  execFileSync('git', ['clone', '--quiet', bare, upstream], { env, stdio: 'ignore' });
  fs.writeFileSync(path.join(upstream, 'DELIVERED.txt'), 'stands in for the delivery commit\n');
  git(upstream, 'add', '-A');
  git(upstream, 'commit', '--quiet', '-m', 'delivery');
  git(upstream, 'push', '--quiet', 'origin', 'HEAD:main');

  assert.deepEqual(collectTerminalNotices({ repoRoot: root, terminalId: 'shell', env }).lines, []);
  await github.commit(HUB_REPO, { files: { 'rules/global/testing.md': NEW_TESTING_RULE } });
  const run = await deliver({ settings: { localPull: 'safe' } });
  assert.deepEqual(run.counts, { committed: 1 });
  assert.deepEqual(run.results[0].localPulls, [{ root, pulled: true, reason: '' }]);
  assert.equal(fs.existsSync(path.join(root, 'DELIVERED.txt')), true);
  const pulledLines = collectTerminalNotices({ repoRoot: root, terminalId: 'shell', env }).lines;
  assert.equal(pulledLines.length, 1);
  assert.match(pulledLines[0], /^rulebook: 1 rule file updated from team-hub · committed to main [0-9a-f]{7} · pulled here$/);
});

test('the hub workflow runs the same delivery with no machine registry', async (t) => {
  // Fixtures come from one machine; the workflow runs on another that has never seen these repositories.
  const { github, env: fixtureEnv } = await makeWorld(t, { subscribers: ['acme/app-one', 'acme/app-two'] });
  const runner = makeSandbox(github);
  t.after(() => fs.rmSync(runner.base, { recursive: true, force: true }));
  assert.notEqual(runner.env.RULEBOOK_HOME, fixtureEnv.RULEBOOK_HOME);

  const template = buildHubFanoutWorkflow({ hubName: HUB_NAME, engineRef: '0123456789abcdef0123456789abcdef01234567' });
  assert.equal(template.path, '.github/workflows/rulebook-fanout.yml');
  assert.match(template.content, /ref: 0123456789abcdef0123456789abcdef01234567\n/);
  assert.match(template.content, /permissions:\n {2}contents: read\n/);
  assert.match(template.content, /RULEBOOK_GITHUB_TOKEN: \$\{\{ secrets\.RULEBOOK_FANOUT_TOKEN \}\}/);
  assert.match(template.content, /--hub team-hub\n\s+--remote "github:\$\{\{ github\.repository \}\}"\n\s+--origin workflow/);
  assert.match(template.content, /persist-credentials: false/);
  assert.equal(template.setup.length, 4);
  assert.throws(() => buildHubFanoutWorkflow({ hubName: HUB_NAME }), /--engine-ref/);
  assert.throws(() => buildHubFanoutWorkflow({ hubName: 'bad name', engineRef: 'v1' }), /hub name/);
  assert.throws(() => buildHubFanoutWorkflow({ hubName: HUB_NAME, engineRef: 'v1', tokenSecret: 'lower' }), /secret name/);
  const printed = spawnSync(process.execPath, [CLI, 'hub', 'workflow', '--hub', HUB_NAME, '--engine-ref', '0123456789abcdef0123456789abcdef01234567'], { env: runner.env, encoding: 'utf8' });
  assert.equal(printed.stdout, template.content);

  // The command the workflow runs.
  await github.commit(HUB_REPO, { files: { 'rules/global/testing.md': NEW_TESTING_RULE } });
  const step = spawnSync(process.execPath, [CLI, 'hub', 'fanout', '--hub', HUB_NAME, '--remote', `github:${HUB_REPO}`, '--origin', 'workflow'], {
    env: { ...runner.env, RULEBOOK_GITHUB_WRITE_DELAY_MS: '0' },
    encoding: 'utf8',
  });
  assert.equal(step.status, 0, step.stderr || step.stdout);
  const result = JSON.parse(step.stdout);
  assert.deepEqual(result.counts, { committed: 2 });
  assert.equal(result.origin, 'workflow');
  const state = await github.state();
  for (const repo of ['acme/app-one', 'acme/app-two']) assert.equal(state.repos[repo].files[HUB_RULE_FILE], NEW_TESTING_RULE);

  // A preview from the command line writes nothing.
  await github.commit(HUB_REPO, { files: { 'rules/global/testing.md': TESTING_RULE } });
  await github.resetRequests();
  const preview = spawnSync(process.execPath, [CLI, 'hub', 'fanout', '--hub', HUB_NAME, '--remote', `github:${HUB_REPO}`, '--dry-run'], { env: runner.env, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(preview.stdout).counts, { 'would-update': 2 });
  assert.deepEqual(writes(await github.state()), []);
});

