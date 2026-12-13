import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
import {git,tryGit} from './hub-git.mjs';
import {sanitizeHubName} from './hub-packs.mjs';
import {loadHubManifest} from './hub-manifest.mjs';
import {globalCacheDir,loadConfig,loadGlobalConfig,loadProjectLocalConfig,resolveInside} from './config.mjs';
import {getSnapshotByVirtualUri,parseHubLocator,SUPPORTED_STREAM_TRANSPORTS,streamHubSnapshotSync} from './transports/index.mjs';
/** @import {ResolveContext,HubRequest,ResolveOptions,Resolution,Resolver,StreamResolution} from './hub-resolution-contracts.mjs' */
/** @import {VirtualHubSnapshot} from './transports/types.mjs' */

/** @param {string} p @returns {boolean} */
export function isAbsoluteOrHomePath(p) {
  if (typeof p !== 'string' || !p.trim()) return false;
  return path.isAbsolute(p) || p.startsWith('~/') || /^[A-Za-z]:[\\/]/.test(p);
}


/** @param {string} hubName @param {string} remote @param {string|null} ref @param {ResolveContext} [options] @returns {string} */
function ensureRemoteHubCache(hubName, remote, ref, { fetch = false, env = process.env } = {}) {
  const cacheDir = resolveInside(globalCacheDir(env), sanitizeHubName(hubName));
  fs.mkdirSync(path.dirname(cacheDir), { recursive: true });
  if (!fs.existsSync(path.join(cacheDir, '.git'))) {
    const cloneArgs = ['clone', '--depth', '1'];
    if (ref) cloneArgs.push('--branch', ref);
    cloneArgs.push(remote, cacheDir);
    try {
      execFileSync('git', cloneArgs, { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      // Fallback when ref is a commit SHA rather than a branch/tag
      execFileSync('git', ['clone', remote, cacheDir], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      if (ref) git(cacheDir, ['checkout', ref], env);
    }
  } else if (fetch || ref) {
    if (fetch) {
      git(cacheDir, ['fetch', '--all', '--tags', '--prune'], env);
    }
    if (ref) {
      const target = tryGit(cacheDir, ['rev-parse', '--verify', `origin/${ref}`], env)
        ? `origin/${ref}`
        : tryGit(cacheDir, ['rev-parse', '--verify', ref], env)
          ? ref
          : null;
      if (target) {
        git(cacheDir, ['checkout', '--detach', target], env);
      } else {
        git(cacheDir, ['fetch', '--all', '--tags', '--prune'], env);
        const retryTarget = tryGit(cacheDir, ['rev-parse', '--verify', `origin/${ref}`], env) ? `origin/${ref}` : ref;
        git(cacheDir, ['checkout', '--detach', retryTarget], env);
      }
    } else if (fetch) {
      tryGit(cacheDir, ['pull', '--ff-only'], env);
    }
  }
  return cacheDir;
}


/** @param {VirtualHubSnapshot} snapshot @param {string|null} name @param {string} remote @returns {StreamResolution} */
function streamResolution(snapshot,name,remote) {
  return {
    ok:true, name:name || snapshot.hubName, dir:snapshot.virtualUri, virtualUri:snapshot.virtualUri,
    sourceType:'stream', transport:snapshot.transport, remote, commit:snapshot.revision,
    manifest:snapshot.manifest, snapshot,
  };
}

/** @param {ResolveOptions} [options] @returns {Resolution} */
export function resolveHub(options={}) {
  return createHubResolver(options)(options);
}

// Take a single configuration snapshot for each traversal, including diamond dependencies.
/** @param {ResolveContext} [context] @returns {Resolver<HubRequest,Resolution>} */
export function createHubResolver({repoRoot=null,env=process.env,fetch=false,source={lookup:getSnapshotByVirtualUri,read:streamHubSnapshotSync}}={}) {
  const globalCfg=loadGlobalConfig(env).config;
  const subscriptions=repoRoot ? loadConfig(repoRoot).config.hubs : [];
  const byName=new Map(subscriptions.map(sub=>[sub.name,sub]));
  const firstEnabled=subscriptions.find(sub=>sub.enabled);
  const overrides=repoRoot ? loadProjectLocalConfig(repoRoot).data.hubLocalPaths : null;
  return ({relativeBaseDir=null,hubName=null,hubPath=null,hubRemote=null,transport=null,preferStream=false,ref=null})=>{
    const projectSub=hubName ? byName.get(hubName) : firstEnabled;
    const chosenName = hubName || projectSub?.name || globalCfg.defaultHub || null;
    const registryEntry = chosenName && Object.hasOwn(globalCfg.hubs,chosenName) ? globalCfg.hubs[chosenName] : null;
    const effectiveRef = ref || projectSub?.ref || registryEntry?.defaultBranch || null;
    const effectiveTransport = transport || projectSub?.transport || registryEntry?.transport || null;
    const forceRemoteStream =
      preferStream ||
      (effectiveTransport && !['local', 'git', 'auto'].includes(effectiveTransport)) ||
      effectiveTransport === 'stream' ||
      Boolean(hubRemote && !hubName && !hubPath);

    /** @param {string} remote @param {string|null} hint @returns {Resolution|null} */
    function readRemote(remote,hint) {
      if ((hint || env['RULEBOOK_HUB_TRANSPORT']) === 'local') return null;
      const locator=parseHubLocator(remote,{ref:effectiveRef,transportHint:hint,env});
      if (!locator || !SUPPORTED_STREAM_TRANSPORTS.includes(locator.transport)) return null;
      try {
        const snap=source.read(locator,{fetch,env,hubNameOverride:chosenName});
        return streamResolution(snap,chosenName,remote);
      } catch(err) {
        return {ok:false,error:err instanceof Error ? err.message : String(err)};
      }
    }

    // 1. Explicit path (or stream:// URI / streamable remote locator passed as hubPath)
    if (hubPath) {
      if (typeof hubPath === 'string' && hubPath.startsWith('stream://')) {
        const cached = source.lookup(hubPath);
        if (!cached) return { ok: false, error: `Streamed hub snapshot "${hubPath}" not found` };
        return streamResolution(cached.snapshot,chosenName,cached.snapshot.remote);
      }
      const stream = readRemote(hubPath,effectiveTransport);
      if (stream) return stream;
      const baseForRel =
        relativeBaseDir && !String(relativeBaseDir).startsWith('stream://')
          ? relativeBaseDir
          : repoRoot || process.cwd();
      const abs = hubPath.startsWith('~/')
        ? path.resolve(env['HOME'] || env['USERPROFILE'] || os.homedir(), hubPath.slice(2))
        : path.resolve(baseForRel,hubPath);
      if (!fs.existsSync(abs)) return { ok: false, error: `Hub directory "${abs}" does not exist` };
      const manifest = loadHubManifest(abs);
      const name = chosenName || manifest?.name || sanitizeHubName(path.basename(abs));
      return {
        ok: true,
        name,
        dir: abs,
        sourceType: 'local',
        transport: 'local',
        remote: tryGit(abs, ['remote', 'get-url', 'origin'], env) || registryEntry?.remote || null,
        commit: tryGit(abs, ['rev-parse', 'HEAD'], env),
        manifest,
        snapshot: null,
      };
    }

    if (!forceRemoteStream) {
      // 2. Machine-local project override (.rules/local.json hubLocalPaths[chosenName])
      const localOverridePath = chosenName && overrides && Object.hasOwn(overrides,chosenName) ? overrides[chosenName] : null;
      if (chosenName && localOverridePath && fs.existsSync(localOverridePath)) {
        const abs = path.resolve(localOverridePath);
        const manifest = loadHubManifest(abs);
        return {
          ok: true,
          name: chosenName,
          dir: abs,
          sourceType: 'local',
          transport: 'local',
          remote: projectSub?.remote || registryEntry?.remote || null,
          commit: tryGit(abs, ['rev-parse', 'HEAD'], env),
          manifest,
          snapshot: null,
        };
      }

      // 3. Global hub registry local path
      if (chosenName && registryEntry?.path && fs.existsSync(registryEntry.path)) {
        const abs = path.resolve(registryEntry.path);
        const manifest = loadHubManifest(abs);
        return {
          ok: true,
          name: chosenName,
          dir: abs,
          sourceType: 'local',
          transport: 'local',
          remote: registryEntry.remote || tryGit(abs, ['remote', 'get-url', 'origin'], env) || null,
          commit: tryGit(abs, ['rev-parse', 'HEAD'], env),
          manifest,
          snapshot: null,
        };
      }

      // 4. Relative path inside project .rules/config.json subscription
      if (repoRoot && projectSub?.path && !isAbsoluteOrHomePath(projectSub.path)) {
        const abs = path.resolve(repoRoot, projectSub.path);
        if (fs.existsSync(abs)) {
          const manifest = loadHubManifest(abs);
          return {
            ok: true,
            name: chosenName || manifest?.name || sanitizeHubName(path.basename(abs)),
            dir: abs,
            sourceType: 'local',
            transport: 'local',
            remote: projectSub.remote || tryGit(abs, ['remote', 'get-url', 'origin'], env) || null,
            commit: tryGit(abs, ['rev-parse', 'HEAD'], env),
            manifest,
            snapshot: null,
          };
        }
      }
    }

    // 5. Cloneless remote stream (GitHub, Gist, GitLab, SSH, Google Drive, S3/R2, HTTPS) OR git clone fallback
    const effectiveRemote = hubRemote || projectSub?.remote || registryEntry?.remote || null;
    if (effectiveRemote) {
      const hint = effectiveTransport === 'stream' ? null : effectiveTransport;
      const stream = readRemote(effectiveRemote,hint);
      if (stream) return stream;
      const name = chosenName || sanitizeHubName(path.basename(effectiveRemote, '.git'));
      const cacheDir = ensureRemoteHubCache(name, effectiveRemote, effectiveRef, { fetch, env });
      const manifest = loadHubManifest(cacheDir);
      return {
        ok: true,
        name,
        dir: cacheDir,
        sourceType: 'cache',
        transport: 'git',
        remote: effectiveRemote,
        commit: tryGit(cacheDir, ['rev-parse', 'HEAD'], env),
        manifest,
        snapshot: null,
      };
    }

    return {
      ok: false,
      error: chosenName
        ? `Hub "${chosenName}" could not be resolved (not registered locally and no remote URL configured). Register it via hub_register or declare its remote URL.`
        : 'No centralized rulebook hub configured or registered. Run hub_init or hub_register first.',
    };
  };
}
