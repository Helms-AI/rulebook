/** @import * as P from './provider-contracts.mjs' */
// Zero-dependency Chain-of-Responsibility authentication & AWS SigV4 request signer
// for cloneless Rulebook Hub streaming transports (never writes tokens to disk).

import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

/** @type {Map<string, string | null>} */
/** @type {Map<string,string|null>} */
const CLI_TOKEN_CACHE = new Map();

/** @param {string} bin @param {string[]} args @param {P.TokenOptions} [options] @returns {string|null} */
function tryExecToken(bin, args, { env = process.env, input = undefined, timeout = 2500 } = {}) {
  try {
    const out = execFileSync(bin, args, {
      env,
      input,
      timeout,
      encoding: 'utf8',
      stdio: [input !== undefined ? 'pipe' : 'ignore', 'pipe', 'ignore'],
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

/** @param {string} host @param {NodeJS.ProcessEnv} [env] @returns {string|null} */
function tryGitCredentialToken(host, env = process.env) {
  if (env['RULEBOOK_DISABLE_KEYCHAIN_AUTH'] === '1') return null;
  const cacheKey = `gitcred:${host}`;
  if (CLI_TOKEN_CACHE.has(cacheKey)) return CLI_TOKEN_CACHE.get(cacheKey) ?? null;
  const out = tryExecToken('git', ['credential', 'fill'], {
    env: { ...env, GIT_TERMINAL_PROMPT: '0' },
    input: `protocol=https\nhost=${host}\n\n`,
    timeout: 2000,
  });
  let password = null;
  if (out) {
    const match = out.match(/^password=(.+)$/m);
    if (match && match[1]) password = match[1].trim();
  }
  CLI_TOKEN_CACHE.set(cacheKey, password);
  return password;
}

/**
 * Resolve a GitHub token from environment variables, `gh auth token`, or `git credential fill`.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @param {P.HostOptions} [options]
 * @returns {string | null}
 */
export function resolveGitHubToken(env = process.env, { host = 'github.com' } = {}) {
  const direct = env['RULEBOOK_GITHUB_TOKEN'] || env['GITHUB_TOKEN'] || env['GH_TOKEN'] || '';
  if (direct.trim()) return direct.trim();
  if (env['RULEBOOK_DISABLE_KEYCHAIN_AUTH'] === '1') return null;

  const cacheKey = `gh:${host}`;
  if (CLI_TOKEN_CACHE.has(cacheKey)) return CLI_TOKEN_CACHE.get(cacheKey) ?? null;
  const ghOut = tryExecToken('gh', ['auth', 'token', '--hostname', host], { env });
  if (ghOut) {
    CLI_TOKEN_CACHE.set(cacheKey, ghOut);
    return ghOut;
  }
  const cred = tryGitCredentialToken(host, env);
  CLI_TOKEN_CACHE.set(cacheKey, cred);
  return cred;
}

/**
 * Resolve a GitLab token from environment variables, `glab auth status -t`, or `git credential fill`.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @param {P.HostOptions} [options]
 * @returns {string | null}
 */
export function resolveGitLabToken(env = process.env, { host = 'gitlab.com' } = {}) {
  const direct = env['RULEBOOK_GITLAB_TOKEN'] || env['GITLAB_TOKEN'] || env['GL_TOKEN'] || '';
  if (direct.trim()) return direct.trim();
  if (env['RULEBOOK_DISABLE_KEYCHAIN_AUTH'] === '1') return null;

  const cred = tryGitCredentialToken(host, env);
  return cred;
}

/**
 * Resolve Google Drive authentication (OAuth Bearer token via env / `gcloud`, or API key, or anonymous).
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {P.DriveAuth}
 */
export function resolveGoogleDriveAuth(env = process.env) {
  const bearer = (env['RULEBOOK_GDRIVE_TOKEN'] || env['GOOGLE_OAUTH_ACCESS_TOKEN'] || '').trim();
  if (bearer) return { kind: 'bearer', token: bearer };

  const apiKey = (env['RULEBOOK_GDRIVE_API_KEY'] || env['GOOGLE_API_KEY'] || '').trim();
  if (apiKey) return { kind: 'apiKey', apiKey };

  if (env['RULEBOOK_DISABLE_KEYCHAIN_AUTH'] !== '1' && env['RULEBOOK_GDRIVE_USE_GCLOUD'] === '1') {
    const cacheKey = 'gcloud:token';
    let token = CLI_TOKEN_CACHE.get(cacheKey);
    if (token === undefined) {
      token =
        tryExecToken('gcloud', ['auth', 'application-default', 'print-access-token'], { env }) ||
        tryExecToken('gcloud', ['auth', 'print-access-token'], { env });
      CLI_TOKEN_CACHE.set(cacheKey, token);
    }
    if (token) return { kind: 'bearer', token };
  }

  return { kind: 'anonymous' };
}

/**
 * Resolve S3 / Cloudflare R2 credentials from environment variables.
 *
 * @param {'s3' | 'r2'} scheme
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {P.ObjectCredentials|null}
 */
export function resolveS3Credentials(scheme, env = process.env) {
  const accessKeyId = (
    (scheme === 'r2' ? env['R2_ACCESS_KEY_ID'] : null) ||
    env['RULEBOOK_S3_ACCESS_KEY_ID'] ||
    env['AWS_ACCESS_KEY_ID'] ||
    ''
  ).trim();
  const secretAccessKey = (
    (scheme === 'r2' ? env['R2_SECRET_ACCESS_KEY'] : null) ||
    env['RULEBOOK_S3_SECRET_ACCESS_KEY'] ||
    env['AWS_SECRET_ACCESS_KEY'] ||
    ''
  ).trim();
  const sessionToken = (env['AWS_SESSION_TOKEN'] || '').trim() || null;
  if (!accessKeyId || !secretAccessKey) return null;
  return { accessKeyId, secretAccessKey, sessionToken };
}

/** @param {Buffer|string} key @param {string} data @returns {Buffer} */
function hmacSha256(key, data) {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

/** @param {Buffer} data @returns {string} */
function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/** @param {string} str @returns {string} */
function encodeRfc3986(str) {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * Sign an HTTP request using AWS Signature Version 4 (compatible with AWS S3, Cloudflare R2, MinIO, Backblaze B2).
 *
 * @param {P.SigningInput} params
 * @returns {P.HeaderMap}
 */
export function signAwsSigV4Headers({
  method,
  url,
  headers = {},
  body = Buffer.alloc(0),
  accessKeyId,
  secretAccessKey,
  sessionToken = null,
  region = 'auto',
  service = 's3',
  now = new Date(),
}) {
  const parsed = new URL(url);
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const payloadBuf = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ''), 'utf8');
  const payloadHash = sha256Hex(payloadBuf);

  /** @type {Record<string, string>} */
  const outHeaders = { ...headers };
  outHeaders['host'] = parsed.host;
  outHeaders['x-amz-date'] = amzDate;
  outHeaders['x-amz-content-sha256'] = payloadHash;
  if (sessionToken) {
    outHeaders['x-amz-security-token'] = sessionToken;
  }

  const lowerPairs = Object.entries(outHeaders)
    .map(/** @returns {P.HeaderPair} */ ([k, v]) => [k.toLowerCase().trim(), String(v).trim()])
    .sort(([a], [b]) => a.localeCompare(b));

  const canonicalHeaders = lowerPairs.map(([k, v]) => `${k}:${v}\n`).join('');
  const signedHeaders = lowerPairs.map(([k]) => k).join(';');

  const canonicalUri = parsed.pathname
    .split('/')
    .map((seg) => encodeRfc3986(decodeURIComponent(seg)))
    .join('/');

  const queryEntries = [...parsed.searchParams.entries()]
    .map(/** @returns {P.HeaderPair} */ ([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)])
    .sort(([ka, va], [kb, vb]) => (ka === kb ? va.localeCompare(vb) : ka.localeCompare(kb)));
  const canonicalQuery = queryEntries.map(([k, v]) => `${k}=${v}`).join('&');

  const canonicalRequest = [
    method.toUpperCase(),
    canonicalUri || '/',
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(Buffer.from(canonicalRequest, 'utf8')),
  ].join('\n');

  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  outHeaders['Authorization'] = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return outHeaders;
}
