import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {sanitizeHubName,resolvePackRules,resolvePackPolicies} from './hub-packs.mjs';
import {git,tryGit,isGitRepo,gitAutoCommit} from './hub-git.mjs';
import {openHubTarget,loadHubPoliciesFromDir} from './hub-target.mjs';
import {registerHub} from './hub-registration.mjs';
import {normalizeBodyForComparison} from './hub-graph.mjs';
import {parseFrontmatter} from './frontmatter.mjs';
import {journalLocation,recoverFiles,commitDurably} from './journal.mjs';
import {readDocument} from './hub-decode.mjs';
import {removeEmptyParentDirs} from './compiler.mjs';
import {recordHub} from './registry.mjs';
import {pushHubChangesSync} from './transports/index.mjs';
import {loadCanonicalRulesFromDir,loadGlobalConfig} from './config.mjs';
import {HUB_MANIFEST_FILE,loadHubManifest,loadRawPacks,normalizeHubExtendEntry,formatHubManifestObject,writeHubManifest} from './hub-manifest.mjs';
/** @import {InitOptions,Initialized,ConfigureOptions,Configured,RefactorOptions,Refactored,PackUpdate} from './hub-inheritance-contracts.mjs' */
/** @import {HubManifest,HubPack,SnapshotRule,SnapshotPolicy} from './transports/snapshot-contracts.mjs' */
/** @import {SavedManifest} from './hub-manifest-contracts.mjs' */
/** @import {CommitResult} from './hub-target-contracts.mjs' */

/** @param {HubManifest|SavedManifest} manifest @param {ReadonlyMap<string,HubPack>} packsMap
 * @param {readonly SnapshotRule[]} rules @param {readonly SnapshotPolicy[]} [policies] @returns {string} */
export function renderHubReadme(manifest, packsMap, rules, policies = []) {
  const extendsList = manifest.extends || [];
  const requiredPacks = manifest.requiredPacks || [];

  const packLines = [...packsMap.values()].map((p) => {
    let count = p.rules.length;
    let polCount = (p.policies || []).length;
    try {
      count = resolvePackRules(packsMap, p.name).length;
      polCount = resolvePackPolicies(packsMap, p.name).length;
    } catch {
      // Keep direct count on cycle
    }
    const ext = p.extends.length > 0 ? ` (extends: ${p.extends.join(', ')})` : '';
    const req = requiredPacks.includes(p.name) ? ' **[required]**' : '';
    const polNote = polCount > 0 ? `, ${polCount} policies` : '';
    return `- **\`${p.name}\`**${req} — ${p.description || 'Rule pack'}${ext} (${count} local rules${polNote})`;
  });

  const parentLines = extendsList.map((e) => {
    const packsText = Array.isArray(e.packs) ? ` packs: [${e.packs.join(', ')}]` : ' (default packs)';
    const refText = e.ref ? `@${e.ref}` : '';
    const remoteText = e.remote ? ` — \`${e.remote}\`` : '';
    return `- **\`${e.name}${refText}\`**${packsText}${remoteText}`;
  });

  const ruleRows = rules.map((r) => {
    const mode = r.frontmatter.mode || 'unknown';
    const flags = [
      r.frontmatter.locked ? 'locked' : null,
      r.frontmatter.overrides ? `overrides \`${r.frontmatter.overrides}\`` : null,
    ]
      .filter(Boolean)
      .join(', ') || '—';
    const desc = String(r.frontmatter.description || '').replace(/\|/g, '\\|');
    const paths = Array.isArray(r.frontmatter.paths) && r.frontmatter.paths.length > 0
      ? r.frontmatter.paths.map((p) => `\`${p}\``).join(', ')
      : '—';
    return `| \`rules/${r.relPath}\` | \`${mode}\` | ${paths} | ${flags} | ${desc} |`;
  });

  const lines = [
    `# ${manifest.name} (Rulebook Hub)`,
    '',
    manifest.description || 'Centralized canonical rulebook repository for Claude Code, OpenAI Codex, and Google Antigravity.',
    '',
  ];

  if (parentLines.length > 0) {
    lines.push('## Inherits From (Parent Hubs)', '', ...parentLines, '');
  }

  if (requiredPacks.length > 0) {
    lines.push('## Required Packs', '', `Always applied whenever this hub is used: ${requiredPacks.map((p) => `\`${p}\``).join(', ')}`, '');
  }

  const policyRows = (policies || []).map((pol) => {
    const flags = pol.locked ? 'locked' : '—';
    const desc = String(pol.description || '').replace(/\|/g, '\\|');
    return `| \`policies/${pol.relPath}\` | \`${pol.id}\` | ${pol.rules.length} | ${flags} | ${desc} |`;
  });

  lines.push(
    '## Packs',
    '',
    ...(packLines.length > 0 ? packLines : ['_No packs defined yet._']),
    '',
    '## Rules Catalog',
    '',
    ...(ruleRows.length > 0
      ? [
          '| Rule | Mode | Paths | Policy | Description |',
          '| :--- | :--- | :--- | :--- | :--- |',
          ...ruleRows,
        ]
      : ['_No rules stored yet._']),
    '',
    ...(policyRows.length > 0
      ? [
          '## Executable Policies Catalog',
          '',
          '| File | Policy ID | Rules | Lock | Description |',
          '| :--- | :--- | :--- | :--- | :--- |',
          ...policyRows,
          '',
        ]
      : []),
    '## Subscribe from a Project or Globally',
    '',
    '```bash',
    `rulebook hub subscribe --hub ${manifest.name} --packs ${(manifest.defaultPacks || ['base']).join(',')}`,
    `rulebook hub subscribe --global --hub ${manifest.name} --packs ${(manifest.defaultPacks || ['base']).join(',')}`,
    '```',
    '',
  );

  return lines.join('\n');
}

