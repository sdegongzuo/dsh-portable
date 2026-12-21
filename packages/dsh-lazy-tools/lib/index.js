/**
 * dsh-lazy-tools: On-demand loader for heavy low-frequency capability families
 * with ZERO mid-session system prompt mutation (100% KV-cache friendly).
 *
 * How it works:
 *   - On first assembly, Tier-1 heavy families (schedule, timeline_goal, cua)
 *     are folded: inherited tools are hidden via `agent.ctx.tools.restrict()`,
 *     large prompt sections/contexts are stripped, and a compact 1-line catalog
 *     is injected. Both `tools:sdk` (PTC) and `lazy-tools:catalog` are frozen
 *     to their Turn-1 snapshot for the lifetime of the agent.
 *   - When the model calls `activate_capability`, the plugin lifts the tool
 *     restrictions (so the tools become callable immediately) and returns the
 *     unlocked capability's full instructions + incremental PTC TypeScript SDK
 *     declarations directly inside the `tool/result` — never mutating `system`.
 *   - Calling `activate_capability` again for an already-active capability
 *     (e.g. after context compaction) re-returns the full docs in `tool/result`
 *     while keeping the front `system` prefix cache 100% intact.
 *   - Calling `cua_run_code` or `cua` before activating `cua` automatically
 *     activates `cua` and returns the full CUA instructions in the denial
 *     message so the model can retry immediately, still with zero system mutation.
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
  Object.freeze({
    id: 'session_search',
    label: 'Session History Search',
    summary:
      'Search and inspect past conversation sessions and historical events (`session_search`, `session_event_search`, `session_trace`, `session_event_trace`, `session_event_read`).',
    tools: Object.freeze([
      'session_search',
      'session_event_search',
      'session_trace',
      'session_event_trace',
      'session_event_read',
    ]),
    sections: Object.freeze(['tool:session-query']),
    contexts: Object.freeze([]),
    interceptTools: Object.freeze([]),
  }),
  Object.freeze({
    id: 'plugin_manager',
    label: 'Plugin Manager',
    summary:
      'List, install, uninstall, enable, disable, or inspect DSH plugins and bundles (`plugin_manager`).',
    tools: Object.freeze(['plugin_manager']),
    sections: Object.freeze([]),
    detectSections: Object.freeze([]),
    contexts: Object.freeze([]),
    interceptTools: Object.freeze([]),
  }),
  Object.freeze({
    id: 'memory',
    label: 'Memory Tools',
    summary:
      'Read, search, write, list, prune, or delete long-term memory entries (`memory_read`, `memory_search`, `memory_write`, `memory_list`, `memory_prune`, `memory_delete`, `memory_delete_all`). Note: the memory index remains always visible; activate only when you need to read full memory entries or modify memory.',
    tools: Object.freeze([
      'memory_read',
      'memory_search',
      'memory_write',
      'memory_list',
      'memory_prune',
      'memory_delete',
      'memory_delete_all',
    ]),
    // Keep `memory:index` always visible in system prompt; only fold the 7 heavy tool schemas.
    sections: Object.freeze([]),
    detectSections: Object.freeze(['memory:index']),
    contexts: Object.freeze([]),
    interceptTools: Object.freeze([]),
  }),
  Object.freeze({
    id: 'terminal',
    label: 'Persistent Terminals',
    summary:
      'Open, interact with, signal, inspect, or close visible persistent sidebar terminals and read user-opened terminals (`terminal_open`, `terminal_send`, `terminal_read`, `terminal_signal`, `terminal_close`, `terminal_list`, `user_terminal_list`, `user_terminal_read`).',
    tools: Object.freeze([
      'terminal_open',
      'terminal_send',
      'terminal_read',
      'terminal_signal',
      'terminal_close',
      'terminal_list',
      'user_terminal_list',
      'user_terminal_read',
    ]),
    sections: Object.freeze(['tool:pty', 'tool:pty-panel']),
    contexts: Object.freeze([]),
    interceptTools: Object.freeze([]),
  }),
  Object.freeze({
    id: 'subagents',
    label: 'Subagent Delegation & Worktrees',
    summary:
      'Delegate work to subagents, wait for or message them, and enter or exit Git worktrees (`subagent`, `subagent_fork`, `list_agents`, `wait_agent`, `list_subagent_models`, `send_message`, `enter_worktree`, `exit_worktree`).',
    tools: Object.freeze([
      'subagent',
      'subagent_fork',
      'list_agents',
      'wait_agent',
      'list_subagent_models',
      'send_message',
      'enter_worktree',
      'exit_worktree',
    ]),
    sections: Object.freeze(['tool:subagent']),
    contexts: Object.freeze([]),
    interceptTools: Object.freeze([]),
  }),
  Object.freeze({
    id: 'elevate',
    label: 'Elevated Commands (UAC)',
    summary:
      'Run a single command with Windows administrator privileges through UAC, wait for or cancel it, and register the elevation channel (`elevated_run`, `elevated_wait`, `elevate_setup`, `elevated_cancel`).',
    tools: Object.freeze([
      'elevated_run',
      'elevated_wait',
      'elevate_setup',
      'elevated_cancel',
    ]),
    sections: Object.freeze([]),
    detectSections: Object.freeze([]),
    contexts: Object.freeze([]),
    interceptTools: Object.freeze([]),
  }),
  Object.freeze({
    id: 'browser',
    label: 'Browser Automation',
    summary:
      'Control built-in browser tabs to open/navigate pages, observe outlines/content, click, type, wait, run page scripts, find text, take screenshots, inspect console/network, handle dialogs, and upload/download files (`webpage_*`).',
    tools: Object.freeze([
      'webpage_navigate',
      'webpage_tabs',
      'webpage_snapshot',
      'webpage_mouse',
      'webpage_input',
      'webpage_wait',
      'webpage_execute',
      'webpage_find',
      'webpage_element',
      'webpage_screenshot',
      'webpage_debug',
      'webpage_dialog',
      'webpage_upload',
      'webpage_download',
      'webpage_tools',
    ]),
    sections: Object.freeze(['tool:browser']),
    contexts: Object.freeze([]),
    interceptTools: Object.freeze([]),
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
export const EXTERNAL_SDK_DELTA_SECTION_NAME = 'lazy-tools:external-sdk-delta'
export const ACTIVATOR_TOOL_NAME = 'activate_capability'

/**
 * Extract only the newly inserted TypeScript declaration chunks between a base
 * `tools:sdk` snapshot and a superset `tools:sdk` snapshot after lifting a
 * tool restriction. Runs in O(N) without touching any unchanged declarations.
 */
