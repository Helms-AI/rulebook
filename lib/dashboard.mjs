/** @import * as D from './dashboard-contracts.mjs' */
/** @import * as View from './dashboard-views.mjs' */
import {configList,configText} from './config-decode.mjs';
import {readDocument} from './hub-decode.mjs';
import {validatePolicyDocument} from './policy.mjs';
const configTexts=configList(configText);

// Rulebook Network Graph Aggregator & Zero-Dependency Local Browser Dashboard Server.
// Powers both the SEP-1865 MCP App (`ui://rulebook/dashboard.html` via `rulebook_open_dashboard`)
// and the standalone browser view (`node scripts/rulebook.mjs dashboard`).

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { planProjections, applySync } from './compiler.mjs';
import {
  globalConfigPath,
  globalRulesDir,
  loadCanonicalRules,
  loadCanonicalRulesFromDir,
  loadConfig,
  loadGlobalConfig,
  resolveGlobalHome,
  resolveRepoRoot,
} from './config.mjs';
import { syncGlobal } from './global.mjs';
import {
  explainRules,
  listHubCatalog,
  listHubs,
  parseHubLocator,
  pullHubRules,
  readHubRule,
} from './hub.mjs';
import { applyOptimizations, optimizeAll } from './optimizer.mjs';
import { loadCanonicalPolicies } from './policy.mjs';
import { loadMachineRegistry } from './registry.mjs';
import { detectActiveHarnesses } from './spi-discovery.mjs';
import { createPluginSourceWatcher, inspectDashboardBundleHtml } from './hot-reload.mjs';
import { computeSnapshotRevision, createRulebookWatchBus } from './watcher.mjs';

const PLUGIN_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
export const RULEBOOK_DASHBOARD_URI = 'ui://rulebook/dashboard.html';
export const MCP_APP_MIME = 'text/html;profile=mcp-app';

/** @type {Readonly<Record<string,string>>} */
const HARNESS_LABELS = Object.freeze({
  claude: 'Claude Code',
  codex: 'OpenAI Codex',
  antigravity: 'Google Antigravity',
  copilot: 'GitHub Copilot',
  cursor: 'Cursor',
  windsurf: 'Windsurf',
});

/**
 * Load the compiled single-file SEP-1865 / browser HTML bundle (`assets/dashboard.html`).
 * Honors `RULEBOOK_DASHBOARD_HTML` override for zero-rebuild UI hot reload.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function loadDashboardHtml(env = process.env) {
  const customPath = env?.['RULEBOOK_DASHBOARD_HTML'] ? path.resolve(env['RULEBOOK_DASHBOARD_HTML']) : null;
  const target = customPath && fs.existsSync(customPath)
    ? customPath
    : path.join(PLUGIN_ROOT, 'assets', 'dashboard.html');
  return fs.readFileSync(target, 'utf8');
}

/** @param {NodeJS.ProcessEnv} [env] @returns {import('./hot-reload-contracts.mjs').BundleRevision} */
export function loadDashboardBundleState(env = process.env) {
  try {
    return inspectDashboardBundleHtml(loadDashboardHtml(env));
  } catch {
    return { uiRevision: 'ui-none', cssRevision: 'css-none', jsRevision: 'js-none', cssText: '' };
  }
}

/** @param {string|null} remote @param {string|null} [localPath] @returns {string} */
function inferOrgFromRemote(remote, localPath = null) {
  if (remote) {
    const loc = parseHubLocator(remote);
    if (loc?.owner) return loc.owner;
    if (loc?.namespace) return loc.namespace.split('/')[0] || 'gitlab';
  }
  if (localPath) {
    const parts = path.resolve(localPath).split(path.sep).filter(Boolean);
    const ghIdx = parts.lastIndexOf('GitHub');
    if (ghIdx !== -1 && parts[ghIdx + 1] && parts[ghIdx + 2]) {
      return parts[ghIdx + 1] ?? 'local';
    }
  }
  return 'local';
}

/** @param {D.SnapshotOptions} [options] @returns {string[]} */
function discoverRulebookWorkspaces({ defaultCwd = process.cwd(), scanDirs = [], env = process.env } = {}) {
  /** @type {Set<string>} */
  const found = new Set();

  /** @param {string} candidate */
  const tryAdd = (candidate) => {
    if (!candidate) return;
    try {
      const abs = fs.existsSync(candidate) ? fs.realpathSync(candidate) : path.resolve(candidate);
      if (fs.existsSync(path.join(abs, '.rules', 'config.json'))) {
        found.add(abs);
      }
    } catch {
      // ignore unreadable paths
    }
  };

  const activeRepo = resolveRepoRoot(defaultCwd);
  if (activeRepo) tryAdd(activeRepo);

  const reg = loadMachineRegistry(env, { pruneMissing: true });
  for (const ws of Object.values(reg.workspaces || {})) {
    if (ws?.repoRoot) tryAdd(ws.repoRoot);
  }

  for (const dir of scanDirs || []) {
    tryAdd(dir);
  }

  // On the real user home (when RULEBOOK_HOME isn't sandboxed to /tmp), do a fast O(1)-depth check of ~/GitHub/{*,*/*}
  if (!env['RULEBOOK_HOME']) {
    const home = path.resolve(env['HOME'] || env['USERPROFILE'] || os.homedir());
    const ghRoot = path.join(home, 'GitHub');
    if (fs.existsSync(ghRoot)) {
      try {
        for (const l1 of fs.readdirSync(ghRoot, { withFileTypes: true })) {
          if (!l1.isDirectory() || l1.name.startsWith('.')) continue;
          const p1 = path.join(ghRoot, l1.name);
          tryAdd(p1);
          try {
            for (const l2 of fs.readdirSync(p1, { withFileTypes: true })) {
              if (!l2.isDirectory() || l2.name.startsWith('.')) continue;
              tryAdd(path.join(p1, l2.name));
            }
          } catch {
            // ignore permission errors
          }
        }
      } catch {
        // ignore
      }
    }
  }

  return [...found].sort((a, b) => a.localeCompare(b));
}