// Initialize a centralized rulebook hub repository in a user-selected directory (rulebook-hub.json v2).
/** @param {string} hubDir @param {InitOptions} [options] @returns {Initialized} */
export function initHub(
  hubDir,
  {
    name,
    description = 'Centralized canonical rulebook repository for Claude Code, OpenAI Codex, and Google Antigravity.',
    remote,
    defaultBranch = 'main',
    extendsHubs = [],
    requiredPacks = [],
    gitInit = true,
    commit = true,
    register = true,
    setDefault = false,
    env = process.env,
  } = {},
) {
  const absHub = path.resolve(hubDir);
  const hubName = sanitizeHubName(name || path.basename(absHub));
  fs.mkdirSync(absHub, { recursive: true });

  let didGitInit = false;
  if (gitInit && !isGitRepo(absHub)) {
    try {
      git(absHub, ['init', '-b', defaultBranch], env);
    } catch {
      git(absHub, ['init'], env);
    }
    didGitInit = true;
  }

  const existingManifest = loadHubManifest(absHub);
  const now = new Date().toISOString();
  const normalizedExtends = (extendsHubs || []).map(item=>normalizeHubExtendEntry(typeof item==='string'?item:{...item})).filter(parent => parent !== null);
  const mergedExtends = existingManifest?.extends?.length && normalizedExtends.length === 0
    ? existingManifest.extends
    : normalizedExtends;
  const mergedRequiredPacks = [...new Set([...(existingManifest?.requiredPacks || []), ...(requiredPacks || []).map(String)])];

  const manifest = writeHubManifest(absHub, {
    name: hubName,
    description: existingManifest?.description || description,
    initializedAt: existingManifest?.initializedAt || now,
    defaultPacks: existingManifest?.defaultPacks || ['base'],
    requiredPacks: mergedRequiredPacks,
    extends: mergedExtends,
  });

  const rulesRoot = path.join(absHub, 'rules');
  const packsRoot = path.join(absHub, 'packs');
  const policiesRoot = path.join(absHub, 'policies');
  fs.mkdirSync(path.join(rulesRoot, 'global'), { recursive: true });
  fs.mkdirSync(path.join(rulesRoot, 'stacks'), { recursive: true });
  fs.mkdirSync(path.join(rulesRoot, 'workflows'), { recursive: true });
  fs.mkdirSync(packsRoot, { recursive: true });
  fs.mkdirSync(policiesRoot, { recursive: true });

  const touched = [HUB_MANIFEST_FILE, 'README.md'];

  const existingRules = loadCanonicalRulesFromDir(rulesRoot, 'rules');
  const starterRel = 'global/core.md';
  const starterAbs = path.join(rulesRoot, starterRel);
  let createdStarter = false;
  if (existingRules.length === 0 && !fs.existsSync(starterAbs)) {
    const starter = [
      '---',
      'description: "Shared baseline engineering invariants across repositories"',
      'mode: always',
      'priority: 20',
      '---',
      '',
      '# Shared Baseline Rules',
      '',
      'Add organization- or personal-wide invariants here. Subscribe projects via `packs: ["base"]`.',
      '',
    ].join('\n');
    fs.writeFileSync(starterAbs, starter, 'utf8');
    touched.push(`rules/${starterRel}`);
    createdStarter = true;
  }

  const basePackAbs = path.join(packsRoot, 'base.json');
  if (!fs.existsSync(basePackAbs)) {
    const basePack = {
      name: 'base',
      description: 'Baseline shared rules for any repository',
      extends: [],
      rules: createdStarter ? [starterRel] : [],
    };
    fs.writeFileSync(basePackAbs, `${JSON.stringify(basePack, null, 2)}\n`, 'utf8');
    touched.push('packs/base.json');
  }

  const rules = loadCanonicalRulesFromDir(rulesRoot, 'rules');
  const policies = loadHubPoliciesFromDir(absHub);
  const packsMap = loadRawPacks(absHub);
  fs.writeFileSync(path.join(absHub, 'README.md'), renderHubReadme(manifest, packsMap, rules, policies), 'utf8');

  /** @type {CommitResult} */
  const commitResult = commit
    ? gitAutoCommit(absHub, touched, `feat(hub): initialize rulebook hub ${hubName}`, env)
    : { committed: false, reason: 'commit disabled' };

  const detectedRemote = remote || tryGit(absHub, ['remote', 'get-url', 'origin'], env) || undefined;
  const detectedBranch = tryGit(absHub, ['symbolic-ref', '--short', 'HEAD'], env) || defaultBranch;

  let registration = null;
  if (register) {
    registration = registerHub({
      name: hubName,
      hubPath: absHub,
      remote: detectedRemote ?? null,
      defaultBranch: detectedBranch,
      setDefault,
      env,
    });
  } else {
    recordHub({ name: hubName, hubDir: absHub, remote: detectedRemote || null, env });
  }

  return {
    ok: true,
    hubName,
    hubDir: absHub,
    manifest,
    didGitInit,
    createdStarter,
    commit: commitResult,
    registered: Boolean(registration?.ok),
    isDefaultHub: registration?.defaultHub === hubName,
  };
}

