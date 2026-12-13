// Concrete cloneless HubTransportAdapter implementations:
// 1. GitHubStreamTransport (github:owner/repo, https://github.com/owner/repo) — REST + Tarball stream + Git Data API push
// 2. GistStreamTransport (gist:<id>, https://gist.github.com/...) — Single-call JSON stream + PATCH push
// 3. GitLabStreamTransport (gitlab:ns/repo, https://gitlab.com/...) — Archive stream + Commits API push
// 4. SshStreamTransport (ssh://host/path, user@host:repo.git) — `git archive` / `ssh tar` stream + tar-over-SSH push
// 5. GoogleDriveStreamTransport (gdrive:<id>, https://drive.google.com/...) — Drive v3 folder/archive stream + upload
// 6. S3StreamTransport (s3://bucket/key, r2://bucket/key) — Zero-dep AWS SigV4 archive & prefix stream + PUT push
// 7. HttpsStreamTransport (https://.../hub.tar.gz|.zip|rulebook-hub.json) — Static CDN / Worker archive or manifest stream

/** @import * as P from './provider-contracts.mjs' */
/** @import {HubLocator,VirtualHubSnapshot,HubWriteChangeSet} from './types.mjs' */
import {readGitHub,readMetadata,readDrivePage,readGist,readPackIndex,readManifestIndex} from './provider-decode.mjs';
import {bucketPage,collectPages} from './pages.mjs';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  createTarArchive,
  createZipArchive,
  extractAutoArchive,
  extractTarEntries,
  isHubRelevantRelPath,
  normalizeVirtualRelPath,
} from './archive.mjs';
import {
  resolveGitHubToken,
  resolveGitLabToken,
  resolveGoogleDriveAuth,
  resolveS3Credentials,
  signAwsSigV4Headers,
} from './auth.mjs';
import { buildVirtualHubSnapshot } from './snapshot.mjs';

const USER_AGENT = 'rulebook-hub-streamer/0.10.0';
const DEFAULT_HTTP_TIMEOUT_MS = 25_000;

