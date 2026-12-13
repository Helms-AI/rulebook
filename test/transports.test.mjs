import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { Worker } from 'node:worker_threads';

import {
  clearStreamSnapshotCache,
  createTarArchive,
  createZipArchive,
  extractTarEntries,
  extractZipEntries,
  listSupportedTransports,
  parseHubLocator,
  pushHubChanges,
  streamHubSnapshot,
} from '../lib/transports/index.mjs';
import {
  configureHubInheritance,
  exportGlobalToHub,
  initHub,
  listHubCatalog,
  pullHubRules,
  readHubRule,
  resolveHub,
  searchHubRules,
  storeHubPolicy,
  storeHubRule,
  subscribeToHub,
} from '../lib/hub.mjs';
import { initRepo } from '../lib/compiler.mjs';
import { initGlobal, upsertGlobalRule } from '../lib/global.mjs';
import { bootstrapRulebook } from '../lib/bootstrap.mjs';
import { evaluateCommandAgainstPolicies, loadEffectivePolicies, upsertPolicy } from '../lib/policy.mjs';
import { globalCacheDir } from '../lib/config.mjs';

function makeSandbox() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rulebook-transports-test-'));
  const home = path.join(base, 'home');
  fs.mkdirSync(home, { recursive: true });
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    RULEBOOK_HOME: path.join(home, '.config', 'rulebook'),
    CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
    CODEX_HOME: path.join(home, '.codex'),
    GEMINI_CONFIG_DIR: path.join(home, '.gemini', 'config'),
    HARNESS_SPI_HOME: path.join(home, '.config', 'harness-spi'),
    RULEBOOK_DISABLE_KEYCHAIN_AUTH: '1',
    GIT_AUTHOR_NAME: 'Rulebook Transport Test',
    GIT_AUTHOR_EMAIL: 'transports@example.com',
    GIT_COMMITTER_NAME: 'Rulebook Transport Test',
    GIT_COMMITTER_EMAIL: 'transports@example.com',
  };
  return { base, home, env };
}

/**
 * Start a multi-provider mock HTTP server in a separate Worker thread so synchronous
 * `Atomics.wait` transport calls on the main thread can talk to it over real loopback TCP without deadlocking.
 */
