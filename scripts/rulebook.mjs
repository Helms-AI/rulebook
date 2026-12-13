#!/usr/bin/env node
// Rulebook CLI and stdio MCP server entrypoint (zero external dependencies).

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  applySync,
  initRepo,
  planProjections,
  removeRule,
  upsertRule,
} from '../lib/compiler.mjs';
import {
  initGlobal,
  planGlobalProjections,
  removeGlobalRule,
  syncGlobal,
  upsertGlobalRule,
} from '../lib/global.mjs';
import {
  configureHubInheritance,
  explainRules,
  exportGlobalToHub,
  getRulebookStatus,
  initHub,
  listHubCatalog,
  listHubs,
  listSupportedTransports,
  pullHubRules,
  pushHub,
  readHubRule,
  registerHub,
  reorderHubSubscriptions,
  resolveHub,
  searchHubRules,
  storeHubPolicy,
  storeHubRule,
  subscribeToHub,
  unregisterHub,
  unsubscribeFromHub,
} from '../lib/hub.mjs';
import {
  afterHubWrite,
  collectHubChangeEvents,
  fanOutHubChange,
  listFanoutSubscribers,
  onLifecycleEvent,
  parseHubChangeEvents,
  readFanoutRuns,
  runPendingRefresh,
} from '../lib/hub-fanout.mjs';
import {
  auditFleetHubSources,
  auditHubSourceConfig,
  fixHubSourceConfig,
} from '../lib/hub-source-policy.mjs';
import { isHubSyncDelivery, resolveHubSyncSettings } from '../lib/hub-sync-settings.mjs';
import { buildHubFanoutWorkflow } from '../lib/hub-workflow.mjs';
import { auditGlobalRepo, auditRepo } from '../lib/auditor.mjs';
import {
  absorbHarnessChanges,
  adoptScope,
  listBackupSnapshots,
  restoreBackupSnapshot,
} from '../lib/adopt.mjs';
import { bootstrapRulebook } from '../lib/bootstrap.mjs';
import { evaluateLifecycleNudge } from '../lib/nudges.mjs';
import { ALL_OPTIMIZATION_DOMAINS, applyOptimizations, optimizeAll } from '../lib/optimizer.mjs';
import { buildRulebookDashboardSnapshot, startDashboardServer } from '../lib/dashboard.mjs';
import { explainHarnessDiscovery } from '../lib/spi-port.mjs';
import {
  evaluateCommandAgainstPolicies,
  evaluateNetworkAgainstPolicies,
  loadCanonicalPolicies,
  loadEffectivePolicies,
  parseStarlarkPolicy,
  removePolicy,
  upsertPolicy,
} from '../lib/policy.mjs';
import { migrateRepo } from '../lib/migrator.mjs';
import {
  getCrossProviderMatrix,
  listDocs,
  readDoc,
  searchDocs,
} from '../lib/docs.mjs';
import {
  globalRulesDir,
  loadCanonicalRules,
  loadCanonicalRulesFromDir,
  migrateConfig,
  normalizeRuleRelPath,
  resolveRepoRoot,
} from '../lib/config.mjs';
import { serveMcp } from '../lib/mcp.mjs';
import {
  runHotReloadDashboardSupervisor,
  runHotReloadMcpSupervisor,
} from '../lib/hot-reload.mjs';

const LIB_DIR = fileURLToPath(new URL('../lib', import.meta.url));

function parseFlags(argv, { extraMulti = [] } = {}) {
  const positionals = [];
  const flags = {};
  const multi = new Set([
    'path',
    'harness',
    'pack',
    'include',
    'exclude',
    'extends',
    'pack-extends',
    'required-pack',
    'file',
    ...extraMulti,
  ]);
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (!token.startsWith('--')) {
      positionals.push(token);
      continue;
    }
    const eq = token.indexOf('=');
    let key;
    let val;
    if (eq !== -1) {
      key = token.slice(2, eq);
      val = token.slice(eq + 1);
    } else {
      key = token.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        val = true;
      } else {
        val = next;
        i += 1;
      }
    }
    if (multi.has(key)) {
      if (!Array.isArray(flags[key])) flags[key] = [];
      flags[key].push(val);
    } else {
      flags[key] = val;
    }
  }
  return { positionals, flags };
}

function splitCsv(val) {
  if (!val) return undefined;
  if (Array.isArray(val)) return val.flatMap((v) => String(v).split(',')).map((s) => s.trim()).filter(Boolean);
  return String(val).split(',').map((s) => s.trim()).filter(Boolean);
}

function printJson(value, ok = true) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
  if (!ok) process.exitCode = 1;
}

// End the process once stdout has drained. Commands that talk to GitHub would otherwise wait
// for idle keep-alive connections to time out.
function exitAfterOutput() {
  process.stdout.write('', () => process.exit(process.exitCode ?? 0));
}

// Start delivery to subscriber repositories after a hub write that reached the remote.
async function withFanout(result, resolvedHub) {
  if (!result || result.ok !== true || !result.streamedWrite || result.dryRun) return result;
  return { ...result, fanout: await afterHubWrite(result, resolvedHub, { origin: 'cli' }) };
}

