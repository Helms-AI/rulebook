// Test helper: start the in-memory GitHub worker and build a sandbox that talks to it.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { initRepo } from '../../lib/compiler.mjs';
import { subscribeToHub } from '../../lib/hub.mjs';

export const HUB_REPO = 'acme/team-hub';
export const HUB_NAME = 'team-hub';
export const HUB_REMOTE = `github:${HUB_REPO}`;

export const TESTING_RULE = [
  '---',
  'description: "Team testing standard"',
  'mode: always',
  '---',
  '',
  'Write a regression test for every bug fix.',
  '',
].join('\n');

/**
 * @param {{ subscribers?: string[], extraRules?: Record<string, string> }} [options]
 * @returns {Record<string, string>}
 */
export function hubFiles({ subscribers = [], extraRules = {} } = {}) {
  const ruleNames = ['global/testing.md', ...Object.keys(extraRules)];
  return {
    'rulebook-hub.json': `${JSON.stringify(
      {
        version: 2,
        name: HUB_NAME,
        description: 'Team engineering hub',
        initialized: true,
        defaultPacks: ['base'],
        requiredPacks: [],
        extends: [],
        ...(subscribers.length > 0 ? { subscribers } : {}),
      },
      null,
      2,
    )}\n`,
    'packs/base.json': `${JSON.stringify({ name: 'base', description: 'Base pack', extends: [], rules: ruleNames }, null, 2)}\n`,
    'rules/global/testing.md': TESTING_RULE,
    ...Object.fromEntries(Object.entries(extraRules).map(([name, body]) => [`rules/${name}`, body])),
  };
}

/** @returns {Promise<MockGitHub>} */
export async function startMockGitHub() {
  const worker = new Worker(new URL('./mock-github-worker.mjs', import.meta.url));
  const port = await new Promise((resolve, reject) => {
    worker.once('message', (message) => resolve(message.port));
    worker.once('error', reject);
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  const admin = async (route, body) => {
    const res = await fetch(
      `${baseUrl}/__admin/${route}`,
      body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
    );
    return res.json();
  };
  return {
    baseUrl,
    apiUrl: `${baseUrl}/gh`,
    seed: (repos) => admin('seed', { repos }),
    commit: (repo, change) => admin('commit', { repo, ...change }),
    configure: (repo, set) => admin('configure', { repo, set }),
    race: (repo, files) => admin('race', { repo, files }),
    rate: (set) => admin('rate', set),
    resetRequests: () => admin('reset-requests', {}),
    state: () => admin('state'),
    stop: () =>
      new Promise((done) => {
        worker.once('exit', () => done());
        worker.postMessage('close');
      }),
  };
}

/**
 * @typedef {Object} MockGitHub
 * @property {string} baseUrl
 * @property {string} apiUrl
 * @property {(repos: Record<string, object>) => Promise<object>} seed
 * @property {(repo: string, change: { files?: Record<string, string>, deletes?: string[], message?: string }) => Promise<{ sha: string }>} commit
 * @property {(repo: string, set: object) => Promise<object>} configure
 * @property {(repo: string, files: Record<string, string>) => Promise<object>} race
 * @property {(set: object) => Promise<object>} rate
 * @property {() => Promise<object>} resetRequests
 * @property {() => Promise<{ repos: Record<string, any>, requests: { method: string, path: string }[], rate: object }>} state
 * @property {() => Promise<void>} stop
 */

/**
 * A sandbox home plus the environment that points Rulebook at the mock.
 * Hub sources stay at the default: streaming only.
 *
 * @param {MockGitHub} github
 * @returns {{ base: string, env: NodeJS.ProcessEnv }}
 */
export function makeSandbox(github) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rulebook-fanout-test-')));
  const home = path.join(base, 'home');
  fs.mkdirSync(home, { recursive: true });
  const inherited = { ...process.env };
  for (const key of ['RULEBOOK_HUB_SOURCES', 'RULEBOOK_HUB_TRANSPORT', 'RULEBOOK_HUB_FANOUT', 'GITHUB_TOKEN', 'GH_TOKEN', 'NODE_TEST_CONTEXT']) {
    delete inherited[key];
  }
  return {
    base,
    env: {
      ...inherited,
      HOME: home,
      USERPROFILE: home,
      RULEBOOK_HOME: path.join(home, '.config', 'rulebook'),
      CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
      CODEX_HOME: path.join(home, '.codex'),
      GEMINI_CONFIG_DIR: path.join(home, '.gemini', 'config'),
      HARNESS_SPI_HOME: path.join(home, '.config', 'harness-spi'),
      RULEBOOK_DISABLE_KEYCHAIN_AUTH: '1',
      RULEBOOK_NO_AUTO_BOOTSTRAP: '1',
      RULEBOOK_GITHUB_API_URL: github.apiUrl,
      RULEBOOK_GITHUB_TOKEN: 'gh-test-token',
      // Background delivery would outlive the test; each test asks for what it needs.
      RULEBOOK_HUB_FANOUT: 'off',
      GIT_AUTHOR_NAME: 'Rulebook Fanout Test',
      GIT_AUTHOR_EMAIL: 'fanout@example.com',
      GIT_COMMITTER_NAME: 'Rulebook Fanout Test',
      GIT_COMMITTER_EMAIL: 'fanout@example.com',
    },
  };
}

function readTree(dir, base = dir, out = {}) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git') continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) readTree(abs, base, out);
    else if (entry.isFile()) out[path.relative(base, abs).split(path.sep).join('/')] = fs.readFileSync(abs, 'utf8');
  }
  return out;
}

/**
 * Create a real Rulebook repository on disk that subscribes to the mock hub, and return its
 * files so a test can seed them into the mock as the repository's default branch.
 *
 * @param {{ base: string, env: NodeJS.ProcessEnv }} sandbox
 * @param {string} repo  "owner/name"; also becomes the checkout's origin
 * @param {{ extraFiles?: Record<string, string> }} [options]
 * @returns {{ root: string, files: Record<string, string> }}
 */
export function makeSubscriberCheckout(sandbox, repo, { extraFiles = {} } = {}) {
  const root = path.join(sandbox.base, 'checkouts', repo.replace('/', '__'));
  fs.mkdirSync(root, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: root, env: sandbox.env, stdio: 'ignore' });
  git('init', '-b', 'main');
  git('remote', 'add', 'origin', `https://github.com/${repo}.git`);
  for (const [rel, content] of Object.entries(extraFiles)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content, 'utf8');
  }
  const init = initRepo(root, { harnesses: ['claude', 'codex'] });
  if (!init.ok) throw new Error(`initRepo failed: ${JSON.stringify(init.errors ?? init)}`);
  const sub = subscribeToHub({ repoRoot: root, scope: 'project', hubRemote: HUB_REMOTE, packs: ['base'], pull: true, env: sandbox.env });
  if (!sub.ok) throw new Error(`subscribeToHub failed: ${JSON.stringify(sub.errors ?? sub.error ?? sub)}`);
  const files = readTree(root);
  delete files['.rules/local.json'];
  return { root, files };
}
