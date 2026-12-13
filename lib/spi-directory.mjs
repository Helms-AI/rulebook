import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseSemverLite, cmpSemverLite, satisfiesRangeLite } from './spi-version.mjs';
import { descriptor, readBinding } from './spi-decode.mjs';
/** @import { DirectoryRequest, DirectorySnapshot, RegistryEntry, Candidate, PermissionResult, Descriptor, Transports } from './spi-directory-contracts.mjs' */

/** @param {NodeJS.ProcessEnv} [env] @returns {string} */
export function resolveSpiHome(env = process.env) {
  if (env['HARNESS_SPI_HOME'] && String(env['HARNESS_SPI_HOME']).trim()) {
    return path.resolve(String(env['HARNESS_SPI_HOME']).trim());
  }
  if (env['XDG_CONFIG_HOME'] && String(env['XDG_CONFIG_HOME']).trim()) {
    return path.resolve(String(env['XDG_CONFIG_HOME']).trim(), 'harness-spi');
  }
  const home = path.resolve(env['HOME'] || env['USERPROFILE'] || os.homedir());
  if (process.platform === 'win32' && env['LOCALAPPDATA']) {
    return path.resolve(env['LOCALAPPDATA'], 'harness-spi');
  }
  return path.join(home, '.config', 'harness-spi');
}

