import { describe, expect, it } from 'vitest'
import plugin, {
  ACTIVATOR_TOOL_NAME,
  CAPABILITIES,
  CATALOG_SECTION_NAME,
  EXTERNAL_SDK_DELTA_SECTION_NAME,
  compactToolsSdk,
  extractSdkDelta,
  stripManagedToolsFromSdk,
} from '../packages/dsh-lazy-tools/lib/index.js'

interface SessionEvent {
  type: string
  data?: Record<string, unknown>
}

interface FakeAgent {
  id: string
  session: {
    id: string
    header: { parentSession?: string | undefined }
    events?: SessionEvent[] | undefined
    readEvents?: (() => Promise<readonly SessionEvent[]>) | undefined
  }
  ctx: {
    tools: {
      get: (name: string, scope?: FakeAgent) => { name: string; description?: string } | undefined
      restrict: (filter: { allow?: string[]; deny?: string[] }) => () => void
    }
  }
}

interface HarnessOptions {
  installedInheritedTools: string[]
  mode?: 'native' | 'ptc'
  presetAllow?: string[]
  sectionsProvider?: (visibleTools: string[]) => Array<{ name: string; order: number; text: string }>
}

function createHarness(options: HarnessOptions) {
  const mode = options.mode ?? 'native'
  const inherited = new Set(options.installedInheritedTools)
  const presetAllow = options.presetAllow ? new Set(options.presetAllow) : undefined
  const deniedByAgent = new Map<FakeAgent, Set<string>>()
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
  const registeredTools = new Map<string, {
    name: string
    parameters: Record<string, unknown>
    output: { schema: Record<string, unknown>; render: (args: unknown, value: unknown) => Array<{ type: string; text: string }> }
    execute: (args: unknown, exec: { agent?: FakeAgent }) => Promise<unknown>
  }>()
  const liveAgents = new Map<string, FakeAgent>()
  const effects: Array<() => void> = []

  function visibleInheritedFor(agent: FakeAgent): string[] {
    const denied = deniedByAgent.get(agent) ?? new Set<string>()
    return [...inherited].filter(name => {
      if (presetAllow !== undefined && !presetAllow.has(name)) return false
      return !denied.has(name)
    }).sort()
  }

  async function runAssemble(
    agent: FakeAgent,
    sections: Array<{ name: string; order: number; text: string }>,
    contexts: Array<{ name: string; order: number; text: string }> = [],
  ) {
    const base = { sections, contexts, variables: {} }
    const handlers = listeners.get('system-prompt/assemble') ?? []
    let current = base
    for (const fn of handlers) {
      current = (await fn(current, { agent }, async () => current)) as typeof base
    }
    return current
  }

  const ctx = {
    agents: {
      list: () => [...liveAgents.values()],
      get: (id: string) => liveAgents.get(id),
    },
    systemPrompt: {
      assemble: async (context: { agent?: FakeAgent }) => {
        const agent = context.agent!
        const visible = visibleInheritedFor(agent)
        const sections = options.sectionsProvider ? options.sectionsProvider(visible) : []
        return runAssemble(agent, sections, [])
      },
    },
    tools: {
      register: (def: {
        name: string
        parameters: Record<string, unknown>
        output: { schema: Record<string, unknown>; render: (args: unknown, value: unknown) => Array<{ type: string; text: string }> }
        execute: (args: unknown, exec: { agent?: FakeAgent }) => Promise<unknown>
      }) => {
        registeredTools.set(def.name, def)
        inherited.add(def.name)
        return () => {
          registeredTools.delete(def.name)
          inherited.delete(def.name)
        }
      },
    },
    on(event: string, fn: (...args: unknown[]) => unknown) {
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
      return () => {
        const idx = list.indexOf(fn)
        if (idx >= 0) list.splice(idx, 1)
      }
    },
    effect(fn: () => (() => void) | void) {
      const dispose = fn()
      if (typeof dispose === 'function') effects.push(dispose)
    },
  }

  plugin.apply(ctx as never)

  async function createAgent(
    id: string,
    opts?: {
      parentSession?: string
      events?: SessionEvent[]
      readEvents?: () => Promise<readonly SessionEvent[]>
      source?: 'new' | 'resume'
    },
  ): Promise<FakeAgent> {
    const denied = new Set<string>()
    const agent: FakeAgent = {
      id,
      session: {
        id,
        header: { parentSession: opts?.parentSession },
        events: opts?.events,
        readEvents: opts?.readEvents ?? (async () => opts?.events ?? []),
      },
      ctx: {
        tools: {
          get: (name: string, scope?: FakeAgent) => {
            if (mode === 'ptc') {
              if (name !== 'run_code') return undefined
              return { name: 'run_code', description: 'Run a TypeScript program.' }
            }
            if (scope === undefined) {
              return inherited.has(name) ? { name } : undefined
            }
            return visibleInheritedFor(scope).includes(name) ? { name } : undefined
          },
          restrict: ({ allow, deny }) => {
            if (allow !== undefined) {
              const unknown = allow.filter(n => !inherited.has(n))
              if (unknown.length > 0) throw new Error(`unknown allow tool: ${unknown.join(', ')}`)
            }
            const list = deny ?? []
            for (const n of list) denied.add(n)
            return () => {
              for (const n of list) denied.delete(n)
            }
          },
        },
      },
    }
    deniedByAgent.set(agent, denied)
    liveAgents.set(id, agent)
    for (const fn of listeners.get('agent/created') ?? []) {
      await fn({ agent, source: opts?.source ?? 'new' })
    }
    return agent
  }

  function disposeAgent(agent: FakeAgent) {
    liveAgents.delete(agent.id)
    for (const fn of listeners.get('agent/disposed') ?? []) {
      fn({ agent })
    }
  }

  async function preExecute(agent: FakeAgent, toolName: string) {
    const handlers = listeners.get('tools/pre-execute') ?? []
    let idx = 0
    const next = async (): Promise<unknown> => {
      if (idx >= handlers.length) return { kind: 'allow' }
      const fn = handlers[idx++]!
      return fn({ name: toolName, agent }, next)
    }
    return next()
  }

  return {
    createAgent,
    disposeAgent,
    assemblePrompt: runAssemble,
    preExecute,
    visibleToolsOf: (agent: FakeAgent) => visibleInheritedFor(agent),
    deniedOf: (agent: FakeAgent) => [...(deniedByAgent.get(agent) ?? [])].sort(),
    activator: registeredTools.get(ACTIVATOR_TOOL_NAME)!,
    dispose: () => {
      for (const fn of effects) fn()
    },
  }
}