export function extractSdkDelta(baseSdk, fullSdk) {
  if (!baseSdk || !fullSdk || baseSdk === fullSdk) return ''
  const baseLines = baseSdk.split('\n')
  const fullLines = fullSdk.split('\n')
  const chunks = []
  let i = 0
  let j = 0
  let current = []
  while (j < fullLines.length) {
    if (i < baseLines.length && fullLines[j] === baseLines[i]) {
      if (current.length > 0) {
        chunks.push(current.join('\n'))
        current = []
      }
      i += 1
      j += 1
    } else {
      current.push(fullLines[j])
      j += 1
    }
  }
  if (current.length > 0) chunks.push(current.join('\n'))
  return chunks.join('\n\n')
}

/**
 * Lossless compaction for PTC `tools:sdk`:
 *   1. Strips JSDoc comments inside `interface ToolOutputMap { ... }` (keeps all
 *      types and preserves all parameter descriptions in `ToolArgsMap`).
 *   2. Removes redundant leading indentation on every line.
 */
export function compactToolsSdk(sdkText) {
  if (typeof sdkText !== 'string' || sdkText.length === 0) return sdkText
  const strippedOutputDocs = sdkText.replace(
    /interface ToolOutputMap \{[\s\S]*?\n\}/,
    block => block.replace(/\/\*\*[\s\S]*?\*\/\s*/g, ''),
  )
  return strippedOutputDocs
    .replace(/^[ \t]+/gm, '')
    .replace(/\n{3,}/g, '\n\n')
}

/**
 * 统计一行 TS 代码中对 `{` / `}` 嵌套深度的净增量，正确跳过字符串字面量、单行注释与块注释。
 */