/** @param {string} url @param {RequestInit} [init] @param {number} [timeoutMs] @returns {Promise<Response>} */
async function fetchWithTimeout(url, init = {}, timeoutMs = DEFAULT_HTTP_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...init,
      headers: {
        'user-agent': USER_AGENT,
        ...(init.headers || {}),
      },
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

/** @param {Response} res @returns {Promise<Buffer>} */
async function readResponseBuffer(res) {
  const ab = await res.arrayBuffer();
  return Buffer.from(ab);
}

/** @param {string} subpath @param {string} relPath @returns {string} */
function prefixWithSubpath(subpath, relPath) {
  const cleanSub = (subpath || '').replace(/^\/+|\/+$/g, '');
  const cleanRel = relPath.replace(/^\/+/, '');
  return cleanSub ? `${cleanSub}/${cleanRel}` : cleanRel;
}

/** Normalize legacy JavaScript inputs once for all write adapters.
 * @param {HubWriteChangeSet} changeSet
 * @returns {Array<[string,string]>}
 */
function writeEntries(changeSet) {
  return Object.entries(changeSet.upserts || {}).map(([rel, content]) => [rel, String(content ?? '')]);
}

/** @param {VirtualHubSnapshot|null} currentSnapshot @param {HubWriteChangeSet} changeSet @returns {Record<string,string>} */
function computeNextFilesMap(currentSnapshot, changeSet) {
  /** @type {Record<string, string>} */
  const next = { ...(currentSnapshot?.files || {}) };
  for (const del of changeSet.deletes || []) {
    const norm = normalizeVirtualRelPath(del);
    if (norm) delete next[norm];
  }
  for (const [rel, content] of writeEntries(changeSet)) {
    const norm = normalizeVirtualRelPath(rel);
    if (norm) next[norm] = content;
  }
  return next;
}

// ============================================================================
// 1. GitHub (`github:owner/repo[@ref][#subpath]`, `https://github.com/owner/repo`)
// ============================================================================

/** @type {import('./types.mjs').HubTransportAdapter<import('./types.mjs').HubLocator>} */
export const GitHubStreamTransport = {
  id: 'github',
  label: 'GitHub Tarball & Git Data API Stream',
  supportsWrite: true,
  canHandle: (loc) => loc.transport === 'github',

  async fetchSnapshot(locator, { env = process.env, previousSnapshot = null } = {}) {
    const apiBase = (env['RULEBOOK_GITHUB_API_URL'] || 'https://api.github.com').replace(/\/+$/, '');
    const codeloadBase = (env['RULEBOOK_GITHUB_CODELOAD_URL'] || 'https://codeload.github.com').replace(/\/+$/, '');
    const token = resolveGitHubToken(env, { host: locator.host || 'github.com' });
    /** @type {Record<string, string>} */
    const authHeaders = token ? { authorization: `Bearer ${token}` } : {};

    let targetRef = locator.ref || null;
    let commitSha = null;
    let etag = null;

    // Resolve default branch if ref not explicitly pinned
    if (!targetRef) {
      const repoRes = await fetchWithTimeout(`${apiBase}/repos/${locator.owner}/${locator.repo}`, {
        headers: {
          ...authHeaders,
          accept: 'application/vnd.github+json',
        },
      });
      if (repoRes.ok) {
        const repoJson = await readGitHub(repoRes);
        targetRef = repoJson.default_branch || 'main';
      } else if (repoRes.status === 404 || repoRes.status === 401) {
        throw new Error(
          `GitHub hub "${locator.owner}/${locator.repo}" returned HTTP ${repoRes.status} (${token ? 'check repository access' : 'set GITHUB_TOKEN or sign in via gh auth login'})`,
        );
      } else {
        // Rate-limited anonymous fallback
        targetRef = 'HEAD';
      }
    }

    // Resolve exact commit SHA + conditional ETag check
    const commitHeaders = {
      ...authHeaders,
      accept: 'application/vnd.github+json',
      ...(previousSnapshot?.etag ? { 'if-none-match': previousSnapshot.etag } : {}),
    };
    const commitRes = await fetchWithTimeout(
      `${apiBase}/repos/${locator.owner}/${locator.repo}/commits/${encodeURIComponent(targetRef)}`,
      { headers: commitHeaders },
    );
    if (commitRes.status === 304 && previousSnapshot) {
      return { notModified: true, snapshot: previousSnapshot };
    }
    if (commitRes.ok) {
      etag = commitRes.headers.get('etag');
      const commitJson = await readGitHub(commitRes);
      commitSha = commitJson.sha || null;
      if (previousSnapshot && commitSha && previousSnapshot.revision === commitSha) {
        return { notModified: true, snapshot: previousSnapshot };
      }
    } else if (commitRes.status === 404 || commitRes.status === 401) {
      throw new Error(
        `GitHub commit lookup for "${locator.owner}/${locator.repo}@${targetRef}" failed with HTTP ${commitRes.status}`,
      );
    }

    // Stream tarball (REST tarball endpoint when authenticated or custom API base; codeload fallback for anonymous public repos)
    const refOrSha = commitSha || targetRef || 'HEAD';
    const useRestTarball = Boolean(token || env['RULEBOOK_GITHUB_API_URL']);
    const tarballUrl = useRestTarball
      ? `${apiBase}/repos/${locator.owner}/${locator.repo}/tarball/${encodeURIComponent(refOrSha)}`
      : `${codeloadBase}/${locator.owner}/${locator.repo}/tar.gz/${encodeURIComponent(refOrSha)}`;

    const tarRes = await fetchWithTimeout(tarballUrl, { headers: authHeaders });
    if (!tarRes.ok) {
      throw new Error(`Failed to stream GitHub tarball "${tarballUrl}" (HTTP ${tarRes.status})`);
    }

    const buf = await readResponseBuffer(tarRes);
    const { files, paxCommitSha } = extractTarEntries(buf, {
      stripFirstComponent: true,
      subpath: locator.subpath,
      filterHubFiles: true,
    });

    return buildVirtualHubSnapshot({
      files,
      locator: { ...locator, ref: locator.ref || (targetRef !== 'HEAD' ? targetRef : null) },
      revision: commitSha || paxCommitSha || null,
      etag: etag || tarRes.headers.get('etag') || null,
    });
  },

  async pushChanges(locator, changeSet, { env = process.env } = {}) {
    const apiBase = (env['RULEBOOK_GITHUB_API_URL'] || 'https://api.github.com').replace(/\/+$/, '');
    const token = resolveGitHubToken(env, { host: locator.host || 'github.com' });
    if (!token) {
      return {
        ok: false,
        transport: 'github',
        revision: null,
        error: 'GitHub write streaming requires authentication (set GITHUB_TOKEN / RULEBOOK_GITHUB_TOKEN or sign in with `gh auth login`).',
      };
    }

    const headers = {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'content-type': 'application/json',
    };

    let branch = changeSet.branch || locator.ref || null;
    if (!branch) {
      const repoRes = await fetchWithTimeout(`${apiBase}/repos/${locator.owner}/${locator.repo}`, { headers });
      if (!repoRes.ok) {
        return {
          ok: false,
          transport: 'github',
          revision: null,
          error: `GitHub repository "${locator.owner}/${locator.repo}" lookup failed (HTTP ${repoRes.status})`,
        };
      }
      const repoJson = await readGitHub(repoRes);
      branch = repoJson.default_branch || 'main';
    }

    // Check existing branch head (or bootstrap an empty repository via Contents API if HTTP 404/409)
    let refRes = await fetchWithTimeout(
      `${apiBase}/repos/${locator.owner}/${locator.repo}/git/ref/heads/${encodeURIComponent(branch)}`,
      { headers },
    );

    const upsertEntries = writeEntries(changeSet);
    if ((refRes.status === 404 || refRes.status === 409) && upsertEntries[0]) {
      // Seed empty repo with the first file via Contents API so Git Data API becomes active
      const [firstRel, firstContent] = upsertEntries[0];
      const seedPath = prefixWithSubpath(locator.subpath, firstRel);
      const seedRes = await fetchWithTimeout(
        `${apiBase}/repos/${locator.owner}/${locator.repo}/contents/${seedPath.split('/').map(encodeURIComponent).join('/')}`,
        {
          method: 'PUT',
          headers,
          body: JSON.stringify({
            message: changeSet.message || 'chore(hub): initialize rulebook hub',
            content: Buffer.from(String(firstContent), 'utf8').toString('base64'),
            branch,
          }),
        },
      );
      if (!seedRes.ok) {
        return {
          ok: false,
          transport: 'github',
          revision: null,
          error: `Failed to initialize empty GitHub repository "${locator.owner}/${locator.repo}" (HTTP ${seedRes.status})`,
        };
      }
      if (upsertEntries.length === 1 && (!changeSet.deletes || changeSet.deletes.length === 0)) {
        const seedJson = await readGitHub(seedRes);
        return {
          ok: true,
          transport: 'github',
          revision: seedJson?.commit?.sha || null,
          branch,
          message: changeSet.message,
          url: `https://github.com/${locator.owner}/${locator.repo}`,
        };
      }
      refRes = await fetchWithTimeout(
        `${apiBase}/repos/${locator.owner}/${locator.repo}/git/ref/heads/${encodeURIComponent(branch)}`,
        { headers },
      );
    }

    if (!refRes.ok) {
      return {
        ok: false,
        transport: 'github',
        revision: null,
        error: `Failed to resolve GitHub branch "${branch}" on "${locator.owner}/${locator.repo}" (HTTP ${refRes.status})`,
      };
    }

    const refJson = await readGitHub(refRes);
    const parentCommitSha = refJson.object?.sha;
    if (!parentCommitSha) throw new Error('Missing parent commit SHA');
    const commitLookup = await fetchWithTimeout(
      `${apiBase}/repos/${locator.owner}/${locator.repo}/git/commits/${parentCommitSha}`,
      { headers },
    );
    if (!commitLookup.ok) {
      return {
        ok: false,
        transport: 'github',
        revision: null,
        error: `Failed to inspect parent commit ${parentCommitSha} (HTTP ${commitLookup.status})`,
      };
    }
    const parentCommitJson = await readGitHub(commitLookup);
    const baseTreeSha = parentCommitJson.tree?.sha;
    if (!baseTreeSha) throw new Error('Missing base tree SHA');

    const treeItems = [
      ...upsertEntries.map(([rel, content]) => ({
        path: prefixWithSubpath(locator.subpath, rel),
        mode: '100644',
        type: 'blob',
        content,
      })),
      ...(changeSet.deletes || []).map((rel) => ({
        path: prefixWithSubpath(locator.subpath, rel),
        mode: '100644',
        type: 'blob',
        sha: null,
      })),
    ];

    const treeRes = await fetchWithTimeout(`${apiBase}/repos/${locator.owner}/${locator.repo}/git/trees`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        base_tree: baseTreeSha,
        tree: treeItems,
      }),
    });
    if (!treeRes.ok) {
      const errText = await treeRes.text();
      return {
        ok: false,
        transport: 'github',
        revision: null,
        error: `Failed to create GitHub Git tree (HTTP ${treeRes.status}): ${errText.slice(0, 240)}`,
      };
    }
    const treeJson = await readGitHub(treeRes);
    if (!treeJson.sha) throw new Error('Missing tree SHA');

    const newCommitRes = await fetchWithTimeout(`${apiBase}/repos/${locator.owner}/${locator.repo}/git/commits`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        message: changeSet.message || 'feat(hub): update rulebook hub',
        tree: treeJson.sha,
        parents: [parentCommitSha],
      }),
    });
    if (!newCommitRes.ok) {
      return {
        ok: false,
        transport: 'github',
        revision: null,
        error: `Failed to create GitHub commit (HTTP ${newCommitRes.status})`,
      };
    }
    const newCommitJson = await readGitHub(newCommitRes);
    if (!newCommitJson.sha) throw new Error('Missing commit SHA');

    const updateRefRes = await fetchWithTimeout(
      `${apiBase}/repos/${locator.owner}/${locator.repo}/git/refs/heads/${encodeURIComponent(branch)}`,
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ sha: newCommitJson.sha, force: false }),
      },
    );
    if (!updateRefRes.ok) {
      return {
        ok: false,
        transport: 'github',
        revision: null,
        error: `Failed to advance branch "${branch}" (HTTP ${updateRefRes.status})`,
      };
    }

    return {
      ok: true,
      transport: 'github',
      revision: newCommitJson.sha,
      branch,
      message: changeSet.message,
      url: `https://github.com/${locator.owner}/${locator.repo}`,
    };
  },
};

// ============================================================================
// 2. GitHub Gist (`gist:<gistId>`, `https://gist.github.com/<user>/<gistId>`)
//    Encodes `/` as `__` in flat Gist filenames (e.g. `rules__global__core.md`)
//    and also accepts plain `<rule>.md` files directly.
// ============================================================================

