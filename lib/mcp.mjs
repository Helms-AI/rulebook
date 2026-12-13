/** @import * as M from './mcp-contracts.mjs' */
import {configText,configShape} from './config-decode.mjs';
import {validatePolicyDocument} from './policy.mjs';

// Zero-dependency stdio JSON-RPC 2.0 MCP server for rulebook.
// Exposes per-provider reference docs (tools + resources), project & global rule tools,
// unified status, and optional centralized hub repository tools.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { simulateRules, inspectImpact } from './analysis.mjs';
import {
  applySync,
  initRepo,
  planProjections,
  removeRule,
  upsertRule,
} from './compiler.mjs';
import {
  initGlobal,
  planGlobalProjections,
  removeGlobalRule,
  syncGlobal,
  upsertGlobalRule,
} from './global.mjs';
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
} from './hub.mjs';
import { auditGlobalRepo, auditRepo } from './auditor.mjs';
import {
  absorbHarnessChanges,
  adoptScope,
  listBackupSnapshots,
  restoreBackupSnapshot,
} from './adopt.mjs';
import { bootstrapRulebook } from './bootstrap.mjs';
import { evaluateLifecycleNudge } from './nudges.mjs';
import { ALL_OPTIMIZATION_DOMAINS, applyOptimizations, optimizeAll } from './optimizer.mjs';
import {
  MCP_APP_MIME,
  RULEBOOK_DASHBOARD_URI,
  buildRulebookDashboardSnapshot,
  formatDashboardSummaryText,
  loadDashboardHtml,
  startDashboardServer,
  watchRulebookDashboardChanges,
} from './dashboard.mjs';
import { recordWorkspace } from './registry.mjs';
import {
  evaluateCommandAgainstPolicies,
  evaluateNetworkAgainstPolicies,
  loadCanonicalPolicies,
  loadEffectivePolicies,
  parseStarlarkPolicy,
  removePolicy,
  upsertPolicy,
} from './policy.mjs';
import { migrateRepo } from './migrator.mjs';
import {
  MATRIX_TOPICS,
  VALID_PROVIDERS,
  getCrossProviderMatrix,
  listDocs,
  loadReferenceDocs,
  readDoc,
  searchDocs,
} from './docs.mjs';
import {
  PLUGIN_VERSION,
  globalRulesDir,
  loadCanonicalRules,
  loadCanonicalRulesFromDir,
  migrateConfig,
  normalizeRuleRelPath,
  resolveRepoRoot,
} from './config.mjs';
import { VALID_HARNESSES, VALID_MODES } from './frontmatter.mjs';

