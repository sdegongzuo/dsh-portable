import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import plugin, {
  ACTIVATOR_TOOL_NAME,
  CAPABILITIES,
  CATALOG_SECTION_NAME,
  EXTERNAL_SDK_DELTA_SECTION_NAME,
  extractSdkDelta,
  stripManagedToolsFromSdk,
} from '../packages/dsh-lazy-tools/lib/index.js'

interface ToolSchema {
  name: string
  description?: string
  parameters: Record<string, unknown>
  output?: Record<string, unknown>
}

interface SessionEvent {
  type: string
  data?: Record<string, unknown>
}

type RenderFn = (schemas: readonly ToolSchema[], programFormat?: string) => string

/** 1:1 Markdown fallback matching upstream renderToolsSdk() block structure. */
const fallbackRenderToolsSdk: RenderFn = (schemas) => {
  const sorted = [...schemas].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  const preamble = [
    'type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }',
    'declare function inspect(...values: unknown[]): void;',
  ]
  const toolBlocks = sorted.map((s) => {
    const escapedName = s.name.split(String.fromCharCode(96)).join(String.fromCharCode(92, 96))
    const heading = 'Available ' + String.fromCharCode(96) + 'run_code' + String.fromCharCode(96) + ' tool ' + String.fromCharCode(96) + escapedName + String.fromCharCode(96) + ':'
    const sig = '```ts\ntools.' + s.name + ': (args: { query?: string }) => Promise<JsonValue>\n```'
    return s.description ? heading + '\n\n' + s.description + '\n' + sig : heading + '\n' + sig
  })
  const instructions = '## Writing code for run_code\n\nrun_code takes two required arguments.'
  const program = 'Inside the program:\n\nProgram-only SDK bindings:'
  const blocks = ['```ts\n' + preamble.join('\n\n') + '\n```', ...toolBlocks]
  return instructions + '\n\n' + program + '\n\n' + blocks.join('\n\n')
}

async function loadRenderer(): Promise<{ render: RenderFn; real: boolean }> {
  const repoRoot = fileURLToPath(new URL('..', import.meta.url))
  const roots = [process.env.DSH_HARNESS, resolve(repoRoot, '../deepseek-harness')]
  for (const root of roots) {
    if (!root) continue
    const tsPath = join(root, 'packages/core/tool-registry-ptc/src/ts-types.ts')
    if (!existsSync(tsPath)) continue
    try {
      const mod = await import(pathToFileURL(tsPath).href)
      if (typeof mod.renderToolsSdk === 'function') return { render: mod.renderToolsSdk, real: true }
    } catch {
      // Fall back to the 1:1 fixture below when upstream deps cannot be loaded.
    }
  }
  return { render: fallbackRenderToolsSdk, real: false }
}

const { render: renderSdk, real: isRealUpstream } = await loadRenderer()

function schemaFor(name: string): ToolSchema {
  if (name === ACTIVATOR_TOOL_NAME) {
    return {
      name,
      description: 'Activate one or more on-demand capabilities',
      parameters: { type: 'object', properties: { capabilities: { type: 'array', items: { type: 'string' } } }, required: ['capabilities'] },
      output: { type: 'object' },
    }
  }
  return {
    name,
    description: `Run ${name} helper`,
    parameters: {
      type: 'object',
      properties: { query: { type: 'string' }, note: { type: 'string', description: `Optional note for ${name}` } },
      required: ['query'],
    },
    output: { type: 'object', properties: { ok: { type: 'boolean' } } },
  }
}

interface FakeAgent {
  id: string
  session: {
    id: string
    header: Record<string, unknown>
    events?: SessionEvent[]
    readEvents: () => Promise<readonly SessionEvent[]>
  }
  model: { current: () => { provider: string; model: string } }
  ctx: {
    tools: {
      get: (name: string, scope?: FakeAgent) => unknown
      getAll: (scope?: FakeAgent) => Array<{ name: string }>
      restrict: (filter: { allow?: string[]; deny?: string[] }) => () => void
    }
    get?: (name: string) => unknown
  }
}

interface HarnessOptions {
  mode?: 'native' | 'ptc'
  toolNames: string[]
  extraExternalNames?: string[]
  probeDelayMs?: number | (() => number)
  probeOverride?: () => { sections: Array<{ name: string; order: number; text: string }>; contexts: never[] } | undefined
  cuaSectionText?: string
  skillsService?: { get: (name: string, options?: unknown) => Promise<unknown> }
  llmToolUpdate?: 'in-history' | 'addition-only' | null
}