function scanLineStructure(line, state) {
  let depthDelta = 0
  let i = 0
  while (i < line.length) {
    const ch = line[i]
    const next = line[i + 1]
    if (state.inBlockComment) {
      if (ch === '*' && next === '/') {
        state.inBlockComment = false
        i += 2
        continue
      }
      i += 1
      continue
    }
    if (state.quote !== null) {
      if (ch === '\\') {
        i += 2
        continue
      }
      if (ch === state.quote) state.quote = null
      i += 1
      continue
    }
    if (ch === '/' && next === '/') break
    if (ch === '/' && next === '*') {
      state.inBlockComment = true
      i += 2
      continue
    }
    if (ch === '"' || ch === '\'' || ch === '`') {
      state.quote = ch
      i += 1
      continue
    }
    if (ch === '{') depthDelta += 1
    else if (ch === '}') depthDelta -= 1
    i += 1
  }
  return depthDelta
}

/** 去掉行尾 `// ...` 与 `/* ... *\/` 后判断是否以 `;` 结束当前顶层成员。 */
function endsWithSemicolon(line) {
  const trimmed = line.replace(/\/\/.*$/, '').replace(/\/\*[\s\S]*?\*\/\s*$/, '').trimEnd()
  return trimmed.endsWith(';')
}

/**
 * 仅从 `tools:sdk` 的顶层接口块中剥离属于 `managedToolNames` 的工具声明（含前置 JSDoc）。
 *
 * 这样激活 `dsh-lazy-tools` 托管能力时 `tools:sdk` 仍保持逐字节稳定（保 KV-cache），
 * 而第三方插件（如 `dsh-webops-plugin`）通过 `tools.restrict()` 动态解锁的新工具声明
 * 会被完整放行，不再被一刀切的 step-1 快照吞掉。
 */
export function stripManagedToolsFromSdk(sdkText, managedToolNames) {
  if (typeof sdkText !== 'string' || sdkText.length === 0) return sdkText
  const managed = managedToolNames instanceof Set ? managedToolNames : new Set(managedToolNames ?? [])
  if (managed.size === 0) return sdkText

  const lines = sdkText.split('\n')
  const out = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (/^\s*interface\s+(?:ToolArgsMap|ToolOutputMap|ToolArgs|ToolOutput)\s*\{\s*$/.test(line)) {
      out.push(line)
      i += 1
      const scanState = { inBlockComment: false, quote: null }
      let depth = 0
      let pending = []
      let currentProp = null
      while (i < lines.length) {
        const cur = lines[i]
        if (currentProp === null && depth === 0 && !scanState.inBlockComment && /^\s*\}\s*$/.test(cur)) {
          out.push(...pending)
          out.push(cur)
          i += 1
          break
        }
        if (currentProp === null && depth === 0 && !scanState.inBlockComment) {
          const match = cur.match(/^\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z_$][\w$-]*))\s*\??\s*:/)
          if (match) {
            currentProp = match[1] ?? match[2] ?? match[3]
          }
        }
        pending.push(cur)
        depth += scanLineStructure(cur, scanState)
        if (currentProp !== null && depth === 0 && !scanState.inBlockComment && endsWithSemicolon(cur)) {
          if (!managed.has(currentProp)) out.push(...pending)
          pending = []
          currentProp = null
        }
        i += 1
      }
      continue
    }
    out.push(line)
    i += 1
  }
  return out.join('\n')
}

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

  if (toolsSvc.get(ACTIVATOR_TOOL_NAME, agent) !== undefined) {
    const visibleSet = new Set()
    for (const toolName of toolNames) {
      if (toolsSvc.get(toolName, agent) !== undefined) {
        visibleSet.add(toolName)
      }
    }
    return { mode: 'native', visibleSet }
  }

  if (toolsSvc.get('run_code', agent) !== undefined) {
    return { mode: 'ptc', visibleSet: new Set() }
  }

  return { mode: 'none', visibleSet: new Set() }
}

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

function seedActivatedFromSessionSync(agent, activated) {
  const session = agent?.session
  if (!session) return
  if (Array.isArray(session.events)) {
    seedActivatedFromEvents(session.events, activated)
  }
}