/** @param {string} gistFile @returns {string|null} */
function decodeGistFilename(gistFile) {
  if (gistFile === 'rulebook-hub.json' || gistFile === 'README.md') return gistFile;
  if (gistFile.includes('__')) {
    return normalizeVirtualRelPath(gistFile.split('__').join('/'));
  }
  if (gistFile.toLowerCase().endsWith('.md')) {
    return normalizeVirtualRelPath(`rules/${gistFile}`);
  }
  return normalizeVirtualRelPath(gistFile);
}

/** @param {string} relPath @returns {string} */
function encodeGistFilename(relPath) {
  const norm = normalizeVirtualRelPath(relPath) || relPath;
  if (norm === 'rulebook-hub.json' || norm === 'README.md') return norm;
  return norm.split('/').join('__');
}

/** @type {import('./types.mjs').HubTransportAdapter<import('./types.mjs').HubLocator>} */
export const GistStreamTransport = {
  id: 'gist',
  label: 'GitHub Gist Single-Request Stream',
  supportsWrite: true,
  canHandle: (loc) => loc.transport === 'gist',

  async fetchSnapshot(locator, { env = process.env, previousSnapshot = null } = {}) {
    const apiBase = (env['RULEBOOK_GITHUB_API_URL'] || 'https://api.github.com').replace(/\/+$/, '');
    const token = resolveGitHubToken(env, { host: 'github.com' });
    const endpoint = locator.ref
      ? `${apiBase}/gists/${encodeURIComponent(String(locator.gistId))}/${encodeURIComponent(locator.ref)}`
      : `${apiBase}/gists/${encodeURIComponent(String(locator.gistId))}`;

    const res = await fetchWithTimeout(endpoint, {
      headers: {
        accept: 'application/vnd.github+json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(previousSnapshot?.etag ? { 'if-none-match': previousSnapshot.etag } : {}),
      },
    });
    if (res.status === 304 && previousSnapshot) {
      return { notModified: true, snapshot: previousSnapshot };
    }
    if (!res.ok) {
      throw new Error(`Failed to stream GitHub Gist "${locator.gistId}" (HTTP ${res.status})`);
    }
    const gistJson = await readGist(res);
    /** @type {Record<string, string>} */
    const files = {};
    for (const [rawName, meta] of Object.entries(gistJson.files)) {
      if (!meta || typeof meta !== 'object') continue;
      const decoded = decodeGistFilename(rawName);
      if (!decoded || !isHubRelevantRelPath(decoded)) continue;
      if (meta.truncated && meta.raw_url) {
        const rawRes = await fetchWithTimeout(meta.raw_url, {
          headers: token ? { authorization: `Bearer ${token}` } : {},
        });
        if (!rawRes.ok) throw new Error(`Failed to download Gist file "${decoded}" (HTTP ${rawRes.status})`);
        files[decoded] = await rawRes.text();
      } else if (typeof meta.content === 'string') {
        files[decoded] = meta.content;
      }
    }

    const latestVersion = Array.isArray(gistJson.history) && gistJson.history[0]?.version
      ? gistJson.history[0].version
      : gistJson.updated_at || null;

    return buildVirtualHubSnapshot({
      files,
      locator,
      revision: latestVersion,
      etag: res.headers.get('etag') || null,
    });
  },

  async pushChanges(locator, changeSet, { env = process.env } = {}) {
    const apiBase = (env['RULEBOOK_GITHUB_API_URL'] || 'https://api.github.com').replace(/\/+$/, '');
    const token = resolveGitHubToken(env, { host: 'github.com' });
    if (!token) {
      return {
        ok: false,
        transport: 'gist',
        revision: null,
        error: 'GitHub Gist write streaming requires authentication (set GITHUB_TOKEN or sign in with `gh auth login`).',
      };
    }

    /** @type {Record<string, { content: string } | null>} */
    const gistFiles = {};
    for (const [rel, content] of writeEntries(changeSet)) {
      gistFiles[encodeGistFilename(rel)] = { content };
    }
    for (const del of changeSet.deletes || []) {
      gistFiles[encodeGistFilename(del)] = null;
    }

    const res = await fetchWithTimeout(`${apiBase}/gists/${encodeURIComponent(String(locator.gistId))}`, {
      method: 'PATCH',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ files: gistFiles }),
    });
    if (!res.ok) {
      return {
        ok: false,
        transport: 'gist',
        revision: null,
        error: `Failed to update Gist "${locator.gistId}" (HTTP ${res.status})`,
      };
    }
    const updated = await readGist(res);
    const rev = Array.isArray(updated.history) && updated.history[0]?.version ? updated.history[0].version : null;
    return {
      ok: true,
      transport: 'gist',
      revision: rev,
      message: changeSet.message,
      url: updated.html_url || `https://gist.github.com/${locator.gistId}`,
    };
  },
};

// ============================================================================
// 3. GitLab (`gitlab:namespace/repo[@ref][#subpath]`, `https://gitlab.com/...`)
// ============================================================================

/** @type {import('./types.mjs').HubTransportAdapter<import('./types.mjs').HubLocator>} */
export const GitLabStreamTransport = {
  id: 'gitlab',
  label: 'GitLab Repository Archive & Commits API Stream',
  supportsWrite: true,
  canHandle: (loc) => loc.transport === 'gitlab',

  async fetchSnapshot(locator, { env = process.env, previousSnapshot = null } = {}) {
    const apiBase = (
      env['RULEBOOK_GITLAB_API_URL'] || `https://${locator.host || 'gitlab.com'}/api/v4`
    ).replace(/\/+$/, '');
    const token = resolveGitLabToken(env, { host: locator.host || 'gitlab.com' });
    const projectId = encodeURIComponent(locator.namespace || '');
    const qs = locator.ref ? `?sha=${encodeURIComponent(locator.ref)}` : '';

    const res = await fetchWithTimeout(`${apiBase}/projects/${projectId}/repository/archive.tar.gz${qs}`, {
      headers: {
        ...(token ? { 'private-token': token } : {}),
        ...(previousSnapshot?.etag ? { 'if-none-match': previousSnapshot.etag } : {}),
      },
    });
    if (res.status === 304 && previousSnapshot) {
      return { notModified: true, snapshot: previousSnapshot };
    }
    if (!res.ok) {
      throw new Error(`Failed to stream GitLab archive for "${locator.namespace}" (HTTP ${res.status})`);
    }
    const buf = await readResponseBuffer(res);
    const { files, paxCommitSha } = extractTarEntries(buf, {
      stripFirstComponent: true,
      subpath: locator.subpath,
      filterHubFiles: true,
    });
    const headerSha = res.headers.get('x-gitlab-commit-id');

    return buildVirtualHubSnapshot({
      files,
      locator,
      revision: headerSha || paxCommitSha || null,
      etag: res.headers.get('etag') || null,
    });
  },

  async pushChanges(locator, changeSet, { env = process.env, currentSnapshot = null } = {}) {
    const apiBase = (
      env['RULEBOOK_GITLAB_API_URL'] || `https://${locator.host || 'gitlab.com'}/api/v4`
    ).replace(/\/+$/, '');
    const token = resolveGitLabToken(env, { host: locator.host || 'gitlab.com' });
    if (!token) {
      return {
        ok: false,
        transport: 'gitlab',
        revision: null,
        error: 'GitLab write streaming requires GITLAB_TOKEN / RULEBOOK_GITLAB_TOKEN.',
      };
    }

    const projectId = encodeURIComponent(locator.namespace || '');
    const existingSet = new Set(Object.keys(currentSnapshot?.files || {}));
    const actions = [
      ...writeEntries(changeSet).map(([rel, content]) => {
        const norm = normalizeVirtualRelPath(rel) || rel;
        return {
          action: existingSet.has(norm) ? 'update' : 'create',
          file_path: prefixWithSubpath(locator.subpath, norm),
          content,
        };
      }),
      ...(changeSet.deletes || []).map((rel) => ({
        action: 'delete',
        file_path: prefixWithSubpath(locator.subpath, rel),
      })),
    ];

    const branch = changeSet.branch || locator.ref || 'main';
    const res = await fetchWithTimeout(`${apiBase}/projects/${projectId}/repository/commits`, {
      method: 'POST',
      headers: {
        'private-token': token,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        branch,
        commit_message: changeSet.message || 'feat(hub): update rulebook hub',
        actions,
      }),
    });
    if (!res.ok) {
      return {
        ok: false,
        transport: 'gitlab',
        revision: null,
        error: `Failed to commit to GitLab "${locator.namespace}" (HTTP ${res.status})`,
      };
    }
    const json = await readMetadata(res);
    return {
      ok: true,
      transport: 'gitlab',
      revision: json.id || null,
      branch,
      message: changeSet.message,
      url: json.web_url || null,
    };
  },
};

