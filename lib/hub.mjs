// Centralized rulebook hub repository engine (v3):
// - 1-to-many ordered hub subscriptions (project & global scopes)
// - Hub-to-hub inheritance (`extends`) with transitive remote auto-resolution & diamond deduplication
// - Cross-hub pack composition (`<parent-hub>:<pack>`) with cycle detection
// - Strict policy locks (`locked: true` + hub `requiredPacks`)
// - SHA-256 lockfile v2 (`resolvedOrder`, per-hub commits, file provenance)
// - Effective-rule provenance & per-hub budget inspection (`explainRules`)

import { sanitizeHubName, resolvePackPolicies, resolvePackPoliciesAcrossGraph, resolvePackRules, resolvePackRulesAcrossGraph } from './hub-packs.mjs';
export { resolvePackPolicies, resolvePackPoliciesAcrossGraph, resolvePackRules, resolvePackRulesAcrossGraph };
import {pullHubRules} from './hub-pull.mjs';
export {pullHubRules};
import {git, tryGit, isGitRepo, gitAutoCommit,gitFailure} from './hub-git.mjs';
import {openHubTarget,loadHubPoliciesFromDir} from './hub-target.mjs';
import {registerHub,unregisterHub,listHubs} from './hub-registration.mjs';
export {registerHub,unregisterHub,listHubs};
import {resolveHubGraph} from './hub-graph.mjs';
export {resolveHubGraph};
export {listHubCatalog,readHubRule,searchHubRules} from './hub-catalog.mjs';
import fs from 'node:fs';
import { LIFECYCLE_FIELDS } from './governance.mjs';
import path from 'node:path';
import {resolveHub} from './hub-resolution.mjs';
export {resolveHub};
import {subscribeToHub} from './hub-subscriptions.mjs';
export {subscribeToHub};
export {unsubscribeFromHub,reorderHubSubscriptions} from './hub-subscriptions.mjs';
import {
  parseFrontmatter,
  serializeFrontmatter,
  validateRuleFrontmatter,
} from './frontmatter.mjs';
import { analyzeClaudePaths } from './globs.mjs';
import {GLOBAL_STARTER} from './global.mjs';
import { createBackupSnapshot } from './adopt.mjs';
import {
  POLICY_SCHEMA_VERSION,
  loadCanonicalPolicies,
  normalizeDecision,
  validatePolicyDocument,
} from './policy.mjs';
import {
  buildVirtualHubSnapshot,
  isStreamableRemote,
  listSupportedTransports,
  parseHubLocator,
  pushHubChangesSync,
} from './transports/index.mjs';

export { listSupportedTransports, parseHubLocator };
import {
  globalRulesDir,
  loadCanonicalRulesFromDir,
  loadConfig,
  loadGlobalConfig,
  normalizeRuleRelPath,
  resolveInside,
  rulesDir,
  toPosix,
} from './config.mjs';

import {
  HUB_MANIFEST_FILE, loadHubManifest, loadRawPacks, normalizeHubExtendEntry,
  formatHubManifestObject, writeHubManifest,
} from './hub-manifest.mjs';
export {HUB_MANIFEST_FILE, loadHubManifest, normalizeHubExtendEntry};
export {HUB_MANIFEST_VERSION} from './hub-manifest.mjs';

export {explainRules,getRulebookStatus} from './hub-status.mjs';

import {initHub,renderHubReadme} from './hub-inheritance.mjs';
export {initHub};
export {configureHubInheritance,refactorHubInheritance} from './hub-inheritance.mjs';

import {decodePack,readDocument} from './hub-decode.mjs';
/** @import {MutableFields,StoreRule,StorePolicy,RuleResult,PolicyResult,ExportOptions,ExportResult,PushOptions,PushResult} from './hub-write-contracts.mjs' */
/** @import {ParsedFields,SerializedFields} from './frontmatter-contracts.mjs' */
/** @import {CommitResult} from './hub-target-contracts.mjs' */
/** @import {CanonicalRule} from './config-contracts.mjs' */

/** @param {ParsedFields} fields @returns {fields is ParsedFields & SerializedFields} */
function flatFields(fields){
  return Object.values(fields).every(value=>!Array.isArray(value) || !value.some(Array.isArray));
}

/** @param {string|undefined} raw @param {string} name @param {'rules'|'policies'} kind
 * @param {string} rel @param {string} description @param {string[]|null} parents @returns {string} */
function updatePack(raw,name,kind,rel,description,parents){
  const label=kind==='rules'?'Rules':'Rules & policies';
  const original=raw?readDocument(raw):{name,description:description || label+' pack: '+name,extends:[],rules:[]};
  const members=raw?[...decodePack(name+'.json',raw)[kind]]:[];
  if(!members.includes(rel)){
    members.push(rel);
    members.sort();
  }
  const next={...original,...(parents?{extends:[...new Set(parents)]}:{}),[kind]:members};
  return JSON.stringify(next,null,2)+'\n';
}