/**
 * Build the complete live Rulebook Network Graph & Dashboard payload across hubs, packs,
 * canonical rules, executable policies, global & project workspaces, and harness projections.
 *
 * @param {D.SnapshotOptions} [options]
 * @returns {D.Snapshot}
 */
export function buildRulebookDashboardSnapshot({
  defaultCwd = process.cwd(),
  initialTab = 'network',
  focusHub = null,
  initialSearch = '',
  scanDirs = [],
  env = process.env,
} = {}) {
  const generatedAt = new Date().toISOString();
  const activeRepo = resolveRepoRoot(defaultCwd);
  const globalLoaded = loadGlobalConfig(env);
  const hubsListed = listHubs(env);
  const workspacePaths = discoverRulebookWorkspaces({ defaultCwd, scanDirs, env });

  /** @type {View.GraphNode[]} */
  const nodes = [];
  /** @type {View.GraphEdge[]} */
  const edges = [];
  const edgeKeys = new Set();

  /** @param {string} from @param {string} to @param {View.EdgeKind} kind @param {string} [label] */
  const addEdge = (from, to, kind, label = '') => {
    const key = `${from}::${to}::${kind}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    edges.push({ id: key, from, to, kind, label });
  };

  // 1. Collect all known hubs (registered + referenced in global/project subscriptions)
  /** @type {Map<string, { name: string, path: string | null, remote: string | null, transport: string, isDefault: boolean, commit: string | null }>} */
  const hubSpecs = new Map();
  for (const h of hubsListed.hubs || []) {
    hubSpecs.set(h.name, {
      name: h.name,
      path: h.path || null,
      remote: h.remote || null,
      transport: h.transport || 'local',
      isDefault: Boolean(h.isDefault),
      commit: h.commit || null,
    });
  }
  for (const sub of globalLoaded.config.global?.hubs || []) {
    if (sub?.name && !hubSpecs.has(sub.name)) {
      hubSpecs.set(sub.name, {
        name: sub.name,
        path: sub.path || null,
        remote: sub.remote || null,
        transport: sub.transport || 'github',
        isDefault: false,
        commit: null,
      });
    }
  }

  /** @type {View.HubView[]} */
  const hubsCatalog = [];
  /** @type {View.RuleView[]} */
  const allRules = [];
  /** @type {View.PolicyView[]} */
  const allPolicies = [];
  /** @type {Map<string, string>} */
  const ruleNodeByHubRel = new Map();

  for (const spec of [...hubSpecs.values()].sort((a, b) => a.name.localeCompare(b.name))) {
    const target = spec.path && fs.existsSync(spec.path) ? spec.path : spec.remote;
    let cat = null;
    if (target) {
      try {
        cat = listHubCatalog(target, { includeInherited: true, fetch: false, env });
      } catch (err) {
        cat = { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    const org = inferOrgFromRemote(spec.remote, spec.path);
    const hubNodeId = `hub:${spec.name}`;
    const rulesInHub = [];
    const policiesInHub = [];
    const packsInHub = [];

    if (cat?.ok) {
      for (const r of cat.rules || []) {
        let body = '';
        /** @type {import('./frontmatter-contracts.mjs').ParsedFields} */
        let frontmatter = {};
        if (target) {
          try {
            const full = readHubRule(target, r.relPath, { env });
            if (full.ok) {
              body = full.body;
              frontmatter = full.frontmatter || {};
            }
          } catch {
            // keep metadata-only
          }
        }
        const ruleId = `rule:${spec.name}:${r.relPath}`;
        ruleNodeByHubRel.set(`${spec.name}/${r.relPath}`, ruleId);
        /** @type {View.RuleView} */
        const ruleItem = {
          id: ruleId,
          originKind: 'hub',
          originName: spec.name,
          org,
          relPath: r.relPath,
          sourceUri: spec.path ? path.join(spec.path, 'rules', r.relPath) : `${spec.remote || spec.name}#rules/${r.relPath}`,
          mode: typeof r.mode === 'string' ? r.mode : 'always',
          locked: Boolean(r.locked),
          overrides: typeof r.overrides === 'string' ? r.overrides : null,
          paths: configTexts(r.paths) ? r.paths : [],
          harnesses: configTexts(frontmatter.harnesses) ? frontmatter.harnesses : null,
          priority: typeof r.priority === 'number' ? r.priority : 50,
          description: typeof r.description === 'string' ? r.description : '',
          bytes: r.bytes || 0,
          lines: r.lines || 0,
          estimatedTokens: Math.ceil((r.bytes || 0) / 4),
          body,
          frontmatter,
        };
        rulesInHub.push(ruleItem);
        allRules.push(ruleItem);

        nodes.push({
          id: ruleId,
          kind: 'rule',
          layer: 2,
          label: r.relPath,
          sublabel: `${spec.name} · ${typeof r.mode === 'string' ? r.mode : 'always'}${r.locked ? ' · locked' : ''}`,
          org,
          hubName: spec.name,
          mode: ruleItem.mode,
          locked: ruleItem.locked,
          overrides: ruleItem.overrides,
          bytes: ruleItem.bytes,
          estimatedTokens: ruleItem.estimatedTokens,
          data: ruleItem,
        });
      }

      for (const pol of cat.policies || []) {
        let rawDoc = null;
        if (spec.path && fs.existsSync(path.join(spec.path, 'policies', pol.relPath))) {
          try {
            const file=path.join(spec.path,'policies',pol.relPath);
            const doc=readDocument(fs.readFileSync(file,'utf8'));
            if(isPolicy(doc)) rawDoc=doc;
          } catch {
            rawDoc = null;
          }
        }
        const polNodeId = `policy:${spec.name}:${pol.id}`;
        /** @type {View.PolicyView} */
        const polItem = {
          id: polNodeId,
          policyId: pol.id,
          originKind: 'hub',
          originName: spec.name,
          org,
          relPath: `policies/${pol.relPath}`,
          sourceUri: spec.path ? path.join(spec.path, 'policies', pol.relPath) : `${spec.remote || spec.name}#policies/${pol.relPath}`,
          description: pol.description || '',
          locked: Boolean(pol.locked),
          ruleCount: pol.ruleCount || 0,
          bytes: pol.bytes || 0,
          rules: rawDoc?.rules || [],
        };
        policiesInHub.push(polItem);
        allPolicies.push(polItem);

        nodes.push({
          id: polNodeId,
          kind: 'policy',
          layer: 2,
          label: `${pol.id}.json`,
          sublabel: `${spec.name} · ${polItem.ruleCount} guard(s)`,
          org,
          hubName: spec.name,
          locked: polItem.locked,
          data: polItem,
        });
      }

      for (const p of cat.packs || []) {
        const packNodeId = `pack:${spec.name}:${p.name}`;
        const packItem = {
          id: packNodeId,
          hubName: spec.name,
          name: p.name,
          description: p.description || '',
          required: Boolean(p.required),
          isDefault: (cat.manifest?.defaultPacks || []).includes(p.name),
          extends: p.extends || [],
          directRules: p.directRules || [],
          resolvedRules: p.resolvedRules || [],
          directPolicies: p.directPolicies || [],
          resolvedPolicies: p.resolvedPolicies || [],
        };
        packsInHub.push(packItem);

        nodes.push({
          id: packNodeId,
          kind: 'pack',
          layer: 1,
          label: `${spec.name}:${p.name}`,
          sublabel: `${(p.resolvedRules || []).length} rules${(p.resolvedPolicies || []).length ? ` · ${p.resolvedPolicies.length} pol` : ''}`,
          org,
          hubName: spec.name,
          packName: p.name,
          required: packItem.required,
          data: packItem,
        });

        addEdge(hubNodeId, packNodeId, 'contains-pack');

        for (const rRel of p.directRules || []) {
          const rId = `rule:${spec.name}:${rRel}`;
          addEdge(packNodeId, rId, 'pack-rule');
        }
        for (const polRel of p.directPolicies || []) {
          const cleanId = polRel.replace(/\.json$/i, '');
          addEdge(packNodeId, `policy:${spec.name}:${cleanId}`, 'pack-policy');
        }
      }
    }

    /** @type {View.HubView} */
    const hubRecord = {
      id: hubNodeId,
      name: spec.name,
      org,
      isDefault: spec.isDefault,
      path: spec.path,
      remote: spec.remote,
      transport: cat?.transport || spec.transport,
      existsLocally: Boolean(spec.path && fs.existsSync(spec.path)),
      commit: cat?.commit ? String(cat.commit).slice(0, 12) : spec.commit,
      ok: Boolean(cat?.ok),
      error: cat && 'error' in cat ? cat.error : null,
      description: cat?.manifest?.description || '',
      defaultPacks: cat?.manifest?.defaultPacks || ['base'],
      requiredPacks: cat?.requiredPacks || [],
      extends: cat?.extends || [],
      packCount: packsInHub.length,
      ruleCount: rulesInHub.length,
      policyCount: policiesInHub.length,
      packs: packsInHub,
      rules: rulesInHub,
      policies: policiesInHub,
    };
    hubsCatalog.push(hubRecord);

    nodes.push({
      id: hubNodeId,
      kind: 'hub',
      layer: 0,
      label: spec.name,
      sublabel: `${org} · ${packsInHub.length} packs · ${rulesInHub.length} rules`,
      org,
      transport: hubRecord.transport,
      isDefault: spec.isDefault,
      data: hubRecord,
    });
  }

  // Second pass over hubs/packs/rules to wire cross-hub `extends`, `pack-extends`, and `overrides` edges
  for (const h of hubsCatalog) {
    for (const ext of h.extends || []) {
      if (ext?.name) {
        addEdge(`hub:${ext.name}`, h.id, 'hub-extends', ext.packs?.length ? ext.packs.join(',') : 'extends');
      }
    }
    for (const p of h.packs || []) {
      for (const parentRef of p.extends || []) {
        const colon = parentRef.indexOf(':');
        const targetPackNode =
          colon > 0
            ? `pack:${parentRef.slice(0, colon)}:${parentRef.slice(colon + 1)}`
            : `pack:${h.name}:${parentRef}`;
        addEdge(targetPackNode, p.id, 'pack-extends');
      }
    }
    for (const r of h.rules || []) {
      if (r.overrides) {
        const cleanOv = String(r.overrides).replace(/^hub\//, '');
        const targetRuleId = ruleNodeByHubRel.get(cleanOv);
        if (targetRuleId) {
          addEdge(r.id, targetRuleId, 'overrides', 'overrides');
        }
      }
    }
  }

  // 2. Global Scope & Discovered Project Workspaces
  /** @type {View.WorkspaceView[]} */
  const workspaces = [];
  /** @type {Set<string>} */
  const activeHarnessesUnion = new Set();

  // 2a. Global Scope
  if (globalLoaded.config.global?.installed) {
    const gExplain = explainRules({ scope: 'global', env });
    const detected = detectActiveHarnesses({ scope: 'global', env });
    const gHarnesses =
      globalLoaded.config.global.harnesses === 'auto'
        ? detected.harnesses
        : globalLoaded.config.global.harnesses || ['claude', 'codex', 'antigravity'];
    for (const h of gHarnesses) activeHarnessesUnion.add(h);

    const gLocalRules = loadCanonicalRulesFromDir(globalRulesDir(env), globalRulesDir(env)).filter((r) => !r.fromHub);
    for (const lr of gLocalRules) {
      const ruleId = `rule:global:${lr.relPath}`;
      /** @type {View.RuleView} */
      const item = {
        id: ruleId,
        originKind: 'global-local',
        originName: 'global (~/.config/rulebook)',
        org: 'personal',
        relPath: lr.relPath,
        sourceUri: lr.absPath,
        mode: typeof lr.frontmatter.mode === 'string' ? lr.frontmatter.mode : 'always',
        locked: lr.locked,
        overrides: typeof lr.frontmatter.overrides === 'string' ? lr.frontmatter.overrides : null,
        paths: configTexts(lr.frontmatter.paths) ? lr.frontmatter.paths : [],
        harnesses: configTexts(lr.frontmatter.harnesses) ? lr.frontmatter.harnesses : null,
        priority: typeof lr.frontmatter.priority === 'number' ? lr.frontmatter.priority : 50,
        description: typeof lr.frontmatter.description === 'string' ? lr.frontmatter.description : '',
        bytes: lr.bytes,
        lines: lr.lines,
        estimatedTokens: Math.ceil(lr.bytes / 4),
        body: lr.body,
        frontmatter: lr.frontmatter,
      };
      allRules.push(item);
      nodes.push({
        id: ruleId,
        kind: 'rule',
        layer: 2,
        label: lr.relPath,
        sublabel: 'global local',
        org: 'personal',
        mode: item.mode,
        locked: item.locked,
        bytes: item.bytes,
        estimatedTokens: item.estimatedTokens,
        data: item,
      });
      addEdge(ruleId, 'scope:global', 'local-rule');
    }

    const gPolicies = (loadCanonicalPolicies({ scope: 'global', env }).policies || []).filter((p) => !p.fromHub);
    for (const gp of gPolicies) {
      const polId = `policy:global:${gp.id}`;
      /** @type {View.PolicyView} */
      const item = {
        id: polId,
        policyId: gp.id,
        originKind: 'global-local',
        originName: 'global (~/.config/rulebook)',
        org: 'personal',
        relPath: `policies/${gp.id}.json`,
        sourceUri: gp.absPath,
        description: gp.description || '',
        locked: Boolean(gp.locked),
        ruleCount: gp.rules.length,
        bytes: fileSize(gp.absPath),
        rules: gp.rules,
      };
      allPolicies.push(item);
      nodes.push({
        id: polId,
        kind: 'policy',
        layer: 2,
        label: `${gp.id}.json`,
        sublabel: `global · ${gp.rules.length} guard(s)`,
        org: 'personal',
        locked: item.locked,
        data: item,
      });
      addEdge(polId, 'scope:global', 'local-policy');
    }

    const gSubs = globalLoaded.config.global.hubs || [];
    for (const sub of gSubs) {
      if (!sub || sub.enabled === false || !sub.name) continue;
      if ((sub.packs || []).length > 0) {
        for (const pName of sub.packs) {
          addEdge(`pack:${sub.name}:${pName}`, 'scope:global', 'subscribes', pName);
        }
      } else {
        addEdge(`hub:${sub.name}`, 'scope:global', 'subscribes', (sub.include || []).length ? `${sub.include.length} includes` : 'default');
      }
    }
    for (const h of gHarnesses) {
      addEdge('scope:global', `harness:${h}`, 'projects-to');
    }

    /** @type {View.WorkspaceView} */
    const gWs = {
      id: 'scope:global',
      scope: 'global',
      name: 'Global (~/.config/rulebook)',
      org: 'personal',
      path: resolveGlobalHome(env),
      configPath: globalConfigPath(env),
      isActiveWorkspace: false,
      harnesses: gHarnesses,
      subscriptions: gSubs,
      effectiveRuleCount: gExplain.effectiveRuleCount ?? 0,
      localRuleCount: gLocalRules.length,
      localPolicyCount: gPolicies.length,
      agentsMdBytes: gExplain.budgetSummary?.agentsMdBytes ?? 0,
      agentsMdEstimatedTokens: gExplain.budgetSummary?.agentsMdEstimatedTokens ?? 0,
      maxBytesCap: gExplain.budgetSummary?.caps?.antigravityPerFileBytes ?? 24000,
    };
    workspaces.push(gWs);
    nodes.push({
      id: 'scope:global',
      kind: 'scope',
      layer: 3,
      label: 'Global (~/.config/rulebook)',
      sublabel: `${gWs.effectiveRuleCount} active rules · ${gHarnesses.length} harnesses`,
      org: 'personal',
      isGlobal: true,
      data: gWs,
    });
  }

  // 2b. Project Workspaces
  for (const repoPath of workspacePaths) {
    const cfgLoaded = loadConfig(repoPath);
    if (!cfgLoaded.exists) continue;
    const repoName = path.basename(repoPath);
    const org = inferOrgFromRemote(null, repoPath);
    const wsId = `scope:${repoPath}`;
    const isActive = Boolean(activeRepo && path.resolve(activeRepo) === path.resolve(repoPath));
    const harnesses = cfgLoaded.config.harnesses || ['claude', 'codex', 'antigravity'];
    for (const h of harnesses) activeHarnessesUnion.add(h);

    const canonical = loadCanonicalRules(repoPath);
    const localRules = canonical.filter((r) => !r.fromHub);
    const localPolicies = (loadCanonicalPolicies({ scope: 'project', repoRoot: repoPath, env }).policies || []).filter(
      (p) => !p.fromHub,
    );

    // Only emit individual local rule/policy graph nodes for the active workspace (or repos with <= 3 local rules)
    // so large fleets stay visually clean while still listing full counts in the workspace inspector
    if (isActive || workspacePaths.length <= 4) {
      for (const lr of localRules) {
        const rId = `rule:${repoName}:${lr.relPath}`;
        /** @type {View.RuleView} */
        const item = {
          id: rId,
          originKind: 'project-local',
          originName: repoName,
          org,
          relPath: lr.relPath,
          sourceUri: lr.absPath,
          mode: typeof lr.frontmatter.mode === 'string' ? lr.frontmatter.mode : 'always',
          locked: lr.locked,
          overrides: typeof lr.frontmatter.overrides === 'string' ? lr.frontmatter.overrides : null,
          paths: configTexts(lr.frontmatter.paths) ? lr.frontmatter.paths : [],
          harnesses: configTexts(lr.frontmatter.harnesses) ? lr.frontmatter.harnesses : null,
          priority: typeof lr.frontmatter.priority === 'number' ? lr.frontmatter.priority : 50,
          description: typeof lr.frontmatter.description === 'string' ? lr.frontmatter.description : '',
          bytes: lr.bytes,
          lines: lr.lines,
          estimatedTokens: Math.ceil(lr.bytes / 4),
          body: lr.body,
          frontmatter: lr.frontmatter,
        };
        allRules.push(item);
        nodes.push({
          id: rId,
          kind: 'rule',
          layer: 2,
          label: lr.relPath,
          sublabel: `${repoName} local`,
          org,
          mode: item.mode,
          locked: item.locked,
          bytes: item.bytes,
          estimatedTokens: item.estimatedTokens,
          data: item,
        });
        addEdge(rId, wsId, 'local-rule');
      }

      for (const lp of localPolicies) {
        const pId = `policy:${repoName}:${lp.id}`;
        /** @type {View.PolicyView} */
        const item = {
          id: pId,
          policyId: lp.id,
          originKind: 'project-local',
          originName: repoName,
          org,
          relPath: `.rules/policies/${lp.id}.json`,
          sourceUri: lp.absPath,
          description: lp.description || '',
          locked: Boolean(lp.locked),
          ruleCount: lp.rules.length,
          bytes: fileSize(lp.absPath),
          rules: lp.rules,
        };
        allPolicies.push(item);
        nodes.push({
          id: pId,
          kind: 'policy',
          layer: 2,
          label: `${lp.id}.json`,
          sublabel: `${repoName} · ${lp.rules.length} guard(s)`,
          org,
          locked: item.locked,
          data: item,
        });
        addEdge(pId, wsId, 'local-policy');
      }
    }

    let plan = null;
    try {
      plan = planProjections(repoPath);
    } catch {
      plan = null;
    }

    const subs = cfgLoaded.config.hubs || [];
    for (const sub of subs) {
      if (!sub || sub.enabled === false || !sub.name) continue;
      if ((sub.packs || []).length > 0) {
        for (const pName of sub.packs) {
          const packId = `pack:${sub.name}:${pName}`;
          const hasPackNode = nodes.some((n) => n.id === packId);
          addEdge(hasPackNode ? packId : `hub:${sub.name}`, wsId, 'subscribes', pName);
        }
      } else {
        addEdge(`hub:${sub.name}`, wsId, 'subscribes', (sub.include || []).length ? `${sub.include.length} includes` : 'default');
      }
    }

    for (const h of harnesses) {
      addEdge(wsId, `harness:${h}`, 'projects-to');
    }

    const agentsMdBytes=Buffer.byteLength(plan?.projections.get('AGENTS.md')?.content ?? '');
    /** @type {View.WorkspaceView} */
    const wsRecord = {
      id: wsId,
      scope: 'project',
      name: repoName,
      org,
      path: repoPath,
      configPath: path.join(repoPath, '.rules', 'config.json'),
      isActiveWorkspace: isActive,
      harnesses,
      subscriptions: subs,
      effectiveRuleCount: plan?.validRules?.length ?? canonical.length,
      localRuleCount: localRules.length,
      localPolicyCount: localPolicies.length,
      agentsMdBytes,
      agentsMdEstimatedTokens: Math.ceil(agentsMdBytes / 4),
      maxBytesCap: cfgLoaded.config.budgets?.agentsMdMaxBytes ?? 24000,
    };
    workspaces.push(wsRecord);
    nodes.push({
      id: wsId,
      kind: 'scope',
      layer: 3,
      label: repoName,
      sublabel: `${org} · ${wsRecord.effectiveRuleCount} rules${isActive ? ' · active' : ''}`,
      org,
      isActiveWorkspace: isActive,
      data: wsRecord,
    });
  }

  // 3. Harness Target Nodes (layer 4)
  for (const hId of [...activeHarnessesUnion].sort()) {
    const scopeSubscribers = edges.filter((e) => e.to === `harness:${hId}` && e.kind === 'projects-to').length;
    nodes.push({
      id: `harness:${hId}`,
      kind: 'harness',
      layer: 4,
      label: HARNESS_LABELS[hId] || hId,
      sublabel: `${scopeSubscribers} scope(s) projected`,
      harnessId: hId,
      data: {
        harnessId: hId,
        label: HARNESS_LABELS[hId] || hId,
        projectedScopeCount: scopeSubscribers,
      },
    });
  }

  // 4. Live Optimization Scorecard
  let optimization = null;
  try {
    const opt = optimizeAll({ cwd: defaultCwd, env });
    optimization = {
      overallScore: opt.scorecard?.overallScore ?? 100,
      grade: opt.scorecard?.grade ?? 'A',
      domains: opt.scorecard?.domains ?? { rules: 100, storage: 100, hubs: 100, policies: 100 },
      totalActions: opt.summary?.totalActions ?? 0,
      quickWinCount: opt.summary?.quickWinCount ?? 0,
      recommendedNextStep: opt.wizard?.recommendedNextStep ?? '',
    };
  } catch {
    optimization = {
      overallScore: 100,
      grade: 'A',
      domains: { rules: 100, storage: 100, hubs: 100, policies: 100 },
      totalActions: 0,
      quickWinCount: 0,
      recommendedNextStep: '',
    };
  }

  const baseSnapshot = {
    ok: true,
    generatedAt,
    initialView: {
      tab: initialTab,
      focusHub,
      search: initialSearch,
    },
    metrics: {
      hubCount: hubsCatalog.length,
      packCount: hubsCatalog.reduce((acc, h) => acc + h.packCount, 0),
      ruleCount: allRules.length,
      lockedRuleCount: allRules.filter((r) => r.locked).length,
      policyCount: allPolicies.length,
      workspaceCount: workspaces.length,
      harnessCount: activeHarnessesUnion.size,
      overallScore: optimization.overallScore,
      grade: optimization.grade,
    },
    optimization,
    hubs: hubsCatalog,
    rules: allRules,
    policies: allPolicies,
    workspaces,
    graph: {
      nodes,
      edges,
    },
  };
  const uiBundle = loadDashboardBundleState(env);
  return {
    ...baseSnapshot,
    revision: computeSnapshotRevision(baseSnapshot),
    uiRevision: uiBundle.uiRevision,
    cssRevision: uiBundle.cssRevision,
    jsRevision: uiBundle.jsRevision,
  };
}