// ============================================================================
// 4. SSH (`ssh://[user@]host[:port]/path`, `ssh:user@host:/path`, `user@host:repo.git`)
//    Streams tar directly over OpenSSH or `git archive --remote` with zero local clone!
// ============================================================================

/** @param {string} bin @param {string[]} args @param {P.ProcessOptions} [options] @returns {Promise<P.ProcessResult>} */
function spawnCollectBuffer(bin, args, { env = process.env, inputBuffer = null, timeoutMs = 25_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      env,
      stdio: [inputBuffer ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    /** @type {Buffer[]} */
    const stdoutChunks = [];
    /** @type {Buffer[]} */
    const stderrChunks = [];
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`${bin} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout?.on('data', (chunk) => stdoutChunks.push(Buffer.from(chunk)));
    child.stderr?.on('data', (chunk) => stderrChunks.push(Buffer.from(chunk)));
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        code: code ?? 1,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks).toString('utf8').trim(),
      });
    });
    if (inputBuffer) {
      child.stdin?.end(inputBuffer);
    }
  });
}

/** @param {string} value @returns {string} */
function shellSingleQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/** @type {import('./types.mjs').HubTransportAdapter<import('./types.mjs').HubLocator>} */
export const SshStreamTransport = {
  id: 'ssh',
  label: 'OpenSSH & git-archive Tar Stream',
  supportsWrite: true,
  canHandle: (loc) => loc.transport === 'ssh',

  async fetchSnapshot(locator, { env = process.env } = {}) {
    const sshBin = env['RULEBOOK_SSH_BIN'] || 'ssh';
    const gitBin = env['RULEBOOK_GIT_BIN'] || 'git';
    const ref = locator.ref || 'HEAD';
    const targetHost = locator.user ? `${locator.user}@${locator.host}` : String(locator.host);
    const remotePath = String(locator.remotePath || '/');

    // Tier 1: Try `git archive --remote=...` if URL looks like a git repository
    if (env['RULEBOOK_SSH_SKIP_GIT_ARCHIVE'] !== '1' && remotePath.endsWith('.git')) {
      const sshGitUrl = `ssh://${targetHost}${locator.port ? `:${locator.port}` : ''}/${remotePath.replace(/^\/+/, '')}`;
      const arch = await spawnCollectBuffer(gitBin, ['archive', `--remote=${sshGitUrl}`, '--format=tar', ref], { env });
      if (arch.code === 0 && arch.stdout.length > 0) {
        const { files, paxCommitSha } = extractTarEntries(arch.stdout, {
          stripFirstComponent: false,
          subpath: locator.subpath,
          filterHubFiles: true,
        });
        return buildVirtualHubSnapshot({
          files,
          locator,
          revision: paxCommitSha || null,
        });
      }
    }

    // Tier 2: Direct `ssh` command streaming `git -C <dir> archive` (if git/bare repo) OR `tar -C <dir> -cf - .` (plain directory)
    const sshArgs = ['-o', 'BatchMode=yes'];
    if (locator.port) sshArgs.push('-p', String(locator.port));
    const qPath = shellSingleQuote(remotePath);
    const qRef = shellSingleQuote(ref);
    const remoteCmd = `if git -C ${qPath} rev-parse --verify ${qRef} >/dev/null 2>&1; then git -C ${qPath} archive --format=tar ${qRef}; else tar -C ${qPath} -cf - .; fi`;
    sshArgs.push(targetHost, remoteCmd);

    const res = await spawnCollectBuffer(sshBin, sshArgs, { env });
    if (res.code !== 0) {
      throw new Error(`SSH stream from "${locator.canonical}" failed (exit ${res.code}): ${res.stderr || 'SSH error'}`);
    }
    const { files, paxCommitSha } = extractTarEntries(res.stdout, {
      stripFirstComponent: false,
      subpath: locator.subpath,
      filterHubFiles: true,
    });

    return buildVirtualHubSnapshot({
      files,
      locator,
      revision: paxCommitSha || null,
    });
  },

  async pushChanges(locator, changeSet, { env = process.env } = {}) {
    const sshBin = env['RULEBOOK_SSH_BIN'] || 'ssh';
    const targetHost = locator.user ? `${locator.user}@${locator.host}` : String(locator.host);
    const remotePath = String(locator.remotePath || '/');

    /** @type {Record<string, string>} */
    const prefixedUpserts = {};
    for (const [rel, content] of writeEntries(changeSet)) {
      prefixedUpserts[prefixWithSubpath(locator.subpath, rel)] = content;
    }
    const tarPayload = createTarArchive(prefixedUpserts, { gzip: false });

    const qPath = shellSingleQuote(remotePath);
    const deleteCmds = (changeSet.deletes || [])
      .map((rel) => {
        const norm = normalizeVirtualRelPath(prefixWithSubpath(locator.subpath, rel));
        return norm ? `rm -f ${shellSingleQuote(`${remotePath.replace(/\/+$/, '')}/${norm}`)}` : null;
      })
      .filter(Boolean)
      .join(' && ');
    const qMsg = shellSingleQuote(changeSet.message || 'feat(hub): update rulebook hub');

    const remoteScript = [
      `mkdir -p ${qPath}`,
      `tar -C ${qPath} -xf -`,
      ...(deleteCmds ? [deleteCmds] : []),
      `if [ -d ${shellSingleQuote(`${remotePath.replace(/\/+$/, '')}/.git`)} ]; then git -C ${qPath} add -A && (git -C ${qPath} diff --cached --quiet || git -C ${qPath} commit -m ${qMsg} >/dev/null) && git -C ${qPath} rev-parse HEAD; else echo "ssh-dir-updated"; fi`,
    ].join(' && ');

    const sshArgs = ['-o', 'BatchMode=yes'];
    if (locator.port) sshArgs.push('-p', String(locator.port));
    sshArgs.push(targetHost, remoteScript);

    const res = await spawnCollectBuffer(sshBin, sshArgs, { env, inputBuffer: tarPayload });
    if (res.code !== 0) {
      return {
        ok: false,
        transport: 'ssh',
        revision: null,
        error: `SSH write stream failed (exit ${res.code}): ${res.stderr}`,
      };
    }

    const revOut = res.stdout.toString('utf8').trim().split(/\r?\n/).pop() || null;
    return {
      ok: true,
      transport: 'ssh',
      revision: revOut,
      message: changeSet.message,
      url: locator.canonical,
    };
  },
};