const LIB_DIR = fileURLToPath(new URL('.', import.meta.url));
const MAX_FRAME_BYTES = 2 * 1024 * 1024;
const PROTOCOL_VERSIONS = /** @type {const} */ (['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);

/**
 * SEP-1865 UI metadata for the dashboard resource. The studio draws its own Helms frame, so the
 * host adds no border. The CSP names the two Google Fonts origins that serve Geist, Geist Mono and
 * Space Grotesk; without them the host iframe blocks the fonts and the studio falls back to system type.
 * @typedef {{ prefersBorder: boolean, csp: { resourceDomains: string[] } }} DashboardUiMeta
 * @returns {{ ui: DashboardUiMeta }}
 */
/** @returns {M.ResourceMeta} */
function dashboardResourceMeta() {
  return {
    ui: {
      prefersBorder: false,
      csp: { resourceDomains: ['https://fonts.googleapis.com', 'https://fonts.gstatic.com'] },
    },
  };
}

class ArgumentError extends Error {}

/** @template {M.Schema} S @param {S} schema @param {unknown} args @returns {asserts args is M.Args<S>} */
function validateArgs(schema, args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new ArgumentError('Tool arguments must be an object');
  }
  const props = schema.properties;
  const required = schema.required ?? [];
  for (const key of required) {
    if (!Object.hasOwn(args,key) || Reflect.get(args,key) === undefined) {
      throw new ArgumentError(`Missing required argument "${key}"`);
    }
  }
  if (schema.additionalProperties === false) {
    for (const key of Object.keys(args)) {
      if (!Object.prototype.hasOwnProperty.call(props, key)) {
        throw new ArgumentError(`Unknown argument "${key}"`);
      }
    }
  }
  for (const [key, val] of Object.entries(args)) {
    if (val === undefined) throw new ArgumentError('Undefined argument '+key);
    const def = props[key];
    if (!def) continue;
    if (def.type === 'string') {
      if (typeof val !== 'string') throw new ArgumentError(`Argument "${key}" must be a string`);
      if (def.enum && !def.enum.includes(val)) {
        throw new ArgumentError(`Argument "${key}" must be one of: ${def.enum.join(', ')}`);
      }
    } else if (def.type === 'boolean') {
      if (typeof val !== 'boolean') throw new ArgumentError(`Argument "${key}" must be a boolean`);
    } else if (def.type === 'integer') {
      if (typeof val !== 'number' || !Number.isInteger(val)) {
        throw new ArgumentError(`Argument "${key}" must be an integer`);
      }
    } else if (def.type === 'array') {
      if (!Array.isArray(val)) throw new ArgumentError(`Argument "${key}" must be an array`);
      if(!def.items && val.length){
        const check=validatePolicyDocument({id:'argument',rules:val});
        if(!check.ok) throw new ArgumentError(check.errors.join('; '));
      }
      if (def.items?.type === 'string') {
        for (const item of val) {
          if (typeof item !== 'string') throw new ArgumentError(`Every item in "${key}" must be a string`);
          if (def.items.enum && !def.items.enum.includes(item)) {
            throw new ArgumentError(`Invalid item "${item}" in "${key}" (allowed: ${def.items.enum.join(', ')})`);
          }
        }
      }
    }
  }
}

/**
 * Capture the schema before erasing the individual command type for dispatch.
 * @template {M.Schema} S
 * @template {object} R
 * @param {M.Definition<S,R>} definition
 * @returns {M.Command}
 */
function command({handler,...info}) {
  return {...info,invoke(input){
    validateArgs(info.inputSchema,input);
    return handler(input);
  }};
}

/** @param {M.Target} args @param {string} defaultCwd @returns {string} */
function resolveTargetRepo(args, defaultCwd) {
  if (args.repo_path) return path.resolve(args.repo_path);
  return resolveRepoRoot(defaultCwd);
}

/** @template {object} T @param {T} payload @param {M.Hints} [options] @returns {T} */
function attachOptimizationHints(
  payload,
  { repoRoot = null, scope = 'auto', includeQuestions = false, domains = undefined, env = process.env } = {},
) {
  if (!payload || typeof payload !== 'object' || ('ok' in payload && payload.ok === false)) return payload;
  try {
    const nudge = evaluateLifecycleNudge({
      point: 'mcp-tool',
      repoRoot,
      env,
    });
    /** @type {import('./optimizers/contracts.mjs').Report['questions']} */
    let questions = [];
    if (includeQuestions && env['RULEBOOK_NO_OPTIMIZE_HINTS'] !== '1') {
      const opt = optimizeAll({
        domains: domains || ALL_OPTIMIZATION_DOMAINS,
        cwd: repoRoot || process.cwd(),
        scope,
        repoPath: repoRoot,
        env,
      });
      questions = opt.questions || [];
    }
    return {
      ...payload,
      ...(nudge.shouldNudge && nudge.hints.length > 0 ? { optimizationHints: nudge.hints } : {}),
      ...(questions.length > 0 ? { optimizationQuestions: questions } : {}),
    };
  } catch {
    // Never fail primary MCP operations on advisory nudge evaluation
  }
  return payload;
}

/** @param {string} [defaultCwd] @param {NodeJS.ProcessEnv} [env] @returns {M.Command[]} */
function buildToolDefinitions(defaultCwd = process.cwd(), env = process.env) {
  const lifecycleProperties = /** @type {const} */ ({
    owner: { type: 'string' }, rationale: { type: 'string' },
    status: { type: 'string', enum: ['active', 'deprecated'] },
    review_after: { type: 'string' }, expires_at: { type: 'string' },
    requires: { type: 'array', items: { type: 'string' } },
    conflicts_with: { type: 'array', items: { type: 'string' } },
    supersedes: { type: 'array', items: { type: 'string' } },
  });
  const repoPathProp = /** @type {const} */ ({
    type: 'string',
    description: 'Absolute or relative path to the target repository (defaults to current workspace root; ignored when scope is "global").',
  });
  const scopeProp = /** @type {const} */ ({
    type: 'string',
    enum: ['project', 'global'],
    description: 'Target scope: "project" (.rules/ in repo, default) or "global" (~/.config/rulebook/ across all projects).',
  });

  return [
    // --- Provider Reference Documentation Tools ---
    command({
      name: 'docs_list',
      description:
        'List bundled official provider reference docs for Claude Code, OpenAI Codex, and Google Antigravity (rules discovery, frontmatter, globs, budgets, execpolicy, plugins).',
      inputSchema: /** @type {const} */ ({
        type: 'object',
        additionalProperties: false,
        properties: {
          provider: {
            type: 'string',
            enum: VALID_PROVIDERS,
            description: 'Optional provider filter.',
          },
        },
      }),
      handler: (a) => ({ ok: true, docs: listDocs({ ...(a.provider === undefined ? {} : {provider: a.provider}) }) }),
    }),
    command({
      name: 'docs_read',
      description:
        'Read one bundled provider reference doc in full (including official source URLs) to ground cross-provider rule authoring and updates.',
      inputSchema: /** @type {const} */ ({
        type: 'object',
        additionalProperties: false,
        properties: {
          uri: {
            type: 'string',
            description: 'Resource URI such as "rulebook://docs/claude/modular-rules" or "rulebook://docs/index".',
          },
          provider: {
            type: 'string',
            enum: VALID_PROVIDERS,
            description: 'Provider folder ("claude", "codex", "antigravity", or "cross-provider").',
          },
          topic: {
            type: 'string',
            description: 'Topic filename stem (e.g. "modular-rules", "execpolicy-rules", "plugins", "index").',
          },
        },
      }),
      handler: (a) => {
        const doc = readDoc({ ...(a.uri === undefined ? {} : {uri: a.uri}), ...(a.provider === undefined ? {} : {provider: a.provider}), ...(a.topic === undefined ? {} : {topic: a.topic}) });
        if (!doc) throw new Error('Reference document not found. Call docs_list to see available URIs and topics.');
        return { ok: true, doc };
      },
    }),
    command({
      name: 'docs_search',
      description:
        'Search across all bundled Claude Code, Codex, and Antigravity rules and plugin documentation by keyword or tag.',
      inputSchema: /** @type {const} */ ({
        type: 'object',
        additionalProperties: false,
        required: ['query'],
        properties: {
          query: {
            type: 'string',
            description: 'Search keywords (e.g. "brace expansion", "32 KiB", "execpolicy", "CLAUDE.local.md", "trigger").',
          },
          provider: { type: 'string', enum: VALID_PROVIDERS, description: 'Optional provider scope.' },
          limit: { type: 'integer', description: 'Maximum results to return (default 6, max 20).' },
        },
      }),
      handler: (a) => ({
        ok: true,
        query: a.query,
        results: searchDocs(a.query, { ...(a.provider === undefined ? {} : {provider: a.provider}), limit: a.limit ?? 6 }),
      }),
    }),
    command({
      name: 'docs_matrix',
      description:
        'Return targeted cross-provider authoring guidance and per-harness constraints for a rule mode or concern (including "global" and "hub") before creating or updating a rule.',
      inputSchema: /** @type {const} */ ({
        type: 'object',
        additionalProperties: false,
        properties: {
          topic: {
            type: 'string',
            enum: [...MATRIX_TOPICS, 'all'],
            description: 'Rule mode or cross-provider topic (defaults to "all").',
          },
        },
      }),
      handler: (a) => {
        const result = getCrossProviderMatrix(a.topic ?? 'all');
        if (!result) throw new Error(`Unknown matrix topic "${a.topic}". Valid topics: ${MATRIX_TOPICS.join(', ')}`);
        return { ok: true, ...result };
      },
    }),

    // --- Status & Canonical Rule Management Tools (Project & Global Scopes) ---
    command({
      name: 'rules_status',
      description:
        'Inspect unified rulebook state: whether project (.rules/config.json) and global (~/.config/rulebook/config.json) scopes are initialized, in sync, and subscribed to any registered centralized hub.',
      inputSchema: /** @type {const} */ ({
        type: 'object',
        additionalProperties: false,
        properties: {
          repo_path: repoPathProp,
        },
      }),
      handler: (a) => {
        const repoRoot = resolveTargetRepo(a, defaultCwd);
        return attachOptimizationHints(getRulebookStatus(repoRoot, env), { repoRoot, env });
      },
    }),
    command({
      name: 'rules_init',
      description:
        'Initialize canonical rules at project scope (.rules/) or global scope (~/.config/rulebook/) and generate cross-harness projections.',
      inputSchema: /** @type {const} */ ({
        type: 'object',
        additionalProperties: false,
        properties: {
          scope: scopeProp,
          repo_path: repoPathProp,
          harnesses: {
            type: 'array',
            items: { type: 'string', enum: VALID_HARNESSES },
            description: 'Enabled harnesses (defaults to ["claude", "codex", "antigravity"]).',
          },
          agents_md_mode: {
            type: 'string',
            enum: ['generated', 'managed-section'],
            description: 'Ownership mode for root instruction files ("generated" default for project; "managed-section" default for global).',
          },
          claude_on_demand: { type: 'string', enum: ['skill', 'index-only'] },
          claude_manual: { type: 'string', enum: ['skill', 'index-only'] },
          codex_index: { type: 'boolean' },
          embed_sync: {
            type: 'boolean',
            description: 'Project scope only: write a standalone zero-dep .rules/sync.mjs into the repo for CI or plugin-less teammates.',
          },
          force: { type: 'boolean' },
          dry_run: { type: 'boolean' },
        },
      }),
      handler: (a) => {
        if ((a.scope ?? 'project') === 'global') {
          return initGlobal({
            ...(a.harnesses === undefined ? {} : {harnesses: a.harnesses}),
            ...(a.agents_md_mode === undefined ? {} : {rootFileMode: a.agents_md_mode}),
            ...(a.claude_on_demand === undefined ? {} : {claudeOnDemand: a.claude_on_demand}),
            ...(a.claude_manual === undefined ? {} : {claudeManual: a.claude_manual}),
            ...(a.codex_index === undefined ? {} : {codexIndex: a.codex_index}),
            force: Boolean(a.force),
            dryRun: Boolean(a.dry_run),
            env,
          });
        }
        const repoRoot = resolveTargetRepo(a, defaultCwd);
        const res = initRepo(repoRoot, {
          ...(a.harnesses === undefined ? {} : {harnesses: a.harnesses}),
          ...(a.agents_md_mode === undefined ? {} : {agentsMdMode: a.agents_md_mode}),
          ...(a.claude_on_demand === undefined ? {} : {claudeOnDemand: a.claude_on_demand}),
          ...(a.claude_manual === undefined ? {} : {claudeManual: a.claude_manual}),
          ...(a.codex_index === undefined ? {} : {codexIndex: a.codex_index}),
          embedSync: Boolean(a.embed_sync),
          force: Boolean(a.force),
          dryRun: Boolean(a.dry_run),
          libDir: LIB_DIR,
        });
        if (res.ok && !a.dry_run) recordWorkspace(repoRoot, { env });
        return res;
      },
    }),
    command({
      name: 'rules_list',
      description:
        'List all canonical rules in project (.rules/) or global (~/.config/rulebook/rules/) scope with mode, paths, description, overrides, metrics, and projected files.',
      inputSchema: /** @type {const} */ ({
        type: 'object',
        additionalProperties: false,
        properties: {
          scope: scopeProp,
          repo_path: repoPathProp,
        },
      }),
      handler: (a) => {
        if ((a.scope ?? 'project') === 'global') {
          const plan = planGlobalProjections(env);
          return {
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
              overrides: r.frontmatter.overrides ?? null,
              harnesses: r.frontmatter.harnesses ?? plan.config.global.harnesses,
              priority: r.frontmatter.priority ?? 50,
              bytes: r.bytes,
              lines: r.lines,
              projections: plan.ruleProjections.get(r.relPath) ?? [],
              parseErrors: r.parseErrors,
            })),
          };
        }
        const repoRoot = resolveTargetRepo(a, defaultCwd);
        const plan = planProjections(repoRoot);
        return {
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
            overrides: r.frontmatter.overrides ?? null,
            harnesses: r.frontmatter.harnesses ?? plan.config.harnesses,
            priority: r.frontmatter.priority ?? 50,
            bytes: r.bytes,
            lines: r.lines,
            projections: plan.ruleProjections.get(r.relPath) ?? [],
            parseErrors: r.parseErrors,
          })),
        };
      },
    }),
    command({
      name: 'rules_read',
      description:
        'Read one canonical rule (project or global scope) along with parsed metadata and exact compiled projection previews.',
      inputSchema: /** @type {const} */ ({
        type: 'object',
        additionalProperties: false,
        required: ['name'],
        properties: {
          scope: scopeProp,
          repo_path: repoPathProp,
          name: {
            type: 'string',
            description: 'Rule name or relative path (e.g. "api", "frontend/react.md", or "hub/personal/global/core.md").',
          },
        },
      }),
      handler: (a) => {
        const relPath = normalizeRuleRelPath(a.name);
        if ((a.scope ?? 'project') === 'global') {
          const rulesRoot = globalRulesDir(env);
          const rule = loadCanonicalRulesFromDir(rulesRoot, rulesRoot).find((r) => r.relPath === relPath);
          if (!rule) throw new Error(`Global rule "${relPath}" not found`);
          const plan = planGlobalProjections(env);
          const projPaths = plan.ruleProjections.get(relPath) ?? [];
          /** @type {Record<string,string>} */
          const previews = {};
          for (const p of projPaths) {
            const projection=plan.projections.get(p);
            if(projection) previews[p]=projection.content;
          }
          return { ok: true, scope: 'global', rule: { ...rule, projections: projPaths }, previews };
        }
        const repoRoot = resolveTargetRepo(a, defaultCwd);
        const rule = loadCanonicalRules(repoRoot).find((r) => r.relPath === relPath);
        if (!rule) throw new Error(`Canonical rule ".rules/${relPath}" not found`);
        const plan = planProjections(repoRoot);
        const projPaths = plan.ruleProjections.get(relPath) ?? [];
        /** @type {Record<string,string>} */
        const previews = {};
        for (const p of projPaths) {
          const projection=plan.projections.get(p);
          if(projection) previews[p]=projection.content;
        }
        return {
          ok: true,
          scope: 'project',
          repoRoot,
          rule: {
            relPath: rule.relPath,
            sourcePath: rule.sourcePath,
            slug: rule.slug,
            fromHub: rule.fromHub,
            frontmatter: rule.frontmatter,
            body: rule.body,
            bytes: rule.bytes,
            lines: rule.lines,
            projections: projPaths,
          },
          previews,
        };
      },
    }),
    command({
      name: 'rules_upsert',
      description:
        'Create or update a canonical rule (project or global scope) with validated frontmatter, optional hub rule override, automatic sync, and budget/lint diagnostics.',
      inputSchema: /** @type {const} */ ({
        type: 'object',
        additionalProperties: false,
        required: ['name', 'mode', 'body'],
        properties: {
          scope: scopeProp,
          repo_path: repoPathProp,
          name: { type: 'string', description: 'Rule name or subdirectory path (e.g. "api", "frontend/react").' },
          mode: { type: 'string', enum: VALID_MODES },
          description: { type: 'string' },
          paths: { type: 'array', items: { type: 'string' } },
          harnesses: { type: 'array', items: { type: 'string', enum: VALID_HARNESSES } },
          priority: { type: 'integer' },
          ...lifecycleProperties,
          id: { type: 'string' },
          overrides: {
            type: 'string',
            description: 'Optional pulled hub rule path (e.g. "hub/personal/stacks/node-esm.md") that this local rule overrides.',
          },
          locked: {
            type: 'boolean',
            description: 'Optional boolean marking a rule locked (used mainly in hub rules).',
          },
          body: { type: 'string' },
          sync: { type: 'boolean' },
          force: { type: 'boolean' },
        },
      }),
      handler: (a) => {
        if ((a.scope ?? 'project') === 'global') {
          const result = upsertGlobalRule({
            name: a.name,
            mode: a.mode,
            ...(a.description === undefined ? {} : {description: a.description}),
            ...(a.paths === undefined ? {} : {paths: a.paths}),
            ...(a.harnesses === undefined ? {} : {harnesses: a.harnesses}),
            ...(a.priority === undefined ? {} : {priority: a.priority}), lifecycle: a,
            ...(a.id === undefined ? {} : {id: a.id}),
            ...(a.overrides === undefined ? {} : {overrides: a.overrides}),
            ...(a.locked === undefined ? {} : {locked: a.locked}),
            body: a.body,
            sync: a.sync ?? true,
            force: Boolean(a.force),
            env,
          });
          if (!result.ok) return { ...result, guidance: getCrossProviderMatrix(a.mode) };
          const audit = auditGlobalRepo(env);
          return attachOptimizationHints(
            { ...result, budgets: audit.budgets, auditFindings: audit.findings },
            { scope: 'global', includeQuestions: true, domains: ['rules', 'policies'], env },
          );
        }
        const repoRoot = resolveTargetRepo(a, defaultCwd);
        const result = upsertRule(repoRoot, {
          name: a.name,
          mode: a.mode,
          ...(a.description === undefined ? {} : {description: a.description}),
          ...(a.paths === undefined ? {} : {paths: a.paths}),
          ...(a.harnesses === undefined ? {} : {harnesses: a.harnesses}),
          ...(a.priority === undefined ? {} : {priority: a.priority}), lifecycle: a,
          ...(a.id === undefined ? {} : {id: a.id}),
          ...(a.overrides === undefined ? {} : {overrides: a.overrides}),
          ...(a.locked === undefined ? {} : {locked: a.locked}),
          body: a.body,
          sync: a.sync ?? true,
          force: Boolean(a.force),
        });
        if (!result.ok) return { ...result, guidance: getCrossProviderMatrix(a.mode) };
        recordWorkspace(repoRoot, { env });
        const audit = auditRepo(repoRoot, { env });
        return attachOptimizationHints(
          { ...result, budgets: audit.budgets, auditFindings: audit.findings },
          { repoRoot, scope: 'auto', includeQuestions: true, domains: ['rules', 'policies'], env },
        );
      },
    }),
    command({
      name: 'rules_remove',
      description: 'Delete a canonical rule (project or global scope) and prune its generated harness projections.',
      inputSchema: /** @type {const} */ ({
        type: 'object',
        additionalProperties: false,
        required: ['name'],
        properties: {
          scope: scopeProp,
          repo_path: repoPathProp,
          name: { type: 'string' },
          sync: { type: 'boolean' },
        },
      }),
      handler: (a) => {
        if ((a.scope ?? 'project') === 'global') {
          return removeGlobalRule(a.name, { sync: a.sync ?? true, env });
        }
        return removeRule(resolveTargetRepo(a, defaultCwd), a.name, { sync: a.sync ?? true });
      },
    }),
    command({
      name: 'rules_sync',
      description:
        'Compile canonical rules into harness projections for project or global scope (or verify zero drift with check: true).',
      inputSchema: /** @type {const} */ ({
        type: 'object',
        additionalProperties: false,
        properties: {
          scope: scopeProp,
          repo_path: repoPathProp,
          check: { type: 'boolean' },
          force: { type: 'boolean' },
        },
      }),
      handler: (a) => {
        if ((a.scope ?? 'project') === 'global') {
          return attachOptimizationHints(
            syncGlobal({ check: Boolean(a.check), force: Boolean(a.force), env }),
            { env },
          );
        }
        const repoRoot = resolveTargetRepo(a, defaultCwd);
        const res = applySync(repoRoot, { check: Boolean(a.check), force: Boolean(a.force) });
        if (res.ok && !a.check) recordWorkspace(repoRoot, { env });
        return attachOptimizationHints(res, { repoRoot, env });
      },
    }),
    command({
      name: 'rules_audit',
      description:
        'Run deterministic cross-harness validation (budgets, frontmatter, globs, brace limits, drift, hub freshness, CLAUDE.local.md traps, stray .codex/rules/*.md, symlinks) for project or global scope.',
      inputSchema: /** @type {const} */ ({
        type: 'object',
        additionalProperties: false,
        properties: {
          scope: scopeProp,
          repo_path: repoPathProp,
        },
      }),
      handler: (a) => {
        if ((a.scope ?? 'project') === 'global') return auditGlobalRepo(env);
        return auditRepo(resolveTargetRepo(a, defaultCwd), { env });
      },
    }),
    command({
      name: 'rules_simulate',
      description: 'Estimate applicability for a harness, paths, task description, and explicitly requested rule IDs. Topic matches are candidates.',
      inputSchema: /** @type {const} */ ({
        type: 'object', additionalProperties: false, required: ['harness'],
        properties: {
          repo_path: repoPathProp, scope: scopeProp, harness: { type: 'string', enum: VALID_HARNESSES },
          files: { type: 'array', items: { type: 'string' } }, task: { type: 'string' },
          requested: { type: 'array', items: { type: 'string' } },
        },
      }),
      handler: (a) => simulateRules(a.scope === 'global' ? null : resolveTargetRepo(a, defaultCwd), {
        harness: a.harness, files: a.files ?? [], task: a.task ?? '', requested: a.requested ?? [],
      }, env),
    }),
    command({
      name: 'rules_impact',
      description: 'List local consumers of a hub rule across registered workspaces and global scope, with overrides and projected destinations.',
      inputSchema: /** @type {const} */ ({
        type: 'object', additionalProperties: false, required: ['hub'],
        properties: { repo_path: repoPathProp, hub: { type: 'string' }, rule: { type: 'string' } },
      }),
      handler: (a) => inspectImpact(resolveTargetRepo(a, defaultCwd), { hub: a.hub, ...(a.rule === undefined ? {} : {rule: a.rule}) }, env),
    }),
    command({
      name: 'rules_explain',
      description:
        'Inspect effective rules, resolved multi-hub inheritance DAG and layer order, override provenance chain, policy lock violations, and per-origin budget breakdown for project or global scope.',
      inputSchema: /** @type {const} */ ({
        type: 'object',
        additionalProperties: false,
        properties: {
          scope: scopeProp,
          repo_path: repoPathProp,
          rule: {
            type: 'string',
            description: 'Optional substring filter matching rule relPath, id, slug, or originating hub name.',
          },
        },
      }),
      handler: (a) =>
        explainRules({
          repoRoot: (a.scope ?? 'project') === 'global' ? null : resolveTargetRepo(a, defaultCwd),
          scope: a.scope ?? 'project',
          ruleFilter: a.rule ?? null,
          env,
        }),
    }),
    command({
      name: 'rules_migrate_config',
      description:
        'Migrate legacy rulebook v1/v2 config (.rules/config.json or ~/.config/rulebook/config.json), .rules/local.json, and hub-lock.json to config v3 ("hubs: [...]") and lockfile v2. Defaults to dry_run: true.',
      inputSchema: /** @type {const} */ ({
        type: 'object',
        additionalProperties: false,
        properties: {
          scope: scopeProp,
          repo_path: repoPathProp,
          dry_run: { type: 'boolean', description: 'Preview migration changes without writing files (default true).' },
        },
      }),
      handler: (a) =>
        migrateConfig({
          repoRoot: (a.scope ?? 'project') === 'global' ? null : resolveTargetRepo(a, defaultCwd),
          scope: a.scope ?? 'project',
          dryRun: a.dry_run ?? true,
          env,
        }),
    }),
    command({
      name: 'rules_migrate',
      description:
        'Discover existing AGENTS.md, CLAUDE.md, GEMINI.md, .claude/rules/, .agents/rules/, and .cursor/rules/ files and preview (dry_run: true) or import them into canonical .rules/ (preserving .codex/rules/*.rules untouched).',
      inputSchema: /** @type {const} */ ({
        type: 'object',
        additionalProperties: false,
        properties: {
          repo_path: repoPathProp,
          dry_run: { type: 'boolean' },
          harnesses: { type: 'array', items: { type: 'string', enum: VALID_HARNESSES } },
          remove_legacy: { type: 'boolean' },
        },
      }),
      handler: (a) =>
        migrateRepo(resolveTargetRepo(a, defaultCwd), {
          dryRun: a.dry_run ?? true,
          ...(a.harnesses === undefined ? {} : {harnesses: a.harnesses}),
          removeLegacy: Boolean(a.remove_legacy),
        }),
    }),

    // --- Centralized Hub Repository Tools (Optional Advanced Management) ---
    command({
      name: 'hub_init',
      description:
        'Initialize a centralized team or single-user personal rulebook hub repository (scaffolds rulebook-hub.json v2, rules/, policies/, packs/, README.md, auto-commits locally, and registers in ~/.config/rulebook/config.json). Pass from_global: true to export and link your personal ~/.config/rulebook/{rules,policies} locally or directly to a cloneless remote (github:owner/repo, gist:<id>, ssh://..., gdrive:<id>, s3://..., r2://...).',
      inputSchema: /** @type {const} */ ({
        type: 'object',
        additionalProperties: false,
        properties: {
          hub_path: { type: 'string', description: 'Local directory of the hub repository (optional when from_global is true and a streamable remote is provided).' },
          name: { type: 'string', description: 'Logical hub name (defaults to directory or remote name).' },
          description: { type: 'string' },
          remote: { type: 'string', description: 'Optional remote URI (github:owner/repo, gist:<id>, gitlab:ns/repo, ssh://..., gdrive:<id>, s3://..., r2://..., https://...).' },
          transport: { type: 'string', enum: ['auto', 'stream', 'github', 'gist', 'gitlab', 'ssh', 'gdrive', 's3', 'r2', 'https', 'git', 'local'] },
          default_branch: { type: 'string', description: 'Default git branch name (default "main").' },
          extends: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional parent hub names (or "parent:pack1,pack2" shorthand) that this hub inherits from.',
          },
          required_packs: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional pack names always pulled whenever this hub is subscribed or extended.',
          },
          from_global: {
            type: 'boolean',
            description: 'Export local personal rules & policies from ~/.config/rulebook/ into this hub and link global.hubs[] (default false).',
          },
          pack: { type: 'string', description: 'Pack name when from_global is true (default "personal").' },
          include_policies: { type: 'boolean', description: 'Include global policies/*.json when from_global is true (default true).' },
          policy_ids: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional subset of global policy IDs to export when from_global is true.',
          },
          link_global: { type: 'boolean', description: 'Subscribe global scope to this personal hub when from_global is true (default true).' },
          dry_run: { type: 'boolean', description: 'Preview personal global export without writing files.' },
          git_init: { type: 'boolean', description: 'Run git init if not already a git repo (default true).' },
          commit: { type: 'boolean', description: 'Auto-commit scaffolded hub files locally (default true).' },
          register: { type: 'boolean', description: 'Register hub in ~/.config/rulebook/config.json (default true).' },
          set_default: { type: 'boolean', description: 'Set as defaultHub in global config (default true if first hub).' },
        },
      }),
      handler: (a) => {
        if (a.from_global) {
          if (!a.hub_path && !a.remote) {
            throw new Error('hub_init(from_global: true) requires either "hub_path" or a streamable "remote" URI');
          }
          return exportGlobalToHub(a.hub_path ?? null, {
            ...(a.name === undefined ? {} : {name: a.name}),
            ...(a.description === undefined ? {} : {description: a.description}),
            ...(a.remote === undefined ? {} : {remote: a.remote}),
            transport: a.transport ?? null,
            defaultBranch: a.default_branch ?? 'main',
            pack: a.pack ?? 'personal',
            includePolicies: a.include_policies ?? true,
            policyIds: a.policy_ids ?? null,
            linkGlobal: a.link_global ?? true,
            commit: a.commit ?? true,
            dryRun: Boolean(a.dry_run),
            env,
          });
        }
        if (!a.hub_path) throw new Error('Missing required argument "hub_path"');
        return initHub(a.hub_path, {
          ...(a.name === undefined ? {} : {name: a.name}),
          ...(a.description === undefined ? {} : {description: a.description}),
          ...(a.remote === undefined ? {} : {remote: a.remote}),
          defaultBranch: a.default_branch ?? 'main',
          extendsHubs: a.extends ?? [],
          requiredPacks: a.required_packs ?? [],
          gitInit: a.git_init ?? true,
          commit: a.commit ?? true,
          register: a.register ?? true,
          setDefault: Boolean(a.set_default),
          env,
        });
      },
    }),
    command({
      name: 'hub_extend',
      description:
        'Configure hub-to-hub inheritance (`extends`) and/or `requiredPacks` in a hub repository\'s rulebook-hub.json, refresh hub README.md, and auto-commit locally by default.',
      inputSchema: /** @type {const} */ ({
        type: 'object',
        additionalProperties: false,
        properties: {
          action: {
            type: 'string',
            enum: ['add', 'remove', 'set-required-packs'],
            description: 'Action to perform (default "add").',
          },
          hub_name: { type: 'string', description: 'Target child hub name (registered in global config).' },
          hub_path: { type: 'string', description: 'Optional explicit local path to the child hub.' },
          repo_path: repoPathProp,
          parent_name: { type: 'string', description: 'Parent hub logical name to extend or remove.' },
          parent_remote: { type: 'string', description: 'Optional parent hub git remote URL for transitive auto-resolution.' },
          parent_path: { type: 'string', description: 'Optional relative path to parent hub.' },
          parent_ref: { type: 'string', description: 'Optional git branch/tag/SHA pin for parent hub.' },
          packs: { type: 'array', items: { type: 'string' }, description: 'Packs to inherit from parent (omit to inherit parent defaultPacks).' },
          include: { type: 'array', items: { type: 'string' } },
          exclude: { type: 'array', items: { type: 'string' } },
          required_packs: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional requiredPacks list on the target hub (always pulled whenever this hub is used).',
          },
          commit: { type: 'boolean', description: 'Auto-commit changed hub files locally (default true).' },
          commit_message: { type: 'string' },
        },
      }),
      handler: (a) => {
        const resolved = resolveHub({
          repoRoot: resolveTargetRepo(a, defaultCwd),
          ...(a.hub_name === undefined ? {} : {hubName: a.hub_name}),
          ...(a.hub_path === undefined ? {} : {hubPath: a.hub_path}),
          env,
        });
        if (!resolved.ok) return resolved;
        return configureHubInheritance(resolved.dir, {
          action: a.action ?? 'add',
          parentName: a.parent_name ?? null,
          remote: a.parent_remote ?? null,
          parentPath: a.parent_path ?? null,
          ref: a.parent_ref ?? null,
          ...(a.packs === undefined ? {} : {packs: a.packs}),
          ...(a.include === undefined ? {} : {include: a.include}),
          ...(a.exclude === undefined ? {} : {exclude: a.exclude}),
          ...(a.required_packs === undefined ? {} : {requiredPacks: a.required_packs}),
          commit: a.commit ?? true,
          commitMessage: a.commit_message ?? null,
          env,
        });
      },
    }),
    command({
      name: 'hub_register',
      description:
        'List, register, unregister, or inspect supported cloneless streaming transports ("transports") for centralized rulebook hubs in ~/.config/rulebook/config.json (supports GitHub, Gist, GitLab, SSH, Google Drive, S3, Cloudflare R2, HTTPS, and local paths).',
      inputSchema: /** @type {const} */ ({
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['list', 'register', 'unregister', 'transports'], description: 'Default "list".' },
          name: { type: 'string', description: 'Logical hub name.' },
          hub_path: { type: 'string', description: 'Local path to an existing hub checkout.' },
          remote: { type: 'string', description: 'Remote hub locator (github:owner/repo, gist:<id>, gitlab:ns/repo, ssh://..., gdrive:<id>, s3://..., r2://..., https://...).' },
          transport: { type: 'string', enum: ['auto', 'stream', 'github', 'gist', 'gitlab', 'ssh', 'gdrive', 's3', 'r2', 'https', 'git', 'local'] },
          default_branch: { type: 'string' },
          set_default: { type: 'boolean' },
        },
      }),
      handler: (a) => {
        const action = a.action ?? 'list';
        if (action === 'transports') return { ok: true, transports: listSupportedTransports() };
        if (action === 'list') return listHubs(env);
        if (action === 'unregister') {
          if (!a.name) throw new Error('Argument "name" is required for unregister');
          return unregisterHub(a.name, { env });
        }
        return registerHub({
          ...(a.name === undefined ? {} : {name: a.name}),
          ...(a.hub_path === undefined ? {} : {hubPath: a.hub_path}),
          ...(a.remote === undefined ? {} : {remote: a.remote}),
          transport: a.transport ?? null,
          defaultBranch: a.default_branch ?? 'main',
          setDefault: Boolean(a.set_default),
          env,
        });
      },
    }),
    command({
      name: 'hub_browse',
      description:
        'Browse a centralized rulebook hub (streaming directly in memory without cloning for GitHub, Gist, GitLab, SSH, Google Drive, S3/R2, or HTTPS remotes): list packs and rules ("catalog"), search rules by keyword ("search"), or read one hub rule in full ("read").',
      inputSchema: /** @type {const} */ ({
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['catalog', 'search', 'read'], description: 'Default "catalog".' },
          hub_name: { type: 'string', description: 'Registered hub name (defaults to project hub or defaultHub).' },
          hub_path: { type: 'string', description: 'Optional explicit local hub path.' },
          hub_remote: { type: 'string', description: 'Optional remote URI (github:owner/repo, gist:<id>, gitlab:ns/repo, ssh://..., gdrive:<id>, s3://..., r2://..., https://...).' },
          transport: { type: 'string', enum: ['auto', 'stream', 'github', 'gist', 'gitlab', 'ssh', 'gdrive', 's3', 'r2', 'https', 'git', 'local'] },
          ref: { type: 'string', description: 'Optional branch, tag, commit SHA, or revision.' },
          repo_path: repoPathProp,
          query: { type: 'string', description: 'Search query when action is "search".' },
          rule_path: { type: 'string', description: 'Rule path inside hub (e.g. "stacks/node-esm.md") when action is "read".' },
          fetch: { type: 'boolean', description: 'Refresh remote ETag/commit when resolving a streamed or cached remote hub.' },
        },
      }),
      handler: (a) => {
        const resolved = resolveHub({
          repoRoot: resolveTargetRepo(a, defaultCwd),
          ...(a.hub_name === undefined ? {} : {hubName: a.hub_name}),
          ...(a.hub_path === undefined ? {} : {hubPath: a.hub_path}),
          ...(a.hub_remote === undefined ? {} : {hubRemote: a.hub_remote}),
          transport: a.transport ?? null,
          ref: a.ref ?? null,
          fetch: Boolean(a.fetch),
          env,
        });
        if (!resolved.ok) return resolved;
        const action = a.action ?? 'catalog';
        if (action === 'read') {
          if (!a.rule_path) throw new Error('Argument "rule_path" is required when action is "read"');
          return readHubRule(resolved.dir, a.rule_path, { env });
        }
        if (action === 'search') {
          if (!a.query) throw new Error('Argument "query" is required when action is "search"');
          return searchHubRules(resolved.dir, a.query, { env });
        }
        return listHubCatalog(resolved.dir, { includeInherited: true, fetch: Boolean(a.fetch), env });
      },
    }),
    command({
      name: 'hub_store',
      description:
        'Store a canonical rule OR an executable security policy (via policy_id / from_policy_id) into a centralized team or personal rulebook hub, with optional locked: true policy lock, cross-hub overrides, pack assignment, README refresh, and local auto-commit.',
      inputSchema: /** @type {const} */ ({
        type: 'object',
        additionalProperties: false,
        properties: {
          hub_name: { type: 'string', description: 'Registered hub name (defaults to first project hub or defaultHub).' },
          hub_path: { type: 'string', description: 'Optional explicit local hub path.' },
          hub_remote: { type: 'string', description: 'Optional cloneless remote URI (github:owner/repo, gist:<id>, gitlab:ns/repo, ssh://..., gdrive:<id>, s3://..., r2://...).' },
          transport: { type: 'string', enum: ['auto', 'stream', 'github', 'gist', 'gitlab', 'ssh', 'gdrive', 's3', 'r2', 'https', 'git', 'local'] },
          repo_path: repoPathProp,
          from_repo_rule: {
            type: 'string',
            description: 'Optional existing rule in current project .rules/ to promote into the hub.',
          },
          policy_id: {
            type: 'string',
            description: 'When storing an executable security policy in policies/<policy_id>.json instead of a Markdown rule.',
          },
          from_policy_id: {
            type: 'string',
            description: 'Optional existing policy ID in project or global scope to promote into the hub.',
          },
          from_scope: {
            type: 'string',
            enum: ['project', 'global'],
            description: 'Source scope when promoting via from_policy_id (default "project").',
          },
          policy_rules: {
            type: 'array',
            description: 'Executable policy rules (command | network | host_executable) when storing a policy.',
          },
          name: {
            type: 'string',
            description: 'Destination path inside hub rules/ (e.g. "stacks/postgres.md"; defaults to from_repo_rule when promoting).',
          },
          mode: { type: 'string', enum: VALID_MODES },
          description: { type: 'string' },
          paths: { type: 'array', items: { type: 'string' } },
          harnesses: { type: 'array', items: { type: 'string', enum: VALID_HARNESSES } },
          priority: { type: 'integer' },
          ...lifecycleProperties,
          id: { type: 'string' },
          overrides: {
            type: 'string',
            description: 'Optional parent hub rule to override (e.g. "org-base/global/testing.md").',
          },
          locked: {
            type: 'boolean',
            description: 'Mark rule as policy-locked (blocks downstream child hubs and repos from excluding or overriding it).',
          },
          body: { type: 'string' },
          pack: { type: 'string', description: 'Optional pack name in packs/<pack>.json to include this rule in.' },
          pack_description: { type: 'string' },
          pack_extends: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional extends list for the pack (supports intra-hub packs and cross-hub "<parent-hub>:<pack>").',
          },
          link_local: {
            type: 'boolean',
            description: 'When promoting from_repo_rule, replace the local copy with a hub subscription and pull immediately.',
          },
          commit: { type: 'boolean', description: 'Auto-commit changed hub files locally (default true; never auto-pushes).' },
          commit_message: { type: 'string' },
          dry_run: { type: 'boolean' },
        },
      }),
      handler: (a) => {
        const repoRoot = resolveTargetRepo(a, defaultCwd);
        const resolved = resolveHub({
          repoRoot,
          ...(a.hub_name === undefined ? {} : {hubName: a.hub_name}),
          ...(a.hub_path === undefined ? {} : {hubPath: a.hub_path}),
          ...(a.hub_remote === undefined ? {} : {hubRemote: a.hub_remote}),
          transport: a.transport ?? null,
          env,
        });
        if (!resolved.ok) return resolved;
        if (a.policy_id || a.from_policy_id) {
          return storeHubPolicy(resolved.dir, {
            ...(a.policy_id === undefined ? {} : {id: a.policy_id}),
            description: a.description ?? '',
            ...(a.locked === undefined ? {} : {locked: a.locked}),
            harnesses: a.harnesses ?? null,
            rules: a.policy_rules ?? [],
            pack: a.pack ?? null,
            packDescription: a.pack_description ?? '',
            packExtends: a.pack_extends ?? null,
            fromScope: a.from_scope ?? 'project',
            fromRepoRoot: repoRoot,
            fromPolicyId: a.from_policy_id ?? null,
            linkLocal: Boolean(a.link_local),
            commit: a.commit ?? true,
            commitMessage: a.commit_message ?? null,
            dryRun: Boolean(a.dry_run),
            env,
          });
        }
        return storeHubRule(resolved.dir, {
          ...(a.name === undefined ? {} : {name: a.name}),
          ...(a.mode === undefined ? {} : {mode: a.mode}),
          ...(a.description === undefined ? {} : {description: a.description}),
          ...(a.paths === undefined ? {} : {paths: a.paths}),
          ...(a.harnesses === undefined ? {} : {harnesses: a.harnesses}),
          ...(a.priority === undefined ? {} : {priority: a.priority}), lifecycle: a,
          ...(a.id === undefined ? {} : {id: a.id}),
          ...(a.overrides === undefined ? {} : {overrides: a.overrides}),
          ...(a.locked === undefined ? {} : {locked: a.locked}),
          ...(a.body === undefined ? {} : {body: a.body}),
          pack: a.pack ?? null,
          packDescription: a.pack_description ?? '',
          packExtends: a.pack_extends ?? null,
          fromRepoRoot: a.from_repo_rule ? repoRoot : null,
          fromRepoRule: a.from_repo_rule ?? null,
          linkLocal: Boolean(a.link_local),
          commit: a.commit ?? true,
          commitMessage: a.commit_message ?? null,
          dryRun: Boolean(a.dry_run),
          env,
        });
      },
    }),
    command({
      name: 'hub_subscribe',
      description:
        'Manage 1-to-many centralized hub subscriptions for project (.rules/config.json v3) or global (~/.config/rulebook/config.json v3) scope. Upserts by hub name by default ("subscribe"), or supports "unsubscribe" and "reorder", then immediately pulls & syncs.',
      inputSchema: /** @type {const} */ ({
        type: 'object',
        additionalProperties: false,
        properties: {
          action: {
            type: 'string',
            enum: ['subscribe', 'unsubscribe', 'reorder'],
            description: 'Subscription action (default "subscribe" upserts by hub name).',
          },
          scope: scopeProp,
          repo_path: repoPathProp,
          hub_name: { type: 'string' },
          hub_path: { type: 'string' },
          hub_remote: { type: 'string' },
          transport: { type: 'string', enum: ['auto', 'stream', 'github', 'gist', 'gitlab', 'ssh', 'gdrive', 's3', 'r2', 'https', 'git', 'local'] },
          ref: { type: 'string' },
          packs: { type: 'array', items: { type: 'string' } },
          include: { type: 'array', items: { type: 'string' } },
          exclude: { type: 'array', items: { type: 'string' } },
          replace: { type: 'boolean', description: 'Replace the entire hubs[] list instead of upserting (default false).' },
          before: { type: 'string', description: 'Insert/move this hub immediately before the named hub in hubs[].' },
          after: { type: 'string', description: 'Insert/move this hub immediately after the named hub in hubs[].' },
          position: { type: 'integer', description: '0-based index in hubs[] when inserting/moving.' },
          order: {
            type: 'array',
            items: { type: 'string' },
            description: 'Complete ordered list of subscribed hub names when action is "reorder".',
          },
          pull: { type: 'boolean', description: 'Immediately pull rules and sync projections (default true).' },
          force: { type: 'boolean' },
          fetch: { type: 'boolean' },
        },
      }),
      handler: (a) => {
        const scope = a.scope ?? 'project';
        const repoRoot = scope === 'global' ? null : resolveTargetRepo(a, defaultCwd);
        const action = a.action ?? 'subscribe';
        if (action === 'unsubscribe') {
          if (!a.hub_name) throw new Error('Argument "hub_name" is required when action is "unsubscribe"');
          return unsubscribeFromHub({
            repoRoot,
            scope,
            hubName: a.hub_name,
            pull: a.pull ?? true,
            force: Boolean(a.force),
            env,
          });
        }
        if (action === 'reorder') {
          if (!Array.isArray(a.order) || a.order.length === 0) {
            throw new Error('Argument "order" is required when action is "reorder"');
          }
          return reorderHubSubscriptions({
            repoRoot,
            scope,
            order: a.order,
            pull: a.pull ?? true,
            force: Boolean(a.force),
            env,
          });
        }
        return attachOptimizationHints(
          subscribeToHub({
            repoRoot,
            scope,
            ...(a.hub_name === undefined ? {} : {hubName: a.hub_name}),
            ...(a.hub_path === undefined ? {} : {hubPath: a.hub_path}),
            ...(a.hub_remote === undefined ? {} : {hubRemote: a.hub_remote}),
            transport: a.transport ?? null,
            ...(a.ref === undefined ? {} : {ref: a.ref}),
            packs: a.packs ?? [],
            include: a.include ?? [],
            exclude: a.exclude ?? [],
            replace: Boolean(a.replace),
            before: a.before ?? null,
            after: a.after ?? null,
            position: a.position ?? null,
            pull: a.pull ?? true,
            force: Boolean(a.force),
            fetch: Boolean(a.fetch),
            env,
          }),
          { repoRoot, scope, includeQuestions: true, domains: ['hubs', 'rules'], env },
        );
      },
    }),
    command({
      name: 'hub_sync',
      _meta: { ui: { visibility: ['model', 'app'] } },
      description:
        'Pull subscribed rules & executable policies from configured centralized hubs into project (.rules/hub/) or global (~/.config/rulebook/rules/hub/) scope with SHA-256 lock verification and compile projections (or push local hub commits to GitHub remote when push: true).',
      inputSchema: /** @type {const} */ ({
        type: 'object',
        additionalProperties: false,
        properties: {
          scope: scopeProp,
          repo_path: repoPathProp,
          hub_name: { type: 'string', description: 'Target registered hub name when push is true.' },
          hub_path: { type: 'string', description: 'Target local hub checkout path when push is true.' },
          push: { type: 'boolean', description: 'Push committed local hub changes to git remote origin (default false).' },
          dry_run: { type: 'boolean', description: 'Preview git push without executing when push is true.' },
          check: { type: 'boolean', description: 'Read-only freshness & local-edit check (default false).' },
          force: { type: 'boolean', description: 'Overwrite locally modified pulled hub files (default false).' },
          fetch: { type: 'boolean', description: 'Run git fetch first when using a remote cached hub (default false).' },
        },
      }),
      handler: (a) => {
        if (a.push) {
          const resolved = resolveHub({
            repoRoot: resolveTargetRepo(a, defaultCwd),
            ...(a.hub_name === undefined ? {} : {hubName: a.hub_name}),
            ...(a.hub_path === undefined ? {} : {hubPath: a.hub_path}),
            env,
          });
          if (!resolved.ok) return resolved;
          return pushHub(resolved.dir, { dryRun: Boolean(a.dry_run), env });
        }
        return pullHubRules({
          repoRoot: (a.scope ?? 'project') === 'global' ? null : resolveTargetRepo(a, defaultCwd),
          scope: a.scope ?? 'project',
          check: Boolean(a.check),
          force: Boolean(a.force),
          fetch: Boolean(a.fetch),
          env,
        });
      },
    }),

    // --- Idempotent Bootstrap, Multi-Harness Adoption, Auto-Absorb & Executable Policies ---
    command({
      name: 'rules_bootstrap',
      description:
        'Idempotently initialize and synchronize global (~/.config/rulebook/) and/or project (.rules/) scopes using any Harness SPI harness-discovery@1 provider (or built-in fallback), backing up & consolidating unmanaged native harness files and policies and registering contract-scoped subscriptions and policy-guard@1.',
      inputSchema: /** @type {const} */ ({
        type: 'object',
        additionalProperties: false,
        properties: {
          scope: { type: 'string', enum: ['both', 'global', 'project'], description: 'Default "both".' },
          repo_path: repoPathProp,
          auto: { type: 'boolean', description: 'Apply autoInit safety guardrails (skip non-git, /tmp, .rulebookignore, excludePaths).' },
          embed_sync: { type: 'boolean', description: 'Embed standalone .rules/sync.mjs (default true).' },
          personal_remote: {
            type: 'string',
            description: 'Optional GitHub/git remote URL of a personal rules & policies hub to subscribe globally during bootstrap.',
          },
          personal_hub_name: { type: 'string', description: 'Optional logical name for personal_remote hub.' },
          personal_packs: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional packs to pull from personal_remote (defaults to the hub defaultPacks).',
          },
          dry_run: { type: 'boolean' },
        },
      }),
      handler: (a) =>
        bootstrapRulebook({
          scope: a.scope ?? 'both',
          repoRoot: a.scope === 'global' ? null : resolveTargetRepo(a, defaultCwd),
          auto: Boolean(a.auto),
          embedSync: a.embed_sync ?? true,
          personalRemote: a.personal_remote ?? null,
          personalHubName: a.personal_hub_name ?? null,
          personalPacks: a.personal_packs ?? [],
          dryRun: Boolean(a.dry_run),
          env,
        }),
    }),
    command({
      name: 'rules_adopt',
      description:
        'Idempotently discover, backup, deduplicate, and consolidate all legitimate unmanaged harness instructions, modular rules, and .codex/rules/*.rules policies across global or project scope into canonical Rulebook storage.',
      inputSchema: /** @type {const} */ ({
        type: 'object',
        additionalProperties: false,
        properties: {
          scope: scopeProp,
          repo_path: repoPathProp,
          harnesses: { type: 'array', items: { type: 'string', enum: VALID_HARNESSES } },
          embed_sync: { type: 'boolean' },
          dry_run: { type: 'boolean', description: 'Preview adoption plan without mutating files (default true).' },
        },
      }),
      handler: (a) =>
        adoptScope({
          scope: a.scope ?? 'project',
          repoRoot: (a.scope ?? 'project') === 'global' ? null : resolveTargetRepo(a, defaultCwd),
          harnesses: a.harnesses ?? null,
          embedSync: a.embed_sync ?? true,
          dryRun: a.dry_run ?? true,
          env,
        }),
    }),
    command({
      name: 'rules_absorb',
      description:
        'Idempotently absorb direct edits or newly created native harness instruction/rule/policy files back into canonical Rulebook storage, re-project across all active harnesses, and return a user notification summary (refusing tampered locked: true hub rules).',
      inputSchema: /** @type {const} */ ({
        type: 'object',
        additionalProperties: false,
        properties: {
          scope: scopeProp,
          repo_path: repoPathProp,
          target_files: { type: 'array', items: { type: 'string' }, description: 'Optional explicit native file paths to absorb.' },
          dry_run: { type: 'boolean' },
        },
      }),
      handler: (a) =>
        absorbHarnessChanges({
          scope: a.scope ?? 'project',
          repoRoot: (a.scope ?? 'project') === 'global' ? null : resolveTargetRepo(a, defaultCwd),
          targetFiles: a.target_files ?? null,
          dryRun: Boolean(a.dry_run),
          env,
        }),
    }),
    command({
      name: 'rules_restore',
      description:
        'List timestamped pre-adoption/pre-absorption backup snapshots or restore a specific snapshot back to its original native harness paths.',
      inputSchema: /** @type {const} */ ({
        type: 'object',
        additionalProperties: false,
        properties: {
          scope: scopeProp,
          repo_path: repoPathProp,
          backup_id: { type: 'string', description: 'Backup snapshot ID to restore (omit to list available backups).' },
        },
      }),
      handler: (a) => {
        const scope = a.scope ?? 'project';
        const repoRoot = scope === 'global' ? null : resolveTargetRepo(a, defaultCwd);
        if (!a.backup_id) {
          return { ok: true, scope, backups: listBackupSnapshots({ scope, repoRoot, env }) };
        }
        return restoreBackupSnapshot(a.backup_id, { scope, repoRoot, env });
      },
    }),
    command({
      name: 'policy_manage',
      description:
        'Manage canonical executable security policies (.rules/policies/*.json & ~/.config/rulebook/policies/*.json): list, upsert, remove, import Starlark .rules, or evaluate a shell command/URL against effective policies.',
      inputSchema: /** @type {const} */ ({
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['list', 'upsert', 'remove', 'check', 'import'], description: 'Default "list".' },
          scope: scopeProp,
          repo_path: repoPathProp,
          id: { type: 'string' },
          description: { type: 'string' },
          locked: { type: 'boolean' },
          harnesses: { type: 'array', items: { type: 'string', enum: VALID_HARNESSES } },
          rules: { type: 'array', description: 'Array of canonical policy rules (command | network | host_executable).' },
          command: { type: 'string', description: 'Shell command to evaluate when action is "check".' },
          url: { type: 'string', description: 'URL or host to evaluate when action is "check".' },
          starlark: { type: 'string', description: 'Raw Codex Starlark .rules content when action is "import".' },
          sync: { type: 'boolean', description: 'Immediately compile projections after upsert/remove/import (default true).' },
        },
      }),
      handler: (a) => {
        const scope = a.scope ?? 'project';
        const repoRoot = scope === 'global' ? null : resolveTargetRepo(a, defaultCwd);
        const action = a.action ?? 'list';
        if (action === 'list') {
          return loadCanonicalPolicies({ scope, repoRoot, env });
        }
        if (action === 'check') {
          const loaded = loadEffectivePolicies({ repoRoot, env });
          if (a.url) return { ok: true, kind: 'network', ...evaluateNetworkAgainstPolicies(a.url, loaded.policies) };
          if (!a.command) throw new Error('Argument "command" or "url" is required when action is "check"');
          return { ok: true, kind: 'command', ...evaluateCommandAgainstPolicies(a.command, loaded.policies) };
        }
        if (action === 'remove') {
          if (!a.id) throw new Error('Argument "id" is required when action is "remove"');
          const res = removePolicy(a.id, { scope, repoRoot, env });
          if (res.ok && (a.sync ?? true)) {
            return {...res,sync:repoRoot===null ? syncGlobal({env}) : applySync(repoRoot)};
          }
          return res;
        }
        if (action === 'import') {
          if (!a.id || !a.starlark) throw new Error('Arguments "id" and "starlark" are required when action is "import"');
          const parsed = parseStarlarkPolicy(a.starlark, `${a.id}.rules`);
          if (!parsed.ok || parsed.rules.length === 0) {
            return { ok: false, errors: parsed.errors.length > 0 ? parsed.errors : ['No valid Starlark rules found'] };
          }
          const res = upsertPolicy({
            scope,
            repoRoot,
            id: a.id,
            description: a.description || `Imported Starlark policy ${a.id}`,
            locked: Boolean(a.locked),
            ...(a.harnesses === undefined ? {} : {harnesses: a.harnesses}),
            rules: parsed.rules,
            env,
          });
          if (res.ok && (a.sync ?? true)) {
            return {...res,sync:repoRoot===null ? syncGlobal({env}) : applySync(repoRoot)};
          }
          return res;
        }
        if (!a.id) throw new ArgumentError('Argument "id" is required for upsert');
        const res = upsertPolicy({
          scope,
          repoRoot,
          id: a.id,
          description: a.description || '',
          locked: Boolean(a.locked),
          ...(a.harnesses === undefined ? {} : {harnesses: a.harnesses}),
          rules: a.rules || [],
          env,
        });
        if (res.ok && (a.sync ?? true)) {
          return attachOptimizationHints({...res,sync:repoRoot===null ? syncGlobal({env}) : applySync(repoRoot)},
            {repoRoot,scope,includeQuestions:true,domains:['policies'],env});
        }
        return attachOptimizationHints(res, {
          repoRoot,
          scope,
          includeQuestions: true,
          domains: ['policies'],
          env,
        });
      },
    }),

    // --- Optimization, Storage Hygiene, Hub Topology & Harness Wizard Tools ---
    command({
      name: 'optimize',
      description:
        'Run the unified Rulebook Optimization Wizard analyzer across rules, storage, centralized hubs, and executable policies. Automatically consults the non-project machine registry (~/.config/rulebook/registry.json) and defaults to the current directory, or accepts 1-to-many "repos" (paths or registered names) and/or recursive "directories", returning a 0-100 health scorecard, token/byte savings, Tier 1 Quick Wins, Tier 2 structural choices, and Tier 3 semantic review packets.',
      inputSchema: /** @type {const} */ ({
        type: 'object',
        additionalProperties: false,
        properties: {
          scope: {
            type: 'string',
            enum: ['auto', 'both', 'project', 'global'],
            description: 'Target scope (default "auto": inspects current workspace/hub + global installation + registered machine hubs).',
          },
          repo_path: repoPathProp,
          repos: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional 1-to-many repository paths or logical workspace/hub names tracked in ~/.config/rulebook/registry.json.',
          },
          directories: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional 1-to-many parent directories to search recursively for Rulebook projects and centralized hubs.',
          },
          hub_names: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional filter of specific registered hub names to analyze.',
          },
          keep_backups: { type: 'integer', description: 'Backup snapshots to retain per scope (default 5).' },
          max_backup_age_days: { type: 'integer', description: 'Maximum backup snapshot age in days (default 30).' },
        },
      }),
      handler: (a) =>
        optimizeAll({
          domains: ALL_OPTIMIZATION_DOMAINS,
          cwd: defaultCwd,
          scope: a.scope ?? 'auto',
          repoPath: a.repo_path ?? null,
          repos: a.repos ?? [],
          directories: a.directories ?? [],
          hubNames: a.hub_names ?? [],
          keepBackups: a.keep_backups ?? 5,
          maxBackupAgeDays: a.max_backup_age_days ?? 30,
          env,
        }),
    }),
    command({
      name: 'optimize_rules',
      description:
        'Analyze canonical rules across global, hub, and project scopes for cross-scope double-loading, intra-scope exact & near-duplicates, section overlap, no-op local overrides, dead or over-broad globs, oversized always-on rules, weak on-demand descriptions, and BOM/CRLF formatting drift.',
      inputSchema: /** @type {const} */ ({
        type: 'object',
        additionalProperties: false,
        properties: {
          scope: {
            type: 'string',
            enum: ['auto', 'both', 'project', 'global'],
            description: 'Target scope (default "auto").',
          },
          repo_path: repoPathProp,
          repos: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional 1-to-many repository paths or registered workspace names.',
          },
          directories: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional 1-to-many directories to search recursively for Rulebook projects.',
          },
        },
      }),
      handler: (a) =>
        optimizeAll({
          domains: ['rules'],
          cwd: defaultCwd,
          scope: a.scope ?? 'auto',
          repoPath: a.repo_path ?? null,
          repos: a.repos ?? [],
          directories: a.directories ?? [],
          env,
        }),
    }),
    command({
      name: 'optimize_rule_storage',
      description:
        'Analyze ~/.config/rulebook/ and project .rules/ storage hygiene: backup snapshot retention pruning, orphaned remote git caches, untracked rules/hub/ files, stale .manifest.json entries, outdated embedded .rules/sync.mjs scripts, .rules/.gitignore completeness, legacy v1/v2 config schemas, unmanaged native files, and config.harnesses alignment with live harness-discovery@1.',
      inputSchema: /** @type {const} */ ({
        type: 'object',
        additionalProperties: false,
        properties: {
          scope: {
            type: 'string',
            enum: ['auto', 'both', 'project', 'global'],
            description: 'Target scope (default "auto").',
          },
          repo_path: repoPathProp,
          repos: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional 1-to-many repository paths or registered workspace names.',
          },
          directories: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional 1-to-many directories to search recursively.',
          },
          keep_backups: { type: 'integer', description: 'Snapshots to keep per scope (default 5, minimum 2).' },
          max_backup_age_days: { type: 'integer', description: 'Prune snapshots older than N days (default 30).' },
        },
      }),
      handler: (a) =>
        optimizeAll({
          domains: ['storage'],
          cwd: defaultCwd,
          scope: a.scope ?? 'auto',
          repoPath: a.repo_path ?? null,
          repos: a.repos ?? [],
          directories: a.directories ?? [],
          keepBackups: a.keep_backups ?? 5,
          maxBackupAgeDays: a.max_backup_age_days ?? 30,
          env,
        }),
    }),
    command({
      name: 'optimize_hubs',
      description:
        'Analyze centralized Rulebook hubs tracked on the machine and project/global hub subscriptions: detects pack names mistakenly placed in include[], broken pack/rule references, redundant includes, cross-hub rule duplication missing extends inheritance, unreferenced orphan hub rules, pack hygiene, upstream updates, and multi-repo local rules ready to promote to a hub.',
      inputSchema: /** @type {const} */ ({
        type: 'object',
        additionalProperties: false,
        properties: {
          scope: {
            type: 'string',
            enum: ['auto', 'both', 'project', 'global'],
            description: 'Target scope (default "auto").',
          },
          repo_path: repoPathProp,
          repos: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional 1-to-many repository/hub paths or registered workspace/hub names.',
          },
          directories: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional 1-to-many directories to search recursively for hubs and projects.',
          },
          hub_names: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional explicit list of registered hub names to inspect.',
          },
        },
      }),
      handler: (a) =>
        optimizeAll({
          domains: ['hubs'],
          cwd: defaultCwd,
          scope: a.scope ?? 'auto',
          repoPath: a.repo_path ?? null,
          repos: a.repos ?? [],
          directories: a.directories ?? [],
          hubNames: a.hub_names ?? [],
          env,
        }),
    }),
    command({
      name: 'optimize_policies',
      description:
        'Analyze canonical executable security policies (.rules/policies/*.json & ~/.config/rulebook/policies/*.json) for duplicate entries, contradictory decisions, shadowed/unreachable command prefix rules, and imperative CLI prohibitions in Markdown rules that can graduate to deterministic policy-guard@1 enforcement.',
      inputSchema: /** @type {const} */ ({
        type: 'object',
        additionalProperties: false,
        properties: {
          scope: {
            type: 'string',
            enum: ['auto', 'both', 'project', 'global'],
            description: 'Target scope (default "auto").',
          },
          repo_path: repoPathProp,
          repos: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional 1-to-many repository paths or registered workspace names.',
          },
          directories: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional 1-to-many directories to search recursively.',
          },
        },
      }),
      handler: (a) =>
        optimizeAll({
          domains: ['policies'],
          cwd: defaultCwd,
          scope: a.scope ?? 'auto',
          repoPath: a.repo_path ?? null,
          repos: a.repos ?? [],
          directories: a.directories ?? [],
          env,
        }),
    }),
    command({
      name: 'optimize_apply',
      _meta: { ui: { visibility: ['model', 'app'] } },
      description:
        'Safely apply selected deterministic optimization actions (by action_ids[] or safe_only: true for all low-risk Quick Wins). Automatically takes timestamped backup snapshots via createBackupSnapshot before mutating files, re-syncs projections, runs post-apply rules_audit verification, and returns before/after scorecard deltas.',
      inputSchema: /** @type {const} */ ({
        type: 'object',
        additionalProperties: false,
        properties: {
          action_ids: {
            type: 'array',
            items: { type: 'string' },
            description: 'Explicit optimization action IDs (from optimize / optimize_*) to apply.',
          },
          safe_only: {
            type: 'boolean',
            description: 'When true (and action_ids omitted), applies all low-risk auto-fixable Quick Wins.',
          },
          domains: {
            type: 'array',
            items: { type: 'string', enum: ALL_OPTIMIZATION_DOMAINS },
            description: 'Optional domain filter ("rules", "storage", "hubs", "policies").',
          },
          scope: {
            type: 'string',
            enum: ['auto', 'both', 'project', 'global'],
            description: 'Target scope (default "auto").',
          },
          repo_path: repoPathProp,
          repos: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional 1-to-many repository/hub paths or registered names.',
          },
          directories: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional 1-to-many directories to search recursively.',
          },
          hub_names: {
            type: 'array',
            items: { type: 'string' },
          },
          keep_backups: { type: 'integer' },
          max_backup_age_days: { type: 'integer' },
          dry_run: { type: 'boolean', description: 'Preview selected actions without writing files (default false).' },
        },
      }),
      handler: (a) =>
        applyOptimizations({
          actionIds: a.action_ids ?? [],
          safeOnly: Boolean(a.safe_only),
          domains: a.domains ?? ALL_OPTIMIZATION_DOMAINS,
          cwd: defaultCwd,
          scope: a.scope ?? 'auto',
          repoPath: a.repo_path ?? null,
          repos: a.repos ?? [],
          directories: a.directories ?? [],
          hubNames: a.hub_names ?? [],
          keepBackups: a.keep_backups ?? 5,
          maxBackupAgeDays: a.max_backup_age_days ?? 30,
          dryRun: Boolean(a.dry_run),
          env,
        }),
    }),
    command({
      name: 'rulebook_open_dashboard',
      title: 'Rulebook',
      _meta: {
        ui: {
          resourceUri: RULEBOOK_DASHBOARD_URI,
          visibility: ['model', 'app'],
        },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'Rulebook' },
            { type: 'global', title: 'Rulebook' },
          ],
        },
      },
      description:
        'Open the interactive Rulebook Network Dashboard (SEP-1865 MCP App side-pane / global studio + optional browser launch) visualizing your entire network of hubs, packs, canonical rules, executable policies, workspaces, and harness projections. All arguments are optional so sidebar and side-pane launches work with {}.',
      inputSchema: /** @type {const} */ ({
        type: 'object',
        additionalProperties: false,
        properties: {
          tab: {
            type: 'string',
            enum: ['network', 'hubs', 'rules', 'workspaces'],
            description: 'Optional initial dashboard tab (default "network").',
          },
          focus_hub: {
            type: 'string',
            description: 'Optional hub name to focus/filter initially.',
          },
          search: {
            type: 'string',
            description: 'Optional initial search filter.',
          },
          open_browser: {
            type: 'boolean',
            description: 'Also start/open a standalone local browser tab (useful for Claude Code, Codex, or full-screen inspection).',
          },
        },
      }),
      handler: async (a) => {
        const snap = buildRulebookDashboardSnapshot({
          defaultCwd,
          initialTab: a.tab ?? 'network',
          focusHub: a.focus_hub ?? null,
          initialSearch: a.search ?? '',
          env,
        });
        let dashboardUrl = null;
        if (a.open_browser) {
          const srv = await startDashboardServer({
            defaultCwd,
            openBrowser: true,
            initialTab: a.tab ?? 'network',
            focusHub: a.focus_hub ?? null,
            env,
          });
          dashboardUrl = srv.url;
        }
        return {
          __mcpStructured: true,
          text: formatDashboardSummaryText(snap, { dashboardUrl }),
          structuredContent: {
            ...snap,
            ...(dashboardUrl ? { dashboardUrl } : {}),
          },
        };
      },
    }),
    command({
      name: 'rulebook_dashboard_watch',
      title: 'Watch Rulebook Dashboard Changes',
      _meta: {
        ui: {
          visibility: ['app'],
        },
      },
      description:
        'App-only SEP-1865 live file-watch endpoint for the Rulebook Network Dashboard. Blocks on OS fs.watch (zero disk polling) until any Rulebook config, hub, pack, rule, policy, or projection file changes (or timeout_ms elapses), then returns the updated snapshot and revision.',
      inputSchema: /** @type {const} */ ({
        type: 'object',
        additionalProperties: false,
        properties: {
          since_revision: {
            type: 'string',
            description: 'Last snapshot revision held by the Studio UI (e.g. "rev-a1b2c3d4e5f6").',
          },
          since_ui_revision: {
            type: 'string',
            description: 'Last compiled assets/dashboard.html revision held by the Studio UI.',
          },
          since_css_revision: {
            type: 'string',
            description: 'Last inline <style> revision held by the Studio UI (enables live in-frame CSS hot-swap).',
          },
          since_js_revision: {
            type: 'string',
            description: 'Last inline <script> revision held by the Studio UI.',
          },
          timeout_ms: {
            type: 'integer',
            minimum: 50,
            maximum: 55000,
            description: 'Maximum milliseconds to wait for an OS file-change event before returning changed:false (default 25000).',
          },
        },
      }),
      handler: async (a) => {
        const watched = await watchRulebookDashboardChanges({
          defaultCwd,
          sinceRevision: a.since_revision ?? null,
          sinceUiRevision: a.since_ui_revision ?? null,
          sinceCssRevision: a.since_css_revision ?? null,
          sinceJsRevision: a.since_js_revision ?? null,
          timeoutMs: a.timeout_ms ?? 25000,
          env,
        });
        return {
          __mcpStructured: true,
          text: watched.changed
            ? `Rulebook dashboard updated (${watched.revision}, file: ${watched.changedFile || 'rulebook'}).`
            : `No changes (${watched.revision}).`,
          structuredContent: watched,
        };
      },
    }),
  ];
}