function createHarness(options: HarnessOptions) {
  const mode = options.mode ?? 'ptc'
  const schemaMap = new Map<string, ToolSchema>()
  for (const name of options.toolNames) schemaMap.set(name, schemaFor(name))
  for (const name of options.extraExternalNames ?? []) schemaMap.set(name, schemaFor(name))
  const externalNames = new Set(options.extraExternalNames ?? [])
  const skillsGetCalls: string[] = []
  const wrappedSkills = options.skillsService
    ? { get: async (name: string, o?: unknown) => { skillsGetCalls.push(name); return options.skillsService!.get(name, o) } }
    : undefined
  const llm = {
    resolveModelInfo: async (provider: string, model: string) => ({
      provider,
      id: model,
      name: model,
      toolUpdate: options.llmToolUpdate === undefined ? 'addition-only' : (options.llmToolUpdate ?? undefined),
    }),
  }

  const denyMasks = new Map<FakeAgent, Map<number, Set<string>>>()
  let nextMaskId = 1
  const listeners = new Map<string, Array<(...args: never[]) => unknown>>()
  const liveAgents = new Map<string, FakeAgent>()
  const effects: Array<() => void> = []
  let activatorDef: {
    execute: (args: unknown, exec: { agent?: FakeAgent }) => Promise<unknown>
  } | undefined

  let trackProbes = false
  let activeProbes = 0
  let maxActiveProbes = 0
  let probeCount = 0

  function deniedSetFor(agent: FakeAgent): Set<string> {
    const all = new Set<string>()
    for (const set of denyMasks.get(agent)?.values() ?? []) for (const n of set) all.add(n)
    return all
  }

  function visibleNativeNames(agent: FakeAgent): string[] {
    const denied = deniedSetFor(agent)
    return [...schemaMap.keys()].filter(n => n !== 'run_code' && !denied.has(n)).sort()
  }

  function sdkSchemasFor(agent: FakeAgent): ToolSchema[] {
    const denied = deniedSetFor(agent)
    const names = new Set([...schemaMap.keys(), ...externalNames])
    return [...names]
      .filter(n => n !== 'run_code' && !denied.has(n))
      .map(n => schemaMap.get(n) ?? schemaFor(n))
  }

  function sectionsFor(agent: FakeAgent) {
    return [
      { name: 'core:identity', order: -1000, text: 'identity' },
      { name: 'tool:schedule', order: 2500, text: 'Schedule policy docs full' },
      { name: 'tool:browser', order: 2050, text: 'Browser guidance full' },
      { name: 'computer-use:dsh-cua', order: 3000, text: options.cuaSectionText ?? 'Full inline CUA manual' },
      { name: 'tools:sdk', order: 5000, text: renderSdk(sdkSchemasFor(agent)) },
    ]
  }

  async function runAssemble(agent: FakeAgent): Promise<{ sections: Array<{ name: string; order: number; text: string }>; contexts: Array<{ name: string; order: number; text: string }> }> {
    const handlers = listeners.get('system-prompt/assemble') ?? []
    let idx = 0
    const callNext = async (): Promise<{ sections: Array<{ name: string; order: number; text: string }>; contexts: Array<{ name: string; order: number; text: string }> }> => {
      if (idx < handlers.length) {
        const fn = handlers[idx++]!
        const assembly = { sections: [], contexts: [], variables: {} }
        return (await fn(assembly as never, { agent } as never, callNext as never)) as never
      }
      return { sections: sectionsFor(agent), contexts: [] }
    }
    return callNext()
  }

  const ctx = {
    get: (name: string) => {
      if (name === 'llm') return llm
      if (name === 'skills') return wrappedSkills
      return undefined
    },
    llm,
    agents: {
      list: () => [...liveAgents.values()],
      get: (id: string) => liveAgents.get(id),
    },
    systemPrompt: {
      assemble: async (input: { agent: FakeAgent }) => {
        if (options.probeOverride) return options.probeOverride()
        const isTracking = trackProbes
        if (isTracking) {
          probeCount += 1
          activeProbes += 1
          maxActiveProbes = Math.max(maxActiveProbes, activeProbes)
        }
        try {
          const ms = typeof options.probeDelayMs === 'function' ? options.probeDelayMs() : (options.probeDelayMs ?? 0)
          if (ms > 0) await new Promise(r => setTimeout(r, ms))
          return await runAssemble(input.agent)
        } finally {
          if (isTracking) activeProbes -= 1
        }
      },
    },
    tools: {
      register: (def: { name: string; parameters?: Record<string, unknown>; description?: string }) => {
        if (def.name === ACTIVATOR_TOOL_NAME) activatorDef = def as never
        schemaMap.set(def.name, {
          name: def.name,
          ...(def.description !== undefined ? { description: def.description } : {}),
          parameters: def.parameters ?? { type: 'object' },
          output: { type: 'object' },
        })
        return () => {}
      },
    },
    on(event: string, fn: (...args: never[]) => unknown) {
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
      return () => {}
    },
    effect(fn: () => (() => void) | void) {
      const dispose = fn()
      if (typeof dispose === 'function') effects.push(dispose)
    },
  }
  const applyPromise = plugin.apply(ctx as never)

  async function createAgent(id: string, opts?: {
    events?: SessionEvent[]
    readEvents?: () => Promise<readonly SessionEvent[]>
    source?: string
    initAgent?: (agent: FakeAgent) => void
  }): Promise<FakeAgent> {
    await applyPromise
    const localMasks = new Map<number, Set<string>>()
    const agent: FakeAgent = {
      id,
      session: {
        id,
        header: {},
        readEvents: opts?.readEvents ?? (async () => opts?.events ?? []),
      },
      model: { current: () => ({ provider: 'test', model: 'm' }) },
      ctx: {
        tools: {
          get: (name: string, scope?: FakeAgent) => {
            if (mode === 'ptc') {
              if (name === 'run_code') return { name: 'run_code' }
              return undefined
            }
            if (scope === undefined) return schemaMap.get(name)
            return visibleNativeNames(scope).includes(name) ? schemaMap.get(name) : undefined
          },
          getAll: (scope?: FakeAgent) => {
            if (mode === 'ptc') {
              if (scope === undefined) return [...schemaMap.keys()].map(name => ({ name }))
              return [{ name: 'run_code' }]
            }
            if (scope === undefined) return [...schemaMap.keys()].map(name => ({ name }))
            return visibleNativeNames(scope).map(name => ({ name }))
          },
          restrict: ({ deny }) => {
            const mid = nextMaskId++
            localMasks.set(mid, new Set(deny ?? []))
            return () => { localMasks.delete(mid) }
          },
        },
        get: (name: string) => (name === 'skills' ? wrappedSkills : name === 'llm' ? llm : undefined),
      },
    }
    opts?.initAgent?.(agent)
    denyMasks.set(agent, localMasks)
    liveAgents.set(id, agent)
    for (const fn of listeners.get('agent/created') ?? []) {
      await fn({ agent, source: opts?.source ?? 'startup', signal: undefined } as never)
    }
    return agent
  }

  return {
    ready: applyPromise,
    createAgent,
    activator: () => activatorDef!,
    assemble: (agent: FakeAgent) => runAssemble(agent),
    preExecute: async (agent: FakeAgent, toolName: string) => {
      const handlers = listeners.get('tools/pre-execute') ?? []
      let idx = 0
      const next = async (): Promise<unknown> => {
        if (idx >= handlers.length) return { kind: 'allow' }
        return handlers[idx++]!({ name: toolName, agent } as never, next as never)
      }
      return next()
    },
    visibleNativeNames,
    deniedNames: (agent: FakeAgent) => [...deniedSetFor(agent)].sort(),
    addExternalTool: (name: string) => {
      schemaMap.set(name, schemaFor(name))
      externalNames.add(name)
    },
    startProbeTracking: () => { trackProbes = true; activeProbes = 0; maxActiveProbes = 0; probeCount = 0 },
    stopProbeTracking: () => { trackProbes = false },
    probeStats: () => ({ maxActiveProbes, probeCount }),
    skillsGetCalls: () => skillsGetCalls,
    dispose: () => { for (const d of effects) d() },
  }
}

