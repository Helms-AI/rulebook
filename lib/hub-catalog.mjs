import fs from 'node:fs';
import path from 'node:path';
import {sha256,resolveHubGraph} from './hub-graph.mjs';
import {serializeExtendEntry} from './hub-manifest.mjs';
import {openHubTarget} from './hub-target.mjs';
import {resolvePackRules,resolvePackPolicies,resolvePackRulesAcrossGraph,resolvePackPoliciesAcrossGraph} from './hub-packs.mjs';
import {parseFrontmatter} from './frontmatter.mjs';
import {toPosix,resolveInside,normalizeRuleRelPath} from './config.mjs';
/** @import {CatalogOptions,CatalogResult,Catalog,RuleResult,HubSearch} from './hub-catalog-contracts.mjs' */
/** @import {LocalTarget,StreamTarget,OpenOptions} from './hub-target-contracts.mjs' */

/** @param {string} hubDir @param {CatalogOptions} [options] @returns {CatalogResult} */
export function listHubCatalog(hubDir,options={}) {
  const opened=openHubTarget(hubDir,options);
  return opened.ok ? catalogFor(opened,options) : opened;
}

/** @param {LocalTarget|StreamTarget} opened @param {CatalogOptions} options @returns {Catalog & ({ok:true}|{ok:false})} */
export function catalogFor(opened,{source,includeInherited=true,repoRoot=null,fetch=false,env=process.env}) {
  const manifest = opened.manifest;
  const rules = opened.rules;
  const policies = opened.policies;
  const packsMap = opened.packsMap;
  const packs = [];
  const packErrors = [];

  // Optionally resolve full inheritance graph so cross-hub pack extends and parent hubs are visible
  let graph = null;
  if (includeInherited && manifest.extends.length > 0) {
    const selfSub =
      opened.kind === 'stream'
        ? { enabled: true, name: manifest.name, remote: opened.remote, packs: [], hasExplicitSelection: true }
        : { enabled: true, name: manifest.name, _absPath: opened.hubDir, packs: [], hasExplicitSelection: true };
    graph = resolveHubGraph({
      ...(source ? {source} : {}),
      subscriptions: [selfSub],
      repoRoot: opened.kind === 'stream' ? repoRoot : opened.hubDir,
      fetch,
      env,
    });
  }

  for (const p of packsMap.values()) {
    try {
      let resolvedRules;
      let resolvedPolicies;
      if (graph?.ok) {
        resolvedRules = resolvePackRulesAcrossGraph(graph.nodes, manifest.name, p.name).map((item) =>
          item.hubName === manifest.name ? item.relPath : `${item.hubName}:${item.relPath}`,
        );
        resolvedPolicies = resolvePackPoliciesAcrossGraph(graph.nodes, manifest.name, p.name).map((item) =>
          item.hubName === manifest.name ? item.relPath : `${item.hubName}:${item.relPath}`,
        );
      } else {
        resolvedRules = resolvePackRules(packsMap, p.name);
        resolvedPolicies = resolvePackPolicies(packsMap, p.name);
      }
      packs.push({
        name: p.name,
        description: p.description,
        required: manifest.requiredPacks.includes(p.name),
        extends: p.extends,
        directRules: p.rules,
        resolvedRules,
        directPolicies: p.policies,
        resolvedPolicies,
      });
    } catch (err) {
      packErrors.push(String(err).replace(/^Error: /,''));
    }
  }

  return {
    ok: packErrors.length === 0 && (!graph || graph.ok),
    hubDir: opened.hubDir,
    transport: opened.transport,
    sourceType: opened.kind,
    manifest,
    commit: opened.commit,
    extends: manifest.extends.map(serializeExtendEntry),
    requiredPacks: manifest.requiredPacks,
    resolvedOrder: graph?.resolvedOrder ?? [manifest.name],
    inheritanceErrors: graph && !graph.ok ? graph.errors : [],
    packs,
    packErrors,
    policies: policies.map((pol) => ({
      relPath: pol.relPath,
      sourcePath: pol.sourcePath,
      id: pol.id,
      description: pol.description,
      locked: pol.locked,
      ruleCount: pol.rules.length,
      bytes: pol.bytes,
      valid: pol.valid,
    })),
    rules: rules.map((r) => ({
      relPath: r.relPath,
      sourcePath: r.sourcePath,
      slug: r.slug,
      explicitId: r.explicitId,
      mode: r.frontmatter.mode ?? null,
      locked: r.locked,
      overrides: r.frontmatter.overrides ?? null,
      description: r.frontmatter.description ?? '',
      paths: r.frontmatter.paths ?? [],
      priority: r.frontmatter.priority ?? 50,
      bytes: r.bytes,
      lines: r.lines,
    })),
  };
}

