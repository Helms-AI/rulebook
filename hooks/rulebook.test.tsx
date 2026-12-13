import type { PromptSubmitInput } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

const SAMPLE_DASHBOARD_PAYLOAD = {
  ok: true,
  generatedAt: '2026-12-11T21:40:00Z',
  metrics: {
    hubCount: 2,
    packCount: 3,
    ruleCount: 5,
    lockedRuleCount: 2,
    policyCount: 1,
    workspaceCount: 2,
    harnessCount: 4,
    overallScore: 94,
    grade: 'A',
  },
  optimization: {
    overallScore: 94,
    grade: 'A',
    domains: { rules: 100, storage: 90, hubs: 100, policies: 86 },
    totalActions: 1,
    quickWinCount: 1,
    recommendedNextStep: 'Apply 1 safe Quick Win.',
  },
  hubs: [
    {
      id: 'hub:ryanhelms',
      name: 'ryanhelms',
      org: 'ryanhelms',
      isDefault: true,
      path: '/Users/me/GitHub/ryanhelms/rulebook-hub',
      remote: 'https://github.com/ryanhelms/rulebook-hub.git',
      transport: 'github',
      existsLocally: true,
      commit: '8855a1b',
      ok: true,
      error: null,
      description: 'Core engineering hub',
      defaultPacks: ['base'],
      requiredPacks: [],
      extends: [],
      packCount: 2,
      ruleCount: 4,
      policyCount: 1,
      packs: [{ name: 'base' }, { name: 'plugin-full' }],
      rules: [],
      policies: [],
    },
    {
      id: 'hub:acme',
      name: 'acme',
      org: 'acme',
      isDefault: false,
      path: '/Users/me/GitHub/acme/rulebook-hub',
      remote: 'https://github.com/acme/rulebook-hub.git',
      transport: 'github',
      existsLocally: true,
      commit: 'ddb6a84',
      ok: true,
      error: null,
      description: 'Acme engineering hub',
      defaultPacks: ['base'],
      requiredPacks: [],
      extends: [{ name: 'ryanhelms', remote: 'github:ryanhelms/rulebook-hub' }],
      packCount: 1,
      ruleCount: 1,
      policyCount: 0,
      packs: [{ name: 'base' }],
      rules: [],
      policies: [],
    },
  ],
  rules: [
    {
      id: 'rule:ryanhelms:global/strict-typing.md',
      originKind: 'hub',
      originName: 'ryanhelms',
      org: 'ryanhelms',
      relPath: 'global/strict-typing.md',
      sourceUri: '/Users/me/GitHub/ryanhelms/rulebook-hub/rules/global/strict-typing.md',
      mode: 'always',
      locked: true,
      overrides: null,
      paths: [],
      harnesses: null,
      priority: 12,
      description: 'Strict static typing across all languages',
      bytes: 1200,
      lines: 24,
      estimatedTokens: 300,
      body: 'Never use any.',
      frontmatter: {},
    },
  ],
  policies: [
    {
      id: 'policy:ryanhelms:guardrails',
      policyId: 'guardrails',
      originKind: 'hub',
      originName: 'ryanhelms',
      org: 'ryanhelms',
      relPath: 'policies/guardrails.json',
      sourceUri: '/Users/me/GitHub/ryanhelms/rulebook-hub/policies/guardrails.json',
      description: 'Block force push to main',
      locked: true,
      ruleCount: 1,
      bytes: 320,
      rules: [
        {
          kind: 'command',
          pattern: ['git', 'push', '--force', 'origin', 'main'],
          decision: 'deny',
          justification: 'Never force-push main.',
        },
      ],
    },
  ],
  workspaces: [
    {
      id: 'scope:global',
      scope: 'global',
      name: 'Global (~/.config/rulebook)',
      org: 'personal',
      path: '/Users/me/.config/rulebook',
      configPath: '/Users/me/.config/rulebook/config.json',
      isActiveWorkspace: false,
      harnesses: ['claude', 'codex', 'antigravity', 'copilot'],
      subscriptions: [{ name: 'ryanhelms', packs: ['base'] }],
      effectiveRuleCount: 5,
      localRuleCount: 0,
      localPolicyCount: 0,
      agentsMdBytes: 4000,
      agentsMdEstimatedTokens: 1000,
      maxBytesCap: 24000,
    },
  ],
  graph: { nodes: [], edges: [] },
}

const PANE_MOUNT = {
  plugin: 'rulebook',
  component: 'Pane',
  requestId: 'rulebook',
  props: {
    title: 'Rulebook',
    isFocused: true,
    bodyColumns: 92,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 24 },
    view: {},
  },
} as const