// ============================================================================
// 5. Google Drive (`gdrive:<id>`, `https://drive.google.com/drive/folders/<id>`, `.../file/d/<id>`)
//    Supports Drive REST v3 folder hierarchy streaming, file archive streaming,
//    zero-auth link-shared `.tar.gz`/`.zip` streaming, and Drive v3 cloneless uploads.
// ============================================================================

/** @param {string} apiBase @param {string} folderId @param {P.DriveAuth} auth @returns {Promise<P.DriveEntry[]>} */
async function listDriveChildren(apiBase, folderId, auth) {
  return collectPages('Drive', async pageToken => {
    const params = new URLSearchParams({
      q: `'${folderId.replace(/'/g, "\\'")}' in parents and trashed = false`,
      fields: 'nextPageToken,files(id,name,mimeType,md5Checksum,modifiedTime)',
      pageSize: '200',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
    });
    if (pageToken) params.set('pageToken', pageToken);
    if (auth.kind === 'apiKey') params.set('key', auth.apiKey);

    const res = await fetchWithTimeout(`${apiBase}/files?${params.toString()}`, {
      headers: auth.kind === 'bearer' ? { authorization: `Bearer ${auth.token}` } : {},
    });
    if (!res.ok) {
      throw new Error(`Google Drive folder listing failed for "${folderId}" (HTTP ${res.status})`);
    }
    const json = await readDrivePage(res);
    return {items:json.files, next:json.nextPageToken};
  });
}

/** @param {string} apiBase @param {string} rootFolderId @param {P.DriveAuth} auth @param {string} [prefix] @param {number} [depth] @returns {Promise<P.DriveFile[]>} */
async function walkDriveHubFolder(apiBase, rootFolderId, auth, prefix = '', depth = 0) {
  if (depth > 6) return [];
  const children = await listDriveChildren(apiBase, rootFolderId, auth);
  /** @type {P.DriveFile[]} */
  const discovered = [];

  for (const child of children) {
    const rel = prefix ? `${prefix}/${child.name}` : child.name;
    if (child.mimeType === 'application/vnd.google-apps.folder') {
      // Only traverse hub-relevant subdirectories (or subpath ancestors)
      const topSeg = rel.split('/')[0];
      if (['packs', 'rules', 'policies'].includes(topSeg ?? '') || depth < 3) {
        const sub = await walkDriveHubFolder(apiBase, child.id, auth, rel, depth + 1);
        discovered.push(...sub);
      }
    } else {
      discovered.push({
        id: child.id,
        relPath: rel,
        md5Checksum: child.md5Checksum,
        modifiedTime: child.modifiedTime,
      });
    }
  }
  return discovered;
}