/** @param {unknown} value @returns {value is M.Id} */
const isId=value=>value===null || typeof value==='string' || typeof value==='number';
// Each command checks arguments against its own schema before invoking the handler.
/** @param {unknown} value @returns {value is unknown} */
function deferArguments(value){return value!==undefined;}
/** @type {import('./config-contracts.mjs').Decoder<M.Params>} */
const validParams=configShape({protocolVersion:configText,uri:configText,name:configText,arguments:deferArguments});
/** @type {import('./config-contracts.mjs').Decoder<M.Request>} */
const validRequest=configShape({jsonrpc:configText,method:configText,id:isId,params:validParams});

/** @param {unknown} request @param {M.Options} [options] @returns {Promise<M.Response|null>} */
export async function handleRpc(request, { defaultCwd = process.cwd(), env = process.env } = {}) {
  if(!validRequest(request)) return {jsonrpc:'2.0',id:null,error:{code:-32600,message:'Invalid JSON-RPC request'}};
  const { method, id, params = {} } = request;
  if (id === undefined) return null;

  /** @param {M.Result} result @returns {M.Response} */
  const ok = (result) => ({ jsonrpc: '2.0', id, result });
  /** @param {number} code @param {string} message @returns {M.Response} */
  const err = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

  if (request.jsonrpc !== '2.0') return err(-32600, 'Invalid JSON-RPC request');

  if (method === 'initialize') {
    const version = params.protocolVersion && PROTOCOL_VERSIONS.some(v=>v===params.protocolVersion)
      ? params.protocolVersion
      : PROTOCOL_VERSIONS[0];
    return ok({
      protocolVersion: version,
      capabilities: { tools: { listChanged: true }, resources: { listChanged: true } },
      serverInfo: { name: 'rulebook', version: PLUGIN_VERSION },
    });
  }

  if (method === 'ping') return ok({});

  if (method === 'resources/list') {
    const docs = loadReferenceDocs();
    return ok({
      resources: [
        {
          uri: RULEBOOK_DASHBOARD_URI,
          name: 'Rulebook Network Dashboard',
          description:
            'Interactive SEP-1865 MCP App visualizing all Rulebook hubs, packs, canonical rules, executable policies, workspaces, and harness projections.',
          mimeType: MCP_APP_MIME,
          _meta: dashboardResourceMeta(),
        },
        ...docs.map((d) => ({
          uri: d.uri,
          name: d.title,
          description: d.summary,
          mimeType: 'text/markdown',
        })),
      ],
    });
  }

  if (method === 'resources/templates/list') {
    return ok({ resourceTemplates: [] });
  }

  if (method === 'resources/read') {
    if (params.uri === RULEBOOK_DASHBOARD_URI) {
      const html = loadDashboardHtml(env);
      return ok({
        contents: [
          {
            uri: RULEBOOK_DASHBOARD_URI,
            mimeType: MCP_APP_MIME,
            text: html,
            _meta: dashboardResourceMeta(),
          },
        ],
      });
    }
    const doc = readDoc({ ...(params.uri === undefined ? {} : {uri: params.uri}) });
    if (!doc) return err(-32002, `Unknown rulebook resource: ${params.uri}`);
    const header = [
      `# ${doc.title}`,
      '',
      `> Provider: \`${doc.provider}\` | Verified: \`${doc.verified}\` | URI: \`${doc.uri}\``,
      doc.sources.length > 0 ? `> Sources: ${doc.sources.join(', ')}` : null,
      '',
    ]
      .filter((line) => line !== null)
      .join('\n');
    return ok({
      contents: [{ uri: doc.uri, mimeType: 'text/markdown', text: `${header}${doc.content}\n` }],
    });
  }

  const tools = buildToolDefinitions(defaultCwd, env);

  if (method === 'tools/list') {
    return ok({
      tools: tools.map(({ name, title, description, inputSchema, _meta }) => ({
        name,
        ...(title ? { title } : {}),
        description,
        inputSchema,
        ...(_meta ? { _meta } : {}),
      })),
    });
  }

  if (method !== 'tools/call') return err(-32601, `Unknown MCP method: ${method}`);

  const descriptor = tools.find((t) => t.name === params.name);
  if (!descriptor) return err(-32602, `Unknown tool: ${params.name}`);

  try {
    const value = await descriptor.invoke(params.arguments ?? {});
    if ('__mcpStructured' in value && value.__mcpStructured === true &&
        'text' in value && typeof value.text==='string' &&
        'structuredContent' in value && value.structuredContent && typeof value.structuredContent==='object') {
      return ok({
        content: [{ type: 'text', text: value.text }],
        structuredContent: value.structuredContent,
        isError: false,
      });
    }
    return ok({
      content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      isError: false,
    });
  } catch (e) {
    if(e instanceof ArgumentError) return err(-32602,e.message);
    return ok({
      content: [{ type: 'text', text: JSON.stringify({ ok: false, error: e instanceof Error?e.message:String(e) }, null, 2) }],
      isError: true,
    });
  }
}

