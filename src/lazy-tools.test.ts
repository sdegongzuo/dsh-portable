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
  model: { current: () => { provider: string; model: string } | undefined }
  ctx: {
    tools: {
      get: (name: string, scope?: FakeAgent) => { name: string; description?: string } | undefined
      getAll?: (scope?: FakeAgent) => Array<{ name: string }>
      restrict: (filter: { allow?: string[]; deny?: string[] }) => () => void
    }
  }
}

interface HarnessOptions {
  installedInheritedTools: string[]
  mode?: 'native' | 'ptc'
  presetAllow?: string[]
  routeToolUpdate?: 'in-history' | 'addition-only' | null
  routeError?: boolean
  sectionsProvider?: (visibleTools: string[]) => Array<{ name: string; order: number; text: string }>
  resolveModelInfo?: (provider: string, model: string) => Promise<{
    provider?: string
    id?: string
    name?: string
    toolUpdate?: 'in-history' | 'addition-only' | null
  } | undefined>
  deferModelSelection?: boolean
}

function createHarness(options: HarnessOptions) {
  const mode = options.mode ?? 'native'
  const inherited = new Set(options.installedInheritedTools)
  const presetAllow = options.presetAllow ? new Set(options.presetAllow) : undefined
  const routeSelection = { provider: 'test', model: 'model' }
  let modelSelection: { provider: string; model: string } | undefined = options.deferModelSelection
    ? undefined
    : routeSelection
  let routeToolUpdate: 'in-history' | 'addition-only' | null = options.routeToolUpdate === undefined ? 'addition-only' : options.routeToolUpdate
  let routeError = options.routeError ?? false
  const llm = {
    resolveModelInfo: async (provider: string, model: string) => {
      if (options.resolveModelInfo) return options.resolveModelInfo(provider, model)
      if (routeError) throw new Error('route capability lookup failed')
      return {
        provider,
        id: model,
        name: model,
        toolUpdate: routeToolUpdate ?? undefined,
      }
    },
  }
  const deniedByAgent = new Map<FakeAgent, Set<string>>()
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
  const registeredTools = new Map<string, {
    name: string
    parameters: Record<string, unknown>
    output: {
      schema: Record<string, unknown>
      render: (args: unknown, value: unknown) => Array<{ type: string; text: string }>
      presentationMeta?: (args: unknown, value: unknown) => unknown
    }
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
    hooks?: {
      onNext?: (agent: FakeAgent) => void
      modelSelection?: { provider: string; model: string }
    },
  ) {
    const base = { sections, contexts, variables: {} }
    const handlers = listeners.get('system-prompt/assemble') ?? []
    let current = base
    const handlerContext = hooks?.modelSelection === undefined
      ? { agent }
      : { agent, modelSelection: hooks.modelSelection }
    for (const fn of handlers) {
      current = (await fn(current, handlerContext, async () => {
        hooks?.onNext?.(agent)
        return current
      })) as typeof base
    }
    return current
  }

  const ctx = {
    get: (name: string) => (name === 'llm' ? llm : undefined),
    llm,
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
        output: {
          schema: Record<string, unknown>
          render: (args: unknown, value: unknown) => Array<{ type: string; text: string }>
          presentationMeta?: (args: unknown, value: unknown) => unknown
        }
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
      onCreated?: (agent: FakeAgent) => void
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
      model: { current: () => modelSelection },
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
          getAll: (scope?: FakeAgent) => {
            if (mode === 'ptc') {
              if (scope === undefined) return [...inherited].sort().map(name => ({ name }))
              return [{ name: 'run_code' }]
            }
            if (scope === undefined) return [...inherited].sort().map(name => ({ name }))
            return visibleInheritedFor(scope).map(name => ({ name }))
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
    opts?.onCreated?.(agent)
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
    setRoute: (next: { provider?: string; model?: string; toolUpdate?: 'in-history' | 'addition-only' | null; error?: boolean }) => {
      if (next.provider !== undefined) routeSelection.provider = next.provider
      if (next.model !== undefined) routeSelection.model = next.model
      if (next.toolUpdate !== undefined) routeToolUpdate = next.toolUpdate
      if (next.error !== undefined) routeError = next.error
    },
    setModelSelection: (next: { provider?: string; model?: string }) => {
      if (next.provider !== undefined) routeSelection.provider = next.provider
      if (next.model !== undefined) routeSelection.model = next.model
      modelSelection = routeSelection
    },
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

  it('delivers structured activation docs meta and prefers it over rendered text on restore', async () => {
    const h = createHarness({ installedInheritedTools: ['schedule_create', 'pwsh'] })
    const agent = await h.createAgent('s-meta-source')
    const activation = await h.activator.execute({ capabilities: ['schedule'] }, { agent }) as {
      docs: Array<{ id: string; text: string }>
    }
    expect(activation.docs).toHaveLength(1)
    expect(activation.docs[0]!.id).toBe('schedule')
    expect(activation.docs[0]!.text.startsWith('### Scheduled Tasks (`schedule`)')).toBe(true)
    const meta = h.activator.output.presentationMeta!({ capabilities: ['schedule'] }, activation)
    expect(meta).toEqual({ version: 1, docs: activation.docs })

    const structuredDoc = '### Scheduled Tasks (`schedule`)\n\nFROM STRUCTURED META'
    const hResume = createHarness({
      installedInheritedTools: ['schedule_create', 'pwsh'],
      sectionsProvider: visible => (visible.includes('schedule_create')
        ? [{ name: 'tool:schedule', order: 2500, text: 'PROBE FALLBACK SHOULD NOT BE USED' }]
        : []),
    })
    const resumed = await hResume.createAgent('s-meta-resume-native', {
      source: 'resume',
      readEvents: async () => [
        {
          type: 'tool/call',
          data: { callId: 'c1', name: ACTIVATOR_TOOL_NAME, arguments: JSON.stringify({ capabilities: ['schedule'] }) },
        },
        {
          type: 'tool/result',
          data: {
            meta: { version: 1, docs: [{ id: 'schedule', text: structuredDoc }] },
            message: { toolCallId: 'c1', content: [{ type: 'text', text: 'Activated: schedule.' }] },
          },
        },
      ],
    })
    const repeated = await hResume.activator.execute({ capabilities: ['schedule'] }, { agent: resumed }) as {
      alreadyActive: string[]
      message: string
    }
    expect(repeated.alreadyActive).toEqual(['schedule'])
    expect(repeated.message).toContain('FROM STRUCTURED META')
    expect(repeated.message).not.toContain('PROBE FALLBACK SHOULD NOT BE USED')

    const hPtc = createHarness({
      installedInheritedTools: ['schedule_create', 'pwsh'],
      mode: 'ptc',
    })
    const ptcResumed = await hPtc.createAgent('s-meta-resume-ptc', {
      source: 'resume',
      readEvents: async () => [
        {
          type: 'tool/ptc-dispatch',
          data: {
            rootCallId: 'run',
            parentCallId: 'run',
            subCallId: 'run:ptc:1',
            name: ACTIVATOR_TOOL_NAME,
            arguments: { capabilities: ['schedule'] },
            isError: false,
            content: [{ type: 'text', text: 'Activated: schedule.' }],
            meta: { version: 1, docs: [{ id: 'schedule', text: structuredDoc }] },
          },
        },
      ],
    })
    const ptcRepeated = await hPtc.activator.execute({ capabilities: ['schedule'] }, { agent: ptcResumed }) as {
      alreadyActive: string[]
      message: string
    }
    expect(ptcRepeated.alreadyActive).toEqual(['schedule'])
    expect(ptcRepeated.message).toContain('FROM STRUCTURED META')
    h.dispose()
    hResume.dispose()
    hPtc.dispose()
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
          type: 'tool/call',
          data: { callId: 'call-1', name: ACTIVATOR_TOOL_NAME, arguments: JSON.stringify({ capabilities: ['timeline_goal'] }) },
        },
        {
          type: 'tool/result',
          data: {
            message: {
              toolCallId: 'call-1',
              content: [{ type: 'text', text: 'Activated: timeline_goal.' }],
            },
          },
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
      'webpage_touch', 'webpage_future_gesture',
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
    expect(actRes.message).toContain('webpage_touch:')
    expect(actRes.message).toContain('webpage_future_gesture:')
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
    expect(recoveredText).toContain('webpage_touch:')
    expect(recoveredText).toContain('webpage_future_gesture:')
    h.dispose()
  })

  it('folds newly added family tools by prefix in native mode without editing capability lists', async () => {
    const familyTools = [
      'schedule_archive', 'timeline_fork', 'memory_export',
      'terminal_focus', 'user_terminal_write', 'elevated_shell',
      'webpage_touch', 'webpage_future_gesture',
    ]
    const h = createHarness({
      installedInheritedTools: [...familyTools, 'pwsh'],
      mode: 'native',
    })
    const agent = await h.createAgent('s-prefix-native')
    expect(h.visibleToolsOf(agent)).toEqual(['activate_capability', 'pwsh'])
    expect(h.deniedOf(agent)).toEqual(expect.arrayContaining(familyTools))

    const initial = await h.assemblePrompt(agent, [
      { name: 'tool:schedule', order: 2500, text: 'Schedule policy docs' },
      { name: 'tool:browser', order: 2050, text: 'Browser docs' },
    ])
    expect(initial.sections.some(s => s.name === 'tool:schedule')).toBe(false)
    expect(initial.sections.some(s => s.name === 'tool:browser')).toBe(false)
    const catalog = initial.sections.find(s => s.name === CATALOG_SECTION_NAME)?.text ?? ''
    expect(catalog).toContain('`schedule` (Scheduled Tasks):')
    expect(catalog).toContain('`browser` (Browser Automation):')

    const activated = await h.activator.execute({ capabilities: ['schedule', 'browser'] }, { agent }) as { message: string }
    expect(activated.message).toContain('Schedule policy docs')
    expect(activated.message).toContain('Browser docs')
    expect(h.visibleToolsOf(agent)).toEqual(
      ['activate_capability', 'webpage_future_gesture', 'webpage_touch', 'schedule_archive', 'pwsh'].sort(),
    )

    const next = await h.assemblePrompt(agent, [
      { name: 'tool:schedule', order: 2500, text: 'Schedule policy docs' },
      { name: 'tool:browser', order: 2050, text: 'Browser docs' },
    ])
    expect(next.sections).toEqual(initial.sections)
    h.dispose()
  })

  it('degrades to section-only folding on native routes without toolUpdate and fails closed when lookup fails', async () => {
    const h = createHarness({
      installedInheritedTools: [
        'schedule_create', 'webpage_touch', 'memory_read', 'plugin_manager', 'elevated_run', 'pwsh',
      ],
      routeToolUpdate: null,
    })
    const agent = await h.createAgent('s-route-fallback')
    expect(h.deniedOf(agent)).toEqual([])
    expect(h.visibleToolsOf(agent)).toEqual([
      'activate_capability', 'elevated_run', 'memory_read', 'plugin_manager', 'pwsh', 'schedule_create', 'webpage_touch',
    ].sort())
    const sections = [
      { name: 'tool:schedule', order: 2500, text: 'Schedule policy docs' },
      { name: 'tool:browser', order: 2050, text: 'Browser docs' },
      { name: 'memory:index', order: 2400, text: 'Memory index' },
    ]
    const initial = await h.assemblePrompt(agent, sections)
    expect(initial.sections.some(s => s.name === 'tool:schedule')).toBe(false)
    expect(initial.sections.some(s => s.name === 'tool:browser')).toBe(false)
    expect(initial.sections.some(s => s.name === 'memory:index')).toBe(true)
    const catalog = initial.sections.find(s => s.name === CATALOG_SECTION_NAME)?.text ?? ''
    const catalogIds = [...catalog.matchAll(/^- `([^`]+)`/gm)].map(match => match[1]).sort()
    expect(catalogIds).toEqual(['browser', 'schedule'])
    const toolsBeforeActivation = h.visibleToolsOf(agent)
    const activated = await h.activator.execute({ capabilities: ['schedule', 'browser'] }, { agent }) as { message: string }
    expect(activated.message).toContain('Schedule policy docs')
    expect(activated.message).toContain('Browser docs')
    expect(h.visibleToolsOf(agent)).toEqual(toolsBeforeActivation)
    expect(h.deniedOf(agent)).toEqual([])
    const next = await h.assemblePrompt(agent, sections)
    expect(next.sections).toEqual(initial.sections)

    const hError = createHarness({
      installedInheritedTools: ['schedule_create', 'pwsh'],
      routeError: true,
    })
    const errorAgent = await hError.createAgent('s-route-error')
    expect(hError.deniedOf(errorAgent)).toEqual([])
    expect(hError.visibleToolsOf(errorAgent)).toContain('schedule_create')
    const errorAssembled = await hError.assemblePrompt(errorAgent, [
      { name: 'tool:schedule', order: 2500, text: 'Schedule policy docs' },
    ])
    expect(errorAssembled.sections.some(s => s.name === 'tool:schedule')).toBe(false)
    expect(errorAssembled.sections.find(s => s.name === CATALOG_SECTION_NAME)?.text).toContain('`schedule`')
    h.dispose()
    hError.dispose()
  })

  it('keeps PTC tool folding when the native route lacks toolUpdate', async () => {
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
      installedInheritedTools: ['schedule_create', 'bash'],
      mode: 'ptc',
      routeToolUpdate: null,
      sectionsProvider: buildSections,
    })
    const agent = await h.createAgent('s-ptc-no-toolupdate')
    expect(h.deniedOf(agent)).toEqual(expect.arrayContaining(['schedule_create']))
    expect(h.visibleToolsOf(agent)).toEqual(['activate_capability', 'bash'])
    const turn = await h.assemblePrompt(agent, buildSections(h.visibleToolsOf(agent)))
    expect(turn.sections.find(s => s.name === 'tools:sdk')!.text).not.toContain('schedule_create')
    h.dispose()
  })

  it('lifts remaining native masks once when switching to a route without toolUpdate', async () => {
    const h = createHarness({
      installedInheritedTools: ['schedule_create', 'webpage_touch', 'pwsh'],
    })
    const agent = await h.createAgent('s-route-switch')
    expect(h.deniedOf(agent)).toEqual(expect.arrayContaining(['schedule_create', 'webpage_touch']))
    const sections = [
      { name: 'tool:schedule', order: 2500, text: 'Schedule policy docs' },
      { name: 'tool:browser', order: 2050, text: 'Browser docs' },
    ]
    const initial = await h.assemblePrompt(agent, sections)
    h.setRoute({ model: 'legacy-model', toolUpdate: null })
    const fallback = await h.assemblePrompt(agent, sections)
    expect(h.deniedOf(agent)).toEqual([])
    expect(h.visibleToolsOf(agent)).toContain('schedule_create')
    expect(h.visibleToolsOf(agent)).toContain('webpage_touch')
    expect(fallback.sections).toEqual(initial.sections)
    h.setRoute({ model: 'tool-capable-model', toolUpdate: 'addition-only' })
    const stillUnmasked = await h.assemblePrompt(agent, sections)
    expect(h.deniedOf(agent)).toEqual([])
    expect(stillUnmasked.sections).toEqual(initial.sections)
    h.dispose()
  })

  it('single-flights concurrent route resolution before freezing the first prompt', async () => {
    let releaseRoute!: () => void
    const routeGate = new Promise<void>(resolve => { releaseRoute = resolve })
    let resolveCalls = 0
    let createdAgent: FakeAgent | undefined
    const seenDenied: string[][] = []
    const h = createHarness({
      installedInheritedTools: ['schedule_create', 'pwsh'],
      resolveModelInfo: async (provider, model) => {
        resolveCalls += 1
        await routeGate
        return { provider, id: model, name: model, toolUpdate: 'addition-only' }
      },
    })
    const createPromise = h.createAgent('s-concurrent-route', {
      onCreated: agent => { createdAgent = agent },
    })
    let assemblePromise: Promise<{ sections: Array<{ name: string; order: number; text: string }> }> | undefined
    try {
      expect(createdAgent).toBeDefined()
      // agent/created restores session history asynchronously before route policy resolution
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(resolveCalls).toBe(1)
      const sections = [
        { name: 'tool:schedule', order: 2500, text: 'Schedule policy docs' },
      ]
      let assembleSettled = false
      assemblePromise = h.assemblePrompt(createdAgent!, sections, [], {
        onNext: agent => seenDenied.push(h.deniedOf(agent)),
      }).then(result => {
        assembleSettled = true
        return result
      })
      await Promise.resolve()
      expect(assembleSettled).toBe(false)
      expect(resolveCalls).toBe(1)
      releaseRoute()
      await createPromise
      await assemblePromise
      expect(resolveCalls).toBe(1)
      expect(seenDenied).toHaveLength(1)
      expect(seenDenied[0]).toContain('schedule_create')
      expect(h.deniedOf(createdAgent!)).toContain('schedule_create')
    } finally {
      releaseRoute()
      await Promise.allSettled([createPromise, ...(assemblePromise ? [assemblePromise] : [])])
      h.dispose()
    }
  })

  it('keeps pre-freeze route policy open for missing and changed selections', async () => {
    const hDeferred = createHarness({
      installedInheritedTools: ['schedule_create', 'pwsh'],
      deferModelSelection: true,
    })
    const deferred = await hDeferred.createAgent('s-deferred-selection')
    expect(hDeferred.deniedOf(deferred)).toEqual([])
    expect(hDeferred.visibleToolsOf(deferred)).toContain('schedule_create')
    hDeferred.setModelSelection({ provider: 'test', model: 'model' })
    const seenDeferred: string[][] = []
    await hDeferred.assemblePrompt(deferred, [
      { name: 'tool:schedule', order: 2500, text: 'Schedule policy docs' },
    ], [], {
      onNext: agent => seenDeferred.push(hDeferred.deniedOf(agent)),
    })
    expect(seenDeferred).toHaveLength(1)
    expect(seenDeferred[0]).toContain('schedule_create')
    hDeferred.dispose()

    const hChanged = createHarness({
      installedInheritedTools: ['schedule_create', 'pwsh'],
      routeToolUpdate: null,
    })
    const changed = await hChanged.createAgent('s-pre-freeze-route-change')
    expect(hChanged.deniedOf(changed)).toEqual([])
    hChanged.setRoute({ model: 'model-2', toolUpdate: 'addition-only' })
    const seenChanged: string[][] = []
    await hChanged.assemblePrompt(changed, [
      { name: 'tool:schedule', order: 2500, text: 'Schedule policy docs' },
    ], [], {
      onNext: agent => seenChanged.push(hChanged.deniedOf(agent)),
    })
    expect(seenChanged).toHaveLength(1)
    expect(seenChanged[0]).toContain('schedule_create')
    hChanged.dispose()
  })

  it('lifts native masks before next() when switching to an unsupported route mid-session', async () => {
    const h = createHarness({
      installedInheritedTools: ['schedule_create', 'webpage_touch', 'pwsh'],
    })
    const agent = await h.createAgent('s-route-switch-before-next')
    expect(h.deniedOf(agent)).toContain('schedule_create')
    const sections = [
      { name: 'tool:schedule', order: 2500, text: 'Schedule policy docs' },
      { name: 'tool:browser', order: 2050, text: 'Browser docs' },
    ]
    await h.assemblePrompt(agent, sections)
    expect(h.deniedOf(agent)).toContain('schedule_create')
    h.setRoute({ model: 'unsupported-model', toolUpdate: null })
    const seenDenied: string[][] = []
    const assembled = await h.assemblePrompt(agent, sections, [], {
      modelSelection: { provider: 'test', model: 'unsupported-model' },
      onNext: () => seenDenied.push(h.deniedOf(agent)),
    })
    expect(seenDenied).toEqual([[]])
    expect(h.deniedOf(agent)).toEqual([])
    expect(assembled.sections.some(s => s.name === 'tool:schedule')).toBe(false)
    h.dispose()
  })

  it('writes a structured frozen-catalog manifest and prefers it over legacy markdown on resume', async () => {
    const h = createHarness({
      installedInheritedTools: ['schedule_create', 'webpage_touch', 'pwsh'],
    })
    const agent = await h.createAgent('s-catalog-manifest')
    const initial = await h.assemblePrompt(agent, [
      { name: 'tool:schedule', order: 2500, text: 'Schedule policy docs' },
      { name: 'tool:browser', order: 2050, text: 'Browser docs' },
    ])
    const catalog = initial.sections.find(s => s.name === CATALOG_SECTION_NAME)!.text
    expect(catalog).toContain('<!-- lazy-tools:catalog-manifest ')
    expect(catalog).toContain('"capabilities":["schedule","browser"]')
    h.dispose()

    const manifestCatalog = [
      '## On-Demand Capabilities',
      '',
      '- `schedule` (Scheduled Tasks): Schedule policy docs',
      '<!-- lazy-tools:catalog-manifest {"version":1,"capabilities":["browser"]} -->',
    ].join('\n')
    const hResume = createHarness({
      installedInheritedTools: ['schedule_create', 'webpage_touch', 'pwsh'],
    })
    const resumed = await hResume.createAgent('s-catalog-manifest-resume', {
      source: 'resume',
      readEvents: async () => [
        {
          type: 'system/message',
          data: {
            message: {
              content: [{ type: 'text', text: manifestCatalog }],
              source: {
                kind: 'system-prompt',
                sections: [
                  { name: CATALOG_SECTION_NAME, order: 2600, state: 'active', contentIndex: 0 },
                ],
              },
            },
          },
        },
      ],
    })
    expect(hResume.deniedOf(resumed)).toContain('webpage_touch')
    expect(hResume.deniedOf(resumed)).not.toContain('schedule_create')
    expect(hResume.visibleToolsOf(resumed)).toContain('schedule_create')
    const assembled = await hResume.assemblePrompt(resumed, [
      { name: 'tool:schedule', order: 2500, text: 'Schedule policy docs' },
      { name: 'tool:browser', order: 2050, text: 'Browser docs' },
    ])
    expect(assembled.sections.find(s => s.name === CATALOG_SECTION_NAME)!.text).toBe(manifestCatalog)
    expect(assembled.sections.some(s => s.name === 'tool:schedule')).toBe(true)
    expect(assembled.sections.some(s => s.name === 'tool:browser')).toBe(false)
    hResume.dispose()
  })

  it('restores frozen PTC layout, delivered docs, and compaction recovery on resume', async () => {
    const frozenSdk = [
      'interface ToolArgsMap {',
      '  activate_capability: { capabilities: string[] };',
      '  pwsh: { command: string };',
      '}',
    ].join('\n')
    const catalogText = [
      '## On-Demand Capabilities',
      '',
      '- `schedule` (Scheduled Tasks): Schedule policy docs',
      '- `browser` (Browser Automation): Browser docs',
    ].join('\n')
    const scheduleDoc = [
      '### Scheduled Tasks (`schedule`)',
      '',
      'Schedule policy docs',
      '',
      '#### Newly Unlocked Tool Signatures (available in `run_code` via `tools.*`)',
      '',
      '```ts',
      '  schedule_create: { title: string };',
      '```',
    ].join('\n')
    const events: SessionEvent[] = [
      {
        type: 'system/message',
        data: {
          message: {
            content: [
              { type: 'text', text: frozenSdk },
              { type: 'text', text: catalogText },
            ],
            source: {
              kind: 'system-prompt',
              sections: [
                { name: 'tools:sdk', order: 5000, state: 'active', contentIndex: 0 },
                { name: CATALOG_SECTION_NAME, order: 2600, state: 'active', contentIndex: 1 },
              ],
            },
          },
        },
      },
      {
        type: 'tool/call',
        data: { callId: 'call-1', name: ACTIVATOR_TOOL_NAME, arguments: JSON.stringify({ capabilities: ['schedule'] }) },
      },
      {
        type: 'tool/result',
        data: {
          message: {
            toolCallId: 'call-1',
            content: [{ type: 'text', text: `Activated: schedule.\n\n${scheduleDoc}` }],
          },
        },
      },
    ]
    const buildSections = (visible: string[]) => {
      const sdkLines = [
        'interface ToolArgsMap {',
        ...visible.map(name => `  ${name}: { /* ${name} args */ };`),
        '}',
      ].join('\n')
      return [
        { name: 'core:identity', order: -1000, text: 'identity' },
        { name: 'tool:schedule', order: 2500, text: 'Schedule policy docs' },
        { name: 'tool:browser', order: 2050, text: 'Full browser instructions' },
        { name: 'tools:sdk', order: 5000, text: sdkLines },
      ]
    }
    const h = createHarness({
      installedInheritedTools: ['schedule_create', 'schedule_list', 'webpage_touch', 'webpage_navigate', 'pwsh'],
      mode: 'ptc',
      sectionsProvider: buildSections,
    })
    const resumed = await h.createAgent('s-resume-ptc', {
      source: 'resume',
      readEvents: async () => events,
    })
    expect(h.visibleToolsOf(resumed)).toContain('schedule_create')
    expect(h.visibleToolsOf(resumed)).not.toContain('webpage_touch')
    const sections = buildSections(h.visibleToolsOf(resumed))
    const initial = await h.assemblePrompt(resumed, sections)
    expect(initial.sections.find(s => s.name === 'tools:sdk')!.text).toBe(frozenSdk)
    expect(initial.sections.find(s => s.name === CATALOG_SECTION_NAME)!.text).toBe(catalogText)
    expect(initial.sections.some(s => s.name === 'tool:schedule')).toBe(false)
    expect(initial.sections.some(s => s.name === 'tool:browser')).toBe(false)
    expect(initial.sections.some(s => s.name === 'lazy-tools:activated-capabilities')).toBe(false)

    const repeated = await h.activator.execute({ capabilities: ['schedule'] }, { agent: resumed }) as {
      alreadyActive: string[]
      message: string
    }
    expect(repeated.alreadyActive).toEqual(['schedule'])
    expect(repeated.message).toContain('Schedule policy docs')
    expect(repeated.message).toContain('schedule_create: { title: string };')
    expect(repeated.message).not.toContain('Activated: schedule.')

    resumed.session.readEvents = async () => [...events, { type: 'compaction/summary', data: {} }]
    const afterCompaction = await h.assemblePrompt(resumed, sections)
    const recovery = afterCompaction.sections.find(s => s.name === 'lazy-tools:activated-capabilities')
    expect(recovery?.text).toContain('Schedule policy docs')
    expect(recovery?.text).toContain('schedule_create: { title: string };')
    expect(afterCompaction.sections.find(s => s.name === 'tools:sdk')!.text).toBe(frozenSdk)
    expect(afterCompaction.sections.find(s => s.name === CATALOG_SECTION_NAME)!.text).toBe(catalogText)
    h.dispose()
  })

  it('restores PTC internal dispatches from tool/ptc-dispatch events on resume', async () => {
    const frozenSdk = [
      'interface ToolArgsMap {',
      '  activate_capability: { capabilities: string[] };',
      '  pwsh: { command: string };',
      '}',
    ].join('\n')
    const catalogText = [
      '## On-Demand Capabilities',
      '',
      '- `schedule` (Scheduled Tasks): Schedule policy docs',
      '- `browser` (Browser Automation): Browser docs',
      '- `timeline_goal` (Goal Tracking): Goal docs',
    ].join('\n')
    const scheduleDoc = [
      '### Scheduled Tasks (`schedule`)',
      '',
      'Schedule policy docs',
      '',
      '#### Newly Unlocked Tool Signatures (available in `run_code` via `tools.*`)',
      '',
      '```ts',
      '  schedule_create: { title: string };',
      '```',
    ].join('\n')
    const cuaDoc = '### Desktop Control (CUA) (`cua`)\n\nCUA docs'
    const dispatch = (subCallId: string, name: string, args: unknown, extra: Record<string, unknown>) => ({
      type: 'tool/ptc-dispatch',
      data: {
        rootCallId: 'call-run',
        parentCallId: 'call-run',
        subCallId,
        name,
        arguments: args,
        ...extra,
      },
    })
    const events: SessionEvent[] = [
      {
        type: 'system/message',
        data: {
          message: {
            content: [
              { type: 'text', text: frozenSdk },
              { type: 'text', text: catalogText },
            ],
            source: {
              kind: 'system-prompt',
              sections: [
                { name: 'tools:sdk', order: 5000, state: 'active', contentIndex: 0 },
                { name: CATALOG_SECTION_NAME, order: 2600, state: 'active', contentIndex: 1 },
              ],
            },
          },
        },
      },
      {
        type: 'tool/ptc-dispatch-start',
        data: {
          rootCallId: 'call-run',
          parentCallId: 'call-run',
          subCallId: 'call-run:ptc:1',
          name: ACTIVATOR_TOOL_NAME,
          arguments: { capabilities: ['schedule'] },
        },
      },
      dispatch('call-run:ptc:1', ACTIVATOR_TOOL_NAME, { capabilities: ['schedule'] }, {
        isError: false,
        content: [{ type: 'text', text: `Activated: schedule.\n\n${scheduleDoc}` }],
      }),
      dispatch('call-run:ptc:2', ACTIVATOR_TOOL_NAME, { capabilities: ['timeline_goal'] }, {
        isError: true,
        error: { name: 'Error', code: 'E', reason: 'failed activation' },
        content: [{ type: 'text', text: 'Error: failed activation' }],
      }),
      {
        type: 'tool/ptc-dispatch-start',
        data: {
          rootCallId: 'call-run',
          parentCallId: 'call-run',
          subCallId: 'call-run:ptc:3',
          name: ACTIVATOR_TOOL_NAME,
          arguments: { capabilities: ['browser'] },
        },
      },
      dispatch('call-run:ptc:4', 'cua', {}, {
        isError: true,
        error: { name: 'Denied', code: 'DENIED' },
        content: [{
          type: 'text',
          text: `Capability "cua" (Desktop Control (CUA)) has now been activated for this session. Read the instructions below and retry cua:\n\n${cuaDoc}`,
        }],
      }),
    ]
    const buildSections = (visible: string[]) => {
      const sdkLines = [
        'interface ToolArgsMap {',
        ...visible.map(name => `  ${name}: { /* ${name} args */ };`),
        '}',
      ].join('\n')
      return [
        { name: 'core:identity', order: -1000, text: 'identity' },
        { name: 'tool:schedule', order: 2500, text: 'Schedule policy docs' },
        { name: 'tool:browser', order: 2050, text: 'Full browser instructions' },
        { name: 'tools:sdk', order: 5000, text: sdkLines },
      ]
    }
    const h = createHarness({
      installedInheritedTools: [
        'schedule_create', 'schedule_list', 'webpage_touch', 'webpage_navigate', 'timeline_tree', 'pwsh',
      ],
      mode: 'ptc',
      sectionsProvider: buildSections,
    })
    const resumed = await h.createAgent('s-resume-ptc-dispatch', {
      source: 'resume',
      readEvents: async () => events,
    })
    expect(h.visibleToolsOf(resumed)).toContain('schedule_create')
    expect(h.visibleToolsOf(resumed)).not.toContain('webpage_touch')
    expect(h.visibleToolsOf(resumed)).not.toContain('timeline_tree')
    const sections = buildSections(h.visibleToolsOf(resumed))
    const initial = await h.assemblePrompt(resumed, sections)
    expect(initial.sections.find(s => s.name === 'tools:sdk')!.text).toBe(frozenSdk)
    expect(initial.sections.find(s => s.name === CATALOG_SECTION_NAME)!.text).toBe(catalogText)
    expect(initial.sections.some(s => s.name === 'tool:schedule')).toBe(false)
    expect(initial.sections.some(s => s.name === 'tool:browser')).toBe(false)
    const repeated = await h.activator.execute({ capabilities: ['schedule'] }, { agent: resumed }) as {
      alreadyActive: string[]
      message: string
    }
    expect(repeated.alreadyActive).toEqual(['schedule'])
    expect(repeated.message).toContain('Schedule policy docs')
    expect(repeated.message).toContain('schedule_create: { title: string };')
    expect(repeated.message).not.toContain('Activated: schedule.')
    const cua = await h.activator.execute({ capabilities: ['cua'] }, { agent: resumed }) as {
      alreadyActive: string[]
      message: string
    }
    expect(cua.alreadyActive).toEqual(['cua'])
    expect(cua.message).toContain('CUA docs')
    expect(cua.message).not.toContain('has now been activated for this session')
    h.dispose()
  })

  it('restores a section-only native resume without introducing tool masks', async () => {
    const catalogText = [
      '## On-Demand Capabilities',
      '',
      '- `schedule` (Scheduled Tasks): Schedule policy docs',
      '- `browser` (Browser Automation): Browser docs',
    ].join('\n')
    const scheduleDoc = '### Scheduled Tasks (`schedule`)\n\nSchedule policy docs'
    const events: SessionEvent[] = [
      {
        type: 'system/message',
        data: {
          message: {
            content: [{ type: 'text', text: catalogText }],
            source: {
              kind: 'system-prompt',
              sections: [{ name: CATALOG_SECTION_NAME, order: 2600, state: 'active', contentIndex: 0 }],
            },
          },
        },
      },
      {
        type: 'tool/call',
        data: { callId: 'call-1', name: ACTIVATOR_TOOL_NAME, arguments: JSON.stringify({ capabilities: ['schedule'] }) },
      },
      {
        type: 'tool/result',
        data: { message: { toolCallId: 'call-1', content: [{ type: 'text', text: `Activated: schedule.\n\n${scheduleDoc}` }] } },
      },
    ]
    const h = createHarness({
      installedInheritedTools: [
        'schedule_create', 'webpage_touch', 'memory_read', 'plugin_manager', 'pwsh',
      ],
      routeToolUpdate: null,
    })
    const resumed = await h.createAgent('s-resume-native-section-only', {
      source: 'resume',
      readEvents: async () => events,
    })
    expect(h.deniedOf(resumed)).toEqual([])
    expect(h.visibleToolsOf(resumed)).toEqual([
      'activate_capability', 'memory_read', 'plugin_manager', 'pwsh', 'schedule_create', 'webpage_touch',
    ].sort())
    const sections = [
      { name: 'tool:schedule', order: 2500, text: 'Schedule policy docs' },
      { name: 'tool:browser', order: 2050, text: 'Browser docs' },
      { name: 'memory:index', order: 2400, text: 'Memory index' },
    ]
    const assembled = await h.assemblePrompt(resumed, sections)
    expect(assembled.sections.find(s => s.name === CATALOG_SECTION_NAME)!.text).toBe(catalogText)
    expect(assembled.sections.some(s => s.name === 'tool:schedule')).toBe(false)
    expect(assembled.sections.some(s => s.name === 'tool:browser')).toBe(false)
    expect(assembled.sections.some(s => s.name === 'memory:index')).toBe(true)
    expect(h.visibleToolsOf(resumed)).toContain('memory_read')
    const repeated = await h.activator.execute({ capabilities: ['schedule'] }, { agent: resumed }) as {
      message: string
    }
    expect(repeated.message).toContain('Schedule policy docs')
    h.dispose()
  })

  it('restores only successful callId-paired activations and ignores failed, interrupted, and invalid calls', async () => {
    const events: SessionEvent[] = [
      {
        type: 'tool/call',
        data: { callId: 'failed-1', name: ACTIVATOR_TOOL_NAME, arguments: JSON.stringify({ capabilities: ['timeline_goal'] }) },
      },
      {
        type: 'tool/result',
        data: {
          error: { name: 'Error', code: 'E' },
          message: { toolCallId: 'failed-1', isError: true, content: [{ type: 'text', text: 'Error: bad activation' }] },
        },
      },
      {
        type: 'tool/call',
        data: { callId: 'interrupted-1', name: ACTIVATOR_TOOL_NAME, arguments: JSON.stringify({ capabilities: ['schedule'] }) },
      },
      {
        type: 'tool/call',
        data: { callId: 'invalid-1', name: ACTIVATOR_TOOL_NAME, arguments: '{not-json' },
      },
      {
        type: 'tool/result',
        data: {
          message: {
            toolCallId: 'invalid-1',
            content: [{ type: 'text', text: '### Browser Automation (`browser`)\n\nBrowser docs' }],
          },
        },
      },
      {
        type: 'tool/call',
        data: { callId: 'cua-no-notice', name: 'cua', arguments: '{}' },
      },
      {
        type: 'tool/result',
        data: {
          message: { toolCallId: 'cua-no-notice', content: [{ type: 'text', text: 'Desktop screenshot taken' }] },
        },
      },
      {
        type: 'tool/call',
        data: { callId: 'success-1', name: ACTIVATOR_TOOL_NAME, arguments: { capabilities: ['schedule'] } },
      },
      {
        type: 'tool/result',
        data: {
          message: {
            toolCallId: 'success-1',
            content: [{ type: 'text', text: 'Activated: schedule.\n\n### Scheduled Tasks (`schedule`)\n\nSchedule policy docs' }],
          },
        },
      },
    ]
    const h = createHarness({
      installedInheritedTools: ['schedule_create', 'timeline_tree', 'webpage_touch', 'pwsh'],
    })
    const resumed = await h.createAgent('s-resume-paired', {
      source: 'resume',
      readEvents: async () => events,
    })
    expect(h.visibleToolsOf(resumed)).toEqual(['activate_capability', 'pwsh', 'schedule_create'].sort())
    const cua = await h.activator.execute({ capabilities: ['cua'] }, { agent: resumed }) as {
      activated: string[]
      alreadyActive: string[]
    }
    expect(cua.alreadyActive).toEqual([])
    expect(cua.activated).toEqual(['cua'])
    h.dispose()
  })

  it('restores multi-capability docs and cua intercept activation without leaking result headers', async () => {
    const scheduleDoc = '### Scheduled Tasks (`schedule`)\n\nSchedule policy docs'
    const browserDoc = '### Browser Automation (`browser`)\n\nBrowser docs'
    const cuaDoc = '### Desktop Control (CUA) (`cua`)\n\nCUA docs'
    const events: SessionEvent[] = [
      {
        type: 'tool/call',
        data: { callId: 'multi-1', name: ACTIVATOR_TOOL_NAME, arguments: JSON.stringify({ capabilities: ['schedule', 'browser'] }) },
      },
      {
        type: 'tool/result',
        data: {
          message: {
            toolCallId: 'multi-1',
            content: [{
              type: 'text',
              text: `Activated: schedule, browser. The unlocked tools are now callable immediately.\n\n${scheduleDoc}\n\n${browserDoc}`,
            }],
          },
        },
      },
      {
        type: 'tool/call',
        data: { callId: 'cua-1', name: 'cua', arguments: '{}' },
      },
      {
        type: 'tool/result',
        data: {
          error: { name: 'Denied', code: 'DENIED' },
          message: {
            toolCallId: 'cua-1',
            isError: true,
            content: [{
              type: 'text',
              text: `Capability "cua" (Desktop Control (CUA)) has now been activated for this session. Read the instructions below and retry cua:\n\n${cuaDoc}`,
            }],
          },
        },
      },
    ]
    const h = createHarness({
      installedInheritedTools: ['schedule_create', 'webpage_touch', 'pwsh'],
    })
    const resumed = await h.createAgent('s-resume-multi', {
      source: 'resume',
      readEvents: async () => events,
    })
    expect(h.visibleToolsOf(resumed)).toEqual(
      ['activate_capability', 'pwsh', 'schedule_create', 'webpage_touch'].sort(),
    )
    const cua = await h.activator.execute({ capabilities: ['cua'] }, { agent: resumed }) as {
      alreadyActive: string[]
      message: string
    }
    expect(cua.alreadyActive).toEqual(['cua'])
    expect(cua.message).toContain('CUA docs')
    expect(cua.message).not.toContain('has now been activated for this session')
    const repeated = await h.activator.execute({ capabilities: ['schedule', 'browser'] }, { agent: resumed }) as {
      alreadyActive: string[]
      message: string
    }
    expect(repeated.alreadyActive).toEqual(['schedule', 'browser'])
    expect(repeated.message).toContain('Schedule policy docs')
    expect(repeated.message).toContain('Browser docs')
    expect(repeated.message).not.toContain('Activated: schedule, browser.')
    expect(repeated.message).not.toContain('The unlocked tools are now callable immediately.')
    h.dispose()
  })

  it('rebuilds a missing delivered doc by probing when the historical result has no doc body', async () => {
    const h = createHarness({
      installedInheritedTools: ['schedule_create', 'pwsh'],
      sectionsProvider: visible => (visible.includes('schedule_create')
        ? [{ name: 'tool:schedule', order: 2500, text: 'Fresh schedule docs' }]
        : []),
    })
    const resumed = await h.createAgent('s-resume-missing-doc', {
      source: 'resume',
      readEvents: async () => [
        {
          type: 'tool/call',
          data: { callId: 'c1', name: ACTIVATOR_TOOL_NAME, arguments: JSON.stringify({ capabilities: ['schedule'] }) },
        },
        {
          type: 'tool/result',
          data: { message: { toolCallId: 'c1', content: [{ type: 'text', text: 'Activated: schedule.' }] } },
        },
      ],
    })
    expect(h.visibleToolsOf(resumed)).toContain('schedule_create')
    const repeated = await h.activator.execute({ capabilities: ['schedule'] }, { agent: resumed }) as {
      alreadyActive: string[]
      message: string
    }
    expect(repeated.alreadyActive).toEqual(['schedule'])
    expect(repeated.message).toContain('Fresh schedule docs')
    h.dispose()
  })

  it('restores native masks for frozen-but-unactivated capabilities only', async () => {
    const catalogText = [
      '## On-Demand Capabilities',
      '',
      '- `schedule` (Scheduled Tasks): Schedule policy docs',
      '- `browser` (Browser Automation): Browser docs',
    ].join('\n')
    const events: SessionEvent[] = [
      {
        type: 'system/message',
        data: {
          message: {
            content: [{ type: 'text', text: catalogText }],
            source: {
              kind: 'system-prompt',
              sections: [{ name: CATALOG_SECTION_NAME, order: 2600, state: 'active', contentIndex: 0 }],
            },
          },
        },
      },
      {
        type: 'tool/call',
        data: { callId: 'c1', name: ACTIVATOR_TOOL_NAME, arguments: JSON.stringify({ capabilities: ['schedule'] }) },
      },
      {
        type: 'tool/result',
        data: {
          message: {
            toolCallId: 'c1',
            content: [{ type: 'text', text: 'Activated: schedule.\n\n### Scheduled Tasks (`schedule`)\n\nSchedule policy docs' }],
          },
        },
      },
    ]
    const h = createHarness({
      installedInheritedTools: [
        'schedule_create', 'webpage_touch', 'memory_read', 'plugin_manager', 'pwsh',
      ],
    })
    const resumed = await h.createAgent('s-resume-native-masked', {
      source: 'resume',
      readEvents: async () => events,
    })
    expect(h.visibleToolsOf(resumed)).toEqual(
      ['activate_capability', 'memory_read', 'plugin_manager', 'pwsh', 'schedule_create'].sort(),
    )
    expect(h.deniedOf(resumed)).toContain('webpage_touch')
    expect(h.deniedOf(resumed)).not.toContain('schedule_create')
    expect(h.deniedOf(resumed)).not.toContain('memory_read')
    expect(h.deniedOf(resumed)).not.toContain('plugin_manager')
    const sections = [
      { name: 'tool:schedule', order: 2500, text: 'Schedule policy docs' },
      { name: 'tool:browser', order: 2050, text: 'Browser docs' },
      { name: 'memory:index', order: 2400, text: 'Memory index' },
    ]
    const assembled = await h.assemblePrompt(resumed, sections)
    expect(assembled.sections.find(s => s.name === CATALOG_SECTION_NAME)!.text).toBe(catalogText)
    expect(assembled.sections.some(s => s.name === 'tool:schedule')).toBe(false)
    expect(assembled.sections.some(s => s.name === 'tool:browser')).toBe(false)
    expect(assembled.sections.some(s => s.name === 'memory:index')).toBe(true)
    h.dispose()
  })

  it('restores the latest committed system sections across updates, reset, and retirements', async () => {
    const sdk1 = [
      'interface ToolArgsMap {',
      '  activate_capability: { /* activate_capability args */ };',
      '  pwsh: { /* pwsh args */ };',
      '  thirdparty_navigate: { /* thirdparty_navigate args */ };',
      '}',
    ].join('\n')
    const sdk2 = [
      'interface ToolArgsMap {',
      '  activate_capability: { /* activate_capability args */ };',
      '  pwsh: { /* pwsh args */ };',
      '  thirdparty_navigate: { /* thirdparty_navigate args */ };',
      '}',
    ].join('\n')
    const catalog1 = [
      '## On-Demand Capabilities',
      '',
      '- `schedule` (Scheduled Tasks): Schedule policy docs',
    ].join('\n')
    const catalog2 = [
      '## On-Demand Capabilities',
      '',
      '- `schedule` (Scheduled Tasks): Schedule policy docs',
      '- `browser` (Browser Automation): Browser docs',
    ].join('\n')
    const buildSections = (visible: string[]) => {
      const sdkLines = [
        'interface ToolArgsMap {',
        ...visible.map(name => `  ${name}: { /* ${name} args */ };`),
        '}',
      ].join('\n')
      return [
        { name: 'core:identity', order: -1000, text: 'identity' },
        { name: 'tool:schedule', order: 2500, text: 'Schedule policy docs' },
        { name: 'tool:browser', order: 2050, text: 'Browser docs' },
        { name: 'tools:sdk', order: 5000, text: sdkLines },
      ]
    }
    const h = createHarness({
      installedInheritedTools: ['schedule_create', 'webpage_touch', 'pwsh', 'thirdparty_navigate'],
      mode: 'ptc',
      sectionsProvider: buildSections,
    })
    const updateEvents: SessionEvent[] = [
      {
        type: 'system/message',
        data: {
          message: {
            content: [
              { type: 'text', text: sdk1 },
              { type: 'text', text: catalog1 },
              { type: 'text', text: 'OLD DELTA' },
              { type: 'text', text: 'OLD RECOVERY' },
            ],
            source: {
              kind: 'system-prompt',
              sections: [
                { name: 'tools:sdk', order: 5000, state: 'active', contentIndex: 0 },
                { name: CATALOG_SECTION_NAME, order: 2600, state: 'active', contentIndex: 1 },
                { name: `${EXTERNAL_SDK_DELTA_SECTION_NAME}:1`, order: 2601, state: 'active', contentIndex: 2 },
                { name: 'lazy-tools:activated-capabilities', order: 2650, state: 'active', contentIndex: 3 },
              ],
            },
          },
        },
      },
      {
        type: 'system/message',
        data: {
          message: {
            content: [
              { type: 'text', text: catalog2 },
              { type: 'text', text: 'NEW DELTA' },
            ],
            source: {
              kind: 'system-prompt',
              sections: [
                { name: CATALOG_SECTION_NAME, order: 2600, state: 'active', contentIndex: 0 },
                { name: `${EXTERNAL_SDK_DELTA_SECTION_NAME}:1`, order: 2601, state: 'retired' },
                { name: `${EXTERNAL_SDK_DELTA_SECTION_NAME}:2`, order: 2602, state: 'active', contentIndex: 1 },
                { name: 'lazy-tools:activated-capabilities', order: 2650, state: 'retired' },
              ],
            },
          },
        },
      },
    ]
    const updated = await h.createAgent('s-resume-system-updates', {
      source: 'resume',
      readEvents: async () => updateEvents,
    })
    const updatedSections = buildSections(h.visibleToolsOf(updated))
    const updatedFirst = await h.assemblePrompt(updated, updatedSections)
    expect(updatedFirst.sections.find(s => s.name === 'tools:sdk')!.text).toBe(sdk1)
    expect(updatedFirst.sections.find(s => s.name === CATALOG_SECTION_NAME)!.text).toBe(catalog2)
    expect(updatedFirst.sections.find(s => s.name === `${EXTERNAL_SDK_DELTA_SECTION_NAME}:2`)?.text).toBe('NEW DELTA')
    expect(updatedFirst.sections.some(s => s.name === `${EXTERNAL_SDK_DELTA_SECTION_NAME}:1`)).toBe(false)
    expect(updatedFirst.sections.some(s => s.name === 'lazy-tools:activated-capabilities')).toBe(false)
    expect(updatedFirst.sections.some(s => s.name === 'tool:browser')).toBe(false)
    const updatedSecond = await h.assemblePrompt(updated, updatedSections)
    expect(updatedSecond.sections).toEqual(updatedFirst.sections)
    expect(updatedSecond.sections.some(s => s.name === `${EXTERNAL_SDK_DELTA_SECTION_NAME}:3`)).toBe(false)

    const resetEvents: SessionEvent[] = [
      ...updateEvents.slice(0, 1),
      {
        type: 'system/message',
        data: {
          message: {
            content: [
              { type: 'text', text: sdk2 },
              { type: 'text', text: catalog2 },
              { type: 'text', text: 'RESET RECOVERY' },
            ],
            source: {
              kind: 'system-prompt',
              reset: true,
              sections: [
                { name: 'tools:sdk', order: 5000, state: 'active', contentIndex: 0 },
                { name: CATALOG_SECTION_NAME, order: 2600, state: 'active', contentIndex: 1 },
                { name: 'lazy-tools:activated-capabilities', order: 2650, state: 'active', contentIndex: 2 },
              ],
            },
          },
        },
      },
    ]
    const reset = await h.createAgent('s-resume-system-reset', {
      source: 'resume',
      readEvents: async () => resetEvents,
    })
    const resetFirst = await h.assemblePrompt(reset, buildSections(h.visibleToolsOf(reset)))
    expect(resetFirst.sections.find(s => s.name === 'tools:sdk')!.text).toBe(sdk2)
    expect(resetFirst.sections.find(s => s.name === CATALOG_SECTION_NAME)!.text).toBe(catalog2)
    expect(resetFirst.sections.find(s => s.name === 'lazy-tools:activated-capabilities')?.text).toBe('RESET RECOVERY')
    expect(resetFirst.sections.some(s => s.name.startsWith(`${EXTERNAL_SDK_DELTA_SECTION_NAME}:`))).toBe(false)
    h.dispose()
  })

  it('keeps the historical compaction baseline and updates recovery only after a new compaction', async () => {
    const catalogText = [
      '## On-Demand Capabilities',
      '',
      '- `schedule` (Scheduled Tasks): Schedule policy docs',
    ].join('\n')
    const baseEvents: SessionEvent[] = [
      {
        type: 'tool/call',
        data: { callId: 'c1', name: ACTIVATOR_TOOL_NAME, arguments: JSON.stringify({ capabilities: ['schedule'] }) },
      },
      {
        type: 'tool/result',
        data: {
          message: {
            toolCallId: 'c1',
            content: [{ type: 'text', text: 'Activated: schedule.\n\n### Scheduled Tasks (`schedule`)\n\nSchedule policy docs' }],
          },
        },
      },
      { type: 'compaction/summary', data: {} },
      {
        type: 'system/message',
        data: {
          message: {
            content: [
              { type: 'text', text: catalogText },
              { type: 'text', text: 'COMMITTED RECOVERY' },
            ],
            source: {
              kind: 'system-prompt',
              reset: true,
              sections: [
                { name: CATALOG_SECTION_NAME, order: 2600, state: 'active', contentIndex: 0 },
                { name: 'lazy-tools:activated-capabilities', order: 2650, state: 'active', contentIndex: 1 },
              ],
            },
          },
        },
      },
    ]
    const h = createHarness({ installedInheritedTools: ['schedule_create', 'pwsh'] })
    const resumed = await h.createAgent('s-resume-compaction-baseline', {
      source: 'resume',
      readEvents: async () => baseEvents,
    })
    const sections = [{ name: 'tool:schedule', order: 2500, text: 'Schedule policy docs' }]
    const before = await h.assemblePrompt(resumed, sections)
    expect(before.sections.find(s => s.name === 'lazy-tools:activated-capabilities')?.text).toBe('COMMITTED RECOVERY')
    resumed.session.readEvents = async () => [...baseEvents, { type: 'compaction/summary', data: {} }]
    const after = await h.assemblePrompt(resumed, sections)
    const recovery = after.sections.find(s => s.name === 'lazy-tools:activated-capabilities')?.text ?? ''
    expect(recovery).toContain('## Activated Capabilities (restored after compaction)')
    expect(recovery).toContain('Schedule policy docs')
    expect(recovery).not.toContain('COMMITTED RECOVERY')
    h.dispose()
  })
})

