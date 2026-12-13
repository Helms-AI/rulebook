// Provider reference documentation loader, search engine, and cross-provider matrix builder.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseFrontmatter } from './frontmatter.mjs';
/** @import { ReferenceOptions, ReadOptions, SearchOptions, ReferenceFile, Listing, Document, SearchHit, TopicGuidance, Matrix } from './docs-contracts.mjs' */

const DEFAULT_REFERENCES_DIR = fileURLToPath(new URL('../references', import.meta.url));
export const VALID_PROVIDERS = ['claude', 'codex', 'antigravity', 'cross-provider'];

export const MATRIX_TOPICS = /** @type {const} */ ([
  'always',
  'glob',
  'on-demand',
  'manual',
  'monorepo',
  'symlinks',
  'budgets',
  'execpolicy',
  'plugins',
  'global',
  'hub',
]);
/** @typedef {typeof MATRIX_TOPICS[number]} Topic */

/** @param {string} dir @param {string} [current] @param {string[]} [acc] @returns {string[]} */
function walkReferenceFiles(dir, current = dir, acc = []) {
  if (!fs.existsSync(current)) return acc;
  const entries = fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(current, entry.name);
    if (entry.isDirectory()) {
      walkReferenceFiles(dir, full, acc);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
      acc.push(path.relative(dir, full).split(path.sep).join('/'));
    }
  }
  return acc;
}

/**
 * Load and parse all bundled reference docs under `references/`.
 * @param {string} [referencesDir]
 * @returns {ReferenceFile[]}
 */
export function loadReferenceDocs(referencesDir = DEFAULT_REFERENCES_DIR) {
  const relFiles = walkReferenceFiles(referencesDir);
  return relFiles.map((relPath) => {
    const absPath = path.join(referencesDir, relPath);
    const raw = fs.readFileSync(absPath, 'utf8');
    const parsed = parseFrontmatter(raw);
    const fm = parsed.data;
    const segments = relPath.replace(/\.md$/i, '').split('/');
    const inferredProvider = segments.length === 1 ? 'cross-provider' : segments[0];
    const inferredTopic = segments.length === 1 ? segments[0] : segments.slice(1).join('/');
    const provider = String(fm['provider'] || inferredProvider);
    const topic = String(fm['topic'] || inferredTopic);
    const uri =
      provider === 'cross-provider' && topic === 'index'
        ? 'rulebook://docs/index'
        : `rulebook://docs/${provider}/${topic}`;
    const tags = Array.isArray(fm['tags']) ? fm['tags'].map(String) : [];
    const sources = Array.isArray(fm['sources']) ? fm['sources'].map(String) : [];

    return {
      uri,
      relPath,
      provider,
      topic,
      title: String(fm['title'] || topic),
      summary: String(fm['summary'] || ''),
      tags,
      verified: String(fm['verified'] || ''),
      sources,
      body: parsed.body.trim(),
      raw,
      parseErrors: parsed.errors,
    };
  });
}

/** @param {ReferenceOptions} [options] @returns {Listing[]} */
export function listDocs({ provider, referencesDir = DEFAULT_REFERENCES_DIR } = {}) {
  const all = loadReferenceDocs(referencesDir);
  const filtered = provider ? all.filter((d) => d.provider === provider) : all;
  return filtered.map(({ uri, provider: p, topic, title, summary, tags, verified, relPath }) => ({
    uri,
    provider: p,
    topic,
    title,
    summary,
    tags,
    verified,
    file: `references/${relPath}`,
  }));
}

