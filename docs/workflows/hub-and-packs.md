---
type: Guide
title: Centralized Hubs & Packs
description: Compose 1-to-many ordered hubs, cloneless streaming transports (GitHub, Gist, GitLab, SSH, Google Drive, S3, Cloudflare R2, HTTPS), single-user personal and team-shared hubs (rules + executable policies), hub-to-hub inheritance, cross-hub pack extends, strict policy locks, SHA-256 lockfiles, and local overrides.
status: stable
tags: [hub, streaming, github, gist, gitlab, ssh, gdrive, s3, r2, multi-hub, personal, team, policies, inheritance, packs, policy-locks]
generated:
  by: rulebook/0.8.0
  at: "2026-12-13T20:30:00Z"
stale_after: "2027-06-11T20:30:00Z"
---

# Centralized Hubs & Packs

Rulebook works standalone per project without any hub. For multi-repo organizations or layered personal/team standards, any project (`.rules/config.json` v3 `hubs[]`) or global scope (`~/.config/rulebook/config.json` v3 `global.hubs[]`) can compose **1 to many ordered git-backed hubs**, and hubs themselves can **inherit from parent hubs** (`rulebook-hub.json` v2 `extends`) and reference **cross-hub packs** (`<parent-hub>:<pack>`).

## Hub Repository Layout

Initializing a hub with `hub_init` (or `node scripts/rulebook.mjs hub init <dir>`) scaffolds `rulebook-hub.json` v2 (with optional `extends` and `requiredPacks`), `rules/{global,stacks,workflows}/`, `policies/`, `packs/base.json`, and an auto-maintained `README.md` catalog, auto-commits locally (never auto-pushes), and registers the hub in `~/.config/rulebook/config.json`.

