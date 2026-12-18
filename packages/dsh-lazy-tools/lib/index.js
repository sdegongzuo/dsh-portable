/**
 * dsh-lazy-tools: On-demand loader for heavy low-frequency capability families.
 *
 * Keeps Tier-1 high-overhead families (schedule, timeline_goal, cua) folded by
 * default:
 *   - Inherited tools (schedule_*, timeline_*, *_goal) are hidden per-agent via
 *     `agent.ctx.tools.restrict({ deny })` until activated (works in both Native
 *     and PTC roots).
 *   - Large prompt sections / contexts (`computer-use:dsh-cua`, `timeline:*`,
 *     `tool:goal`, `tool:schedule`) are stripped in `system-prompt/assemble`
 *     until activated, replaced by a compact 1-line-per-capability catalog.
 *   - Once all capabilities are active, emits an empty catalog section (`text: ''`)
 *     so DSH's prospective admission cleanly withdraws it instead of keeping it.
 *   - Calling `activate_capability` lifts the restrictions and restores full
 *     instructions for that agent (and any future child subagents).
 *   - Calling `cua_run_code` or `cua` before activating `cua` automatically
 *     activates `cua` and prompts the model to retry once full instructions land.
 */

export const name = 'dsh-lazy-tools'
export const inject = ['tools', 'systemPrompt', 'agents']

export const CAPABILITIES = Object.freeze([
  Object.freeze({
    id: 'schedule',
    label: 'Scheduled Tasks',
    summary:
      'Create, list, view, or edit recurring/one-shot scheduled tasks and reminders (`schedule_create`, `schedule_list`, `schedule_view`, `schedule_edit`).',
    tools: Object.freeze([
      'schedule_create',
      'schedule_list',
      'schedule_view',
      'schedule_edit',
    ]),
    sections: Object.freeze(['tool:schedule']),
    contexts: Object.freeze([]),
    interceptTools: Object.freeze([]),
  }),
  Object.freeze({
    id: 'timeline_goal',
    label: 'Timeline & Goal Planning',
    summary:
      'Long-running multi-step goal tracking and Timeline task-tree planning (`timeline_*`, `get_goal`, `create_goal`, `update_goal`).',
    tools: Object.freeze([
      'timeline_tree',
      'timeline_tasks',
      'timeline_pull',
      'timeline_read',
      'timeline_reply',
      'get_goal',
      'create_goal',
      'update_goal',
    ]),
    sections: Object.freeze(['timeline:planning', 'tool:goal']),
    contexts: Object.freeze(['timeline:state']),
    interceptTools: Object.freeze([]),
  }),
  Object.freeze({
    id: 'cua',
    label: 'Desktop Control (CUA)',
    summary:
      'Windows desktop / GUI computer control and UI testing. Activate whenever a task needs to observe, test, or operate the computer screen, desktop windows, or any GUI application (screenshots, UI inspection, clicking, typing, visual verification, or automating desktop workflows).',
    // `cua_run_code` (program mode) and `cua` (raw/PTC mode) are registered on
    // each agent's own scope; the ~16.9k overhead lives in `computer-use:dsh-cua`.
    tools: Object.freeze([]),
    sections: Object.freeze([
      'computer-use:dsh-cua',
      'computer-use:cua-driver-native',
    ]),
    contexts: Object.freeze([]),
    interceptTools: Object.freeze(['cua_run_code', 'cua']),
  }),
])

const CAPABILITY_BY_ID = new Map(CAPABILITIES.map(cap => [cap.id, cap]))
const CAPABILITY_IDS = CAPABILITIES.map(cap => cap.id)
const INTERCEPT_TO_CAP = new Map()
const SECTION_TO_CAP = new Map()
for (const cap of CAPABILITIES) {
  for (const toolName of cap.interceptTools) {
    INTERCEPT_TO_CAP.set(toolName, cap)
  }
  for (const sectionName of cap.sections) {
    SECTION_TO_CAP.set(sectionName, cap.id)
  }
}

export const CATALOG_SECTION_NAME = 'lazy-tools:catalog'
export const ACTIVATOR_TOOL_NAME = 'activate_capability'

/**
 * Inspect whether `agent` is running under a Native root (with `activate_capability`
 * visible in this scope) or a PTC root (`run_code` visible in this scope).
 * Must be called BEFORE applying our own `restrict({ deny })` masks.
 */
