// In-memory GitHub for tests. Runs in a worker thread, because the hub streaming bridge blocks
// the main thread while it waits for an HTTP answer.
//
// It models just enough of GitHub for hub streaming and for delivering rule updates:
// commits, trees, branches, tarballs, branch protection, pull requests, auto-merge,
// the batched GraphQL repository read, and rate-limit headers.
//
// Test control lives under /__admin (seed, commit, state, rate, race).

import crypto from 'node:crypto';
import http from 'node:http';
import { parentPort } from 'node:worker_threads';
import { createTarArchive } from '../../lib/transports/archive.mjs';

/**
 * @typedef {Object} MockPull
 * @property {number} number
 * @property {string} nodeId
 * @property {string} head
 * @property {string} base
 * @property {string} title
 * @property {string} body
 * @property {'open' | 'closed'} state
 * @property {boolean} merged
 * @property {string | null} autoMerge
 */

/**
 * @typedef {Object} MockRepo
 * @property {string} defaultBranch
 * @property {boolean} archived
 * @property {string} permission
 * @property {boolean} autoMergeAllowed
 * @property {'none' | 'pr-required' | 'checks-required'} protection
 * @property {Map<string, string>} branches  branch -> commit sha
 * @property {Map<string, { tree: string, parents: string[], message: string }>} commits
 * @property {Map<string, Record<string, { content: string, mode: string }>>} trees
 * @property {MockPull[]} pulls
 * @property {{ files: Record<string, string> } | null} race  applied just before the next default-branch update
 */

/** @type {Map<string, MockRepo>} */
const repos = new Map();
/** @type {{ method: string, path: string }[]} */
const requests = [];
const rate = { remaining: 4990, exhaustAfter: -1, secondaryNext: false };
let counter = 0;

const sha1 = (text) => crypto.createHash('sha1').update(text).digest('hex');

function treeSha(entries) {
  const stable = Object.keys(entries).sort().map((key) => [key, entries[key].mode, sha1(entries[key].content)]);
  return sha1(`tree:${JSON.stringify(stable)}`);
}

function putTree(repo, entries) {
  const sha = treeSha(entries);
  repo.trees.set(sha, entries);
  return sha;
}

function putCommit(repo, { tree, parents, message }) {
  counter += 1;
  const sha = sha1(`commit:${tree}:${parents.join(',')}:${message}:${counter}`);
  repo.commits.set(sha, { tree, parents, message });
  return sha;
}

function resolveRef(repo, ref) {
  if (ref === 'HEAD') return repo.branches.get(repo.defaultBranch) ?? null;
  if (repo.branches.has(ref)) return repo.branches.get(ref);
  return repo.commits.has(ref) ? ref : null;
}

function filesAt(repo, commitSha) {
  const commit = repo.commits.get(commitSha);
  return commit ? repo.trees.get(commit.tree) ?? {} : {};
}

function isAncestor(repo, ancestor, descendant) {
  const seen = new Set();
  const queue = [descendant];
  while (queue.length > 0) {
    const sha = queue.pop();
    if (sha === ancestor) return true;
    if (seen.has(sha)) continue;
    seen.add(sha);
    queue.push(...(repo.commits.get(sha)?.parents ?? []));
  }
  return false;
}

function commitOnDefault(repo, { files = {}, deletes = [], message = 'test commit' }) {
  const head = repo.branches.get(repo.defaultBranch);
  const entries = { ...filesAt(repo, head) };
  for (const [filePath, content] of Object.entries(files)) {
    entries[filePath] = { content, mode: entries[filePath]?.mode ?? '100644' };
  }
  for (const filePath of deletes) delete entries[filePath];
  const sha = putCommit(repo, { tree: putTree(repo, entries), parents: head ? [head] : [], message });
  repo.branches.set(repo.defaultBranch, sha);
  return sha;
}

function seedRepo(name, spec) {
  /** @type {MockRepo} */
  const repo = {
    defaultBranch: spec.defaultBranch ?? 'main',
    archived: Boolean(spec.archived),
    permission: spec.permission ?? 'ADMIN',
    autoMergeAllowed: Boolean(spec.autoMergeAllowed),
    protection: spec.protection ?? 'none',
    branches: new Map(),
    commits: new Map(),
    trees: new Map(),
    pulls: [],
    race: null,
  };
  const entries = {};
  for (const [filePath, content] of Object.entries(spec.files ?? {})) {
    entries[filePath] = { content, mode: spec.modes?.[filePath] ?? '100644' };
  }
  const sha = putCommit(repo, { tree: putTree(repo, entries), parents: [], message: 'initial commit' });
  repo.branches.set(repo.defaultBranch, sha);
  repos.set(name, repo);
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      try {
        resolve(text ? JSON.parse(text) : {});
      } catch {
        resolve({});
      }
    });
  });
}

