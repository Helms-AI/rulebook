// @ts-check
/** @import {HubManifest, HubPack, SnapshotRule, SnapshotPolicy, FetchOptions, PushOptions, NotModified} from './snapshot-contracts.mjs' */
// Explicit named contracts and URI/shorthand locator parser for cloneless Rulebook Hub transports.
// Zero external dependencies; pure Node ESM.

/**
 * @typedef {'github' | 'gist' | 'gitlab' | 'ssh' | 'gdrive' | 's3' | 'r2' | 'https' | 'git' | 'local'} HubTransportId
 */

/**
 * @typedef {Object} HubLocator
 * @property {HubTransportId} transport
 * @property {string} raw
 * @property {string} canonical
 * @property {string | null} ref
 * @property {string} subpath
 * @property {string} hubNameHint
 * @property {string | null} [owner]
 * @property {string | null} [repo]
 * @property {string | null} [namespace]
 * @property {string | null} [gistId]
 * @property {string | null} [driveId]
 * @property {'folder' | 'file' | 'auto'} [driveKind]
 * @property {string | null} [host]
 * @property {number | null} [port]
 * @property {string | null} [user]
 * @property {string | null} [remotePath]
 * @property {string | null} [bucket]
 * @property {string | null} [key]
 * @property {string | null} [endpoint]
 * @property {string | null} [region]
 * @property {string | null} [url]
 */

/**
 * @typedef {Object} VirtualHubSnapshot
 * @property {1} schemaVersion
 * @property {string} hubName
 * @property {HubTransportId} transport
 * @property {'stream'} sourceType
 * @property {string} virtualUri
 * @property {string} canonicalLocator
 * @property {string} remote
 * @property {string | null} ref
 * @property {string | null} revision
 * @property {string | null} etag
 * @property {string} fetchedAt
 * @property {HubManifest} manifest
 * @property {Map<string, HubPack>} packsMap
 * @property {Array<SnapshotRule>} rules
 * @property {Map<string, SnapshotRule>} rulesByRel
 * @property {Array<SnapshotPolicy>} policies
 * @property {Map<string, SnapshotPolicy>} policiesByRel
 * @property {Record<string, string>} files
 */

/**
 * @typedef {Object} HubWriteChangeSet
 * @property {Record<string, string>} upserts
 * @property {string[]} [deletes]
 * @property {string} message
 * @property {string | null} [branch]
 */

/**
 * @typedef {Object} HubWriteResult
 * @property {boolean} ok
 * @property {HubTransportId} transport
 * @property {string | null} revision
 * @property {string} [branch]
 * @property {string} [message]
 * @property {string|null} [url]
 * @property {string} [error]
 */

/**
 * @template {HubLocator} TLocator
 * @typedef {Object} HubTransportAdapter
 * @property {HubTransportId} id
 * @property {string} label
 * @property {boolean} supportsWrite
 * @property {(locator: TLocator) => boolean} canHandle
 * @property {(locator: TLocator, ctx: FetchOptions<VirtualHubSnapshot>) => Promise<VirtualHubSnapshot | NotModified<VirtualHubSnapshot>>} fetchSnapshot
 * @property {(locator: TLocator, changeSet: HubWriteChangeSet, ctx: PushOptions<VirtualHubSnapshot>) => Promise<HubWriteResult>} [pushChanges]
 */

export const SUPPORTED_STREAM_TRANSPORTS = Object.freeze([
  'github',
  'gist',
  'gitlab',
  'ssh',
  'gdrive',
  's3',
  'r2',
  'https',
]);

/** @param {string | null | undefined} value @param {string} [fallback] @returns {string} */
export function sanitizeTransportHubName(value, fallback = 'remote-hub') {
  const cleaned = String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/\.git$/i, '')
    .replace(/\.(tar\.gz|tgz|tar|zip)$/i, '')
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || fallback;
}

/**
 * @typedef {object} LocatorParts
 * @property {string} body
 * @property {string | null} ref
 * @property {string} subpath
 */
/**
 * @typedef {object} LocatorOptions
 * @property {string | null} [ref]
 * @property {string | null} [transportHint]
 * @property {NodeJS.ProcessEnv} [env]
 */