/** @param {ReadOptions} [options] @returns {Document | null} */
export function readDoc({ uri, provider, topic, referencesDir = DEFAULT_REFERENCES_DIR } = {}) {
  const all = loadReferenceDocs(referencesDir);
  let hit = null;
  if (uri) {
    hit = all.find((d) => d.uri === uri);
  } else if (provider && topic) {
    hit = all.find((d) => d.provider === provider && d.topic === topic);
  } else if (topic === 'index' || provider === 'cross-provider') {
    hit = all.find((d) => d.uri === 'rulebook://docs/index');
  }
  if (!hit) return null;
  return {
    uri: hit.uri,
    provider: hit.provider,
    topic: hit.topic,
    title: hit.title,
    summary: hit.summary,
    tags: hit.tags,
    verified: hit.verified,
    sources: hit.sources,
    file: `references/${hit.relPath}`,
    content: hit.body,
  };
}

/** @param {string} body @param {string[]} terms @returns {string} */
function extractBestSnippet(body, terms) {
  const paragraphs = body
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
  let best = paragraphs[0] || '';
  let bestScore = -1;
  for (const para of paragraphs) {
    const lower = para.toLowerCase();
    let score = 0;
    for (const t of terms) {
      if (lower.includes(t)) score += 1;
    }
    if (score > bestScore) {
      bestScore = score;
      best = para;
    }
  }
  return best.length > 360 ? `${best.slice(0, 357)}...` : best;
}

/** @param {string | null} query @param {SearchOptions} [options] @returns {SearchHit[]} */
export function searchDocs(query, { provider, limit = 6, referencesDir = DEFAULT_REFERENCES_DIR } = {}) {
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return [];
  const terms = [...new Set(q.split(/[^a-z0-9._-]+/).filter((t) => t.length >= 2))];
  if (terms.length === 0) return [];

  const all = loadReferenceDocs(referencesDir);
  const pool = provider ? all.filter((d) => d.provider === provider) : all;

  const scored = [];
  for (const doc of pool) {
    const titleL = doc.title.toLowerCase();
    const summaryL = doc.summary.toLowerCase();
    const tagsL = doc.tags.join(' ').toLowerCase();
    const bodyL = doc.body.toLowerCase();
    const topicL = doc.topic.toLowerCase();

    let score = 0;
    if (titleL.includes(q) || summaryL.includes(q)) score += 12;
    if (bodyL.includes(q)) score += 6;

    for (const term of terms) {
      if (topicL.includes(term)) score += 8;
      if (titleL.includes(term)) score += 7;
      if (tagsL.includes(term)) score += 6;
      if (summaryL.includes(term)) score += 4;
      const matches = bodyL.split(term).length - 1;
      if (matches > 0) score += Math.min(matches, 5) * 1.5;
    }

    if (score > 0) {
      scored.push({
        uri: doc.uri,
        provider: doc.provider,
        topic: doc.topic,
        title: doc.title,
        summary: doc.summary,
        score: Number(score.toFixed(1)),
        snippet: extractBestSnippet(doc.body, terms),
      });
    }
  }

  return scored
    .sort((a, b) => b.score - a.score || a.uri.localeCompare(b.uri))
    .slice(0, Math.max(1, Math.min(limit, 20)));
}