function describeState() {
  const out = {};
  for (const [name, repo] of repos.entries()) {
    const head = repo.branches.get(repo.defaultBranch);
    const entries = filesAt(repo, head);
    out[name] = {
      head,
      headMessage: repo.commits.get(head)?.message ?? '',
      commitCount: repo.commits.size,
      branches: Object.fromEntries(repo.branches),
      files: Object.fromEntries(Object.entries(entries).map(([filePath, entry]) => [filePath, entry.content])),
      modes: Object.fromEntries(Object.entries(entries).map(([filePath, entry]) => [filePath, entry.mode])),
      pulls: repo.pulls,
    };
  }
  return { repos: out, requests, rate };
}

function graphql(body) {
  const query = String(body.query ?? '');
  const variables = body.variables ?? {};

  if (query.includes('enablePullRequestAutoMerge')) {
    for (const repo of repos.values()) {
      const pull = repo.pulls.find((item) => item.nodeId === variables.id);
      if (!pull) continue;
      if (!repo.autoMergeAllowed) {
        return { data: { enablePullRequestAutoMerge: null }, errors: [{ message: 'Auto merge is not allowed for this repository' }] };
      }
      pull.autoMerge = String(variables.method);
      return { data: { enablePullRequestAutoMerge: { pullRequest: { number: pull.number } } } };
    }
    return { data: { enablePullRequestAutoMerge: null }, errors: [{ message: 'Could not resolve to a node' }] };
  }

  const fileExpressions = [...query.matchAll(/f(\d+): object\(expression: "HEAD:([^"]+)"\)/g)];
  const filesByIndex = new Map(fileExpressions.map((match) => [Number(match[1]), match[2]]));
  const data = {};
  const errors = [];
  for (let i = 0; `o${i}` in variables; i += 1) {
    const name = `${variables[`o${i}`]}/${variables[`n${i}`]}`;
    const repo = repos.get(name);
    if (!repo) {
      data[`r${i}`] = null;
      errors.push({ message: `Could not resolve to a Repository with the name '${name}'.`, path: [`r${i}`] });
      continue;
    }
    const head = repo.branches.get(repo.defaultBranch);
    const entries = filesAt(repo, head);
    const node = {
      nameWithOwner: name,
      isArchived: repo.archived,
      viewerPermission: repo.permission,
      autoMergeAllowed: repo.autoMergeAllowed,
      squashMergeAllowed: true,
      mergeCommitAllowed: true,
      rebaseMergeAllowed: true,
      defaultBranchRef: { name: repo.defaultBranch, target: { oid: head, tree: { oid: repo.commits.get(head).tree } } },
    };
    for (const [index, filePath] of filesByIndex.entries()) {
      node[`f${index}`] = entries[filePath] ? { text: entries[filePath].content } : null;
    }
    data[`r${i}`] = node;
  }
  return errors.length > 0 ? { data, errors } : { data };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const route = url.pathname;
  const send = (status, payload, headers = {}) => {
    res.statusCode = status;
    for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);
    if (payload === null) return res.end();
    if (Buffer.isBuffer(payload) || typeof payload === 'string') return res.end(payload);
    res.setHeader('content-type', 'application/json');
    return res.end(JSON.stringify(payload));
  };

  // --- Test control ---
  if (route.startsWith('/__admin/')) {
    const body = req.method === 'POST' ? await readBody(req) : {};
    if (route === '/__admin/seed') {
      for (const [name, spec] of Object.entries(body.repos ?? {})) seedRepo(name, spec);
      return send(200, { ok: true });
    }
    if (route === '/__admin/commit') {
      return send(200, { ok: true, sha: commitOnDefault(repos.get(body.repo), body) });
    }
    if (route === '/__admin/configure') {
      Object.assign(repos.get(body.repo), body.set ?? {});
      return send(200, { ok: true });
    }
    if (route === '/__admin/race') {
      repos.get(body.repo).race = { files: body.files ?? {} };
      return send(200, { ok: true });
    }
    if (route === '/__admin/rate') {
      Object.assign(rate, body);
      return send(200, { ok: true });
    }
    if (route === '/__admin/reset-requests') {
      requests.length = 0;
      return send(200, { ok: true });
    }
    if (route === '/__admin/state') return send(200, describeState());
    return send(404, { message: 'unknown admin route' });
  }

  if (!route.startsWith('/gh/')) return send(404, { message: 'Not Found' });
  const api = route.slice(3);
  requests.push({ method: req.method, path: api });

  // --- Rate limits ---
  const isGraphql = api === '/graphql';
  const rateHeaders = () => ({
    'x-ratelimit-remaining': String(Math.max(0, rate.remaining)),
    'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 1800),
    'x-ratelimit-resource': isGraphql ? 'graphql' : 'core',
  });
  if (rate.secondaryNext && req.method !== 'GET' && !isGraphql) {
    rate.secondaryNext = false;
    return send(403, { message: 'You have exceeded a secondary rate limit. Please wait a few minutes before you try again.' }, { ...rateHeaders(), 'retry-after': '120' });
  }
  if (rate.exhaustAfter === 0) {
    rate.remaining = 0;
    return send(403, { message: 'API rate limit exceeded' }, rateHeaders());
  }
  if (rate.exhaustAfter > 0) rate.exhaustAfter -= 1;
  rate.remaining -= 1;
  const ok = (status, payload, headers = {}) => send(status, payload, { ...rateHeaders(), ...headers });

  if (isGraphql && req.method === 'POST') return ok(200, graphql(await readBody(req)));

  const repoMatch = api.match(/^\/repos\/([^/]+\/[^/]+)(\/.*)?$/);
  if (!repoMatch) return ok(404, { message: 'Not Found' });
  const repoName = repoMatch[1];
  const repo = repos.get(repoName);
  const rest = repoMatch[2] ?? '';
  if (!repo) return ok(404, { message: 'Not Found' });
  const body = ['POST', 'PATCH', 'PUT'].includes(req.method) ? await readBody(req) : {};

  if (rest === '' && req.method === 'GET') {
    return ok(200, { full_name: repoName, default_branch: repo.defaultBranch });
  }

  let m = rest.match(/^\/commits\/(.+)$/);
  if (m && req.method === 'GET') {
    const sha = resolveRef(repo, decodeURIComponent(m[1]));
    if (!sha) return ok(404, { message: 'No commit found' });
    const etag = `"${sha}"`;
    if (req.headers['if-none-match'] === etag) {
      // A conditional request that matches does not count against the limit.
      rate.remaining += 1;
      return ok(304, null, { etag });
    }
    if (String(req.headers.accept ?? '').includes('vnd.github.sha')) return ok(200, sha, { etag, 'content-type': 'text/plain' });
    return ok(200, { sha }, { etag });
  }

  m = rest.match(/^\/tarball\/(.+)$/);
  if (m && req.method === 'GET') {
    const sha = resolveRef(repo, decodeURIComponent(m[1]));
    if (!sha) return ok(404, { message: 'Not Found' });
    const prefix = `${repoName.replace('/', '-')}-${sha.slice(0, 7)}`;
    const files = {};
    for (const [filePath, entry] of Object.entries(filesAt(repo, sha))) files[`${prefix}/${filePath}`] = entry.content;
    return ok(200, createTarArchive(files, { gzip: true }), { 'content-type': 'application/gzip' });
  }

  m = rest.match(/^\/git\/trees\/([0-9a-f]+)$/);
  if (m && req.method === 'GET') {
    const entries = repo.trees.get(m[1]);
    if (!entries) return ok(404, { message: 'Not Found' });
    const tree = Object.entries(entries).map(([filePath, entry]) => ({ path: filePath, mode: entry.mode, type: 'blob' }));
    return ok(200, { sha: m[1], tree, truncated: false });
  }

  if (rest === '/git/trees' && req.method === 'POST') {
    const entries = { ...(repo.trees.get(body.base_tree) ?? {}) };
    for (const item of body.tree ?? []) {
      if (item.sha === null) delete entries[item.path];
      else entries[item.path] = { content: String(item.content ?? ''), mode: item.mode ?? '100644' };
    }
    return ok(201, { sha: putTree(repo, entries) });
  }

  if (rest === '/git/commits' && req.method === 'POST') {
    if (!repo.trees.has(body.tree)) return ok(422, { message: 'Tree SHA does not exist' });
    return ok(201, { sha: putCommit(repo, { tree: body.tree, parents: body.parents ?? [], message: String(body.message ?? '') }) });
  }

  m = rest.match(/^\/git\/commits\/([0-9a-f]+)$/);
  if (m && req.method === 'GET') {
    const commit = repo.commits.get(m[1]);
    if (!commit) return ok(404, { message: 'Not Found' });
    return ok(200, { sha: m[1], message: commit.message, tree: { sha: commit.tree }, parents: commit.parents.map((sha) => ({ sha })) });
  }

  m = rest.match(/^\/git\/ref\/heads\/(.+)$/);
  if (m && req.method === 'GET') {
    const sha = repo.branches.get(decodeURIComponent(m[1]));
    return sha ? ok(200, { object: { sha } }) : ok(404, { message: 'Not Found' });
  }

  if (rest === '/git/refs' && req.method === 'POST') {
    const branch = String(body.ref ?? '').replace(/^refs\/heads\//, '');
    if (repo.branches.has(branch)) return ok(422, { message: 'Reference already exists' });
    if (!repo.commits.has(body.sha)) return ok(422, { message: 'Object does not exist' });
    repo.branches.set(branch, body.sha);
    return ok(201, { ref: body.ref, object: { sha: body.sha } });
  }

  m = rest.match(/^\/git\/refs\/heads\/(.+)$/);
  if (m && req.method === 'PATCH') {
    const branch = decodeURIComponent(m[1]);
    if (!repo.branches.has(branch)) return ok(422, { message: 'Reference does not exist' });
    if (branch === repo.defaultBranch) {
      if (repo.race) {
        commitOnDefault(repo, { files: repo.race.files, message: 'someone else pushed' });
        repo.race = null;
      }
      if (repo.protection !== 'none') {
        return ok(422, { message: 'Repository rule violations found\n\nChanges must be made through a pull request.' });
      }
    }
    if (!body.force && !isAncestor(repo, repo.branches.get(branch), body.sha)) {
      return ok(422, { message: 'Update is not a fast forward' });
    }
    repo.branches.set(branch, body.sha);
    return ok(200, { object: { sha: body.sha } });
  }
  if (m && req.method === 'DELETE') {
    repo.branches.delete(decodeURIComponent(m[1]));
    return ok(204, null);
  }

  if (rest === '/pulls' && req.method === 'GET') {
    const head = String(url.searchParams.get('head') ?? '').split(':').pop();
    const base = url.searchParams.get('base');
    const open = repo.pulls.filter((pull) => pull.state === 'open' && pull.head === head && pull.base === base);
    return ok(200, open.map((pull) => ({
      number: pull.number,
      html_url: `https://github.com/${repoName}/pull/${pull.number}`,
      node_id: pull.nodeId,
      head: { sha: repo.branches.get(pull.head) },
    })));
  }

  if (rest === '/pulls' && req.method === 'POST') {
    if (!repo.branches.has(body.head)) return ok(422, { message: 'Validation Failed: head does not exist' });
    const number = repo.pulls.length + 1;
    /** @type {MockPull} */
    const pull = {
      number,
      nodeId: `PR_${repoName.replace('/', '_')}_${number}`,
      head: body.head,
      base: body.base,
      title: body.title,
      body: body.body,
      state: 'open',
      merged: false,
      autoMerge: null,
    };
    repo.pulls.push(pull);
    return ok(201, {
      number,
      html_url: `https://github.com/${repoName}/pull/${number}`,
      node_id: pull.nodeId,
      head: { sha: repo.branches.get(body.head) },
    });
  }

  m = rest.match(/^\/pulls\/(\d+)$/);
  if (m && req.method === 'PATCH') {
    const pull = repo.pulls.find((item) => item.number === Number(m[1]));
    if (!pull) return ok(404, { message: 'Not Found' });
    Object.assign(pull, { title: body.title ?? pull.title, body: body.body ?? pull.body });
    return ok(200, { number: pull.number });
  }

  m = rest.match(/^\/pulls\/(\d+)\/merge$/);
  if (m && req.method === 'PUT') {
    const pull = repo.pulls.find((item) => item.number === Number(m[1]));
    if (!pull || pull.state !== 'open') return ok(404, { message: 'Not Found' });
    if (repo.protection === 'checks-required') {
      return ok(405, { message: 'Required status check "ci" is expected.' });
    }
    const headSha = repo.branches.get(pull.head);
    if (body.sha && body.sha !== headSha) return ok(409, { message: 'Head branch was modified. Review and try the merge again.' });
    const baseHead = repo.branches.get(pull.base);
    const merged = putCommit(repo, {
      tree: repo.commits.get(headSha).tree,
      parents: [baseHead],
      message: String(body.commit_title ?? pull.title),
    });
    repo.branches.set(pull.base, merged);
    Object.assign(pull, { state: 'closed', merged: true });
    return ok(200, { merged: true, sha: merged });
  }

  return ok(404, { message: `Not Found: ${req.method} ${api}` });
});

server.listen(0, '127.0.0.1', () => {
  parentPort.postMessage({ port: server.address().port });
});

parentPort.on('message', (message) => {
  if (message === 'close') {
    server.closeAllConnections?.();
    server.close(() => process.exit(0));
  }
});
