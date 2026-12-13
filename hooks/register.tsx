// Claude Code Mod adapter for Rulebook.
// Shares its hub engine, cloneless multi-provider streaming, optimization scorecard,
// executable policies, and network graph with Google Antigravity's Rulebook Network Dashboard.
//
// Copy follows the Helms console voice: short, literal, present tense. Views are numbered
// (`01 // topology`), states print as `key: value`, buttons are sentence-case verb phrases.
import type { Register } from 'claude-code'

import type { RulebookTabId } from '../types'
import {
  type Dollar,
  PANE_ID,
  PANE_TITLE,
  clip,
  errorMessage,
  pollHubNotices,
  readPaneState,
  refreshNetwork,
  renderAsciiProgressBar,
  runApplyQuickWins,
  runSyncAll,
  updatePaneState,
} from './client'
import { checkBashRulebookGuard } from './guard'

/** One numbered view of the pane. `label` is the full console label, e.g. `01 // topology`. */
interface RulebookTabDescriptor {
  readonly id: RulebookTabId
  readonly label: string
}

const TABS: readonly RulebookTabDescriptor[] = [
  { id: 'network', label: '01 // topology' },
  { id: 'hubs', label: '02 // hubs' },
  { id: 'rules', label: '03 // rules' },
  { id: 'workspaces', label: '04 // scopes' },
]

/** `Apply 1 quick win`, `Apply 2 quick wins`. */
const quickWinLabel = (count: number): string => `Apply ${count} quick win${count === 1 ? '' : 's'}`

/** The literal `key: value` summary every surface prints. */
const summaryLine = (st: {
  readonly hubCount: number
  readonly packCount: number
  readonly ruleCount: number
  readonly policyCount: number
  readonly overallScore: number
}): string =>
  `hubs: ${st.hubCount} · packs: ${st.packCount} · rules: ${st.ruleCount} · policies: ${st.policyCount} · hygiene: ${st.overallScore}/100`

/** How often the session asks for hub rule updates. Each ask reads a few local files. */
const HUB_NOTICE_POLL_MS = 30_000

/** The running poll, so a second session start replaces it instead of adding another. */
let hubNoticePoll: ReturnType<Dollar['clock']['every']> | undefined

/** Print each hub rule update as one dim transcript line. Advisory: a failure prints nothing. */
const showHubNotices = async ($: Dollar): Promise<void> => {
  try {
    for (const line of await pollHubNotices($)) $.ui.log(line)
  } catch {
    // The MCP server may still be starting; the next poll tries again.
  }
}

/** The longest a submitted prompt waits for the hub update check. */
const HUB_NOTICE_PROMPT_WAIT_MS = 400

/** Updates the model has not been told yet. A check that answers late keeps its lines here. */
let heldModelNotices: string[] = []

/**
 * The hub rule updates the model has not been told about. The model reads its rules once,
 * at session start, so it has to hear when they change. It also lets Claude tell the person
 * on a surface that does not draw log lines.
 */
const takeModelNotices = async ($: Dollar): Promise<readonly string[]> => {
  const check = pollHubNotices($, 'model')
    .then(lines => {
      heldModelNotices.push(...lines)
    })
    .catch(() => undefined)
  await Promise.race([check, $.clock.sleep(HUB_NOTICE_PROMPT_WAIT_MS).catch(() => undefined)])
  const lines = heldModelNotices
  heldModelNotices = []
  return lines
}