test('rulebook Mod registers its 4 slash commands, renders Pane & AbovePrompt across terminal/desktop, and updates status', async ($, on) => {
  const registered: string[] = []
  const statuses: (string | undefined)[] = []

  on('command.register', (_, e) => {
    registered.push(e.name)
    return { value: { command: e.name } }
  })
  on('ui.status', (_, e) => {
    statuses.push(e.text)
    return { value: undefined }
  })
  on('ui.open', () => ({ value: { isPlaced: true, placement: 'dock' as const } }))
  on('mcp.connect', () => ({ value: { isConnected: true, server: 'plugin:rulebook:rulebook', message: 'ok' } }))
  on('mcp.call', () => ({
    value: {
      isError: false,
      content: [{ type: 'text' as const, text: 'Rulebook Network Dashboard opened.' }],
      structuredContent: SAMPLE_DASHBOARD_PAYLOAD,
    },
  }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  mock.store(on)

  await $.session.start({ cwd: '/Users/me/GitHub/ryanhelms/rulebook', surface: 'terminal', isInteractive: true })
  expect(registered).toEqual(['rulebook', 'rb-sync', 'rb-optimize', 'rb-dashboard'])

  const cmdOut = await $.command.run({ command: 'rulebook', args: '' } as never)
  expect(cmdOut.text).toContain('hubs: 2 · packs: 3 · rules: 5 · policies: 1 · hygiene: 94/100')
  expect(statuses.some(s => s?.includes('94/100 A'))).toBe(true)

  for (const surface of ['terminal', 'desktop'] as const) {
    const pane = await $.ui.mount({ ...PANE_MOUNT, surface })
    expect(await pane.find({ type: 'Text', text: 'Rulebook' })).toBeDefined()
    expect(await pane.find({ type: 'Text', text: 'hubs: 2 · packs: 3 · rules: 5 · policies: 1 · hygiene: 94/100' })).toBeDefined()
    expect(await pane.find({ type: 'Text', text: '01 // topology' })).toBeDefined()
    for (const label of ['01 // topology', '02 // hubs', '03 // rules', '04 // scopes', 'Apply 1 quick win', 'Sync projections', 'Refresh', 'Open topology in browser']) {
      expect(await pane.find({ type: 'Button', text: label })).toBeDefined()
    }
    await pane.unmount()
  }

  const band = await $.ui.mount({
    plugin: 'rulebook',
    component: 'AbovePrompt',
    surface: 'terminal',
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 4, bodyColumns: 84, scroll: { offset: 0, bodyRows: 4 }, view: {} },
  })
  expect(await band.find({ type: 'Text', text: 'rulebook // quick wins: 1 · hygiene: 94/100 A' })).toBeDefined()
  expect(await band.find({ type: 'Button', key: 'band-apply-quickwins' })).toBeDefined()
  expect(await band.find({ type: 'Button', text: 'Apply 1 quick win' })).toBeDefined()
  await band.unmount()
})

test('rulebook Mod Bash guard blocks git commit --no-verify / -n and synced executable policy deny prefixes', async ($, on) => {
  on('ui.status', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: true, placement: 'dock' as const } }))
  on('mcp.connect', () => ({ value: { isConnected: true, server: 'plugin:rulebook:rulebook', message: 'ok' } }))
  on('mcp.call', () => ({
    value: {
      isError: false,
      content: [{ type: 'text' as const, text: 'ok' }],
      structuredContent: SAMPLE_DASHBOARD_PAYLOAD,
    },
  }))
  on('tool.call', () => ({ result: { stdout: 'ok', stderr: '', exitCode: 0 } }) as never)
  mock.store(on)

  // Hydrate deniedCommandPrefixes from SAMPLE_DASHBOARD_PAYLOAD policies
  await $.command.run({ command: 'rulebook', args: '' } as never)

  const blockedNoVerify = await $.tool.call({ tool: 'Bash', command: 'git commit --no-verify -m "skip hooks"' } as never)
  expect('deny' in blockedNoVerify).toBe(true)

  const blockedShortN = await $.tool.call({ tool: 'Bash', command: 'npm test && git commit -n -m "bypass"' } as never)
  expect('deny' in blockedShortN).toBe(true)

  const blockedPolicyRule = await $.tool.call({ tool: 'Bash', command: 'git push --force origin main' } as never)
  expect('deny' in blockedPolicyRule).toBe(true)

  const allowedCommit = await $.tool.call({ tool: 'Bash', command: 'git commit -m "feat: normal verified commit"' } as never)
  expect('deny' in allowedCommit).toBe(false)
})