function findSection<T extends { name: string }>(sections: readonly T[], name: string): T | undefined {
  return sections.find(s => s.name === name)
}

function extractMarkdownBlock(sdk: string, toolName: string): string {
  const lines = sdk.split('\n')
  const escaped = toolName.replaceAll('`', '\``')
  const heading = `Available \`run_code\` tool \`${escaped}\`:`
  const start = lines.findIndex(l => l === heading)
  if (start === -1) throw new Error('Block heading not found: ' + toolName)
  let end = lines.length
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^Available `run_code` tool `/.test(lines[i]!)) {
      end = i
      break
    }
  }
  return lines.slice(start, end).join('\n').replace(/\n+$/, '')
}

function expectBalancedTsFences(text: string): void {
  const lines = text.split('\n')
  const opens = lines.filter(l => l.startsWith('```ts')).length
  const closes = lines.filter(l => l === '```').length
  expect(opens, 'every opening ts fence must have its own closing fence (no nested wrapper)').toBe(closes)
  expect(text).not.toContain('```ts\nAvailable `run_code`')
}

function committedSystemEvent(entries: Array<{ name: string; text: string; order?: number; retired?: boolean }>, reset = true): SessionEvent {
  const active = entries.filter(e => !e.retired)
  return {
    type: 'system/message',
    data: {
      message: {
        content: active.map(e => ({ type: 'text', text: e.text })),
        source: {
          kind: 'system-prompt',
          ...(reset ? { reset: true } : {}),
          sections: entries.map(e => ({
            name: e.name,
            order: e.order ?? 2600,
            state: e.retired ? 'retired' : 'active',
            ...(e.retired ? {} : { contentIndex: active.indexOf(e) }),
          })),
        },
      },
    },
  }
}