function usage() {
  process.stdout.write(
    [
      'rulebook — canonical cross-harness rules manager (Claude Code, Codex, Antigravity)',
      '',
      'Usage:',
      '  rulebook mcp',
      '  rulebook status [--repo <dir>]',
      '  rulebook bootstrap [--global | --repo <dir>] [--personal-remote <url>] [--personal-hub <name>] [--personal-packs <a,b>] [--auto] [--dry-run]',
      '  rulebook adopt [--global | --repo <dir>] [--apply] [--harnesses ...]',
      '  rulebook absorb [--global | --repo <dir>] [--from-event] [--file <path>...] [--dry-run]',
      '  rulebook restore [<backup-id>] [--global | --repo <dir>]',
      '  rulebook policy list|upsert|remove|import|check [--global | --repo <dir>] ...',
      '  rulebook explain [--global | --repo <dir>] [--rule <filter>]',
      '  rulebook config migrate [--global | --repo <dir>] [--apply]',
      '  rulebook init [--global | --repo <dir>] [--harnesses claude,codex,antigravity] [--agents-md-mode generated|managed-section] [--embed-sync] [--dry-run] [--force]',
      '  rulebook sync [--global | --repo <dir>] [--check] [--force]',
      '  rulebook check [--global | --repo <dir>]',
      '  rulebook audit [--global | --repo <dir>]',
      '  rulebook optimize [rules|storage|hubs|policies|apply] [--global] [--repo <path-or-name>...] [--directory <dir>...] [--hub <name>...] [--staged] [--check] [--safe-only] [--action <id>...] [--dry-run]',
      '  rulebook list [--global | --repo <dir>]',
      '  rulebook read <name> [--global | --repo <dir>]',
      '  rulebook upsert <name> --mode <always|glob|on-demand|manual> [--global | --repo <dir>] [--description <text>] [--path <glob>...] [--overrides <hub/path>] [--locked] [--harness <name>...] [--priority <n>] [--body <text> | --body-stdin]',
      '  rulebook remove <name> [--global | --repo <dir>]',
      '  rulebook migrate [--repo <dir>] [--apply] [--remove-legacy] [--harnesses ...]',
      '  rulebook hub init <dir> [--name <name>] [--description <text>] [--remote <url>] [--extends <hub[:packs]>...] [--required-packs <a,b>] [--from-global] [--pack <name>] [--no-policies] [--policy-ids <a,b>] [--no-link-global] [--dry-run] [--no-git-init] [--no-commit] [--set-default]',
      '  rulebook hub export-personal <dir> [--name <name>] [--remote <url>] [--pack <personal>] [--no-policies] [--policy-ids <a,b>] [--no-link-global] [--dry-run]',
      '  rulebook hub store-policy [<policy.json>] [--hub <name>] [--hub-path <dir>] [--from-policy <id>] [--global] [--pack <pack>] [--locked] [--no-commit] [--dry-run]',
      '  rulebook hub push [--hub <name> | --hub-path <dir>] [--dry-run]',
      '  rulebook hub extend [--hub <name> | --hub-path <dir>] --parent <name> [--remote <url>] [--ref <ref>] [--packs <a,b>] [--remove] [--required-packs <a,b>] [--no-commit]',
      '  rulebook hub register [--name <name>] [--hub-path <dir>] [--remote <url>] [--set-default]',
      '  rulebook hub unregister <name>',
      '  rulebook hub list',
      '  rulebook hub browse [--hub <name>] [--hub-path <dir>] [--fetch]',
      '  rulebook hub read <rule-path> [--hub <name>] [--hub-path <dir>]',
      '  rulebook hub search <query> [--hub <name>] [--hub-path <dir>]',
      '  rulebook hub store [<name>] [--hub <name>] [--from-repo-rule <rel>] [--mode <mode>] [--description <text>] [--path <glob>...] [--overrides <hub/rel>] [--locked] [--pack <pack>] [--pack-extends <p>...] [--link-local] [--no-commit] [--body <text> | --body-stdin]',
      '  rulebook hub subscribe [--global | --repo <dir>] [--hub <name>] [--hub-path <dir>] [--remote <url>] [--packs a,b] [--include <r>...] [--exclude <r>...] [--ref <ref>] [--replace] [--before <h> | --after <h> | --position <n>] [--no-pull]',
      '  rulebook hub unsubscribe <name> [--global | --repo <dir>] [--no-pull] [--force]',
      '  rulebook hub reorder <hub1,hub2,...> [--global | --repo <dir>] [--no-pull]',
      '  rulebook hub sync|check [--global | --repo <dir>] [--check] [--fetch] [--force]',
      '  rulebook hub doctor [--repo <dir> | --all] [--fix] [--dry-run]',
      '  rulebook hub subscribers [--hub <a,b>] [--target <owner/name>...] [--fetch]',
      '  rulebook hub fanout [--hub <a,b>] [--remote <uri>] [--target <owner/name>...] [--only] [--delivery auto|pr|notify|off] [--dry-run]',
      '  rulebook hub workflow --hub <name> --engine-ref <commit-or-tag> [--engine-repo <owner/name>] [--token-secret <NAME>] [--default-branch <branch>] [--json]',
      '  rulebook hub refresh',
      '  rulebook hub runs [--limit <n>]',
      '  rulebook hub notices [--repo <dir>] [--terminal <id>] [--channel user|model] [--json]',
      '  rulebook docs list|read|search|matrix ...',
      '',
    ].join('\n'),
  );
}

