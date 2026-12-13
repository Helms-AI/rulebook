import fs from 'node:fs';
import path from 'node:path';
import {CONFIG_VERSION,PLUGIN_VERSION,loadGlobalConfig,saveGlobalConfig,globalConfigPath} from './config.mjs';
import {recordHub,loadMachineRegistry,saveMachineRegistry} from './registry.mjs';
import {loadHubManifest} from './hub-manifest.mjs';
import {sanitizeHubName} from './hub-packs.mjs';
import {tryGit} from './hub-git.mjs';
import {listSupportedTransports,isStreamableRemote,parseHubLocator} from './transports/index.mjs';
/** @import {RegistrationOptions,Registration,Unregistration,HubList} from './hub-target-contracts.mjs' */

/** @param {RegistrationOptions} options @returns {Registration} */
export function registerHub({
  name,
  hubPath,
  remote,
  transport = null,
  defaultBranch = 'main',
  setDefault = false,
  env = process.env,
}) {
  if (!hubPath && !remote) {
    throw new Error('registerHub requires at least one of "hubPath" or "remote"');
  }
  const absPath = hubPath && !isStreamableRemote(hubPath, { transportHint: transport, env }) ? path.resolve(hubPath) : undefined;
  const effectiveRemote = remote || (!absPath && hubPath ? hubPath : undefined);
  const manifest = absPath ? loadHubManifest(absPath) : null;
  const locatorHint = effectiveRemote ? parseHubLocator(String(effectiveRemote), { transportHint: transport, env }) : null;
  const hubName = sanitizeHubName(
    name || manifest?.name || (absPath ? path.basename(absPath) : locatorHint?.hubNameHint || 'hub'),
  );

  const loaded = loadGlobalConfig(env);
  const cfg = loaded.config;
  const now = new Date().toISOString();

  cfg.version = CONFIG_VERSION;
  cfg.initialized = true;
  cfg.initializedAt = cfg.initializedAt || now;
  cfg.pluginVersion = PLUGIN_VERSION;
  const entry = {
    ...(cfg.hubs[hubName] || {}),
    ...(absPath ? { path: absPath } : {}),
    ...(effectiveRemote ? { remote: String(effectiveRemote) } : {}),
    ...(transport ? { transport: String(transport) } : {}),
    defaultBranch: String(defaultBranch || 'main'),
    registeredAt: cfg.hubs[hubName]?.registeredAt || now,
  };
  Object.defineProperty(cfg.hubs,hubName,{value:entry,enumerable:true,writable:true,configurable:true});
  if (setDefault || !cfg.defaultHub) {
    cfg.defaultHub = hubName;
  }

  const savedPath = saveGlobalConfig(cfg, env);
  recordHub({ name: hubName, hubDir: absPath || null, remote: effectiveRemote || null, env });
  return {
    ok: true,
    name: hubName,
    entry,
    defaultHub: cfg.defaultHub,
    configPath: savedPath,
  };
}

/** @param {string} name @param {Pick<RegistrationOptions,"env">} [options] @returns {Unregistration} */
export function unregisterHub(name, { env = process.env } = {}) {
  const hubName = sanitizeHubName(name);
  const loaded = loadGlobalConfig(env);
  const cfg = loaded.config;
  if (!Object.hasOwn(cfg.hubs,hubName)) {
    return { ok: false, error: `Hub "${hubName}" is not registered` };
  }
  delete cfg.hubs[hubName];
  if (cfg.defaultHub === hubName) {
    cfg.defaultHub = Object.keys(cfg.hubs).sort()[0] ?? null;
  }
  saveGlobalConfig(cfg, env);
  const reg = loadMachineRegistry(env, { pruneMissing: true });
  if (Object.hasOwn(reg.hubs,hubName)) {
    delete reg.hubs[hubName];
    saveMachineRegistry(reg, env);
  }
  return { ok: true, removed: hubName, defaultHub: cfg.defaultHub };
}

/** @param {NodeJS.ProcessEnv} [env] @returns {HubList} */
export function listHubs(env = process.env) {
  const loaded = loadGlobalConfig(env);
  const hubs = Object.entries(loaded.config.hubs)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, info]) => {
      const existsLocally = Boolean(info.path && fs.existsSync(info.path));
      const manifest = existsLocally && info.path ? loadHubManifest(info.path) : null;
      const inferredTransport = info.transport
        || (info.remote ? parseHubLocator(info.remote, { env })?.transport || 'git' : 'local');
      return {
        name,
        isDefault: loaded.config.defaultHub === name,
        path: info.path ?? null,
        remote: info.remote ?? null,
        transport: inferredTransport,
        streamable: Boolean(info.remote && isStreamableRemote(info.remote, { transportHint: info.transport ?? null, env })),
        defaultBranch: info.defaultBranch ?? 'main',
        existsLocally,
        initialized: Boolean(manifest?.initialized),
        extends: manifest?.extends?.map((e) => e.name) ?? [],
        requiredPacks: manifest?.requiredPacks ?? [],
        commit: existsLocally && info.path ? tryGit(info.path, ['rev-parse', '--short', 'HEAD'], env) : null,
      };
    });
  return {
    ok: true,
    configPath: globalConfigPath(env),
    defaultHub: loaded.config.defaultHub,
    hubs,
    supportedTransports: listSupportedTransports(),
  };
}
