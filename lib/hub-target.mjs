import fs from 'node:fs';
import path from 'node:path';
import {loadCanonicalRulesFromDir} from './config.mjs';
import {decodeHubPolicy} from './hub-decode.mjs';
import {tryGit} from './hub-git.mjs';
import {HUB_MANIFEST_FILE,loadHubManifest,loadRawPacks} from './hub-manifest.mjs';
import {getSnapshotByVirtualUri,SUPPORTED_STREAM_TRANSPORTS,parseHubLocator,streamHubSnapshotSync} from './transports/index.mjs';
/** @import {SnapshotPolicy} from './transports/snapshot-contracts.mjs' */
/** @import {VirtualHubSnapshot,HubLocator} from './transports/types.mjs' */
/** @import {StreamTarget,OpenOptions,OpenResult} from './hub-target-contracts.mjs' */

/** @param {VirtualHubSnapshot} snap @param {HubLocator} locator @returns {StreamTarget} */
function streamed(snap,locator) {
    return {
      ok: true,
      kind: 'stream',
      hubDir: snap.virtualUri,
      transport: snap.transport,
      remote: snap.remote,
      commit: snap.revision,
      manifest: snap.manifest,
      rules: snap.rules,
      policies: snap.policies,
      packsMap: snap.packsMap,
      snapshot: snap,
      locator,
    };
}

const defaultSource = {lookup:getSnapshotByVirtualUri,read:streamHubSnapshotSync};

/** @param {string} target @param {OpenOptions} [options] @returns {OpenResult} */
export function openHubTarget(target, { fetch = false, env = process.env, source = defaultSource } = {}) {
  if (typeof target === 'string' && target.startsWith('stream://')) {
    const entry = source.lookup(target);
    if (!entry) {
      return { ok: false, error: `Streamed hub snapshot "${target}" expired or was not found` };
    }
    return streamed(entry.snapshot,entry.locator);
  }
  const locator = env['RULEBOOK_HUB_TRANSPORT'] === 'local' ? null : parseHubLocator(target,{env});
  if (locator && SUPPORTED_STREAM_TRANSPORTS.includes(locator.transport)) {
    try {
      return streamed(source.read(locator, { fetch, env }),locator);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
  const absHub = path.resolve(String(target));
  const manifest = loadHubManifest(absHub);
  if (!manifest) {
    return { ok: false, error: `${absHub} is not an initialized rulebook hub (${HUB_MANIFEST_FILE} missing)` };
  }
  return {
    ok: true,
    kind: 'local',
    hubDir: absHub,
    transport: 'local',
    remote: tryGit(absHub, ['remote', 'get-url', 'origin'], env),
    commit: tryGit(absHub, ['rev-parse', 'HEAD'], env),
    manifest,
    rules: loadCanonicalRulesFromDir(path.join(absHub, 'rules'), 'rules'),
    policies: loadHubPoliciesFromDir(absHub),
    packsMap: loadRawPacks(absHub),
    snapshot: null,
    locator: null,
  };
}

/** @param {string} hubDir @returns {SnapshotPolicy[]} */
export function loadHubPoliciesFromDir(hubDir) {
  const polDir = path.join(path.resolve(hubDir), 'policies');
  if (!fs.existsSync(polDir)) return [];
  const entries = fs.readdirSync(polDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const out = [];
  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.toLowerCase().endsWith('.json')) continue;
    const abs = path.join(polDir, ent.name);
    const raw = fs.readFileSync(abs, 'utf8');
    out.push(decodeHubPolicy(ent.name,raw,abs));
  }
  return out;
}
