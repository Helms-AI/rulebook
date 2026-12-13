---
provider: claude
topic: plugins
title: "Claude Code: Plugin Packaging, Manifests & Rule Delivery Patterns"
summary: "Claude Code plugin layout (.claude-plugin/plugin.json), supported components, why plugins cannot ship rules/ or root CLAUDE.md, and how plugins deliver instructions via skills, hooks, output styles, or mods."
tags:
  - claude
  - plugins
  - manifest
  - skills
  - hooks
  - mods
  - marketplace
verified: "2026-12-10"
sources:
  - "https://code.claude.com/docs/en/plugins/components.md"
  - "https://code.claude.com/docs/en/plugins/manifest-reference.md"
  - "https://code.claude.com/docs/en/plugins/host-marketplace.md"
  - "https://code.claude.com/docs/en/plugins/create.md"
  - "https://code.claude.com/docs/en/plugins/loading.md"
  - "https://code.claude.com/docs/en/skills.md"
---

# Claude Code: Plugin Packaging & Rule Delivery

## Supported Components (`.claude-plugin/plugin.json`)

- **Supported**: `skills/` (`skills/<name>/SKILL.md`), `commands/` (legacy), `agents/` (subagents; ignores `permissionMode`, `hooks`, `mcpServers`, `initialPrompt`), `hooks/hooks.json` (+ JS/TS mod `modules`), `.mcp.json` (MCP servers + channels), `.lsp.json`, `output-styles/`, `workflows/`, `themes/`, `monitors/monitors.json`, `userConfig`, `bin/` (note: **`bin/` is rejected by `claude.ai` / Cowork sync** — avoid `bin/` in cross-surface plugins).
- **No `rules/` component**: There is no `rules/` folder and no `rules` key in `.claude-plugin/plugin.json` (unknown keys trigger a `claude plugin validate` warning).
- **Plugin-root `CLAUDE.md` is ignored**: Both `plugins/components.md` and `plugins/manifest-reference.md` state that `CLAUDE.md` at a plugin root is never loaded as context and triggers a `claude plugin validate` warning.

## How Claude Code Plugins Deliver Guidance or Manage Repo Rules

1. **Skills (`skills/<name>/SKILL.md`) — Primary Mechanism**:
   - Supports the exact same `paths:` frontmatter as `.claude/rules/` (relative to primary working directory) for path-scoped automatic activation.
   - `user-invocable: false` creates background model-invoked knowledge hidden from `/`.
   - `disable-model-invocation: true` restricts a skill to explicit `/plugin:skill` invocation.
   - Substitutions: `${CLAUDE_PLUGIN_ROOT}`, `${CLAUDE_PLUGIN_DATA}`, `${user_config.KEY}`.
2. **Hooks (`hooks/hooks.json`)**:
   - Register automatically when the plugin loads.
   - `PreToolUse` / `PostToolUse` / `Stop` enforce deterministic rules that cannot be bypassed.
   - `SessionStart` / `UserPromptSubmit` can emit `hookSpecificOutput.additionalContext` (plus `reloadSkills: true`).
3. **Output Styles (`output-styles/*.md`)**:
   - Plugin-only `force-for-plugin: true` applies automatically while enabled (`keep-coding-instructions: true` retains default engineering guidance).
4. **Mods (JS/TS `modules` in `hooks/hooks.json`)**:
   - In-process `prompt.submit` / `prompt.section` hooks (how built-in `cc-plugin-agents-md@builtin` works).
5. **Repo rule scaffolding**:
   - Claude Code has no declarative plugin lifecycle field that writes `.claude/rules/` into target repos; use an explicit init skill/MCP tool (`rulebook-init` / `rules_init`).

## Marketplace Cache & Symlink Rules

- Relative symlinks inside the plugin root are preserved in `~/.claude/plugins/cache/`.
- Symlinks targeting elsewhere in the same marketplace are dereferenced (copied).
- Symlinks targeting outside the marketplace are skipped for security.
- Validate with `claude plugin validate --strict <plugin-dir>` (note: in `Helms-AI/marketplace`, vendored/marketplace plugins omit `version` in shipped `.claude-plugin/plugin.json` so `claude plugin update` follows commits).

## Local Development & Zero-Install Debugging

- **Session-only live load (official best practice)**: `claude --plugin-dir /path/to/plugin` (or `CLAUDE_CODE_PLUGIN_DIRS=/path/to/plugin` when flags cannot be passed). Also accepts a parent folder of plugins (each immediate child with `.claude-plugin/plugin.json` loads as `<name>@inline`).
- **Precedence**: `--plugin-dir` / `CLAUDE_CODE_PLUGIN_DIRS` (`@inline`) loads in place directly from disk and silently overrides a same-named installed marketplace plugin (unlike `~/.claude/skills/<name>` `@skills-dir`, which loses to installed marketplace copies).
- **Hot reload & diagnostics**: Edit files on disk and run `/reload-plugins` in-session; inspect with `/plugin` (**Installed** and **Errors** tabs), `/mcp`, `claude --plugin-dir <path> plugin list`, `claude --debug`, and `claude plugin eval`.
- **Root `.mcp.json` caveat**: When running `claude --plugin-dir .` inside a plugin repo that has a root `.mcp.json`, Claude Code may also treat `.mcp.json` as a project MCP config; launch against a target test workspace (`cd /target && claude --plugin-dir /path/to/plugin`) or disable the project duplicate in gitignored `.claude/settings.local.json`.