/** @param {string} hubDir @param {string} rulePath @param {OpenOptions} [options] @returns {RuleResult} */
export function readHubRule(hubDir, rulePath, options = {}) {
  const opened = openHubTarget(hubDir, options);
  if (!opened.ok) return opened;
  const cleaned = toPosix(String(rulePath)).replace(/^rules\//, '');
  const relPath = normalizeRuleRelPath(cleaned);
  if (opened.kind === 'stream') {
    const r = opened.snapshot.rulesByRel.get(relPath);
    if (!r) {
      return { ok: false, error: `Hub rule "rules/${relPath}" not found in ${opened.hubDir}` };
    }
    return {
      ok: true,
      relPath,
      sourcePath: `rules/${relPath}`,
      transport: opened.transport,
      frontmatter: r.frontmatter,
      locked: r.locked,
      body: r.body,
      sha256: sha256(r.raw),
      bytes: r.bytes,
    };
  }
  const abs = resolveInside(path.join(opened.hubDir, 'rules'), relPath);
  if (!fs.existsSync(abs)) {
    return { ok: false, error: `Hub rule "rules/${relPath}" not found in ${opened.hubDir}` };
  }
  const raw = fs.readFileSync(abs, 'utf8');
  const parsed = parseFrontmatter(raw);
  return {
    ok: true,
    relPath,
    sourcePath: `rules/${relPath}`,
    transport: 'local',
    frontmatter: parsed.data,
    locked: parsed.data.locked === true,
    body: parsed.body.trim(),
    sha256: sha256(raw),
    bytes: Buffer.byteLength(raw, 'utf8'),
  };
}

/** @param {string} hubDir @param {string|null|undefined} query @param {CatalogOptions} [options] @returns {HubSearch} */
export function searchHubRules(hubDir, query, options = {}) {
  const opened = openHubTarget(hubDir, options);
  if (!opened.ok) return opened;
  const catalog = catalogFor(opened,{...options,includeInherited:options.includeInherited ?? false});
  if (!catalog.ok) return catalog;
  const q = String(query ?? '').trim().toLowerCase();
  const terms = [...new Set(q.split(/[^a-z0-9._-]+/).filter((t) => t.length >= 2))];
  const all = opened.rules;

  const matches = [];
  for (const r of all) {
    const paths=Array.isArray(r.frontmatter.paths) ? r.frontmatter.paths.join(' ') : String(r.frontmatter.paths ?? '');
    const hay = `${r.relPath} ${r.slug} ${r.frontmatter.description ?? ''} ${paths} ${r.body}`.toLowerCase();
    let score = 0;
    if (q && hay.includes(q)) score += 10;
    for (const t of terms) {
      if (r.relPath.toLowerCase().includes(t)) score += 6;
      if (String(r.frontmatter.description ?? '').toLowerCase().includes(t)) score += 5;
      if (hay.includes(t)) score += 2;
    }
    if (score > 0) {
      matches.push({
        relPath: r.relPath,
        sourcePath: r.sourcePath,
        mode: r.frontmatter.mode ?? null,
        locked: r.locked,
        overrides: r.frontmatter.overrides ?? null,
        description: r.frontmatter.description ?? '',
        paths: r.frontmatter.paths ?? [],
        score,
      });
    }
  }

  return {
    ok: true,
    hubDir: catalog.hubDir,
    query,
    results: matches.sort((a, b) => b.score - a.score || a.relPath.localeCompare(b.relPath)),
  };
}