function startMockProviderWorker(initialHubFiles) {
  const workerCode = `
    import http from 'node:http';
    import zlib from 'node:zlib';
    import { parentPort, workerData } from 'node:worker_threads';
    import { createTarArchive, createZipArchive } from ${JSON.stringify(new URL('../lib/transports/archive.mjs', import.meta.url).href)};

    const ghRepos = new Map();
    ghRepos.set('acme/team-hub', {
      defaultBranch: 'main',
      sha: '1111111111111111111111111111111111111111',
      files: { ...workerData.initialHubFiles },
    });

    const gists = new Map();
    gists.set('secret999', {
      version: 'gistrev1',
      files: {
        'focus.md': {
          content: '---\\ndescription: "Personal Gist rule"\\nmode: always\\n---\\n\\nAlways prefer pure functions in Gists.\\n',
        },
      },
    });

    const glRepos = new Map();
    glRepos.set('acme/platform/rules-hub', {
      sha: '2222222222222222222222222222222222222222',
      files: { ...workerData.initialHubFiles },
    });

    const driveFolders = new Map();
    driveFolders.set('folder-root', {
      id: 'folder-root',
      name: 'drive-team-hub',
      mimeType: 'application/vnd.google-apps.folder',
      files: { ...workerData.initialHubFiles },
    });

    const s3Objects = new Map();
    // Pre-populate S3 archive object and R2 prefix objects
    s3Objects.set('acme-s3/hub.tar.gz', {
      etag: '"s3etag1"',
      isBinary: true,
      buf: createTarArchive(workerData.initialHubFiles, { gzip: true }),
    });
    for (const [rel, text] of Object.entries(workerData.initialHubFiles)) {
      s3Objects.set('helms-r2/team-prefix/' + rel, {
        etag: '"r2etag"',
        isBinary: false,
        text,
      });
    }

    let commitCounter = 2;
    function nextSha() {
      commitCounter += 1;
      return String(commitCounter).padStart(40, '0');
    }

    function prefixRoot(files, prefix) {
      const out = {};
      for (const [k, v] of Object.entries(files)) out[prefix + '/' + k] = v;
      return out;
    }

    function readBody(req) {
      return new Promise((resolve) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(Buffer.from(c)));
        req.on('end', () => resolve(Buffer.concat(chunks)));
      });
    }

    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const p = url.pathname;

      // --- GitHub Mock Endpoints ---
      let m = p.match(/^\\/gh\\/repos\\/([^/]+\\/[^/]+)$/);
      if (m && req.method === 'GET') {
        const repo = ghRepos.get(m[1]) || { defaultBranch: 'main', sha: null, files: {} };
        if (!ghRepos.has(m[1])) ghRepos.set(m[1], repo);
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ full_name: m[1], default_branch: repo.defaultBranch }));
        return;
      }

      m = p.match(/^\\/gh\\/repos\\/([^/]+\\/[^/]+)\\/commits\\/([^/]+)$/);
      if (m && req.method === 'GET') {
        const repo = ghRepos.get(m[1]);
        if (!repo || !repo.sha) {
          res.statusCode = 404;
          res.end('{}');
          return;
        }
        const etag = '"' + repo.sha + '"';
        if (req.headers['if-none-match'] === etag) {
          res.statusCode = 304;
          res.end();
          return;
        }
        res.setHeader('etag', etag);
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ sha: repo.sha }));
        return;
      }

      m = p.match(/^\\/gh\\/repos\\/([^/]+\\/[^/]+)\\/tarball\\/([^/]+)$/);
      if (m && req.method === 'GET') {
        const repo = ghRepos.get(m[1]);
        const tarGz = createTarArchive(prefixRoot(repo.files, 'hub-' + repo.sha.slice(0, 7)), { gzip: true });
        res.setHeader('content-type', 'application/gzip');
        res.end(tarGz);
        return;
      }

      m = p.match(/^\\/gh\\/repos\\/([^/]+\\/[^/]+)\\/git\\/ref\\/heads\\/([^/]+)$/);
      if (m && req.method === 'GET') {
        const repo = ghRepos.get(m[1]);
        if (!repo || !repo.sha) {
          res.statusCode = 409;
          res.end(JSON.stringify({ message: 'Git Repository is empty.' }));
          return;
        }
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ object: { sha: repo.sha } }));
        return;
      }

      m = p.match(/^\\/gh\\/repos\\/([^/]+\\/[^/]+)\\/contents\\/(.+)$/);
      if (m && req.method === 'PUT') {
        const body = JSON.parse((await readBody(req)).toString('utf8'));
        const repo = ghRepos.get(m[1]) || { defaultBranch: body.branch || 'main', sha: null, files: {} };
        repo.files[decodeURIComponent(m[2])] = Buffer.from(body.content, 'base64').toString('utf8');
        repo.sha = nextSha();
        ghRepos.set(m[1], repo);
        res.statusCode = 201;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ commit: { sha: repo.sha } }));
        return;
      }

      m = p.match(/^\\/gh\\/repos\\/([^/]+\\/[^/]+)\\/git\\/commits\\/([^/]+)$/);
      if (m && req.method === 'GET') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ sha: m[2], tree: { sha: 'tree-' + m[2] } }));
        return;
      }

      m = p.match(/^\\/gh\\/repos\\/([^/]+\\/[^/]+)\\/git\\/trees$/);
      if (m && req.method === 'POST') {
        const body = JSON.parse((await readBody(req)).toString('utf8'));
        const repo = ghRepos.get(m[1]);
        for (const item of body.tree || []) {
          if (item.sha === null) delete repo.files[item.path];
          else repo.files[item.path] = item.content;
        }
        res.statusCode = 201;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ sha: 'new-tree-sha' }));
        return;
      }

      m = p.match(/^\\/gh\\/repos\\/([^/]+\\/[^/]+)\\/git\\/commits$/);
      if (m && req.method === 'POST') {
        const sha = nextSha();
        res.statusCode = 201;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ sha }));
        return;
      }

      m = p.match(/^\\/gh\\/repos\\/([^/]+\\/[^/]+)\\/git\\/refs\\/heads\\/([^/]+)$/);
      if (m && req.method === 'PATCH') {
        const body = JSON.parse((await readBody(req)).toString('utf8'));
        const repo = ghRepos.get(m[1]);
        repo.sha = body.sha;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ object: { sha: repo.sha } }));
        return;
      }

      // --- Gist Mock Endpoints ---
      m = p.match(/^\\/gh\\/gists\\/([^/]+)$/);
      if (m && req.method === 'GET') {
        const gist = gists.get(m[1]);
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({
          id: m[1],
          html_url: 'https://gist.github.com/' + m[1],
          history: [{ version: gist.version }],
          files: gist.files,
        }));
        return;
      }
      if (m && req.method === 'PATCH') {
        const body = JSON.parse((await readBody(req)).toString('utf8'));
        const gist = gists.get(m[1]);
        for (const [fname, val] of Object.entries(body.files || {})) {
          if (val === null) delete gist.files[fname];
          else gist.files[fname] = { content: val.content };
        }
        gist.version = 'gistrev2';
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({
          id: m[1],
          html_url: 'https://gist.github.com/' + m[1],
          history: [{ version: gist.version }],
          files: gist.files,
        }));
        return;
      }

      // --- GitLab Mock Endpoints ---
      m = p.match(/^\\/gl\\/projects\\/([^/]+)\\/repository\\/archive\\.tar\\.gz$/);
      if (m && req.method === 'GET') {
        const ns = decodeURIComponent(m[1]);
        const gl = glRepos.get(ns);
        const tarGz = createTarArchive(prefixRoot(gl.files, 'gl-root'), { gzip: true });
        res.setHeader('x-gitlab-commit-id', gl.sha);
        res.setHeader('content-type', 'application/gzip');
        res.end(tarGz);
        return;
      }
      m = p.match(/^\\/gl\\/projects\\/([^/]+)\\/repository\\/commits$/);
      if (m && req.method === 'POST') {
        const ns = decodeURIComponent(m[1]);
        const gl = glRepos.get(ns);
        const body = JSON.parse((await readBody(req)).toString('utf8'));
        for (const act of body.actions || []) {
          if (act.action === 'delete') delete gl.files[act.file_path];
          else gl.files[act.file_path] = act.content;
        }
        gl.sha = nextSha();
        res.statusCode = 201;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ id: gl.sha, web_url: 'https://gitlab.example/' + ns }));
        return;
      }

      // --- Google Drive Mock Endpoints (shared zip download + Drive v3 folder metadata/files) ---
      if (p === '/gdrive-uc' && req.method === 'GET') {
        const zipBuf = createZipArchive(prefixRoot(workerData.initialHubFiles, 'drive-zip-hub'));
        res.setHeader('content-type', 'application/zip');
        res.end(zipBuf);
        return;
      }

      if (p === '/gdrive/files/folder-root' && req.method === 'GET') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({
          id: 'folder-root',
          name: 'drive-team-hub',
          mimeType: 'application/vnd.google-apps.folder',
        }));
        return;
      }

      if (p === '/gdrive/files' && req.method === 'GET') {
        const q = url.searchParams.get('q') || '';
        const parentMatch = q.match(/'([^']+)' in parents/);
        const parentId = parentMatch ? parentMatch[1] : 'folder-root';
        const folder = driveFolders.get('folder-root');
        const prefix = parentId === 'folder-root' ? '' : parentId.slice('dir:'.length) + '/';
        const childDirs = new Set();
        const items = [];
        for (const rel of Object.keys(folder.files)) {
          if (!rel.startsWith(prefix)) continue;
          const rest = rel.slice(prefix.length);
          const slash = rest.indexOf('/');
          if (slash > 0) {
            const subDir = rest.slice(0, slash);
            const fullSub = prefix + subDir;
            if (!childDirs.has(fullSub)) {
              childDirs.add(fullSub);
              items.push({
                id: 'dir:' + fullSub,
                name: subDir,
                mimeType: 'application/vnd.google-apps.folder',
              });
            }
          } else {
            items.push({
              id: 'file:' + rel,
              name: rest,
              mimeType: 'text/plain',
              md5Checksum: 'md5-' + rel.length,
            });
          }
        }
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ files: items }));
        return;
      }

      m = p.match(/^\\/gdrive\\/files\\/(.+)$/);
      if (m && req.method === 'GET' && url.searchParams.get('alt') === 'media') {
        const id = decodeURIComponent(m[1]);
        const rel = id.replace(/^file:/, '');
        const folder = driveFolders.get('folder-root');
        res.setHeader('content-type', 'text/plain; charset=utf-8');
        res.end(folder.files[rel] || '');
        return;
      }

      // --- S3 / Cloudflare R2 SigV4 Mock Endpoints ---
      m = p.match(/^\\/s3\\/([^/]+)(?:\\/(.+))?$/);
      if (m) {
        // Verify AWS4-HMAC-SHA256 Authorization header is present when credentials configured
        const authHdr = req.headers['authorization'] || '';
        if (!authHdr.startsWith('AWS4-HMAC-SHA256 ')) {
          res.statusCode = 403;
          res.end('Missing SigV4 signature');
          return;
        }
        const bucket = decodeURIComponent(m[1]);
        const key = m[2] ? m[2].split('/').map(decodeURIComponent).join('/') : '';
        if (req.method === 'GET' && url.searchParams.get('list-type') === '2') {
          const pref = url.searchParams.get('prefix') || '';
          const keys = [];
          for (const full of s3Objects.keys()) {
            if (full.startsWith(bucket + '/' + pref)) {
              keys.push(full.slice(bucket.length + 1));
            }
          }
          const xml = '<?xml version="1.0"?><ListBucketResult>' +
            keys.map((k) => '<Contents><Key>' + k + '</Key></Contents>').join('') +
            '</ListBucketResult>';
          res.setHeader('content-type', 'application/xml');
          res.end(xml);
          return;
        }
        if (req.method === 'GET') {
          const obj = s3Objects.get(bucket + '/' + key);
          if (!obj) {
            res.statusCode = 404;
            res.end('Not found');
            return;
          }
          res.setHeader('etag', obj.etag);
          res.end(obj.isBinary ? obj.buf : obj.text);
          return;
        }
        if (req.method === 'PUT') {
          const buf = await readBody(req);
          s3Objects.set(bucket + '/' + key, { etag: '"s3etag2"', isBinary: true, buf });
          res.setHeader('etag', '"s3etag2"');
          res.end('');
          return;
        }
      }

      // --- HTTPS Static ZIP & Static Manifest Endpoints ---
      if (p === '/static/hub.zip' && req.method === 'GET') {
        res.setHeader('etag', '"zipetag1"');
        res.setHeader('content-type', 'application/zip');
        res.end(createZipArchive(workerData.initialHubFiles));
        return;
      }

      if (p.startsWith('/static-dir/') && req.method === 'GET') {
        const rel = p.slice('/static-dir/'.length);
        const content = workerData.initialHubFiles[rel];
        if (!content) {
          res.statusCode = 404;
          res.end('404');
          return;
        }
        res.setHeader('content-type', rel.endsWith('.json') ? 'application/json' : 'text/markdown');
        res.end(content);
        return;
      }

      res.statusCode = 404;
      res.end('Not found: ' + p);
    });

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      parentPort.postMessage({ port: addr.port });
    });
    parentPort.on('message', (msg) => {
      if (msg === 'close') server.close(() => process.exit(0));
    });
  `;

  return new Promise((resolve, reject) => {
    const worker = new Worker(workerCode, {
      eval: true,
      workerData: { initialHubFiles },
    });
    worker.once('message', ({ port }) => {
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        stop: () =>
          new Promise((done) => {
            worker.once('exit', () => done());
            worker.postMessage('close');
          }),
      });
    });
    worker.once('error', reject);
  });
}