test('rulebook Mod auto-refreshes network state after Write or Edit on Rulebook files', async ($, on) => {
  let dashboardCalls = 0
  on('ui.status', () => ({ value: undefined }))
  on('mcp.connect', () => ({ value: { isConnected: true, server: 'plugin:rulebook:rulebook', message: 'ok' } }))
  on('mcp.call', (_, e) => {
    if (e.tool === 'rulebook_open_dashboard') dashboardCalls += 1
    return {
      value: {
        isError: false,
        content: [{ type: 'text' as const, text: 'ok' }],
        structuredContent: SAMPLE_DASHBOARD_PAYLOAD,
      },
    }
  })
  on('tool.call', () => ({ result: { ok: true } }) as never)
  mock.store(on)

  await $.tool.call({ tool: 'Write', file_path: '/Users/me/repo/src/index.ts', content: 'export const x = 1' } as never)
  expect(dashboardCalls).toBe(0)

  await $.tool.call({ tool: 'Edit', file_path: '/Users/me/repo/.rules/core.md', old_string: 'a', new_string: 'b' } as never)
  expect(dashboardCalls).toBe(1)
})

const HUB_LINE = 'rulebook: 1 rule file updated from team-hub · committed to main 26be831 · run git pull here'

/** Why `$.mcp.connect` refuses while the Rulebook server is down. */
const SERVER_DOWN = 'failed' as const

/** A prompt the person typed and sent with Enter. */
const typed = (text: string): PromptSubmitInput => ({ text, wait: false, origin: { kind: 'composer' } })

test('rulebook Mod prints each hub rule update once as a transcript line, at session start and on its timer', async ($, on) => {
  const logged: string[] = []
  const asked: unknown[] = []
  let pending: string[] = []
  const clock = mock.clock(on)

  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.log', (_, e) => {
    logged.push(e.text)
    return { value: undefined }
  })
  on('mcp.connect', () => ({ value: { isConnected: true, server: 'plugin:rulebook:rulebook', message: 'ok' } }))
  on('mcp.call', (_, e) => {
    if (e.tool !== 'hub_notices') {
      return { value: { isError: false, content: [{ type: 'text' as const, text: 'ok' }], structuredContent: SAMPLE_DASHBOARD_PAYLOAD } }
    }
    asked.push(e.args)
    const lines = pending
    pending = []
    return { value: { isError: false, content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, lines }) }], structuredContent: { ok: true, lines } } }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  mock.store(on)

  for (const surface of ['terminal', 'desktop'] as const) {
    logged.length = 0
    pending = [HUB_LINE]
    await $.session.start({ cwd: '/Users/me/GitHub/acme/app-one', surface, isInteractive: true })
    await clock.advance(1)
    expect(logged).toEqual([HUB_LINE])

    // Nothing new: the timer asks again and prints nothing.
    await clock.advance(30_000)
    expect(logged).toEqual([HUB_LINE])

    pending = ['rulebook: rules updated here · 1 changed from team-hub · global/testing.md']
    await clock.advance(30_000)
    expect(logged).toEqual([HUB_LINE, 'rulebook: rules updated here · 1 changed from team-hub · global/testing.md'])
  }
  expect(asked.every(args => (args as { channel?: string }).channel === 'user')).toBe(true)
})

test('rulebook Mod tells the model about hub rule updates with the next prompt, and leaves other prompts alone', async ($, on) => {
  const entered: { text: string; context?: readonly string[] }[] = []
  let pending: string[] = [HUB_LINE]
  let isServerUp = true
  mock.clock(on)

  on('ui.status', () => ({ value: undefined }))
  on('mcp.connect', () => ({
    value: isServerUp
      ? { isConnected: true as const, server: 'plugin:rulebook:rulebook', message: 'ok' }
      : { isConnected: false as const, reason: SERVER_DOWN, message: 'down' },
  }))
  on('mcp.call', (_, e) => {
    const lines = e.tool === 'hub_notices' && (e.args as { channel?: string }).channel === 'model' ? pending : []
    if (e.tool === 'hub_notices') pending = []
    return { value: { isError: false, content: [{ type: 'text' as const, text: 'ok' }], structuredContent: { ok: true, lines } } }
  })
  on('prompt.submit', (_, e) => {
    entered.push({ text: e.text, context: e.context })
    return { text: e.text, context: e.context }
  })
  mock.store(on)

  await $.prompt.submit(typed('add a test for the parser'))
  expect(entered[0]?.text).toBe('add a test for the parser')
  expect(entered[0]?.context?.length).toBe(1)
  expect(entered[0]?.context?.[0]).toContain(HUB_LINE)
  expect(entered[0]?.context?.[0]).toContain('Tell the person about this in one short line')

  // Told once: the next prompt carries nothing extra.
  await $.prompt.submit(typed('now run it'))
  expect(entered[1]?.context).toBeUndefined()

  // A server that is down never holds a prompt back.
  isServerUp = false
  pending = [HUB_LINE]
  await $.prompt.submit(typed('and commit'))
  expect(entered[2]?.text).toBe('and commit')
  expect(entered[2]?.context).toBeUndefined()
})