function renderCatalog(foldedCapabilities, visibleTools = new Set()) {
  if (foldedCapabilities.length === 0) return ''
  const lines = [
    '## On-Demand Capabilities',
    '',
    'To keep context compact, the following capabilities are deferred until needed. Call `activate_capability` with the relevant capability id(s) before using them; their full instructions and tool signatures will be returned directly in the tool result (and you can call it again anytime if you need to re-read the docs):',
    '',
  ]
  for (const cap of foldedCapabilities) {
    if (cap.id === 'timeline_goal' && !cap.tools.some(t => t.startsWith('timeline_') && visibleTools.has(t))) {
      lines.push(`- \`${cap.id}\` (Goal Tracking): Long-running multi-step goal tracking (\`get_goal\`, \`create_goal\`, \`update_goal\`).`)
      continue
    }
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
   *   initializedPrompt: boolean,
   *   frozenCapabilities: Set<string>,
   *   frozenSdk: string | undefined,
   *   lastSdk: string | undefined,
   *   frozenCatalog: string,
   *   capturedSections: Map<string, string>,
   *   capturedContexts: Map<string, string>,
   *   deliveredDocs: Map<string, string>,
   * }>}
   */
  const states = new Map()

  /** Agents currently undergoing a read-only probe assembly (bypass our filter). */
  const probingAgents = new Set()

  /**
   * Session-level activation cache so child subagents inherit parent activations
   * even if the parent agent was disposed before the child starts.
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
      visibleTools: visibleSet,
      initializedPrompt: false,
      frozenCapabilities: new Set(),
      frozenSdk: undefined,
      rawFrozenSdk: undefined,
      lastExternalSdk: undefined,
      externalDeltas: [],
      compactionCount: 0,
      compactedActivatedDocsText: '',
      lastSdk: undefined,
      frozenCatalog: '',
      capturedSections: new Map(),
      capturedContexts: new Map(),
      deliveredDocs: new Map(),
      ToolStepClass: undefined,
    }
    states.set(agent, state)

    const sessionId = agent.session?.id ?? agent.id
    if (sessionId !== undefined) {
      sessionActivations.set(sessionId, activated)
    }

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

  /**
   * Read-only prompt probe (no `session` -> commits zero events) used to fetch
   * freshly unmasked section text and PTC `tools:sdk` declarations for delivery
   * inside `activate_capability`'s tool result.
   */
  async function probeUnfilteredPrompt(agent, state) {
    if (typeof ctx.systemPrompt?.assemble !== 'function') return undefined
    probingAgents.add(agent)
    try {
      const toolStep = typeof state?.ToolStepClass?.capture === 'function'
        ? state.ToolStepClass.capture(agent.ctx.tools, agent)
        : undefined
      return await ctx.systemPrompt.assemble({
        scope: agent,
        agent,
        ...(toolStep !== undefined ? { toolStep } : {}),
      })
    } catch {
      return undefined
    } finally {
      probingAgents.delete(agent)
    }
  }

  function buildCapabilityDoc(cap, state, probedSections, probedContexts, sdkDelta) {
    const blocks = [`### ${cap.label} (\`${cap.id}\`)`]

    for (const secName of cap.sections) {
      const text = (probedSections?.get(secName) ?? state.capturedSections.get(secName) ?? '').trim()
      if (text.length > 0) blocks.push(text)
    }
    for (const ctxName of cap.contexts) {
      const text = (probedContexts?.get(ctxName) ?? state.capturedContexts.get(ctxName) ?? '').trim()
      if (text.length > 0) blocks.push(text)
    }
    if (sdkDelta && sdkDelta.trim().length > 0) {
      blocks.push(`#### Newly Unlocked Tool Signatures (available in \`run_code\` via \`tools.*\`)\n\n\`\`\`ts\n${sdkDelta.trim()}\n\`\`\``)
    }

    return blocks.join('\n\n')
  }

  async function activateAndBuildDocs(agent, capabilityIds) {
    const state = ensureAgentState(agent)
    const activated = []
    const alreadyActive = []
    const docs = []

    for (const id of capabilityIds) {
      const cap = CAPABILITY_BY_ID.get(id)
      if (!cap) continue

      const wasActive = state.activated.has(id)
      let beforeSdk
      if (!wasActive && state.mode === 'ptc' && cap.tools.length > 0) {
        const probedBefore = await probeUnfilteredPrompt(agent, state)
        const sec = probedBefore?.sections?.find(s => s.name === 'tools:sdk')
        if (typeof sec?.text === 'string') beforeSdk = sec.text
      }

      if (wasActive) {
        alreadyActive.push(id)
        const cached = state.deliveredDocs.get(id)
        if (cached) {
          docs.push(cached)
          continue
        }
      } else {
        state.activated.add(id)
        const dispose = state.masks.get(id)
        if (dispose !== undefined) {
          try { dispose() } catch { /* ignore */ }
          state.masks.delete(id)
        }
        activated.push(id)
      }

      // Probe freshly unlocked sections + incremental PTC SDK diff (read-only).
      let probedSections
      let probedContexts
      let sdkDelta = ''
      const probed = await probeUnfilteredPrompt(agent, state)
      if (probed) {
        probedSections = new Map(
          (probed.sections ?? [])
            .filter(s => typeof s.text === 'string' && s.text.trim().length > 0)
            .map(s => [s.name, s.text]),
        )
        probedContexts = new Map(
          (probed.contexts ?? [])
            .filter(c => typeof c.text === 'string' && c.text.trim().length > 0)
            .map(c => [c.name, c.text]),
        )
        if (state.mode === 'ptc' && cap.tools.length > 0) {
          const freshSdk = probedSections.get('tools:sdk')
          const baseSdk = beforeSdk ?? state.lastSdk ?? state.rawFrozenSdk
          if (freshSdk && baseSdk) {
            sdkDelta = extractSdkDelta(baseSdk, freshSdk)
            state.lastSdk = freshSdk
          }
        }
      }

      const doc = buildCapabilityDoc(cap, state, probedSections, probedContexts, sdkDelta)
      state.deliveredDocs.set(id, doc)
      docs.push(doc)
    }

    return { activated, alreadyActive, docs }
  }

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
        for (const id of resumed) {
          state.activated.add(id)
          const dispose = state.masks.get(id)
          if (dispose !== undefined) {
            try { dispose() } catch { /* ignore */ }
            state.masks.delete(id)
          }
        }
      } catch {
        // Never fail session creation/resume if event scan fails.
      }
    }
  })

  ctx.on('agent/disposed', ({ agent }) => {
    disposeAgentState(agent)
  })

  // Freeze Turn-1 system prompt layout so activating a capability NEVER emits
  // a mid-session `role: 'system'` update and NEVER invalidates KV cache.
  ctx.on('system-prompt/assemble', async (assembly, context, next) => {
    const result = await next()
    const agent = context?.agent
    if (!agent || probingAgents.has(agent)) return result

    const state = ensureAgentState(agent)
    if (!state.canActivate) return result

    if (state.ToolStepClass === undefined && typeof context?.toolStep?.constructor?.capture === 'function') {
      state.ToolStepClass = context.toolStep.constructor
    }

    const sdkSection = result.sections.find(s => s.name === 'tools:sdk')
    if (state.mode === 'ptc') {
      if (!sdkSection || typeof sdkSection.text !== 'string' || !sdkSection.text.includes(ACTIVATOR_TOOL_NAME)) {
        return result
      }
    }

    // Always capture the latest non-empty text of managed sections/contexts so
    // `activate_capability` and `cua` fallback always have fresh instructions.
    for (const s of result.sections) {
      if (SECTION_TO_CAP.has(s.name) && typeof s.text === 'string' && s.text.trim().length > 0) {
        state.capturedSections.set(s.name, s.text)
      }
    }
    for (const c of result.contexts) {
      if (typeof c.text === 'string' && c.text.trim().length > 0) {
        state.capturedContexts.set(c.name, c.text)
      }
    }

    // On first assembly for this agent, decide which capabilities are folded
    // and freeze both `tools:sdk` and `lazy-tools:catalog` to keep `system`
    // byte-identical for the rest of the session.
    if (!state.initializedPrompt) {
      state.initializedPrompt = true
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

      const folded = []
      for (const cap of CAPABILITIES) {
        if (state.activated.has(cap.id)) continue
        const detectSections = cap.detectSections ?? []
        const hasDetectSection = detectSections.some(n => nonEmptySections.has(n))
        const hasTools = state.visibleCapabilities.has(cap.id)
          || (state.mode === 'ptc' && state.masks.has(cap.id)
            && cap.sections.length === 0 && detectSections.length === 0 && cap.contexts.length === 0)
        const hasSection = state.mode === 'ptc' && state.masks.has(cap.id)
          ? cap.sections.some(n => allSectionNames.has(n))
          : cap.sections.some(n => nonEmptySections.has(n))
        const hasContext = cap.contexts.some(n => nonEmptyContexts.has(n))
        if (!hasTools && !hasSection && !hasContext && !hasDetectSection) continue

        state.frozenCapabilities.add(cap.id)
        folded.push(cap)
      }

      if (state.mode === 'ptc' && sdkSection) {
        const initManagedTools = new Set()
        for (const capId of state.frozenCapabilities) {
          const cap = CAPABILITY_BY_ID.get(capId)
          if (!cap) continue
          for (const t of cap.tools) initManagedTools.add(t)
        }
        state.rawFrozenSdk = sdkSection.text
        state.lastSdk = sdkSection.text
        const initExternalSdk = compactToolsSdk(stripManagedToolsFromSdk(sdkSection.text, initManagedTools))
        state.frozenSdk = initExternalSdk
        state.lastExternalSdk = initExternalSdk
      }
      state.frozenCatalog = renderCatalog(folded, state.visibleTools)
    }

    if (state.frozenCapabilities.size === 0) return result

    const hiddenSections = new Set()
    const hiddenContexts = new Set()
    const frozenManagedTools = new Set()
    for (const capId of state.frozenCapabilities) {
      const cap = CAPABILITY_BY_ID.get(capId)
      if (!cap) continue
      for (const s of cap.sections) hiddenSections.add(s)
      for (const c of cap.contexts) hiddenContexts.add(c)
      for (const t of cap.tools) frozenManagedTools.add(t)
    }

    // 冻结 tools:sdk 到首轮快照，避免第三方插件通过 tools.restrict() 解锁时
    // 触发宿主把整份 ~44k 字符的全量 tools:sdk 重复追加进对话历史；
    // 仅把第三方插件真正新增的工具签名按批次以独立不可变增量区块（:1, :2, ...）注入：
    // - 未压缩时：历史增量区块字节不变，宿主仅追加最新一小块；
    // - 触发 compaction/summary 重建（needsRebuild）时：所有历史解锁批次均在 sections 中完整恢复。
    if (state.mode === 'ptc' && sdkSection && typeof sdkSection.text === 'string' && state.frozenSdk !== undefined) {
      const currentExternalSdk = compactToolsSdk(stripManagedToolsFromSdk(sdkSection.text, frozenManagedTools))
      if (state.lastExternalSdk === undefined) {
        state.lastExternalSdk = currentExternalSdk
      } else if (currentExternalSdk !== state.lastExternalSdk) {
        const delta = extractSdkDelta(state.lastExternalSdk, currentExternalSdk).trim()
        state.lastExternalSdk = currentExternalSdk
        if (delta.length > 0) {
          const seq = state.externalDeltas.length + 1
          state.externalDeltas.push({
            name: `${EXTERNAL_SDK_DELTA_SECTION_NAME}:${seq}`,
            order: 2600 + seq,
            text: `### Newly Unlocked Tool Signatures (available in \`run_code\` via \`tools.*\`)\n\n\`\`\`ts\n${delta}\n\`\`\``,
          })
        }
      }
    }

    // 检测 compaction/summary：未压缩时托管能力文档仅通过 activate_capability 的 tool/result 交付，
    // 保持 system prompt 逐字节不变（零 KV-Cache 击穿）；一旦发生压缩，旧 tool/result 被折叠进摘要，
    // 宿主同时触发 needsRebuild 重建 system/message，此时将已激活托管能力的文档与签名一并恢复进
    // 重建后的 system prompt，避免压缩后丢失参数签名与使用规则。
    // 真实 Session 仅提供异步 readEvents()，仅在已激活至少一项托管能力时查询（未激活时零开销）。
    if (state.deliveredDocs.size > 0) {
      const session = context?.session ?? agent.session
      let sessionEvents = Array.isArray(session?.events) ? session.events : undefined
      if (sessionEvents === undefined && typeof session?.readEvents === 'function') {
        try {
          const read = await session.readEvents()
          if (Array.isArray(read)) sessionEvents = read
        } catch {
          // 读取失败时不阻塞系统提示词组装
        }
      }
      if (Array.isArray(sessionEvents)) {
        let compactions = 0
        for (const ev of sessionEvents) {
          if (ev?.type === 'compaction/summary') compactions += 1
        }
        if (compactions > state.compactionCount) {
          state.compactionCount = compactions
          state.compactedActivatedDocsText = [
            '## Activated Capabilities (restored after compaction)',
            '',
            ...[...state.deliveredDocs.values()],
          ].join('\n\n')
        }
      }
    }

    const deltaPrefix = `${EXTERNAL_SDK_DELTA_SECTION_NAME}:`
    const ACTIVATED_RECOVERY_SECTION_NAME = 'lazy-tools:activated-capabilities'
    const filteredSections = result.sections
      .filter(s => !hiddenSections.has(s.name)
        && s.name !== CATALOG_SECTION_NAME
        && s.name !== EXTERNAL_SDK_DELTA_SECTION_NAME
        && s.name !== ACTIVATED_RECOVERY_SECTION_NAME
        && !s.name.startsWith(deltaPrefix))
      .map(s => (s.name === 'tools:sdk' && state.mode === 'ptc' && state.frozenSdk !== undefined
        ? { ...s, text: state.frozenSdk }
        : s))

    const filteredContexts = result.contexts.filter(c => !hiddenContexts.has(c.name))

    if (state.frozenCatalog.length > 0) {
      filteredSections.push({
        name: CATALOG_SECTION_NAME,
        order: 2600,
        text: state.frozenCatalog,
        interpolate: false,
      })
    }

    if (state.mode === 'ptc' && state.externalDeltas.length > 0) {
      for (const entry of state.externalDeltas) {
        filteredSections.push({
          name: entry.name,
          order: entry.order,
          text: entry.text,
          interpolate: false,
        })
      }
    }

    if (state.compactedActivatedDocsText.length > 0) {
      filteredSections.push({
        name: ACTIVATED_RECOVERY_SECTION_NAME,
        order: 2650,
        text: state.compactedActivatedDocsText,
        interpolate: false,
      })
    }

    return {
      ...result,
      sections: filteredSections,
      contexts: filteredContexts,
    }
  })

  // Safety net: if the model calls `cua_run_code` or `cua` before activating `cua`,
  // activate `cua` immediately and deliver its full instructions right in the denial
  // message (zero system prompt mutation).
  ctx.on('tools/pre-execute', async (exec, next) => {
    const cap = INTERCEPT_TO_CAP.get(exec.name)
    if (cap !== undefined && exec.agent !== undefined) {
      const state = ensureAgentState(exec.agent)
      if (state.canActivate && !state.activated.has(cap.id)) {
        const { docs } = await activateAndBuildDocs(exec.agent, [cap.id])
        const docBlock = docs.join('\n\n')
        return {
          kind: 'deny',
          reason: `Capability "${cap.id}" (${cap.label}) has now been activated for this session. Read the instructions below and retry ${exec.name}:\n\n${docBlock}`,
        }
      }
    }
    return next()
  })

  ctx.tools.register({
    name: ACTIVATOR_TOOL_NAME,
    description:
      'Activate one or more on-demand capabilities (such as schedule, timeline_goal, or cua) and return their full instructions and tool signatures directly in the tool result.',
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

      const { activated, alreadyActive, docs } = await activateAndBuildDocs(exec.agent, requested)
      const mode = ensureAgentState(exec.agent)?.mode
      const headerParts = []
      if (activated.length > 0) {
        headerParts.push(mode === 'ptc'
          ? `Activated: ${activated.join(', ')}. In this PTC session the unlocked tools become callable in the next run_code call.`
          : `Activated: ${activated.join(', ')}. The unlocked tools are now callable immediately.`)
      }
      if (alreadyActive.length > 0) {
        headerParts.push(`Already active (re-sending docs): ${alreadyActive.join(', ')}.`)
      }
      const message = [headerParts.join(' '), ...docs].filter(Boolean).join('\n\n')
      return {
        activated,
        alreadyActive,
        message,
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
