---
description: "Keep canonical .rules/ and subscribed Rulebook hub projections synchronized"
mode: always
priority: 25
---

# Canonical Rulebook Discipline

- Treat `.rules/` and subscribed hub rules in `.rules/hub/` as the single source of truth; never hand-edit generated projections (`AGENTS.md`, `CLAUDE.md`, `.claude/rules/`, `.agents/rules/`).
- When a rule change applies across repositories, update `ryanhelms/rulebook-global-hub` (or your organization's `rulebook-hub`) and run `rulebook hub sync` to refresh subscriptions. The standalone `node .rules/sync.mjs` compiles local projections only.
- For repo-specific exceptions, add a local canonical rule in `.rules/` with `overrides: "hub/<origin-hub>/<relPath>"`.
- Run `npm run check:rules` (`node .rules/sync.mjs --check`) in CI, pre-commit, and before opening pull requests so compiled projections never drift.
