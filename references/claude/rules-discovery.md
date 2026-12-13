---
provider: claude
topic: rules-discovery
title: "Claude Code: Rules Discovery, Scopes, Native AGENTS.md & Precedence"
summary: "Every instruction file scope in Claude Code (managed, user, project, local, subdirs, --add-dir), native AGENTS.md rules since v2.1.277, CLAUDE.local.md traps, compaction, and subagents."
tags:
  - claude
  - discovery
  - agents-md
  - claude-md
  - claude-local
  - precedence
  - compaction
  - subagents
verified: "2026-12-10"
sources:
  - "https://code.claude.com/docs/en/memory.md"
  - "https://code.claude.com/docs/en/claude-directory.md"
  - "https://code.claude.com/docs/en/sub-agents.md"
  - "https://code.claude.com/docs/en/worktrees.md"
---

# Claude Code: Rules Discovery, Scopes, Native AGENTS.md & Precedence

## Supported Scopes and Load Timing

| Scope | Paths | Load Timing |
| :--- | :--- | :--- |
| **Managed / Enterprise** | macOS `/Library/Application Support/ClaudeCode/CLAUDE.md`; Linux/WSL `/etc/claude-code/CLAUDE.md`; Windows `C:\Program Files\ClaudeCode\CLAUDE.md`; inline `claudeMd` key in `managed-settings.json` / MDM | Session start (cannot be excluded via `claudeMdExcludes` or `--setting-sources`) |
| **User / Global** | `~/.claude/CLAUDE.md`, `~/.claude/rules/**/*.md` (relocated by `CLAUDE_CONFIG_DIR`) | Unscoped at launch; `paths:` rules on demand (not loaded in Anthropic cloud sessions) |
| **Project & Ancestors** | `cwd` and every parent above `cwd` excluding filesystem root `/`: `CLAUDE.md`, `.claude/CLAUDE.md`, `.claude/rules/**/*.md` | Unscoped at launch; `paths:` rules on demand |
| **Local** | `CLAUDE.local.md` in `cwd` and ancestors (should be gitignored) | Session start (appended after `CLAUDE.md` at its directory level) |
| **Subdirectories under `cwd`** | `<subdir>/CLAUDE.md`, `<subdir>/CLAUDE.local.md`, `<subdir>/.claude/rules/**/*.md`, `<subdir>/AGENTS.md` | **Lazy (on demand)** when touching a file in `<subdir>` via `Read`, `Write`, `Edit`, `@`-mention, or single-file Bash reads (`cat`, `head`, `tail`, `sed -n`, `grep`) |
| **Explicitly ignored** | `AGENTS.local.md`, `AGENTS.override.md`, anything under `.agents/`, `/CLAUDE.md` (filesystem root), plugin-root `CLAUDE.md` | Never loaded |

## Native `AGENTS.md` Support (v2.1.277+) & Why `CLAUDE.md` (`@AGENTS.md`) Still Wins

Native `AGENTS.md` support is controlled by `pluginConfigs["cc-plugin-agents-md@builtin"].options.instructionFiles` (honored only in `~/.claude/settings.json`, `--settings`, or managed settings):

- **`claude-md-or-agents-md` (default)**: Reads `AGENTS.md` and `.claude/AGENTS.md` **only if** there is no `CLAUDE.md`, `.claude/CLAUDE.md`, or `CLAUDE.local.md` in `cwd` or any parent directory.
  - **Trap**: Adding a personal gitignored `CLAUDE.local.md` silently suppresses `AGENTS.md` under the default setting.
- **`claude-md-and-agents-md`**: Loads both `CLAUDE.md` and `AGENTS.md` together, and **automatically deduplicates** an `AGENTS.md` already imported via `@AGENTS.md` or symlinked from `CLAUDE.md`.
- **`claude-md`**: `CLAUDE.md` files only.
- **`managed-only`**: Managed policy + auto memory only at launch (note: subdir and `paths:` rules still lazy-load on demand).

Directly-read `AGENTS.md` also differs from `CLAUDE.md` in three ways: it does **not** fire `InstructionsLoaded` hooks, does **not** load from `--add-dir` even when `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1`, and external `@path` imports inside it do not show the approval dialog.

Rulebook projects default to a root `CLAUDE.md` containing `@AGENTS.md`. This import survives `CLAUDE.local.md`, fires `InstructionsLoaded` and works with `--add-dir` when enabled.

In plugin repositories, set `"claudeShim": "rules"` in `.rules/config.json` with Rulebook 0.8.0 or later. Sync generates `.claude/rules/rulebook-agent-instructions.md` with an unconditional `@../../AGENTS.md` import and removes an intact, tracked root shim. Keep the generated rule in the checkout and out of the packaged plugin.

## Delivery, Precedence, Compaction & Subagents

- **Additive concatenation (non-deterministic)**: Instructions inject as `<system-reminder>` blocks (broadest -> most specific: Managed -> User -> Ancestors -> `cwd` -> `CLAUDE.local.md`). Contradicting rules do not hard-override; resolve conflicts explicitly in `.rules/`.
- **HTML comments stripped**: Block-level `<!-- ... -->` comments are stripped on auto-injection (since v2.1.72), so rulebook's generated sentinel headers cost zero runtime tokens.
- **Compaction**: Launch-time root/ancestor `CLAUDE.md` and unscoped rules survive `/compact` (re-read fresh from disk). Subdirectory rules and `paths:` rules summarize away during compaction and reload on demand next time a matching file is touched.
- **Subagents & worktrees**: Custom subagents inherit launch-time rules unless `omitClaudeMd: true` (Explore/Plan skip launch-time rules). Subagents still lazy-load subdir and `paths:` rules when touching files. Worktree-isolated subagents inherit main-session launch rules and do not reload worktree-root `CLAUDE.md`.