/**
 * Format a compact text summary for the LLM context alongside `structuredContent`.
 *
 * @param {ReturnType<typeof buildRulebookDashboardSnapshot>} snap
 * @param {{ dashboardUrl?: string | null }} [extra]
 * @returns {string}
 */
export function formatDashboardSummaryText(snap, { dashboardUrl = null } = {}) {
  const m = snap.metrics;
  const hubLines = snap.hubs
    .map(
      (h) =>
        `- ${h.name} (${h.org}, ${h.transport}): ${h.packCount} pack(s), ${h.ruleCount} rule(s), ${h.policyCount} policy(ies)${h.extends.length ? ` [extends: ${h.extends.map((e) => e.name).join(', ')}]` : ''}`,
    )
    .join('\n');
  return [
    `Rulebook Network Dashboard opened (${m.hubCount} hubs, ${m.packCount} packs, ${m.ruleCount} rules, ${m.policyCount} policies, ${m.workspaceCount} scopes, ${m.harnessCount} harnesses — Optimization: ${m.overallScore}/100 Grade ${m.grade}).`,
    ...(dashboardUrl ? [`Local Browser URL: ${dashboardUrl}`] : []),
    '',
    'Hubs:',
    hubLines || '- (no hubs registered)',
  ].join('\n');
}