function catalogText(ids: string[]): string {
  const caps = ids.map(id => {
    const c = CAPABILITIES.find(cap => cap.id === id)!
      return '- ' + String.fromCharCode(96) + c.id + String.fromCharCode(96) + ' (' + c.label + '): ' + c.summary
  })
  return [
    '## On-Demand Capabilities',
    '',
    ...caps,
    '',
    '<!-- lazy-tools:catalog-manifest ' + JSON.stringify({ version: 1, capabilities: ids }) + ' -->',
  ].join('\n')
}

const SCHEDULE_AND_WEB = [
  'bash', 'read',
  'schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit',
  'webpage_navigate', 'webpage_snapshot',
]

describe('dsh-lazy-tools PTC real Markdown SDK integration', () => {
  it('uses upstream renderToolsSdk or faithful fallback and delivers clean Markdown blocks with zero system prompt delta', async () => {
    const fullSchemas = SCHEDULE_AND_WEB.map(schemaFor).concat(schemaFor(ACTIVATOR_TOOL_NAME))
    const fullSdk = renderSdk(fullSchemas)
    const scheduleBlock = extractMarkdownBlock(fullSdk, 'schedule_create')
    expect(scheduleBlock).toContain('tools.schedule_create: (args:')
    console.info('[dsh-lazy-tools test] renderer source:', isRealUpstream ? 'upstream renderToolsSdk' : '1:1 Markdown fallback')

    const h = createHarness({ mode: 'ptc', toolNames: SCHEDULE_AND_WEB })
    const control = await h.createAgent('control-agent')
    const agent = await h.createAgent('ptc-md-agent')

    const controlTurn1 = await h.assemble(control)
    const turn1 = await h.assemble(agent)
    const frozenSdk = findSection(turn1.sections, 'tools:sdk')!.text
    expect(frozenSdk).not.toContain('schedule_create')
    expect(frozenSdk).toContain('tools.bash:')
    expect(findSection(turn1.sections, CATALOG_SECTION_NAME)).toBeDefined()
    expect(controlTurn1.sections).toEqual(turn1.sections)

    const act = await h.activator().execute({ capabilities: ['schedule'] }, { agent }) as {
      activated: string[]
      message: string
      docs: Array<{ id: string; text: string }>
    }
    expect(act.activated).toEqual(['schedule'])
    expect(act.message).toContain('in a run_code call on the next turn (not the current turn)')
    expect(act.message).not.toContain('in the next run_code call')
    expect(act.docs[0]!.text).toContain('Schedule policy docs full')
    expect(act.docs[0]!.text).toContain(scheduleBlock)
    expect(act.docs[0]!.text).not.toContain('tools.webpage_navigate:')
    expectBalancedTsFences(act.message)

    const turn2 = await h.assemble(agent)
    expect(turn2.sections).toEqual(turn1.sections)
    expect(turn2.sections).toEqual(controlTurn1.sections)
    expect(turn2.sections.some(s => s.name.startsWith(EXTERNAL_SDK_DELTA_SECTION_NAME))).toBe(false)

    agent.session.readEvents = async () => [{ type: 'compaction/summary', data: {} }]
    const afterCompact = await h.assemble(agent)
    const recovery = findSection(afterCompact.sections, 'lazy-tools:activated-capabilities')
    expect(recovery?.text).toContain(scheduleBlock)
    expectBalancedTsFences(recovery!.text)
    h.dispose()
  })

  it('renders external dynamic tool deltas as raw Markdown blocks without nesting fences', async () => {
    const h = createHarness({ mode: 'ptc', toolNames: ['bash', ...SCHEDULE_AND_WEB], extraExternalNames: ['mcp_nav'] })
    const agent = await h.createAgent('ptc-ext-agent')
    const turn1 = await h.assemble(agent)
    const sdk1 = findSection(turn1.sections, 'tools:sdk')!.text
    expect(sdk1).toContain('mcp_nav')

    h.addExternalTool('mcp_click')
    const turn2 = await h.assemble(agent)
    const d1 = findSection(turn2.sections, EXTERNAL_SDK_DELTA_SECTION_NAME + ':1')
    expect(d1, 'Markdown external delta should be emitted as :1').toBeDefined()
    expect(d1!.text).toContain(extractMarkdownBlock(renderSdk([schemaFor('mcp_click')]), 'mcp_click'))
    expect(d1!.text).not.toContain('mcp_nav')
    expect(d1!.text).not.toContain('tools.bash:')
    expectBalancedTsFences(d1!.text)
    expect(findSection(turn2.sections, 'tools:sdk')!.text).toBe(sdk1)
    h.dispose()
  })

  it('returns concurrent activations without cross-contaminating SDK deltas and runs probes serially', async () => {
    const h = createHarness({ mode: 'ptc', toolNames: SCHEDULE_AND_WEB, probeDelayMs: 12 })
    const agent = await h.createAgent('ptc-concurrent')
    await h.assemble(agent)
    h.startProbeTracking()

    const [resA, resB] = await Promise.all([
      h.activator().execute({ capabilities: ['schedule'] }, { agent }) as Promise<{ docs: Array<{ text: string }>; activated: string[] }>,
      h.activator().execute({ capabilities: ['browser'] }, { agent }) as Promise<{ docs: Array<{ text: string }>; activated: string[] }>,
    ])
    h.stopProbeTracking()

    const stats = h.probeStats()
    expect(stats.probeCount, 'probe instrumentation must have observed probes').toBeGreaterThanOrEqual(4)
    expect(stats.maxActiveProbes, 'probes from concurrent activations must not overlap').toBe(1)
    expect(resA.activated).toEqual(['schedule'])
    expect(resB.activated).toEqual(['browser'])
    expect(resA.docs[0]!.text).toContain('schedule_create')
    expect(resA.docs[0]!.text).not.toContain('webpage_navigate')
    expect(resB.docs[0]!.text).toContain('webpage_navigate')
    expect(resB.docs[0]!.text).not.toContain('schedule_create')
    h.dispose()
  })
})