// Configure a hub's parent `extends` entries and/or `requiredPacks` in rulebook-hub.json.
/** @param {string} hubDir @param {ConfigureOptions} [options] @returns {Configured} */
export function configureHubInheritance(
  hubDir,
  {
    action = 'add', // 'add' | 'remove' | 'set-required-packs'
    parentName = null,
    remote = null,
    parentPath = null,
    ref = null,
    packs = undefined,
    include = undefined,
    exclude = undefined,
    requiredPacks = undefined,
    commit = true,
    commitMessage = null,
    env = process.env,
  } = {},
) {
  const opened = openHubTarget(hubDir, { env });
  if (!opened.ok) return opened;
  const manifest = opened.manifest;

  let nextExtends = [...(manifest.extends || [])];
  let nextRequiredPacks = [...(manifest.requiredPacks || [])];
  let defaultCommitMsg = `chore(hub): update inheritance in ${manifest.name}`;

  if (action === 'add' || action === 'upsert') {
    if (!parentName) {
      return { ok: false, error: 'parentName is required when adding/updating a hub extends entry' };
    }
    const cleanParent = sanitizeHubName(parentName);
    if (cleanParent === manifest.name) {
      return { ok: false, error: `Hub "${manifest.name}" cannot extend itself` };
    }
    const entry = normalizeHubExtendEntry({
      name: cleanParent,
      ...(remote ? { remote } : {}),
      ...(parentPath ? { path: parentPath } : {}),
      ...(ref ? { ref } : {}),
      ...(Array.isArray(packs) ? { packs } : {}),
      ...(Array.isArray(include) ? { include } : {}),
      ...(Array.isArray(exclude) ? { exclude } : {}),
    });
    if (!entry) return {ok:false,error:"Invalid parent"};
    const idx = nextExtends.findIndex((e) => e.name === cleanParent);
    if (idx >= 0) nextExtends[idx] = entry;
    else nextExtends.push(entry);
    defaultCommitMsg = `feat(hub): extend parent hub ${cleanParent}`;
  } else if (action === 'remove') {
    if (!parentName) {
      return { ok: false, error: 'parentName is required when removing a hub extends entry' };
    }
    const cleanParent = sanitizeHubName(parentName);
    const before = nextExtends.length;
    nextExtends = nextExtends.filter((e) => e.name !== cleanParent);
    if (nextExtends.length === before) {
      return { ok: false, error: `Hub "${manifest.name}" does not extend "${cleanParent}"` };
    }
    defaultCommitMsg = `chore(hub): remove parent hub ${cleanParent}`;
  } else if (action !== 'set-required-packs') {
    return { ok: false, error: `Unknown inheritance action "${action}" (expected "add", "remove", or "set-required-packs")` };
  }

  if (Array.isArray(requiredPacks)) {
    nextRequiredPacks = [...new Set(requiredPacks.map(String))];
    if (action === 'set-required-packs') {
      defaultCommitMsg = `feat(hub): set requiredPacks [${nextRequiredPacks.join(', ')}]`;
    }
  }

  if (opened.kind === 'stream') {
    const clean = formatHubManifestObject({
      ...manifest,
      extends: nextExtends,
      requiredPacks: nextRequiredPacks,
    });
    const nextReadme = renderHubReadme(clean, opened.packsMap, opened.rules, opened.policies);
    const pushRes = pushHubChangesSync(
      opened.locator,
      {
        upserts: {
          [HUB_MANIFEST_FILE]: `${JSON.stringify(clean, null, 2)}\n`,
          'README.md': nextReadme,
        },
        message: commitMessage || defaultCommitMsg,
      },
      { currentSnapshot: opened.snapshot, env },
    );
    if (!pushRes.ok) return {...pushRes,ok:false,error:pushRes.error ?? 'Unable to write hub manifest'};
    return {
      ok: true,
      hubName: clean.name,
      hubDir: opened.hubDir,
      transport: opened.transport,
      streamedWrite: true,
      manifest: clean,
      commit: { committed: true, commit: pushRes.revision, message: commitMessage || defaultCommitMsg, url: pushRes.url },
    };
  }

  const absHub = opened.hubDir;
  const saved = writeHubManifest(absHub, {
    ...manifest,
    extends: nextExtends,
    requiredPacks: nextRequiredPacks,
  });

  const rules = loadCanonicalRulesFromDir(path.join(absHub, 'rules'), 'rules');
  const packsMap = loadRawPacks(absHub);
  fs.writeFileSync(path.join(absHub, 'README.md'), renderHubReadme(saved, packsMap, rules, opened.policies), 'utf8');

  /** @type {CommitResult} */
  const commitResult = commit
    ? gitAutoCommit(absHub, [HUB_MANIFEST_FILE, 'README.md'], commitMessage || defaultCommitMsg, env)
    : { committed: false, reason: 'commit disabled' };

  return {
    ok: true,
    hubName: saved.name,
    hubDir: absHub,
    manifest: saved,
    commit: commitResult,
  };
}