// Store a rule directly into a centralized hub (or promote an existing project rule)
// with auto-commit enabled by default (commit: true).
/** @param {string} hubDir @param {StoreRule} [options] @returns {RuleResult} */
export function storeHubRule(
  hubDir,
  {
    name,
    mode,
    description,
    paths,
    harnesses,
    priority,
    id,
    overrides,
    locked,
    lifecycle,
    body,
    pack = null,
    packDescription = '',
    packExtends = null,
    fromRepoRoot = null,
    fromRepoRule = null,
    linkLocal = false,
    commit = true,
    commitMessage = null,
    dryRun = false,
    env = process.env,
  } = {},
) {
  const opened = openHubTarget(hubDir, { env });
  if (!opened.ok) return opened;
  const manifest = opened.manifest;

  let ruleRel;
  /** @type {string|null} */
  let originalRule=null;
  /** @type {MutableFields} */
  let fmData = {};
  let cleanBody = '';

  if (fromRepoRoot && fromRepoRule) {
    const srcRel = normalizeRuleRelPath(fromRepoRule);
    const srcAbs = resolveInside(rulesDir(fromRepoRoot), srcRel);
    if (!fs.existsSync(srcAbs)) {
      return { ok: false, error: `Source project rule ".rules/${srcRel}" does not exist` };
    }
    originalRule=fs.readFileSync(srcAbs,'utf8');
    const parsed = parseFrontmatter(originalRule);
    if(parsed.errors.length) return {ok:false,errors:[...parsed.errors],warnings:[]};
    fmData = { ...parsed.data };
    delete fmData.overrides; // Strip project-specific override metadata unless explicitly provided
    if (mode) fmData.mode = mode;
    if (description !== undefined) fmData.description = description;
    if (paths !== undefined) fmData.paths = paths;
    if (harnesses !== undefined) fmData.harnesses = harnesses;
    if (priority !== undefined) fmData.priority = priority;
    if (id !== undefined) fmData.id = id;
    if (overrides !== undefined && overrides !== '') fmData.overrides = overrides;
    if (locked !== undefined) fmData.locked = Boolean(locked);
    cleanBody = body !== undefined ? String(body).replace(/\r\n/g, '\n').trim() : parsed.body.trim();
    ruleRel = normalizeRuleRelPath(toPosix(name || srcRel).replace(/^rules\//, ''));
  } else {
    if (!name || !mode) {
      return { ok: false, error: 'storeHubRule requires "name" and "mode" (or "fromRepoRoot" + "fromRepoRule")' };
    }
    ruleRel = normalizeRuleRelPath(toPosix(name).replace(/^rules\//, ''));
    if (id !== undefined && id !== '') fmData.id = id;
    if (description !== undefined && description !== '') fmData.description = description;
    fmData.mode = mode;
    if (Array.isArray(paths) && paths.length > 0) fmData.paths = paths;
    if (Array.isArray(harnesses) && harnesses.length > 0) fmData.harnesses = harnesses;
    if (priority !== undefined && priority !== null) fmData.priority = priority;
    if (overrides !== undefined && overrides !== '') fmData.overrides = overrides;
    if (locked !== undefined) fmData.locked = Boolean(locked);
    cleanBody = String(body ?? '').replace(/\r\n/g, '\n').trim();
  }

  const existingFile = opened.kind === 'stream' ? null : path.join(opened.hubDir, 'rules', ruleRel);
  const existingRaw = existingFile
    ? (fs.existsSync(existingFile) ? fs.readFileSync(existingFile, 'utf8') : '')
    : opened.snapshot?.files[`rules/${ruleRel}`];
  const previous = existingRaw ? parseFrontmatter(existingRaw).data : {};
  for (const field of LIFECYCLE_FIELDS) {
    const value = lifecycle?.[field] ?? fmData[field] ?? previous[field];
    if (value !== undefined) fmData[field]=typeof value==='object' && value!==null?[...value]:value;
  }
  const validation = validateRuleFrontmatter(fmData, `rules/${ruleRel}`);
  const globErrors = fmData.mode === 'glob' && Array.isArray(fmData.paths)
    ? analyzeClaudePaths(fmData.paths.filter(path=>typeof path==="string")).errors
    : [];
  if (validation.errors.length > 0 || globErrors.length > 0) {
    return {
      ok: false,
      errors: [...validation.errors, ...globErrors],
      warnings: [...validation.warnings],
    };
  }

  if(!flatFields(fmData)) return {ok:false,error:'Nested rule metadata cannot be serialized'};
  const fm = serializeFrontmatter(fmData, {
    keyOrder: ['id', 'description', 'mode', 'paths', 'harnesses', 'priority', 'overrides', 'locked'],
    alwaysQuoteKeys: new Set(['description', 'paths', 'overrides']),
  });
  const renderedRule = `${fm}\n${cleanBody}\n`;

  if (opened.kind === 'stream') {
    const existed = opened.snapshot.rulesByRel.has(ruleRel);
    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        action: existed ? 'update' : 'create',
        hubName: manifest.name,
        hubDir: opened.hubDir,
        transport: opened.transport,
        targetPath: `rules/${ruleRel}`,
        pack,
        locked: Boolean(fmData.locked),
        overrides: fmData.overrides ?? null,
        wouldCommit: true,
        wouldLinkLocal: Boolean(linkLocal && fromRepoRoot && fromRepoRule),
      };
    }

    /** @type {Record<string, string>} */
    const upserts = { [`rules/${ruleRel}`]: renderedRule };
    let updatedPack = null;
    if (pack) {
      const packSlug = sanitizeHubName(pack);
      const packRel = `packs/${packSlug}.json`;
      upserts[packRel]=updatePack(opened.snapshot.files[packRel],packSlug,'rules',ruleRel,packDescription,packExtends);
      updatedPack = packSlug;
    }

    const nextSnap = buildVirtualHubSnapshot({
      files: { ...opened.snapshot.files, ...upserts },
      locator: opened.locator,
      hubNameHint: manifest.name,
    });
    upserts['README.md'] = renderHubReadme(manifest, nextSnap.packsMap, nextSnap.rules, nextSnap.policies);

    const defaultMsg = existed ? `fix(rules): update ${ruleRel}` : `feat(rules): add ${ruleRel}`;
    const pushRes = pushHubChangesSync(
      opened.locator,
      { upserts, message: commitMessage || defaultMsg },
      { currentSnapshot: opened.snapshot, env },
    );
    if (!pushRes.ok) return {...pushRes,ok:false,error:pushRes.error ?? 'Hub write failed'};

    let linkedResult = null;
    if (linkLocal && fromRepoRoot && fromRepoRule && originalRule!==null) {
      const srcRel = normalizeRuleRelPath(fromRepoRule);
      const srcAbs = resolveInside(rulesDir(fromRepoRoot), srcRel);
const projLoaded = loadConfig(fromRepoRoot);
      const existingSub = (projLoaded.config.hubs || []).find((h) => h.name === manifest.name) ?? {packs:[],include:[],exclude:[]};
      const nextInclude = [...new Set([...(existingSub.include || []), ruleRel])].sort();
      linkedResult = subscribeToHub({
        repoRoot: fromRepoRoot,
        scope: 'project',
        hubName: manifest.name,
        hubRemote: opened.remote,
        packs: existingSub.packs || [],
        include: nextInclude,
        exclude: (existingSub.exclude || []).filter((e) => e !== ruleRel),
        pull: true,
        fetch: true,
        env,
      },[{source:srcAbs,original:originalRule,target:'hub/'+manifest.name+'/'+ruleRel,content:renderedRule}]);
    }

    return {
      ok: true,
      action: existed ? 'updated' : 'created',
      hubName: manifest.name,
      hubDir: opened.hubDir,
      transport: opened.transport,
      streamedWrite: true,
      targetPath: `rules/${ruleRel}`,
      relPath: ruleRel,
      pack: updatedPack,
      locked: Boolean(fmData.locked),
      overrides: fmData.overrides ?? null,
      commit: { committed: true, commit: pushRes.revision, message: commitMessage || defaultMsg, url: pushRes.url },
      linkedLocal: linkedResult,
    };
  }

  const absHub = opened.hubDir;
  const destAbs = resolveInside(path.join(absHub, 'rules'), ruleRel);
  const existed = fs.existsSync(destAbs);

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      action: existed ? 'update' : 'create',
      hubName: manifest.name,
      targetPath: `rules/${ruleRel}`,
      pack,
      locked: Boolean(fmData.locked),
      overrides: fmData.overrides ?? null,
      wouldCommit: Boolean(commit),
      wouldLinkLocal: Boolean(linkLocal && fromRepoRoot && fromRepoRule),
    };
  }

  fs.mkdirSync(path.dirname(destAbs), { recursive: true });
  fs.writeFileSync(destAbs, renderedRule, 'utf8');

  const touched = [`rules/${ruleRel}`, 'README.md'];

  let updatedPack = null;
  if (pack) {
    const packSlug = sanitizeHubName(pack);
    const packRel = `packs/${packSlug}.json`;
    const packAbs = resolveInside(absHub, packRel);
    const original=fs.existsSync(packAbs)?fs.readFileSync(packAbs,'utf8'):undefined;
    const next=updatePack(original,packSlug,'rules',ruleRel,packDescription,packExtends);
    fs.mkdirSync(path.dirname(packAbs),{recursive:true});
    fs.writeFileSync(packAbs,next,'utf8');
    touched.push(packRel);
    updatedPack = packSlug;
  }

  const allRules = loadCanonicalRulesFromDir(path.join(absHub, 'rules'), 'rules');
  const allPolicies = loadHubPoliciesFromDir(absHub);
  const packsMap = loadRawPacks(absHub);
  fs.writeFileSync(path.join(absHub, 'README.md'), renderHubReadme(manifest, packsMap, allRules, allPolicies), 'utf8');

  const defaultMsg = existed ? `fix(rules): update ${ruleRel}` : `feat(rules): add ${ruleRel}`;
  /** @type {CommitResult} */
  const commitResult = commit
    ? gitAutoCommit(absHub, touched, commitMessage || defaultMsg, env)
    : { committed: false, reason: 'commit disabled' };

  // Optionally link the promoted project rule into that hub's subscription in config.hubs[]
  let linkedResult = null;
  if (linkLocal && fromRepoRoot && fromRepoRule && originalRule!==null) {
    const srcRel = normalizeRuleRelPath(fromRepoRule);
    const srcAbs = resolveInside(rulesDir(fromRepoRoot), srcRel);
const projLoaded = loadConfig(fromRepoRoot);
    const existingSub = (projLoaded.config.hubs || []).find((h) => h.name === manifest.name) ?? {packs:[],include:[],exclude:[]};
    const nextInclude = [...new Set([...(existingSub.include || []), ruleRel])].sort();
    linkedResult = subscribeToHub({
      repoRoot: fromRepoRoot,
      scope: 'project',
      hubName: manifest.name,
      hubPath: absHub,
      packs: existingSub.packs || [],
      include: nextInclude,
      exclude: (existingSub.exclude || []).filter((e) => e !== ruleRel),
      pull: true,
      env,
    },[{source:srcAbs,original:originalRule,target:'hub/'+manifest.name+'/'+ruleRel,content:renderedRule}]);
  }

  return {
    ok: true,
    action: existed ? 'updated' : 'created',
    hubName: manifest.name,
    hubDir: absHub,
    targetPath: `rules/${ruleRel}`,
    relPath: ruleRel,
    pack: updatedPack,
    locked: Boolean(fmData.locked),
    overrides: fmData.overrides ?? null,
    commit: commitResult,
    linkedLocal: linkedResult,
  };
}