const SAMPLE_HUB_FILES = {
  'rulebook-hub.json': JSON.stringify(
    {
      version: 2,
      name: 'streamed-team-hub',
      description: 'Cloneless streamed engineering hub',
      initialized: true,
      defaultPacks: ['base'],
      requiredPacks: [],
      extends: [],
    },
    null,
    2,
  ),
  'packs/base.json': JSON.stringify(
    {
      name: 'base',
      description: 'Base pack with rule and policy',
      extends: [],
      rules: ['global/architecture.md'],
      policies: ['guardrails.json'],
    },
    null,
    2,
  ),
  'rules/global/architecture.md': [
    '---',
    'description: "Streamed architecture invariant"',
    'mode: always',
    'locked: true',
    '---',
    '',
    'Always program to interfaces and stream hubs without local git clones.',
    '',
  ].join('\n'),
  'policies/guardrails.json': JSON.stringify(
    {
      version: 1,
      id: 'guardrails',
      description: 'Block git commit --no-verify',
      locked: true,
      rules: [
        {
          kind: 'command',
          pattern: ['git', 'commit', '--no-verify'],
          decision: 'forbidden',
          justification: 'Never bypass pre-commit checks.',
        },
      ],
    },
    null,
    2,
  ),
};

test('in-memory tar.gz (with PAX >100-char paths) and zip codecs round-trip losslessly and reject traversal', () => {
  const deepPath = `rules/${'nested-domain-segment/'.repeat(6)}deep-rule.md`;
  const source = {
    'prefix-root/rulebook-hub.json': SAMPLE_HUB_FILES['rulebook-hub.json'],
    [`prefix-root/${deepPath}`]: '---\ndescription: "Deep rule"\nmode: always\n---\n\nDeep body.\n',
    'prefix-root/ignored/not-a-hub-file.txt': 'ignored',
  };

  const tarGz = createTarArchive(source, { gzip: true });
  const extractedTar = extractTarEntries(tarGz, { stripFirstComponent: true });
  assert.equal(extractedTar.files.has('rulebook-hub.json'), true);
  assert.equal(extractedTar.files.has(deepPath), true);
  assert.equal(extractedTar.files.has('ignored/not-a-hub-file.txt'), false);

  const zipBuf = createZipArchive(source);
  const extractedZip = extractZipEntries(zipBuf, { stripFirstComponent: 'auto' });
  assert.equal(extractedZip.files.has('rulebook-hub.json'), true);
  assert.equal(extractedZip.files.has(deepPath), true);
  assert.equal(extractedZip.files.has('ignored/not-a-hub-file.txt'), false);
});