/** @type {import('./types.mjs').HubTransportAdapter<import('./types.mjs').HubLocator>} */
export const GoogleDriveStreamTransport = {
  id: 'gdrive',
  label: 'Google Drive v3 Folder & Shared Archive Stream',
  supportsWrite: true,
  canHandle: (loc) => loc.transport === 'gdrive',

  async fetchSnapshot(locator, { env = process.env } = {}) {
    const apiBase = (env['RULEBOOK_GDRIVE_API_URL'] || 'https://www.googleapis.com/drive/v3').replace(/\/+$/, '');
    const downloadUrl = (env['RULEBOOK_GDRIVE_DOWNLOAD_URL'] || 'https://drive.google.com/uc').replace(/\/+$/, '');
    const auth = resolveGoogleDriveAuth(env);
    const driveId = String(locator.driveId);

    // Authenticated / API-key Drive v3 inspection (works for both folders and archive files)
    if (auth.kind !== 'anonymous') {
      const metaParams = new URLSearchParams({
        fields: 'id,name,mimeType,md5Checksum,modifiedTime',
        supportsAllDrives: 'true',
      });
      if (auth.kind === 'apiKey') metaParams.set('key', auth.apiKey);
      const metaHeaders = auth.kind === 'bearer' ? { authorization: `Bearer ${auth.token}` } : {};

      const metaRes = await fetchWithTimeout(`${apiBase}/files/${encodeURIComponent(driveId)}?${metaParams}`, {
        headers: metaHeaders,
      });
      if (!metaRes.ok) {
        throw new Error(`Google Drive metadata lookup for "${driveId}" failed (HTTP ${metaRes.status})`);
      }
      const meta = await readMetadata(metaRes);

      if (meta.mimeType === 'application/vnd.google-apps.folder') {
        const allEntries = await walkDriveHubFolder(apiBase, driveId, auth);
        const cleanSub = (locator.subpath || '').replace(/^\/+|\/+$/g, '');
        const filtered = allEntries
          .map((item) => {
            let rel = item.relPath;
            if (cleanSub) {
              if (!rel.startsWith(`${cleanSub}/`)) return null;
              rel = rel.slice(cleanSub.length + 1);
            }
            const norm = normalizeVirtualRelPath(rel);
            if (!norm) return null;
            // Allow plain `.md` files at root of a Drive folder as well as standard hub paths
            if (!isHubRelevantRelPath(norm) && !norm.toLowerCase().endsWith('.md')) return null;
            return { ...item, normRel: norm };
          })
          .filter(entry => entry !== null);

        /** @type {Record<string, string>} */
        const files = {};
        const revHash = crypto.createHash('sha256');

        await Promise.all(
          filtered.map(async (entry) => {
            const dlParams = new URLSearchParams({ alt: 'media', supportsAllDrives: 'true' });
            if (auth.kind === 'apiKey') dlParams.set('key', auth.apiKey);
            const dlRes = await fetchWithTimeout(
              `${apiBase}/files/${encodeURIComponent(entry.id)}?${dlParams.toString()}`,
              { headers: metaHeaders },
            );
            if (!dlRes.ok) {
              throw new Error(`Failed to stream Google Drive file "${entry.normRel}" (HTTP ${dlRes.status})`);
            }
            files[entry.normRel] = await dlRes.text();
          }),
        );

        for (const entry of filtered.sort((a, b) => a.normRel.localeCompare(b.normRel))) {
          revHash.update(`${entry.normRel}:${entry.md5Checksum || entry.modifiedTime || ''}\n`, 'utf8');
        }

        return buildVirtualHubSnapshot({
          files,
          locator,
          hubNameHint: meta.name || locator.hubNameHint,
          revision: revHash.digest('hex').slice(0, 40),
        });
      }

      // Single archive file (.tar.gz, .tgz, .tar, .zip) stored in Google Drive
      const dlParams = new URLSearchParams({ alt: 'media', supportsAllDrives: 'true' });
      if (auth.kind === 'apiKey') dlParams.set('key', auth.apiKey);
      const dlRes = await fetchWithTimeout(`${apiBase}/files/${encodeURIComponent(driveId)}?${dlParams}`, {
        headers: metaHeaders,
      });
      if (!dlRes.ok) {
        throw new Error(`Failed to download Google Drive archive "${driveId}" (HTTP ${dlRes.status})`);
      }
      const buf = await readResponseBuffer(dlRes);
      const { files, paxCommitSha } = extractAutoArchive(buf, {
        stripFirstComponent: 'auto',
        subpath: locator.subpath,
        filterHubFiles: true,
      });
      return buildVirtualHubSnapshot({
        files,
        locator,
        hubNameHint: meta.name || locator.hubNameHint,
        revision: paxCommitSha || meta.md5Checksum || null,
      });
    }

    // Zero-auth fallback for public link-shared Google Drive archive files (`.tar.gz` / `.zip`)
    if (locator.driveKind === 'folder') {
      throw new Error(
        `Google Drive folder "${driveId}" requires GOOGLE_API_KEY (for public folders) or RULEBOOK_GDRIVE_TOKEN / GOOGLE_OAUTH_ACCESS_TOKEN (for private folders). Alternatively, share a .tar.gz or .zip hub bundle file link for zero-auth streaming.`,
      );
    }

    const directRes = await fetchWithTimeout(
      `${downloadUrl}?export=download&id=${encodeURIComponent(driveId)}&confirm=t`,
    );
    if (!directRes.ok) {
      throw new Error(`Google Drive shared download for "${driveId}" failed (HTTP ${directRes.status})`);
    }
    const buf = await readResponseBuffer(directRes);
    const { files, paxCommitSha } = extractAutoArchive(buf, {
      stripFirstComponent: 'auto',
      subpath: locator.subpath,
      filterHubFiles: true,
    });
    return buildVirtualHubSnapshot({
      files,
      locator,
      revision: paxCommitSha || null,
    });
  },

  async pushChanges(locator, changeSet, { env = process.env, currentSnapshot = null } = {}) {
    const apiBase = (env['RULEBOOK_GDRIVE_API_URL'] || 'https://www.googleapis.com/drive/v3').replace(/\/+$/, '');
    const uploadBase = (env['RULEBOOK_GDRIVE_UPLOAD_URL'] || 'https://www.googleapis.com/upload/drive/v3').replace(
      /\/+$/,
      '',
    );
    const auth = resolveGoogleDriveAuth(env);
    if (auth.kind !== 'bearer') {
      return {
        ok: false,
        transport: 'gdrive',
        revision: null,
        error: 'Google Drive write streaming requires an OAuth Bearer token (RULEBOOK_GDRIVE_TOKEN or GOOGLE_OAUTH_ACCESS_TOKEN).',
      };
    }

    const headers = { authorization: `Bearer ${auth.token}` };
    const driveId = String(locator.driveId);
    const metaRes = await fetchWithTimeout(
      `${apiBase}/files/${encodeURIComponent(driveId)}?fields=id,name,mimeType&supportsAllDrives=true`,
      { headers },
    );
    if (!metaRes.ok) {
      return {
        ok: false,
        transport: 'gdrive',
        revision: null,
        error: `Google Drive target "${driveId}" lookup failed (HTTP ${metaRes.status})`,
      };
    }
    const meta = await readMetadata(metaRes);

    // Archive file mode: upload updated `.tar.gz` or `.zip` atomically in 1 PATCH
    if (meta.mimeType !== 'application/vnd.google-apps.folder') {
      const nextFiles = computeNextFilesMap(currentSnapshot, changeSet);
      const isZip = String(meta.name || '').toLowerCase().endsWith('.zip');
      const payload = isZip ? createZipArchive(nextFiles) : createTarArchive(nextFiles, { gzip: true });
      const upRes = await fetchWithTimeout(
        `${uploadBase}/files/${encodeURIComponent(driveId)}?uploadType=media&supportsAllDrives=true`,
        {
          method: 'PATCH',
          headers: {
            ...headers,
            'content-type': isZip ? 'application/zip' : 'application/gzip',
          },
          body: payload,
        },
      );
      if (!upRes.ok) {
        return {
          ok: false,
          transport: 'gdrive',
          revision: null,
          error: `Google Drive archive update failed (HTTP ${upRes.status})`,
        };
      }
      const upJson = await readMetadata(upRes);
      return {
        ok: true,
        transport: 'gdrive',
        revision: upJson.md5Checksum || upJson.id || null,
        message: changeSet.message,
      };
    }

    // This adapter supports folder upserts only. Reject mixed batches before writing.
    if (changeSet.deletes?.length) {
      return {ok:false,transport:'gdrive',revision:null,error:'Google Drive folder changes cannot include deletions.'};
    }

    /** @type {Map<string, string>} */
    const folderIdCache = new Map([['', driveId]]);
    /** @param {string} folderRel @returns {Promise<string>} */
    const ensureFolder = async (folderRel) => {
      const cached = folderIdCache.get(folderRel);
      if (cached !== undefined) return cached;
      const parts = folderRel.split('/').filter(Boolean);
      let parentId = driveId;
      let built = '';
      for (const seg of parts) {
        built = built ? `${built}/${seg}` : seg;
        const previous = folderIdCache.get(built);
        if (previous !== undefined) {
          parentId = previous;
          continue;
        }
        const children = await listDriveChildren(apiBase, parentId, auth);
        const found = children.find(
          (c) => c.name === seg && c.mimeType === 'application/vnd.google-apps.folder',
        );
        if (found) {
          folderIdCache.set(built, found.id);
          parentId = found.id;
        } else {
          const createRes = await fetchWithTimeout(`${apiBase}/files?supportsAllDrives=true`, {
            method: 'POST',
            headers: { ...headers, 'content-type': 'application/json' },
            body: JSON.stringify({
              name: seg,
              mimeType: 'application/vnd.google-apps.folder',
              parents: [parentId],
            }),
          });
          if (!createRes.ok) {
            throw new Error(`Failed creating Drive folder "${built}" (HTTP ${createRes.status})`);
          }
          const created = await readMetadata(createRes);
          if (!created.id) throw new Error('Missing created folder identifier');
          folderIdCache.set(built, created.id);
          parentId = created.id;
        }
      }
      return parentId;
    };

    for (const [rel, content] of writeEntries(changeSet)) {
      const fullRel = prefixWithSubpath(locator.subpath, rel);
      const slash = fullRel.lastIndexOf('/');
      const parentRel = slash > 0 ? fullRel.slice(0, slash) : '';
      const fileName = slash > 0 ? fullRel.slice(slash + 1) : fullRel;
      const parentFolderId = await ensureFolder(parentRel);
      const siblings = await listDriveChildren(apiBase, parentFolderId, auth);
      const existing = siblings.find((s) => s.name === fileName && s.mimeType !== 'application/vnd.google-apps.folder');
      const mimeType = fileName.endsWith('.json') ? 'application/json' : 'text/markdown';

      if (existing) {
        const patchRes = await fetchWithTimeout(
          `${uploadBase}/files/${encodeURIComponent(existing.id)}?uploadType=media&supportsAllDrives=true`,
          {
            method: 'PATCH',
            headers: { ...headers, 'content-type': `${mimeType}; charset=utf-8` },
            body: content,
          },
        );
        if (!patchRes.ok) {
          return {
            ok: false,
            transport: 'gdrive',
            revision: null,
            error: `Failed updating Drive file "${fullRel}" (HTTP ${patchRes.status})`,
          };
        }
      } else {
        const boundary = `rulebook_boundary_${crypto.randomBytes(8).toString('hex')}`;
        const metaPart = JSON.stringify({ name: fileName, parents: [parentFolderId] });
        const multipartBody = [
          `--${boundary}`,
          'Content-Type: application/json; charset=UTF-8',
          '',
          metaPart,
          `--${boundary}`,
          `Content-Type: ${mimeType}; charset=UTF-8`,
          '',
          content,
          `--${boundary}--`,
        ].join('\r\n');
        const createRes = await fetchWithTimeout(
          `${uploadBase}/files?uploadType=multipart&supportsAllDrives=true`,
          {
            method: 'POST',
            headers: {
              ...headers,
              'content-type': `multipart/related; boundary=${boundary}`,
            },
            body: multipartBody,
          },
        );
        if (!createRes.ok) {
          return {
            ok: false,
            transport: 'gdrive',
            revision: null,
            error: `Failed creating Drive file "${fullRel}" (HTTP ${createRes.status})`,
          };
        }
      }
    }

    return {
      ok: true,
      transport: 'gdrive',
      revision: new Date().toISOString(),
      message: changeSet.message,
      url: `https://drive.google.com/drive/folders/${driveId}`,
    };
  },
};

