---
provider: cross-provider
topic: index
title: "Cross-Provider Rules & Plugin Compatibility Matrix"
summary: "Side-by-side comparison of rules discovery, frontmatter, globs, budgets, symlinks, execpolicy, and plugin packaging across Claude Code, OpenAI Codex, and Google Antigravity."
tags:
  - matrix
  - cross-provider
  - claude
  - codex
  - antigravity
  - canonical-rules
  - translation
verified: "2026-12-10"
sources:
  - "https://code.claude.com/docs/en/memory.md"
  - "https://learn.chatgpt.com/docs/agent-configuration/agents-md.md"
  - "https://learn.chatgpt.com/docs/agent-configuration/rules.md"
  - "https://antigravity.google/docs/rules.md"
---

# Cross-Provider Rules & Plugin Compatibility Matrix

Use this index before creating, updating, or migrating rules so every canonical rule in `.rules/` compiles cleanly across **Claude Code**, **OpenAI Codex**, and **Google Antigravity**.

## Capability Comparison

| Capability | Claude Code (v2.1.341) | OpenAI Codex (0.173.0) | Google Antigravity |
| :--- | :--- | :--- | :--- |
| **Root always-on file** | `CLAUDE.md`, `.claude/CLAUDE.md`, native `AGENTS.md` (v2.1.277+, suppressed by `CLAUDE.local.md` under default setting) | `AGENTS.md`, `AGENTS.override.md`, bare-filename `project_doc_fallback_filenames` | `AGENTS.md`, `GEMINI.md`, `.agents/AGENTS.md`, `.agents/GEMINI.md` |
| **Modular Markdown rules folder** | `.claude/rules/**/*.md` (recursive) | **None** (`.codex/rules/*.rules` is Starlark execpolicy only; `.md` files are ignored) | `.agents/rules/*.md` (**flat 1-level**; nested dirs require `.agents/rules.json`) |
| **Frontmatter in modular rules** | Optional; reads **only `paths:`** (array or comma string; brace expansion up to 1,000 patterns / 4 MiB); no `paths:` = always-on | N/A (`AGENTS.md` is injected raw verbatim — frontmatter is **not** stripped) | **Mandatory `trigger:`** (`always_on`, `model_decision`, `glob`, `manual`); missing/invalid `trigger` = **silently discarded**; `globs:` must be a single comma-separated string, no braces, `**/` prefix on workspace paths |
| **Subfolder rules below repo root** | Yes (lazy-loaded on Read/Write/Edit/single-file Bash reads) | Root -> CWD when started in subdir; closest `AGENTS.md` in PR review | **No** (strictly CWD -> repo root; rely on root `trigger: glob` rules) |
| **File includes** | `@path/to/file` (inlines up to 4 hops, raw) | None | `@[label](path)` (inlines and strips YAML frontmatter); `@filename` (canonical path pointer, no inline) |
| **Size / token caps** | Recommend `< 200` lines; 4 MiB hard skip; 40k–200k char lazy-load cap | **32 KiB (`32,768` B)** combined across all project `AGENTS.md` files | **24 KB (`24,000` B)** per file + **20,000-token** aggregate global + `always_on` budget |
| **Command execution policy** | `settings.json` permissions + `PreToolUse` hooks | `.codex/rules/*.rules` (Starlark `prefix_rule`) + `requirements.toml` | Permissions + `hooks.json` |
| **Plugin manifest & MCP** | `.claude-plugin/plugin.json` + `.mcp.json` (`skills/`, no `rules/`) | `.codex-plugin/plugin.json` or portable `plugin.json` + `.mcp.json` (`skills/`, no `rules/`) | `.antigravity-plugin/plugin.json` + `mcp_config.json` (`skills/`, `rules/`, root `hooks.json`) |

## Canonical Rulebook Translation Rules