/** @param {NodeJS.ReadableStream} [stream] @param {NodeJS.WritableStream} [output] @param {M.Options} [options] @returns {Promise<void>} */
export async function serveMcp(
  stream = process.stdin,
  output = process.stdout,
  { defaultCwd = process.cwd(), env = process.env } = {},
) {
  if (env['RULEBOOK_NO_AUTO_BOOTSTRAP'] !== '1') {
    try {
      const repoCandidate = resolveRepoRoot(defaultCwd);
      bootstrapRulebook({
        scope: 'both',
        repoRoot: repoCandidate,
        auto: true,
        env,
      });
    } catch {
      // Never block MCP startup on background bootstrap errors
    }
  }
  /** @param {M.Response} msg */
  const write = (msg) => output.write(`${JSON.stringify(msg)}\n`);
  let buffer = Buffer.alloc(0);

  for await (const chunk of stream) {
    const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    buffer = Buffer.concat([buffer, piece]);
    for (;;) {
      const nl = buffer.indexOf(0x0a);
      if (nl < 0) break;
      if (nl > MAX_FRAME_BYTES) throw new Error('MCP frame exceeds size limit');
      const line = buffer.subarray(0, nl).toString('utf8').trim();
      buffer = buffer.subarray(nl + 1);
      if (!line) continue;
      /** @type {unknown} */
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } });
        continue;
      }
      const reply = await handleRpc(msg, { defaultCwd, env });
      if (reply) write(reply);
    }
    if (buffer.length > MAX_FRAME_BYTES) throw new Error('MCP frame exceeds size limit');
  }
}