test('parseHubLocator normalizes GitHub, Gist, GitLab, SSH, Google Drive, S3, Cloudflare R2, and HTTPS URIs', () => {
  const gh = parseHubLocator('github:ryanhelms/personal-rulebook-hub@main#sub/hub');
  assert.equal(gh.transport, 'github');
  assert.equal(gh.owner, 'ryanhelms');
  assert.equal(gh.repo, 'personal-rulebook-hub');
  assert.equal(gh.ref, 'main');
  assert.equal(gh.subpath, 'sub/hub');

  const ghUrl = parseHubLocator('https://github.com/acme/monorepo/tree/v2/packages/rules-hub');
  assert.equal(ghUrl.transport, 'github');
  assert.equal(ghUrl.ref, 'v2');
  assert.equal(ghUrl.subpath, 'packages/rules-hub');

  const gist = parseHubLocator('https://gist.github.com/ryanhelms/abcdef1234567890');
  assert.equal(gist.transport, 'gist');
  assert.equal(gist.gistId, 'abcdef1234567890');

  const gl = parseHubLocator('gitlab:acme/platform/sec-rules@release#hub');
  assert.equal(gl.transport, 'gitlab');
  assert.equal(gl.namespace, 'acme/platform/sec-rules');
  assert.equal(gl.ref, 'release');
  assert.equal(gl.subpath, 'hub');

  const ssh = parseHubLocator('ssh://git@nas.local:2222/srv/rulebook-hub@main');
  assert.equal(ssh.transport, 'ssh');
  assert.equal(ssh.user, 'git');
  assert.equal(ssh.host, 'nas.local');
  assert.equal(ssh.port, 2222);
  assert.equal(ssh.remotePath, '/srv/rulebook-hub');
  assert.equal(ssh.ref, 'main');

  const gdFolder = parseHubLocator('https://drive.google.com/drive/folders/1FolderAbcXYZ?usp=sharing');
  assert.equal(gdFolder.transport, 'gdrive');
  assert.equal(gdFolder.driveKind, 'folder');
  assert.equal(gdFolder.driveId, '1FolderAbcXYZ');

  const s3 = parseHubLocator('s3://acme-rules/team/hub.tar.gz');
  assert.equal(s3.transport, 's3');
  assert.equal(s3.bucket, 'acme-rules');
  assert.equal(s3.key, 'team/hub.tar.gz');

  const r2 = parseHubLocator('r2://helms-rules/hub.tar.gz?account_id=cfacct99');
  assert.equal(r2.transport, 'r2');
  assert.equal(r2.endpoint, 'https://cfacct99.r2.cloudflarestorage.com');

  const https = parseHubLocator('https://rules.example.com/v1/rulebook-hub.json');
  assert.equal(https.transport, 'https');

  assert.equal(listSupportedTransports().length, 8);
});