| Canonical `mode` (`.rules/*.md`) | Claude Code | OpenAI Codex | Google Antigravity |
| :--- | :--- | :--- | :--- |
| **`always`** | Import `AGENTS.md` from `CLAUDE.md` or an unscoped project rule | `AGENTS.md` | `AGENTS.md` |
| **`glob`** | `.claude/rules/<relPath>` (`paths:` YAML array) | Compact row in `AGENTS.md` `## Modular Rules Index` | Flat `.agents/rules/<slug>.md` (`trigger: glob`, braces expanded, `**/` prefixed, quoted comma `globs:`) |
| **`on-demand`** | `.claude/skills/rule-<slug>/SKILL.md` (`user-invocable: false`) | Compact row in `AGENTS.md` `## Modular Rules Index` | Flat `.agents/rules/<slug>.md` (`trigger: model_decision`, quoted `description:`) |
| **`manual`** | `.claude/skills/rule-<slug>/SKILL.md` (`disable-model-invocation: true`) | Compact row in `AGENTS.md` `## Modular Rules Index` | Flat `.agents/rules/<slug>.md` (`trigger: manual`, quoted `description:`) |

## Top Cross-Provider Traps

1. **Never put Markdown rules in `.codex/rules/`** — Codex ignores `.md` files there and only parses Starlark `*.rules` files (`rulebook://docs/codex/execpolicy-rules`).
2. **Never symlink `.agents/rules/` directly to `.claude/rules/`** — Antigravity `model_decision` and `manual` rules lack `paths:`, causing Claude to load them always-on, while Claude `paths:` rules lack `trigger:`, causing Antigravity to discard them silently.
3. **Never emit `always` rules to both `AGENTS.md` and `.agents/rules/` or `.claude/rules/`** — doing so double-loads every always-on rule in Antigravity and Claude.
4. **Import `AGENTS.md` once** from the default root `CLAUDE.md` or use `"claudeShim": "rules"` for plugin repositories (`rulebook://docs/claude/rules-discovery`).
5. **Commit generated projections** — Claude Cloud sessions, Antigravity Remote Agents, and Codex PR review read committed git files only.

## Global Scope & Optional Centralized Hub Repositories

- **Global scope (`~/.config/rulebook/`, honoring `RULEBOOK_HOME` and `XDG_CONFIG_HOME`)**:
  - Canonical global rules live in `~/.config/rulebook/rules/` and project safely into `~/.claude/CLAUDE.md` + `~/.claude/rules/rulebook/` + `~/.claude/skills/rule-*/SKILL.md`, `~/.codex/AGENTS.md`, and `~/.gemini/config/AGENTS.md` + `~/.gemini/config/rules/rulebook--*.md`.
  - Global root files default to `managed-section` (`<!-- rulebook:begin -->` … `<!-- rulebook:end -->`) so personal notes are never overwritten.
- **Optional centralized hub repository**:
  - Dedicated user-selected git repo (`rulebook-hub.json`, `rules/**/*.md`, composable `packs/*.json`) registered in `~/.config/rulebook/config.json`.
  - Subscribed rules materialize into `.rules/hub/<hub>/` (or `~/.config/rulebook/rules/hub/<hub>/`) with SHA-256 locking in `hub-lock.json` so Cloud, Remote Agents, Windows, and PR review work identically without symlinks or external imports.
  - Project `.rules/config.json` references hubs by logical `name` (or relative path / git `remote`), never machine-specific absolute paths. Local rules can cleanly override pulled hub rules via `overrides: "hub/<hub>/<rel>"`.

## Provider Reference Catalog

- **Claude Code**: `rules-discovery`, `modular-rules`, `imports-and-symlinks`, `budgets-and-auditing`, `plugins`
- **OpenAI Codex**: `agents-md`, `modular-and-skills`, `execpolicy-rules`, `budgets-and-limits`, `plugins`
- **Google Antigravity**: `rules-discovery`, `modular-rules`, `manifests-and-includes`, `budgets-and-limits`, `plugins`