/** @param {unknown} doc @returns {doc is import('./policy-contracts.mjs').Policy} */
function isPolicy(doc) {
  return validatePolicyDocument(doc).ok;
}

/** @param {string} file @returns {number} */
function fileSize(file) {
  return fs.statSync(file,{throwIfNoEntry:false})?.size ?? 0;
}

/** @param {string} value @returns {View.DashboardTabId} */
export function dashboardTab(value) {
  return value==='hubs'||value==='rules'||value==='workspaces'?value:'network';
}

/** @param {string} url @returns {void} */
function tryOpenSystemBrowser(url) {
  const platform = process.platform;
  const cmd = platform === 'darwin' ? 'open' : platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = platform === 'win32' ? ['/c', 'start', '', url] : [url];
  execFile(cmd, args, () => {});
}

/**
 * @type {Map<string, {
 *   bus: import('./watch-contracts.mjs').WatchBus<D.Snapshot>,
 *   uiWatcher: ReturnType<typeof createPluginSourceWatcher>,
 *   uiListeners: Set<() => void>,
 *   activeWaiters: number,
 *   idleTimer: ReturnType<typeof setTimeout> | null,
 * }>}
 */
const MCP_WATCH_BUS_POOL = new Map();

/**
 * Wait for a live Rulebook filesystem mutation OR a rebuilt Studio UI bundle (`assets/dashboard.html`)
 * inside an MCP session (powers SEP-1865 live data + live CSS hot-reload with zero disk polling).
 *
 * @param {D.WatchOptions} [options]
 * @returns {Promise<D.Reply>}
 */
