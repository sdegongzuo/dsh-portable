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
    toolPrefixes: Object.freeze(['schedule_']),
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
    toolPrefixes: Object.freeze(['timeline_']),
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
    toolPrefixes: Object.freeze([]),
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
    toolPrefixes: Object.freeze([]),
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
    toolPrefixes: Object.freeze([]),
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
    toolPrefixes: Object.freeze(['memory_']),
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
    toolPrefixes: Object.freeze(['terminal_', 'user_terminal_']),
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
    toolPrefixes: Object.freeze([]),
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
    toolPrefixes: Object.freeze(['elevated_']),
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
      'webpage_touch',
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
    // `webpage_*` is the webops tool family prefix: newly added webpage tools are
    // folded automatically without editing this capability list.
    toolPrefixes: Object.freeze(['webpage_']),
    sections: Object.freeze(['tool:browser']),
    contexts: Object.freeze([]),
    interceptTools: Object.freeze([]),
  }),
])

const CAPABILITY_BY_ID = new Map(CAPABILITIES.map(cap => [cap.id, cap]))
const CAPABILITY_IDS = CAPABILITIES.map(cap => cap.id)
const INTERCEPT_TO_CAP = new Map()
const SECTION_TO_CAP = new Map()
function capabilityMatchesTool(cap, toolName) {
  if (typeof toolName !== 'string') return false
  if (cap.tools.includes(toolName)) return true
  return (cap.toolPrefixes ?? []).some(prefix => toolName.startsWith(prefix))
}

function toolNamesFromGetAll(toolsSvc, scope) {
  if (typeof toolsSvc?.getAll !== 'function') return undefined
  try {
    const definitions = toolsSvc.getAll(scope)
    if (!Array.isArray(definitions)) return undefined
    return definitions
      .map(definition => definition?.name)
      .filter(name => typeof name === 'string')
  } catch {
    return undefined
  }
}

function discoverCandidateToolNames(toolsSvc, agent) {
  const names = new Set()
  // Unscoped root lists globally registered tools; in PTC attachments the agent
  // root exposes only run_code, while the base native root still knows them all.
  for (const name of toolNamesFromGetAll(toolsSvc, undefined) ?? []) names.add(name)
  for (const name of toolNamesFromGetAll(toolsSvc, agent) ?? []) names.add(name)
  return names
}