The `plugin-full` pack in [ryanhelms/rulebook-global-hub](https://github.com/ryanhelms/rulebook-global-hub) resolves entirely within the public hub. The tree below shows the packs involved and the 16 rules and one policy they provide.

```text
rulebook-global-hub/
├── rulebook-hub.json
├── README.md
├── packs/
│   ├── base.json
│   ├── engineering-standards.json
│   ├── git-workflow.json
│   ├── plugin-core.json
│   ├── plugin-site.json
│   ├── plugin-site-full.json
│   └── plugin-full.json
├── policies/
│   └── git-guardrails.json
└── rules/
    ├── global/
    │   ├── core.md
    │   ├── docs-code-parity.md
    │   ├── documentation-standard.md
    │   ├── git-worktrees.md
    │   ├── security-no-secrets.md
    │   └── strict-typing-and-design-patterns.md
    ├── stacks/
    │   ├── helms-console-ui.md
    │   ├── plugin-authoring.md
    │   └── react-vite-plugin-site.md
    └── workflows/
        ├── cloudflare-static-deploy.md
        ├── git-branching.md
        ├── marketplace-vendoring.md
        ├── okf-documentation.md
        ├── pre-commit-docs-sync.md
        ├── release-and-versioning.md
        └── rulebook-sync-ci.md
```

### Composable Pack & Hub Inheritance

The examples below use separate hubs named `team-plugin-hub` and `org-base-hub`. Substitute hubs you maintain when editing inheritance or promoting a rule.

1. **1-to-many ordered hub subscriptions (`hubs: [...]`):** Subscribe a project or global scope to multiple hubs in order. `hub_subscribe` upserts by hub name by default, supports `--before` / `--after` / `--position` / `--replace`, and pairs with `hub unsubscribe <name>` and `hub reorder <h1,h2,...>`.
2. **Hub-to-hub inheritance (`rulebook-hub.json` v2 `extends`):** A specialized hub (such as `team-plugin-hub`) can extend one or more parent hubs (such as `org-base-hub`) using `hub_extend` / `node scripts/rulebook.mjs hub extend --hub <child> --parent <base> --remote <url> --packs base`.
3. **Intra-hub and cross-hub pack extends (`packs/<name>.json`):** Each pack declares `extends` (supporting local packs like `"base"` and cross-hub packs like `"org-base-hub:security"`) and `rules`. `resolvePackRulesAcrossGraph()` flattens packs deterministically, deduplicates rule paths, and rejects circular inheritance.

```bash
# Configure hub-to-hub inheritance and mandatory packs
node scripts/rulebook.mjs hub extend \
  --hub team-plugin-hub \
  --parent org-base-hub \
  --remote https://github.com/example-org/org-base-hub.git \
  --packs base \
  --required-packs plugin-core

# Subscribe a repository to multiple hubs in order
node scripts/rulebook.mjs hub subscribe --hub org-base-hub --packs base
node scripts/rulebook.mjs hub subscribe --hub team-plugin-hub --packs plugin-full --after org-base-hub
```

### Diamond Deduplication & Transitive Remote Resolution

- **Origin-hub materialization:** Pulled rules are always materialized under `.rules/hub/<origin-hub>/<relPath>` (or `~/.config/rulebook/rules/hub/<origin-hub>/<relPath>` globally). If two subscribed child hubs both inherit from `org-base-hub`, `org-base-hub` is resolved once, its packs are unioned, and its files are materialized once under `.rules/hub/org-base-hub/`.
- **Transitive remote caching:** When a child hub declares a parent's git `remote` URL inside `rulebook-hub.json` `extends`, consumers automatically clone/fetch the parent into `~/.config/rulebook/cache/<parent-hub>` without manually pre-registering every ancestor hub.
- **Ref conflict protection:** If two paths in the hub DAG pin the same ancestor hub to different git `ref` values, `resolveHubGraph` fails fast with `hub_ref_conflict` unless the consuming repo adds an explicit direct subscription pinning the winning `ref`.
- **Cycle detection:** Cycles in `rulebook-hub.json` `extends` fail fast with `hub_inheritance_cycle`.

## Hub Resolution Order

Rulebook reads and writes hubs by streaming only. `resolveHub` in `lib/hub.mjs` accepts two sources:

1. A `stream://` URI that an earlier call in the same process returned.
2. A streamable remote: `github`, `gist`, `gitlab`, `ssh`, `gdrive`, `s3`, `r2`, or `https`. The remote comes from the call (`--remote` / `hub_remote`), the subscription in `.rules/config.json`, or the machine hub registry, in that order.

Rulebook streams `rulebook-hub.json`, `packs/*.json`, `rules/**/*.md`, and `policies/*.json` into memory (`sourceType: "stream"`). It makes no `git clone`.

### Switched-off hub sources

Four older sources are switched off. Their code remains, but Rulebook does not use them:

| Source | Where it was set | What Rulebook does now |
| :--- | :--- | :--- |
| Explicit local hub directory | `--hub-path` / `hub_path` | Refuses with `hub_source_disabled` |
| Machine-local binding | `.rules/local.json` `hubLocalPaths.<hub>` | Ignores it, streams the remote, and warns |
| Registry path | `~/.config/rulebook/config.json` `hubs.<name>.path` | Ignores it, streams the remote, and warns |
| Relative path or `git` clone | `path` or `transport: "git"` on a subscription | Ignores it when a remote exists; otherwise refuses |

Set `RULEBOOK_HUB_SOURCES=all` to switch them back on for one command. `hub init <dir>` still scaffolds a hub directory, which you then publish to a remote.

### Guard against non-standard hub settings

A repository that still carries one of these settings gets the streamed hub, not the local copy. The guard reports the difference so it does not go unnoticed:

```bash
# Report this repository's non-standard hub settings (exit code 1 when the engine ignores any)
node scripts/rulebook.mjs hub doctor

# Remove local bindings and non-streaming transport values; report what needs a person
node scripts/rulebook.mjs hub doctor --fix

# Audit every repository this machine has registered
node scripts/rulebook.mjs hub doctor --all
```

| Finding | Meaning | `--fix` |
| :--- | :--- | :--- |
| `local_binding` | `.rules/local.json` binds a subscribed hub to a local checkout | Removes the binding |
| `unused_local_binding` | A binding names a hub this repository does not subscribe to | Removes the binding |
| `non_stream_transport` | A subscription sets `transport` to `git` or `local` | Removes `transport` |
| `subscription_path` | A subscription names a local `path` | Removes `path` when a remote exists |
| `missing_remote` | A subscription has no streamable remote anywhere | Needs a person |
| `unstreamable_remote` | No streaming transport can read the remote | Needs a person |
| `remote_mismatch` | The repository and the machine registry name different remotes | Needs a person |
| `registry_path` | The machine registry holds a local path for the hub | Needs a person |
| `transport_env_override` | `RULEBOOK_HUB_TRANSPORT` is set to `git` or `local` | Unset the variable |

`hub check` (`hub sync --check`) also fails on any finding the engine ignores, so CI catches it. `rules_status` reports the same findings under `project.hubSources`. The MCP tool is `hub_doctor`.

## Cloneless Multi-Provider Streaming Transports

Remote hubs do **not** require a local `git clone` or even a `git` binary. Rulebook includes zero-dependency in-memory `.tar` / `.tar.gz` (POSIX USTAR + PAX) and `.zip` (Store + Deflate) streaming codecs plus an AWS SigV4 request signer (`node:crypto`) so you can browse, subscribe, sync, and even **write/publish** rules and executable policies directly over remote APIs (`node scripts/rulebook.mjs hub transports` / `hub_register(action: "transports")`):

| Transport | URI / Shorthand Schemes | Auth Chain (Zero-Config) | Cloneless Write (`store` / `export-personal`) |
| :--- | :--- | :--- | :--- |
| **GitHub** (`github`) | `github:owner/repo[@ref][#subpath]`, `gh:owner/repo`, `https://github.com/owner/repo` | `RULEBOOK_GITHUB_TOKEN` -> `GITHUB_TOKEN` -> `gh auth token` -> `git credential fill` -> anonymous (`codeload`) | Atomic multi-file commit via Git Data Trees/Commits API |
| **GitHub Gist** (`gist`) | `gist:<gistId>[@rev]`, `https://gist.github.com/<user>/<gistId>` | Same GitHub token chain -> anonymous (public/secret Gist URL) | Single-request `PATCH /gists/{id}` (`/` encoded as `__`; synthesizes virtual `base` pack if manifest omitted) |
| **GitLab** (`gitlab`) | `gitlab:group/repo[@ref][#subpath]`, `gl:group/repo`, `https://gitlab.com/group/repo` | `RULEBOOK_GITLAB_TOKEN` -> `GITLAB_TOKEN` -> `git credential fill` -> anonymous | Atomic multi-file commit via `/api/v4/projects/{id}/repository/commits` |
| **OpenSSH** (`ssh`) | `ssh://[user@]host[:port]/path[@ref][#subpath]`, `ssh:[user@]host:/path`, `user@host:repo.git` | `ssh-agent` / `~/.ssh/config` (`BatchMode=yes` streaming `git archive` or `tar -cf -`) | Streams USTAR tar over `ssh` stdin (`tar -xf -` + auto `git commit` if remote `.git` exists) |
| **Google Drive** (`gdrive`) | `gdrive:<id>`, `gdrive://folder/<id>`, `https://drive.google.com/drive/folders/<id>`, `.../file/d/<id>/view` | `RULEBOOK_GDRIVE_TOKEN` -> `GOOGLE_OAUTH_ACCESS_TOKEN` -> `GOOGLE_API_KEY` -> `gcloud auth` -> zero-auth shared `.tar.gz`/`.zip` link | Drive v3 folder file multipart upsert or archive bundle `PATCH` |
| **AWS S3** (`s3`) | `s3://bucket/hub.tar.gz`, `s3://bucket/prefix/[#subpath]` | `AWS_ACCESS_KEY_ID` + `AWS_SECRET_ACCESS_KEY` (SigV4) -> anonymous public bucket | SigV4 `PUT` bundle or per-file prefix objects |
| **Cloudflare R2** (`r2`) | `r2://bucket/hub.tar.gz`, `r2://bucket/prefix/?account_id=<id>` | `R2_ACCESS_KEY_ID` + `R2_SECRET_ACCESS_KEY` + `R2_ACCOUNT_ID` (SigV4) | SigV4 `PUT` bundle or per-file prefix objects |
| **HTTPS** (`https`) | `https://example.com/hub.tar.gz`, `.../hub.zip`, `.../rulebook-hub.json` | `RULEBOOK_HTTP_BEARER_TOKEN` -> anonymous | Read-only CDN / Cloudflare Pages / Workers stream |

```bash
# Stream a private personal GitHub hub on a new machine with zero git clone
node scripts/rulebook.mjs bootstrap --global --personal-remote github:example-user/personal-rulebook-hub

# Export local ~/.config/rulebook/{rules,policies} directly to GitHub or a secret Gist without creating a local clone
node scripts/rulebook.mjs hub export-personal --remote github:example-user/personal-rulebook-hub --name example-user-personal

# Browse or subscribe to SSH, Google Drive, Cloudflare R2, or GitLab hubs in memory
node scripts/rulebook.mjs hub browse --remote ssh://user@rules.example.com/srv/rulebook-hub
node scripts/rulebook.mjs hub subscribe --remote gdrive://folder/1AbCdEfGhIjKlMn --packs base
node scripts/rulebook.mjs hub subscribe --remote r2://helms-rules/org-hub.tar.gz --packs engineering-standards
```

## Portable Subscription & Lockfile v2

- Committed `.rules/config.json` v3 stores only portable hub subscription fields inside `hubs[]` (`enabled`, `name`, `remote`, optional `ref`, `packs`, `include`, `exclude`) — **never** machine-specific absolute or `~/` paths. Give every subscription a streamable `remote`. A `--hub-path` / `hub_path` subscription is refused unless `RULEBOOK_HUB_SOURCES=all` is set.
- `rules_audit` reports an error (`hub_absolute_path_in_config`) if an absolute, `~/`, or Windows drive path is ever committed into `.rules/config.json`.
- `hub_sync` (and `hub_subscribe` with default `pull: true`) resolves the full hub DAG, writes `.rules/hub-lock.json` **v2** (storing `resolvedOrder`, per-hub metadata/commits, and per-file `originHub`, `source`, `sha256`, and `locked` flags), prunes unsubscribed hub files, and immediately compiles all harness projections.
- Because `resolvedOrder` and `locked` metadata are persisted in `hub-lock.json` v2, standalone `.rules/sync.mjs --check` enforces identical layer precedence and policy locks completely offline in CI without network access or git checkouts.

## Automatic Delivery of Hub Changes

When a hub rule changes, Rulebook brings every subscribing repository up to date. It writes to a repository only when the change alters that repository's files.

### What starts a delivery

| Trigger | When |
| :--- | :--- |
| A hub write made with Rulebook | After `hub store`, `hub store-policy`, `hub extend`, `hub push`, and `hub export-personal` (MCP: `hub_store`, `hub_extend`, `hub_sync` push, `hub_init` from global) |
| A hub change made elsewhere | The shared remote check finds a new hub commit (see [Lifecycle events](#lifecycle-events-and-the-shared-remote-check)) |
| The hub's own workflow | On every push to the hub's default branch (see [Hub workflow](#hub-workflow-for-changes-made-on-github)) |
| A person | `node scripts/rulebook.mjs hub fanout [--hub <a,b>] [--dry-run]` |

### Which repositories receive it

Rulebook delivers to GitHub repositories from two lists:

- **Local checkouts** this machine has registered that subscribe to the hub. Rulebook reads each checkout's `origin` remote.
- **`subscribers`** in the hub's `rulebook-hub.json`: an array of `"owner/name"` strings. The hub workflow uses this list, because a CI runner has no machine registry.

`hub subscribers [--hub <a,b>] [--fetch]` prints the combined list.

### How a repository is checked and updated

1. **One batched read.** One GraphQL request per 25 repositories returns each default branch head, its permissions, `.rules/config.json` and `.rules/hub-lock.json`.
2. **Filter.** Rulebook skips a repository that is archived, has no `.rules/config.json`, does not subscribe to the hub, sets `hubSync.delivery` to `off`, needs a newer Rulebook than the one running, gives the token no write access, or already holds the hub's current files. A skipped repository costs no further request.
3. **Plan.** Rulebook streams the repository, runs the same pull and projection compile as `hub sync` in a temporary copy, and compares the result. A hub commit that changes no file in this repository ends here.
4. **Deliver.** Rulebook commits the changed files with the Git Data API. It keeps file modes and leaves out new files the repository git-ignores.

### Delivery ladder

Rulebook tries each step in order and stops at the first that works, so the update reaches the default branch as fast as the repository allows:

| Step | Result status | When |
| :--- | :--- | :--- |
| Commit to the default branch | `committed` | The branch accepts a direct push |
| Pull request, merged at once | `pr-merged` | The branch requires a pull request |
| Pull request set to auto-merge | `pr-auto-merge` | Checks must pass first and the repository allows auto-merge |
| Pull request left open | `pr-open` | Checks or reviews must pass and auto-merge is off; a person merges it |

The pull request uses one rolling branch, `rulebook/hub-sync`. A second run for the same hub commit reuses the open pull request and its commit, so its checks do not restart. A commit to the default branch triggers that repository's own workflows, as any commit does.

### Settings

Machine-wide settings live under `hubSync` in `~/.config/rulebook/config.json`:

| Key | Default | Meaning |
| :--- | :--- | :--- |
| `onChange` | `"auto"` | `auto` uses the delivery ladder. `pr` always opens a pull request and leaves it. `notify` writes nothing and tells terminals an update is available. `off` disables delivery. |
| `localPull` | `"safe"` | After a delivery lands, fast-forward a local checkout that is on the default branch with no uncommitted change. `off` never touches a checkout. |
| `checkIntervalSeconds` | `300` | Shortest time between shared remote checks (minimum 60). |
| `branch` | `"rulebook/hub-sync"` | Branch used for delivery pull requests. |
| `rateLimitReserve` | `200` | Delivery stops when fewer GitHub requests than this remain. |

One repository can choose its own mode with `"hubSync": { "delivery": "auto" | "pr" | "notify" | "off" }` in its committed `.rules/config.json`. `hub fanout --delivery <mode>` overrides both for one run.

### GitHub request limits

- Unchanged repositories cost one share of a batched GraphQL request.
- The shared remote check sends one conditional request per hub. GitHub answers `304 Not Modified` when nothing moved, which does not count against the limit.
- Writes run one at a time with a one-second pause (`RULEBOOK_GITHUB_WRITE_DELAY_MS`).
- On `429`, `retry-after`, an exhausted limit or a secondary rate limit, Rulebook stops, records the wait, and sends nothing until it is over.

### Lifecycle events and the shared remote check

Every harness calls one function, `onLifecycleEvent`, at each lifecycle point it offers. The call reads a few local files, never waits on the network, and returns the update lines this terminal has not shown yet.

| Harness | Lifecycle points |
| :--- | :--- |
| Claude Code | Session start, a 30-second timer, and each submitted prompt (`hooks/register.tsx`) |
| Antigravity | `SessionStart` and `PostToolUse` command hooks (`scripts/hook.mjs`) |
| Codex, Cursor, Copilot, Windsurf | MCP server start and every Rulebook MCP tool call |
| Any shell | `node scripts/rulebook.mjs hub notices` |

The same call starts the remote check when it is due. All sessions on a machine share one schedule and one lease, so one detached process (`hub refresh`) checks, however many sessions are open. `hub runs` lists recent deliveries.

### One-line updates in terminals

Each terminal that was open when its repository received an update shows one line, once:

```text
rulebook: 1 rule file updated from team-hub · committed to main bf799b9 · pulled here
rulebook: 1 rule file updated from team-hub · committed to main bf799b9 · run git pull here (not pulled: uncommitted changes)
rulebook: 1 rule file updated from team-hub · merged PR #1 into main · run git pull here
rulebook: 1 rule file from team-hub waiting · PR #1 merges itself when checks pass
rulebook: 1 rule file from team-hub waiting · PR #1 needs a person: https://github.com/acme/app/pull/1
rulebook: rules updated here · 1 changed from team-hub · global/testing.md
rulebook: hub config here differs from the standard · 1 finding, 1 ignored by the engine · run rulebook hub doctor --fix
```

| Surface | How the line appears |
| :--- | :--- |
| Claude Code in a terminal | A dim transcript line (`$.ui.log`), not sent to the model |
| Claude desktop app, VS Code | The host receives the same line as a `ui_log` message. Claude is also told with the next prompt and passes the line on, so it reaches the person even where a host does not draw log lines. |
| Antigravity | The hook prints the line |
| Codex, Cursor, Copilot, Windsurf | `hubNotices` on the next Rulebook MCP tool result |

Set `RULEBOOK_NO_HUB_NOTICES=1` to switch the lines off. Set `RULEBOOK_HUB_FANOUT=off` to switch off automatic delivery and the remote check; `inline` runs delivery before the triggering command returns, and `background` (the default) runs it in a detached process.

### Hub workflow for changes made on GitHub

A rule merged in the hub on github.com reaches subscribers through the hub's own workflow:

```bash
# Print the workflow; commit it to the hub as .github/workflows/rulebook-fanout.yml
node scripts/rulebook.mjs hub workflow --hub team-hub --engine-ref <commit-or-tag>
```

1. List each subscriber as `"owner/name"` under `subscribers` in `rulebook-hub.json`.
2. Create the Actions secret `RULEBOOK_FANOUT_TOKEN`: a token that can read the hub and write contents and pull requests in every subscriber.
3. Pin `--engine-ref` to a commit or tag of the Rulebook engine that includes `hub fanout`. The workflow runs that code with the token, so do not follow a branch.

The workflow runs `hub fanout --hub <name> --remote github:<hub repository> --origin workflow`. It uses the same delivery ladder.

## Storing & Promoting Rules (`hub_store`)

You can write new rules directly to your own hub or promote an existing project rule from `.rules/`.

```bash
# Promote a local project rule into the hub, add to a pack, and link locally
node scripts/rulebook.mjs hub store \
  --hub team-plugin-hub \
  --from-repo-rule stacks/react-vite-plugin-site.md \
  --pack plugin-site \
  --link-local
```

`hub_store` validates frontmatter and Claude brace budgets, supports `--locked` (policy locks), `--overrides <parent-hub>/<relPath>` (child hub overrides), and `--pack-extends <parent-hub>:<pack>` (cross-hub pack extends), strips repo-local `hub/...` overrides during promotion, updates `packs/<pack>.json` and hub `README.md`, and **auto-commits locally by default** (`commit: true`, never auto-pushes). Passing `--link-local` (`link_local: true`) deletes the promoted local file, adds the rule to that hub's `include`, and pulls it back via `.rules/hub/<hub>/`.

## Layer Precedence, Policy Locks & Overrides

### Deterministic Precedence & Coexistence

Rulebook resolves layers in strict ascending precedence recorded in `hub-lock.json` v2 `resolvedOrder`:

```text
parent hub  <  child hub  <  later subscribed hub  <  repo local (.rules/)
```

- **Generic filenames coexist across hubs:** Two different hubs can both ship `global/core.md` without colliding — both are projected cleanly with distinct flat slugs (`hub--hub-a--global--core` vs `hub--hub-b--global--core`).
- **Explicit replacement only:** A higher-precedence rule replaces a lower-precedence hub rule only when it declares `overrides: "hub/<hub>/<relPath>"` (or child-hub shorthand `"<parent-hub>/<relPath>"`) **or** shares the same explicit frontmatter `id:`.

### Strict Policy Locks (`locked: true` & `requiredPacks`)

- **`locked: true` frontmatter:** Any rule marked `locked: true` in a hub cannot be bypassed downstream:
  - Excluding it via `exclude` in a child hub or repo subscription fails sync/audit with `locked_rule_excluded`.
  - Targeting it via `overrides` or matching `id:` fails sync/audit with `locked_rule_override_attempt` (including offline in `.rules/sync.mjs`).
  - Hand-editing the materialized file under `.rules/hub/<hub>/` fails with `locked_rule_tampered` (even with `--force`).
- **`requiredPacks` in `rulebook-hub.json`:** Packs listed under `requiredPacks` are always pulled whenever a hub is subscribed directly or inherited through `extends`.

### Provenance & Per-Origin Budgets (`rules_explain`)

Inspect the resolved hub DAG, exact layer order, override chains, policy lock checks, and per-origin byte/line/token contribution (`budgetByOrigin`) at any time:

```bash
node scripts/rulebook.mjs explain --repo .
node scripts/rulebook.mjs explain --repo . --rule core
```

### Safe Local Overrides & Conflict Protection

**Never edit materialized files under `.rules/hub/<origin-hub>/` directly.** If a pulled file's SHA-256 differs from `hub-lock.json`, `hub_sync` refuses to overwrite or delete it unless `--force` (`force: true`) is passed (and refuses even with `--force` if `locked: true`), and `rules_audit` flags `hub_local_modification` or `locked_rule_tampered`.

To customize a non-locked hub rule for one repository (or in a child hub), create a higher-precedence canonical rule that either:

1. Declares `overrides: "hub/<origin-hub>/<relPath>"` (repo local) or `overrides: "<parent-hub>/<relPath>"` (child hub), or
2. Uses the same explicit frontmatter `id:` as the target rule.

During compilation (`resolveValidRulesWithOverrides`), the higher-precedence rule replaces the target rule across every harness while `hub_sync` continues tracking upstream updates without conflict.

## Dedicated Single-User Personal & Team-Shared GitHub Repositories

Hub repositories distribute **both** Markdown rules (`rules/**/*.md`) and executable security policies (`policies/*.json` listed in `packs/<pack>.json` `policies: [...]`), enabling clean separation between personal preferences and shared team standards:

1. **Single-User Personal GitHub Repository (`hub export-personal` & `bootstrap --personal-remote`):**
   - Export your local `~/.config/rulebook/{rules,policies}` into a dedicated private GitHub repository and link `global.hubs[]` automatically (with timestamped backup and zero double-loading):
     ```bash
     # Machine A: export global personal rules/policies & push to your private GitHub repo
     node scripts/rulebook.mjs hub export-personal ~/GitHub/<user>/personal-rulebook --name personal --remote git@github.com:<user>/personal-rulebook.git
     node scripts/rulebook.mjs hub push --hub personal

     # Machine B: 1-command onboarding on a fresh laptop or cloud devbox
     node scripts/rulebook.mjs bootstrap --global --personal-remote git@github.com:<user>/personal-rulebook.git
     ```
   - Personal rules and policies compile into your global harness homes (`~/.claude/`, `~/.codex/`, `~/.gemini/config/`, `~/.copilot/`) without touching any shared repository's `.rules/config.json` or `AGENTS.md`.
2. **Team & Org Shared GitHub Repositories (`hub store-policy` & Layered `extends`):**
   - Store shared rules (`hub_store`) and executable `PreToolUse` / Codex Starlark policies (`hub_store` with `policy_id` / `from_policy_id`, or CLI `rulebook hub store-policy`) into a team or org GitHub repo, optionally marking mandatory policies `locked: true`.
   - When an engineer works inside a team project, **Org locked policies + Team rules/policies + Personal global rules/policies** evaluate together seamlessly while keeping committed repo files 100% team-clean.

## Related Documentation

- [Canonical Schema & Frontmatter](../reference/canonical-schema.md) — Exact `hub` subscription object, `hub-lock.json`, and `overrides` frontmatter specification
- [Optimization, Machine Registry & Lifecycle Nudges](optimization-and-hygiene.md) — Automated `refactorHubInheritance`, cross-scope deduplication, and multi-target wizard
- [Projections, Budgets & CI](projections-and-ci.md) — Hub freshness checks inside `rules_audit` and CI drift gates
- [Global Scope & Brownfield Migration](global-and-migration.md) — Subscribing `~/.config/rulebook/` global scope to a centralized hub
- [Quickstart](../getting-started/quickstart.md) — End-to-end subscribe, pull, and audit walkthrough
- [CLI & MCP Reference](../reference/cli-and-mcp.md) — Full parameters for `hub_init`, `hub_extend`, `hub_register`, `hub_browse`, `hub_store`, `hub_subscribe`, `hub_sync`, and `rules_explain`