/** @type {Record<Topic, TopicGuidance>} */
const MATRIX_DATA = {
  always: {
    topic: 'always',
    guidance:
      'Use mode: always ONLY for repo-wide invariants needed on every turn (build/test commands, architecture boundaries, non-negotiable conventions). Keep total AGENTS.md under 200 lines and under 24 KB.',
    providers: {
      claude: {
        projection: 'Import AGENTS.md from CLAUDE.md (`@AGENTS.md`) by default or from .claude/rules/rulebook-agent-instructions.md (`@../../AGENTS.md`) with project `claudeShim: "rules"`.',
        constraints: [
          'Recommend < 200 lines per CLAUDE.md; 4 MiB hard skip; dynamic context-scaled startup warning.',
          'Using `@AGENTS.md` shim prevents CLAUDE.local.md from suppressing AGENTS.md under default claude-md-or-agents-md, fires InstructionsLoaded hooks, and works with --add-dir.',
          'Keep the shared text in AGENTS.md and generate just one import. Use the rules option in plugin repositories to keep the plugin root clear of CLAUDE.md.',
        ],
        docs: ['rulebook://docs/claude/rules-discovery', 'rulebook://docs/claude/budgets-and-auditing'],
      },
      codex: {
        projection: 'AGENTS.md at repo root (plain Markdown, frontmatter stripped)',
        constraints: [
          'Combined 32 KiB (32,768 B) project_doc_max_bytes across ALL project AGENTS.md files — exceeding it truncates raw bytes and drops deeper files.',
          'YAML frontmatter is NOT stripped from AGENTS.md in Codex; rulebook strips frontmatter before writing AGENTS.md.',
          'Untrusted projects skip project AGENTS.md.',
        ],
        docs: ['rulebook://docs/codex/agents-md', 'rulebook://docs/codex/budgets-and-limits'],
      },
      antigravity: {
        projection: 'AGENTS.md at repo root (plain Markdown, always active)',
        constraints: [
          '24 KB (24,000 B) per-file truncation cap on line boundaries.',
          '20,000-token aggregate budget across all global + always_on rules (largest demoted to pointers).',
          'Never emit always rules into .agents/rules/ as well, or Antigravity loads them twice.',
        ],
        docs: ['rulebook://docs/antigravity/rules-discovery', 'rulebook://docs/antigravity/budgets-and-limits'],
      },
    },
  },
  glob: {
    topic: 'glob',
    guidance:
      'Use mode: glob for file-type, framework, or package-scoped rules. Write standard repo-relative paths in `.rules/*.md` (e.g. `src/api/**/*.{ts,tsx}`); rulebook validates Claude brace budgets and automatically expands braces + adds `**/` prefixes for Antigravity.',
    providers: {
      claude: {
        projection: '.claude/rules/<relPath> with YAML `paths:` list',
        constraints: [
          'Lazy-loads when touching matching files via Read, Write, Edit, or single-file Bash reads.',
          'Supports `{a,b}` brace expansion up to a shared 1,000-pattern / 4 MiB budget per rule; exceeding it leaves literal braces unexpanded.',
          'Unclosed `[` matches nothing; escape literal `[` as `\\[`.',
          'Lazy-loaded rules truncate at 40k chars (200K context) or 150k–200k chars (1M context).',
        ],
        docs: ['rulebook://docs/claude/modular-rules', 'rulebook://docs/claude/budgets-and-auditing'],
      },
      codex: {
        projection: 'Compact 1-line row in AGENTS.md `## Modular Rules Index` pointing to `.rules/<relPath>`',
        constraints: [
          'Codex has NO glob-scoped rules or modular Markdown rules directory (`.codex/rules/` is Starlark execpolicy only).',
          'The index pointer costs ~100 bytes against the 32 KiB AGENTS.md budget and works across CLI, Desktop, IDE, and GitHub/GitLab Code Review.',
        ],
        docs: ['rulebook://docs/codex/modular-and-skills', 'rulebook://docs/codex/execpolicy-rules'],
      },
      antigravity: {
        projection: 'Flat `.agents/rules/<slug>.md` with `trigger: glob`, quoted `description:`, and quoted comma-separated `globs:`',
        constraints: [
          '`.agents/rules/` scans only 1 level deep — rulebook flattens nested paths (`frontend/react.md` -> `frontend--react.md`).',
          '`globs:` MUST be a single comma-separated string (NOT a YAML array), MUST expand `{a,b}` braces, and MUST prefix workspace-relative paths with `**/` (matched against absolute paths & filenames).',
          '24 KB per-file cap.',
        ],
        docs: ['rulebook://docs/antigravity/modular-rules', 'rulebook://docs/antigravity/budgets-and-limits'],
      },
    },
  },
  'on-demand': {
    topic: 'on-demand',
    guidance:
      'Use mode: on-demand for topic-triggered domain rules that do not map cleanly to a single glob (e.g., database migrations, auth architecture, incident debugging). Requires a crisp `description`.',
    providers: {
      claude: {
        projection: '`.claude/skills/rule-<slug>/SKILL.md` with `user-invocable: false` (or AGENTS.md index-only if configured)',
        constraints: [
          'Claude `.claude/rules/` has NO `model_decision` mode — putting a rule without `paths:` in `.claude/rules/` makes it always-on.',
          'Projecting to `.claude/skills/` with `user-invocable: false` achieves native progressive disclosure without polluting the `/` slash menu.',
        ],
        docs: ['rulebook://docs/claude/modular-rules', 'rulebook://docs/claude/plugins'],
      },
      codex: {
        projection: 'Compact 1-line row in AGENTS.md `## Modular Rules Index`',
        constraints: [
          'Do NOT duplicate into `.agents/skills/` when Antigravity already loads `.agents/rules/<slug>.md`, because Antigravity also scans `.agents/skills/`.',
        ],
        docs: ['rulebook://docs/codex/modular-and-skills'],
      },
      antigravity: {
        projection: 'Flat `.agents/rules/<slug>.md` with `trigger: model_decision` and quoted `description:`',
        constraints: [
          'Injects only path + description upfront (progressive disclosure); agent reads full rule when task matches description.',
          'Missing `description` triggers warnings; missing/invalid `trigger` silently discards the file.',
        ],
        docs: ['rulebook://docs/antigravity/modular-rules'],
      },
    },
  },
  manual: {
    topic: 'manual',
    guidance:
      'Use mode: manual for explicit checklists or rubrics invoked only on request (e.g., release verification, security audit). Requires a clear `description`.',
    providers: {
      claude: {
        projection: '`.claude/skills/rule-<slug>/SKILL.md` with `disable-model-invocation: true` (invoke via `/rule-<slug>`)',
        constraints: [
          'Never auto-loaded by Claude; only runs when explicitly invoked as `/rule-<slug>`.',
        ],
        docs: ['rulebook://docs/claude/plugins'],
      },
      codex: {
        projection: 'Compact 1-line row in AGENTS.md `## Modular Rules Index` (Explicit request)',
        constraints: [
          'Available on explicit user request without consuming `.agents/skills/` namespace shared with Antigravity.',
        ],
        docs: ['rulebook://docs/codex/modular-and-skills'],
      },
      antigravity: {
        projection: 'Flat `.agents/rules/<slug>.md` with `trigger: manual` and quoted `description:`',
        constraints: [
          'Loaded only when `@`-mentioned in App/IDE. Note: Antigravity CLI (`agy`) does NOT support `@` rule mentions.',
        ],
        docs: ['rulebook://docs/antigravity/modular-rules', 'rulebook://docs/antigravity/rules-discovery'],
      },
    },
  },
  monorepo: {
    topic: 'monorepo',
    guidance:
      'Model package/service-specific rules as `mode: glob` rules at repo root (e.g., `paths: ["packages/api/**"]`) rather than scattered subfolder AGENTS.md files.',
    providers: {
      claude: {
        projection: 'Root `.claude/rules/<pkg>.md` with `paths: ["packages/api/**"]` lazy-loads on Read/Write/Edit/Bash reads',
        constraints: [
          'Avoid generating duplicate `<pkg>/AGENTS.md` alongside `.claude/rules/` or Claude will load both when touching files in `<pkg>`.',
        ],
        docs: ['rulebook://docs/claude/rules-discovery', 'rulebook://docs/claude/modular-rules'],
      },
      codex: {
        projection: 'Root `AGENTS.md` index lists `packages/api/** -> .rules/packages-api.md`',
        constraints: [
          'Nested `<pkg>/AGENTS.md` files share the same 32 KiB combined `project_doc_max_bytes` budget and are not lazy-loaded when Codex starts at repo root.',
        ],
        docs: ['rulebook://docs/codex/agents-md', 'rulebook://docs/codex/budgets-and-limits'],
      },
      antigravity: {
        projection: 'Root `.agents/rules/<pkg>.md` with `trigger: glob` and `globs: "**/packages/api/**"`',
        constraints: [
          'Antigravity strictly walks CWD -> repo root and NEVER loads subfolder rules below the opened workspace root — root `trigger: glob` rules are the ONLY way monorepo package rules work when opened at repo root.',
        ],
        docs: ['rulebook://docs/antigravity/rules-discovery', 'rulebook://docs/antigravity/modular-rules'],
      },
    },
  },
  symlinks: {
    topic: 'symlinks',
    guidance:
      'Avoid symlinks for cross-harness rule sharing. Use committed compiled projections from `.rules/` instead.',
    providers: {
      claude: {
        projection: 'Relative import of `AGENTS.md` and compiled `.claude/rules/` (no symlinks)',
        constraints: [
          'External symlinks in `.claude/rules/` require approval and silently lose `paths:` scoping even after approval.',
          'Claude `Edit`/`Write` tools refuse to write through symlinks; Windows checkouts without `core.symlinks=true` turn symlinks into plain text.',
        ],
        docs: ['rulebook://docs/claude/imports-and-symlinks'],
      },
      codex: {
        projection: 'Compiled `AGENTS.md` (no symlinks required)',
        constraints: [
          'Codex follows symlinks for `AGENTS.md` and skills, but does NOT follow symlinks for `.codex/rules/*.rules` execpolicy files.',
        ],
        docs: ['rulebook://docs/codex/budgets-and-limits', 'rulebook://docs/codex/execpolicy-rules'],
      },
      antigravity: {
        projection: 'Compiled `.agents/rules/*.md` (no symlinks required)',
        constraints: [
          'Antigravity deduplicates symlinked rule files by canonical path, but plugin install/import refuses internal symlinks pointing outside the plugin root.',
        ],
        docs: ['rulebook://docs/antigravity/rules-discovery', 'rulebook://docs/antigravity/plugins'],
      },
    },
  },
  budgets: {
    topic: 'budgets',
    guidance:
      'Design for the strictest limit across all three harnesses: keep `AGENTS.md` < 200 lines and < 24,000 bytes, keep every modular rule < 24,000 bytes, and keep combined `AGENTS.md` files < 32,768 bytes.',
    providers: {
      claude: {
        projection: 'AGENTS.md + lazy-loaded `.claude/rules/`',
        constraints: [
          'Target < 200 lines for CLAUDE.md / AGENTS.md; dynamic context-scaled startup warning; 4 MiB hard skip.',
          'Lazy-loaded rules cap at 40,000 chars (200K context) or 150,000–200,000 chars (1M context).',
        ],
        docs: ['rulebook://docs/claude/budgets-and-auditing'],
      },
      codex: {
        projection: 'AGENTS.md (and any nested AGENTS.md files)',
        constraints: [
          '32,768-byte (32 KiB) combined `project_doc_max_bytes` cap across all project AGENTS.md files (truncates raw bytes and drops deeper files).',
        ],
        docs: ['rulebook://docs/codex/budgets-and-limits'],
      },
      antigravity: {
        projection: 'AGENTS.md + `.agents/rules/*.md`',
        constraints: [
          '24,000-byte per-file hard truncation cap (after expanding `@[label](path)` includes).',
          '20,000-token aggregate budget for global + always_on rules (over-budget rules demoted to pointers).',
        ],
        docs: ['rulebook://docs/antigravity/budgets-and-limits'],
      },
    },
  },
  execpolicy: {
    topic: 'execpolicy',
    guidance:
      'Keep deterministic command execution policies strictly separate from Markdown prompt rules. Prompt rules are non-deterministic guidance; security blocks belong in hooks, permissions, or `.codex/rules/*.rules`.',
    providers: {
      claude: {
        projection: 'NOT managed by `.claude/rules/` — use `settings.json` permissions, managed settings, or `PreToolUse` hooks',
        constraints: ['`CLAUDE.md` and `.claude/rules/` are non-deterministic context, never hard security enforcement.'],
        docs: ['rulebook://docs/claude/rules-discovery', 'rulebook://docs/claude/plugins'],
      },
      codex: {
        projection: '`.codex/rules/*.rules` (Starlark `prefix_rule` / `network_rule` / `host_executable`) + `requirements.toml`',
        constraints: [
          '`.codex/rules/` ONLY loads `*.rules` Starlark files (experimental, trusted projects only, no symlinks).',
          'Strictest decision wins: `forbidden` > `prompt` > `allow`. Putting `.md` files in `.codex/rules/` does nothing.',
        ],
        docs: ['rulebook://docs/codex/execpolicy-rules'],
      },
      antigravity: {
        projection: 'Permissions & `hooks.json` (`PreToolUse` returning exit 0 + `{"decision":"deny","reason":"..."}`)',
        constraints: ['User/workspace/plugin hooks fail open on non-zero exit; return explicit deny JSON to block.'],
        docs: ['rulebook://docs/antigravity/plugins'],
      },
    },
  },
  plugins: {
    topic: 'plugins',
    guidance:
      'Multi-provider plugins can coexist cleanly in one directory by shipping `.claude-plugin/plugin.json`, `.codex-plugin/plugin.json`, and `.antigravity-plugin/plugin.json`, with shared `skills/`, `.mcp.json` (Claude + Codex), and `mcp_config.json` (Antigravity).',
    providers: {
      claude: {
        projection: '`.claude-plugin/plugin.json` + `.mcp.json` + `skills/` (NO `rules/` component; plugin root `CLAUDE.md` ignored)',
        constraints: [
          'Use `skills/` (with optional `paths:` frontmatter), `hooks/hooks.json`, or mods for plugin instructions.',
          'Do not include a `bin/` folder if targeting `claude.ai` / Cowork sync.',
        ],
        docs: ['rulebook://docs/claude/plugins'],
      },
      codex: {
        projection: '`.codex-plugin/plugin.json` (or portable `plugin.json`) + `.mcp.json` + `skills/` (NO `rules/` component)',
        constraints: [
          'Codex passes `${CLAUDE_PLUGIN_ROOT}` literally in `.mcp.json` args — use a self-locating launcher script.',
          'Codex reads `.agents/plugins/marketplace.json` AND legacy `.claude-plugin/marketplace.json`.',
        ],
        docs: ['rulebook://docs/codex/plugins'],
      },
      antigravity: {
        projection: '`.antigravity-plugin/plugin.json` + `mcp_config.json` (`${PLUGIN_ROOT}`) + `skills/` + optional `rules/` + root `hooks.json`',
        constraints: [
          'When `.antigravity-plugin/plugin.json` is present, extension import staging does NOT run — native `mcp_config.json` and root `hooks.json` must be provided directly.',
          'Plugin root `AGENTS.md` is ignored; plugin rules must sit under `rules/`.',
        ],
        docs: ['rulebook://docs/antigravity/plugins'],
      },
    },
  },
  global: {
    topic: 'global',
    guidance:
      'Global canonical rules live in `~/.config/rulebook/rules/` (honoring `RULEBOOK_HOME` / `XDG_CONFIG_HOME`). Root files default to `managed-section` so existing personal notes are preserved, and modular rules are isolated from unmanaged personal rules.',
    providers: {
      claude: {
        projection: '`~/.claude/CLAUDE.md` (managed section) + `~/.claude/rules/rulebook/` + `~/.claude/skills/rule-*/SKILL.md`',
        constraints: [
          'Relocated by `CLAUDE_CONFIG_DIR`. Global rules are not loaded in Anthropic-hosted cloud sessions.',
          'User `paths:` rules match relative to the active session primary working directory.',
        ],
        docs: ['rulebook://docs/claude/rules-discovery', 'rulebook://docs/claude/modular-rules'],
      },
      codex: {
        projection: '`~/.codex/AGENTS.md` (managed section with compact Modular Rules Index)',
        constraints: [
          'Relocated by `CODEX_HOME`. Global `AGENTS.md` is not truncated by `project_doc_max_bytes`, though Codex warns if global + project exceeds 32 KiB.',
          'Never write Markdown files to `~/.codex/rules/` (Starlark execpolicy only).',
        ],
        docs: ['rulebook://docs/codex/agents-md', 'rulebook://docs/codex/budgets-and-limits'],
      },
      antigravity: {
        projection: '`~/.gemini/config/AGENTS.md` (managed section) + flat `~/.gemini/config/rules/rulebook--*.md`',
        constraints: [
          'Global rules share Antigravity 20,000-token aggregate rules budget with project always-on rules — keep global always rules very concise.',
          'Deduplicated by canonical path across `~/.gemini/` and `~/.gemini/config/`.',
        ],
        docs: ['rulebook://docs/antigravity/rules-discovery', 'rulebook://docs/antigravity/budgets-and-limits'],
      },
    },
  },
  hub: {
    topic: 'hub',
    guidance:
      'Optional centralized hub repositories store shared `rules/` and composable `packs/*.json`. Config v3 supports 1-to-many ordered `hubs: [...]` subscriptions (project & global), hub-to-hub `extends` in `rulebook-hub.json` with transitive remote auto-resolution and diamond deduplication, cross-hub pack extends (`<parent-hub>:<pack>`), and strict policy locks (`locked: true` + hub `requiredPacks`). Subscribed rules materialize by originating hub into `.rules/hub/<origin-hub>/` with SHA-256 locking and topological `resolvedOrder` in `hub-lock.json` v2 so Cloud, Remote Agents, Windows, offline `.rules/sync.mjs`, and PR review work deterministically without symlinks or external imports.',
    providers: {
      claude: {
        projection: 'Materialized `.rules/hub/<hub>/` compiles into committed `AGENTS.md` / `.claude/rules/` / `.claude/skills/`',
        constraints: [
          'Avoids external `.claude/rules/` symlinks (which lose `paths:` scoping) and external `@` imports (which require approval and fail in Cloud/Cowork).',
        ],
        docs: ['rulebook://docs/claude/imports-and-symlinks'],
      },
      codex: {
        projection: 'Materialized `.rules/hub/<hub>/` compiles into committed `AGENTS.md` and index rows',
        constraints: [
          'Committed materialized rules work seamlessly in Codex CLI, Desktop, Cloud, and GitHub/GitLab Code Review.',
        ],
        docs: ['rulebook://docs/codex/agents-md'],
      },
      antigravity: {
        projection: 'Materialized `.rules/hub/<hub>/` compiles into committed `AGENTS.md` and flat `.agents/rules/*.md`',
        constraints: [
          'Avoids `.agents/rules.json` external relative/tilde paths (which do not expand `~/` and break Remote Agents).',
        ],
        docs: ['rulebook://docs/antigravity/manifests-and-includes', 'rulebook://docs/antigravity/rules-discovery'],
      },
    },
  },
};

/** @param {string} [topic] @returns {Matrix<Topic> | TopicGuidance | null} */
export function getCrossProviderMatrix(topic) {
  const key = String(topic || '').trim().toLowerCase();
  if (!key || key === 'all' || key === 'overview') {
    return {
      topics: MATRIX_TOPICS,
      matrix: MATRIX_DATA,
    };
  }
  const match = MATRIX_TOPICS.find(candidate => candidate === key);
  return match ? MATRIX_DATA[match] : null;
}