/**
 * Refactor a child hub repository to inherit shared rules and packs from a parent hub:
 * - Configures `extends: [{ name: parentName, remote?, packs: [] }]` in child `rulebook-hub.json` (v2)
 * - Deletes byte/semantically identical duplicate rules from `childHubDir/rules/` when covered by parent packs
 * - Stamps `overrides: "<parentName>/<relPath>"` onto refined same-path rules in `childHubDir/rules/`
 * - Rewires `childHubDir/packs/*.json` with `<parentName>:<pack>` extends so every pack resolves identically
 * - Regenerates `README.md` and auto-commits locally (never auto-pushes).
 */
/** @param {RefactorOptions} options @returns {Refactored} */
export function refactorHubInheritance({
  onWrite,
  childHubDir,
  parentHubDir,
  parentName = null,
  parentRemote = null,
  commit = true,
  commitMessage = null,
  dryRun = false,
  env = process.env,
}) {
  const absChild = path.resolve(childHubDir);
  const absParent = path.resolve(parentHubDir);
  const location=journalLocation(absChild,env);
  recoverFiles(location);
  const childManifest = loadHubManifest(absChild);
  const parentManifest = loadHubManifest(absParent);
  if (!childManifest) {
    return { ok: false, error: `Child hub "${absChild}" is missing ${HUB_MANIFEST_FILE}` };
  }
  if (!parentManifest) {
    return { ok: false, error: `Parent hub "${absParent}" is missing ${HUB_MANIFEST_FILE}` };
  }
  const pName = sanitizeHubName(parentName || parentManifest.name);
  if (pName === childManifest.name) {
    return { ok: false, error: `Hub "${pName}" cannot extend itself` };
  }

  const parentRules = loadCanonicalRulesFromDir(path.join(absParent, 'rules'), 'rules');
  const childRules = loadCanonicalRulesFromDir(path.join(absChild, 'rules'), 'rules');
  const parentPacksMap = loadRawPacks(absParent);
  const childPacksMap = loadRawPacks(absChild);

  const parentByRel = new Map(parentRules.map((r) => [r.relPath, r]));
  /** @type {Set<string>} */
  const identicalCandidates = new Set();
  const overrideTargets = [];

  for (const cRule of childRules) {
    const pRule = parentByRel.get(cRule.relPath);
    if (!pRule) continue;
    if(cRule.parseErrors.length || pRule.parseErrors.length) {
      return {ok:false,error:'Cannot refactor malformed rule '+cRule.relPath};
    }
    const sameBody = normalizeBodyForComparison(cRule.body) === normalizeBodyForComparison(pRule.body);
    if (sameBody && isDeepStrictEqual(cRule.frontmatter,pRule.frontmatter)) {
      identicalCandidates.add(cRule.relPath);
    } else if (!pRule.locked) {
      overrideTargets.push(cRule);
    }
  }

  // Precompute resolved rule sets for every pack before rewiring
  /** @type {Map<string,Set<string>>} */
  const oldChildPackResolved = new Map();
  for (const cPack of childPacksMap.values()) {
    try {
      oldChildPackResolved.set(cPack.name, new Set(resolvePackRules(childPacksMap, cPack.name)));
    } catch {
      oldChildPackResolved.set(cPack.name, new Set(cPack.rules));
    }
  }

  /** @type {Map<string,Set<string>>} */
  const parentPackResolved = new Map();
  for (const pPack of parentPacksMap.values()) {
    try {
      parentPackResolved.set(pPack.name, new Set(resolvePackRules(parentPacksMap, pPack.name)));
    } catch {
      parentPackResolved.set(pPack.name, new Set(pPack.rules));
    }
  }

  // Plan pack rewrites ensuring 100% lossless rule coverage
  /** @type {Map<string,PackUpdate>} */
  const packUpdates = new Map(); // packName -> { extends: string[], rules: string[] }
  /** @type {Set<string>} */
  const retainedIdenticalRules = new Set();

  for (const cPack of childPacksMap.values()) {
    const desiredSet = oldChildPackResolved.get(cPack.name) || new Set();
    const directInherited = cPack.rules.filter((r) => identicalCandidates.has(r));

    // Rules already covered by intra-hub child packs that `cPack` extends
    /** @type {Set<string>} */
  const coveredByChildExtends = new Set();
    for (const ext of cPack.extends) {
      if (!ext.includes(':') && oldChildPackResolved.has(ext)) {
        for (const r of oldChildPackResolved.get(ext) ?? []) coveredByChildExtends.add(r);
      }
    }

    const uncoveredInherited = new Set(directInherited.filter((r) => !coveredByChildExtends.has(r)));
    const addedParentExtends = [];

    if (uncoveredInherited.size > 0 || (parentPackResolved.has(cPack.name) && [...(parentPackResolved.get(cPack.name) || [])].every((r) => desiredSet.has(r)))) {
      // Eligible parent packs whose rules are strictly a subset of `cPack`'s desired rules
      const eligibleParentPacks = [...parentPacksMap.values()]
        .map((pp) => ({
          name: pp.name,
          rules: parentPackResolved.get(pp.name) || new Set(),
        }))
        .filter((pp) => pp.rules.size > 0 && [...pp.rules].every((r) => desiredSet.has(r)));

      // Prefer exact same-named pack first, then greedy cover of uncoveredInherited
      eligibleParentPacks.sort((a, b) => {
        if (a.name === cPack.name) return -1;
        if (b.name === cPack.name) return 1;
        return b.rules.size - a.rules.size;
      });

      for (const cand of eligibleParentPacks) {
        const hits = [...cand.rules].filter((r) => uncoveredInherited.has(r));
        if (hits.length > 0 || (cand.name === cPack.name && uncoveredInherited.size > 0)) {
          addedParentExtends.push(`${pName}:${cand.name}`);
          for (const h of hits) uncoveredInherited.delete(h);
        }
        if (uncoveredInherited.size === 0) break;
      }
    }

    // Any inherited rule still not covered by any parent pack is retained locally so the pack never loses a rule
    for (const leftover of uncoveredInherited) {
      retainedIdenticalRules.add(leftover);
    }

    const nextExtends = [...new Set([...cPack.extends, ...addedParentExtends])];
    const nextRules = cPack.rules.filter((r) => !identicalCandidates.has(r) || retainedIdenticalRules.has(r));
    packUpdates.set(cPack.name, { extends: nextExtends, rules: nextRules });
  }

  // Never delete a rule from childHub/rules/ if it was orphaned (in no pack) unless parent has it in defaultPacks
  const allChildPackRules = new Set([...childPacksMap.values()].flatMap((p) => p.rules));
  for (const rel of identicalCandidates) {
    if (!allChildPackRules.has(rel)) {
      retainedIdenticalRules.add(rel);
    }
  }

  const rulesToDelete = [...identicalCandidates].filter((r) => !retainedIdenticalRules.has(r)).sort();
  const effectiveRemote =
    parentRemote ||
    tryGit(absParent, ['remote', 'get-url', 'origin'], env) ||
    loadGlobalConfig(env).config.hubs?.[pName]?.remote ||
    null;

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      childHub: childManifest.name,
      parentHub: pName,
      parentRemote: effectiveRemote,
      wouldRemoveIdenticalRules: rulesToDelete,
      wouldStampOverrides: overrideTargets.map((r) => r.relPath),
      packUpdates: Object.fromEntries(packUpdates),
    };
  }

  const touched = [HUB_MANIFEST_FILE, 'README.md'];

  // Render the entire child hub before removing any original files.
  /** @type {Map<string,string|null>} */
  const desired = new Map();
  const originals = new Map(childRules.map(rule=>[rule.absPath,rule.raw]));
  const childRulesRoot = path.join(absChild,'rules');
  const deleted = new Set(rulesToDelete);
  for(const rel of rulesToDelete){
    desired.set(path.join(childRulesRoot,rel),null);
    touched.push('rules/'+rel);
  }
  const refreshedRules = childRules.filter(rule=>!deleted.has(rule.relPath));
  const stampedOverrides = [];
  for (const rule of overrideTargets) {
    const expected = pName+'/'+rule.relPath;
    if (rule.frontmatter.overrides === expected) continue;
    const eol=rule.raw.includes('\r\n')?'\r\n':'\n';
    const bom=rule.hadBom?'\uFEFF':'';
    const raw=rule.raw.slice(bom.length);
    const lines=raw.split(/\r?\n/);
    const end=rule.hasFrontmatter?lines.findIndex((line,index)=>index>0 && line.trim()==='---'):-1;
    const rawFrontmatter=lines.slice(1,end<0?1:end).join(eol);
    const line='overrides: '+JSON.stringify(expected);
    const field=/^overrides[ \t]*:.*$/m;
    const fields=field.test(rawFrontmatter)
      ? rawFrontmatter.replace(field,()=>line)
      : [rawFrontmatter,line].filter(Boolean).join(eol);
    const content=bom+['---',fields,'---',...lines.slice(end+1)].join(eol);
    const parsed=parseFrontmatter(content);
    if(parsed.errors.length || parsed.data.overrides!==expected || parsed.body.trim()!==rule.body){
      return {ok:false,error:'Cannot preserve rule '+rule.relPath};
    }
    desired.set(rule.absPath,content);
    touched.push('rules/'+rule.relPath);
    stampedOverrides.push(rule.relPath);
    const index=refreshedRules.indexOf(rule);
    refreshedRules[index]={...rule,frontmatter:parsed.data,raw:content};
  }
  const refreshedPacks=new Map(childPacksMap);
  // 3. Write updated child packs
  for (const [packName, nextPack] of packUpdates.entries()) {
    const rawPack = childPacksMap.get(packName);
    if(!rawPack) throw new Error("Missing pack "+packName);
    const packAbs = path.join(absChild, rawPack.file);
    const original=fs.readFileSync(packAbs,'utf8');
    originals.set(packAbs,original);
    const doc = {
      ...readDocument(original),
      name: rawPack.name,
      description: rawPack.description,
      extends: nextPack.extends,
      rules: nextPack.rules,
      policies:rawPack.policies,
    };
    desired.set(packAbs,JSON.stringify(doc,null,2)+'\n');
    refreshedPacks.set(packName,{...rawPack,...nextPack});
    touched.push(rawPack.file);
  }

  // 4. Update child rulebook-hub.json (v2) extends + refresh README.md
  const nextManifestExtends = [...(childManifest.extends || [])];
  const extEntry = normalizeHubExtendEntry({
    name: pName,
    ...(effectiveRemote ? { remote: effectiveRemote } : {}),
    packs: [],
  });
  if(!extEntry) throw new Error("Invalid parent");
  const extIdx = nextManifestExtends.findIndex((e) => e.name === pName);
  if (extIdx >= 0) nextManifestExtends[extIdx] = extEntry;
  else nextManifestExtends.push(extEntry);

  const savedManifest = formatHubManifestObject({
    ...childManifest,
    extends: nextManifestExtends,
  });

  desired.set(path.join(absChild,HUB_MANIFEST_FILE),JSON.stringify(savedManifest,null,2)+'\n');
  desired.set(path.join(absChild,'README.md'),renderHubReadme(savedManifest,refreshedPacks,refreshedRules,loadHubPoliciesFromDir(absChild)));

  // Upgrade legacy v1 `scripts/validate-hub.mjs` if present so hub CI validates v2 manifests & cross-hub `<parent>:<pack>` extends
  const validateScript = path.join(absChild, 'scripts', 'validate-hub.mjs');
  if (fs.existsSync(validateScript)) {
    const rawVal = fs.readFileSync(validateScript, 'utf8');
    if (rawVal.includes('manifest.version !== 1') || !rawVal.includes("includes(':')")) {
      const upgradedValidator = [
        '#!/usr/bin/env node',
        '// Validates rulebook-hub.json (v1/v2), pack inheritance (including cross-hub <parent>:<pack>), rule existence, and frontmatter.',
        "import fs from 'node:fs';",
        "import path from 'node:path';",
        '',
        "const ROOT = path.resolve(import.meta.dirname, '..');",
        "const VALID_MODES = new Set(['always', 'glob', 'on-demand', 'manual']);",
        'const errors = [];',
        '',
        "const manifestPath = path.join(ROOT, 'rulebook-hub.json');",
        'if (!fs.existsSync(manifestPath)) {',
        "  console.error('Missing rulebook-hub.json');",
        '  process.exit(1);',
        '}',
        "const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));",
        'if (!manifest.name || ![1, 2].includes(manifest.version)) {',
        "  errors.push('rulebook-hub.json must specify version: 1 or 2 and a non-empty name');",
        '}',
        'const declaredParents = new Set(',
        '  (manifest.extends ?? []).map((e) => (typeof e === "string" ? e.split(":")[0] : e?.name)).filter(Boolean),',
        ');',
        '',
        "function walkRules(dir, prefix = '') {",
        '  const out = [];',
        '  if (!fs.existsSync(dir)) return out;',
        '  for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {',
        '    const rel = prefix ? `${prefix}/${ent.name}` : ent.name;',
        '    const abs = path.join(dir, ent.name);',
        '    if (ent.isDirectory()) out.push(...walkRules(abs, rel));',
        "    else if (ent.isFile() && ent.name.endsWith('.md')) out.push({ rel, abs });",
        '  }',
        '  return out;',
        '}',
        '',
        "const ruleFiles = walkRules(path.join(ROOT, 'rules'));",
        'const ruleSet = new Set(ruleFiles.map((r) => r.rel));',
        '',
        'for (const r of ruleFiles) {',
        "  const raw = fs.readFileSync(r.abs, 'utf8');",
        '  const m = raw.match(/^---\\n([\\s\\S]*?)\\n---/);',
        '  if (!m) {',
        '    errors.push(`rules/${r.rel}: missing YAML frontmatter`);',
        '    continue;',
        '  }',
        '  const fm = m[1];',
        '  const modeMatch = fm.match(/^mode:\\s*([^\\s#]+)/m);',
        '  const descMatch = fm.match(/^description:\\s*(.+)/m);',
        "  if (!modeMatch || !VALID_MODES.has(modeMatch[1].replace(/^['\"]|['\"]$/g, ''))) {",
        '    errors.push(`rules/${r.rel}: missing or invalid mode`);',
        '  }',
        '  if (!descMatch) {',
        '    errors.push(`rules/${r.rel}: missing description`);',
        '  }',
        "  if (modeMatch?.[1] === 'glob' && !/^paths:/m.test(fm)) {",
        '    errors.push(`rules/${r.rel}: mode=glob requires paths`);',
        '  }',
        '}',
        '',
        'const packs = new Map();',
        "for (const f of fs.readdirSync(path.join(ROOT, 'packs')).filter((n) => n.endsWith('.json')).sort()) {",
        "  const obj = JSON.parse(fs.readFileSync(path.join(ROOT, 'packs', f), 'utf8'));",
        "  const name = obj.name || f.replace(/\\.json$/, '');",
        '  packs.set(name, obj);',
        '  for (const rel of obj.rules ?? []) {',
        '    if (!ruleSet.has(rel)) errors.push(`packs/${f}: referenced rule "rules/${rel}" does not exist`);',
        '  }',
        '}',
        '',
        'function resolvePack(name, stack = []) {',
        '  if (stack.includes(name)) {',
        "    errors.push(`Circular pack extends: ${[...stack, name].join(' -> ')}`);",
        '    return [];',
        '  }',
        '  const p = packs.get(name);',
        '  if (!p) {',
        '    errors.push(`Unknown parent pack "${name}" referenced from ${stack.at(-1)}`);',
        '    return [];',
        '  }',
        '  const out = new Set();',
        '  for (const parent of p.extends ?? []) {',
        "    if (parent.includes(':')) {",
        "      const parentHub = parent.split(':')[0];",
        '      if (!declaredParents.has(parentHub)) {',
        '        errors.push(`Cross-hub pack "${parent}" references undeclared parent hub "${parentHub}"`);',
        '      }',
        '      continue;',
        '    }',
        '    for (const r of resolvePack(parent, [...stack, name])) out.add(r);',
        '  }',
        '  for (const r of p.rules ?? []) out.add(r);',
        '  return [...out];',
        '}',
        '',
        'for (const name of packs.keys()) resolvePack(name);',
        '',
        'if (errors.length > 0) {',
        "  console.error('Hub validation failed:\\n' + errors.map((e) => `  - ${e}`).join('\\n'));",
        '  process.exit(1);',
        '}',
        'console.log(`Hub "${manifest.name}" (v${manifest.version}) valid: ${ruleFiles.length} local rules across ${packs.size} packs (extends: ${[...declaredParents].join(", ") || "none"}).`);',
        '',
      ].join('\n');
      desired.set(validateScript,upgradedValidator);
      touched.push('scripts/validate-hub.mjs');
    }
  }

  commitDurably(location,desired,originals,onWrite);
  for(const rel of rulesToDelete){
    removeEmptyParentDirs(path.dirname(path.join(childRulesRoot,rel)),[absChild,childRulesRoot]);
  }

  /** @type {CommitResult} */
  const commitResult = commit
    ? gitAutoCommit(
        absChild,
        [...new Set(touched)],
        commitMessage || `feat(hub): inherit shared rules from ${pName} and deduplicate packs`,
        env,
      )
    : { committed: false, reason: 'commit disabled' };

  recordHub({ name: savedManifest.name, hubDir: absChild, env });

  return {
    ok: true,
    dryRun: false,
    childHub: savedManifest.name,
    parentHub: pName,
    parentRemote: effectiveRemote,
    removedIdenticalRules: rulesToDelete,
    stampedOverrides,
    remainingChildRuleCount: refreshedRules.length,
    commit: commitResult,
  };
}