describe('dsh-lazy-tools', () => {
  const allInheritedTools = [
    'schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit',
    'timeline_tree', 'timeline_tasks', 'timeline_pull', 'timeline_read', 'timeline_reply',
    'get_goal', 'create_goal', 'update_goal',
    'session_search', 'session_event_search', 'session_trace', 'session_event_trace', 'session_event_read',
    'plugin_manager',
    'memory_read', 'memory_search', 'memory_write', 'memory_list', 'memory_prune', 'memory_delete', 'memory_delete_all',
    'bash', 'read',
  ]

  it('extractSdkDelta returns only newly inserted TypeScript lines', () => {
    const base = [
      'interface ToolArgs {',
      '  bash: { cmd: string };',
      '  read: { path: string };',
      '}',
    ].join('\n')
    const full = [
      'interface ToolArgs {',
      '  bash: { cmd: string };',
      '  read: { path: string };',
      '  /** Create schedule */',
      '  schedule_create: { title: string };',
      '}',
    ].join('\n')
    expect(extractSdkDelta(base, full)).toBe('  /** Create schedule */\n  schedule_create: { title: string };')
  })

  it('compactToolsSdk strips ToolOutputMap JSDoc and leading indentation while keeping ToolArgsMap docs', () => {
    const raw = [
      'interface ToolArgsMap {',
      '  /** Keep this arg doc */',
      '  bash: {',
      '    cmd: string;',
      '  };',
      '}',
      'interface ToolOutputMap {',
      '  /** Drop this output doc */',
      '  bash: {',
      '    /** Drop nested output doc */',
      '    exitCode: number;',
      '  };',
      '}',
    ].join('\n')
    const compacted = compactToolsSdk(raw)
    expect(compacted).toContain('/** Keep this arg doc */')
    expect(compacted).not.toContain('Drop this output doc')
    expect(compacted).not.toContain('Drop nested output doc')
    expect(compacted).toContain('exitCode: number;')
    expect(compacted).not.toMatch(/^[ \t]+/m)
  })

  it('keeps system prompt byte-identical after activation in PTC mode and delivers docs + incremental SDK via tool/result', async () => {
    const buildSections = (visible: string[]) => {
      const sdkLines = [
        'interface ToolArgs {',
        ...visible.map(name => `  ${name}: { /* ${name} args */ };`),
        '}',
      ].join('\n')
      return [
        { name: 'core:identity', order: -1000, text: 'identity' },
        { name: 'tool:schedule', order: 2500, text: visible.includes('schedule_create') ? 'Schedule policy docs' : '' },
        { name: 'tool:goal', order: 2400, text: 'Goal policy docs' },
        { name: 'tool:session-query', order: 2300, text: 'Session query docs' },
        { name: 'memory:index', order: 2200, text: 'Memory index stays visible' },
        { name: 'computer-use:dsh-cua', order: 3000, text: '16.9k CUA full manual' },
        { name: 'tools:sdk', order: 5000, text: sdkLines },
      ]
    }

    const h = createHarness({
      installedInheritedTools: allInheritedTools,
      mode: 'ptc',
      sectionsProvider: buildSections,
    })
    const agent = await h.createAgent('ptc-root')

    // Cold start
    expect(h.visibleToolsOf(agent)).toEqual(['activate_capability', 'bash', 'read'])
    const turn1 = await h.assemblePrompt(agent, buildSections(h.visibleToolsOf(agent)))
    expect(turn1.sections.map(s => s.name)).toEqual(['core:identity', 'memory:index', 'tools:sdk', CATALOG_SECTION_NAME])
    const catText = turn1.sections.find(s => s.name === CATALOG_SECTION_NAME)!.text
    expect(catText).toContain('`session_search`')
    expect(catText).toContain('`plugin_manager`')
    expect(catText).toContain('`memory`')

    // Activate `schedule` -> tools become callable, full docs + incremental SDK returned in tool/result
    const actRes = await h.activator.execute({ capabilities: ['schedule'] }, { agent }) as {
      activated: string[]
      alreadyActive: string[]
      message: string
    }
    expect(actRes.activated).toEqual(['schedule'])
    expect(actRes.message).toContain('Schedule policy docs')
    expect(actRes.message).toContain('schedule_create')
    expect(actRes.message).toContain('schedule_list')
    // Must NOT duplicate already-present `bash` / `read` declarations!
    expect(actRes.message).not.toContain('bash: {')
    expect(h.visibleToolsOf(agent)).toContain('schedule_list')

    // Next assembly: system prompt MUST be byte-identical to turn1 (zero system mutation -> 100% KV cache hit!)
    const turn2 = await h.assemblePrompt(agent, buildSections(h.visibleToolsOf(agent)))
    expect(turn2.sections).toEqual(turn1.sections)

    // Re-calling activate_capability (e.g. after compaction) re-delivers the full docs
    const reAct = await h.activator.execute({ capabilities: ['schedule'] }, { agent }) as {
      activated: string[]
      alreadyActive: string[]
      message: string
    }
    expect(reAct.activated).toEqual([])
    expect(reAct.alreadyActive).toEqual(['schedule'])
    expect(reAct.message).toContain('Schedule policy docs')
    expect(reAct.message).toContain('schedule_list')

    // Raw CUA fallback delivers full CUA manual in denial reason and leaves system prompt frozen
    const firstCua = await h.preExecute(agent, 'cua') as { kind: string; reason?: string }
    expect(firstCua.kind).toBe('deny')
    expect(firstCua.reason).toContain('16.9k CUA full manual')
    const secondCua = await h.preExecute(agent, 'cua') as { kind: string }
    expect(secondCua.kind).toBe('allow')
    const turn3 = await h.assemblePrompt(agent, buildSections(h.visibleToolsOf(agent)))
    expect(turn3.sections).toEqual(turn1.sections)
    h.dispose()
  })

  it('does not inject catalog or restrict tools under locked-down presets like chat', async () => {
    const h = createHarness({
      installedInheritedTools: [...allInheritedTools, 'web_search', 'web_fetch'],
      mode: 'native',
      presetAllow: ['web_search', 'web_fetch'],
    })
    const agent = await h.createAgent('chat-agent')

    expect(h.deniedOf(agent)).toEqual([])
    const assembled = await h.assemblePrompt(agent, [
      { name: 'tool:schedule', order: 2500, text: '' },
      { name: 'computer-use:dsh-cua', order: 2250, text: 'cua docs' },
    ])
    expect(assembled.sections.find(s => s.name === CATALOG_SECTION_NAME)).toBeUndefined()
    h.dispose()
  })

  it('inherits parent activations via session.header.parentSession and seeds resumed sessions via async readEvents()', async () => {
    const h = createHarness({ installedInheritedTools: ['schedule_create', 'timeline_tree'] })
    const parent = await h.createAgent('parent-session')
    await h.activator.execute({ capabilities: ['schedule'] }, { agent: parent })
    h.disposeAgent(parent)

    const child = await h.createAgent('child-session', { parentSession: 'parent-session' })
    expect(h.visibleToolsOf(child)).toContain('schedule_create')
    expect(h.visibleToolsOf(child)).not.toContain('timeline_tree')

    const resumed = await h.createAgent('resumed-session', {
      source: 'resume',
      readEvents: async () => [
        {
          type: 'system/message',
          data: {
            message: {
              source: {
                kind: 'system-prompt',
                sections: [{ name: 'computer-use:dsh-cua', state: 'active' }],
              },
            },
          },
        },
        {
          type: 'tool/call',
          data: { name: ACTIVATOR_TOOL_NAME, arguments: { capabilities: ['timeline_goal'] } },
        },
      ],
    })
    expect(h.visibleToolsOf(resumed)).toContain('timeline_tree')
    expect(h.visibleToolsOf(resumed)).not.toContain('schedule_create')
    expect(CAPABILITIES.length).toBe(10)
    h.dispose()
  })

  it('stripManagedToolsFromSdk removes only managed capabilities and preserves third-party dynamic tools', async () => {
    const rawSdk = [
      'interface ToolArgsMap {',
      '  /** Create schedule */',
      '  schedule_create: {',
      '    /** Nested object */',
      '    meta: { tag: string };',
      '  };',
      '  /** Wait condition */',
      '  thirdparty_wait: {',
      '    session_id: string;',
      '    text?: string;',
      '  };',
      '}',
      'interface ToolOutputMap {',
      '  schedule_create: { id: string };',
      '  thirdparty_wait: { satisfied: boolean };',
      '}',
    ].join('\n')
    const stripped = stripManagedToolsFromSdk(rawSdk, ['schedule_create'])
    expect(stripped).not.toContain('schedule_create')
    expect(stripped).not.toContain('Create schedule')
    expect(stripped).toContain('thirdparty_wait:')
    expect(stripped).toContain('Wait condition')
    expect(stripped).toContain('satisfied: boolean')

    // End-to-end PTC check: external plugin unlocks thirdparty_wait after turn 1,
    // tools:sdk MUST include thirdparty_wait while keeping schedule_create folded.
    const dynamicExternal = new Set(['thirdparty_navigate'])
    const buildSections = (visible: string[]) => {
      const combined = [...new Set([...visible, ...dynamicExternal])].sort()
      const sdkLines = [
        'interface ToolArgsMap {',
        ...combined.map(name => `  ${name}: { session_id?: string };`),
        '}',
      ].join('\n')
      return [
        { name: 'core:identity', order: -1000, text: 'identity' },
        { name: 'tool:schedule', order: 2500, text: visible.includes('schedule_create') ? 'Schedule policy docs' : '' },
        { name: 'tools:sdk', order: 5000, text: sdkLines },
      ]
    }

    const h = createHarness({
      installedInheritedTools: ['schedule_create', 'schedule_list', 'bash'],
      mode: 'ptc',
      sectionsProvider: buildSections,
    })
    const agent = await h.createAgent('ptc-third-party')

    const turn1 = await h.assemblePrompt(agent, buildSections(h.visibleToolsOf(agent)))
    const sdk1 = turn1.sections.find(s => s.name === 'tools:sdk')!.text
    expect(sdk1).toContain('thirdparty_navigate:')
    expect(sdk1).not.toContain('thirdparty_wait:')
    expect(sdk1).not.toContain('schedule_create:')
    expect(turn1.sections.find(s => s.name === EXTERNAL_SDK_DELTA_SECTION_NAME)).toBeUndefined()

    // External plugin unlocks thirdparty_wait on turn 2:
    // tools:sdk stays byte-identical to turn 1 (no full 44k SDK re-emission),
    // while ONLY the newly unlocked thirdparty_wait signature is emitted in immutable delta :1!
    dynamicExternal.add('thirdparty_wait')
    const turn2 = await h.assemblePrompt(agent, buildSections(h.visibleToolsOf(agent)))
    const sdk2 = turn2.sections.find(s => s.name === 'tools:sdk')!.text
    const delta1 = turn2.sections.find(s => s.name === `${EXTERNAL_SDK_DELTA_SECTION_NAME}:1`)?.text ?? ''
    expect(sdk2).toBe(sdk1)
    expect(delta1).toContain('thirdparty_wait:')
    expect(delta1).not.toContain('thirdparty_navigate:')
    expect(delta1).not.toContain('bash:')
    expect(delta1).not.toContain('schedule_create:')

    // Next step with no new external tools: sections remain byte-identical.
    const turn2b = await h.assemblePrompt(agent, buildSections(h.visibleToolsOf(agent)))
    expect(turn2b.sections).toEqual(turn2.sections)

    // External plugin loads thirdparty_find on demand ->
    // delta :1 stays byte-identical (not re-emitted before compaction, yet preserved on compaction rebuild!),
    // while delta :2 emits ONLY thirdparty_find!
    dynamicExternal.add('thirdparty_find')
    const turn2c = await h.assemblePrompt(agent, buildSections(h.visibleToolsOf(agent)))
    const delta1After = turn2c.sections.find(s => s.name === `${EXTERNAL_SDK_DELTA_SECTION_NAME}:1`)?.text ?? ''
    const delta2 = turn2c.sections.find(s => s.name === `${EXTERNAL_SDK_DELTA_SECTION_NAME}:2`)?.text ?? ''
    expect(turn2c.sections.find(s => s.name === 'tools:sdk')!.text).toBe(sdk1)
    expect(delta1After).toBe(delta1)
    expect(delta2).toContain('thirdparty_find:')
    expect(delta2).not.toContain('thirdparty_wait:')

    // Simulating compaction/summary rebuild: full sections snapshot contains ALL unlocked external tools
    // (thirdparty_navigate in frozen tools:sdk + thirdparty_wait in delta:1 + thirdparty_find in delta:2).
    const allSectionText = turn2c.sections.map(s => s.text).join('\n')
    expect(allSectionText).toContain('thirdparty_navigate:')
    expect(allSectionText).toContain('thirdparty_wait:')
    expect(allSectionText).toContain('thirdparty_find:')

    // Activating managed `schedule` returns ONLY schedule delta (not thirdparty_wait/find) and keeps sections identical before compaction!
    const actRes = await h.activator.execute({ capabilities: ['schedule'] }, { agent }) as { message: string }
    expect(actRes.message).toContain('schedule_create')
    expect(actRes.message).not.toContain('thirdparty_wait')
    expect(actRes.message).not.toContain('thirdparty_find')
    const turn3 = await h.assemblePrompt(agent, buildSections(h.visibleToolsOf(agent)))
    expect(turn3.sections).toEqual(turn2c.sections)

    // After a real compaction/summary event (via async readEvents() only, matching real DSH Session without sync .events),
    // rebuild restores BOTH external deltas AND activated managed capability docs/signatures!
    agent.session.events = undefined
    agent.session.readEvents = async () => [{ type: 'compaction/summary', data: {} }]
    const afterCompact = await h.assemblePrompt(agent, buildSections(h.visibleToolsOf(agent)))
    const recoveredText = afterCompact.sections.map(s => s.text).join('\n')
    expect(recoveredText).toContain('thirdparty_navigate:')
    expect(recoveredText).toContain('thirdparty_wait:')
    expect(recoveredText).toContain('thirdparty_find:')
    expect(recoveredText).toContain('Schedule policy docs')
    expect(recoveredText).toContain('schedule_create')
    // Subsequent steps after compaction remain byte-identical (no repeated rebuild drift)
    const afterCompactNext = await h.assemblePrompt(agent, buildSections(h.visibleToolsOf(agent)))
    expect(afterCompactNext.sections).toEqual(afterCompact.sections)
    h.dispose()
  })

  it('omits timeline_* from timeline_goal catalog summary when timeline tools are not installed', async () => {
    const goalOnly = createHarness({
      installedInheritedTools: ['get_goal', 'create_goal', 'update_goal'],
    })
    const agent1 = await goalOnly.createAgent('s-goal-only')
    const res1 = await goalOnly.assemblePrompt(agent1, [
      { name: 'tool:goal', order: 10, text: 'Goal guidance' },
    ])
    const catalog1 = res1.sections.find(s => s.name === CATALOG_SECTION_NAME)?.text ?? ''
    expect(catalog1).toContain('`timeline_goal` (Goal Tracking):')
    expect(catalog1).not.toContain('timeline_*')
    goalOnly.dispose()

    const withTimeline = createHarness({
      installedInheritedTools: ['timeline_tree', 'timeline_tasks', 'get_goal', 'create_goal', 'update_goal'],
    })
    const agent2 = await withTimeline.createAgent('s-with-timeline')
    const res2 = await withTimeline.assemblePrompt(agent2, [
      { name: 'timeline:planning', order: 10, text: 'Timeline guidance' },
      { name: 'tool:goal', order: 11, text: 'Goal guidance' },
    ])
    const catalog2 = res2.sections.find(s => s.name === CATALOG_SECTION_NAME)?.text ?? ''
    expect(catalog2).toContain('`timeline_goal` (Timeline & Goal Planning):')
    expect(catalog2).toContain('timeline_*')
    withTimeline.dispose()
  })

  it('folds persistent terminal tools and both pty prompt sections until activated', async () => {
    const terminalTools = [
      'terminal_open', 'terminal_send', 'terminal_read', 'terminal_signal',
      'terminal_close', 'terminal_list', 'user_terminal_list', 'user_terminal_read',
    ]
    const h = createHarness({
      installedInheritedTools: [...terminalTools, 'pwsh'],
    })
    const agent = await h.createAgent('s-terminal')
    const baseSections = [
      { name: 'tool:pty', order: 20, text: 'PTY persistent terminal guidance' },
      { name: 'tool:pty-panel', order: 21, text: 'Visible sidebar terminal guidance' },
    ]
    const initial = await h.assemblePrompt(agent, baseSections)
    expect(h.visibleToolsOf(agent)).toEqual(['activate_capability', 'pwsh'])
    expect(initial.sections.some(s => s.name === 'tool:pty')).toBe(false)
    expect(initial.sections.some(s => s.name === 'tool:pty-panel')).toBe(false)
    const catalog = initial.sections.find(s => s.name === CATALOG_SECTION_NAME)?.text ?? ''
    expect(catalog).toContain('`terminal` (Persistent Terminals):')

    const activated = await h.activator.execute({ capabilities: ['terminal'] }, { agent }) as { message: string }
    expect(activated.message).toContain('PTY persistent terminal guidance')
    expect(activated.message).toContain('Visible sidebar terminal guidance')
    expect(h.visibleToolsOf(agent)).toEqual(['activate_capability', ...terminalTools, 'pwsh'].sort())

    // System prompt stays frozen (KV-cache friendly) after activation.
    const next = await h.assemblePrompt(agent, baseSections)
    expect(next.sections).toEqual(initial.sections)
    h.dispose()
  })

  it('folds subagent delegation and worktree tools plus tool:subagent guidance until activated', async () => {
    const subagentTools = [
      'subagent', 'subagent_fork', 'list_agents', 'wait_agent',
      'list_subagent_models', 'send_message', 'enter_worktree', 'exit_worktree',
    ]
    const h = createHarness({
      installedInheritedTools: [...subagentTools, 'interrupt_agent', 'pwsh'],
    })
    const agent = await h.createAgent('s-subagents')
    const baseSections = [
      { name: 'tool:subagent', order: 30, text: 'Delegation guidance and concurrency limit' },
    ]
    const initial = await h.assemblePrompt(agent, baseSections)
    expect(h.visibleToolsOf(agent)).toEqual(['activate_capability', 'interrupt_agent', 'pwsh'])
    expect(initial.sections.some(s => s.name === 'tool:subagent')).toBe(false)
    const catalog = initial.sections.find(s => s.name === CATALOG_SECTION_NAME)?.text ?? ''
    expect(catalog).toContain('`subagents` (Subagent Delegation & Worktrees):')
    expect(catalog).toContain('enter_worktree')

    const activated = await h.activator.execute({ capabilities: ['subagents'] }, { agent }) as { message: string }
    expect(activated.message).toContain('Delegation guidance and concurrency limit')
    expect(h.visibleToolsOf(agent)).toEqual(
      ['activate_capability', ...subagentTools, 'interrupt_agent', 'pwsh'].sort(),
    )
    expect(h.visibleToolsOf(agent)).toContain('interrupt_agent')

    const next = await h.assemblePrompt(agent, baseSections)
    expect(next.sections).toEqual(initial.sections)
    h.dispose()
  })

  it('folds elevated command tools in native mode until activated', async () => {
    const elevateTools = ['elevated_run', 'elevated_wait', 'elevate_setup', 'elevated_cancel']
    const h = createHarness({
      installedInheritedTools: [...elevateTools, 'pwsh'],
    })
    const agent = await h.createAgent('s-elevate-native')
    const initial = await h.assemblePrompt(agent, [])
    expect(h.visibleToolsOf(agent)).toEqual(['activate_capability', 'pwsh'])
    const catalog = initial.sections.find(s => s.name === CATALOG_SECTION_NAME)?.text ?? ''
    expect(catalog).toContain('`elevate` (Elevated Commands (UAC)):')

    const activated = await h.activator.execute({ capabilities: ['elevate'] }, { agent }) as { message: string }
    expect(activated.message).toContain('Activated: elevate.')
    expect(h.visibleToolsOf(agent)).toEqual(['activate_capability', ...elevateTools, 'pwsh'].sort())

    const next = await h.assemblePrompt(agent, [])
    expect(next.sections).toEqual(initial.sections)
    h.dispose()
  })

  it('folds elevated command tools in PTC mode and returns only their incremental SDK delta on activation', async () => {
    const elevateTools = ['elevated_run', 'elevated_wait', 'elevate_setup', 'elevated_cancel']
    const buildSections = (visible: string[]) => {
      const sdkLines = [
        'interface ToolArgsMap {',
        ...visible.map(name => `  ${name}: { /* ${name} args */ };`),
        '}',
      ].join('\n')
      return [
        { name: 'core:identity', order: -1000, text: 'identity' },
        { name: 'tools:sdk', order: 5000, text: sdkLines },
      ]
    }
    const h = createHarness({
      installedInheritedTools: [...elevateTools, 'bash'],
      mode: 'ptc',
      sectionsProvider: buildSections,
    })
    const agent = await h.createAgent('s-elevate-ptc')
    expect(h.visibleToolsOf(agent)).toEqual(['activate_capability', 'bash'])
    const turn1 = await h.assemblePrompt(agent, buildSections(h.visibleToolsOf(agent)))
    const sdk1 = turn1.sections.find(s => s.name === 'tools:sdk')!.text
    expect(sdk1).not.toContain('elevated_run')
    const catalog = turn1.sections.find(s => s.name === CATALOG_SECTION_NAME)?.text ?? ''
    expect(catalog).toContain('`elevate`')

    const activated = await h.activator.execute({ capabilities: ['elevate'] }, { agent }) as { message: string }
    expect(activated.message).toContain('elevated_run')
    expect(activated.message).toContain('elevated_cancel')
    expect(activated.message).not.toContain('bash:')
    expect(h.visibleToolsOf(agent)).toEqual(['activate_capability', ...elevateTools, 'bash'].sort())

    const turn2 = await h.assemblePrompt(agent, buildSections(h.visibleToolsOf(agent)))
    expect(turn2.sections).toEqual(turn1.sections)
    expect(turn2.sections.find(s => s.name === 'tools:sdk')!.text).toBe(sdk1)
    h.dispose()
  })

  it('folds all browser tools and tool:browser with zero system mutation or external delta in PTC mode, and restores after compaction', async () => {
    const browserTools = [
      'webpage_navigate', 'webpage_tabs', 'webpage_snapshot', 'webpage_mouse',
      'webpage_input', 'webpage_wait', 'webpage_execute', 'webpage_find',
      'webpage_element', 'webpage_screenshot', 'webpage_debug', 'webpage_dialog',
      'webpage_upload', 'webpage_download', 'webpage_tools',
    ]
    const buildSections = (visible: string[]) => {
      const sdkLines = [
        'interface ToolArgsMap {',
        ...visible.map(name => `  ${name}: { session_id?: string };`),
        '}',
      ].join('\n')
      return [
        { name: 'core:identity', order: -1000, text: 'identity' },
        { name: 'tool:browser', order: 2050, text: 'Full browser instructions including webpage_snapshot and webpage_debug' },
        { name: 'tools:sdk', order: 5000, text: sdkLines },
      ]
    }
    const h = createHarness({
      installedInheritedTools: [...browserTools, 'pwsh'],
      mode: 'ptc',
      sectionsProvider: buildSections,
    })
    const agent = await h.createAgent('s-browser-ptc')
    expect(h.visibleToolsOf(agent)).toEqual(['activate_capability', 'pwsh'])

    const turn1 = await h.assemblePrompt(agent, buildSections(h.visibleToolsOf(agent)))
    expect(turn1.sections.some(s => s.name === 'tool:browser')).toBe(false)
    expect(turn1.sections.find(s => s.name === 'tools:sdk')!.text).not.toContain('webpage_')
    expect(turn1.sections.find(s => s.name === CATALOG_SECTION_NAME)?.text ?? '').toContain('`browser` (Browser Automation):')

    const actRes = await h.activator.execute({ capabilities: ['browser'] }, { agent }) as {
      activated: string[]
      message: string
    }
    expect(actRes.activated).toEqual(['browser'])
    expect(actRes.message).toContain('Full browser instructions including webpage_snapshot and webpage_debug')
    expect(actRes.message).toContain('webpage_navigate:')
    expect(actRes.message).toContain('webpage_debug:')
    expect(actRes.message).not.toContain('pwsh:')
    expect(h.visibleToolsOf(agent)).toEqual(['activate_capability', 'pwsh', ...browserTools].sort())

    // Next assembly: zero tool:browser update and zero external-sdk-delta:1!
    const turn2 = await h.assemblePrompt(agent, buildSections(h.visibleToolsOf(agent)))
    expect(turn2.sections).toEqual(turn1.sections)
    expect(turn2.sections.some(s => s.name.startsWith(`${EXTERNAL_SDK_DELTA_SECTION_NAME}:`))).toBe(false)

    // After compaction/summary, full browser docs + signatures are restored!
    agent.session.events = undefined
    agent.session.readEvents = async () => [{ type: 'compaction/summary', data: {} }]
    const afterCompact = await h.assemblePrompt(agent, buildSections(h.visibleToolsOf(agent)))
    const recoveredText = afterCompact.sections.map(s => s.text).join('\n')
    expect(recoveredText).toContain('Full browser instructions including webpage_snapshot and webpage_debug')
    expect(recoveredText).toContain('webpage_navigate:')
    expect(recoveredText).toContain('webpage_debug:')
    h.dispose()
  })
})