/**
 * Store or promote a canonical executable security policy (`policies/<id>.json`) into a centralized
 * team or personal hub repository, assign it to an optional pack, refresh `README.md`, and auto-commit locally.
 */
/** @param {string} hubDir @param {StorePolicy} [options] @returns {PolicyResult} */
export function storeHubPolicy(
  hubDir,
  {
    id,
    description = '',
    locked,
    harnesses = null,
    rules = [],
    pack = null,
    packDescription = '',
    packExtends = null,
    fromScope = 'project',
    fromRepoRoot = null,
    fromPolicyId = null,
    linkLocal = false,
    commit = true,
    commitMessage = null,
    dryRun = false,
    env = process.env,
  } = {},
) {
  const opened = openHubTarget(hubDir, { env });
  if (!opened.ok) return opened;
  const manifest = opened.manifest;

  let polDoc;
  let originalPolicy=null;
  if (fromPolicyId) {
    const loaded = loadCanonicalPolicies({
      scope: fromScope,
      repoRoot: fromScope === 'project' ? fromRepoRoot : null,
      env,
    });
    const srcPol = (loaded.policies || []).find((p) => p.id === fromPolicyId && !p.fromHub);
    if (!srcPol) {
      return { ok: false, error: `Local ${fromScope} policy "${fromPolicyId}" not found` };
    }
    originalPolicy={source:srcPol.absPath,original:fs.readFileSync(srcPol.absPath,'utf8')};
    polDoc = {
      version: POLICY_SCHEMA_VERSION,
      id: sanitizeHubName(id || srcPol.id),
      description: description || srcPol.description || '',
      locked: locked !== undefined ? Boolean(locked) : Boolean(srcPol.locked),
      ...(Array.isArray(harnesses) && harnesses.length > 0
        ? { harnesses: [...new Set(harnesses)] }
        : Array.isArray(srcPol.harnesses) && srcPol.harnesses.length > 0
          ? { harnesses: [...new Set(srcPol.harnesses)] }
          : {}),
      rules: Array.isArray(rules) && rules.length > 0 ? rules : srcPol.rules,
    };
  } else {
    const cleanId = sanitizeHubName(id || '');
    /** @type {Set<string>} */
    const seen = new Set();
    const dedupedRules = [];
    for (const r of Array.isArray(rules)?rules:[]) {
      const dec = (r && (typeof r==='object' && 'decision' in r && (normalizeDecision(r.decision) || r.decision))) || 'allow';
      const sig = JSON.stringify({
        kind: r?.kind,
        pattern: r && typeof r==='object' && 'pattern' in r ? r.pattern : undefined,
        host: r && typeof r==='object' && 'host' in r ? r.host : undefined,
        protocol: r && typeof r==='object' && 'protocol' in r ? r.protocol : undefined,
        name: r && typeof r==='object' && 'name' in r ? r.name : undefined,
        paths: r && typeof r==='object' && 'paths' in r ? r.paths : undefined,
        decision: dec,
      });
      if (seen.has(sig)) continue;
      seen.add(sig);
      dedupedRules.push(r);
    }
    polDoc = {
      version: POLICY_SCHEMA_VERSION,
      id: cleanId,
      description: String(description || ''),
      locked: Boolean(locked),
      ...(Array.isArray(harnesses) && harnesses.length > 0 ? { harnesses: [...new Set(harnesses)] } : {}),
      rules: dedupedRules,
    };
  }

  const polRel = `${polDoc.id}.json`;
  const check = validatePolicyDocument(polDoc, `policies/${polRel}`);
  if (!check.ok) {
    return { ok: false, errors: check.errors, warnings: check.warnings };
  }

  if (opened.kind === 'stream') {
    const existed = opened.snapshot.policiesByRel.has(polRel);
    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        action: existed ? 'update' : 'create',
        hubName: manifest.name,
        hubDir: opened.hubDir,
        transport: opened.transport,
        targetPath: `policies/${polRel}`,
        policy: polDoc,
        pack,
      };
    }

    /** @type {Record<string, string>} */
    const upserts = { [`policies/${polRel}`]: `${JSON.stringify(polDoc, null, 2)}\n` };
    let updatedPack = null;
    if (pack) {
      const packSlug = sanitizeHubName(pack);
      const packRel = `packs/${packSlug}.json`;
      upserts[packRel]=updatePack(opened.snapshot.files[packRel],packSlug,'policies',polRel,packDescription,packExtends);
      updatedPack = packSlug;
    }

    const nextSnap = buildVirtualHubSnapshot({
      files: { ...opened.snapshot.files, ...upserts },
      locator: opened.locator,
      hubNameHint: manifest.name,
    });
    upserts['README.md'] = renderHubReadme(manifest, nextSnap.packsMap, nextSnap.rules, nextSnap.policies);

    const defaultMsg = existed ? `fix(policies): update ${polRel}` : `feat(policies): add ${polRel}`;
    const pushRes = pushHubChangesSync(
      opened.locator,
      { upserts, message: commitMessage || defaultMsg },
      { currentSnapshot: opened.snapshot, env },
    );
    if (!pushRes.ok) return {...pushRes,ok:false,error:pushRes.error ?? 'Hub write failed'};

    let linkedResult = null;
    if (linkLocal && fromPolicyId && originalPolicy) {
const isGlobalScope = fromScope === 'global';
      const subs = isGlobalScope ? loadGlobalConfig(env).config.global.hubs : loadConfig(fromRepoRoot ?? '.').config.hubs;
      const existingSub = subs.find((h) => h.name === manifest.name) ?? {packs:[],include:[],exclude:[]};
      const nextPacks = updatedPack
        ? [...new Set([...(existingSub.packs || []), updatedPack])]
        : existingSub.packs || [];
      const nextInclude = !updatedPack
        ? [...new Set([...(existingSub.include || []), `policies/${polRel}`])]
        : existingSub.include || [];
      linkedResult = subscribeToHub({
        repoRoot: isGlobalScope ? null : fromRepoRoot,
        scope: fromScope,
        hubName: manifest.name,
        hubRemote: opened.remote,
        packs: nextPacks,
        include: nextInclude,
        exclude: existingSub.exclude || [],
        pull: true,
        fetch: true,
        env,
      },[{...originalPolicy,target:'hub/'+manifest.name+'/policies/'+polRel,content:JSON.stringify(polDoc,null,2)+'\n'}]);
    }

    return {
      ok: true,
      action: existed ? 'updated' : 'created',
      hubName: manifest.name,
      hubDir: opened.hubDir,
      transport: opened.transport,
      streamedWrite: true,
      targetPath: `policies/${polRel}`,
      policyId: polDoc.id,
      pack: updatedPack,
      locked: polDoc.locked,
      commit: { committed: true, commit: pushRes.revision, message: commitMessage || defaultMsg, url: pushRes.url },
      linkedLocal: linkedResult,
    };
  }

  const absHub = opened.hubDir;
  const destAbs = resolveInside(path.join(absHub, 'policies'), polRel);
  const existed = fs.existsSync(destAbs);

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      action: existed ? 'update' : 'create',
      hubName: manifest.name,
      hubDir: absHub,
      targetPath: `policies/${polRel}`,
      policy: polDoc,
      pack,
    };
  }

  fs.mkdirSync(path.dirname(destAbs), { recursive: true });
  fs.writeFileSync(destAbs, `${JSON.stringify(polDoc, null, 2)}\n`, 'utf8');
  const touched = [`policies/${polRel}`, 'README.md'];

  let updatedPack = null;
  if (pack) {
    const packSlug = sanitizeHubName(pack);
    const packRel = `packs/${packSlug}.json`;
    const packAbs = resolveInside(absHub, packRel);
    const original=fs.existsSync(packAbs)?fs.readFileSync(packAbs,'utf8'):undefined;
    const next=updatePack(original,packSlug,'policies',polRel,packDescription,packExtends);
    fs.mkdirSync(path.dirname(packAbs),{recursive:true});
    fs.writeFileSync(packAbs,next,'utf8');
    touched.push(packRel);
    updatedPack = packSlug;
  }

  const allRules = loadCanonicalRulesFromDir(path.join(absHub, 'rules'), 'rules');
  const allPolicies = loadHubPoliciesFromDir(absHub);
  const packsMap = loadRawPacks(absHub);
  fs.writeFileSync(path.join(absHub, 'README.md'), renderHubReadme(manifest, packsMap, allRules, allPolicies), 'utf8');

  const defaultMsg = existed ? `fix(policies): update ${polRel}` : `feat(policies): add ${polRel}`;
  /** @type {CommitResult} */
  const commitResult = commit
    ? gitAutoCommit(absHub, touched, commitMessage || defaultMsg, env)
    : { committed: false, reason: 'commit disabled' };

  let linkedResult = null;
  if (linkLocal && fromPolicyId && originalPolicy) {
const isGlobalScope = fromScope === 'global';
    const subs = isGlobalScope ? loadGlobalConfig(env).config.global.hubs : loadConfig(fromRepoRoot ?? '.').config.hubs;
    const existingSub = subs.find((h) => h.name === manifest.name) ?? {packs:[],include:[],exclude:[]};
    const nextPacks = updatedPack
      ? [...new Set([...(existingSub.packs || []), updatedPack])]
      : existingSub.packs || [];
    const nextInclude = !updatedPack
      ? [...new Set([...(existingSub.include || []), `policies/${polRel}`])]
      : existingSub.include || [];
    linkedResult = subscribeToHub({
      repoRoot: isGlobalScope ? null : fromRepoRoot,
      scope: fromScope,
      hubName: manifest.name,
      hubPath: absHub,
      packs: nextPacks,
      include: nextInclude,
      exclude: existingSub.exclude || [],
      pull: true,
      env,
    },[{...originalPolicy,target:'hub/'+manifest.name+'/policies/'+polRel,content:JSON.stringify(polDoc,null,2)+'\n'}]);
  }

  return {
    ok: true,
    action: existed ? 'updated' : 'created',
    hubName: manifest.name,
    hubDir: absHub,
    targetPath: `policies/${polRel}`,
    policyId: polDoc.id,
    pack: updatedPack,
    locked: polDoc.locked,
    commit: commitResult,
    linkedLocal: linkedResult,
  };
}

