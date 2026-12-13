import path from 'node:path';
import {loadCanonicalRulesFromDir,toPosix} from './config.mjs';
import {registerHub} from './hub-registration.mjs';
import {resolveHub,isAbsoluteOrHomePath} from './hub-resolution.mjs';
import {loadRawPacks} from './hub-manifest.mjs';
import {sanitizeHubName,resolvePackRules} from './hub-packs.mjs';
import {pullHubRules} from './hub-pull.mjs';
import {recordHub,recordWorkspace} from './registry.mjs';
import {openSubscriptionStore} from './hub-subscription-store.mjs';
/** @import {Subscription} from './config-contracts.mjs' */
/** @import {OrderOptions,SubscribeOptions,RemoveOptions,ReorderOptions,SubscriptionResult,RemovalResult,ReorderResult} from './hub-subscription-contracts.mjs' */

/** @param {Subscription[]} currentList @param {Subscription} sub @param {OrderOptions} options @returns {Subscription[]} */
function upsertHubListEntry(currentList, sub, { replace = false, before = null, after = null, position = null } = {}) {
  if (replace) return [sub];
  const list = [...currentList];
  const existingIdx = list.findIndex((h) => h.name === sub.name);
  if (existingIdx >= 0) {
    list.splice(existingIdx, 1);
  }

  if (before) {
    const idx = list.findIndex((h) => h.name === sanitizeHubName(before));
    if (idx >= 0) {
      list.splice(idx, 0, sub);
      return list;
    }
  }
  if (after) {
    const idx = list.findIndex((h) => h.name === sanitizeHubName(after));
    if (idx >= 0) {
      list.splice(idx + 1, 0, sub);
      return list;
    }
  }
  if (typeof position === 'number' && Number.isInteger(position) && position >= 0) {
    const clamped = Math.min(position, list.length);
    list.splice(clamped, 0, sub);
    return list;
  }
  if (existingIdx >= 0) {
    list.splice(existingIdx, 0, sub);
    return list;
  }
  list.push(sub);
  return list;
}