// ============================================================================
// 6. S3 & Cloudflare R2 (`s3://bucket/key`, `r2://bucket/key`)
//    Zero-dep AWS SigV4 signed archive (.tar.gz/.zip) OR prefix object streaming
// ============================================================================

/** @param {HubLocator} locator @param {string} objectKey @returns {string} */
function buildS3ObjectUrl(locator, objectKey) {
  const cleanKey = String(objectKey || '').replace(/^\/+/, '');
  const encodedKey = cleanKey.split('/').filter(Boolean).map(encodeURIComponent).join('/');
  if (locator.endpoint) {
    const base = locator.endpoint.replace(/\/+$/, '');
    return `${base}/${encodeURIComponent(locator.bucket || '')}${encodedKey ? `/${encodedKey}` : ''}`;
  }
  const region = locator.region || 'us-east-1';
  return `https://${locator.bucket}.s3.${region}.amazonaws.com/${encodedKey}`;
}

/** @param {string} key @returns {boolean} */
function isArchiveObjectKey(key) {
  return /\.(tar\.gz|tgz|tar|zip)$/i.test(String(key || ''));
}

/** @param {HubLocator} locator @param {string} method @param {string} url @param {P.ObjectRequest} [options] @returns {Promise<Response>} */
async function s3SignedFetch(locator, method, url, { body = undefined, headers = {}, env = process.env } = {}) {
  const creds = resolveS3Credentials(locator.transport === 'r2' ? 'r2' : 's3', env);
  const finalHeaders = creds
    ? signAwsSigV4Headers({
        method,
        url,
        headers,
        body: body || Buffer.alloc(0),
        accessKeyId: creds.accessKeyId,
        secretAccessKey: creds.secretAccessKey,
        sessionToken: creds.sessionToken,
        region: locator.region || (locator.transport === 'r2' ? 'auto' : 'us-east-1'),
        service: 's3',
      })
    : headers;
  return fetchWithTimeout(url, { method, headers: finalHeaders, ...(body ? {body} : {}) });
}