describe('dsh-lazy-tools bundle patch', () => {
  it('never overrides cua-* config (preserves user config and upstream defaults) while keeping webpage-tools inline', async () => {
    const { readFileSync } = await import('node:fs')
    const patch = readFileSync(new URL('../packages/dsh-lazy-tools/cordis.patch.yml', import.meta.url), 'utf8')
    for (const id of ['cua-macos', 'cua-windows']) {
      expect(patch).not.toMatch(new RegExp(`- id: ${id}\\b`))
    }
    const webBlock = patch.match(/- id: webpage-tools\n([\s\S]*?)(?=\n#|\n- id:|$)/)
    expect(webBlock, 'webpage-tools override').not.toBeNull()
    expect(webBlock![1]).toContain('progressiveDisclosure: false')
    expect(patch).toContain('lazy-tools')
  })
})

describe('empty / unregistered capability activation', () => {
  it('reports capabilities with zero registered tools as unavailable instead of activated, and keeps compaction recovery clean', async () => {
    const sessionEvents: SessionEvent[] = []
    const h = createHarness({
      installedInheritedTools: ['schedule_create', 'schedule_list', 'pwsh'],
    })
    const agent = await h.createAgent('s-no-memory', {
      readEvents: async () => sessionEvents,
    })
    await h.assemblePrompt(agent, [{ name: 'tool:schedule', order: 2500, text: 'Schedule rules' }])

    const res = await h.activator.execute({ capabilities: ['schedule', 'memory'] }, { agent }) as {
      activated: string[]
      alreadyActive: string[]
      message: string
      docs: Array<{ id: string; text: string }>
    }
    expect(res.activated).toEqual(['schedule'])
    expect(res.message).toContain('Activated: schedule.')
    expect(res.message).toContain('Not available in this profile (no matching tools or instructions registered): memory.')
    expect(res.message).not.toContain('Activated: schedule, memory')
    expect(res.message).not.toContain('Already active')
    const memoryDoc = res.docs.find(entry => entry.id === 'memory')
    expect(memoryDoc).toBeDefined()
    expect(memoryDoc!.text).toContain('no matching tools or instructions are registered for `memory`')
    expect(memoryDoc!.text.length).toBeGreaterThan(100)
    expect(h.visibleToolsOf(agent)).toContain('schedule_create')

    // Repeated activation of the unavailable capability must stay consistent, never "Already active".
    const repeat = await h.activator.execute({ capabilities: ['memory'] }, { agent }) as {
      activated: string[]
      alreadyActive: string[]
      message: string
    }
    expect(repeat.activated).toEqual([])
    expect(repeat.alreadyActive).toEqual([])
    expect(repeat.message).toContain('Not available in this profile (no matching tools or instructions registered): memory.')
    expect(repeat.message).not.toContain('Already active')

    // Compaction recovery restores real activated docs only, never the unavailable stub.
    sessionEvents.push({ type: 'compaction/summary', data: {} })
    const afterCompact = await h.assemblePrompt(agent, [{ name: 'tool:schedule', order: 2500, text: 'Schedule rules' }])
    const recovery = afterCompact.sections.find(s => s.name === 'lazy-tools:activated-capabilities')
    expect(recovery).toBeDefined()
    expect(recovery!.text).toContain('Schedule rules')
    expect(recovery!.text).not.toContain('Memory Tools')
    h.dispose()
  })

  it('reports unavailable memory alongside activated schedule in PTC mode with byte-identical frozen SDK', async () => {
    const buildSections = (visible: string[]) => [
        { name: 'core:identity', order: -1000, text: 'identity' },
        {
          name: 'tools:sdk',
          order: 5000,
          text: ['interface ToolArgsMap {', ...visible.map(name => '  ' + name + ': { /* args */ };'), '}'].join('\n'),
        },
    ]
    const h = createHarness({
      mode: 'ptc',
      installedInheritedTools: ['schedule_create', 'schedule_list', 'pwsh'],
      sectionsProvider: buildSections,
    })
    const agent = await h.createAgent('s-ptc-no-memory')
    const turn1 = await h.assemblePrompt(agent, buildSections(h.visibleToolsOf(agent)))
    const frozenSdk = turn1.sections.find(s => s.name === 'tools:sdk')!.text
    expect(frozenSdk).not.toContain('schedule_create')

    const res = await h.activator.execute({ capabilities: ['schedule', 'memory'] }, { agent }) as {
      activated: string[]
      message: string
    }
    expect(res.activated).toEqual(['schedule'])
    expect(res.message).toContain('Activated: schedule.')
    expect(res.message).toContain('Not available in this profile (no matching tools or instructions registered): memory.')
    expect(res.message).toContain('schedule_create:')

    const turn2 = await h.assemblePrompt(agent, buildSections(h.visibleToolsOf(agent)))
    expect(turn2.sections.find(s => s.name === 'tools:sdk')!.text).toBe(frozenSdk)
    expect(turn2.sections.find(s => s.name === CATALOG_SECTION_NAME)!.text).toBe(
      turn1.sections.find(s => s.name === CATALOG_SECTION_NAME)!.text,
    )
    h.dispose()
  })

  it('does not resurrect unavailable memory from historical activation results on resume (meta and text-only paths)', async () => {
    const seedHarness = createHarness({ installedInheritedTools: ['schedule_create', 'schedule_list', 'pwsh'] })
    const seedAgent = await seedHarness.createAgent('seed')
    const res = await seedHarness.activator.execute({ capabilities: ['schedule', 'memory'] }, { agent: seedAgent }) as {
      message: string
      docs: Array<{ id: string; text: string }>
    }
    const meta = seedHarness.activator.output.presentationMeta!({ capabilities: ['schedule', 'memory'] }, res)
    seedHarness.dispose()

    const makeEvents = (callId: string, withMeta: boolean): SessionEvent[] => [
      {
        type: 'tool/call',
        data: { callId, name: ACTIVATOR_TOOL_NAME, arguments: JSON.stringify({ capabilities: ['schedule', 'memory'] }) },
      },
      {
        type: 'tool/result',
        data: {
          ...(withMeta ? { meta } : {}),
          message: {
            toolCallId: callId,
            content: [{ type: 'text', text: res.message }],
          },
        },
      },
    ]

    for (const withMeta of [true, false]) {
      const events = makeEvents('call-', withMeta)
      const h = createHarness({
        installedInheritedTools: ['schedule_create', 'schedule_list', 'pwsh'],
      })
      const resumed = await h.createAgent('resumed-' + withMeta, {
        source: 'resume',
        events,
        readEvents: async () => events,
      })
      const again = await h.activator.execute({ capabilities: ['schedule', 'memory'] }, { agent: resumed }) as {
        activated: string[]
        alreadyActive: string[]
        message: string
      }
      expect(again.alreadyActive, 'schedule should be restored from history').toEqual(['schedule'])
      expect(again.activated).toEqual([])
      expect(again.message).toContain('Already active (re-sending docs): schedule.')
      expect(again.message).toContain('Not available in this profile (no matching tools or instructions registered): memory.')
      expect(again.message).not.toContain('Already active (re-sending docs): schedule, memory.')
      h.dispose()
    }
  })
})