/** @param {string} contractId @param {NodeJS.ProcessEnv} [env] @returns {string} */
export function spiContractDir(contractId, env = process.env) {
  return path.join(resolveSpiHome(env), 'contracts', contractId.replace(/\//g, '__'));
}

/** @param {string} val @param {NodeJS.ProcessEnv} [env] @returns {string} */
export function expandTilde(val, env = process.env) {
  if (typeof val !== 'string') return val;
  const home = path.resolve(env['HOME'] || env['USERPROFILE'] || os.homedir());
  if (val === '~') return home;
  if (val.startsWith('~/') || val.startsWith('~\\')) return path.join(home, val.slice(2));
  return val;
}

/** @param {string} file @returns {unknown} */
export function readJsonSafe(file) {
  if (!file || !fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** @param {string} file @returns {PermissionResult} */
function checkDescriptorPerms(file) {
  if (process.platform === 'win32') return { ok: true };
  try {
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink()) return { ok: false, reason: 'invalid-permissions: symlink rejected' };
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
      return { ok: false, reason: 'invalid-permissions: uid mismatch' };
    }
    if ((st.mode & 0o022) !== 0) return { ok: false, reason: 'invalid-permissions: group/world writable' };
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

/** @template {keyof Transports} T @param {Descriptor} desc @param {T} kind @returns {Transports[T] | null} */
export function getTransportCfg(desc, kind) {
  if (desc.transport === kind && desc[kind]) return desc[kind];
  if (desc.transports && desc.transports[kind]) return desc.transports[kind];
  return null;
}

/** @param {DirectoryRequest} options @returns {DirectorySnapshot} */
export function discoverContractCandidates({
  contractId,
  env = process.env,
  workspaceRoot = null,
  contractRange = '^1.0.0',
  requiredFeatures = [],
  optionalFeatureCheck = null,
  bindEnvVar = null,
  requireSyncDiscoveryTransport = false,
}) {
  const envVal = bindEnvVar && env[bindEnvVar] ? String(env[bindEnvVar]).trim() : null;
  const wsBindFile = workspaceRoot ? readJsonSafe(path.join(path.resolve(workspaceRoot), '.harness-spi.json')) : null;
  const wsBind = readBinding(wsBindFile, 'bindings', contractId);
  const userBindings = readJsonSafe(path.join(resolveSpiHome(env), 'bindings.json'));
  const userBind = readBinding(userBindings, 'contracts', contractId);
  const disabledSet = new Set([...(userBind?.disabled || []), ...(wsBind?.disabled || [])]);
  const activeRanges = [contractRange, wsBind?.contractRange, userBind?.contractRange].filter(range => range !== undefined).filter(Boolean);
  const expectedMajor = Number(String(contractId).split('@')[1]?.split('.')[0] || 1);

  const dir = path.join(spiContractDir(contractId, env), 'providers');
  /** @type {RegistryEntry[]} */
  const eligible = [];
  /** @type {Candidate[]} */
  const candidates = [];

  if (fs.existsSync(dir)) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
      const file = path.join(dir, ent.name);
      const desc = readJsonSafe(file);
      if (!descriptor(desc) || !desc.id || desc.contract !== contractId) continue;

      const effectiveVer = desc.contractVersion ? String(desc.contractVersion).trim() : `${expectedMajor}.0.0`;
      const parsedVer = parseSemverLite(effectiveVer);
      if (!parsedVer || parsedVer.major !== expectedMajor) {
        candidates.push({ id: desc.id, status: 'skipped', reason: 'invalid-contract-version', contractVersion: effectiveVer, transport: desc.transport });
        continue;
      }
      if (desc.enabled === false) {
        candidates.push({ id: desc.id, status: 'skipped', reason: 'disabled-in-descriptor', contractVersion: effectiveVer, transport: desc.transport });
        continue;
      }
      if (disabledSet.has(desc.id)) {
        candidates.push({ id: desc.id, status: 'skipped', reason: 'disabled-by-binding', contractVersion: effectiveVer, transport: desc.transport });
        continue;
      }
      const failedRange = activeRanges.find((r) => !satisfiesRangeLite(parsedVer, r));
      if (failedRange) {
        candidates.push({
          id: desc.id,
          status: 'skipped',
          reason: 'version-mismatch',
          detail: `${effectiveVer} does not satisfy ${failedRange}`,
          contractVersion: effectiveVer,
          transport: desc.transport,
        });
        continue;
      }
      const perms = checkDescriptorPerms(file);
      if (!perms.ok && ['exec', 'ipc', 'hybrid'].includes(desc.transport)) {
        candidates.push({ id: desc.id, status: 'skipped', reason: perms.reason, contractVersion: effectiveVer, transport: desc.transport });
        continue;
      }
      if (requiredFeatures.length > 0 && Array.isArray(desc.features)) {
        const missing = requiredFeatures.filter((f) => !desc.features?.includes(f));
        if (missing.length > 0) {
          candidates.push({ id: desc.id, status: 'skipped', reason: 'missing-feature', detail: missing.join(', '), contractVersion: effectiveVer, transport: desc.transport });
          continue;
        }
      }
      if (optionalFeatureCheck && Array.isArray(desc.features) && !desc.features.includes(optionalFeatureCheck)) {
        candidates.push({ id: desc.id, status: 'skipped', reason: 'missing-feature', detail: optionalFeatureCheck, contractVersion: effectiveVer, transport: desc.transport });
        continue;
      }
      if (requireSyncDiscoveryTransport) {
        const stateCfg = getTransportCfg(desc, 'state');
        const staticCfg = getTransportCfg(desc, 'static');
        const execCfg = getTransportCfg(desc, 'exec');
        if (desc.transport === 'state' && stateCfg?.registryFile && !fs.existsSync(expandTilde(stateCfg.registryFile, env))) {
          candidates.push({ id: desc.id, status: 'skipped', reason: 'stale', contractVersion: effectiveVer, transport: 'state' });
          continue;
        }
        if (!stateCfg && !staticCfg && !execCfg) {
          candidates.push({ id: desc.id, status: 'skipped', reason: 'unsupported-sync-transport', contractVersion: effectiveVer, transport: desc.transport });
          continue;
        }
      }
      eligible.push({ kind: 'registry', id: desc.id, file, descriptor: desc, contractVersion: effectiveVer, parsedVer });
      candidates.push({ id: desc.id, status: 'eligible', contractVersion: effectiveVer, priority: Number(desc.priority ?? 100), transport: desc.transport });
    }
  }

  eligible.sort((a, b) => {
    const p = Number(b.descriptor.priority ?? 100) - Number(a.descriptor.priority ?? 100);
    if (p !== 0) return p;
    const v = cmpSemverLite(b.parsedVer, a.parsedVer);
    return v !== 0 ? v : a.id.localeCompare(b.id);
  });

  return { envVal, wsBind, userBind, disabledSet, activeRanges, eligible, candidates };
}
