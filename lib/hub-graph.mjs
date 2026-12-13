import crypto from 'node:crypto';
import path from 'node:path';
import {HUB_SUBDIR_NAME,loadCanonicalRulesFromDir,loadGlobalConfig,toPosix} from './config.mjs';
import {planGlobalProjections} from './global.mjs';
import {HUB_MANIFEST_FILE,loadRawPacks} from './hub-manifest.mjs';
import {createHubResolver,isAbsoluteOrHomePath} from './hub-resolution.mjs';
import {loadHubPoliciesFromDir} from './hub-target.mjs';
import {sanitizeHubName,resolvePackPoliciesAcrossGraph,resolvePackRulesAcrossGraph} from './hub-packs.mjs';
/** @import {GraphOptions,HubGraph,HubNode,TraversalFrame,Edge} from './hub-graph-contracts.mjs' */
/** @import {SnapshotRule,SnapshotFile} from './transports/snapshot-contracts.mjs' */
/** @import {MaterializedFile} from './hub-materialization-contracts.mjs' */

/** @param {string} content @returns {string} */
export function sha256(content) {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

/** @param {string} text @returns {string} */
export function normalizeBodyForComparison(text) {
  return String(text || '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** @param {NodeJS.ProcessEnv} [env] @returns {Set<string>} */
function collectGlobalLockedBodyHashes(env = process.env) {
  const hashes = new Set();
  try {
    const gLoaded = loadGlobalConfig(env);
    if (!gLoaded.config.global?.installed || gLoaded.needsMigration) return hashes;
    const gPlan = planGlobalProjections(env);
    for (const r of gPlan.validRules) {
      if (r.locked === true && r.body) {
        hashes.add(sha256(normalizeBodyForComparison(r.body)));
      }
    }
  } catch {
    // non-fatal fallback
  }
  return hashes;
}

// Resolve a full ordered list of subscriptions plus all transitive `rulebook-hub.json` `extends` hubs.
// Performs cycle detection, diamond deduplication, ref-conflict checks, cross-hub pack expansion,
// `requiredPacks` inclusion, and strict `locked: true` exclusion guards.
/** @param {GraphOptions} [options] @returns {HubGraph} */
export function resolveHubGraph({
  source,
  subscriptions = [],
  repoRoot = null,
  allowGlobalLockedExcludes = false,
  fetch = false,
  env = process.env,
} = {}) {
  const enabledSubs = subscriptions.filter((s) => s && s.enabled !== false);
  /** @type {Set<string>} */
  const globalLockedHashes = allowGlobalLockedExcludes ? collectGlobalLockedBodyHashes(env) : new Set();
  /** @type {Map<string,HubNode>} */
  const nodes = new Map(); // hubName -> node metadata
  /** @type {string[]} */
  const errors = [];
  /** @type {string[]} */
  const warnings = [];

  // Record explicit direct refs so a consumer's direct subscription can pin a transitive diamond ref
  /** @type {Map<string,string>} */
  const directPins = new Map();
  for (const sub of enabledSubs) {
    if (sub.name && sub.ref) {
      directPins.set(sanitizeHubName(sub.name), String(sub.ref));
    }
  }

  // Edge requests accumulated during traversal so diamond dependencies union packs/includes cleanly
  // Each request: { hubName, viaHub, packs, include, exclude, isDirect }
  /** @type {Edge[]} */
  const edgeRequests = [];
  /** @type {string[]} */
  const postOrder = [];
  /** @type {HubNode[]} */
  const orderedNodes=[];

  const resolve = createHubResolver({repoRoot,fetch,env,...(source ? {source} : {})});
  /** @param {TraversalFrame} frame @param {HubNode} node @returns {void} */
  function select(frame,node) {
    const {spec,viaHub}=frame;
    const {name}=node;
    const hasExplicitSelection = spec.hasExplicitSelection ?? Boolean(spec.packs?.length || spec.include?.length);
    const edgePacks = hasExplicitSelection
      ? [...(spec.packs || [])]
      : [...node.manifest.defaultPacks];

    for (const p of edgePacks) node.requestedPacks.add(p);
    const include=(spec.include || []).map(p=>toPosix(p).replace(/^rules\//,''));
    const exclude=(spec.exclude || []).map(p=>toPosix(p).replace(/^rules\//,''));
    for (const inc of include) node.requestedInclude.add(inc);
    for (const exc of exclude) node.requestedExclude.add(exc);

    edgeRequests.push({
      node,
      hubName: name,
      viaHub,
      isDirect: !viaHub,
      packs: edgePacks,
      include,
      exclude,
    });
  }

  /** @type {string[]} */
  const directOrder=[];
  /** @type {Set<string>} */
  const active=new Set();
  /** @type {Map<string,ReturnType<typeof resolve>>} */
  const cache=new Map();
  /** @type {TraversalFrame[]} */
  const pending=enabledSubs.map(spec=>({spec,viaHub:null,relativeBaseDir:repoRoot})).reverse();
  for(let frame=pending.pop();frame;frame=pending.pop()){
    const {spec,viaHub,relativeBaseDir,finish}=frame;
    if(finish){
      active.delete(finish.name);
      postOrder.push(finish.name);
      orderedNodes.push(finish);
      select(frame,finish);
      continue;
    }
    const rawName = spec.name ? sanitizeHubName(spec.name) : null;
    const requestedBy = viaHub || 'direct subscription';
    const pinnedRef = (rawName && directPins.get(rawName)) || spec.ref || null;

    const request = {
      relativeBaseDir:spec.path || spec._absPath ? relativeBaseDir : null,
      hubName: rawName,
      hubPath: spec._absPath || (spec.path && !isAbsoluteOrHomePath(spec.path) ? spec.path : null),
      hubRemote: spec.remote || null,
      transport: spec.transport || null,
      ref: pinnedRef,
    };
    const key=JSON.stringify(request);
    const resolved=cache.get(key) ?? resolve(request);
    cache.set(key,resolved);
    if (!resolved.ok) {
      errors.push(viaHub ? `Parent hub "${rawName}" extended by "${viaHub}": ${resolved.error}` : resolved.error);
      continue;
    }

    const name = resolved.name;
    if (active.has(name)) {
      errors.push(`Circular hub inheritance detected: ${[...active, name].join(' -> ')}`);
      continue;
    }

    if (!resolved.manifest) {
      errors.push(`Hub "${name}" at "${resolved.dir}" is not initialized (${HUB_MANIFEST_FILE} missing)`);
      continue;
    }

    // Diamond ref-conflict check (when no direct pin overrides)
    if (!viaHub) directOrder.push(name);
    const existing = nodes.get(name);
    if (existing) {
      if (viaHub) existing.via.add(viaHub);
      if (!viaHub) existing.direct = true;

      if (!directPins.has(name) && spec.ref && existing.requestedRef && spec.ref !== existing.requestedRef) {
        errors.push(
          `Hub "${name}" has conflicting transitive ref pins: "${existing.requestedRef}" (via ${existing.requestedRefBy}) vs "${spec.ref}" (via ${requestedBy}). Pin "${name}" explicitly with a ref in config.json "hubs[]".`,
        );
      } else if (spec.ref && !existing.requestedRef) {
        existing.requestedRef = spec.ref;
        existing.requestedRefBy = requestedBy;
      }
      select(frame,existing);
      continue;
    }
    {
      const allRules = resolved.snapshot
        ? resolved.snapshot.rules
        : loadCanonicalRulesFromDir(path.join(resolved.dir, 'rules'), 'rules');
      const rulesByRel = resolved.snapshot
        ? resolved.snapshot.rulesByRel
        : new Map(allRules.map((r) => [r.relPath, r]));
      const allPolicies = resolved.snapshot
        ? resolved.snapshot.policies
        : loadHubPoliciesFromDir(resolved.dir);
      const policiesByRel = resolved.snapshot
        ? resolved.snapshot.policiesByRel
        : new Map(allPolicies.map((p) => [p.relPath, p]));
      const packsMap = resolved.snapshot
        ? resolved.snapshot.packsMap
        : loadRawPacks(resolved.dir);

      /** @type {HubNode} */
      const node = {
        name,
        dir: resolved.dir,
        remote: resolved.remote || spec.remote || null,
        ref: pinnedRef,
        requestedRef: spec.ref || null,
        requestedRefBy: requestedBy,
        commit: resolved.commit ?? null,
        sourceType: resolved.sourceType,
        transport: resolved.transport,
        manifest: resolved.manifest,
        direct: !viaHub,
        via: new Set(viaHub ? [viaHub] : []),
        parents: resolved.manifest.extends.map((e) => e.name),
        packsMap,
        rulesByRel,
        policiesByRel,
        requestedPacks: new Set(),
        requiredPacks: new Set(resolved.manifest.requiredPacks),
        requestedInclude: new Set(),
        requestedExclude: new Set(),
      };
      nodes.set(name,node);
      active.add(name);
      pending.push({...frame,finish:node});
      const base=node.sourceType==='stream' ? repoRoot : node.dir;
      for(const ext of [...node.manifest.extends].reverse()){
        pending.push({spec:ext,viaHub:name,relativeBaseDir:base});
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors, warnings, resolvedOrder: postOrder, nodes, desiredFiles: new Map() };
  }

  // Warn if direct subscription order had a child listed before its parent (topological order took precedence)
  const postIdx = new Map(postOrder.map((n, i) => [n, i]));
  for (const [i,child] of directOrder.entries()) {
    for (const parent of directOrder.slice(i+1)) {
      if (Number(postIdx.get(child)) > Number(postIdx.get(parent))) {
        warnings.push(
          `Subscription order adjusted so parent hub "${parent}" precedes child hub "${child}"`,
        );
      }
    }
  }

  // Collect desired rules per originating hub across all edges + each hub's `requiredPacks`
  // Map: materialized relPath ("hub/<originHub>/<relPath>") -> { originHub, hubRel, content, sha, locked, viaHubs: Set() }
  /** @type {Map<string,MaterializedFile>} */
  const desiredFiles = new Map();
  /** @param {MaterializedFile['kind']} kind @param {string} originHub @param {string} hubRel @param {string|null} viaHub @param {SnapshotFile} file */
  function contribute(kind,originHub,hubRel,viaHub,file) {
    const key = HUB_SUBDIR_NAME+'/'+originHub+'/'+(kind==='policy'?'policies/':'')+hubRel;
    const existing=desiredFiles.get(key);
    if(existing){
      if(viaHub) existing.viaHubs.add(viaHub);
      return;
    }
    const content=file.raw.replace(/\r\n/g,'\n');
    desiredFiles.set(key,{kind,originHub,hubRel,content,sha:sha256(content),locked:file.locked,
      viaHubs:new Set(viaHub?[viaHub]:[])});
  }

  /** @param {string} originHub @param {string} hubRel @param {string|null} viaHub */
  function addRuleToDesired(originHub,hubRel,viaHub) {
    const rule=nodes.get(originHub)?.rulesByRel.get(hubRel);
    if (!rule) {
      errors.push(`Subscribed hub rule "rules/${hubRel}" does not exist in hub "${originHub}"`);
      return;
    }
    contribute('rule',originHub,hubRel,viaHub,rule);
  }

  /** @param {string} originHub @param {string} polRelRaw @param {string|null} viaHub */
  function addPolicyToDesired(originHub,polRelRaw,viaHub) {
    const polRel = toPosix(polRelRaw).replace(/^policies\//, '');
    const normRel = polRel.endsWith('.json') ? polRel : `${polRel}.json`;
    const policy=nodes.get(originHub)?.policiesByRel.get(normRel);
    if (!policy) {
      errors.push(`Subscribed hub policy "policies/${normRel}" does not exist in hub "${originHub}"`);
    } else if (!policy.valid) {
      for (const e of policy.errors) errors.push(`Hub "${originHub}" ${e}`);
    } else {
      contribute('policy',originHub,normRel,viaHub,policy);
    }
  }

  // First: every hub in the resolved graph ALWAYS contributes its own `requiredPacks` (rules + policies)
  for (const {name:hubName,requiredPacks} of orderedNodes) {
    for (const reqPack of requiredPacks) {
      try {
        for (const item of resolvePackRulesAcrossGraph(nodes, hubName, reqPack)) {
          addRuleToDesired(item.hubName, item.relPath, item.hubName === hubName ? null : hubName);
        }
        for (const item of resolvePackPoliciesAcrossGraph(nodes, hubName, reqPack)) {
          addPolicyToDesired(item.hubName, item.relPath, item.hubName === hubName ? null : hubName);
        }
      } catch (err) {
        errors.push(String(err).replace(/^Error: /,''));
      }
    }
  }

  // Second: expand each edge's packs & includes, honoring edge-level excludes while blocking locked-rule excludes
  // (unless a direct project subscription excludes a rule whose exact normalized body is already locked & active globally).
  /** @param {SnapshotRule|undefined} ruleObj @param {Pick<Edge,'isDirect'|'viaHub'>} req @returns {boolean} */
  const isLockedRuleSatisfiedGlobally = (ruleObj, req) => {
    if (!allowGlobalLockedExcludes || !req.isDirect || req.viaHub || !ruleObj?.body) return false;
    return globalLockedHashes.has(sha256(normalizeBodyForComparison(ruleObj.body)));
  };

  /** @param {Set<string>} edgeExcludeSet @param {string} reqHubName @param {string} itemHubName @param {string} itemRelPath @returns {boolean} */
  const edgeMatchesExclude = (edgeExcludeSet, reqHubName, itemHubName, itemRelPath) => {
    if (edgeExcludeSet.has(itemRelPath) && itemHubName === reqHubName) return true;
    if (edgeExcludeSet.has(`${itemHubName}/${itemRelPath}`)) return true;
    return false;
  };

  /** @type {Set<string>} */
  const directGlobalExcludes = new Set(); // bare relPath or "<originHub>/<relPath>" from direct subscriptions
  for (const req of edgeRequests) {
    const node=req.node;
    const edgeExcludeSet = new Set(req.exclude);
    if (req.isDirect) {
      for (const e of edgeExcludeSet) {
        directGlobalExcludes.add(e);
      }
    }

    // Strict locked-rule exclusion guard: no edge (child hub or direct repo) may exclude a `locked: true` rule
    // unless allowGlobalLockedExcludes is true on a direct project subscription and global already locks identical content.
    for (const excRel of edgeExcludeSet) {
      const slash = excRel.indexOf('/');
      const prefixedNode = slash > 0 ? nodes.get(excRel.slice(0, slash)) : null;
      const targetNode = prefixedNode || node;
      const lookupRel = prefixedNode ? excRel.slice(slash + 1) : excRel;
      const targetRule = targetNode.rulesByRel.get(lookupRel);
      if (targetRule?.locked && !isLockedRuleSatisfiedGlobally(targetRule, req)) {
        errors.push(
          `locked_rule_excluded: Cannot exclude locked rule "rules/${lookupRel}" from hub "${targetNode.name}" (requested by ${req.viaHub ? `child hub "${req.viaHub}"` : 'repository subscription'})`,
        );
      }
    }

    for (const packName of req.packs) {
      try {
        for (const item of resolvePackRulesAcrossGraph(nodes, req.hubName, packName)) {
          const isExcludedByEdge =
            edgeMatchesExclude(edgeExcludeSet, req.hubName, item.hubName, item.relPath) ||
            (req.isDirect && edgeExcludeSet.has(item.relPath));
          if (isExcludedByEdge) {
            const originRule = nodes.get(item.hubName)?.rulesByRel.get(item.relPath);
            if (originRule?.locked && !isLockedRuleSatisfiedGlobally(originRule, req)) {
              const msg = `locked_rule_excluded: Cannot exclude locked rule "rules/${item.relPath}" from hub "${item.hubName}" (requested by ${req.viaHub ? `child hub "${req.viaHub}"` : 'repository subscription'})`;
              if (!errors.includes(msg)) errors.push(msg);
              continue;
            }
            continue;
          }
          const via = req.viaHub || (item.hubName !== req.hubName ? req.hubName : null);
          addRuleToDesired(item.hubName, item.relPath, via);
        }
        for (const polItem of resolvePackPoliciesAcrossGraph(nodes, req.hubName, packName)) {
          const polKey = `policies/${polItem.relPath}`;
          const isExcludedPol =
            edgeMatchesExclude(edgeExcludeSet, req.hubName, polItem.hubName, polKey) ||
            (req.isDirect && edgeExcludeSet.has(polKey));
          if (isExcludedPol) {
            const originPol = nodes.get(polItem.hubName)?.policiesByRel.get(polItem.relPath);
            if (originPol?.locked) {
              const msg = `locked_rule_excluded: Cannot exclude locked policy "policies/${polItem.relPath}" from hub "${polItem.hubName}"`;
              if (!errors.includes(msg)) errors.push(msg);
            }
            continue;
          }
          const via = req.viaHub || (polItem.hubName !== req.hubName ? req.hubName : null);
          addPolicyToDesired(polItem.hubName, polItem.relPath, via);
        }
      } catch (err) {
        errors.push(String(err).replace(/^Error: /,''));
      }
    }

    for (const incRel of req.include) {
      if (edgeExcludeSet.has(incRel)) continue;
      if (incRel.startsWith('policies/') || incRel.toLowerCase().endsWith('.json')) {
        addPolicyToDesired(req.hubName, incRel, req.viaHub);
      } else {
        addRuleToDesired(req.hubName, incRel, req.viaHub);
      }
    }
  }

  // Direct consumer exclude on an unlocked (or globally-satisfied locked) rule even if another pack brought it in.
  for (const [matRel, existing] of desiredFiles) {
    const member = existing.kind === 'policy' ? 'policies/' + existing.hubRel : existing.hubRel;
    const matchedDirect = directGlobalExcludes.has(existing.originHub+'/'+member) ||
      directGlobalExcludes.has(member) || directGlobalExcludes.has(existing.originHub+'/'+existing.hubRel) ||
      directGlobalExcludes.has(existing.hubRel);
    if (!matchedDirect) continue;
    if (existing.kind === 'policy') {
      if (existing.locked) {
        const message = `locked_rule_excluded: Cannot exclude locked policy "${member}" from hub "${existing.originHub}"`;
        if (!errors.includes(message)) errors.push(message);
      } else {
        desiredFiles.delete(matRel);
      }
      continue;
    }
    const originRule = nodes.get(existing.originHub)?.rulesByRel.get(existing.hubRel);
    if (existing.locked && !isLockedRuleSatisfiedGlobally(originRule, { isDirect: true, viaHub: null })) {
      const msg = `locked_rule_excluded: Cannot exclude locked rule "rules/${existing.hubRel}" from hub "${existing.originHub}"`;
      if (!errors.includes(msg)) errors.push(msg);
    } else {
      desiredFiles.delete(matRel);
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors, warnings, resolvedOrder: postOrder, nodes, desiredFiles };
  }

  return {
    ok: true,
    errors: [],
    warnings,
    resolvedOrder: postOrder,
    nodes,
    desiredFiles,
  };
}