test('All 7 cloneless streaming transports (GitHub, Gist, GitLab, SSH, GDrive, S3/R2, HTTPS) stream reads & writes with zero local git clone', async () => {
  clearStreamSnapshotCache();
  const { base, env: baseEnv } = makeSandbox();
  const mockServer = await startMockProviderWorker(SAMPLE_HUB_FILES);

  // Create a local directory + fake ssh script to test OpenSSH tar read & write streaming hermetically
  const remoteSshHubDir = path.join(base, 'remote-ssh-box-hub');
  assert.equal(initHub(remoteSshHubDir, { name: 'homelab-ssh-hub', register: false, env: baseEnv }).ok, true);
  const fakeSshBin = path.join(base, 'fake-ssh.sh');
  fs.writeFileSync(
    fakeSshBin,
    ['#!/bin/sh', '# Strip ssh flags (-o BatchMode=yes, -p port, host) and run remote command via sh -c', 'while [ $# -gt 1 ]; do shift; done', 'exec /bin/sh -c "$1"', ''].join('\n'),
    { mode: 0o755 },
  );

  const env = {
    ...baseEnv,
    RULEBOOK_GITHUB_API_URL: `${mockServer.baseUrl}/gh`,
    RULEBOOK_GITHUB_TOKEN: 'gh-test-token',
    RULEBOOK_GITLAB_API_URL: `${mockServer.baseUrl}/gl`,
    RULEBOOK_GITLAB_TOKEN: 'gl-test-token',
    RULEBOOK_GDRIVE_API_URL: `${mockServer.baseUrl}/gdrive`,
    RULEBOOK_GDRIVE_DOWNLOAD_URL: `${mockServer.baseUrl}/gdrive-uc`,
    RULEBOOK_S3_ENDPOINT: `${mockServer.baseUrl}/s3`,
    AWS_ACCESS_KEY_ID: 'AKIAIOSFODNN7EXAMPLE',
    AWS_SECRET_ACCESS_KEY: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    R2_ACCESS_KEY_ID: 'R2KEYEXAMPLE',
    R2_SECRET_ACCESS_KEY: 'R2SECRETEXAMPLE',
    RULEBOOK_SSH_BIN: fakeSshBin,
    RULEBOOK_SSH_SKIP_GIT_ARCHIVE: '1',
  };

  try {
    // 1. GitHub: cloneless read, browse, search, cloneless storeHubRule + storeHubPolicy, and zero cache dir!
    const repoA = path.join(base, 'consumer-repo');
    fs.mkdirSync(repoA, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoA, env, stdio: 'ignore' });
    assert.equal(initRepo(repoA, { harnesses: ['claude', 'codex', 'antigravity'] }).ok, true);

    const ghSub = subscribeToHub({
      repoRoot: repoA,
      scope: 'project',
      hubRemote: 'github:acme/team-hub',
      packs: ['base'],
      pull: true,
      env,
    });
    assert.equal(ghSub.ok, true);
    assert.ok(ghSub.hubDir.startsWith('stream://github/streamed-team-hub@'));
    // Verify ZERO git clone was created in ~/.config/rulebook/cache/
    assert.equal(fs.existsSync(globalCacheDir(env)), false);
    // Verify rule & executable policy were materialized and compiled cleanly
    assert.ok(fs.readFileSync(path.join(repoA, 'AGENTS.md'), 'utf8').includes('stream hubs without local git clones'));
    const effPolicies = loadEffectivePolicies({ repoRoot: repoA, env }).policies;
    const polEval = evaluateCommandAgainstPolicies(['git', 'commit', '--no-verify'], effPolicies);
    assert.equal(polEval.decision, 'deny');

    // Cloneless write (`storeHubRule` + `storeHubPolicy`) directly to GitHub without any local clone!
    const storedRule = storeHubRule('github:acme/team-hub', {
      name: 'stacks/workers.md',
      mode: 'always',
      description: 'Cloudflare Workers rule',
      body: 'Prefer Web-standard Fetch handlers.',
      pack: 'base',
      env,
    });
    assert.equal(storedRule.ok, true);
    assert.equal(storedRule.streamedWrite, true);

    const storedPol = storeHubPolicy('github:acme/team-hub', {
      id: 'network-lock',
      description: 'Deny raw metadata IP',
      pack: 'base',
      rules: [{ kind: 'network', host: '169.254.169.254', protocol: 'http', decision: 'forbidden' }],
      env,
    });
    assert.equal(storedPol.ok, true);
    assert.equal(storedPol.streamedWrite, true);

    const team = 'github:acme/team-hub';
    const promoteRule = {fromRepoRoot:repoA,fromRepoRule:'promote.md',linkLocal:true,env};
    const source = path.join(repoA,'.rules','promote.md');
    fs.writeFileSync(source,'---\nmode: always\n---\nKeep builds reproducible.\n');
    assert.equal(storeHubRule(team,{...promoteRule,dryRun:true}).action,'create');
    assert.ok(fs.existsSync(source));
    const promoted = storeHubRule(team,promoteRule);
    assert.ok(promoted.linkedLocal?.ok,JSON.stringify(promoted));
    assert.equal(fs.existsSync(source),false);
    assert.match(fs.readFileSync(path.join(repoA,'.rules/hub/streamed-team-hub/promote.md'),'utf8'),/reproducible/);
    const revised = {name:'promote.md',mode:'always',body:'Keep builds reproducible and tested.',env};
    assert.equal(storeHubRule(team,{...revised,dryRun:true}).action,'update');
    assert.equal(storeHubRule(team,revised).action,'updated');

    const guard = {id:'local-check',rules:[{kind:'command',pattern:['format'],decision:'prompt'}]};
    assert.ok(upsertPolicy({...guard,scope:'project',repoRoot:repoA,env}).ok);
    const promotePolicy = {fromRepoRoot:repoA,fromPolicyId:guard.id,fromScope:'project',linkLocal:true,pack:'base',env};
    assert.equal(storeHubPolicy(team,{...promotePolicy,dryRun:true}).action,'create');
    const linked = storeHubPolicy(team,promotePolicy);
    assert.ok(linked.linkedLocal?.ok,JSON.stringify(linked));
    assert.equal(fs.existsSync(path.join(repoA,'.rules/policies/local-check.json')),false);
    assert.ok(loadEffectivePolicies({repoRoot:repoA,env}).policies.some(p=>p.id===guard.id && p.fromHub));
    assert.equal(storeHubPolicy(team,{...guard,dryRun:true,env}).action,'update');
    assert.equal(storeHubPolicy(team,{...guard,env}).action,'updated');

    const inherited = configureHubInheritance(team,{action:'set-required-packs',requiredPacks:['base','base'],env});
    assert.ok(inherited.ok && inherited.streamedWrite);
    assert.deepEqual(inherited.manifest.requiredPacks,['base']);
    const refreshedPull = pullHubRules({ repoRoot: repoA, scope: 'project', fetch: true, env });
    assert.equal(refreshedPull.ok, true);
    assert.ok(fs.readFileSync(path.join(repoA, 'AGENTS.md'), 'utf8').includes('Prefer Web-standard Fetch handlers.'));

    // Cloneless personal export directly to an EMPTY GitHub repo + fresh-machine cloneless bootstrap!
    assert.equal(initGlobal({ harnesses: ['claude', 'codex'], env }).ok, true);
    assert.equal(
      upsertGlobalRule({
        name: 'personal-style.md',
        mode: 'always',
        description: 'My personal style',
        body: 'Prefer explicit return types everywhere.',
        env,
      }).ok,
      true,
    );
    assert.equal(
      upsertPolicy({
        scope: 'global',
        id: 'personal-guard',
        description: 'Prompt before force push',
        rules: [{ kind: 'command', pattern: ['git', 'push', '--force'], decision: 'prompt' }],
        env,
      }).ok,
      true,
    );

    const preview = exportGlobalToHub('github:ryan/personal-cloud-rules',{env,dryRun:true,pack:''});
    assert.equal(preview.transport,'github');
    assert.equal(preview.plannedPolicyCount,1);
    const copy = exportGlobalToHub('github:ryan/personal-cloud-rules',{env,linkGlobal:false,includePolicies:false});
    assert.ok(copy.ok,JSON.stringify(copy));
    assert.equal(copy.linkedGlobal,null);
    assert.deepEqual(copy.exportedPolicies,[]);
    const personalExport = exportGlobalToHub(null, {
      name: 'ryan-personal-cloud',
      remote: 'github:ryan/personal-cloud-rules',
      linkGlobal: true,
      env,
    });
    assert.equal(personalExport.ok, true);
    assert.equal(personalExport.streamedWrite, true);
    assert.equal(fs.existsSync(globalCacheDir(env)), false);

    // Fresh Machine B streams personal rules & policies with 1 command and 0 clones
    const sbB = makeSandbox();
    const envB = {
      ...sbB.env,
      RULEBOOK_GITHUB_API_URL: `${mockServer.baseUrl}/gh`,
      RULEBOOK_GITHUB_TOKEN: 'gh-test-token',
    };
    try {
      const bootB = bootstrapRulebook({
        scope: 'global',
        personalRemote: 'github:ryan/personal-cloud-rules',
        env: envB,
      });
      assert.equal(bootB.ok, true);
      assert.equal(fs.existsSync(globalCacheDir(envB)), false);
      assert.ok(
        fs.readFileSync(path.join(sbB.home, '.claude', 'CLAUDE.md'), 'utf8').includes('Prefer explicit return types everywhere.'),
      );
    } finally {
      fs.rmSync(sbB.base, { recursive: true, force: true });
    }

    // 2. GitHub Gist: single-call stream (with virtual base pack synthesis) + PATCH write!
    const gistCat = listHubCatalog('gist:secret999', { env });
    assert.equal(gistCat.ok, true);
    assert.equal(gistCat.transport, 'gist');
    assert.equal(gistCat.rules.length, 1);
    const gistWrite = storeHubRule('gist:secret999', {
      name: 'personal/second.md',
      mode: 'always',
      description: 'Second Gist rule',
      body: 'Keep Gists tidy.',
      env,
    });
    assert.equal(gistWrite.ok, true);
    const gistRead = readHubRule('gist:secret999', 'personal/second.md', { env });
    assert.equal(gistRead.ok, true);
    assert.equal(gistRead.body, 'Keep Gists tidy.');

    // 3. GitLab: archive stream + atomic Commits API push!
    const glRes = resolveHub({ hubRemote: 'gitlab:acme/platform/rules-hub', env });
    assert.equal(glRes.ok, true);
    assert.equal(glRes.transport, 'gitlab');
    assert.equal(glRes.sourceType, 'stream');
    const glStore = storeHubRule('gitlab:acme/platform/rules-hub', {
      name: 'workflows/ci.md',
      mode: 'always',
      description: 'GitLab CI rule',
      body: 'Pin runner tags.',
      pack: 'base',
      env,
    });
    assert.equal(glStore.ok, true);
    assert.equal(searchHubRules('gitlab:acme/platform/rules-hub', 'runner tags', { env }).results.length, 1);

    // 4. SSH: cloneless tar stream + tar-over-SSH write & remote git commit!
    const sshUri = `ssh://ryan@homelab${remoteSshHubDir}`;
    const sshStore = storeHubRule(sshUri, {
      name: 'ops/homelab.md',
      mode: 'always',
      description: 'Homelab SSH rule',
      body: 'Stream over BatchMode SSH.',
      pack: 'base',
      env,
    });
    assert.equal(sshStore.ok, true);
    const sshCat = listHubCatalog(sshUri, { fetch: true, env });
    assert.equal(sshCat.ok, true);
    assert.equal(sshCat.transport, 'ssh');
    assert.ok(sshCat.rules.some((r) => r.relPath === 'ops/homelab.md'));

    // 5. Google Drive: both authenticated Drive v3 folder streaming AND zero-auth shared .zip link streaming!
    const gdAnon = listHubCatalog('https://drive.google.com/file/d/sharedZip123/view?usp=sharing', { env });
    assert.equal(gdAnon.ok, true);
    assert.equal(gdAnon.transport, 'gdrive');
    assert.equal(gdAnon.rules.length, 1);

    const gdAuthEnv = { ...env, RULEBOOK_GDRIVE_TOKEN: 'ya29.mock-drive-token' };
    const gdFolder = listHubCatalog('gdrive://folder/folder-root', { fetch: true, env: gdAuthEnv });
    assert.equal(gdFolder.ok, true);
    assert.equal(gdFolder.manifest.name, 'streamed-team-hub');

    // 6. AWS S3 (.tar.gz bundle read + write) & Cloudflare R2 (ListObjectsV2 prefix stream) with AWS SigV4!
    const s3Snap = await streamHubSnapshot('s3://acme-s3/hub.tar.gz', { env });
    assert.equal(s3Snap.transport, 's3');
    assert.equal(s3Snap.rules.length, 1);
    const s3Push = await pushHubChanges(
      's3://acme-s3/hub.tar.gz',
      {
        upserts: {
          'rules/global/s3-extra.md': '---\ndescription: "S3 extra"\nmode: always\n---\n\nStored in S3 bundle.\n',
        },
        message: 'feat: add s3 rule',
      },
      { currentSnapshot: s3Snap, env },
    );
    assert.equal(s3Push.ok, true);
    const s3After = await streamHubSnapshot('s3://acme-s3/hub.tar.gz', { fetch: true, env });
    assert.equal(s3After.rules.length, 2);

    const r2Cat = listHubCatalog(`r2://helms-r2/team-prefix?endpoint=${encodeURIComponent(`${mockServer.baseUrl}/s3`)}`, { env });
    assert.equal(r2Cat.ok, true);
    assert.equal(r2Cat.transport, 'r2');
    assert.equal(r2Cat.rules.length, 1);

    // 7. HTTPS: both static .zip archive AND static rulebook-hub.json manifest tree!
    const httpsZip = listHubCatalog(`${mockServer.baseUrl}/static/hub.zip`, { env });
    assert.equal(httpsZip.ok, true);
    assert.equal(httpsZip.transport, 'https');
    assert.equal(httpsZip.rules.length, 1);

    const httpsManifest = listHubCatalog(`${mockServer.baseUrl}/static-dir/rulebook-hub.json`, { env });
    assert.equal(httpsManifest.ok, true);
    assert.equal(httpsManifest.transport, 'https');
    assert.equal(httpsManifest.rules.length, 1);
    assert.equal(httpsManifest.policies.length, 1);
  } finally {
    await mockServer.stop();
    fs.rmSync(base, { recursive: true, force: true });
  }
});