describe('extractSdkDelta & stripManagedToolsFromSdk block semantics', () => {
  it('Markdown delta diffs by tool block name and ignores reorder/deletion/modification of unrelated blocks', () => {
    const names = ['bash', 'mcp_alpha', 'mcp_beta', 'schedule_create']
    const base = renderSdk(names.map(schemaFor))
    const betaBlock = extractMarkdownBlock(base, 'mcp_beta').replace('Optional note for mcp_beta', 'MODIFIED beta description')
    const bashBlock = extractMarkdownBlock(base, 'bash')
    const schedBlock = extractMarkdownBlock(base, 'schedule_create')
    const newBlock = extractMarkdownBlock(renderSdk([schemaFor('mcp_new')]), 'mcp_new')
    const full = [
      '## Writing code for run_code\n\nInstructions\n\nPreamble fence',
      schedBlock,
      betaBlock,
      bashBlock,
      newBlock,
    ].join('\n\n')

    const delta = extractSdkDelta(base, full)
    expect(delta).toContain('MODIFIED beta description')
    expect(delta).toContain('mcp_new')
    expect(delta).not.toContain('mcp_alpha')
    expect(delta).not.toContain('tools.bash:')
    expect(delta).not.toContain('schedule_create')
    expect(delta).not.toContain('Preamble fence')
    expectBalancedTsFences(delta)

    const reorderedBase = ['Preamble', bashBlock, schedBlock, extractMarkdownBlock(base, 'mcp_alpha')].join('\n\n')
    const reorderedFull = ['Preamble', extractMarkdownBlock(base, 'mcp_alpha'), schedBlock, bashBlock].join('\n\n')
    expect(extractSdkDelta(reorderedBase, reorderedFull)).toBe('')
    const deletedFull = ['Preamble', bashBlock].join('\n\n')
    expect(extractSdkDelta(reorderedBase, deletedFull)).toBe('')
  })

  it('legacy interface delta ignores reorder/deletion and only returns changed or new members', () => {
    const base = ['interface ToolArgsMap {', '  a: { x: string };', '  b: { y: string };', '  c: { z: string };', '}'].join('\n')
    const modified = ['interface ToolArgsMap {', '  c: { z: string };', '  a: { x: string };', '  b: { y: number };', '}'].join('\n')
    expect(extractSdkDelta(base, modified)).toBe('  b: { y: number };')
    const deleted = ['interface ToolArgsMap {', '  c: { z: string };', '  a: { x: string };', '}'].join('\n')
    expect(extractSdkDelta(base, deleted)).toBe('')
  })

  it('stripManagedToolsFromSdk is byte-identical to rendering only external tools in real Markdown format', () => {
    const external = ['activate_capability', 'bash', 'read', 'mcp_extra'].map(schemaFor)
    const managed = ['schedule_create', 'schedule_list', 'plugin_market'].map(schemaFor)
    const stripped = stripManagedToolsFromSdk(renderSdk([...external, ...managed]), managed.map(s => s.name))
    expect(stripped).toBe(renderSdk(external))
  })

  it('stripManagedToolsFromSdk unescapes backticks in heading names and handles https:// strings without losing semicolons', () => {
    const weird = schemaFor('weird`name')
    const stripped = stripManagedToolsFromSdk(renderSdk([schemaFor('bash'), weird]), ['weird`name'])
    expect(stripped).toBe(renderSdk([schemaFor('bash')]))

    const legacy = [
      'interface ToolArgsMap {',
      "  schedule_create: { url: 'https://example.com/path' }; // docs https://example.com",
      '  thirdparty_wait: { session_id: string };',
      '  next_tool: { id: string };',
      '}',
    ].join('\n')
    const out = stripManagedToolsFromSdk(legacy, ['schedule_create'])
    expect(out).not.toContain('schedule_create')
    expect(out).toContain('thirdparty_wait:')
    expect(out).toContain('next_tool:')
  })
})

