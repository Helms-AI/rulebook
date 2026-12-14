---
type: Guide
title: Quickstart
description: Install Rulebook in Claude Code, OpenAI Codex, or Google Antigravity and run your first init, hub subscription, sync, and audit.
status: stable
tags: [quickstart, install, init, sync, audit]
generated:
  by: rulebook/0.11.0
  at: "2026-12-14T03:00:38.806Z"
stale_after: "2027-06-12T03:00:38.806Z"
---

# Quickstart

Rulebook requires **Node.js `>=22`** (standalone `.rules/sync.mjs` runs on Node `18+`) with zero external runtime dependencies.

## 1. Install the Plugin

The GitHub repository is [Helms-AI/marketplace](https://github.com/Helms-AI/marketplace). Use its catalog alias `ryanhelms` when selecting `rulebook@helms-ai`.

### Claude Code

Inside a Claude Code session:

```bash
/plugin install rulebook --marketplace Helms-AI/marketplace
```

Or via the CLI:

```bash
claude plugin marketplace add Helms-AI/marketplace
claude plugin install rulebook@helms-ai
```

### OpenAI Codex

```bash
codex plugin marketplace add https://github.com/Helms-AI/marketplace
# Then enable rulebook@helms-ai via /plugins
```

### Google Antigravity

Copy `plugins/rulebook` from `Helms-AI/marketplace` (or clone `Helms-AI/rulebook`) into `~/.gemini/config/plugins/rulebook`, or register the checkout in `.agents/plugins.json`. Native `.antigravity-plugin/plugin.json` and `mcp_config.json` manifests are shipped at the plugin root.

## 2. Initialize Project or Global Rules

### Project scope (`.rules/`)

For greenfield repositories:

```bash
node scripts/rulebook.mjs init --repo . --embed-sync
```

`--embed-sync` writes a self-contained zero-dependency `.rules/sync.mjs` into the repository so CI runners and teammates without the plugin can verify drift via `node .rules/sync.mjs --check`.

If the repository already has `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.claude/rules/`, `.agents/rules/`, or `.cursor/rules/*.mdc`, preview and import them cleanly instead of starting blank:

```bash
node scripts/rulebook.mjs migrate --repo .
node scripts/rulebook.mjs migrate --repo . --apply
```

See [Global Scope & Brownfield Migration](../workflows/global-and-migration.md) for how `.codex/rules/*.rules` and `CLAUDE.local.md` are preserved untouched.

### Global scope (`~/.config/rulebook/`)

```bash
node scripts/rulebook.mjs init --global
```

Global initialization defaults to `managed-section` mode on `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, and `~/.gemini/config/AGENTS.md` so existing personal notes stay intact.

## 3. Author a Canonical Rule

Create or update a file-scoped rule via CLI (or MCP `rules_upsert`):

```bash
node scripts/rulebook.mjs upsert api-routes \
  --mode glob \
  --description "REST API validation and error handling rules" \
  --path "src/api/**/*.{ts,tsx}" \
  --body "# API Routes\n\nValidate all request DTOs before touching persistence."
```

Rulebook validates frontmatter and Claude brace budgets, writes `.rules/api-routes.md`, and immediately compiles `.claude/rules/api-routes.md`, `.agents/rules/api-routes.md`, and the Codex index row in `AGENTS.md`. See [Canonical Schema & Frontmatter](../reference/canonical-schema.md) for all frontmatter fields.

## 4. Optionally Subscribe to a Centralized Hub

Rulebook works without a hub. To use the public plugin rules shared by this repository and its website, subscribe to `plugin-full` from [ryanhelms/rulebook-global-hub](https://github.com/ryanhelms/rulebook-global-hub).

```bash
node scripts/rulebook.mjs hub subscribe \
  --hub rulebook-global-hub \
  --remote https://github.com/ryanhelms/rulebook-global-hub.git \
  --packs plugin-full
```

`hub subscribe` upserts a portable subscription into `.rules/config.json` v3 (`hubs: [...]`), pulls subscribed rules (plus any inherited parent hub rules) into `.rules/hub/<origin-hub>/`, updates `.rules/hub-lock.json` v2, and compiles all harness projections in one step. Repeat `hub subscribe` to layer multiple hubs in order, or inspect effective provenance and per-origin budgets with `node scripts/rulebook.mjs explain`. To refresh later:

```bash
node scripts/rulebook.mjs hub sync --fetch
```

See [Centralized Hubs & Packs](../workflows/hub-and-packs.md) for 1-to-many hub layering, hub-to-hub inheritance, policy locks, local overrides, and `hub_store` promotion.

## 5. Verify Projections & Harness Budgets

```bash
node .rules/sync.mjs --check
node scripts/rulebook.mjs audit --repo .
```

Commit `.rules/` together with the generated projections for your enabled harnesses. Claude imports `AGENTS.md` from `CLAUDE.md` by default. For plugin repositories, see [Claude project instructions](../reference/canonical-schema.md#claude-project-instructions) to move the import under `.claude/rules/` before running `claude plugin validate --strict .`.

## Related Documentation

- [Rulebook Overview](overview.md) — Architecture and cross-harness projection matrix
- [Projections, Budgets & CI](../workflows/projections-and-ci.md) — Harness limits, `managed-section` mode, and pre-commit/CI gates
- [CLI & MCP Reference](../reference/cli-and-mcp.md) — Complete catalog of all 37 MCP tools, 18 resources, and CLI commands