// Upsert (or replace/position) a hub subscription in project `.rules/config.json` or global `~/.config/rulebook/config.json`.
/** @param {SubscribeOptions} [options] @param {readonly import("./hub-pull-contracts.mjs").Promotion[]} [promotions] @returns {SubscriptionResult} */
export function subscribeToHub(options={},promotions=[]) {
  const {
    repoRoot = null,
    scope = 'project',
    hubName = null,
    hubPath = null,
    hubRemote = null,
    transport = null,
    ref = null,
    packs = [],
    include = [],
    exclude = [],
    replace = false,
    before = null,
    after = null,
    position = null,
    pull = true,
    force = false,
    fetch = false,
    env = process.env,
  } = options;
  const store=openSubscriptionStore("subscribe",options);
  if(!store.ok) return store;
  const resolved = resolveHub({ repoRoot, hubName, hubPath, hubRemote, transport, ref, fetch, env });
  if (!resolved.ok) return resolved;

  // Write-time auto-optimization: move unequivocal pack names mistakenly placed in `include[]` (project scope)
  // and strip redundant `include[]` entries already covered by requested `packs[]`.
  const autoOptimized = [];
  const nextPacks = packs.map(String);
  const nextIncludes = [];
  const rawPacks=resolved.snapshot?.packsMap ?? loadRawPacks(resolved.dir);
  const hubRules=resolved.snapshot?.rules ?? loadCanonicalRulesFromDir(path.join(resolved.dir,'rules'),'rules');
  const rules = new Set(hubRules.map(rule=>rule.relPath));
  const selected = new Set(nextPacks);
  const candidates=[];
  for(const raw of include){
    const clean=toPosix(raw).replace(/^rules\//,'');
    const match=rules.has(clean) ? clean : clean+'.md';
    const stem=clean.replace(/^packs\//,'').replace(/\.(md|json)$/i,'');
    if(!rules.has(match) && scope==='project' && rawPacks.has(stem)){
      selected.add(stem);
      autoOptimized.push(`Auto-moved hub pack "${stem}" from include[] to packs[]`);
    } else {
      candidates.push({raw,clean,match});
    }
  }
  // Compute coverage after all misplaced packs have been classified, independent of input order.
  const covered=new Set();
  for(const pack of selected){
    if(!rawPacks.has(pack)) continue;
    try {
      for(const rule of resolvePackRules(rawPacks,pack)) covered.add(rule);
    } catch {
      // The subsequent pull reports cycles and unresolved references with full context.
    }
  }
  for(const {raw,clean,match} of candidates){
    if(rules.has(match) && covered.has(match)){
      autoOptimized.push(`Dropped redundant include "${raw}" (already covered by packs [${[...selected].join(', ')}])`);
    } else {
      nextIncludes.push(clean);
    }
  }
  /** @type {Subscription} */
  const sub={
    enabled:true,name:resolved.name,
    ...(resolved.remote ? {remote:resolved.remote} : {}),
    ...(transport ? {transport} : {}),
    ...(ref ? {ref} : {}),
    packs:[...selected],
    include:[...new Set(nextIncludes)],
    exclude:[...new Set(exclude.map(p=>toPosix(p).replace(/^rules\//,'')))],
  };
  const nextHubs=upsertHubListEntry(store.current,sub,{replace,before,after,position});
  const local=hubPath && isAbsoluteOrHomePath(hubPath) && resolved.sourceType==='local'
    ? {name:resolved.name,dir:resolved.dir} : undefined;
  store.save(nextHubs,local);

  if (hubPath && resolved.sourceType === 'local') {
    registerHub({
      name: resolved.name,
      hubPath: resolved.dir,
      remote: resolved.remote,
      env,
    });
  } else if (resolved.sourceType === 'stream' && resolved.remote) {
    registerHub({
      name: resolved.name,
      remote: resolved.remote,
      transport,
      env,
    });
  }

  const pullResult = pull
    ? pullHubRules({ repoRoot, scope, check: false, force, fetch: false, env },promotions)
    : null;

  recordHub({
    name: resolved.name,
    hubDir: resolved.dir,
    remote: sub.remote || null,
    subscriber: scope === 'global' ? 'global' : repoRoot,
    env,
  });
  if (scope !== 'global' && repoRoot) {
    recordWorkspace(repoRoot, { env });
  }

  return {
    ok: pullResult ? pullResult.ok : true,
    scope,
    subscription: sub,
    hubs: nextHubs,
    hubDir: resolved.dir,
    ...(autoOptimized.length > 0 ? { autoOptimized } : {}),
    pull: pullResult,
  };
}

// Remove a hub subscription by name and prune its materialized files via pullHubRules.
/** @param {RemoveOptions} [options] @returns {RemovalResult} */
export function unsubscribeFromHub(options={}) {
  const {
    repoRoot = null,
    scope = 'project',
    hubName,
    pull = true,
    force = false,
    env = process.env,
  } = options;
  if (!hubName) return { ok: false, error: 'hubName is required to unsubscribe' };
  const cleanName = sanitizeHubName(hubName);

  const store=openSubscriptionStore('unsubscribe',options);
  if(!store.ok) return store;
  const nextHubs=store.current.filter(sub=>sub.name!==cleanName);
  if(nextHubs.length===store.current.length){
    const label=scope==='global' ? 'Global scope' : 'Project';
    return {ok:false,scope,error:`${label} is not subscribed to hub "${cleanName}"`};
  }
  store.save(nextHubs,{name:cleanName,dir:null});

  const pullResult = pull ? pullHubRules({ repoRoot, scope, check: false, force, fetch: false, env }) : null;
  return {
    ok: pullResult ? pullResult.ok : true,
    scope,
    removed: cleanName,
    hubs: nextHubs,
    pull: pullResult,
  };
}

// Reorder subscribed hubs cleanly to control sibling layer precedence (later overrides earlier).
/** @param {ReorderOptions} [options] @returns {ReorderResult} */
export function reorderHubSubscriptions(options={}) {
  const {
    repoRoot = null,
    scope = 'project',
    order = [],
    pull = true,
    force = false,
    env = process.env,
  } = options;
  const cleanOrder=order.map(sanitizeHubName);
  const store=openSubscriptionStore('reorder',options);
  if(!store.ok) return store;
  const current=store.current;
  const byName = new Map(current.map((h) => [h.name, h]));
  if (cleanOrder.length !== current.length || cleanOrder.some((n) => !byName.has(n)) || new Set(cleanOrder).size !== cleanOrder.length) {
    return {
      ok: false,
      error: `Reorder list [${cleanOrder.join(', ')}] must contain each currently subscribed hub exactly once: [${current.map((h) => h.name).join(', ')}]`,
    };
  }

  const reordered=cleanOrder.map(name=>byName.get(name)).filter(sub=>sub!==undefined);
  store.save(reordered);

  const pullResult = pull ? pullHubRules({ repoRoot, scope, check: false, force, fetch: false, env }) : null;
  return {
    ok: pullResult ? pullResult.ok : true,
    scope,
    hubs: reordered,
    pull: pullResult,
  };
}