describe('fork / startup restore and late MCP baseline', () => {
  it('restores frozen catalog, frozen SDK, delivered docs and compaction recovery on fork (source: startup + async readEvents)', async () => {
    const frozenSdk = stripManagedToolsFromSdk(
      renderSdk(['activate_capability', 'bash', ...SCHEDULE_AND_WEB].map(schemaFor)),
      ['schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit'],
    )
    const cat = catalogText(['schedule', 'browser'])
    const scheduleDoc = '### Scheduled Tasks (`schedule`)\n\nHISTORICAL FORK SCHEDULE DOC'
    const events: SessionEvent[] = [
      committedSystemEvent([
        { name: 'tools:sdk', text: frozenSdk, order: 5000 },
        { name: CATALOG_SECTION_NAME, text: cat, order: 2600 },
      ]),
      {
        type: 'tool/call',
        data: { callId: 'fork-c1', name: ACTIVATOR_TOOL_NAME, arguments: JSON.stringify({ capabilities: ['schedule'] }) },
      },
      {
        type: 'tool/result',
        data: {
          message: {
            toolCallId: 'fork-c1',
            content: [{ type: 'text', text: `Activated: schedule.\n\n${scheduleDoc}` }],
          },
        },
      },
    ]
    const h = createHarness({ mode: 'ptc', toolNames: SCHEDULE_AND_WEB })
    const forked = await h.createAgent('fork-child', { source: 'startup', readEvents: async () => events })

    const sdkAfterFork = await h.assemble(forked)
    expect(findSection(sdkAfterFork.sections, 'tools:sdk')!.text).toBe(frozenSdk)
    expect(findSection(sdkAfterFork.sections, CATALOG_SECTION_NAME)!.text).toBe(cat)
    expect(findSection(sdkAfterFork.sections, 'tool:browser')).toBeUndefined()

    const repeated = await h.activator().execute({ capabilities: ['schedule'] }, { agent: forked }) as {
      alreadyActive: string[]
      message: string
    }
    expect(repeated.alreadyActive).toEqual(['schedule'])
    expect(repeated.message).toContain('HISTORICAL FORK SCHEDULE DOC')

    forked.session.readEvents = async () => [...events, { type: 'compaction/summary', data: {} }]
    const afterCompact = await h.assemble(forked)
    expect(findSection(afterCompact.sections, 'lazy-tools:activated-capabilities')?.text).toContain('HISTORICAL FORK SCHEDULE DOC')
    h.dispose()
  })

  it('does not misclassify a fresh startup session with empty or non-lazy-tools system events as resumed', async () => {
    const nonLazySystem = committedSystemEvent([{ name: 'core:identity', text: 'identity', order: -1000 }])
    for (const events of [[], [nonLazySystem]]) {
      const h = createHarness({ mode: 'ptc', toolNames: SCHEDULE_AND_WEB })
      const agent = await h.createAgent('fresh-startup-' + events.length, {
        source: 'startup',
        readEvents: async () => events,
      })
      const turn1 = await h.assemble(agent)
      const cat = findSection(turn1.sections, CATALOG_SECTION_NAME)?.text ?? ''
      expect(cat).toContain('schedule')
      expect(cat).not.toBe('')
      expect(findSection(turn1.sections, 'tools:sdk')!.text).not.toContain('schedule_create')
      h.dispose()
    }
  })

  it('resumed baseline includes frozenSdk + committed external deltas so late MCP tools are not swallowed or old deltas re-sent', async () => {
    const h = createHarness({ mode: 'ptc', toolNames: SCHEDULE_AND_WEB, extraExternalNames: ['mcp_existing'] })
    // Build committed frozenSdk from a real Turn-1 freeze in this harness (without mcp_committed).
    const seedAgent = await h.createAgent('seed-agent')
    const seedTurn1 = await h.assemble(seedAgent)
    const frozenSdk = findSection(seedTurn1.sections, 'tools:sdk')!.text
    h.addExternalTool('mcp_committed')
    const committedDeltaBlock = extractMarkdownBlock(renderSdk([schemaFor('mcp_committed')]), 'mcp_committed')
    const cat = catalogText(['schedule', 'browser'])
    const committedEvents: SessionEvent[] = [
      committedSystemEvent([
        { name: 'tools:sdk', text: frozenSdk, order: 5000 },
        { name: CATALOG_SECTION_NAME, text: cat, order: 2600 },
        {
          name: EXTERNAL_SDK_DELTA_SECTION_NAME + ':1',
          text: '### Newly Unlocked Tool Signatures\n\n' + committedDeltaBlock,
          order: 2601,
        },
      ]),
    ]
    const resumed = await h.createAgent('late-mcp-resume', {
      source: 'startup',
      readEvents: async () => committedEvents,
    })

    // Late-arriving MCP tool already present in the restore window BEFORE first post-resume assemble:
    // must be diffed against committed frozenSdk + committed deltas (old code absorbed it as baseline).
    h.addExternalTool('mcp_late')
    const first = await h.assemble(resumed)
    const d1Committed = findSection(first.sections, EXTERNAL_SDK_DELTA_SECTION_NAME + ':1')
    expect(d1Committed?.text).toContain('mcp_committed')
    const d2 = findSection(first.sections, EXTERNAL_SDK_DELTA_SECTION_NAME + ':2')
    expect(d2, 'late MCP tool in restore window must emit delta :2 immediately on first post-resume assemble').toBeDefined()
    expect(d2!.text).toContain('mcp_late')
    expect(d2!.text).not.toContain('mcp_existing')
    expect(d2!.text).not.toContain('mcp_committed')
    expect(d2!.text).not.toContain('tools.bash:')
    expectBalancedTsFences(d2!.text)
    expect(first.sections.filter(s => s.name.startsWith(EXTERNAL_SDK_DELTA_SECTION_NAME + ':'))).toHaveLength(2)

    // Next assemble without new external tools: delta :2 stays byte-identical and no :3 is added.
    const second = await h.assemble(resumed)
    expect(second.sections).toEqual(first.sections)
  })
})