export async function watchRulebookDashboardChanges({
  defaultCwd = process.cwd(),
  sinceRevision = null,
  sinceUiRevision = null,
  sinceCssRevision = null,
  sinceJsRevision = null,
  timeoutMs = 25000,
  debounceMs = 150,
  env = process.env,
} = {}) {
  const poolKey = `${path.resolve(defaultCwd)}::${resolveGlobalHome(env)}::${env?.['RULEBOOK_DASHBOARD_HTML'] || ''}`;
  let entry = MCP_WATCH_BUS_POOL.get(poolKey);
  if (!entry) {
    /** @type {Set<() => void>} */
    const uiListeners = new Set();
    const bus = createRulebookWatchBus({
      buildSnapshot: () => buildRulebookDashboardSnapshot({ defaultCwd, env }),
      defaultCwd,
      debounceMs,
      env,
    });
    const uiWatcher = createPluginSourceWatcher({
      pluginRoot: PLUGIN_ROOT,
      debounceMs,
      // When running under `runHotReloadMcpSupervisor`, the supervisor already rebuilds `studio/*`.
      autoRebuildStudio: env?.['RULEBOOK_MCP_WORKER'] !== '1',
      onUiBundleChange: () => {
        for (const fn of [...uiListeners]) fn();
      },
      env,
    });
    entry = { bus, uiWatcher, uiListeners, activeWaiters: 0, idleTimer: null };
    MCP_WATCH_BUS_POOL.set(poolKey, entry);
  }
  if (entry.idleTimer !== null) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }

  const checkUiDiff = () => {
    const bundle = loadDashboardBundleState(env);
    const cssChanged = Boolean(sinceCssRevision && bundle.cssRevision !== sinceCssRevision);
    const jsChanged = Boolean(sinceJsRevision && bundle.jsRevision !== sinceJsRevision);
    const uiChanged =
      cssChanged || jsChanged || Boolean(sinceUiRevision && bundle.uiRevision !== sinceUiRevision);
    return { bundle, uiChanged, cssChanged, jsChanged };
  };

  entry.activeWaiters += 1;
  try {
    const initialUi = checkUiDiff();
    if (initialUi.uiChanged) {
      const snap = buildRulebookDashboardSnapshot({ defaultCwd, env });
      const dataAlsoChanged = Boolean(sinceRevision && snap.revision !== sinceRevision);
      return {
        ok: true,
        changed: true,
        revision: snap.revision,
        changedFile: initialUi.cssChanged && !initialUi.jsChanged ? 'styles.css' : 'dashboard.html',
        changedScope: 'studio',
        snapshot: dataAlsoChanged ? snap : null,
        uiChanged: true,
        cssChanged: initialUi.cssChanged,
        jsChanged: initialUi.jsChanged,
        uiRevision: initialUi.bundle.uiRevision,
        cssRevision: initialUi.bundle.cssRevision,
        jsRevision: initialUi.bundle.jsRevision,
        ...(initialUi.cssChanged ? { uiCss: initialUi.bundle.cssText } : {}),
      };
    }

    let cancelUiWait = () => {};
    /** @type {Promise<D.Reply>|null} */
    const uiChangePromise =
      sinceUiRevision || sinceCssRevision || sinceJsRevision
        ? new Promise((resolveUi) => {
            const onUi = () => {
              const diff = checkUiDiff();
              if (!diff.uiChanged) return;
              cancelUiWait();
              const snap = buildRulebookDashboardSnapshot({ defaultCwd, env });
              resolveUi({
                ok: true,
                changed: true,
                revision: snap.revision,
                changedFile: diff.cssChanged && !diff.jsChanged ? 'styles.css' : 'dashboard.html',
                changedScope: 'studio',
                snapshot: null,
                uiChanged: true,
                cssChanged: diff.cssChanged,
                jsChanged: diff.jsChanged,
                uiRevision: diff.bundle.uiRevision,
                cssRevision: diff.bundle.cssRevision,
                jsRevision: diff.bundle.jsRevision,
                ...(diff.cssChanged ? { uiCss: diff.bundle.cssText } : {}),
              });
            };
            entry.uiListeners.add(onUi);
            cancelUiWait = () => entry.uiListeners.delete(onUi);
          })
        : null;

    try {
      const res = uiChangePromise
        ? await Promise.race([entry.bus.waitForChange({ sinceRevision, timeoutMs }), uiChangePromise])
        : await entry.bus.waitForChange({ sinceRevision, timeoutMs });
      const latestBundle = loadDashboardBundleState(env);
      return {
        uiChanged: false,
        cssChanged: false,
        jsChanged: false,
        uiRevision: latestBundle.uiRevision,
        cssRevision: latestBundle.cssRevision,
        jsRevision: latestBundle.jsRevision,
        ...res,
      };
    } finally {
      cancelUiWait();
    }
  } finally {
    entry.activeWaiters = Math.max(0, entry.activeWaiters - 1);
    if (entry.activeWaiters === 0) {
      const idleMs = Math.min(15000, Math.max(400, Number(timeoutMs) || 15000));
      const timer = setTimeout(() => {
        const cur = MCP_WATCH_BUS_POOL.get(poolKey);
        if (cur && cur.activeWaiters === 0) {
          cur.bus.close();
          cur.uiWatcher.close();
          cur.uiListeners.clear();
          MCP_WATCH_BUS_POOL.delete(poolKey);
        }
      }, idleMs);
      if (typeof timer.unref === 'function') timer.unref();
      entry.idleTimer = timer;
    }
  }
}