/** What the model reads, after the person's prompt, when hub rules changed. */
const hubNoticeContext = (lines: readonly string[]): string =>
  [
    'Rulebook: hub rules for this repository changed since this session last heard of them.',
    ...lines,
    'The rule files on disk can now differ from the instructions loaded when this session started.',
    'Tell the person about this in one short line, then carry on with their request.',
  ].join('\n')

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'rulebook',
      description: 'Open the Rulebook network studio pane: hubs, packs, rules, policies, scopes',
      argumentHint: '[optional hub, org, or rule filter]',
    })
    await $.command.register({
      name: 'rb-sync',
      description: 'Pull subscribed hubs and sync harness projections (global, project, or both)',
      argumentHint: '[global | project | both]',
    })
    await $.command.register({
      name: 'rb-optimize',
      description: 'Print the hygiene score, or pass --apply to apply safe quick wins',
      argumentHint: '[--apply]',
    })
    await $.command.register({
      name: 'rb-dashboard',
      description: 'Open the Rulebook topology in the browser',
    })
    $.clock.after(0, () => {
      void refreshNetwork($).catch(() => undefined)
      void showHubNotices($)
    })
    hubNoticePoll?.cancel()
    hubNoticePoll = $.clock.every(HUB_NOTICE_POLL_MS, () => {
      void showHubNotices($)
    })
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    // A slash command or an engine prompt carries no question the update could matter to.
    if (e.command || e.isMeta) return next(e)
    const lines = await takeModelNotices($).catch((): readonly string[] => [])
    return lines.length > 0 ? next({ ...e, context: [...(e.context ?? []), hubNoticeContext(lines)] }) : next(e)
  })

  on('command.run', { command: 'rulebook' }, async ($, e) => {
    const filter = e.args.trim()
    const { isPlaced } = await $.ui.open({ id: PANE_ID, title: PANE_TITLE })
    const st = await refreshNetwork($, 'network', filter)
    if (isPlaced) {
      return { text: `rulebook: opened · ${summaryLine(st)}` }
    }
    return {
      text: [
        `rulebook: ${summaryLine(st)}`,
        ...st.hubs.map(
          hub =>
            `- ${hub.org} · ${hub.name} · transport: ${hub.transport} · packs: ${hub.packCount} · rules: ${hub.ruleCount}${hub.extendsNames.length > 0 ? ` · extends: ${hub.extendsNames.join(', ')}` : ''}`,
        ),
      ].join('\n'),
    }
  })

  on('command.run', { command: 'rb-sync' }, async ($, e) => {
    const arg = e.args.trim().toLowerCase()
    const scope = arg === 'global' || arg === 'project' ? arg : 'both'
    try {
      const msg = await runSyncAll($, scope)
      await $.ui.open({ id: PANE_ID, title: PANE_TITLE })
      return { text: msg }
    } catch (err) {
      return { text: `rulebook: sync failed: ${errorMessage(err)}` }
    }
  })

  on('command.run', { command: 'rb-optimize' }, async ($, e) => {
    const applySafe = e.args.trim() === '--apply'
    try {
      if (applySafe) {
        const msg = await runApplyQuickWins($)
        await $.ui.open({ id: PANE_ID, title: PANE_TITLE })
        return { text: msg }
      }
      const st = await refreshNetwork($)
      await $.ui.open({ id: PANE_ID, title: PANE_TITLE })
      return {
        text: `rulebook: hygiene: ${st.overallScore}/100 ${st.grade} · quick wins: ${st.quickWinCount}`,
      }
    } catch (err) {
      return { text: `rulebook: optimize failed: ${errorMessage(err)}` }
    }
  })

  on('command.run', { command: 'rb-dashboard' }, async $ => {
    const st = await refreshNetwork($, 'network', undefined, true)
    return {
      text: st.lastNotice ?? `rulebook: opened topology in browser · hubs: ${st.hubCount} · rules: ${st.ruleCount}`,
    }
  })

  // Deterministic policy & --no-verify guard on Bash commands + automatic post-edit/sync refresh
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const st = await readPaneState($)
    const check = checkBashRulebookGuard(e.command, st.deniedCommandPrefixes)
    if (!check.allowed && check.denyReason) {
      return { deny: check.denyReason }
    }
    const result = await next(e)
    if (/\b(rulebook\.mjs|sync\.mjs|git\s+commit|git\s+pull)\b/.test(e.command)) {
      $.clock.after(200, () => {
        void refreshNetwork($).catch(() => undefined)
      })
    }
    return result
  }).catch(($, e, next) =>
    next.called ? next(e) : { deny: `${$.plugin.name}: executable policy check failed, so the command was refused.` },
  )

  // Auto-refresh the Rulebook pane whenever Write or Edit mutates any UI-affecting Rulebook file
  const isRulebookUiPath = (filePath: string): boolean =>
    /(?:^|[\\/])(?:\.rules|rules|packs|policies)(?:[\\/]|$)|rulebook-hub\.json$|(?:AGENTS|CLAUDE|GEMINI)\.md$|\.config[\\/]rulebook[\\/]/.test(
      filePath,
    )

  on('tool.call', { tool: 'Write' }, async ($, e, next) => {
    const result = await next(e)
    if (isRulebookUiPath(e.file_path)) {
      await refreshNetwork($).catch(() => undefined)
    }
    return result
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: 'Edit' }, async ($, e, next) => {
    const result = await next(e)
    if (isRulebookUiPath(e.file_path)) {
      await refreshNetwork($).catch(() => undefined)
    }
    return result
  }).catch(($, e, next) => next(e))

  // AbovePrompt band: shown only while safe quick wins are ready to apply
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const st = await readPaneState($)
    if (e.props.hasSurvey || st.quickWinCount === 0) return next(e)
    const { Box, Text, Button } = $.ui.resolve(e)
    return (
      <Box flexDirection="row" gap={1}>
        <Text>{`rulebook // quick wins: ${st.quickWinCount} · hygiene: ${st.overallScore}/100 ${st.grade}`}</Text>
        <Button
          key="band-apply-quickwins"
          label={quickWinLabel(st.quickWinCount)}
          variant="primary"
          onPress={() => void runApplyQuickWins($)}
        />
        <Button
          key="band-open-rulebook"
          label="Open Rulebook"
          onPress={() => {
            void $.ui.open({ id: PANE_ID, title: PANE_TITLE })
          }}
        />
      </Box>
    )
  })

  // The four-view Rulebook network studio pane (terminal + desktop).
  // One filled action per view: `Apply N quick wins` when any are ready, else `Sync projections`.
  // The open view is the bright tab; the other tabs are dim.
  // Loop variables must not be named `h`: the compiled JSX factory is `h`, and shadowing it breaks the render.
  on('ui.render', { component: 'Pane', requestId: PANE_ID }, async ($, e) => {
    const { Box, Text, Button, Input } = $.ui.resolve(e)
    const width = Math.max(26, (e.props.bodyColumns ?? 72) - 2)
    const line = (s: string): string => clip(s, width)
    const st = await readPaneState($)

    const hasQuickWins = st.quickWinCount > 0
    const activeTab = TABS.find(t => t.id === st.tab) ?? TABS[0]

    const tabBar = (
      <Box flexDirection="row" gap={1}>
        {TABS.map(t => (
          <Button
            key={`rb-tab-${t.id}`}
            label={t.label}
            variant="secondary"
            dimColor={st.tab !== t.id}
            onPress={() => void updatePaneState($, prev => ({ ...prev, tab: t.id, lastNotice: null }))}
          />
        ))}
      </Box>
    )

    const actionBar = (
      <Box flexDirection="row" gap={1}>
        {hasQuickWins && (
          <Button
            key="rb-pane-quickwins"
            label={quickWinLabel(st.quickWinCount)}
            variant="primary"
            onPress={() => void runApplyQuickWins($)}
          />
        )}
        <Button
          key="rb-sync-btn"
          label="Sync projections"
          variant={hasQuickWins ? 'secondary' : 'primary'}
          onPress={() => void runSyncAll($, 'both')}
        />
        <Button key="rb-refresh-btn" label="Refresh" onPress={() => void refreshNetwork($)} />
        <Button
          key="rb-open-svg-browser"
          label="Open topology in browser"
          onPress={() => void refreshNetwork($, 'network', undefined, true)}
        />
      </Box>
    )

    const summaryStrip = <Text dimColor>{line(summaryLine(st))}</Text>

    let body
    if (st.status === 'loading') {
      body = <Text dimColor>network: busy · reading hubs, packs, rules, policies, scopes</Text>
    } else if (st.status === 'error') {
      body = <Text>{line(`network: error · ${st.error ?? 'unknown error'}`)}</Text>
    } else if (st.tab === 'network') {
      body = (
        <Box flexDirection="column" gap={1}>
          {st.hubs.map(hub => {
            const extArrow = hub.extendsNames.length > 0 ? ` ──extends──▶ ${hub.extendsNames.join(', ')}` : ''
            return (
              <Box key={`net-hub-${hub.name}`} flexDirection="column">
                <Text bold>{line(`■ ${hub.org} · ${hub.name} · ${hub.transport}${hub.isDefault ? ' · default' : ''}${extArrow}`)}</Text>
                <Text dimColor>{line(`  └─ packs: ${hub.packNames.join(', ') || 'none'} · rules: ${hub.ruleCount} · policies: ${hub.policyCount}`)}</Text>
              </Box>
            )
          })}
          {st.workspaces.slice(0, 8).map(w => (
            <Box key={`net-ws-${w.id}`} flexDirection="column">
              <Text bold>{line(`■ ${w.scope} · ${w.name} ◀── ${w.subscribedSummary}`)}</Text>
              <Text dimColor>{line(`  └─ active rules: ${w.effectiveRuleCount} ──▶ ${w.harnesses.join(', ')}`)}</Text>
            </Box>
          ))}
        </Box>
      )
    } else if (st.tab === 'hubs') {
      body = (
        <Box flexDirection="column" gap={1}>
          {st.hubs.length === 0 ? (
            <Text dimColor>hubs: none · run `rulebook hub init` or `rulebook hub register`</Text>
          ) : (
            st.hubs.map(hub => (
              <Box key={`hub-row-${hub.name}`} flexDirection="column">
                <Text bold>
                  {line(
                    `${hub.org} · ${hub.name} · ${hub.transport}${hub.existsLocally ? ' + local' : ''}${hub.commit ? ` · commit: ${hub.commit}` : ''}`,
                  )}
                </Text>
                <Text dimColor>
                  {line(
                    `packs: ${hub.packNames.join(', ') || 'none'} · rules: ${hub.ruleCount} · policies: ${hub.policyCount}${hub.extendsNames.length > 0 ? ` · extends: ${hub.extendsNames.join(', ')}` : ''}`,
                  )}
                </Text>
              </Box>
            ))
          )}
        </Box>
      )
    } else if (st.tab === 'rules') {
      const q = st.filter.trim().toLowerCase()
      const filteredRules = q
        ? st.rules.filter(r => `${r.relPath} ${r.originName} ${r.mode} ${r.description}`.toLowerCase().includes(q))
        : st.rules
      const filteredPolicies = q
        ? st.policies.filter(p => `${p.policyId} ${p.originName} ${p.description}`.toLowerCase().includes(q))
        : st.policies
      body = (
        <Box flexDirection="column" gap={1}>
          <Input
            key="rb-rule-filter"
            label="Filter"
            placeholder="path, hub, mode, keyword"
            value={st.filter}
            onSubmit={val => void updatePaneState($, prev => ({ ...prev, filter: val }))}
          />
          {filteredPolicies.slice(0, 6).map(p => (
            <Box key={`pol-row-${p.id}`} flexDirection="column">
              <Text bold>{line(`policy${p.locked ? ' · locked' : ''} · ${p.originName}/${p.policyId}.json · guards: ${p.ruleCount}`)}</Text>
              <Text dimColor>{line(p.description)}</Text>
            </Box>
          ))}
          {filteredRules.slice(0, 14).map(r => (
            <Box key={`rule-row-${r.id}`} flexDirection="column">
              <Text bold>
                {line(
                  `${r.mode}${r.locked ? ' · locked' : ''} · ${r.originName}:${r.relPath} · ~${r.estimatedTokens} tok`,
                )}
              </Text>
              <Text dimColor>{line(r.description)}</Text>
            </Box>
          ))}
        </Box>
      )
    } else {
      body = (
        <Box flexDirection="column" gap={1}>
          {st.workspaces.slice(0, 12).map(w => {
            const pct = Math.min(100, Math.round((w.agentsMdBytes / Math.max(1, w.maxBytesCap)) * 100))
            return (
              <Box key={`ws-row-${w.id}`} flexDirection="column">
                <Text bold>{line(`${w.name}${w.isActiveWorkspace ? ' · active' : ''} · ${w.subscribedSummary}`)}</Text>
                <Text dimColor>
                  {line(
                    `${renderAsciiProgressBar(pct)} · ~${w.agentsMdEstimatedTokens} tok · rules: ${w.effectiveRuleCount} · harnesses: ${w.harnesses.join(', ')}`,
                  )}
                </Text>
              </Box>
            )
          })}
        </Box>
      )
    }

    return (
      <Box flexDirection="column" gap={1}>
        <Text bold>Rulebook</Text>
        {summaryStrip}
        {tabBar}
        {actionBar}
        {st.lastNotice !== null && <Text>{line(`last: ${st.lastNotice}`)}</Text>}
        <Text bold>{activeTab?.label ?? ''}</Text>
        {body}
      </Box>
    )
  }).catch(($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    return (
      <Box>
        <Text>rulebook: view failed to render on this surface · run /rulebook to reset</Text>
      </Box>
    )
  })
}
