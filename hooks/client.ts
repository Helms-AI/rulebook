// Typed MCP client & $.state synchronization for the Claude Code Rulebook Mod.
// Shares 100% of its hub engine, cloneless multi-provider streaming, optimization wizard,
// executable policies, and network graph model with Google Antigravity's Rulebook Studio.
import type { EngineInterface } from 'claude-code'

import type {
  RulebookDeniedCommandPrefix,
  RulebookHubRow,
  RulebookPaneState,
  RulebookPolicyRow,
  RulebookRuleRow,
  RulebookTabId,
  RulebookWorkspaceRow,
} from '../types'

export type Dollar = EngineInterface

export const SERVER_KEY = 'rulebook'
export const PANE_ID = 'rulebook'
export const PANE_TITLE = 'Rulebook'
const STUDIO_STATE = { plugin: 'rulebook', key: 'studio' } as const

export const INITIAL_STATE: RulebookPaneState = {
  tab: 'network',
  status: 'idle',
  filter: '',
  error: null,
  lastNotice: null,
  hubCount: 0,
  packCount: 0,
  ruleCount: 0,
  lockedRuleCount: 0,
  policyCount: 0,
  workspaceCount: 0,
  harnessCount: 0,
  overallScore: 100,
  grade: 'A',
  quickWinCount: 0,
  hubs: [],
  rules: [],
  policies: [],
  workspaces: [],
  deniedCommandPrefixes: [],
}

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined

const asString = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback)
const asNum = (v: unknown, fallback = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback)

export const clip = (text: string, max: number): string => {
  const clean = text.replace(/\s+/g, ' ').trim()
  return clean.length <= max ? clean : `${clean.slice(0, Math.max(1, max - 1))}…`
}

export const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err))

export function renderAsciiProgressBar(percent: number, slots = 14): string {
  const clamped = Math.max(0, Math.min(100, Math.round(percent)))
  const filled = Math.round((clamped / 100) * slots)
  return `[${'█'.repeat(filled)}${'░'.repeat(Math.max(0, slots - filled))}] ${clamped}%`
}

export async function readPaneState($: Dollar): Promise<RulebookPaneState> {
  const { value } = await $.state.get(STUDIO_STATE)
  return value ?? INITIAL_STATE
}

export async function updatePaneState(
  $: Dollar,
  updater: (prev: RulebookPaneState) => RulebookPaneState,
): Promise<RulebookPaneState> {
  const prev = await readPaneState($)
  const next = updater(prev)
  await $.state.set(STUDIO_STATE, next)
  return next
}

async function callRulebookMcp(
  $: Dollar,
  tool: string,
  args: Record<string, unknown> = {},
): Promise<{ readonly text: string; readonly structured: Record<string, unknown> | undefined; readonly isError: boolean }> {
  const conn = await $.mcp.connect(SERVER_KEY)
  if (!conn.isConnected) {
    throw new Error(`Rulebook MCP server unavailable: ${conn.message}`)
  }
  const res = await $.mcp.call(conn.server, tool, args)
  const text = res.content
    .map(b => (b.type === 'text' && typeof b.text === 'string' ? b.text : ''))
    .filter(Boolean)
    .join('\n')
  let structured = asRecord(res.structuredContent)
  if (!structured && text.trimStart().startsWith('{')) {
    try {
      structured = asRecord(JSON.parse(text))
    } catch {
      structured = undefined
    }
  }
  return { text, structured, isError: res.isError }
}

function hydrateFromDashboardPayload(raw: Record<string, unknown> | undefined): Omit<
  RulebookPaneState,
  'tab' | 'status' | 'filter' | 'error' | 'lastNotice'