function detectAgentMode(agent, toolNames) {
  const toolsSvc = agent?.ctx?.tools
  if (!toolsSvc || typeof toolsSvc.get !== 'function') {
    return { mode: 'none', visibleSet: new Set() }
  }

  // Native root: `get(name, agent)` resolves scoped visibility directly.
  if (toolsSvc.get(ACTIVATOR_TOOL_NAME, agent) !== undefined) {
    const visibleSet = new Set()
    for (const toolName of toolNames) {
      if (toolsSvc.get(toolName, agent) !== undefined) {
        visibleSet.add(toolName)
      }
    }
    return { mode: 'native', visibleSet }
  }

  // PTC root: only `run_code` is exposed by `get(name, agent)`. Bound tool
  // declarations live in the `tools:sdk` prompt section rather than `run_code.description`,
  // so we verify `activate_capability` presence in `tools:sdk` during `system-prompt/assemble`.
  if (toolsSvc.get('run_code', agent) !== undefined) {
    return { mode: 'ptc', visibleSet: new Set() }
  }

  return { mode: 'none', visibleSet: new Set() }
}

/**
 * Restrict a capability's inherited tools on `agent`.
 * In DSH, `tools.restrict({ deny })` does not throw on unknown tool names and
 * works uniformly across both Native and PTC roots.
 */
function restrictCapabilityTools(agent, toolNames) {
  if (toolNames.length === 0 || typeof agent?.ctx?.tools?.restrict !== 'function') {
    return undefined
  }
  try {
    return agent.ctx.tools.restrict({ deny: [...toolNames] })
  } catch {
    return undefined
  }
}

/**
 * Scan an iterable of session events for already-admitted capability sections
 * or prior `activate_capability` calls. Never throws on non-iterable inputs.
 */
function seedActivatedFromEvents(events, activated) {
  if (!events || typeof events[Symbol.iterator] !== 'function') return
  for (const event of events) {
    if (!event || typeof event !== 'object') continue
    if (event.type === 'system/message') {
      const sections = event.data?.message?.source?.sections
      if (Array.isArray(sections)) {
        for (const section of sections) {
          if (section?.state === 'retired') continue
          const capId = SECTION_TO_CAP.get(section?.name)
          if (capId !== undefined) activated.add(capId)
        }
      }
    } else if (event.type === 'tool/call' && event.data?.name === ACTIVATOR_TOOL_NAME) {
      const caps = event.data?.arguments?.capabilities
      if (Array.isArray(caps)) {
        for (const id of caps) {
          if (CAPABILITY_BY_ID.has(id)) activated.add(id)
        }
      }
    }
  }
}

/**
 * Synchronously seed already-activated capabilities when `session.events` is
 * an already-materialized iterable. For real DSH sessions, `session.readEvents()`
 * is async (returns a Promise) and is awaited separately on `source === 'resume'`.
 */
function seedActivatedFromSessionSync(agent, activated) {
  const session = agent?.session
  if (!session) return
  if (Array.isArray(session.events)) {
    seedActivatedFromEvents(session.events, activated)
  }
}

function renderCatalog(inactiveCapabilities) {
  if (inactiveCapabilities.length === 0) return ''
  const lines = [
    '## On-Demand Capabilities',
    '',
    'To keep context compact, the following capabilities are deferred until needed. Call `activate_capability` with the relevant capability id(s) before using them; their full tools and instructions will become available immediately on the next step:',
    '',
  ]
  for (const cap of inactiveCapabilities) {
    lines.push(`- \`${cap.id}\` (${cap.label}): ${cap.summary}`)
  }
  return lines.join('\n')
}