async function handleHubCli(rest) {
  const [sub, ...subRest] = rest;
  const { positionals, flags } = parseFlags(subRest, { extraMulti: ['target'] });
  const isGlobal = Boolean(flags.global);
  const repoRoot = flags.repo ? resolveRepoRoot(flags.repo) : resolveRepoRoot(process.cwd());

  if (!sub || sub === 'help' || sub === '--help') {
    usage();
    return;
  }

  if (sub === 'transports') {
    printJson({ ok: true, transports: listSupportedTransports() }, true);
    return;
  }

  if (sub === 'init' || sub === 'export-personal') {
    const dir = positionals[0] || flags['hub-path'] || null;
    if (sub === 'export-personal' || flags['from-global']) {
      if (!dir && !flags.remote) {
        throw new Error('Usage: rulebook hub export-personal [<dir> | --remote <uri>] [--name <name>] [--transport <id>]');
      }
      const res = exportGlobalToHub(dir, {
        name: flags.name,
        description: flags.description,
        remote: flags.remote,
        transport: flags.transport || null,
        defaultBranch: flags['default-branch'] || 'main',
        pack: Array.isArray(flags.pack) ? flags.pack[0] : flags.pack || 'personal',
        includePolicies: !flags['no-policies'],
        policyIds: splitCsv(flags['policy-ids']) ?? null,
        linkGlobal: !flags['no-link-global'],
        commit: !flags['no-commit'],
        dryRun: Boolean(flags['dry-run']),
      });
      printJson(await withFanout(res, { remote: typeof flags.remote === 'string' ? flags.remote : null }), res.ok);
      return;
    }
    if (!dir) throw new Error('Usage: rulebook hub init <dir> [--name <name>] [--from-global] [--extends <hub>...] [--no-commit]');
    const res = initHub(dir, {
      name: flags.name,
      description: flags.description,
      remote: flags.remote,
      defaultBranch: flags['default-branch'] || 'main',
      extendsHubs: Array.isArray(flags.extends) ? flags.extends : (flags.extends ? [flags.extends] : []),
      requiredPacks: splitCsv(flags['required-packs'] ?? flags['required-pack']) ?? [],
      gitInit: !flags['no-git-init'],
      commit: !flags['no-commit'],
      register: !flags['no-register'],
      setDefault: Boolean(flags['set-default']),
    });
    printJson(res, res.ok);
    return;
  }

  if (sub === 'extend') {
    const resolved = resolveHub({
      repoRoot,
      hubName: flags.hub,
      hubPath: flags['hub-path'] || positionals[0],
    });
    if (!resolved.ok) {
      printJson(resolved, false);
      return;
    }
    const action = flags.remove
      ? 'remove'
      : (!flags.parent && (flags['required-packs'] || flags['required-pack']))
        ? 'set-required-packs'
        : 'add';
    const res = configureHubInheritance(resolved.dir, {
      action,
      parentName: flags.parent || null,
      remote: flags.remote || null,
      parentPath: flags['parent-path'] || null,
      ref: flags.ref || null,
      packs: flags.packs !== undefined || flags.pack !== undefined ? splitCsv(flags.packs ?? flags.pack) : undefined,
      include: flags.include !== undefined ? splitCsv(flags.include) : undefined,
      exclude: flags.exclude !== undefined ? splitCsv(flags.exclude) : undefined,
      requiredPacks: flags['required-packs'] !== undefined || flags['required-pack'] !== undefined
        ? splitCsv(flags['required-packs'] ?? flags['required-pack'])
        : undefined,
      commit: !flags['no-commit'],
      commitMessage: flags['commit-message'] || null,
    });
    printJson(await withFanout(res, resolved), res.ok);
    return;
  }

  if (sub === 'register') {
    const res = registerHub({
      name: flags.name,
      hubPath: flags['hub-path'] || positionals[0],
      remote: flags.remote,
      transport: flags.transport || null,
      defaultBranch: flags['default-branch'] || 'main',
      setDefault: Boolean(flags['set-default']),
    });
    printJson(res, res.ok);
    return;
  }

  if (sub === 'unregister') {
    const name = positionals[0] || flags.name;
    if (!name) throw new Error('Usage: rulebook hub unregister <name>');
    const res = unregisterHub(name);
    printJson(res, res.ok);
    return;
  }

  if (sub === 'list') {
    printJson(listHubs(), true);
    return;
  }

  if (sub === 'browse' || sub === 'read' || sub === 'search') {
    const resolved = resolveHub({
      repoRoot,
      hubName: flags.hub,
      hubPath: flags['hub-path'],
      hubRemote: flags.remote,
      transport: flags.transport || null,
      ref: flags.ref || null,
      fetch: Boolean(flags.fetch),
    });
    if (!resolved.ok) {
      printJson(resolved, false);
      return;
    }
    if (sub === 'browse') {
      const res = listHubCatalog(resolved.dir);
      printJson(res, res.ok);
      return;
    }
    if (sub === 'read') {
      const rulePath = positionals[0];
      if (!rulePath) throw new Error('Usage: rulebook hub read <rule-path>');
      const res = readHubRule(resolved.dir, rulePath);
      printJson(res, res.ok);
      return;
    }
    const query = positionals.join(' ');
    if (!query) throw new Error('Usage: rulebook hub search <query>');
    const res = searchHubRules(resolved.dir, query);
    printJson(res, res.ok);
    return;
  }

  if (sub === 'store') {
    const resolved = resolveHub({
      repoRoot,
      hubName: flags.hub,
      hubPath: flags['hub-path'],
      hubRemote: flags.remote,
      transport: flags.transport || null,
    });
    if (!resolved.ok) {
      printJson(resolved, false);
      return;
    }
    let body = typeof flags.body === 'string' ? flags.body : undefined;
    if (flags['body-stdin']) body = fs.readFileSync(0, 'utf8');
    const res = storeHubRule(resolved.dir, {
      name: positionals[0] || flags.name,
      mode: flags.mode,
      description: flags.description,
      paths: flags.path ? flags.path.map((p) => String(p).trim()).filter(Boolean) : undefined,
      harnesses: splitCsv(flags.harness),
      priority: flags.priority !== undefined ? Number.parseInt(String(flags.priority), 10) : undefined,
      id: flags.id,
      overrides: flags.overrides,
      locked: flags.locked !== undefined ? Boolean(flags.locked) : undefined,
      body,
      pack: Array.isArray(flags.pack) ? flags.pack[0] : flags.pack ?? null,
      packDescription: flags['pack-description'] || '',
      packExtends: flags['pack-extends'] !== undefined ? splitCsv(flags['pack-extends']) : null,
      fromRepoRoot: flags['from-repo-rule'] ? repoRoot : null,
      fromRepoRule: flags['from-repo-rule'] || null,
      linkLocal: Boolean(flags['link-local']),
      commit: !flags['no-commit'],
      commitMessage: flags['commit-message'] || null,
      dryRun: Boolean(flags['dry-run']),
    });
    printJson(await withFanout(res, resolved), res.ok);
    return;
  }

  if (sub === 'subscribe') {
    const packs = splitCsv(flags.packs ?? flags.pack) ?? [];
    const include = splitCsv(flags.include) ?? [];
    const exclude = splitCsv(flags.exclude) ?? [];
    const res = subscribeToHub({
      repoRoot: isGlobal ? null : repoRoot,
      scope: isGlobal ? 'global' : 'project',
      hubName: flags.hub,
      hubPath: flags['hub-path'],
      hubRemote: flags.remote,
      transport: flags.transport || null,
      ref: flags.ref,
      packs,
      include,
      exclude,
      replace: Boolean(flags.replace),
      before: flags.before || null,
      after: flags.after || null,
      position: flags.position !== undefined ? Number.parseInt(String(flags.position), 10) : null,
      pull: !flags['no-pull'],
      force: Boolean(flags.force),
      fetch: Boolean(flags.fetch),
    });
    printJson(res, res.ok);
    return;
  }

  if (sub === 'unsubscribe') {
    const hubName = positionals[0] || flags.hub;
    if (!hubName) throw new Error('Usage: rulebook hub unsubscribe <hub-name> [--global | --repo <dir>]');
    const res = unsubscribeFromHub({
      repoRoot: isGlobal ? null : repoRoot,
      scope: isGlobal ? 'global' : 'project',
      hubName,
      pull: !flags['no-pull'],
      force: Boolean(flags.force),
    });
    printJson(res, res.ok);
    return;
  }

  if (sub === 'reorder') {
    const order = splitCsv(positionals[0] || flags.order) ?? [];
    if (order.length === 0) throw new Error('Usage: rulebook hub reorder <hub1,hub2,...> [--global | --repo <dir>]');
    const res = reorderHubSubscriptions({
      repoRoot: isGlobal ? null : repoRoot,
      scope: isGlobal ? 'global' : 'project',
      order,
      pull: !flags['no-pull'],
      force: Boolean(flags.force),
    });
    printJson(res, res.ok);
    return;
  }

  if (sub === 'store-policy') {
    const resolved = resolveHub({
      repoRoot,
      hubName: flags.hub,
      hubPath: flags['hub-path'],
      hubRemote: flags.remote,
      transport: flags.transport || null,
    });
    if (!resolved.ok) {
      printJson(resolved, false);
      return;
    }
    const file = positionals[0] || (Array.isArray(flags.file) ? flags.file[0] : flags.file);
    const parsedFile = file ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
    const res = storeHubPolicy(resolved.dir, {
      id: flags.id || parsedFile.id || null,
      description: flags.description || parsedFile.description || '',
      locked: flags.locked !== undefined ? Boolean(flags.locked) : parsedFile.locked,
      harnesses: splitCsv(flags.harness) || parsedFile.harnesses || null,
      rules: parsedFile.rules || [],
      pack: Array.isArray(flags.pack) ? flags.pack[0] : flags.pack ?? null,
      packDescription: flags['pack-description'] || '',
      packExtends: flags['pack-extends'] !== undefined ? splitCsv(flags['pack-extends']) : null,
      fromScope: isGlobal ? 'global' : 'project',
      fromRepoRoot: repoRoot,
      fromPolicyId: flags['from-policy'] || null,
      linkLocal: Boolean(flags['link-local']),
      commit: !flags['no-commit'],
      commitMessage: flags['commit-message'] || null,
      dryRun: Boolean(flags['dry-run']),
    });
    printJson(await withFanout(res, resolved), res.ok);
    return;
  }

  if (sub === 'push') {
    const resolved = resolveHub({
      repoRoot,
      hubName: flags.hub || positionals[0],
      hubPath: flags['hub-path'],
    });
    if (!resolved.ok) {
      printJson(resolved, false);
      return;
    }
    const res = pushHub(resolved.dir, {
      dryRun: Boolean(flags['dry-run']),
    });
    printJson(await withFanout(res, resolved), res.ok);
    return;
  }

  if (sub === 'doctor') {
    const dryRun = Boolean(flags['dry-run']);
    if (flags.all) {
      const fleet = auditFleetHubSources();
      if (!flags.fix) {
        printJson(fleet, fleet.ok);
        return;
      }
      const fixes = fleet.repos.map((audit) => fixHubSourceConfig({ repoRoot: audit.repoRoot, dryRun }));
      const ok = fixes.every((fix) => fix.ok);
      printJson({ ok, dryRun, policy: fleet.policy, repoCount: fleet.repoCount, fixes }, ok);
      return;
    }
    if (flags.fix) {
      const fix = fixHubSourceConfig({ repoRoot, dryRun });
      printJson({ ...fix, dryRun }, fix.ok);
      return;
    }
    const audit = auditHubSourceConfig({ repoRoot });
    printJson(audit, audit.ok);
    return;
  }

  if (sub === 'subscribers') {
    const hubNames = splitCsv(flags.hub) ?? [];
    const collected = flags.fetch ? collectHubChangeEvents({ hubNames, origin: 'cli' }) : { events: [], errors: [] };
    const subscribers = listFanoutSubscribers({
      hubNames,
      manifestRepos: collected.events.flatMap((event) => event.subscribers ?? []),
      extraRepos: (flags.target ?? []).map(String),
    });
    printJson({ ok: true, hubs: hubNames, settings: resolveHubSyncSettings(), subscribers, warnings: collected.errors }, true);
    if (flags.fetch) exitAfterOutput();
    return;
  }

  if (sub === 'fanout') {
    const delivery = flags.delivery ? String(flags.delivery) : null;
    if (delivery !== null && !isHubSyncDelivery(delivery)) {
      throw new Error('--delivery must be one of: auto, pr, notify, off');
    }
    let events;
    let runId;
    let warnings = [];
    if (flags['events-file']) {
      const queueFile = String(flags['events-file']);
      const queued = JSON.parse(fs.readFileSync(queueFile, 'utf8'));
      fs.rmSync(queueFile, { force: true });
      events = parseHubChangeEvents(queued?.events);
      runId = typeof queued?.runId === 'string' && /^[0-9a-f]{6,32}$/.test(queued.runId) ? queued.runId : undefined;
    } else {
      const collected = collectHubChangeEvents({
        hubNames: splitCsv(flags.hub) ?? [],
        remote: typeof flags.remote === 'string' ? flags.remote : null,
        origin: typeof flags.origin === 'string' ? flags.origin : 'cli',
      });
      events = collected.events;
      warnings = collected.errors;
    }
    if (events.length === 0) {
      printJson({ ok: warnings.length === 0, error: 'No hub to deliver. Name one with --hub <name>.', warnings }, warnings.length === 0);
      exitAfterOutput();
      return;
    }
    const run = await fanOutHubChange(events, {
      dryRun: Boolean(flags['dry-run']),
      delivery,
      repos: (flags.target ?? []).map(String),
      onlyRepos: Boolean(flags.only),
      runId,
    });
    printJson(warnings.length > 0 ? { ...run, warnings } : run, run.ok);
    exitAfterOutput();
    return;
  }

  if (sub === 'workflow') {
    const template = buildHubFanoutWorkflow({
      hubName: typeof flags.hub === 'string' ? flags.hub : positionals[0],
      ...(typeof flags['engine-repo'] === 'string' ? { engineRepo: flags['engine-repo'] } : {}),
      engineRef: typeof flags['engine-ref'] === 'string' ? flags['engine-ref'] : undefined,
      ...(typeof flags['token-secret'] === 'string' ? { tokenSecret: flags['token-secret'] } : {}),
      ...(typeof flags['default-branch'] === 'string' ? { defaultBranch: flags['default-branch'] } : {}),
    });
    if (flags.json) printJson({ ok: true, ...template }, true);
    else process.stdout.write(template.content);
    return;
  }

  if (sub === 'refresh') {
    const res = await runPendingRefresh({});
    printJson(res, res.ok);
    exitAfterOutput();
    return;
  }

  if (sub === 'runs') {
    const limit = flags.limit ? Number.parseInt(String(flags.limit), 10) || 5 : 5;
    printJson({ ok: true, runs: readFanoutRuns({ limit }) }, true);
    return;
  }

  if (sub === 'notices') {
    const update = onLifecycleEvent({
      point: 'cli',
      repoRoot,
      ...(typeof flags.terminal === 'string' ? { terminalId: flags.terminal } : {}),
      channel: flags.channel === 'model' ? 'model' : 'user',
      minIntervalMs: 0,
    });
    if (flags.json) printJson({ ok: true, ...update }, true);
    else if (update.lines.length > 0) process.stdout.write(`${update.lines.join('\n')}\n`);
    return;
  }

  if (sub === 'sync' || sub === 'check') {
    const check = sub === 'check' || Boolean(flags.check);
    const res = pullHubRules({
      repoRoot: isGlobal ? null : repoRoot,
      scope: isGlobal ? 'global' : 'project',
      check,
      force: Boolean(flags.force),
      fetch: Boolean(flags.fetch),
    });
    // The check also fails on hub configuration the engine ignores, so CI catches it.
    const guard = isGlobal ? null : auditHubSourceConfig({ repoRoot });
    const guardFails = check && guard !== null && !guard.ok;
    printJson(guard && guard.findings.length > 0 ? { ...res, hubSources: guard } : res, res.ok && !guardFails);
    return;
  }

  throw new Error(`Unknown hub subcommand "${sub}"`);
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    usage();
    return;
  }

  if (cmd === 'mcp') {
    const noHotReload =
      process.env.RULEBOOK_MCP_WORKER === '1' ||
      process.env.RULEBOOK_NO_HOT_RELOAD === '1' ||
      rest.includes('--no-hot-reload');
    if (noHotReload) {
      await serveMcp();
    } else {
      await runHotReloadMcpSupervisor({ entryScript: fileURLToPath(import.meta.url) });
    }
    return;
  }

  if (cmd === 'hub') {
    await handleHubCli(rest);
    return;
  }

  if (cmd === 'optimize') {
    const { positionals: optPos, flags: optFlags } = parseFlags(rest, {
      extraMulti: ['repo', 'directory', 'dir', 'hub', 'action', 'domain'],
    });
    const sub = optPos[0] || 'all';
    if (sub === 'help' || sub === '--help' || optFlags.help) {
      usage();
      return;
    }

    const repos = (optFlags.repo || []).filter((r) => typeof r === 'string');
    const directories = [...(optFlags.directory || []), ...(optFlags.dir || [])].filter(
      (d) => typeof d === 'string',
    );
    const hubNames = splitCsv(optFlags.hub) ?? [];
    const scope = optFlags.global
      ? 'global'
      : optFlags.scope && ['auto', 'both', 'project', 'global'].includes(optFlags.scope)
        ? optFlags.scope
        : 'auto';
    const keepBackups = optFlags['keep-backups']
      ? Number.parseInt(String(optFlags['keep-backups']), 10)
      : 5;
    const maxBackupAgeDays = optFlags['max-age-days']
      ? Number.parseInt(String(optFlags['max-age-days']), 10)
      : 30;

    if (optFlags.staged) {
      const targetRepo = repos[0] ? resolveRepoRoot(repos[0]) : resolveRepoRoot(process.cwd());
      const nudge = evaluateLifecycleNudge({
        point: 'pre-commit-staged',
        repoRoot: targetRepo,
        forceEmit: true,
      });
      if (nudge.shouldNudge && nudge.text) {
        process.stderr.write(`${nudge.text}\n`);
      }
      if (optFlags.json) printJson(nudge, true);
      return;
    }

    if (sub === 'apply' || optFlags.apply || optFlags['safe-only'] || (optFlags.action && optFlags.action.length > 0)) {
      const domainArg =
        sub !== 'apply' && sub !== 'all'
          ? [sub === 'rule_storage' ? 'storage' : sub]
          : splitCsv(optFlags.domain) ?? ALL_OPTIMIZATION_DOMAINS;
      const res = applyOptimizations({
        actionIds: splitCsv(optFlags.action) ?? [],
        safeOnly: Boolean(optFlags['safe-only'] || (optFlags.apply && (!optFlags.action || optFlags.action.length === 0))),
        domains: domainArg,
        cwd: process.cwd(),
        scope,
        repos,
        directories,
        hubNames,
        keepBackups,
        maxBackupAgeDays,
        dryRun: Boolean(optFlags['dry-run']),
      });
      printJson(res, res.ok);
      return;
    }

    const domainMap = {
      all: ALL_OPTIMIZATION_DOMAINS,
      wizard: ALL_OPTIMIZATION_DOMAINS,
      rules: ['rules'],
      storage: ['storage'],
      rule_storage: ['storage'],
      hubs: ['hubs'],
      policies: ['policies'],
    };
    const domains = domainMap[sub];
    if (!domains) {
      throw new Error(
        `Unknown optimize target "${sub}" (expected rules | storage | hubs | policies | apply, or omit for full wizard report)`,
      );
    }

    const report = optimizeAll({
      domains,
      cwd: process.cwd(),
      scope,
      repos,
      directories,
      hubNames,
      keepBackups,
      maxBackupAgeDays,
    });
    const checkFailed = Boolean(
      optFlags.check && (report.summary.errors > 0 || report.summary.warnings > 0),
    );
    printJson(report, !checkFailed && report.ok);
    return;
  }

  const { positionals, flags } = parseFlags(rest);
  const isGlobal = Boolean(flags.global);
  const repoRoot = flags.repo ? resolveRepoRoot(flags.repo) : resolveRepoRoot(process.cwd());

  if (cmd === 'status') {
    printJson(getRulebookStatus(repoRoot), true);
    return;
  }

  if (cmd === 'explain') {
    const res = explainRules({
      repoRoot: isGlobal ? null : repoRoot,
      scope: isGlobal ? 'global' : 'project',
      ruleFilter: flags.rule || positionals[0] || null,
    });
    printJson(res, res.ok);
    return;
  }

  if (cmd === 'config') {
    const sub = positionals[0];
    if (sub === 'migrate') {
      const res = migrateConfig({
        repoRoot: isGlobal ? null : repoRoot,
        scope: isGlobal ? 'global' : 'project',
        dryRun: !flags.apply,
      });
      printJson(res, res.ok);
      return;
    }
    throw new Error('Usage: rulebook config migrate [--global | --repo <dir>] [--apply]');
  }

  if (cmd === 'init') {
    const res = isGlobal
      ? initGlobal({
          harnesses: splitCsv(flags.harnesses),
          rootFileMode: flags['agents-md-mode'],
          claudeOnDemand: flags['claude-on-demand'],
          claudeManual: flags['claude-manual'],
          codexIndex: flags['no-codex-index'] ? false : undefined,
          force: Boolean(flags.force),
          dryRun: Boolean(flags['dry-run']),
        })
      : initRepo(repoRoot, {
          harnesses: splitCsv(flags.harnesses),
          agentsMdMode: flags['agents-md-mode'],
          claudeOnDemand: flags['claude-on-demand'],
          claudeManual: flags['claude-manual'],
          codexIndex: flags['no-codex-index'] ? false : undefined,
          embedSync: Boolean(flags['embed-sync']),
          force: Boolean(flags.force),
          dryRun: Boolean(flags['dry-run']),
          libDir: LIB_DIR,
        });
    printJson(res, res.ok);
    return;
  }

  if (cmd === 'sync' || cmd === 'check') {
    const check = cmd === 'check' || Boolean(flags.check);
    const res = isGlobal
      ? syncGlobal({ check, force: Boolean(flags.force) })
      : applySync(repoRoot, { check, force: Boolean(flags.force) });
    printJson(res, res.ok);
    return;
  }

  if (cmd === 'audit') {
    const res = isGlobal ? auditGlobalRepo() : auditRepo(repoRoot);
    printJson(res, res.ok);
    return;
  }

  if (cmd === 'list') {
    if (isGlobal) {
      const plan = planGlobalProjections();
      printJson(
        {
          ok: true,
          scope: 'global',
          globalHome: plan.globalHome,
          initialized: plan.installed,
          config: plan.config.global,
          overrides: plan.overrides,
          rules: plan.rules.map((r) => ({
            relPath: r.relPath,
            sourcePath: r.sourcePath,
            slug: r.slug,
            fromHub: r.fromHub,
            mode: r.frontmatter.mode ?? null,
            description: r.frontmatter.description ?? '',
            paths: r.frontmatter.paths ?? [],
            projections: plan.ruleProjections.get(r.relPath) ?? [],
            bytes: r.bytes,
            lines: r.lines,
          })),
        },
        true,
      );
      return;
    }
    const plan = planProjections(repoRoot);
    printJson(
      {
        ok: true,
        scope: 'project',
        repoRoot,
        initialized: plan.configExists,
        config: plan.config,
        overrides: plan.overrides,
        rules: plan.rules.map((r) => ({
          relPath: r.relPath,
          sourcePath: r.sourcePath,
          slug: r.slug,
          fromHub: r.fromHub,
          mode: r.frontmatter.mode ?? null,
          description: r.frontmatter.description ?? '',
          paths: r.frontmatter.paths ?? [],
          projections: plan.ruleProjections.get(r.relPath) ?? [],
          bytes: r.bytes,
          lines: r.lines,
        })),
      },
      true,
    );
    return;
  }

  if (cmd === 'read') {
    const name = positionals[0];
    if (!name) throw new Error('Usage: rulebook read <name> [--global | --repo <dir>]');
    const relPath = normalizeRuleRelPath(name);
    if (isGlobal) {
      const rulesRoot = globalRulesDir();
      const rule = loadCanonicalRulesFromDir(rulesRoot, rulesRoot).find((r) => r.relPath === relPath);
      if (!rule) throw new Error(`Global rule "${relPath}" not found`);
      const plan = planGlobalProjections();
      const projPaths = plan.ruleProjections.get(relPath) ?? [];
      const previews = {};
      for (const p of projPaths) {
        if (plan.projections.has(p)) previews[p] = plan.projections.get(p).content;
      }
      printJson({ ok: true, scope: 'global', rule: { ...rule, projections: projPaths }, previews }, true);
      return;
    }
    const rule = loadCanonicalRules(repoRoot).find((r) => r.relPath === relPath);
    if (!rule) throw new Error(`Canonical rule ".rules/${relPath}" not found`);
    const plan = planProjections(repoRoot);
    const projPaths = plan.ruleProjections.get(relPath) ?? [];
    const previews = {};
    for (const p of projPaths) {
      if (plan.projections.has(p)) previews[p] = plan.projections.get(p).content;
    }
    printJson({ ok: true, scope: 'project', rule: { ...rule, projections: projPaths }, previews }, true);
    return;
  }

  if (cmd === 'upsert') {
    const name = positionals[0];
    if (!name || !flags.mode) {
      throw new Error('Usage: rulebook upsert <name> --mode <mode> [--body <text> | --body-stdin]');
    }
    let body = typeof flags.body === 'string' ? flags.body : '';
    if (flags['body-stdin']) body = fs.readFileSync(0, 'utf8');
    const payload = {
      name,
      mode: flags.mode,
      description: flags.description,
      paths: flags.path ? flags.path.map((p) => String(p).trim()).filter(Boolean) : undefined,
      harnesses: splitCsv(flags.harness),
      priority: flags.priority !== undefined ? Number.parseInt(String(flags.priority), 10) : undefined,
      id: flags.id,
      overrides: flags.overrides,
      locked: flags.locked !== undefined ? Boolean(flags.locked) : undefined,
      body,
      sync: !flags['no-sync'],
      force: Boolean(flags.force),
    };
    const res = isGlobal ? upsertGlobalRule(payload) : upsertRule(repoRoot, payload);
    printJson(res, res.ok);
    return;
  }

  if (cmd === 'remove') {
    const name = positionals[0];
    if (!name) throw new Error('Usage: rulebook remove <name> [--global | --repo <dir>]');
    const res = isGlobal
      ? removeGlobalRule(name, { sync: !flags['no-sync'] })
      : removeRule(repoRoot, name, { sync: !flags['no-sync'] });
    printJson(res, res.ok);
    return;
  }

  if (cmd === 'bootstrap') {
    const scope = isGlobal ? 'global' : flags.repo ? 'project' : 'both';
    const res = bootstrapRulebook({
      scope,
      repoRoot: scope === 'global' ? null : repoRoot,
      auto: Boolean(flags.auto),
      embedSync: !flags['no-embed-sync'],
      personalRemote: flags['personal-remote'] || null,
      personalHubName: flags['personal-hub'] || null,
      personalPacks: splitCsv(flags['personal-packs']) ?? [],
      dryRun: Boolean(flags['dry-run']),
    });
    printJson(res, res.ok);
    return;
  }

  if (cmd === 'adopt') {
    const res = adoptScope({
      scope: isGlobal ? 'global' : 'project',
      repoRoot: isGlobal ? null : repoRoot,
      harnesses: splitCsv(flags.harnesses) ?? null,
      embedSync: !flags['no-embed-sync'],
      dryRun: !flags.apply,
    });
    printJson(res, res.ok);
    return;
  }

  if (cmd === 'absorb') {
    const isSpiEvent = Boolean(flags['from-spi-event'] || flags['from-event']);
    let spiEvent = null;
    if (isSpiEvent && !process.stdin.isTTY) {
      try {
        const rawIn = fs.readFileSync(0, 'utf8').trim();
        if (rawIn) spiEvent = JSON.parse(rawIn);
      } catch {
        // ignore non-json stdin
      }
    }
    const res = absorbHarnessChanges({
      scope: isGlobal ? 'global' : 'project',
      repoRoot: isGlobal ? null : repoRoot,
      targetFiles: Array.isArray(flags.file) ? flags.file : null,
      fromEvent: isSpiEvent,
      spiEvent,
      dryRun: Boolean(flags['dry-run']),
    });
    printJson(res, res.ok);
    return;
  }

  if (cmd === 'providers') {
    const res = explainHarnessDiscovery({ workspaceRoot: isGlobal ? null : repoRoot });
    printJson(res, res.ok);
    return;
  }

  if (cmd === 'restore') {
    const id = positionals[0] || flags['backup-id'];
    if (!id) {
      printJson(
        { ok: true, scope: isGlobal ? 'global' : 'project', backups: listBackupSnapshots({ scope: isGlobal ? 'global' : 'project', repoRoot: isGlobal ? null : repoRoot }) },
        true,
      );
      return;
    }
    const res = restoreBackupSnapshot(id, { scope: isGlobal ? 'global' : 'project', repoRoot: isGlobal ? null : repoRoot });
    printJson(res, res.ok);
    return;
  }

  if (cmd === 'policy') {
    const sub = positionals[0] || 'list';
    const scope = isGlobal ? 'global' : 'project';
    const targetRepo = isGlobal ? null : repoRoot;
    if (sub === 'list') {
      const res = loadCanonicalPolicies({ scope, repoRoot: targetRepo });
      printJson(res, res.ok);
      return;
    }
    if (sub === 'check') {
      const loaded = loadEffectivePolicies({ repoRoot: targetRepo });
      if (flags.url) {
        printJson({ ok: true, kind: 'network', ...evaluateNetworkAgainstPolicies(flags.url, loaded.policies) }, true);
        return;
      }
      const cmdStr = flags.command || positionals.slice(1).join(' ');
      if (!cmdStr) throw new Error('Usage: rulebook policy check -- <command> | --url <url>');
      printJson({ ok: true, kind: 'command', ...evaluateCommandAgainstPolicies(cmdStr, loaded.policies) }, true);
      return;
    }
    if (sub === 'remove') {
      const id = positionals[1] || flags.id;
      if (!id) throw new Error('Usage: rulebook policy remove <id> [--global | --repo <dir>]');
      const res = removePolicy(id, { scope, repoRoot: targetRepo });
      if (res.ok && !flags['no-sync']) res.sync = isGlobal ? syncGlobal() : applySync(targetRepo);
      printJson(res, res.ok);
      return;
    }
    if (sub === 'import') {
      const file = positionals[1] || (Array.isArray(flags.file) ? flags.file[0] : flags.file);
      if (!file) throw new Error('Usage: rulebook policy import <file.rules> [--id <id>] [--global | --repo <dir>]');
      const raw = fs.readFileSync(file, 'utf8');
      const id = flags.id || file.split('/').pop().replace(/\.rules$/i, '');
      const parsed = parseStarlarkPolicy(raw, file);
      if (!parsed.ok || parsed.rules.length === 0) {
        printJson({ ok: false, errors: parsed.errors.length > 0 ? parsed.errors : ['No valid Starlark rules found'] }, false);
        return;
      }
      const res = upsertPolicy({ scope, repoRoot: targetRepo, id, description: flags.description || `Imported from ${file}`, rules: parsed.rules });
      if (res.ok && !flags['no-sync']) res.sync = isGlobal ? syncGlobal() : applySync(targetRepo);
      printJson(res, res.ok);
      return;
    }
    if (sub === 'upsert') {
      const file = positionals[1] || (Array.isArray(flags.file) ? flags.file[0] : flags.file);
      if (!file) throw new Error('Usage: rulebook policy upsert <policy.json> [--global | --repo <dir>]');
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      const res = upsertPolicy({ scope, repoRoot: targetRepo, ...parsed });
      if (res.ok && !flags['no-sync']) res.sync = isGlobal ? syncGlobal() : applySync(targetRepo);
      printJson(res, res.ok);
      return;
    }
    throw new Error('Usage: rulebook policy <list|upsert|remove|import|check>');
  }

  if (cmd === 'migrate') {
    const res = migrateRepo(repoRoot, {
      dryRun: !flags.apply,
      harnesses: splitCsv(flags.harnesses),
      removeLegacy: Boolean(flags['remove-legacy']),
    });
    printJson(res, res.ok);
    return;
  }

  if (cmd === 'dashboard' || cmd === 'studio') {
    const initialTab = flags.tab || 'network';
    const focusHub = flags.hub || null;
    if (flags.json) {
      const snap = buildRulebookDashboardSnapshot({
        defaultCwd: process.cwd(),
        initialTab,
        focusHub,
      });
      printJson(snap, true);
      return;
    }
    const port = flags.port !== undefined ? Number.parseInt(String(flags.port), 10) : 0;
    const noHotReload =
      process.env.RULEBOOK_DASHBOARD_WORKER === '1' ||
      process.env.RULEBOOK_NO_HOT_RELOAD === '1' ||
      Boolean(flags['no-hot-reload']);
    if (!noHotReload) {
      await runHotReloadDashboardSupervisor({
        entryScript: fileURLToPath(import.meta.url),
        port,
        openBrowser: !flags['no-open'],
        initialTab,
        focusHub,
      });
      return;
    }
    const srv = await startDashboardServer({
      port,
      defaultCwd: process.cwd(),
      openBrowser: !flags['no-open'],
      initialTab,
      focusHub,
    });
    process.stdout.write(
      `${JSON.stringify({ ok: true, url: srv.url, port: srv.port, message: 'Rulebook Network Dashboard running (press Ctrl+C to stop).' }, null, 2)}\n`,
    );
    for (const sig of ['SIGINT', 'SIGTERM']) {
      process.once(sig, () => {
        void srv.close().finally(() => process.exit(0));
      });
    }
    return;
  }

  if (cmd === 'docs') {
    const sub = positionals[0];
    if (sub === 'list') {
      printJson({ ok: true, docs: listDocs({ provider: flags.provider }) }, true);
      return;
    }
    if (sub === 'read') {
      const doc = readDoc({ uri: flags.uri, provider: flags.provider, topic: flags.topic });
      if (!doc) throw new Error('Reference document not found');
      printJson({ ok: true, doc }, true);
      return;
    }
    if (sub === 'search') {
      const query = positionals.slice(1).join(' ');
      if (!query) throw new Error('Usage: rulebook docs search <query> [--provider <p>]');
      const limit = flags.limit ? Number.parseInt(String(flags.limit), 10) : 6;
      printJson({ ok: true, query, results: searchDocs(query, { provider: flags.provider, limit }) }, true);
      return;
    }
    if (sub === 'matrix') {
      const topic = positionals[1] || 'all';
      const result = getCrossProviderMatrix(topic);
      if (!result) throw new Error(`Unknown matrix topic "${topic}"`);
      printJson({ ok: true, ...result }, true);
      return;
    }
    throw new Error('Usage: rulebook docs <list|read|search|matrix>');
  }

  throw new Error(`Unknown command "${cmd}". Run "rulebook --help" for usage.`);
}

main().catch((err) => {
  printJson({ ok: false, error: err.message }, false);
});
