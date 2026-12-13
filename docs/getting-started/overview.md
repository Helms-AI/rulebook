---
type: Overview
title: Rulebook Overview
description: Zero-dependency cross-harness rules manager, centralized hub engine, and provider reference MCP server for Claude Code, OpenAI Codex, and Google Antigravity.
status: stable
tags: [overview, rulebook, claude, codex, antigravity, architecture]
generated:
  by: rulebook/0.10.0
  at: "2026-12-13T23:15:26Z"
stale_after: "2027-06-11T23:15:26Z"
---

# Rulebook Overview

**Rulebook** is a zero-dependency Node.js (`>=22`) rules manager and stdio MCP server for **Claude Code**, **OpenAI Codex**, and **Google Antigravity**. You author rules once as canonical Markdown with strict YAML frontmatter — at project scope (`.rules/`) or global scope (`~/.config/rulebook/rules/`) — and compile deterministic, drift-free native projections with **zero double-loading**.

## Harness adapters

Each projection plan uses a fixed registry of trusted rendering strategies. The compiler resolves overrides, validates shared instructions and plans policies. Adapters translate the validated rules into native files. The project pipeline runs setup, routes modular rules by harness, then runs the remaining renderers. Global adapters run once per enabled harness.

For a custom in-process planner, import `createHarnessRegistry` from `lib/harness-registry.mjs` and `builtInAdapters` from `lib/adapters.mjs`. Supply an array of built-in and custom `HarnessAdapter` bindings. Replace an existing binding by ID before constructing the registry. Duplicate IDs are rejected. Pass the registry as the third argument of `planProjections(root, null, registry)` or `planGlobalProjections(env, null, registry)`. The planner uses its IDs to validate harness selections. The [canonical format](../reference/canonical-schema.md) stores names only. The CLI and embedded sync always use the six built-ins.

## Harness SPI dispatch

The engine and context provider share a dispatcher for SPI 0.2. The [CLI and MCP reference](../reference/cli-and-mcp.md) describes the other public interfaces. Each dispatcher takes a snapshot of its operation bindings. Replacing a handler requires a new dispatcher. Duplicate contract registrations fail at startup. Requests retain their correlation ID, and invalid argument types return `INVALID_PARAMS` before a handler runs.

The `lib/spi-port.mjs` facade keeps the existing imports available. Discovery and registration use separate modules. The shared provider directory validates binding lists, transport settings and versions. Discovery considers injected providers, environment overrides, workspace preferences, user bindings and automatic priority in that order. Equal priorities favor the highest compatible contract version, then provider ID. Hybrid discovery tries the next configured transport after a malformed response.

Context collection estimates one token per four UTF-8 bytes, including Markdown separators. It counts each new line incrementally and truncates a header on a character boundary if the budget is very small.

## What Rulebook Ships

- **8 workflow skills** under `skills/`: `rulebook-init`, `rulebook-manage`, `rulebook-sync`, `rulebook-audit`, `rulebook-migrate`, `rulebook-hub`, `rulebook-dashboard`, and `rulebook-optimize`.
- **37 stdio JSON-RPC 2.0 MCP tools** (`node scripts/rulebook.mjs mcp`) across bundled provider docs (`docs_*`), project/global rule management, idempotent `rules_bootstrap`/`rules_adopt`/`rules_absorb`/`rules_restore`, canonical executable `policy_manage`, provenance & config migration (`rules_*`), and composable multi-hub repositories with inheritance and policy locks (`hub_*`).
- **6-harness pluggable adapters:** Claude Code, OpenAI Codex, Google Antigravity, Cursor (`.cursor/rules/*.mdc`), GitHub Copilot (`.github/copilot-instructions.md` + `.github/instructions/*.instructions.md`), and Windsurf (`.windsurf/rules/*.md` + `global_rules.md`), all bundled offline in `.rules/sync.mjs`.
- **Context collection** reuses each projection plan to check drift. Collecting a context does not register workspaces or request a hub status report. The SPI providers validate request data and return typed outcomes. Subscription errors include pull diagnostics.
- **Canonical Policies & Harness SPI v0.2:** `.rules/policies/*.json` and `~/.config/rulebook/policies/*.json` compile to Codex Starlark `.codex/rules/rulebook-*.rules`, non-destructive Claude `settings.json` managed permissions, deterministic `PreToolUse` hooks (`hooks/hooks.json` & `hooks.json`), and a fail-closed `policy-guard@1` SPI pipeline (`scripts/spi-policy-guard.mjs`). Active harnesses are discovered via `harness-discovery@1` with a built-in zero-dependency fallback, and Rulebook exposes `rulebook-engine@0.1` and `context-provider@1` via `scripts/spi-provider.mjs`.
- **17 bundled MCP resources** (`rulebook://docs/index` the dashboard at `ui://rulebook/dashboard.html`, and 15 per-provider reference documents under `references/{claude,codex,antigravity}/`).
- **Standalone embedded CI compiler** (`.rules/sync.mjs`, zero dependencies, Node 18+) emitted via `--embed-sync` for CI runners and teammates without the plugin installed.