export function apply(ctx) {
  const allManagedToolNames = CAPABILITIES.flatMap(cap => cap.tools)

  /**
   * Per-agent live state.
   * @type {Map<object, {
   *   activated: Set<string>,
   *   masks: Map<string, () => void>,
   *   mode: 'native' | 'ptc' | 'none',
   *   canActivate: boolean,
   *   visibleCapabilities: Set<string>,
   *   catalogEmitted: boolean,
   * }>}
   */
  const states = new Map()

  /**
   * Session-level activation cache so child subagents can still inherit parent
   * activations even if the parent agent was disposed before the child starts.
   * @type {Map<string, Set<string>>}
   */
  const sessionActivations = new Map()

  function resolveParentActivations(agent) {
    const parentSessionId = agent?.session?.header?.parentSession
    if (parentSessionId !== undefined) {
      const parentAgent = typeof ctx.agents?.get === 'function'
        ? ctx.agents.get(parentSessionId)
        : undefined
      if (parentAgent && states.has(parentAgent)) {
        return states.get(parentAgent).activated
      }
      if (sessionActivations.has(parentSessionId)) {
        return sessionActivations.get(parentSessionId)
      }
    }
    return undefined
  }

  function ensureAgentState(agent) {
    if (!agent) return undefined
    let state = states.get(agent)
    if (state !== undefined) return state

    const activated = new Set(resolveParentActivations(agent) ?? [])
    seedActivatedFromSessionSync(agent, activated)

    // Probe root mode BEFORE applying our own restrict({ deny }) masks.
    const { mode, visibleSet } = detectAgentMode(agent, allManagedToolNames)
    const visibleCapabilities = new Set()
    for (const cap of CAPABILITIES) {
      if (cap.tools.some(t => visibleSet.has(t))) {
        visibleCapabilities.add(cap.id)
      }
    }

    const masks = new Map()
    state = {
      activated,
      masks,
      mode,
      canActivate: mode !== 'none',
      visibleCapabilities,
      catalogEmitted: false,
    }
    states.set(agent, state)

    const sessionId = agent.session?.id ?? agent.id
    if (sessionId !== undefined) {
      sessionActivations.set(sessionId, activated)
    }

    // Only restrict tools if this agent runs in native (with activator visible)
    // or PTC mode; locked-down presets (e.g. `chat`) are left untouched.
    if (mode !== 'none') {
      for (const cap of CAPABILITIES) {
        if (activated.has(cap.id)) continue
        if (mode === 'native' && !visibleCapabilities.has(cap.id)) continue
        const dispose = restrictCapabilityTools(agent, cap.tools)
        if (dispose !== undefined) {
          masks.set(cap.id, dispose)
        }
      }
    }

    return state
  }

  function disposeAgentState(agent) {
    const state = states.get(agent)
    if (state === undefined) return
    for (const dispose of state.masks.values()) {
      try { dispose() } catch { /* ignore already-disposed scope */ }
    }
    state.masks.clear()
    states.delete(agent)
  }

  function activateForAgent(agent, capabilityIds) {
    const state = ensureAgentState(agent)
    const activated = []
    const alreadyActive = []
    for (const id of capabilityIds) {
      if (!CAPABILITY_BY_ID.has(id)) continue
      if (state.activated.has(id)) {
        alreadyActive.push(id)
        continue
      }
      state.activated.add(id)
      const dispose = state.masks.get(id)
      if (dispose !== undefined) {
        try { dispose() } catch { /* ignore */ }
        state.masks.delete(id)
      }
      activated.push(id)
    }
    return { activated, alreadyActive }
  }

  // Initialize any agents that already exist when this plugin mounts.
  if (typeof ctx.agents?.list === 'function') {
    for (const agent of ctx.agents.list()) {
      ensureAgentState(agent)
    }
  }

  ctx.on('agent/created', async ({ agent, source }) => {
    const state = ensureAgentState(agent)
    if (!state) return
    if (source === 'resume' && typeof agent?.session?.readEvents === 'function') {
      try {
        const events = await agent.session.readEvents()
        const resumed = new Set()
        seedActivatedFromEvents(events, resumed)
        if (resumed.size > 0) {
          activateForAgent(agent, [...resumed])
        }
      } catch {
        // Never fail session creation/resume if event scan fails.
      }
    }
  })

  ctx.on('agent/disposed', ({ agent }) => {
    disposeAgentState(agent)
  })

  // Strip deferred sections/contexts and inject/withdraw the compact catalog.
  ctx.on('system-prompt/assemble', async (assembly, context, next) => {
    const result = await next()
    const agent = context?.agent
    if (!agent) return result

    const state = ensureAgentState(agent)
    if (!state.canActivate) return result

    // In PTC mode, confirm `activate_capability` is actually bound in `tools:sdk`.
    if (state.mode === 'ptc') {
      const sdkSection = result.sections.find(s => s.name === 'tools:sdk')
      if (!sdkSection || typeof sdkSection.text !== 'string' || !sdkSection.text.includes(ACTIVATOR_TOOL_NAME)) {
        return result
      }
    }

    const hiddenSections = new Set()
    const hiddenContexts = new Set()
    const inactiveWithPresence = []

    const allSectionNames = new Set(result.sections.map(s => s.name))
    const nonEmptySections = new Set(
      result.sections
        .filter(s => typeof s.text === 'string' && s.text.trim().length > 0)
        .map(s => s.name),
    )
    const nonEmptyContexts = new Set(
      result.contexts
        .filter(c => typeof c.text === 'string' && c.text.trim().length > 0)
        .map(c => c.name),
    )

    for (const cap of CAPABILITIES) {
      if (state.activated.has(cap.id)) continue
      const hasTools = state.visibleCapabilities.has(cap.id)
      // In PTC mode, a restricted guidance-backed tool family (like `tool:schedule`)
      // still emits an empty-text section marker in `result.sections` iff its plugin
      // is loaded, so `allSectionNames` accurately detects presence when masked.
      const hasSection = state.mode === 'ptc' && state.masks.has(cap.id)
        ? cap.sections.some(n => allSectionNames.has(n))
        : cap.sections.some(n => nonEmptySections.has(n))
      const hasContext = cap.contexts.some(n => nonEmptyContexts.has(n))
      if (!hasTools && !hasSection && !hasContext) continue

      inactiveWithPresence.push(cap)
      for (const s of cap.sections) hiddenSections.add(s)
      for (const c of cap.contexts) hiddenContexts.add(c)
    }

    const filteredSections = result.sections.filter(
      s => !hiddenSections.has(s.name) && s.name !== CATALOG_SECTION_NAME,
    )
    const filteredContexts = result.contexts.filter(c => !hiddenContexts.has(c.name))

    const catalogText = renderCatalog(inactiveWithPresence)
    if (catalogText.length > 0) {
      state.catalogEmitted = true
      filteredSections.push({
        name: CATALOG_SECTION_NAME,
        order: 2600,
        text: catalogText,
        interpolate: false,
      })
    } else if (state.catalogEmitted) {
      // DSH prospective admission treats omitting a previously admitted section
      // as a no-op; empty text explicitly withdraws the earlier catalog section.
      state.catalogEmitted = false
      filteredSections.push({
        name: CATALOG_SECTION_NAME,
        order: 2600,
        text: '',
        interpolate: false,
      })
    }

    return {
      ...result,
      sections: filteredSections,
      contexts: filteredContexts,
    }
  })

  // Safety net: if the model calls `cua_run_code` (program mode) or `cua`
  // (raw/PTC mode) before activating `cua`, activate it immediately and ask
  // the model to retry once the full CUA instructions land on the next step.
  ctx.on('tools/pre-execute', async (exec, next) => {
    const cap = INTERCEPT_TO_CAP.get(exec.name)
    if (cap !== undefined && exec.agent !== undefined) {
      const state = ensureAgentState(exec.agent)
      if (state.canActivate && !state.activated.has(cap.id)) {
        activateForAgent(exec.agent, [cap.id])
        return {
          kind: 'deny',
          reason: `Capability "${cap.id}" (${cap.label}) was not active yet. It has now been activated for this session and its full instructions will appear on the next step. Please read the loaded instructions and retry ${exec.name}.`,
        }
      }
    }
    return next()
  })

  // Register the lightweight activator tool (strictly using DSH-supported JSON Schema keywords).
  ctx.tools.register({
    name: ACTIVATOR_TOOL_NAME,
    description:
      'Activate one or more on-demand capabilities (such as schedule, timeline_goal, or cua) so their full tools and instructions become available on the next step.',
    host: 'independent',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        capabilities: {
          type: 'array',
          items: {
            type: 'string',
            enum: CAPABILITY_IDS,
          },
          description: `Non-empty list of capability id(s) to activate: ${CAPABILITY_IDS.join(', ')}.`,
        },
      },
      required: ['capabilities'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          activated: { type: 'array', items: { type: 'string' } },
          alreadyActive: { type: 'array', items: { type: 'string' } },
          message: { type: 'string' },
        },
        required: ['activated', 'alreadyActive', 'message'],
      },
      render(_args, value) {
        return [{ type: 'text', text: value.message }]
      },
    },
    async execute(args, exec) {
      const requested = Array.isArray(args?.capabilities)
        ? [...new Set(args.capabilities.filter(id => typeof id === 'string'))]
        : []
      const invalid = requested.filter(id => !CAPABILITY_BY_ID.has(id))
      if (invalid.length > 0) {
        throw new Error(`Unknown capability id(s): ${invalid.join(', ')}. Valid ids: ${CAPABILITY_IDS.join(', ')}.`)
      }
      if (requested.length === 0) {
        throw new Error(`At least one capability id is required. Valid ids: ${CAPABILITY_IDS.join(', ')}.`)
      }
      if (!exec?.agent) {
        throw new Error(`${ACTIVATOR_TOOL_NAME} requires an active Agent context.`)
      }

      const { activated, alreadyActive } = activateForAgent(exec.agent, requested)
      const parts = []
      if (activated.length > 0) {
        parts.push(`Activated: ${activated.join(', ')}. Full tools and instructions are now available on the next step.`)
      }
      if (alreadyActive.length > 0) {
        parts.push(`Already active: ${alreadyActive.join(', ')}.`)
      }
      return {
        activated,
        alreadyActive,
        message: parts.join(' '),
      }
    },
  })

  ctx.effect(() => () => {
    for (const agent of [...states.keys()]) {
      disposeAgentState(agent)
    }
    sessionActivations.clear()
  })
}

export default { name, inject, apply }