describe('plugin_market, CUA progressiveDisclosure skill loading and fallbacks', () => {
  it('folds plugin_market together with plugin_manager and restores both via schema fallback on activation', async () => {
    const pmCap = CAPABILITIES.find(c => c.id === 'plugin_manager')!
    expect(pmCap.tools).toContain('plugin_market')

    const h = createHarness({
      mode: 'native',
      toolNames: ['plugin_manager', 'plugin_market', 'bash'],
    })
    const agent = await h.createAgent('pm-native')
    const assembled = await h.assemble(agent)
    expect(h.deniedNames(agent)).toEqual(expect.arrayContaining(['plugin_manager', 'plugin_market']))
    expect(assembled.sections.some(s => s.name === CATALOG_SECTION_NAME)).toBe(true)

    const act = await h.activator().execute({ capabilities: ['plugin_manager'] }, { agent }) as { message: string; docs: Array<{ text: string }> }
    expect(act.docs[0]!.text).toContain('plugin_market')
    expect(act.docs[0]!.text).toContain('plugin_manager')
    expect(h.visibleNativeNames(agent)).toEqual(expect.arrayContaining(['plugin_manager', 'plugin_market', 'bash']))
    h.dispose()
  })

  it('cold-start schema fallback uses tool registry schemas when sections and probe are empty', async () => {
    const h = createHarness({
      mode: 'native',
      toolNames: ['schedule_create', 'schedule_list', 'bash'],
      probeOverride: () => ({ sections: [], contexts: [] }),
    })
    const agent = await h.createAgent('cold-fallback')
    const act = await h.activator().execute({ capabilities: ['schedule'] }, { agent }) as { docs: Array<{ text: string }> }
    expect(act.docs[0]!.text).toContain('Tool Definitions')
    expect(act.docs[0]!.text).toContain('"name": "schedule_create"')
    expect(act.docs[0]!.text).toContain('"parameters"')
    h.dispose()
  })

  it('CUA progressiveDisclosure hint is replaced by full computer-use skill content from skills service on activation and compaction', async () => {
    const hint = 'Use cua inside run_code to observe and operate native applications. The cua API reference, bridge initialization, and platform rules are NOT in this prompt; before using cua, you MUST call inspect(await tools.skill({ name: "computer-use" })) to load them.'
    const skillBody = '# CUA API reference and platform rules\n\nFULL_SKILL_BODY_MARKER connectCua bridge initialization and platform rules'
    const skillsService = {
      get: async (name: string, _opts?: unknown) => {
        if (name !== 'computer-use') return undefined
        return { name: 'computer-use', content: skillBody }
      },
    }
    const h = createHarness({
      mode: 'ptc',
      toolNames: ['bash', 'cua'],
      cuaSectionText: hint,
      skillsService,
    })
    const agent = await h.createAgent('cua-skill-agent')
    const turn1 = await h.assemble(agent)
    expect(findSection(turn1.sections, 'computer-use:dsh-cua')).toBeUndefined()
    expect(findSection(turn1.sections, CATALOG_SECTION_NAME)?.text).toContain('cua')

    const act = await h.activator().execute({ capabilities: ['cua'] }, { agent }) as { docs: Array<{ text: string }>; message: string }
    expect(h.skillsGetCalls()).toContain('computer-use')
    expect(act.docs[0]!.text).toContain(skillBody)
    expect(act.docs[0]!.text).not.toContain('NOT in this prompt')

    agent.session.readEvents = async () => [{ type: 'compaction/summary', data: {} }]
    const afterCompact = await h.assemble(agent)
    expect(findSection(afterCompact.sections, 'lazy-tools:activated-capabilities')?.text).toContain('FULL_SKILL_BODY_MARKER')
    h.dispose()
  })

  it('CUA auto-activation via tools/pre-execute delivers fallback note when skill lookup fails, and defensive canActivate allows non-capable agents', async () => {
    const h = createHarness({
      mode: 'native',
      toolNames: ['cua', 'cua_run_code', 'bash'],
      probeOverride: () => ({ sections: [], contexts: [] }),
      skillsService: { get: async () => { throw new Error('skills unavailable') } },
    })
    const agent = await h.createAgent('cua-pre-exec')
    const first = await h.preExecute(agent, 'cua_run_code') as { kind: string; reason?: string }
    expect(first.kind).toBe('deny')
    expect(first.reason).toContain('has now been activated for this session')
    expect(first.reason).toContain('computer-use')
    expect((first.reason ?? '').toLowerCase()).toContain('retry')
    const second = await h.preExecute(agent, 'cua_run_code') as { kind: string }
    expect(second.kind).toBe('allow')
    h.dispose()

    const h2 = createHarness({ mode: 'native', toolNames: ['bash'] })
    const broken = await h2.createAgent('mode-none-agent', {
      initAgent: (a) => {
        a.ctx.tools.get = () => undefined
        a.ctx.tools.getAll = () => []
      },
    })
    const r = await h2.preExecute(broken, 'cua') as { kind: string }
    expect(r.kind).toBe('allow')
    h2.dispose()
  })
})