## Why Canonical `.rules/` + Compiled Projections?

No agent harness auto-scans `.rules/` or `~/.config/rulebook/rules/`, and each harness enforces incompatible frontmatter keys, glob syntax, directory layouts, and size limits:

| Harness | Project / Global Root | Modular Rules Folder | Key Native Constraints |
| :--- | :--- | :--- | :--- |
| **Claude Code** | `CLAUDE.md` or an unconditional project rule / `~/.claude/CLAUDE.md` | `.claude/rules/**/*.md` / `~/.claude/rules/rulebook/` | Reads only `paths:` (missing `paths:` = always-on); 1,000-pattern / 4 MiB brace budget; `CLAUDE.local.md` suppresses bare `AGENTS.md` |
| **OpenAI Codex** | `AGENTS.md` / `~/.codex/AGENTS.md` | **None** (`.codex/rules/*.rules` is Starlark execpolicy only) | 32 KiB (`32,768` B) combined `project_doc_max_bytes` cap; raw verbatim injection without frontmatter stripping |
| **Google Antigravity** | `AGENTS.md` / `~/.gemini/config/AGENTS.md` | Flat `.agents/rules/*.md` / `~/.gemini/config/rules/rulebook--*.md` | Mandatory snake_case `trigger:`; single comma-separated `globs:` string (no braces, `**/` prefix on workspace paths); 24 KB per-file cap; 20,000-token aggregate always-on cap |

## Project-Scope Projection Matrix

Rulebook compiles every canonical rule mode into each enabled harness without duplicating content:

| Canonical Mode | Claude Code | OpenAI Codex | Google Antigravity |
| :--- | :--- | :--- | :--- |
| `mode: always` | Import `AGENTS.md` from `CLAUDE.md` or [an unscoped rule](../reference/canonical-schema.md#claude-project-instructions) | `AGENTS.md` (frontmatter stripped, ordered by `priority` asc, then path) | `AGENTS.md` |
| `mode: glob` | `.claude/rules/<relPath>` (`paths:` YAML list) | Compact row in `AGENTS.md` `## Modular Rules Index` | Flat `.agents/rules/<slug>.md` (`trigger: glob`, braces expanded, `**/` prefixed) |
| `mode: on-demand` | `.claude/skills/rule-<slug>/SKILL.md` (`user-invocable: false`) or `index-only` | Compact row in `AGENTS.md` `## Modular Rules Index` | Flat `.agents/rules/<slug>.md` (`trigger: model_decision`) |
| `mode: manual` | `.claude/skills/rule-<slug>/SKILL.md` (`disable-model-invocation: true`) or `index-only` | Compact row in `AGENTS.md` `## Modular Rules Index` | Flat `.agents/rules/<slug>.md` (`trigger: manual`) |

For global-scope paths and `managed-section` behavior, see [Global Scope & Brownfield Migration](../workflows/global-and-migration.md). For full frontmatter and config field definitions, see [Canonical Schema & Frontmatter](../reference/canonical-schema.md).

## Bundled Provider References

Rulebook bundles 16 curated provider reference documents under `references/` (mounted read-only in the **Plugin References** bundle in this portal) and serves them through `docs_list`, `docs_read`, `docs_search`, and `docs_matrix` — plus MCP `resources/list` and `resources/read`. Every static finding returned by `rules_audit` cites a `rulebook://docs/...` URI for authoritative remediation guidance.

## Next Steps

- Follow [Quickstart](quickstart.md) to install Rulebook and initialize `.rules/` or `~/.config/rulebook/`.
- Read [Canonical Schema & Frontmatter](../reference/canonical-schema.md) and [CLI & MCP Reference](../reference/cli-and-mcp.md) for every field, flag, tool, and resource URI.
- Explore [Centralized Hubs & Packs](../workflows/hub-and-packs.md), [Projections, Budgets & CI](../workflows/projections-and-ci.md), [Global Scope & Brownfield Migration](../workflows/global-and-migration.md), and [Local Development & Testing](../workflows/local-development.md).