/** @param {string | undefined} spec @param {string | null} [explicitRef] @returns {LocatorParts} */
function splitSubpathAndRef(spec, explicitRef = null) {
  let body = String(spec).trim();
  let subpath = '';
  const hashIdx = body.indexOf('#');
  if (hashIdx !== -1) {
    subpath = body.slice(hashIdx + 1).replace(/^\/+|\/+$/g, '');
    body = body.slice(0, hashIdx);
  }
  let parsedRef = null;
  const atIdx = body.lastIndexOf('@');
  if (atIdx > 0) {
    parsedRef = body.slice(atIdx + 1).trim() || null;
    body = body.slice(0, atIdx);
  }
  return {
    body,
    ref: explicitRef || parsedRef || null,
    subpath,
  };
}

/**
 * Determine whether a raw hub identifier/remote string represents a streamable remote locator
 * rather than a local filesystem path or `file://` git repository.
 *
 * @param {string | null | undefined} raw
 * @param {LocatorOptions} [options]
 * @returns {boolean}
 */
export function isStreamableRemote(raw, { transportHint = null, env = process.env } = {}) {
  if (!raw || typeof raw !== 'string') return false;
  const forced = transportHint || env?.['RULEBOOK_HUB_TRANSPORT'] || null;
  if (forced === 'git' || forced === 'local') return false;
  const locator = parseHubLocator(raw, { transportHint: forced, env });
  return Boolean(locator && SUPPORTED_STREAM_TRANSPORTS.includes(locator.transport));
}

/** @param {string[]} parts @returns {parts is [string, string, ...string[]]} */
function hasNamespace(parts) {
  return parts.length >= 2;
}

/**
 * Parse any hub remote URI or shorthand into a normalized `HubLocator`.
 *
 * Supported schemes:
 * - `github:owner/repo[@ref][#subpath]` / `gh:owner/repo` / `https://github.com/owner/repo[.git]`
 * - `gist:<gistId>[@rev]` / `https://gist.github.com/[user/]<gistId>`
 * - `gitlab:group/repo[@ref][#subpath]` / `gl:group/repo` / `https://gitlab.com/group/repo[.git]`
 * - `ssh://[user@]host[:port]/path[#subpath]` / `ssh:[user@]host:/path[@ref]` / `[user@]host:org/repo.git`
 * - `gdrive:<id>` / `gdrive://folder/<id>` / `gdrive://file/<id>` / `https://drive.google.com/...`
 * - `s3://bucket/key[#subpath]` / `r2://bucket/key[#subpath]`
 * - `https://.../hub.tar.gz|.tgz|.tar|.zip` or `https://.../rulebook-hub.json`
 *
 * @param {unknown} rawInput
 * @param {LocatorOptions} [options]
 * @returns {HubLocator | null}
 */
