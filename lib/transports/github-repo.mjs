// GitHub repository client for delivering rule updates to subscriber repositories without a clone.
//
// Reads go through one batched GraphQL request for many repositories. Writes go through the
// Git Data API (tree, commit, ref) and the pull request API. Every response updates a shared
// rate-limit state, and the client refuses to send once GitHub has asked it to wait.

import { PLUGIN_VERSION } from '../config.mjs';
import { resolveGitHubToken } from './auth.mjs';

const USER_AGENT = `rulebook-hub-sync/${PLUGIN_VERSION}`;
const DEFAULT_TIMEOUT_MS = 25_000;
const GRAPHQL_REPO_BATCH = 25;
const REPO_NAME_RE = /^[A-Za-z0-9_.-]+$/;

/**
 * @typedef {Object} GitHubRateState
 * @property {number | null} remaining  requests left in the tightest window GitHub has reported
 * @property {number | null} resetAtMs  when that window resets
 * @property {number} backoffUntilMs  0, or the time before which no request may be sent
 */

/** @typedef {'squash' | 'merge' | 'rebase'} GitHubMergeMethod */

/**
 * @typedef {Object} GitHubRepoState
 * @property {string} repo  "owner/name" as GitHub spells it
 * @property {string} owner
 * @property {string} name
 * @property {boolean} archived
 * @property {boolean} canPush
 * @property {string} defaultBranch
 * @property {string} headSha
 * @property {string} headTreeSha
 * @property {boolean} autoMergeAllowed
 * @property {GitHubMergeMethod[]} mergeMethods  methods the repository allows, preferred first
 * @property {Record<string, string | null>} files  requested file path -> text, or null when absent
 */

/**
 * @typedef {Object} GitHubRepoReadFailure
 * @property {string} repo
 * @property {string} error
 */

/**
 * @typedef {Object} GitHubHeadCheck
 * @property {boolean} notModified  true when the conditional request answered 304
 * @property {string | null} revision
 * @property {string | null} etag
 */

/**
 * @typedef {Object} GitHubCommitInfo
 * @property {string} sha
 * @property {string} treeSha
 * @property {string[]} parentShas
 * @property {string} message
 */

/**
 * @typedef {Object} GitHubTreeChange
 * @property {string} baseTreeSha
 * @property {Record<string, string>} upserts  path -> new text
 * @property {string[]} deletes
 * @property {Record<string, string>} [modes]  path -> git mode of files that already exist
 */

/**
 * @typedef {Object} GitHubWriteOutcome
 * @property {boolean} ok
 * @property {number} status
 * @property {string} message  GitHub's reason when `ok` is false
 */

/**
 * @typedef {Object} GitHubPullRequest
 * @property {number} number
 * @property {string} url
 * @property {string} nodeId
 * @property {string} headSha
 */

/**
 * @typedef {Object} GitHubResponse
 * @property {number} status
 * @property {boolean} ok
 * @property {Headers} headers
 * @property {any} data  parsed at the wire boundary; every caller checks the fields it reads
 */

/**
 * @typedef {Object} GitHubRequestOptions
 * @property {unknown} [body]
 * @property {string} [accept]
 * @property {Record<string, string>} [headers]
 * @property {'json' | 'text' | 'buffer'} [as]
 */

/**
 * @typedef {Object} GitHubClientOptions
 * @property {NodeJS.ProcessEnv} [env]
 * @property {typeof fetch} [fetchImpl]
 * @property {() => number} [now]
 * @property {GitHubRateState} [rate]  state carried over from an earlier run
 * @property {number} [mutationDelayMs]  pause after each write, to stay under secondary limits
 * @property {(ms: number) => Promise<void>} [sleep]
 */

/** Raised when GitHub has asked this client to wait. `backoffUntilMs` says until when. */
export class GitHubRateLimitError extends Error {
  /**
   * @param {string} message
   * @param {number} backoffUntilMs
   */
  constructor(message, backoffUntilMs) {
    super(message);
    this.name = 'GitHubRateLimitError';
    this.backoffUntilMs = backoffUntilMs;
  }
}

/** Raised for any other failed GitHub call. */
export class GitHubApiError extends Error {
  /**
   * @param {string} message
   * @param {number} status
   */
  constructor(message, status) {
    super(message);
    this.name = 'GitHubApiError';
    this.status = status;
  }
}