> {
  const metrics = asRecord(raw?.metrics)
  const opt = asRecord(raw?.optimization)
  const rawHubs = Array.isArray(raw?.hubs) ? raw.hubs : []
  const rawRules = Array.isArray(raw?.rules) ? raw.rules : []
  const rawPolicies = Array.isArray(raw?.policies) ? raw.policies : []
  const rawWorkspaces = Array.isArray(raw?.workspaces) ? raw.workspaces : []

  const hubs: RulebookHubRow[] = rawHubs
    .map(asRecord)
    .filter((h): h is Record<string, unknown> => h !== undefined)
    .map(h => {
      const exts = Array.isArray(h.extends) ? h.extends : []
      const packs = Array.isArray(h.packs) ? h.packs : []
      return {
        name: asString(h.name),
        org: asString(h.org, 'local'),
        transport: asString(h.transport, 'local'),
        isDefault: Boolean(h.isDefault),
        existsLocally: Boolean(h.existsLocally),
        commit: typeof h.commit === 'string' ? h.commit : null,
        packCount: asNum(h.packCount, packs.length),
        ruleCount: asNum(h.ruleCount),
        policyCount: asNum(h.policyCount),
        extendsNames: exts
          .map(asRecord)
          .filter((e): e is Record<string, unknown> => e !== undefined)
          .map(e => asString(e.name))
          .filter(Boolean),
        packNames: packs
          .map(asRecord)
          .filter((p): p is Record<string, unknown> => p !== undefined)
          .map(p => asString(p.name))
          .filter(Boolean),
      }
    })

  const rules: RulebookRuleRow[] = rawRules
    .map(asRecord)
    .filter((r): r is Record<string, unknown> => r !== undefined)
    .map(r => ({
      id: asString(r.id),
      relPath: asString(r.relPath),
      originName: asString(r.originName),
      org: asString(r.org),
      mode: asString(r.mode, 'always'),
      locked: Boolean(r.locked),
      overrides: typeof r.overrides === 'string' ? r.overrides : null,
      estimatedTokens: asNum(r.estimatedTokens),
      description: asString(r.description),
    }))

  const deniedCommandPrefixes: RulebookDeniedCommandPrefix[] = []
  const policies: RulebookPolicyRow[] = rawPolicies
    .map(asRecord)
    .filter((p): p is Record<string, unknown> => p !== undefined)
    .map(p => {
      const guardEntries = Array.isArray(p.rules) ? p.rules : []
      for (const ge of guardEntries) {
        const rec = asRecord(ge)
        if (!rec || rec.kind !== 'command') continue
        const dec = asString(rec.decision).toLowerCase()
        if (dec !== 'deny' && dec !== 'forbidden') continue
        const pat = Array.isArray(rec.pattern)
          ? rec.pattern.filter((x): x is string => typeof x === 'string')
          : []
        if (pat.length > 0) {
          deniedCommandPrefixes.push({
            pattern: pat,
            justification: asString(rec.justification, asString(p.description)),
          })
        }
      }
      return {
        id: asString(p.id),
        policyId: asString(p.policyId),
        originName: asString(p.originName),
        ruleCount: asNum(p.ruleCount, guardEntries.length),
        locked: Boolean(p.locked),
        description: asString(p.description),
      }
    })

  const workspaces: RulebookWorkspaceRow[] = rawWorkspaces
    .map(asRecord)
    .filter((w): w is Record<string, unknown> => w !== undefined)
    .map(w => {
      const subs = Array.isArray(w.subscriptions) ? w.subscriptions : []
      const subText = subs
        .map(asRecord)
        .filter((s): s is Record<string, unknown> => s !== undefined)
        .map(s => {
          const pks = Array.isArray(s.packs) ? s.packs.filter((x): x is string => typeof x === 'string') : []
          return `${asString(s.name)}${pks.length > 0 ? `:${pks.join(',')}` : ''}`
        })
        .filter(Boolean)
        .join(', ')
      const harnesses = Array.isArray(w.harnesses)
        ? w.harnesses.filter((x): x is string => typeof x === 'string')
        : []
      return {
        id: asString(w.id),
        scope: w.scope === 'global' ? 'global' : 'project',
        name: asString(w.name),
        org: asString(w.org),
        path: asString(w.path),
        isActiveWorkspace: Boolean(w.isActiveWorkspace),
        effectiveRuleCount: asNum(w.effectiveRuleCount),
        agentsMdEstimatedTokens: asNum(w.agentsMdEstimatedTokens),
        agentsMdBytes: asNum(w.agentsMdBytes),
        maxBytesCap: asNum(w.maxBytesCap, 24000),
        subscribedSummary: subText || 'local .rules/',
        harnesses,
      }
    })

  return {
    hubCount: asNum(metrics?.hubCount, hubs.length),
    packCount: asNum(metrics?.packCount),
    ruleCount: asNum(metrics?.ruleCount, rules.length),
    lockedRuleCount: asNum(metrics?.lockedRuleCount),
    policyCount: asNum(metrics?.policyCount, policies.length),
    workspaceCount: asNum(metrics?.workspaceCount, workspaces.length),
    harnessCount: asNum(metrics?.harnessCount),
    overallScore: asNum(metrics?.overallScore, asNum(opt?.overallScore, 100)),
    grade: asString(metrics?.grade, asString(opt?.grade, 'A')),
    quickWinCount: asNum(opt?.quickWinCount),
    hubs,
    rules,
    policies,
    workspaces,
    deniedCommandPrefixes,
  }
}