export function parseHubLocator(rawInput, { ref = null, transportHint = null, env = process.env } = {}) {
  if (typeof rawInput !== 'string') return null;
  const raw = rawInput.trim();
  if (!raw) return null;

  const hint = (transportHint || env?.['RULEBOOK_HUB_TRANSPORT'] || '').trim().toLowerCase() || null;
  if (hint === 'git' || raw.startsWith('file://')) {
    return {
      transport: 'git',
      raw,
      canonical: raw,
      ref: ref || null,
      subpath: '',
      hubNameHint: sanitizeTransportHubName(raw.split('/').pop()),
      url: raw,
    };
  }

  // 1. Shorthand: github:owner/repo[@ref][#subpath] or gh:owner/repo
  const ghShort = raw.match(/^(?:github|gh):(?:\/\/)?(.+)$/i);
  if (ghShort) {
    const { body, ref: effRef, subpath } = splitSubpathAndRef(ghShort[1], ref);
    const parts = body.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '').split('/');
    if (hasNamespace(parts)) {
      const owner = parts[0];
      const repo = parts[1];
      const extraPath = parts.slice(2).join('/');
      const mergedSub = [extraPath, subpath].filter(Boolean).join('/');
      return {
        transport: 'github',
        raw,
        canonical: `github:${owner}/${repo}${mergedSub ? `#${mergedSub}` : ''}`,
        owner,
        repo,
        host: 'github.com',
        ref: effRef,
        subpath: mergedSub,
        hubNameHint: sanitizeTransportHubName(mergedSub ? mergedSub.split('/').pop() : repo),
      };
    }
  }

  // 2. Shorthand: gist:<id>[@rev] or https://gist.github.com/[user/]<id>
  const gistShort = raw.match(/^gist:(?:\/\/)?(.+)$/i);
  if (gistShort) {
    const { body, ref: effRef } = splitSubpathAndRef(gistShort[1], ref);
    const segs = body.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '').split('/');
    const gistId = segs.slice(-1).join('');
    if (gistId) {
      return {
        transport: 'gist',
        raw,
        canonical: `gist:${gistId}`,
        gistId,
        host: 'github.com',
        ref: effRef,
        subpath: '',
        hubNameHint: sanitizeTransportHubName(`gist-${gistId.slice(0, 10)}`),
      };
    }
  }

  // 3. Shorthand: gitlab:namespace/repo[@ref][#subpath] or gl:namespace/repo
  const glShort = raw.match(/^(?:gitlab|gl):(?:\/\/)?(.+)$/i);
  if (glShort) {
    const { body, ref: effRef, subpath } = splitSubpathAndRef(glShort[1], ref);
    const clean = body.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
    const segs = clean.split('/').filter(Boolean);
    if (segs.length >= 2) {
      const host = env?.['RULEBOOK_GITLAB_HOST'] || 'gitlab.com';
      return {
        transport: 'gitlab',
        raw,
        canonical: `gitlab:${clean}${subpath ? `#${subpath}` : ''}`,
        namespace: clean,
        repo: segs.slice(-1).join(''),
        host,
        ref: effRef,
        subpath,
        hubNameHint: sanitizeTransportHubName(subpath ? subpath.split('/').pop() : segs[segs.length - 1]),
      };
    }
  }

  // 4. Shorthand: gdrive:<id> or gdrive://folder/<id> or gdrive://file/<id>
  const gdShort = raw.match(/^gdrive:(?:\/\/)?(.+)$/i);
  if (gdShort) {
    const { body, subpath } = splitSubpathAndRef(gdShort[1], ref);
    if (/^(?:folders?|file)\/+$/i.test(body)) return null;
    const clean = body.replace(/^\/+|\/+$/g, '');
    /** @type {'folder' | 'file' | 'auto'} */
    let driveKind = 'auto';
    let driveId = clean;
    if (clean.startsWith('folder/') || clean.startsWith('folders/')) {
      driveKind = 'folder';
      driveId = clean.split('/')[1] || '';
    } else if (clean.startsWith('file/')) {
      driveKind = 'file';
      driveId = clean.split('/')[1] || '';
    }
    if (driveId) {
      return {
        transport: 'gdrive',
        raw,
        canonical: `gdrive:${driveKind !== 'auto' ? `${driveKind}/` : ''}${driveId}`,
        driveId,
        driveKind,
        ref: ref || null,
        subpath,
        hubNameHint: sanitizeTransportHubName(`gdrive-${driveId.slice(0, 12)}`),
      };
    }
  }

  // 5. S3 / Cloudflare R2: s3://bucket/key[#subpath] or r2://bucket/key[#subpath]
  const s3Match = raw.match(/^(s3|r2):\/\/([^/?#]+)(?:\/([^?#]*))?(?:\?([^#]*))?(?:#(.*))?$/i);
  if (s3Match) {
    const scheme = s3Match[1]?.toLowerCase() === 'r2' ? 'r2' : 's3';
    const bucket = String(s3Match[2]);
    const key = (s3Match[3] || '').replace(/^\/+/, '');
    const queryStr = s3Match[4] || '';
    const subpath = (s3Match[5] || '').replace(/^\/+|\/+$/g, '');
    const params = new URLSearchParams(queryStr);
    const accountId = params.get('account_id') || env?.['R2_ACCOUNT_ID'] || env?.['CLOUDFLARE_ACCOUNT_ID'] || null;
    const defaultEndpoint =
      scheme === 'r2' && accountId
        ? `https://${accountId}.r2.cloudflarestorage.com`
        : env?.['RULEBOOK_S3_ENDPOINT'] || null;
    const endpoint = params.get('endpoint') || defaultEndpoint;
    const region = params.get('region') || env?.['AWS_REGION'] || env?.['AWS_DEFAULT_REGION'] || (scheme === 'r2' ? 'auto' : 'us-east-1');
    return {
      transport: scheme,
      raw,
      canonical: `${scheme}://${bucket}/${key}${subpath ? `#${subpath}` : ''}`,
      bucket,
      key,
      endpoint,
      region,
      ref: ref || params.get('versionId') || null,
      subpath,
      hubNameHint: sanitizeTransportHubName(key ? key.split('/').filter(Boolean).pop() : bucket),
    };
  }

  // 6. Explicit SSH URLs: ssh://[user@]host[:port]/path[@ref][#subpath] or git+ssh://...
  const sshUrlMatch = raw.match(/^(?:git\+)?ssh:\/\/([^/#?]+)(\/[^#?]*)(?:\?([^#]*))?(?:#(.*))?$/i);
  if (sshUrlMatch) {
    const authority = String(sshUrlMatch[1]);
    const rawPath = sshUrlMatch[2];
    const queryParams = new URLSearchParams(sshUrlMatch[3] || '');
    const fragSub = (sshUrlMatch[4] || '').replace(/^\/+|\/+$/g, '');
    const { body: cleanPath, ref: effRef } = splitSubpathAndRef(rawPath, ref || queryParams.get('ref'));
    let user = null;
    let hostPort = authority;
    const atIdx = authority.lastIndexOf('@');
    if (atIdx !== -1) {
      user = authority.slice(0, atIdx);
      hostPort = authority.slice(atIdx + 1);
    }
    let host = hostPort;
    let port = null;
    const colonIdx = hostPort.lastIndexOf(':');
    if (colonIdx !== -1 && /^\d+$/.test(hostPort.slice(colonIdx + 1))) {
      host = hostPort.slice(0, colonIdx);
      port = Number.parseInt(hostPort.slice(colonIdx + 1), 10);
    }
    return {
      transport: 'ssh',
      raw,
      canonical: `ssh://${user ? `${user}@` : ''}${host}${port ? `:${port}` : ''}${cleanPath}`,
      user,
      host,
      port,
      remotePath: cleanPath,
      ref: effRef,
      subpath: fragSub,
      hubNameHint: sanitizeTransportHubName(cleanPath.split('/').filter(Boolean).pop()),
    };
  }

  // 7. Shorthand ssh:[user@]host:/path[@ref][#subpath] or SCP-style git@host:owner/repo.git
  const sshScp = raw.match(/^(?:ssh:)?(?:([a-zA-Z0-9._-]+)@)?([a-zA-Z0-9.-]+):([^/\\].*|\/.*)$/);
  if (
    sshScp &&
    !raw.startsWith('http://') &&
    !raw.startsWith('https://') &&
    !/^[A-Za-z]:[\\/]/.test(raw) // Not a Windows drive path
  ) {
    const user = sshScp[1] || null;
    const host = String(sshScp[2]);
    const { body: remotePath, ref: effRef, subpath } = splitSubpathAndRef(sshScp[3], ref);
    if (host.toLowerCase() === 'github.com' && hint !== 'ssh') {
      const parts = remotePath.replace(/^\/+/, '').replace(/\.git$/i, '').split('/');
      if (hasNamespace(parts)) {
        return {
          transport: 'github',
          raw,
          canonical: `github:${parts[0]}/${parts[1]}${subpath ? `#${subpath}` : ''}`,
          owner: parts[0],
          repo: parts[1],
          host: 'github.com',
          ref: effRef,
          subpath,
          hubNameHint: sanitizeTransportHubName(parts[1]),
        };
      }
    }
    if (raw.startsWith('ssh:') || user || remotePath.endsWith('.git')) {
      return {
        transport: 'ssh',
        raw,
        canonical: `ssh://${user ? `${user}@` : ''}${host}/${remotePath.replace(/^\/+/, '')}`,
        user,
        host,
        port: null,
        remotePath,
        ref: effRef,
        subpath,
        hubNameHint: sanitizeTransportHubName(remotePath.split('/').filter(Boolean).pop()),
      };
    }
  }

  // 8. HTTP / HTTPS URLs (GitHub, Gist, GitLab, Google Drive, or generic HTTPS archive/manifest)
  if (/^https?:\/\//i.test(raw)) {
    let parsedUrl;
    try {
      parsedUrl = new URL(raw);
    } catch {
      return null;
    }
    const host = parsedUrl.hostname.toLowerCase();
    const fragSub = (parsedUrl.hash || '').replace(/^#\/?|\/+$/g, '');
    const pathSegs = parsedUrl.pathname.split('/').filter(Boolean);

    if (host === 'gist.github.com' && pathSegs.length >= 1) {
      const gistId = pathSegs.slice(-1).join('').replace(/\.git$/i, '');
      return {
        transport: 'gist',
        raw,
        canonical: `gist:${gistId}`,
        gistId,
        host,
        ref: ref || null,
        subpath: fragSub,
        hubNameHint: sanitizeTransportHubName(`gist-${gistId.slice(0, 10)}`),
      };
    }

    if ((host === 'github.com' || host === 'www.github.com') && hasNamespace(pathSegs) && hint !== 'https') {
      const owner = pathSegs[0];
      const repo = pathSegs[1].replace(/\.git$/i, '');
      // Support https://github.com/owner/repo/tree/<ref>/<subpath>
      let urlRef = ref || null;
      let treeSub = '';
      if (pathSegs[2] === 'tree' && pathSegs[3]) {
        urlRef = urlRef || pathSegs[3];
        treeSub = pathSegs.slice(4).join('/');
      }
      const mergedSub = [treeSub, fragSub].filter(Boolean).join('/');
      return {
        transport: 'github',
        raw,
        canonical: `github:${owner}/${repo}${mergedSub ? `#${mergedSub}` : ''}`,
        owner,
        repo,
        host: 'github.com',
        ref: urlRef,
        subpath: mergedSub,
        hubNameHint: sanitizeTransportHubName(mergedSub ? mergedSub.split('/').pop() : repo),
      };
    }

    const configuredGitlabHost = (env?.['RULEBOOK_GITLAB_HOST'] || 'gitlab.com').toLowerCase();
    if ((host === configuredGitlabHost || host === 'www.gitlab.com') && hasNamespace(pathSegs) && hint !== 'https') {
      const dashIdx = pathSegs.indexOf('-');
      const nsSegs = dashIdx > 0 ? pathSegs.slice(0, dashIdx) : pathSegs;
      const namespace = nsSegs.join('/').replace(/\.git$/i, '');
      const repo = namespace.slice(namespace.lastIndexOf('/') + 1);
      let urlRef = ref || null;
      let treeSub = '';
      const treeRef = pathSegs[dashIdx + 2];
      if (dashIdx > 0 && pathSegs[dashIdx + 1] === 'tree' && treeRef) {
        urlRef = urlRef || treeRef;
        treeSub = pathSegs.slice(dashIdx + 3).join('/');
      }
      const mergedSub = [treeSub, fragSub].filter(Boolean).join('/');
      return {
        transport: 'gitlab',
        raw,
        canonical: `gitlab:${namespace}${mergedSub ? `#${mergedSub}` : ''}`,
        namespace,
        repo,
        host,
        ref: urlRef,
        subpath: mergedSub,
        hubNameHint: sanitizeTransportHubName(mergedSub ? mergedSub.split('/').pop() : repo),
      };
    }

    if (host === 'drive.google.com' || host === 'docs.google.com') {
      // Patterns:
      // - https://drive.google.com/drive/folders/<ID>
      // - https://drive.google.com/drive/u/0/folders/<ID>
      // - https://drive.google.com/file/d/<ID>/view
      // - https://drive.google.com/open?id=<ID> / uc?id=<ID>
      const foldersIdx = pathSegs.indexOf('folders');
      const fileDIdx = pathSegs.indexOf('d');
      /** @type {'folder' | 'file' | 'auto'} */
      let driveKind = 'auto';
      let driveId = parsedUrl.searchParams.get('id') || null;
      const folder = pathSegs[foldersIdx + 1];
      const file = pathSegs[fileDIdx + 1];
      if (foldersIdx !== -1 && folder) {
        driveKind = 'folder';
        driveId = folder;
      } else if (pathSegs[0] === 'file' && fileDIdx !== -1 && file) {
        driveKind = 'file';
        driveId = file;
      }
      if (driveId) {
        return {
          transport: 'gdrive',
          raw,
          canonical: `gdrive:${driveKind !== 'auto' ? `${driveKind}/` : ''}${driveId}`,
          driveId,
          driveKind,
          ref: ref || null,
          subpath: fragSub,
          hubNameHint: sanitizeTransportHubName(`gdrive-${driveId.slice(0, 12)}`),
        };
      }
    }

    // Generic HTTP/HTTPS archive or static JSON manifest hub
    const cleanUrl = `${parsedUrl.origin}${parsedUrl.pathname}${parsedUrl.search}`;
    const lastSeg = pathSegs[pathSegs.length - 1] || parsedUrl.hostname;
    const nameCandidate = lastSeg === 'rulebook-hub.json'
      ? pathSegs[pathSegs.length - 2] || parsedUrl.hostname
      : lastSeg;
    return {
      transport: 'https',
      raw,
      canonical: cleanUrl,
      url: cleanUrl,
      host,
      ref: ref || null,
      subpath: fragSub,
      hubNameHint: sanitizeTransportHubName(nameCandidate),
    };
  }

  return null;
}