/**
 * Export a single user's personal global rules (`~/.config/rulebook/rules/`) and optional executable
 * policies (`~/.config/rulebook/policies/`) into a dedicated personal GitHub hub repository,
 * auto-commit locally, back up global files, and link `global.hubs[]` for multi-machine sync.
 */
/** @param {string|null} hubDir @param {ExportOptions} [options] @returns {ExportResult} */
export function exportGlobalToHub(
  hubDir,
  {
    name = null,
    description = 'Personal cross-harness rules and security policies synced across machines via Rulebook.',
    remote = null,
    transport = null,
    defaultBranch = 'main',
    pack = 'personal',
    includePolicies = true,
    policyIds = null,
    linkGlobal = true,
    commit = true,
    dryRun = false,
    env = process.env,
  } = {},
) {
  const streamTarget =
    (!hubDir && remote && isStreamableRemote(remote, { transportHint: transport, env }) ? remote : null) ||
    (hubDir && isStreamableRemote(hubDir, { transportHint: transport, env }) ? hubDir : null);
  const streamLocator = streamTarget ? parseHubLocator(streamTarget, { ref: defaultBranch, transportHint: transport, env }) : null;
  const absHub = streamLocator || !hubDir ? null : path.resolve(hubDir);
  if(!streamLocator && !absHub) return {ok:false,error:'Provide a hub directory or streaming remote'};
  const hubName = sanitizeHubName(name || (absHub ? path.basename(absHub) : streamLocator?.hubNameHint || 'personal-hub'));
  const packSlug = sanitizeHubName(pack || 'personal');

  const gRulesDir = globalRulesDir(env);
  const allLocalGlobalRules = loadCanonicalRulesFromDir(gRulesDir, gRulesDir).filter((r) => !r.fromHub);
  /** @param {CanonicalRule} r */
  const isUntouchedStarter = (r) =>
    r.relPath === 'core.md' &&
    r.raw.replace(/\r\n/g,'\n')===GLOBAL_STARTER;
  const hasCustomRules = allLocalGlobalRules.some((r) => !isUntouchedStarter(r));
  const localGlobalRules = hasCustomRules
    ? allLocalGlobalRules.filter((r) => !isUntouchedStarter(r))
    : allLocalGlobalRules;
  const untouchedStarterRules = hasCustomRules ? allLocalGlobalRules.filter(isUntouchedStarter) : [];
  const gPolicies = includePolicies
    ? (loadCanonicalPolicies({ scope: 'global', env }).policies || []).filter(
        (p) => !p.fromHub && (!Array.isArray(policyIds) || policyIds.includes(p.id)),
      )
    : [];

  const plannedRules = localGlobalRules.map((r) => ({
    sourceAbs: r.absPath,
    original:r.raw,
    sourceRel: r.relPath,
    hubRel: r.relPath.includes('/') ? r.relPath : `personal/${r.relPath}`,
    mode: r.frontmatter.mode || 'always',
    harnesses: r.frontmatter.harnesses || null,
    bytes: r.bytes,
    frontmatter: r.frontmatter,
    body: r.body,
  }));

  const plannedPolicies = gPolicies.map((p) => ({
    sourceAbs: p.absPath,
    original:fs.readFileSync(p.absPath,'utf8'),
    id: p.id,
    hubRel: `${p.id}.json`,
    ruleCount: p.rules.length,
    locked: p.locked,
    description: p.description,
    harnesses: p.harnesses,
    rules: p.rules,
  }));

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      hubName,
      hubDir: absHub || streamLocator?.canonical || null,
      transport: streamLocator?.transport || 'local',
      remote: remote || streamTarget,
      pack: packSlug,
      plannedRuleCount: plannedRules.length,
      plannedPolicyCount: plannedPolicies.length,
      plannedRules: plannedRules.map((r) => ({
        from: r.sourceRel,
        to: `rules/${r.hubRel}`,
        mode: r.mode,
        harnesses: r.harnesses,
        bytes: r.bytes,
      })),
      plannedPolicies: plannedPolicies.map((p) => ({
        from: `${p.id}.json`,
        to: `policies/${p.hubRel}`,
        ruleCount: p.ruleCount,
      })),
      wouldLinkGlobal: Boolean(linkGlobal),
    };
  }

  // Prepare identical payloads for local and streaming destinations.
  /** @type {import('./hub-pull-contracts.mjs').Promotion[]} */
  const promotions=[];
  /** @type {Record<string,string>} */
  const payload={};
  const packRuleRels=plannedRules.map(rule=>rule.hubRel);
  const packPolicyRels=plannedPolicies.map(policy=>policy.hubRel);
  if(new Set(packRuleRels).size!==packRuleRels.length) return {ok:false,error:'Duplicate personal rule destination'};
  for(const rule of plannedRules){
    const {overrides,...fields}=rule.frontmatter;
    if(!flatFields(fields)) return {ok:false,error:'Nested rule metadata in '+rule.sourceRel};
    const fm=serializeFrontmatter(fields,{
      keyOrder:['id','description','mode','paths','harnesses','priority','overrides','locked'],
      alwaysQuoteKeys:new Set(['description','paths','overrides']),
    });
    const content=fm+'\n'+rule.body+'\n';
    payload['rules/'+rule.hubRel]=content;
    promotions.push({source:rule.sourceAbs,original:rule.original,target:'hub/'+hubName+'/'+rule.hubRel,content});
  }
  for(const policy of plannedPolicies){
    const doc={
      version:POLICY_SCHEMA_VERSION,id:policy.id,description:policy.description,locked:Boolean(policy.locked),
      ...(policy.harnesses.length?{harnesses:policy.harnesses}:{}),rules:policy.rules,
    };
    const content=JSON.stringify(doc,null,2)+'\n';
    payload['policies/'+policy.hubRel]=content;
    promotions.push({source:policy.sourceAbs,original:policy.original,target:'hub/'+hubName+'/policies/'+policy.hubRel,content});
  }
  const first=promotions[0];
  if(first){
    for(const starter of untouchedStarterRules){
      promotions.push({...first,source:starter.absPath,original:starter.raw});
    }
  }
  if (streamLocator) {
    const upserts=payload;
    const manifestObj = formatHubManifestObject({
      name: hubName,
      description,
      defaultPacks: [packSlug],
      requiredPacks: [],
      extends: [],
    });
    upserts[HUB_MANIFEST_FILE] = `${JSON.stringify(manifestObj, null, 2)}\n`;
    upserts[`packs/${packSlug}.json`] = `${JSON.stringify(
      {
        name: packSlug,
        description: `Personal shared rules and policies (${hubName})`,
        extends: [],
        rules: [...new Set(packRuleRels)].sort(),
        ...(packPolicyRels.length > 0 ? { policies: [...new Set(packPolicyRels)].sort() } : {}),
      },
      null,
      2,
    )}\n`;

    const virtualSnap = buildVirtualHubSnapshot({
      files: upserts,
      locator: streamLocator,
      hubNameHint: hubName,
    });
    upserts['README.md'] = renderHubReadme(manifestObj, virtualSnap.packsMap, virtualSnap.rules, virtualSnap.policies);

    const pushRes = pushHubChangesSync(
      streamLocator,
      {
        upserts,
        message: `feat(personal): sync global rules and policies into ${hubName}`,
        branch: defaultBranch,
      },
      { env },
    );
    if (!pushRes.ok) return {...pushRes,ok:false,error:pushRes.error ?? 'Hub write failed'};

    registerHub({
      name: hubName,
      remote: streamTarget,
      transport: streamLocator.transport,
      defaultBranch,
      env,
    });

    let backup = null;
    let subscription = null;
    if (linkGlobal) {
      const filesToBackup=promotions.map(item=>item.source);
      backup = createBackupSnapshot({
        scope: 'global',
        files: filesToBackup,
        reason: 'export-personal-hub-stream',
        env,
      });
      subscription = subscribeToHub({
        scope: 'global',
        hubName,
        hubRemote: streamTarget,
        transport: streamLocator.transport,
        packs: [packSlug],
        pull: true,
        fetch: true,
        env,
      },promotions);
    }

    return {
      ok: subscription ? subscription.ok : true,
      dryRun: false,
      hubName,
      hubDir: streamLocator.canonical,
      transport: streamLocator.transport,
      streamedWrite: true,
      pack: packSlug,
      exportedRules: plannedRules.map((r) => `rules/${r.hubRel}`),
      exportedPolicies: plannedPolicies.map((p) => `policies/${p.hubRel}`),
      commit: { committed: true, commit: pushRes.revision, url: pushRes.url },
      backupId: backup?.backupId || null,
      linkedGlobal: subscription,
    };
  }

  if(!absHub) return {ok:false,error:'Missing local hub directory'};
  // 1. Initialize or load the personal hub repository
  const basePackFile=path.join(absHub,'packs','base.json');
  const hadBasePack=fs.existsSync(basePackFile);
  const initialized=initHub(absHub, {
    name: hubName,
    description,
    remote,
    defaultBranch,
    gitInit: true,
    commit: false,
    register: true,
    env,
  });

  if (remote && isGitRepo(absHub)) {
    const curOrigin = tryGit(absHub, ['remote', 'get-url', 'origin'], env);
    if (!curOrigin) {
      tryGit(absHub, ['remote', 'add', 'origin', remote], env);
    } else if (curOrigin !== remote) {
      tryGit(absHub, ['remote', 'set-url', 'origin', remote], env);
    }
    registerHub({ name: hubName, hubPath: absHub, remote, defaultBranch, env });
  }

  const touched = [HUB_MANIFEST_FILE, 'README.md', `packs/${packSlug}.json`];

  // Remove starter global/core.md if initHub just created placeholder boilerplate and we have real personal rules
  const starterCore = path.join(absHub, 'rules', 'global', 'core.md');
  if(plannedRules.length && initialized.createdStarter){
    fs.unlinkSync(starterCore);
    touched.push('rules/global/core.md');
    if(!hadBasePack){
      fs.unlinkSync(basePackFile);
      touched.push('packs/base.json');
    }
  }

  for(const [relative,content] of Object.entries(payload)){
    const dest=resolveInside(absHub,relative);
    fs.mkdirSync(path.dirname(dest),{recursive:true});
    fs.writeFileSync(dest,content,'utf8');
    touched.push(relative);
  }

  // 3. Write personal pack & update defaultPacks in rulebook-hub.json
  const packFile = path.join(absHub, 'packs', `${packSlug}.json`);
  const existingPack = fs.existsSync(packFile) ? decodePack(path.basename(packFile),fs.readFileSync(packFile,'utf8')) : null;
  const mergedRules = [...new Set([...(existingPack?.rules || []), ...packRuleRels])].sort();
  const mergedPolicies = [...new Set([...(existingPack?.policies || []), ...packPolicyRels])].sort();
  fs.mkdirSync(path.dirname(packFile), { recursive: true });
  fs.writeFileSync(
    packFile,
    `${JSON.stringify(
      {
        name: packSlug,
        description: existingPack?.description || `Personal shared rules and policies (${hubName})`,
        extends: existingPack?.extends || [],
        rules: mergedRules,
        ...(mergedPolicies.length > 0 ? { policies: mergedPolicies } : {}),
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  const curManifest = loadHubManifest(absHub);
  if(!curManifest) return {ok:false,error:'Missing personal hub manifest'};
  const savedManifest = writeHubManifest(absHub, {
    ...curManifest,
    description: curManifest?.description || description,
    defaultPacks: [packSlug],
  });

  const allRules = loadCanonicalRulesFromDir(path.join(absHub, 'rules'), 'rules');
  const allPolicies = loadHubPoliciesFromDir(absHub);
  const packsMap = loadRawPacks(absHub);
  fs.writeFileSync(path.join(absHub, 'README.md'), renderHubReadme(savedManifest, packsMap, allRules, allPolicies), 'utf8');

  /** @type {CommitResult} */
  const commitResult = commit
    ? gitAutoCommit(absHub, [...new Set(touched)], `feat(personal): sync global rules and policies into ${hubName}`, env)
    : { committed: false, reason: 'commit disabled' };

  // 4. Snapshot global local files, remove promoted copies, and subscribe global.hubs[] to personal hub
  let backup = null;
  let subscription = null;
  if (linkGlobal) {
    const filesToBackup=promotions.map(item=>item.source);
    backup = createBackupSnapshot({
      scope: 'global',
      files: filesToBackup,
      reason: 'export-personal-hub',
      env,
    });
    subscription = subscribeToHub({
      scope: 'global',
      hubName,
      hubPath: absHub,
      hubRemote: remote || tryGit(absHub, ['remote', 'get-url', 'origin'], env) || null,
      packs: [packSlug],
      pull: true,
      env,
    },promotions);
  }

  return {
    ok: subscription ? subscription.ok : true,
    dryRun: false,
    hubName,
    hubDir: absHub,
    pack: packSlug,
    exportedRules: plannedRules.map((r) => `rules/${r.hubRel}`),
    exportedPolicies: plannedPolicies.map((p) => `policies/${p.hubRel}`),
    commit: commitResult,
    backupId: backup?.backupId || null,
    linkedGlobal: subscription,
  };
}

/**
 * Push committed changes in a local personal or team Rulebook hub repository to its git remote.
 */
/** @param {string} hubDir @param {PushOptions} [options] @returns {PushResult} */
export function pushHub(
  hubDir,
  { remoteName = 'origin', branch = null, setUpstream = true, dryRun = false, env = process.env } = {},
) {
  if (typeof hubDir === 'string' && (hubDir.startsWith('stream://') || isStreamableRemote(hubDir, { env }))) {
    return {
      ok: true,
      alreadyPushed: true,
      streamedWrite: true,
      hubDir,
      message: 'Cloneless streamed hubs commit directly to the remote transport on store/export; no separate git push is needed.',
    };
  }
  const absHub = path.resolve(hubDir);
  if (!isGitRepo(absHub)) {
    return { ok: false, error: `Hub directory "${absHub}" is not a git repository` };
  }
  const remoteUrl = tryGit(absHub, ['remote', 'get-url', remoteName], env);
  if (!remoteUrl) {
    return {
      ok: false,
      error: `Hub "${absHub}" has no git remote "${remoteName}" configured. Add a GitHub remote URL first.`,
    };
  }
  const activeBranch = branch || tryGit(absHub, ['symbolic-ref', '--short', 'HEAD'], env) || 'main';
  const commit = tryGit(absHub, ['rev-parse', '--short', 'HEAD'], env);
  const args = ['push', ...(setUpstream ? ['-u'] : []), remoteName, activeBranch];

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      hubDir: absHub,
      remote: remoteUrl,
      branch: activeBranch,
      commit,
      command: `git ${args.join(' ')}`,
    };
  }

  try {
    git(absHub, args, env);
    return {
      ok: true,
      dryRun: false,
      hubDir: absHub,
      remote: remoteUrl,
      branch: activeBranch,
      commit,
    };
  } catch (err) {
    return {
      ok: false,
      hubDir: absHub,
      remote: remoteUrl,
      branch: activeBranch,
      error: gitFailure(err),
    };
  }
}