/**
 * Start a lightweight zero-dependency local HTTP dashboard server (`http://127.0.0.1:<port>`)
 * with live Server-Sent Events (`GET /api/events`) so Claude Code, Codex, and terminal users
 * see real-time UI updates whenever any Rulebook file changes on disk.
 *
 * @param {D.ServerOptions} [options]
 * @returns {Promise<D.Server>}
 */
export function startDashboardServer({
  port = 0,
  host = '127.0.0.1',
  defaultCwd = process.cwd(),
  openBrowser = true,
  initialTab = 'network',
  focusHub = null,
  debounceMs = 150,
  env = process.env,
} = {}) {
  const activeRepo = resolveRepoRoot(defaultCwd);
  let lastBundle = loadDashboardBundleState(env);
  const watchBus = createRulebookWatchBus({
    buildSnapshot: () => buildRulebookDashboardSnapshot({ defaultCwd, initialTab, focusHub, env }),
    defaultCwd,
    debounceMs,
    env,
  });
  /** @type {Set<import('node:http').ServerResponse>} */
  const sseClients = new Set();

  const pluginUiWatcher = createPluginSourceWatcher({
    pluginRoot: PLUGIN_ROOT,
    debounceMs,
    autoRebuildStudio: env?.['RULEBOOK_DASHBOARD_WORKER'] !== '1',
    onUiBundleChange: () => {
      const nextBundle = loadDashboardBundleState(env);
      if (nextBundle.uiRevision === lastBundle.uiRevision) return;
      const cssOnly =
        nextBundle.cssRevision !== lastBundle.cssRevision && nextBundle.jsRevision === lastBundle.jsRevision;
      lastBundle = nextBundle;
      const frame = cssOnly
        ? `event: ui-css\ndata: ${JSON.stringify({
            uiRevision: nextBundle.uiRevision,
            cssRevision: nextBundle.cssRevision,
            css: nextBundle.cssText,
          })}\n\n`
        : `event: ui-reload\ndata: ${JSON.stringify({
            uiRevision: nextBundle.uiRevision,
            cssRevision: nextBundle.cssRevision,
            jsRevision: nextBundle.jsRevision,
          })}\n\n`;
      for (const client of sseClients) {
        if (!client.writableEnded && !client.destroyed) {
          client.write(frame);
        }
      }
    },
    env,
  });

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', `http://${host}`);

    if (req.method === 'GET' && (reqUrl.pathname === '/' || reqUrl.pathname === '/index.html')) {
      const html = loadDashboardHtml(env);
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.setHeader('cache-control', 'no-store');
      res.end(html);
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/api/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      if (typeof res.flushHeaders === 'function') res.flushHeaders();
      sseClients.add(res);

      const currentSnap = buildRulebookDashboardSnapshot({ defaultCwd, initialTab, focusHub, env });
      const sinceRev = reqUrl.searchParams.get('since') || String(req.headers['last-event-id'] || '') || null;
      const sinceUi = reqUrl.searchParams.get('ui') || null;
      res.write('retry: 1500\n');
      res.write(
        `id: ${currentSnap.revision}\nevent: ready\ndata: ${JSON.stringify({
          revision: currentSnap.revision,
          uiRevision: currentSnap.uiRevision,
          cssRevision: currentSnap.cssRevision,
          jsRevision: currentSnap.jsRevision,
          watchedDirs: watchBus.getWatchedDirCount(),
        })}\n\n`,
      );
      if (sinceUi && sinceUi !== currentSnap.uiRevision) {
        res.write(
          `event: ui-reload\ndata: ${JSON.stringify({
            uiRevision: currentSnap.uiRevision,
            cssRevision: currentSnap.cssRevision,
            jsRevision: currentSnap.jsRevision,
          })}\n\n`,
        );
      } else if (sinceRev && sinceRev !== currentSnap.revision) {
        res.write(
          `id: ${currentSnap.revision}\nevent: snapshot\ndata: ${JSON.stringify({
            revision: currentSnap.revision,
            changedFile: 'rulebook',
            changedScope: 'reconnect',
            snapshot: currentSnap,
          })}\n\n`,
        );
      }

      const unsub = watchBus.subscribe((payload) => {
        if (res.writableEnded || res.destroyed) return;
        res.write(`id: ${payload.revision}\nevent: snapshot\ndata: ${JSON.stringify(payload)}\n\n`);
      });

      const heartbeat = setInterval(() => {
        if (!res.writableEnded && !res.destroyed) {
          res.write(': heartbeat\n\n');
        }
      }, 15000);
      if (typeof heartbeat.unref === 'function') heartbeat.unref();

      const cleanupClient = () => {
        clearInterval(heartbeat);
        unsub();
        sseClients.delete(res);
      };
      req.once('close', cleanupClient);
      res.once('close', cleanupClient);
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/api/dashboard') {
      const tab = dashboardTab(reqUrl.searchParams.get('tab') || initialTab);
      const snap = buildRulebookDashboardSnapshot({
        defaultCwd,
        initialTab: tab,
        focusHub: reqUrl.searchParams.get('focusHub') || focusHub,
        env,
      });
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.setHeader('cache-control', 'no-store');
      res.end(JSON.stringify(snap));
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/api/action') {
      const chunks = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      /** @type {unknown} */
      let action;
      try {
        const request=readDocument(Buffer.concat(chunks).toString('utf8'));
        action='action' in request ? request.action : null;
      } catch {
        action=null;
      }
      if(action!=='sync' && action!=='optimize_safe'){
        res.writeHead(400,{'content-type':'application/json'});
        res.end(JSON.stringify({ok:false,message:'Expected sync or optimize_safe.'}));
        return;
      }
      /** @type {D.ActionResult} */
      let actionResult;

      if (action === 'sync') {
        const results = [];
        if (globalLoadedSafe(env)) {
          const pull = pullHubRules({ scope: 'global', env });
          results.push(pull.ok && !('sync' in pull && pull.sync) ? syncGlobal({ env }) : pull);
        }
        if (activeRepo && fs.existsSync(path.join(activeRepo, '.rules', 'config.json'))) {
          const pull = pullHubRules({ scope: 'project', repoRoot: activeRepo, env });
          results.push(pull.ok && !('sync' in pull && pull.sync) ? applySync(activeRepo) : pull);
        }
        const failures = results.filter((result) => !result.ok);
        actionResult = {
          ok: results.length > 0 && failures.length === 0,
          message: !results.length ? 'No initialized scope to synchronize.'
            : failures.length ? failures.flatMap((result) => result.errors?.length ? result.errors : ['error' in result && result.error || 'Synchronization failed.']).join('\n')
            : 'Synchronized initialized projections.',
        };
      } else {
        const applied = applyOptimizations({ cwd: defaultCwd, safeOnly: true, env });
        actionResult = {
          ok: applied.ok,
          message: applied.ok ? 'message' in applied ? applied.message : `Applied ${applied.appliedCount} safe optimization(s) (score: ${applied.delta.afterScore}/100).`
            : 'Optimization or verification failed. Review the sync and audit results.',
          result: applied,
        };
      }

      watchBus.notifyManualMutation(action);
      const snapshot = buildRulebookDashboardSnapshot({ defaultCwd, initialTab, focusHub, env });
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ ...actionResult, snapshot }));
      return;
    }

    res.statusCode = 404;
    res.end('Not found');
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const addr = server.address();
      const boundPort = typeof addr === 'object' && addr ? addr.port : port;
      const url = `http://${host}:${boundPort}`;
      if (openBrowser) {
        tryOpenSystemBrowser(url);
      }
      resolve({
        ok: true,
        url,
        port: boundPort,
        close: () =>
          new Promise((done) => {
            watchBus.close();
            pluginUiWatcher.close();
            for (const client of sseClients) {
              try {
                client.end();
              } catch {
                // ignore
              }
            }
            sseClients.clear();
            server.close(() => done());
          }),
      });
    });
  });
}

/** @param {NodeJS.ProcessEnv} env @returns {boolean} */
function globalLoadedSafe(env) {
  try {
    return Boolean(loadGlobalConfig(env).config.global?.installed);
  } catch {
    return false;
  }
}