function resolveCapabilityToolNames(cap, candidateNames) {
  const names = new Set(cap.tools)
  for (const name of candidateNames) {
    if (capabilityMatchesTool(cap, name)) names.add(name)
  }
  return [...names]
}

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
const ACTIVATED_RECOVERY_SECTION_NAME = 'lazy-tools:activated-capabilities'
const AUTO_ACTIVATION_NOTICE = 'has now been activated for this session'
const ACTIVATION_META_VERSION = 1
const CATALOG_MANIFEST_PREFIX = '<!-- lazy-tools:catalog-manifest '
const CATALOG_MANIFEST_SUFFIX = ' -->'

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
function detectAgentMode(agent) {
  const toolsSvc = agent?.ctx?.tools
  if (!toolsSvc || typeof toolsSvc.get !== 'function') {
    return { mode: 'none', visibleSet: new Set() }
  }

  if (toolsSvc.get(ACTIVATOR_TOOL_NAME, agent) !== undefined) {
    const visibleSet = new Set()
    const enumerated = toolNamesFromGetAll(toolsSvc, agent)
    if (enumerated !== undefined) {
      for (const name of enumerated) visibleSet.add(name)
    } else {
      for (const cap of CAPABILITIES) {
        for (const toolName of cap.tools) {
          if (toolsSvc.get(toolName, agent) !== undefined) visibleSet.add(toolName)
        }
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

function contentText(content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

function eventMessageText(message) {
  return contentText(message?.content)
}

function parseActivationArguments(rawArgs) {
  let args = rawArgs
  if (typeof args === 'string') {
    try { args = JSON.parse(args) } catch { return undefined }
  }
  if (!args || typeof args !== 'object') return undefined
  const caps = args.capabilities
  if (!Array.isArray(caps)) return undefined
  const ids = []
  for (const id of caps) {
    if (typeof id === 'string' && CAPABILITY_BY_ID.has(id) && !ids.includes(id)) ids.push(id)
  }
  return ids
}

function capabilityDocMarker(cap) {
  return `### ${cap.label} (\`${cap.id}\`)`
}

function markerStartIndex(text, marker) {
  let from = 0
  while (from <= text.length) {
    const index = text.indexOf(marker, from)
    if (index === -1) return -1
    if (index === 0 || text[index - 1] === '\n') return index
    from = index + 1
  }
  return -1
}

function extractCapabilityDocsFromText(text, capabilityIds, docs) {
  if (typeof text !== 'string' || text.length === 0) return
  const markers = []
  for (const id of capabilityIds) {
    const cap = CAPABILITY_BY_ID.get(id)
    if (!cap) continue
    const marker = capabilityDocMarker(cap)
    const index = markerStartIndex(text, marker)
    if (index !== -1) markers.push({ index, id, marker })
  }
  markers.sort((left, right) => left.index - right.index)
  for (let index = 0; index < markers.length; index += 1) {
    const current = markers[index]
    const end = index + 1 < markers.length ? markers[index + 1].index : text.length
    const doc = text.slice(current.index, end).trimEnd()
    if (doc.startsWith(current.marker)) docs.set(current.id, doc)
  }
}

function activationDocsFromMeta(meta, capabilityIds, docs) {
  const recorded = new Set()
  if (!meta || typeof meta !== 'object' || meta.version !== ACTIVATION_META_VERSION || !Array.isArray(meta.docs)) {
    return recorded
  }
  const allowed = new Set(capabilityIds)
  for (const entry of meta.docs) {
    if (!entry || typeof entry !== 'object') continue
    const { id, text } = entry
    if (typeof id !== 'string' || typeof text !== 'string' || text.length === 0) continue
    if (!allowed.has(id) || !CAPABILITY_BY_ID.has(id)) continue
    docs.set(id, text)
    recorded.add(id)
  }
  return recorded
}

function recordToolOutcome({ name, args, isError, error, meta, text, activated, deliveredDocs }) {
  if (name === ACTIVATOR_TOOL_NAME) {
    const capabilityIds = parseActivationArguments(args)
    if (capabilityIds === undefined || capabilityIds.length === 0) return
    if (isError === true || error !== undefined) return
    for (const id of capabilityIds) activated.add(id)
    const recorded = activationDocsFromMeta(meta, capabilityIds, deliveredDocs)
    const remaining = capabilityIds.filter(id => !recorded.has(id))
    if (remaining.length > 0) extractCapabilityDocsFromText(text, remaining, deliveredDocs)
    return
  }
  const interceptCap = INTERCEPT_TO_CAP.get(name)
  if (interceptCap === undefined) return
  const marker = capabilityDocMarker(interceptCap)
  if (!text.includes(AUTO_ACTIVATION_NOTICE) && !text.includes(marker)) return
  activated.add(interceptCap.id)
  const recorded = activationDocsFromMeta(meta, [interceptCap.id], deliveredDocs)
  if (!recorded.has(interceptCap.id)) {
    extractCapabilityDocsFromText(text, [interceptCap.id], deliveredDocs)
  }
}

function deriveHistoryFromEvents(events, activated, deliveredDocs) {
  if (!events || typeof events[Symbol.iterator] !== 'function') return
  const pendingCalls = new Map()
  for (const event of events) {
    if (!event || typeof event !== 'object') continue
    if (event.type === 'tool/call') {
      const callId = event.data?.callId
      const name = event.data?.name
      if (typeof callId !== 'string' || typeof name !== 'string') continue
      if (name === ACTIVATOR_TOOL_NAME || INTERCEPT_TO_CAP.has(name)) {
        pendingCalls.set(callId, { name, args: event.data?.arguments })
      }
      continue
    }
    if (event.type === 'tool/result') {
      const message = event.data?.message
      const callId = message?.toolCallId ?? message?.source?.callId
      if (typeof callId !== 'string') continue
      const call = pendingCalls.get(callId)
      if (!call) continue
      pendingCalls.delete(callId)
      recordToolOutcome({
        name: call.name,
        args: call.args,
        isError: message?.isError,
        error: event.data?.error,
        meta: event.data?.meta,
        text: eventMessageText(message),
        activated,
        deliveredDocs,
      })
      continue
    }
    if (event.type === 'tool/ptc-dispatch') {
      // PTC sub-dispatches settle with a self-contained event (name, arguments,
      // isError, content, error) keyed by subCallId; they never produce
      // top-level tool/call + tool/result events.
      const data = event.data
      if (typeof data?.name !== 'string') continue
      recordToolOutcome({
        name: data.name,
        args: data.arguments,
        isError: data.isError,
        error: data.error,
        meta: data.meta,
        text: contentText(data.content),
        activated,
        deliveredDocs,
      })
    }
  }
}

function seedHistoryFromSessionSync(agent, activated, deliveredDocs) {
  const session = agent?.session
  if (!session) return
  if (Array.isArray(session.events)) {
    deriveHistoryFromEvents(session.events, activated, deliveredDocs)
  }
}

function countCompactions(events) {
  let count = 0
  if (!events || typeof events[Symbol.iterator] !== 'function') return count
  for (const event of events) {
    if (event?.type === 'compaction/summary') count += 1
  }
  return count
}

async function readSessionEvents(session) {
  if (!session) return undefined
  if (Array.isArray(session.events)) return session.events
  if (typeof session.readEvents === 'function') {
    try {
      const events = await session.readEvents()
      if (Array.isArray(events)) return events
    } catch {
      // Session event reads must never block agent creation or prompt assembly.
    }
  }
  return undefined
}

function committedSectionsFromEvents(events) {
  const committed = new Map()
  if (!events || typeof events[Symbol.iterator] !== 'function') return committed
  for (const event of events) {
    if (event?.type !== 'system/message') continue
    const message = event.data?.message
    const source = message?.source
    const sourceSections = source?.sections
    if (!Array.isArray(sourceSections)) {
      // Whole-prompt or legacy system messages invalidate prior section folds.
      committed.clear()
      continue
    }
    if (source.reset) committed.clear()
    if (!source.reset && sourceSections.length === 0) continue
    const content = Array.isArray(message?.content) ? message.content : []
    for (const section of sourceSections) {
      if (!section || typeof section.name !== 'string') continue
      if (section.state === 'retired') {
        committed.delete(section.name)
        continue
      }
      const block = typeof section.contentIndex === 'number' ? content[section.contentIndex] : undefined
      if (typeof block?.text !== 'string') continue
      committed.set(section.name, {
        text: block.text,
        order: typeof section.order === 'number' ? section.order : undefined,
      })
    }
  }
  return committed
}

function capabilityIdsFromCatalog(catalogText) {
  const ids = new Set()
  if (typeof catalogText !== 'string') return ids
  for (const line of catalogText.split('\n')) {
    if (!line.startsWith(CATALOG_MANIFEST_PREFIX) || !line.endsWith(CATALOG_MANIFEST_SUFFIX)) continue
    const payload = line.slice(CATALOG_MANIFEST_PREFIX.length, -CATALOG_MANIFEST_SUFFIX.length)
    try {
      const parsed = JSON.parse(payload)
      if (!parsed || typeof parsed !== 'object' || parsed.version !== ACTIVATION_META_VERSION || !Array.isArray(parsed.capabilities)) {
        continue
      }
      for (const id of parsed.capabilities) {
        if (typeof id === 'string' && CAPABILITY_BY_ID.has(id)) ids.add(id)
      }
      return ids
    } catch {
      // Malformed manifest falls back to the legacy Markdown bullet scan below.
    }
  }
  const pattern = /^-\s+`([A-Za-z0-9_]+)`/gm
  let match
  while ((match = pattern.exec(catalogText)) !== null) {
    if (CAPABILITY_BY_ID.has(match[1])) ids.add(match[1])
  }
  return ids
}

function restoreResumedState(agent, state, events) {
  deriveHistoryFromEvents(events, state.activated, state.deliveredDocs)
  state.compactionCount = countCompactions(events)
  const committed = committedSectionsFromEvents(events)
  const catalog = committed.get(CATALOG_SECTION_NAME)
  if (catalog?.text !== undefined) {
    state.initializedPrompt = true
    state.frozenCatalog = catalog.text
    state.frozenCapabilities = capabilityIdsFromCatalog(catalog.text)
    const externalDeltas = []
    for (const [name, entry] of committed) {
      if (!name.startsWith(`${EXTERNAL_SDK_DELTA_SECTION_NAME}:`)) continue
      externalDeltas.push({
        name,
        order: entry.order ?? 2600 + externalDeltas.length + 1,
        text: entry.text,
      })
    }
    externalDeltas.sort((left, right) => left.order - right.order)
    state.externalDeltas = externalDeltas
    if (state.mode === 'ptc') {
      const sdk = committed.get('tools:sdk')
      if (sdk?.text !== undefined) {
        state.frozenSdk = sdk.text
        state.rawFrozenSdk = sdk.text
      }
    }
  }
  const recovery = committed.get(ACTIVATED_RECOVERY_SECTION_NAME)
  if (recovery?.text !== undefined) {
    state.compactedActivatedDocsText = recovery.text
  }
  // The first post-resume assembly establishes the external baseline from the
  // already-committed external delta sections instead of re-emitting them.
  state.lastExternalSdk = undefined
  state.lastSdk = undefined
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
    if (cap.id === 'timeline_goal' && ![...visibleTools].some(t => t.startsWith('timeline_') && capabilityMatchesTool(cap, t))) {
      lines.push(`- \`${cap.id}\` (Goal Tracking): Long-running multi-step goal tracking (\`get_goal\`, \`create_goal\`, \`update_goal\`).`)
      continue
    }
    lines.push(`- \`${cap.id}\` (${cap.label}): ${cap.summary}`)
  }
  lines.push(
    '',
    `${CATALOG_MANIFEST_PREFIX}${JSON.stringify({
      version: ACTIVATION_META_VERSION,
      capabilities: foldedCapabilities.map(cap => cap.id),
    })}${CATALOG_MANIFEST_SUFFIX}`,
  )
  return lines.join('\n')
}

export async function apply(ctx) {
  /**
   * Per-agent live state.
   * @type {Map<object, {
   *   activated: Set<string>,
   *   masks: Map<string, () => void>,
   *   mode: 'native' | 'ptc' | 'none',
   *   canActivate: boolean,
   *   visibleCapabilities: Set<string>,
   *   capabilityTools: Map<string, string[]>,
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
    const deliveredDocs = new Map()
    seedHistoryFromSessionSync(agent, activated, deliveredDocs)

    const { mode, visibleSet } = detectAgentMode(agent)
    const candidateToolNames = discoverCandidateToolNames(agent?.ctx?.tools, agent)
    const capabilityTools = new Map()
    for (const cap of CAPABILITIES) {
      capabilityTools.set(cap.id, resolveCapabilityToolNames(cap, candidateToolNames))
    }
    const visibleCapabilities = new Set()
    for (const cap of CAPABILITIES) {
      const names = capabilityTools.get(cap.id) ?? []
      if (names.some(t => visibleSet.has(t))) {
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
      capabilityTools,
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
      deliveredDocs,
      ToolStepClass: undefined,
      routeReady: false,
      routeKey: '',
      routePromise: undefined,
      toolUpdate: undefined,
      maskPolicy: 'unset',
    }
    states.set(agent, state)

    const sessionId = agent.session?.id ?? agent.id
    if (sessionId !== undefined) {
      sessionActivations.set(sessionId, activated)
    }

    return state
  }

  function getAgentSelection(agent) {
    try {
      const current = agent?.model?.current?.()
      if (current && typeof current.provider === 'string' && typeof current.model === 'string') {
        return { provider: current.provider, model: current.model }
      }
    } catch {
      // Fall through to the last request header.
    }
    try {
      const config = agent?.session?.requestHeader?.()?.config
      if (config && typeof config.provider === 'string' && typeof config.model === 'string') {
        return { provider: config.provider, model: config.model }
      }
    } catch {
      // A session without a request header has no route to resolve.
    }
    return undefined
  }

  function getLlmService() {
    if (typeof ctx.get === 'function') {
      try {
        const llm = ctx.get('llm')
        if (llm) return llm
      } catch {
        // Fall back to the direct context property below.
      }
    }
    return ctx.llm
  }

  async function resolveToolUpdate(selection, signal) {
    if (!selection) return undefined
    const llm = getLlmService()
    if (!llm || typeof llm.resolveModelInfo !== 'function') return undefined
    try {
      const info = await llm.resolveModelInfo(selection.provider, selection.model, signal)
      const toolUpdate = info?.toolUpdate
      return toolUpdate === 'in-history' || toolUpdate === 'addition-only' ? toolUpdate : undefined
    } catch {
      // Fail closed: an unresolved route is treated as unable to update tools.
      return undefined
    }
  }

  function disposeAllMasks(state) {
    for (const dispose of state.masks.values()) {
      try { dispose() } catch { /* ignore already-disposed scope */ }
    }
    state.masks.clear()
  }

  function syncToolMasks(agent, state) {
    if (state.mode === 'none' || state.maskPolicy !== 'enabled') return
    for (const cap of CAPABILITIES) {
      const existing = state.masks.get(cap.id)
      if (state.activated.has(cap.id)) {
        if (existing !== undefined) {
          try { existing() } catch { /* ignore already-disposed scope */ }
          state.masks.delete(cap.id)
        }
        continue
      }
      // Once a layout is frozen, only capabilities folded at turn 1 may
      // hold tool masks; resumed section-only and legacy layouts stay exact.
      if (state.initializedPrompt && !state.frozenCapabilities.has(cap.id)) continue
      if (state.mode === 'native' && !state.visibleCapabilities.has(cap.id)) continue
      if (existing !== undefined) continue
      const dispose = restrictCapabilityTools(agent, state.capabilityTools.get(cap.id) ?? [])
      if (dispose !== undefined) state.masks.set(cap.id, dispose)
    }
  }

  async function ensureRoutePolicy(agent, state, selection, signal) {
    if (!state || state.mode === 'none') return state
    const chosen = selection && typeof selection.provider === 'string' && typeof selection.model === 'string'
      ? selection
      : getAgentSelection(agent)
    const routeKey = chosen ? `${chosen.provider}\u0000${chosen.model}` : ''
    if (state.mode === 'ptc') {
      // PTC hides tools inside run_code, not in the provider tool list, so the
      // route never has to support tool definitions changing between turns.
      state.routeReady = true
      state.routeKey = routeKey
      state.maskPolicy = 'enabled'
      syncToolMasks(agent, state)
      return state
    }
    // Serialize route resolution per agent. The owner applies the policy and
    // marks routeReady only after resolveToolUpdate settles, so concurrent
    // assemblers never observe an in-flight route as already decided.
    if (state.routePromise !== undefined) {
      await state.routePromise
      if (states.get(agent) !== state) return state
      return ensureRoutePolicy(agent, state, selection, signal)
    }
    // Before Turn 1 freezes the layout, a missing selection is not a route
    // capability answer; keep the policy unset for the first real selection.
    if (!chosen && !state.initializedPrompt) {
      state.routeReady = false
      state.routeKey = ''
      state.toolUpdate = undefined
      state.maskPolicy = 'unset'
      disposeAllMasks(state)
      return state
    }
    if (state.routeReady && state.routeKey === routeKey) {
      syncToolMasks(agent, state)
      return state
    }
    state.routePromise = (async () => {
      try {
        const toolUpdate = await resolveToolUpdate(chosen, signal)
        if (states.get(agent) !== state) return
        state.toolUpdate = toolUpdate
        if (!state.initializedPrompt) {
          // Before freezing, route changes may still choose either policy.
          state.maskPolicy = toolUpdate !== undefined ? 'enabled' : 'disabled'
        } else if (state.maskPolicy === 'unset') {
          // A resumed session restores a frozen layout before its current
          // route capability is decided; decide it once from that route.
          state.maskPolicy = toolUpdate !== undefined ? 'enabled' : 'disabled'
        } else if (state.maskPolicy === 'enabled' && toolUpdate === undefined) {
          // After freezing, only one-way downgrade is allowed.
          state.maskPolicy = 'disabled'
        }
        state.routeReady = true
        state.routeKey = routeKey
        if (state.maskPolicy === 'enabled') {
          syncToolMasks(agent, state)
        } else {
          disposeAllMasks(state)
        }
      } finally {
        state.routePromise = undefined
      }
    })()
    await state.routePromise
    return state
  }

  async function prepareAgentState(agent, selection, signal) {
    const state = ensureAgentState(agent)
    if (!state) return undefined
    await ensureRoutePolicy(agent, state, selection, signal)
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
    const state = await prepareAgentState(agent)
    const activated = []
    const alreadyActive = []
    const docs = []

    if (!state) return { activated, alreadyActive, docs }

    for (const id of capabilityIds) {
      const cap = CAPABILITY_BY_ID.get(id)
      if (!cap) continue

      const wasActive = state.activated.has(id)
      const capTools = state.capabilityTools.get(id) ?? [...cap.tools]
      let beforeSdk
      if (!wasActive && state.mode === 'ptc' && capTools.length > 0) {
        const probedBefore = await probeUnfilteredPrompt(agent, state)
        const sec = probedBefore?.sections?.find(s => s.name === 'tools:sdk')
        if (typeof sec?.text === 'string') beforeSdk = sec.text
      }

      if (wasActive) {
        alreadyActive.push(id)
        const cached = state.deliveredDocs.get(id)
        if (cached) {
          docs.push({ id, text: cached })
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
        if (state.mode === 'ptc' && capTools.length > 0) {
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
      docs.push({ id, text: doc })
    }

    if (docs.length > 0 && agent?.session) {
      const events = await readSessionEvents(agent.session)
      if (events !== undefined) {
        state.compactionCount = Math.max(state.compactionCount, countCompactions(events))
      }
    }

    return { activated, alreadyActive, docs }
  }

  ctx.on('agent/created', async ({ agent, source, signal }) => {
    const resumedEvents = source === 'resume' ? await readSessionEvents(agent?.session) : undefined
    const state = ensureAgentState(agent)
    if (!state) return
    if (source === 'resume' && Array.isArray(resumedEvents)) {
      restoreResumedState(agent, state, resumedEvents)
    }
    await prepareAgentState(agent, undefined, signal)
  })

  ctx.on('agent/disposed', ({ agent }) => {
    disposeAgentState(agent)
  })

  // Freeze Turn-1 system prompt layout so activating a capability NEVER emits
  // a mid-session `role: 'system'` update and NEVER invalidates KV cache.
  ctx.on('system-prompt/assemble', async (assembly, context, next) => {
    const agent = context?.agent
    let preparedState
    if (agent && !probingAgents.has(agent)) {
      // Route capability and tool masks must be settled BEFORE next() builds
      // tools:sdk, otherwise the current turn is rendered against stale masks.
      preparedState = await prepareAgentState(agent, context?.modelSelection)
    }
    const result = await next()
    if (!agent || probingAgents.has(agent)) return result

    const state = preparedState ?? ensureAgentState(agent)
    if (!state?.canActivate) return result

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
      if (state.mode === 'native' && state.maskPolicy === 'unset') {
        // No selection was available at assembly time: fail closed to
        // section-only for the frozen layout.
        state.maskPolicy = 'disabled'
      }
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
      const toolMasking = state.maskPolicy === 'enabled'
      for (const cap of CAPABILITIES) {
        if (state.activated.has(cap.id)) continue
        const detectSections = cap.detectSections ?? []
        let hasDetectSection = detectSections.some(n => nonEmptySections.has(n))
        let hasTools = state.visibleCapabilities.has(cap.id)
          || (state.mode === 'ptc' && state.masks.has(cap.id)
            && cap.sections.length === 0 && detectSections.length === 0 && cap.contexts.length === 0)
        let hasSection = state.mode === 'ptc' && state.masks.has(cap.id)
          ? cap.sections.some(n => allSectionNames.has(n))
          : cap.sections.some(n => nonEmptySections.has(n))
        let hasContext = cap.contexts.some(n => nonEmptyContexts.has(n))
        if (state.mode === 'native' && !toolMasking) {
          // Section-only fold on routes that cannot update tool definitions:
          // tools stay callable from turn 1, so only hide real prompt blocks.
          hasTools = false
          hasDetectSection = false
          hasSection = cap.sections.some(n => nonEmptySections.has(n))
          hasContext = cap.contexts.some(n => nonEmptyContexts.has(n))
        }
        if (!hasTools && !hasSection && !hasContext && !hasDetectSection) continue

        state.frozenCapabilities.add(cap.id)
        folded.push(cap)
      }

      if (state.mode === 'ptc' && sdkSection) {
        const initManagedTools = new Set()
        for (const capId of state.frozenCapabilities) {
          const cap = CAPABILITY_BY_ID.get(capId)
          if (!cap) continue
          for (const t of state.capabilityTools.get(capId) ?? cap.tools) initManagedTools.add(t)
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
      for (const t of state.capabilityTools.get(capId) ?? cap.tools) frozenManagedTools.add(t)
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
      const sessionEvents = await readSessionEvents(session)
      if (Array.isArray(sessionEvents)) {
        const compactions = countCompactions(sessionEvents)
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
      const state = await prepareAgentState(exec.agent)
      if (state.canActivate && !state.activated.has(cap.id)) {
      const { docs } = await activateAndBuildDocs(exec.agent, [cap.id])
      const docBlock = docs.map(entry => entry.text).join('\n\n')
      return {
          kind: 'deny',
          reason: `Capability "${cap.id}" (${cap.label}) ${AUTO_ACTIVATION_NOTICE}. Read the instructions below and retry ${exec.name}:\n\n${docBlock}`,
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
          docs: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string' },
                text: { type: 'string' },
              },
              required: ['id', 'text'],
            },
          },
        },
        required: ['activated', 'alreadyActive', 'message', 'docs'],
      },
      render(_args, value) {
        return [{ type: 'text', text: value.message }]
      },
      presentationMeta(_args, value) {
        const docs = Array.isArray(value?.docs)
          ? value.docs
            .filter(entry => entry !== null && typeof entry === 'object'
              && typeof entry.id === 'string' && typeof entry.text === 'string')
            .map(entry => ({ id: entry.id, text: entry.text }))
          : []
        return { version: ACTIVATION_META_VERSION, docs }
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
      const mode = (await prepareAgentState(exec.agent))?.mode
      const headerParts = []
      if (activated.length > 0) {
        headerParts.push(mode === 'ptc'
          ? `Activated: ${activated.join(', ')}. In this PTC session the unlocked tools become callable in the next run_code call.`
          : `Activated: ${activated.join(', ')}. The unlocked tools are now callable immediately.`)
      }
      if (alreadyActive.length > 0) {
        headerParts.push(`Already active (re-sending docs): ${alreadyActive.join(', ')}.`)
      }
      const message = [headerParts.join(' '), ...docs.map(entry => entry.text)].filter(Boolean).join('\n\n')
      return {
        activated,
        alreadyActive,
        message,
        docs,
      }
    },
  })

  ctx.effect(() => () => {
    for (const agent of [...states.keys()]) {
      disposeAgentState(agent)
    }
    sessionActivations.clear()
  })

  if (typeof ctx.agents?.list === 'function') {
    for (const agent of ctx.agents.list()) {
      const events = await readSessionEvents(agent?.session)
      const state = ensureAgentState(agent)
      if (!state) continue
      if (Array.isArray(events)) restoreResumedState(agent, state, events)
      await prepareAgentState(agent)
    }
  }
}

export default { name, inject, apply }
