import { describe, expect, it } from 'vitest'
import plugin, {
  ACTIVATOR_TOOL_NAME,
  CAPABILITIES,
  CATALOG_SECTION_NAME,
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

  const ctx = {
    agents: {
      list: () => [...liveAgents.values()],
      get: (id: string) => liveAgents.get(id),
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

  function visibleInheritedFor(agent: FakeAgent): string[] {
    const denied = deniedByAgent.get(agent) ?? new Set<string>()
    return [...inherited].filter(name => {
      if (presetAllow !== undefined && !presetAllow.has(name)) return false
      return !denied.has(name)
    })
  }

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
          // Matches DSH ToolsService.get(name, scope?):
          // - unscoped (scope === undefined) ignores agent restrictions
          // - under PTC root, get() only exposes `run_code` (whose description lists bound tools)
          get: (name: string, scope?: FakeAgent) => {
            if (mode === 'ptc') {
              // Real DSH PTC root: `run_code.description` is short and does NOT list bound tools;
              // bound tools are emitted into the `tools:sdk` system prompt section instead.
              if (name !== 'run_code') return undefined
              return { name: 'run_code', description: 'Run a TypeScript program.' }
            }
            if (scope === undefined) {
              return inherited.has(name) ? { name } : undefined
            }
            return visibleInheritedFor(scope).includes(name) ? { name } : undefined
          },
          // Matches DSH ToolsService.restrict(): `deny` does NOT throw on unknown tools.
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

  async function assemblePrompt(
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
    assemblePrompt,
    preExecute,
    visibleToolsOf: (agent: FakeAgent) => visibleInheritedFor(agent).sort(),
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
    'bash', 'read',
  ]

  it('folds Tier-1 tools and sections by default, withdraws catalog via empty text once all activate', async () => {
    const h = createHarness({ installedInheritedTools: allInheritedTools, mode: 'native' })
    const agent = await h.createAgent('root')

    expect(h.visibleToolsOf(agent)).toEqual(['activate_capability', 'bash', 'read'])

    const cold = await h.assemblePrompt(
      agent,
      [
        { name: 'core:identity', order: -1000, text: 'identity' },
        { name: 'tool:schedule', order: 2500, text: '' },
        { name: 'timeline:planning', order: 120, text: 'timeline guidance' },
        { name: 'tool:goal', order: 2400, text: 'goal guidance' },
        { name: 'computer-use:dsh-cua', order: 2250, text: '16.9k CUA instructions' },
      ],
      [
        { name: 'timeline:state', order: 120, text: 'timeline tree state' },
        { name: 'cwd', order: 10, text: 'D:\\dev' },
      ],
    )

    expect(cold.sections.map(s => s.name)).toEqual(['core:identity', CATALOG_SECTION_NAME])
    expect(cold.contexts.map(c => c.name)).toEqual(['cwd'])
    const catalog = cold.sections.find(s => s.name === CATALOG_SECTION_NAME)!.text
    expect(catalog).toContain('`schedule`')
    expect(catalog).toContain('`timeline_goal`')
    expect(catalog).toContain('`cua`')
    expect(catalog).toContain('UI testing')

    // Activate all 3 -> catalog must be explicitly withdrawn with text: '' (not omitted)
    await h.activator.execute({ capabilities: ['schedule', 'timeline_goal', 'cua'] }, { agent })
    expect(h.deniedOf(agent)).toEqual([])

    const hot = await h.assemblePrompt(
      agent,
      [
        { name: 'tool:schedule', order: 2500, text: 'schedule guidance' },
        { name: 'timeline:planning', order: 120, text: 'timeline guidance' },
        { name: 'tool:goal', order: 2400, text: 'goal guidance' },
        { name: 'computer-use:dsh-cua', order: 2250, text: 'cua instructions' },
      ],
      [{ name: 'timeline:state', order: 120, text: 'state' }],
    )
    const withdrawal = hot.sections.find(s => s.name === CATALOG_SECTION_NAME)
    expect(withdrawal).toBeDefined()
    expect(withdrawal!.text).toBe('')

    // Subsequent assembly after withdrawal no longer emits the empty section
    const nextHot = await h.assemblePrompt(agent, [
      { name: 'tool:schedule', order: 2500, text: 'schedule guidance' },
    ])
    expect(nextHot.sections.find(s => s.name === CATALOG_SECTION_NAME)).toBeUndefined()
    h.dispose()
  })

  it('folds and activates tools properly under PTC (run_code) root and intercepts both cua_run_code and raw cua', async () => {
    const h = createHarness({ installedInheritedTools: allInheritedTools, mode: 'ptc' })
    const agent = await h.createAgent('ptc-root')

    // Under PTC root, tools.get('schedule_create', agent) returns undefined and
    // run_code.description does NOT list bound tools — yet schedule & timeline_goal
    // MUST still be restricted, and `tools:sdk` confirms `activate_capability` is bound!
    expect(h.visibleToolsOf(agent)).toEqual(['activate_capability', 'bash', 'read'])

    const ptcPrompt = await h.assemblePrompt(agent, [
      { name: 'tool:schedule', order: 2500, text: '' },
      { name: 'tool:goal', order: 2400, text: 'goal guidance' },
      { name: 'computer-use:dsh-cua', order: 3000, text: '16.9k cua docs' },
      { name: 'tools:sdk', order: 5000, text: `declare const tools: { ${h.visibleToolsOf(agent).join(': any; ')}: any };` },
    ])
    expect(ptcPrompt.sections.map(s => s.name)).toEqual(['tools:sdk', CATALOG_SECTION_NAME])
    const ptcCatalog = ptcPrompt.sections.find(s => s.name === CATALOG_SECTION_NAME)!.text
    expect(ptcCatalog).toContain('`schedule`')
    expect(ptcCatalog).toContain('`timeline_goal`')
    expect(ptcCatalog).toContain('`cua`')

    // Verify activate_capability schema uses only DSH-supported JSON Schema keywords (no minItems)
    const capProp = (h.activator.parameters.properties as Record<string, Record<string, unknown>>).capabilities!
    expect(capProp).not.toHaveProperty('minItems')

    // Raw CUA tool (`cua` under PTC preset) is intercepted and auto-activated
    const firstRaw = await h.preExecute(agent, 'cua') as { kind: string; reason?: string }
    expect(firstRaw.kind).toBe('deny')
    expect(firstRaw.reason).toContain('cua')
    const secondRaw = await h.preExecute(agent, 'cua') as { kind: string }
    expect(secondRaw.kind).toBe('allow')

    // Activate schedule in PTC mode -> schedule_* becomes bound in run_code
    await h.activator.execute({ capabilities: ['schedule'] }, { agent })
    expect(h.visibleToolsOf(agent)).toContain('schedule_create')
    expect(h.visibleToolsOf(agent)).not.toContain('timeline_tree')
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

  it('inherits parent activations via session.header.parentSession (even after parent disposal) and seeds resumed sessions', async () => {
    const h = createHarness({ installedInheritedTools: ['schedule_create', 'timeline_tree'] })
    const parent = await h.createAgent('parent-session')
    await h.activator.execute({ capabilities: ['schedule'] }, { agent: parent })
    h.disposeAgent(parent)

    // Child created after parent disposal still inherits `schedule` via sessionActivations
    const child = await h.createAgent('child-session', { parentSession: 'parent-session' })
    expect(h.visibleToolsOf(child)).toContain('schedule_create')
    expect(h.visibleToolsOf(child)).not.toContain('timeline_tree')

    // Resumed session with async readEvents() (matches real DSH Session.readEvents(): Promise)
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
    const resumedPrompt = await h.assemblePrompt(resumed, [
      { name: 'computer-use:dsh-cua', order: 2250, text: 'cua docs' },
      { name: 'timeline:planning', order: 120, text: 'timeline docs' },
    ])
    expect(resumedPrompt.sections.map(s => s.name)).toEqual([
      'computer-use:dsh-cua',
      'timeline:planning',
      CATALOG_SECTION_NAME,
    ])
    const cat = resumedPrompt.sections.find(s => s.name === CATALOG_SECTION_NAME)!.text
    expect(cat).toContain('`schedule`')
    expect(cat).not.toContain('`cua`')
    expect(cat).not.toContain('`timeline_goal`')

    expect(CAPABILITIES.length).toBe(3)
    h.dispose()
  })
})