/** @type {import('./types.mjs').HubTransportAdapter<import('./types.mjs').HubLocator>} */
export const S3StreamTransport = {
  id: 's3',
  label: 'AWS S3 & Cloudflare R2 SigV4 Stream',
  supportsWrite: true,
  canHandle: (loc) => loc.transport === 's3' || loc.transport === 'r2',

  async fetchSnapshot(locator, { env = process.env, previousSnapshot = null } = {}) {
    const key = String(locator.key || '');
    if (isArchiveObjectKey(key)) {
      const url = buildS3ObjectUrl(locator, key);
      const res = await s3SignedFetch(locator, 'GET', url, {
        headers: previousSnapshot?.etag ? { 'if-none-match': previousSnapshot.etag } : {},
        env,
      });
      if (res.status === 304 && previousSnapshot) {
        return { notModified: true, snapshot: previousSnapshot };
      }
      if (!res.ok) {
        throw new Error(`Failed to stream ${locator.transport.toUpperCase()} archive "${locator.canonical}" (HTTP ${res.status})`);
      }
      const buf = await readResponseBuffer(res);
      const { files, paxCommitSha } = extractAutoArchive(buf, {
        stripFirstComponent: 'auto',
        subpath: locator.subpath,
        filterHubFiles: true,
      });
      const etag = res.headers.get('etag');
      return buildVirtualHubSnapshot({
        files,
        locator,
        revision: paxCommitSha || (etag ? etag.replace(/"/g, '') : null),
        etag,
      });
    }

    // Prefix object mode via S3 ListObjectsV2 XML (`?list-type=2&prefix=...`)
    const prefix = key ? `${key.replace(/\/+$/, '')}/` : '';
    const baseBucketUrl = buildS3ObjectUrl(locator, '');
    const listUrl = new URL(baseBucketUrl);
    listUrl.searchParams.set('list-type', '2');
    if (prefix) listUrl.searchParams.set('prefix', prefix);

    const keyMatches = await collectPages('bucket', async token => {
      if (token) listUrl.searchParams.set('continuation-token', token);
      const listRes = await s3SignedFetch(locator, 'GET', listUrl.toString(), { env });
      if (!listRes.ok) {
        throw new Error(`Failed listing ${locator.transport.toUpperCase()} prefix "${locator.canonical}" (HTTP ${listRes.status})`);
      }
      return bucketPage(await listRes.text());
    });

    const cleanSub = (locator.subpath || '').replace(/^\/+|\/+$/g, '');
    /** @type {Array<{ objectKey: string, rel: string }>} */
    const targets = [];
    for (const objKey of new Set(keyMatches)) {
      if (!objKey.startsWith(prefix)) continue;
      let rel = objKey.slice(prefix.length);
      if (cleanSub) {
        if (!rel.startsWith(`${cleanSub}/`)) continue;
        rel = rel.slice(cleanSub.length + 1);
      }
      const norm = normalizeVirtualRelPath(rel);
      if (!norm || !isHubRelevantRelPath(norm)) continue;
      targets.push({ objectKey: objKey, rel: norm });
    }

    /** @type {Record<string, string>} */
    const files = {};
    // Large listings must not open a connection per object simultaneously.
    const pending = targets.values();
    async function download() {
      for (const t of pending) {
        const objRes = await s3SignedFetch(locator, 'GET', buildS3ObjectUrl(locator, t.objectKey), { env });
        if (!objRes.ok) {
          throw new Error(`Failed reading ${locator.transport.toUpperCase()} object "${t.objectKey}" (HTTP ${objRes.status})`);
        }
        files[t.rel] = await objRes.text();
      }
    }
    await Promise.all(Array.from({length:Math.min(8,targets.length)}, download));

    return buildVirtualHubSnapshot({
      files,
      locator,
    });
  },

  async pushChanges(locator, changeSet, { env = process.env, currentSnapshot = null } = {}) {
    const key = String(locator.key || '');
    if (isArchiveObjectKey(key)) {
      const nextFiles = computeNextFilesMap(currentSnapshot, changeSet);
      const isZip = key.toLowerCase().endsWith('.zip');
      const payload = isZip ? createZipArchive(nextFiles) : createTarArchive(nextFiles, { gzip: true });
      const url = buildS3ObjectUrl(locator, key);
      const putRes = await s3SignedFetch(locator, 'PUT', url, {
        body: payload,
        headers: { 'content-type': isZip ? 'application/zip' : 'application/gzip' },
        env,
      });
      if (!putRes.ok) {
        return {
          ok: false,
          transport: locator.transport,
          revision: null,
          error: `Failed uploading ${locator.transport.toUpperCase()} bundle "${locator.canonical}" (HTTP ${putRes.status})`,
        };
      }
      const etag = putRes.headers.get('etag')?.replace(/"/g, '') || null;
      return {
        ok: true,
        transport: locator.transport,
        revision: etag,
        message: changeSet.message,
        url: locator.canonical,
      };
    }

    const prefix = key ? `${key.replace(/\/+$/, '')}/` : '';
    for (const [rel, content] of writeEntries(changeSet)) {
      const objKey = `${prefix}${prefixWithSubpath(locator.subpath, rel)}`;
      const putRes = await s3SignedFetch(locator, 'PUT', buildS3ObjectUrl(locator, objKey), {
        body: Buffer.from(content, 'utf8'),
        headers: { 'content-type': rel.endsWith('.json') ? 'application/json' : 'text/markdown; charset=utf-8' },
        env,
      });
      if (!putRes.ok) {
        return {
          ok: false,
          transport: locator.transport,
          revision: null,
          error: `Failed writing ${locator.transport.toUpperCase()} object "${objKey}" (HTTP ${putRes.status})`,
        };
      }
    }
    for (const del of changeSet.deletes || []) {
      const objKey = `${prefix}${prefixWithSubpath(locator.subpath, del)}`;
      const deleted=await s3SignedFetch(locator, 'DELETE', buildS3ObjectUrl(locator, objKey), { env });
      if (!deleted.ok) {
        return {ok:false,transport:locator.transport,revision:null,
          error:`Failed deleting ${locator.transport.toUpperCase()} object "${objKey}" (HTTP ${deleted.status})`};
      }
    }
    return {
      ok: true,
      transport: locator.transport,
      revision: new Date().toISOString(),
      message: changeSet.message,
      url: locator.canonical,
    };
  },
};

// ============================================================================
// 7. Generic HTTPS Archive or Static Manifest Directory (`https://...`)
//    Streams `.tar.gz` / `.tgz` / `.tar` / `.zip` OR static `rulebook-hub.json` trees
// ============================================================================

/** @type {import('./types.mjs').HubTransportAdapter<import('./types.mjs').HubLocator>} */
export const HttpsStreamTransport = {
  id: 'https',
  label: 'HTTPS Archive & Static Manifest Stream',
  supportsWrite: false,
  canHandle: (loc) => loc.transport === 'https',

  async fetchSnapshot(locator, { env = process.env, previousSnapshot = null } = {}) {
    const rawUrl = String(locator.url);
    const bearer = (env['RULEBOOK_HTTP_BEARER_TOKEN'] || '').trim();
    const baseHeaders = {
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
    };

    const parsedUrl = new URL(rawUrl);
    const looksLikeArchive = /\.(tar\.gz|tgz|tar|zip)$/i.test(parsedUrl.pathname);

    if (looksLikeArchive) {
      const res = await fetchWithTimeout(rawUrl, {
        headers: {
          ...baseHeaders,
          ...(previousSnapshot?.etag ? { 'if-none-match': previousSnapshot.etag } : {}),
        },
      });
      if (res.status === 304 && previousSnapshot) {
        return { notModified: true, snapshot: previousSnapshot };
      }
      if (!res.ok) {
        throw new Error(`Failed to stream HTTPS hub archive "${rawUrl}" (HTTP ${res.status})`);
      }
      const buf = await readResponseBuffer(res);
      const { files, paxCommitSha } = extractAutoArchive(buf, {
        stripFirstComponent: 'auto',
        subpath: locator.subpath,
        filterHubFiles: true,
      });
      const etag = res.headers.get('etag');
      return buildVirtualHubSnapshot({
        files,
        locator,
        revision: paxCommitSha || (etag ? etag.replace(/"/g, '') : null),
        etag,
      });
    }

    // Static JSON manifest endpoint (`.../rulebook-hub.json` or base directory URL)
    const manifestUrl = parsedUrl.pathname.endsWith('/rulebook-hub.json')
      ? rawUrl
      : `${rawUrl.replace(/\/+$/, '')}/rulebook-hub.json`;
    const baseDirUrl = manifestUrl.slice(0, manifestUrl.length - '/rulebook-hub.json'.length);

    const manRes = await fetchWithTimeout(manifestUrl, {
      headers: {
        ...baseHeaders,
        ...(previousSnapshot?.etag ? { 'if-none-match': previousSnapshot.etag } : {}),
      },
    });
    if (manRes.status === 304 && previousSnapshot) {
      return { notModified: true, snapshot: previousSnapshot };
    }
    if (!manRes.ok) {
      throw new Error(`Failed to fetch HTTPS hub manifest "${manifestUrl}" (HTTP ${manRes.status})`);
    }
    const manifestText = await manRes.text();
    const manifestObj = readManifestIndex(manifestText);
    /** @type {Record<string, string>} */
    const files = { 'rulebook-hub.json': manifestText };

    // Discover packs from `manifest.packs` index (if listed) or `defaultPacks` + `requiredPacks`
    const packQueue = [
      ...new Set([
        ...(Array.isArray(manifestObj.packs) ? manifestObj.packs : []),
        ...(Array.isArray(manifestObj.defaultPacks) ? manifestObj.defaultPacks : ['base']),
        ...(Array.isArray(manifestObj.requiredPacks) ? manifestObj.requiredPacks : []),
      ].map(String)),
    ];
    /** @type {Set<string>} */
    const seenPacks = new Set();
    const ruleRels = new Set(Array.isArray(manifestObj.rules) ? manifestObj.rules.map(String) : []);
    const policyRels = new Set(Array.isArray(manifestObj.policies) ? manifestObj.policies.map(String) : []);

    // Array iteration visits parents appended below without shifting all queued packs.
    for (const packName of packQueue) {
      if (seenPacks.has(packName) || packName.includes(':')) continue;
      seenPacks.add(packName);
      const packRel = `packs/${packName}.json`;
      const packRes = await fetchWithTimeout(`${baseDirUrl}/${packRel}`, { headers: baseHeaders });
      if (!packRes.ok) continue;
      const packText = await packRes.text();
      files[packRel] = packText;
      const packObj = readPackIndex(packText);
      for (const parent of packObj.extends || []) {
        if (typeof parent === 'string' && !parent.includes(':') && !seenPacks.has(parent)) {
          packQueue.push(parent);
        }
      }
      for (const r of packObj.rules || []) {
        ruleRels.add(String(r).replace(/^rules\//, ''));
      }
      for (const p of packObj.policies || []) {
        const clean = String(p).replace(/^policies\//, '');
        policyRels.add(clean.endsWith('.json') ? clean : `${clean}.json`);
      }
    }

    await Promise.all([
      ...[...ruleRels].map(async (r) => {
        const rel = `rules/${r}`;
        const rRes = await fetchWithTimeout(`${baseDirUrl}/${rel}`, { headers: baseHeaders });
        if (rRes.ok) files[rel] = await rRes.text();
      }),
      ...[...policyRels].map(async (p) => {
        const rel = `policies/${p}`;
        const pRes = await fetchWithTimeout(`${baseDirUrl}/${rel}`, { headers: baseHeaders });
        if (pRes.ok) files[rel] = await pRes.text();
      }),
    ]);

    const etag = manRes.headers.get('etag');
    return buildVirtualHubSnapshot({
      files,
      locator,
      revision: etag ? etag.replace(/"/g, '') : null,
      etag,
    });
  },
};

/** @type {ReadonlyArray<import('./types.mjs').HubTransportAdapter<import('./types.mjs').HubLocator>>} */
export const ALL_STREAM_TRANSPORTS = Object.freeze([
  GitHubStreamTransport,
  GistStreamTransport,
  GitLabStreamTransport,
  SshStreamTransport,
  GoogleDriveStreamTransport,
  S3StreamTransport,
  HttpsStreamTransport,
]);