/**
 * Split "owner/name" (or a GitHub URL) into its two validated parts.
 *
 * @param {string} raw
 * @returns {{ owner: string, name: string, repo: string } | null}
 */
export function parseGitHubRepo(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw
    .trim()
    .replace(/^git@github\.com:/i, '')
    .replace(/^ssh:\/\/git@github\.com\//i, '')
    .replace(/^https?:\/\/(?:[^@/]+@)?github\.com\//i, '')
    .replace(/^(?:github|gh):(?:\/\/)?/i, '')
    .replace(/\.git$/i, '')
    .replace(/[#@].*$/, '')
    .replace(/\/+$/, '');
  const parts = trimmed.split('/');
  if (parts.length !== 2) return null;
  const [owner, name] = parts;
  if (!REPO_NAME_RE.test(owner) || !REPO_NAME_RE.test(name)) return null;
  return { owner, name, repo: `${owner}/${name}` };
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// GitHub asks integrations to leave about a second between writes. The pause can be changed
// with RULEBOOK_GITHUB_WRITE_DELAY_MS, for example against a private GitHub server.
function defaultMutationDelayMs(env) {
  const raw = Number.parseInt(String(env?.RULEBOOK_GITHUB_WRITE_DELAY_MS ?? ''), 10);
  return Number.isFinite(raw) && raw >= 0 ? raw : 1000;
}
const refPath = (branch) => branch.split('/').map(encodeURIComponent).join('/');
const failure = (res) => String(res.data?.message ?? `HTTP ${res.status}`);

export class GitHubClient {
  /** @type {Map<string, { remaining: number, resetAtMs: number | null }>} */
  #windows = new Map();

  /** @param {GitHubClientOptions} [options] */
  constructor({
    env = process.env,
    fetchImpl = globalThis.fetch,
    now = Date.now,
    rate = { remaining: null, resetAtMs: null, backoffUntilMs: 0 },
    mutationDelayMs = defaultMutationDelayMs(env),
    sleep = defaultSleep,
  } = {}) {
    this.env = env;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.sleep = sleep;
    this.mutationDelayMs = mutationDelayMs;
    this.apiBase = (env.RULEBOOK_GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '');
    this.token = resolveGitHubToken(env, { host: 'github.com' });
    this.backoffUntilMs = Number(rate.backoffUntilMs) || 0;
    if (typeof rate.remaining === 'number') {
      this.#windows.set('carried', { remaining: rate.remaining, resetAtMs: rate.resetAtMs ?? null });
    }
    this.requestCount = 0;
  }

  get hasToken() {
    return Boolean(this.token);
  }

  /**
   * The tightest rate-limit window GitHub has reported. REST and GraphQL have separate windows;
   * this reports whichever has fewer requests left, ignoring windows that have already reset.
   *
   * @returns {GitHubRateState}
   */
  rateState() {
    const nowMs = this.now();
    /** @type {{ remaining: number, resetAtMs: number | null } | null} */
    let tightest = null;
    for (const window of this.#windows.values()) {
      if (window.resetAtMs !== null && window.resetAtMs <= nowMs) continue;
      if (!tightest || window.remaining < tightest.remaining) tightest = window;
    }
    return {
      remaining: tightest ? tightest.remaining : null,
      resetAtMs: tightest ? tightest.resetAtMs : null,
      backoffUntilMs: this.backoffUntilMs > nowMs ? this.backoffUntilMs : 0,
    };
  }

  /**
   * Refuse to start more work when fewer than `reserve` requests are left in a window.
   *
   * @param {number} reserve
   */
  assertBudget(reserve) {
    const nowMs = this.now();
    const rate = this.rateState();
    if (rate.backoffUntilMs > nowMs) {
      throw new GitHubRateLimitError('GitHub asked Rulebook to wait before sending more requests.', rate.backoffUntilMs);
    }
    if (rate.remaining !== null && rate.remaining < reserve) {
      const until = rate.resetAtMs && rate.resetAtMs > nowMs ? rate.resetAtMs : nowMs + 60_000;
      this.backoffUntilMs = until;
      throw new GitHubRateLimitError(
        `Only ${rate.remaining} GitHub requests are left in this window, under the reserve of ${reserve}.`,
        until,
      );
    }
  }

  /**
   * @param {string} method
   * @param {string} pathOrUrl
   * @param {GitHubRequestOptions} [options]
   * @returns {Promise<GitHubResponse>}
   */
  async request(method, pathOrUrl, { body = undefined, accept = 'application/vnd.github+json', headers = {}, as = 'json' } = {}) {
    this.assertBudget(0);
    const url = /^https?:\/\//.test(pathOrUrl) ? pathOrUrl : `${this.apiBase}${pathOrUrl}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);
    let res;
    try {
      res = await this.fetchImpl(url, {
        method,
        signal: controller.signal,
        headers: {
          'user-agent': USER_AGENT,
          accept,
          'x-github-api-version': '2022-11-28',
          ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...headers,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } finally {
      clearTimeout(timer);
    }
    this.requestCount += 1;

    /** @type {any} */
    let data = null;
    if (res.status !== 304 && res.status !== 204) {
      if (as === 'buffer' && res.ok) {
        data = Buffer.from(await res.arrayBuffer());
      } else {
        const text = await res.text();
        if (as === 'text' && res.ok) {
          data = text;
        } else {
          try {
            data = text ? JSON.parse(text) : null;
          } catch {
            data = { message: text.slice(0, 300) };
          }
        }
      }
    }
    this.#recordRate(res, res.ok ? '' : String(data?.message ?? ''));

    if (method !== 'GET' && this.mutationDelayMs > 0) await this.sleep(this.mutationDelayMs);
    return { status: res.status, ok: res.ok, headers: res.headers, data };
  }

  /**
   * @param {Response} res
   * @param {string} errorMessage  GitHub's message when the call failed
   */
  #recordRate(res, errorMessage) {
    const nowMs = this.now();
    const remaining = Number.parseInt(res.headers.get('x-ratelimit-remaining') ?? '', 10);
    const resetSeconds = Number.parseInt(res.headers.get('x-ratelimit-reset') ?? '', 10);
    const retryAfter = Number.parseInt(res.headers.get('retry-after') ?? '', 10);
    const resource = res.headers.get('x-ratelimit-resource') || 'core';
    if (Number.isFinite(remaining)) {
      this.#windows.delete('carried');
      this.#windows.set(resource, { remaining, resetAtMs: Number.isFinite(resetSeconds) ? resetSeconds * 1000 : null });
    }
    if (res.ok || res.status === 304) return;

    const refused = res.status === 403 || res.status === 429;
    const exhausted = refused && Number.isFinite(remaining) && remaining === 0;
    const secondary = refused && (Number.isFinite(retryAfter) || /rate limit|abuse detection/i.test(errorMessage));
    if (!exhausted && !secondary && res.status !== 429) return;

    const candidates = [nowMs + 60_000];
    if (Number.isFinite(retryAfter)) candidates.push(nowMs + retryAfter * 1000);
    if (exhausted && Number.isFinite(resetSeconds)) candidates.push(resetSeconds * 1000);
    this.backoffUntilMs = Math.max(...candidates);
    throw new GitHubRateLimitError(`GitHub rate limit reached (HTTP ${res.status}).`, this.backoffUntilMs);
  }

  /**
   * @param {string} query
   * @param {Record<string, unknown>} variables
   * @returns {Promise<{ data: Record<string, any> | null, errors: { message: string, path?: (string | number)[] }[] }>}
   */
  async graphql(query, variables) {
    const res = await this.request('POST', '/graphql', { body: { query, variables } });
    if (!res.ok) {
      throw new GitHubApiError(`GitHub GraphQL request failed (HTTP ${res.status}): ${failure(res)}`, res.status);
    }
    return { data: res.data?.data ?? null, errors: Array.isArray(res.data?.errors) ? res.data.errors : [] };
  }

  /**
   * Read the state of many repositories, and a few files from each, in one request per 25.
   *
   * @param {string[]} repos  "owner/name" entries
   * @param {{ files?: string[] }} [options]
   * @returns {Promise<Map<string, GitHubRepoState | GitHubRepoReadFailure>>}  keyed by lower-case "owner/name"
   */
  async readRepoStates(repos, { files = [] } = {}) {
    /** @type {Map<string, GitHubRepoState | GitHubRepoReadFailure>} */
    const out = new Map();
    const parsed = [];
    for (const raw of repos) {
      const ref = parseGitHubRepo(raw);
      if (!ref) {
        out.set(String(raw).toLowerCase(), { repo: String(raw), error: 'not a GitHub "owner/name" repository' });
        continue;
      }
      parsed.push(ref);
    }

    for (let start = 0; start < parsed.length; start += GRAPHQL_REPO_BATCH) {
      const batch = parsed.slice(start, start + GRAPHQL_REPO_BATCH);
      const variableDefs = batch.map((_, i) => `$o${i}: String!, $n${i}: String!`).join(', ');
      const fileFields = files
        .map((file, f) => `f${f}: object(expression: ${JSON.stringify(`HEAD:${file}`)}) { ... on Blob { text } }`)
        .join('\n        ');
      const body = batch
        .map(
          (_, i) => `r${i}: repository(owner: $o${i}, name: $n${i}) {
        nameWithOwner isArchived viewerPermission
        autoMergeAllowed squashMergeAllowed mergeCommitAllowed rebaseMergeAllowed
        defaultBranchRef { name target { ... on Commit { oid tree { oid } } } }
        ${fileFields}
      }`,
        )
        .join('\n      ');
      /** @type {Record<string, string>} */
      const variables = {};
      batch.forEach((ref, i) => {
        variables[`o${i}`] = ref.owner;
        variables[`n${i}`] = ref.name;
      });

      const { data, errors } = await this.graphql(`query RulebookRepoStates(${variableDefs}) {\n      ${body}\n    }`, variables);
      batch.forEach((ref, i) => {
        const key = ref.repo.toLowerCase();
        const node = data?.[`r${i}`];
        if (!node) {
          const reason = errors.find((err) => err.path?.[0] === `r${i}`)?.message || 'not found, or this token cannot read it';
          out.set(key, { repo: ref.repo, error: reason });
          return;
        }
        const head = node.defaultBranchRef?.target;
        if (!node.defaultBranchRef?.name || !head?.oid) {
          out.set(key, { repo: ref.repo, error: 'the repository has no commits on its default branch' });
          return;
        }
        /** @type {GitHubMergeMethod[]} */
        const mergeMethods = [];
        if (node.squashMergeAllowed) mergeMethods.push('squash');
        if (node.mergeCommitAllowed) mergeMethods.push('merge');
        if (node.rebaseMergeAllowed) mergeMethods.push('rebase');
        /** @type {Record<string, string | null>} */
        const fileTexts = {};
        files.forEach((file, f) => {
          const blob = node[`f${f}`];
          fileTexts[file] = typeof blob?.text === 'string' ? blob.text : null;
        });
        const [owner, name] = String(node.nameWithOwner || ref.repo).split('/');
        out.set(key, {
          repo: `${owner}/${name}`,
          owner,
          name,
          archived: Boolean(node.isArchived),
          canPush: ['ADMIN', 'MAINTAIN', 'WRITE'].includes(String(node.viewerPermission)),
          defaultBranch: node.defaultBranchRef.name,
          headSha: head.oid,
          headTreeSha: head.tree?.oid ?? '',
          autoMergeAllowed: Boolean(node.autoMergeAllowed),
          mergeMethods,
          files: fileTexts,
        });
      });
    }
    return out;
  }

  /**
   * Ask for a branch head with a conditional request. A 304 answer costs nothing against the limit.
   *
   * @param {string} owner
   * @param {string} name
   * @param {string | null} ref  branch, tag or commit; null means the default branch
   * @param {string | null} etag
   * @returns {Promise<GitHubHeadCheck>}
   */
  async headRevision(owner, name, ref, etag) {
    const res = await this.request('GET', `/repos/${owner}/${name}/commits/${encodeURIComponent(ref || 'HEAD')}`, {
      accept: 'application/vnd.github.sha',
      headers: etag ? { 'if-none-match': etag } : {},
      as: 'text',
    });
    if (res.status === 304) return { notModified: true, revision: null, etag };
    if (!res.ok) {
      throw new GitHubApiError(`Could not read the head of ${owner}/${name} (HTTP ${res.status}).`, res.status);
    }
    return { notModified: false, revision: String(res.data).trim(), etag: res.headers.get('etag') };
  }

  /**
   * @param {string} owner
   * @param {string} name
   * @param {string} sha
   * @returns {Promise<Buffer>}
   */
  async downloadTarball(owner, name, sha) {
    const res = await this.request('GET', `/repos/${owner}/${name}/tarball/${encodeURIComponent(sha)}`, { as: 'buffer' });
    if (!res.ok) {
      throw new GitHubApiError(`Could not download ${owner}/${name}@${sha.slice(0, 7)} (HTTP ${res.status}).`, res.status);
    }
    return res.data;
  }

  /**
   * Read the file mode of every blob in a tree, so a rewritten file keeps its executable bit.
   * GitHub cuts the listing short for a very large repository; the answer is then empty and
   * rewritten files get the ordinary file mode.
   *
   * @param {string} owner
   * @param {string} name
   * @param {string} treeSha
   * @returns {Promise<Record<string, string>>}  path -> git mode
   */
  async getTreeModes(owner, name, treeSha) {
    const res = await this.request('GET', `/repos/${owner}/${name}/git/trees/${treeSha}?recursive=1`);
    if (!res.ok || res.data?.truncated) return {};
    /** @type {Record<string, string>} */
    const modes = {};
    for (const entry of Array.isArray(res.data?.tree) ? res.data.tree : []) {
      if (entry?.type === 'blob' && typeof entry.path === 'string') modes[entry.path] = String(entry.mode);
    }
    return modes;
  }

  /**
   * Create a tree that applies the change on top of `baseTreeSha`. Moves no branch.
   *
   * @param {string} owner
   * @param {string} name
   * @param {GitHubTreeChange} change
   * @returns {Promise<string>}  the new tree's sha
   */
  async createTree(owner, name, { baseTreeSha, upserts, deletes, modes = {} }) {
    const tree = [
      ...Object.entries(upserts).map(([filePath, content]) => ({
        path: filePath,
        mode: modes[filePath] === '100755' ? '100755' : '100644',
        type: 'blob',
        content,
      })),
      ...deletes.map((filePath) => ({ path: filePath, mode: '100644', type: 'blob', sha: null })),
    ];
    const res = await this.request('POST', `/repos/${owner}/${name}/git/trees`, { body: { base_tree: baseTreeSha, tree } });
    if (!res.ok || typeof res.data?.sha !== 'string') {
      throw new GitHubApiError(`Could not create a tree in ${owner}/${name} (HTTP ${res.status}): ${failure(res)}`, res.status);
    }
    return res.data.sha;
  }

  /**
   * Create a commit object. Moves no branch.
   *
   * @param {string} owner
   * @param {string} name
   * @param {{ message: string, treeSha: string, parentSha: string }} commit
   * @returns {Promise<string>}  the new commit's sha
   */
  async createCommit(owner, name, { message, treeSha, parentSha }) {
    const res = await this.request('POST', `/repos/${owner}/${name}/git/commits`, {
      body: { message, tree: treeSha, parents: [parentSha] },
    });
    if (!res.ok || typeof res.data?.sha !== 'string') {
      throw new GitHubApiError(`Could not create a commit in ${owner}/${name} (HTTP ${res.status}): ${failure(res)}`, res.status);
    }
    return res.data.sha;
  }

  /**
   * @param {string} owner
   * @param {string} name
   * @param {string} sha
   * @returns {Promise<GitHubCommitInfo | null>}
   */
  async getCommit(owner, name, sha) {
    const res = await this.request('GET', `/repos/${owner}/${name}/git/commits/${sha}`);
    if (!res.ok || typeof res.data?.tree?.sha !== 'string') return null;
    return {
      sha,
      treeSha: res.data.tree.sha,
      parentShas: (Array.isArray(res.data.parents) ? res.data.parents : []).map((parent) => String(parent?.sha ?? '')),
      message: String(res.data.message ?? ''),
    };
  }

  /**
   * @param {string} owner
   * @param {string} name
   * @param {string} branch
   * @returns {Promise<string | null>}  the branch head, or null when the branch does not exist
   */
  async getBranchSha(owner, name, branch) {
    const res = await this.request('GET', `/repos/${owner}/${name}/git/ref/heads/${refPath(branch)}`);
    if (res.status === 404) return null;
    if (!res.ok) throw new GitHubApiError(`Could not read branch "${branch}" of ${owner}/${name} (HTTP ${res.status}).`, res.status);
    return res.data?.object?.sha ?? null;
  }

  /**
   * Move a branch. Without `force` GitHub accepts fast-forwards only, and refuses a protected branch.
   *
   * @param {string} owner
   * @param {string} name
   * @param {string} branch
   * @param {string} sha
   * @param {{ force?: boolean }} [options]
   * @returns {Promise<GitHubWriteOutcome>}
   */
  async updateBranch(owner, name, branch, sha, { force = false } = {}) {
    const res = await this.request('PATCH', `/repos/${owner}/${name}/git/refs/heads/${refPath(branch)}`, { body: { sha, force } });
    return { ok: res.ok, status: res.status, message: res.ok ? '' : failure(res) };
  }

  /**
   * @param {string} owner
   * @param {string} name
   * @param {string} branch
   * @param {string} sha
   * @returns {Promise<GitHubWriteOutcome>}
   */
  async createBranch(owner, name, branch, sha) {
    const res = await this.request('POST', `/repos/${owner}/${name}/git/refs`, { body: { ref: `refs/heads/${branch}`, sha } });
    return { ok: res.ok, status: res.status, message: res.ok ? '' : failure(res) };
  }

  /**
   * @param {string} owner
   * @param {string} name
   * @param {string} branch
   * @returns {Promise<GitHubWriteOutcome>}
   */
  async deleteBranch(owner, name, branch) {
    const res = await this.request('DELETE', `/repos/${owner}/${name}/git/refs/heads/${refPath(branch)}`);
    return { ok: res.ok, status: res.status, message: res.ok ? '' : failure(res) };
  }

  /**
   * @param {string} owner
   * @param {string} name
   * @param {string} headBranch
   * @param {string} baseBranch
   * @returns {Promise<GitHubPullRequest | null>}
   */
  async findOpenPullRequest(owner, name, headBranch, baseBranch) {
    const query = new URLSearchParams({ state: 'open', head: `${owner}:${headBranch}`, base: baseBranch, per_page: '5' });
    const res = await this.request('GET', `/repos/${owner}/${name}/pulls?${query.toString()}`);
    if (!res.ok) throw new GitHubApiError(`Could not list pull requests of ${owner}/${name} (HTTP ${res.status}).`, res.status);
    const first = Array.isArray(res.data) ? res.data[0] : null;
    return first ? { number: first.number, url: first.html_url, nodeId: first.node_id, headSha: first.head?.sha ?? '' } : null;
  }

  /**
   * @param {string} owner
   * @param {string} name
   * @param {{ title: string, head: string, base: string, body: string }} pull
   * @returns {Promise<GitHubPullRequest>}
   */
  async createPullRequest(owner, name, { title, head, base, body }) {
    const res = await this.request('POST', `/repos/${owner}/${name}/pulls`, { body: { title, head, base, body } });
    if (!res.ok) {
      throw new GitHubApiError(`Could not open a pull request in ${owner}/${name} (HTTP ${res.status}): ${failure(res)}`, res.status);
    }
    return { number: res.data.number, url: res.data.html_url, nodeId: res.data.node_id, headSha: res.data.head?.sha ?? '' };
  }

  /**
   * @param {string} owner
   * @param {string} name
   * @param {number} number
   * @param {{ title: string, body: string }} fields
   * @returns {Promise<GitHubWriteOutcome>}
   */
  async updatePullRequest(owner, name, number, { title, body }) {
    const res = await this.request('PATCH', `/repos/${owner}/${name}/pulls/${number}`, { body: { title, body } });
    return { ok: res.ok, status: res.status, message: res.ok ? '' : failure(res) };
  }

  /**
   * Merge now. GitHub refuses while required checks or reviews are outstanding.
   *
   * @param {string} owner
   * @param {string} name
   * @param {number} number
   * @param {{ method: GitHubMergeMethod, sha: string, title: string }} options
   * @returns {Promise<GitHubWriteOutcome>}
   */
  async mergePullRequest(owner, name, number, { method, sha, title }) {
    const res = await this.request('PUT', `/repos/${owner}/${name}/pulls/${number}/merge`, {
      body: { merge_method: method, sha, commit_title: title },
    });
    const merged = res.ok && res.data?.merged !== false;
    return { ok: merged, status: res.status, message: merged ? '' : failure(res) };
  }

  /**
   * Ask GitHub to merge the pull request by itself once its required checks pass.
   *
   * @param {string} nodeId
   * @param {GitHubMergeMethod} method
   * @returns {Promise<GitHubWriteOutcome>}
   */
  async enableAutoMerge(nodeId, method) {
    const { data, errors } = await this.graphql(
      `mutation RulebookAutoMerge($id: ID!, $method: PullRequestMergeMethod!) {
        enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: $method }) { pullRequest { number } }
      }`,
      { id: nodeId, method: method.toUpperCase() },
    );
    const ok = Boolean(data?.enablePullRequestAutoMerge?.pullRequest) && errors.length === 0;
    return { ok, status: ok ? 200 : 422, message: ok ? '' : errors.map((err) => err.message).join('; ') || 'auto-merge was not enabled' };
  }
}