export function updateStatusLine($: Dollar, state: RulebookPaneState): void {
  const parts = [
    `rulebook // hubs: ${state.hubCount}`,
    `rules: ${state.ruleCount}`,
    `hygiene: ${state.overallScore}/100 ${state.grade}`,
  ]
  if (state.quickWinCount > 0) parts.push(`quick wins: ${state.quickWinCount}`)
  $.ui.status(parts.join(' · '))
}

export async function refreshNetwork(
  $: Dollar,
  tabOverride?: RulebookTabId,
  filterOverride?: string,
  openBrowser = false,
): Promise<RulebookPaneState> {
  await updatePaneState($, prev => ({
    ...prev,
    status: prev.hubs.length > 0 ? 'ready' : 'loading',
    error: null,
    ...(tabOverride ? { tab: tabOverride } : {}),
    ...(filterOverride !== undefined ? { filter: filterOverride } : {}),
  }))

  try {
    const res = await callRulebookMcp($, 'rulebook_open_dashboard', {
      ...(tabOverride ? { tab: tabOverride } : {}),
      ...(openBrowser ? { open_browser: true } : {}),
    })
    if (res.isError) {
      return await updatePaneState($, prev => ({
        ...prev,
        status: 'error',
        error: res.text || 'network read failed',
      }))
    }
    const hydrated = hydrateFromDashboardPayload(res.structured)
    const browserUrl = typeof res.structured?.dashboardUrl === 'string' ? res.structured.dashboardUrl : null
    const next = await updatePaneState($, prev => ({
      ...prev,
      status: 'ready',
      error: null,
      ...(browserUrl ? { lastNotice: `opened topology at ${browserUrl}` } : {}),
      ...hydrated,
    }))
    updateStatusLine($, next)
    return next
  } catch (err) {
    return await updatePaneState($, prev => ({
      ...prev,
      status: 'error',
      error: errorMessage(err),
    }))
  }
}

/** Who a hub notice is for. Each has its own cursor, so each is told once. */
export type HubNoticeChannel = 'user' | 'model'

/**
 * The one-line hub rule updates this session has not shown yet: rules that changed in this
 * repository, the commit or pull request that delivered them, and hub settings that differ
 * from the streaming standard. The server reads local files only, so polling is cheap.
 */
export async function pollHubNotices($: Dollar, channel: HubNoticeChannel = 'user'): Promise<readonly string[]> {
  const res = await callRulebookMcp($, 'hub_notices', { channel })
  if (res.isError) return []
  const lines = res.structured?.lines
  return Array.isArray(lines) ? lines.filter((line): line is string => typeof line === 'string') : []
}

export async function runSyncAll($: Dollar, scope: 'both' | 'global' | 'project' = 'both'): Promise<string> {
  if (scope === 'both' || scope === 'global') {
    await callRulebookMcp($, 'hub_sync', { scope: 'global' })
  }
  if (scope === 'both' || scope === 'project') {
    await callRulebookMcp($, 'hub_sync', { scope: 'project' })
  }
  const st = await refreshNetwork($)
  const msg = `synced projections · hubs: ${st.hubCount} · rules: ${st.ruleCount} · scopes: ${st.workspaceCount} · hygiene: ${st.overallScore}/100 ${st.grade}`
  await updatePaneState($, prev => ({ ...prev, lastNotice: msg }))
  return msg
}

export async function runApplyQuickWins($: Dollar): Promise<string> {
  const res = await callRulebookMcp($, 'optimize_apply', { safe_only: true })
  const st = await refreshNetwork($)
  const msg = res.isError
    ? `optimize failed: ${res.text}`
    : `applied quick wins · hygiene: ${st.overallScore}/100 ${st.grade}`
  await updatePaneState($, prev => ({ ...prev, lastNotice: msg }))
  return msg
}
