// Deterministic, SDK-free budgeted surface analyzer & high/low watermark fold planner
// for owner-private managed main Sessions (see docs/context-budgeting.md).

export const CONTEXT_BUDGET_DEFAULTS = Object.freeze({
  mode: 'off', // 'off' | 'shadow' | 'active'
  highTokens: 120000,
  lowTokens: 80000,
  highTurns: 36,
  lowTurns: 20,
  keepRecentFullTurns: 2,
  minSavedTokens: 4000,
  missHitRatio: 50,
  maxFoldedAssistantChars: 1200,
  maxDecisionChars: 400,
  maxToolSummaryChars: 600,
  maxSpillToolResultChars: 0,
})

const VALID_MODES = new Set(['off', 'shadow', 'active'])

export function normalizeContextBudgetConfig(input = {}) {
  const src = input && typeof input === 'object' ? input : {}
  const mode = typeof src.mode === 'string' && VALID_MODES.has(src.mode) ? src.mode : CONTEXT_BUDGET_DEFAULTS.mode
  const posInt = (value, fallback, min = 1) =>
    Number.isSafeInteger(value) && value >= min ? value : fallback
  const nonNegInt = (value, fallback) =>
    Number.isSafeInteger(value) && value >= 0 ? value : fallback
  const highTokens = posInt(src.highTokens, CONTEXT_BUDGET_DEFAULTS.highTokens, 100)
  const lowTokens = Math.min(highTokens, posInt(src.lowTokens, CONTEXT_BUDGET_DEFAULTS.lowTokens, 50))
  const highTurns = posInt(src.highTurns, CONTEXT_BUDGET_DEFAULTS.highTurns, 1)
  const lowTurns = Math.min(highTurns, nonNegInt(src.lowTurns, CONTEXT_BUDGET_DEFAULTS.lowTurns))
  const keepRecentFullTurns = nonNegInt(src.keepRecentFullTurns, CONTEXT_BUDGET_DEFAULTS.keepRecentFullTurns)
  const minSavedTokens = nonNegInt(src.minSavedTokens, CONTEXT_BUDGET_DEFAULTS.minSavedTokens)
  const missHitRatio = posInt(src.missHitRatio, CONTEXT_BUDGET_DEFAULTS.missHitRatio, 1)
  const maxFoldedAssistantChars = posInt(src.maxFoldedAssistantChars, CONTEXT_BUDGET_DEFAULTS.maxFoldedAssistantChars, 100)
  const maxDecisionChars = posInt(src.maxDecisionChars, CONTEXT_BUDGET_DEFAULTS.maxDecisionChars, 80)
  const maxToolSummaryChars = posInt(src.maxToolSummaryChars, CONTEXT_BUDGET_DEFAULTS.maxToolSummaryChars, 80)
  const maxSpillToolResultChars = nonNegInt(src.maxSpillToolResultChars, CONTEXT_BUDGET_DEFAULTS.maxSpillToolResultChars)
  return Object.freeze({
    mode,
    highTokens,
    lowTokens,
    highTurns,
    lowTurns,
    keepRecentFullTurns,
    minSavedTokens,
    missHitRatio,
    maxFoldedAssistantChars,
    maxDecisionChars,
    maxToolSummaryChars,
    maxSpillToolResultChars,
  })
}

export function isFoldedTurnEvent(event) {
  return Boolean(event?.type === 'user/message'
    && event.data?.source?.kind === 'runtime-context'
    && (event.data.source.form === 'mbot-folded-turn'
      || event.data.source.form === 'mbot-dream-folded'
      || event.data.source.form === 'mbot-overflow-rollup'))
}

export function isRollupEvent(event) {
  return Boolean(event?.type === 'user/message'
    && event.data?.source?.kind === 'runtime-context'
    && (event.data.source.form === 'mbot-dream-folded' || event.data.source.form === 'mbot-overflow-rollup'))
}

export function isTaskStateEvent(event) {
  return Boolean(event?.type === 'user/message'
    && event.data?.source?.kind === 'runtime-context'
    && event.data.source.form === 'mbot-task-state')
}

export function isRuntimeSnapshotEvent(event) {
  return Boolean(event?.type === 'user/message'
    && event.data?.source?.kind === 'runtime-context'
    && event.data.source.form === 'snapshot')
}

export function isCompactCheckpointEvent(event) {
  return Boolean(event?.type === 'user/message' && event.data?.source?.kind === 'compact-checkpoint')
}

/** Deterministic token approximation: CJK ~1.2 chars/token, ASCII ~3.6 chars/token. */
export function estimateTextTokens(text) {
  const str = typeof text === 'string' ? text : JSON.stringify(text ?? '')
  if (!str) return 0
  let cjk = 0
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i)
    if (code >= 0x2e80 && code <= 0x9fff || code >= 0xf900 && code <= 0xfaff || code >= 0xff00 && code <= 0xffef) cjk++
  }
  const nonCjk = str.length - cjk
  return Math.max(1, Math.ceil(cjk / 1.2 + nonCjk / 3.6))
}

function messageOf(event) {
  if (!event || typeof event !== 'object') return null
  if (event.type === 'user/message') return event.data
  if (['system/message', 'developer/message', 'assistant/message', 'tool/result'].includes(event.type)) {
    return event.data?.message ?? null
  }
  return null
}

export function estimateEventSubTokens(event, estimateMessage) {
  const counts = { system: 0, reasoning: 0, toolCall: 0, toolResult: 0, user: 0, assistantText: 0, other: 0 }
  const msg = messageOf(event)
  if (!msg) return counts
  const blocks = Array.isArray(msg.content) ? msg.content : []
  if (event.type === 'system/message' || event.type === 'developer/message') {
    counts.system = typeof estimateMessage === 'function' ? estimateMessage(msg) : estimateTextTokens(blocks.map(b => b.text ?? '').join('\n'))
    return counts
  }
  if (event.type === 'tool/result') {
    counts.toolResult = typeof estimateMessage === 'function'
      ? estimateMessage(msg)
      : estimateTextTokens(blocks.map(b => (b.type === 'text' ? b.text : JSON.stringify(b))).join('\n')) + 8
    return counts
  }
  if (event.type === 'assistant/message') {
    for (const block of blocks) {
      if (block.type === 'reasoning') counts.reasoning += estimateTextTokens(block.text)
      else if (block.type === 'tool-call') counts.toolCall += estimateTextTokens(`${block.name ?? ''}:${block.arguments ?? ''}`) + 8
      else if (block.type === 'text') counts.assistantText += estimateTextTokens(block.text)
      else counts.other += estimateTextTokens(JSON.stringify(block))
    }
    return counts
  }
  if (event.type === 'user/message') {
    const text = blocks.map(b => (b.type === 'text' ? b.text : JSON.stringify(b))).join('\n')
    const tokens = typeof estimateMessage === 'function' ? estimateMessage(msg) : estimateTextTokens(text) + 4
    if (event.data?.source?.kind === 'runtime-context' || event.data?.source?.kind === 'compact-checkpoint') {
      counts.other = tokens
    } else {
      counts.user = tokens
    }
    return counts
  }
  return counts
}

function sumSubTokens(counts) {
  return counts.system + counts.reasoning + counts.toolCall + counts.toolResult + counts.user + counts.assistantText + counts.other
}

function addSubTokens(target, delta) {
  for (const key of Object.keys(target)) target[key] += delta[key]
}

function truncateText(text, maxChars) {
  const cleaned = String(text ?? '').trim()
  if (cleaned.length <= maxChars) return cleaned
  return `${cleaned.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`
}

function summarizeToolArg(name, rawArgs) {
  if (!rawArgs) return ''
  let parsed
  try { parsed = typeof rawArgs === 'string' ? JSON.parse(rawArgs) : rawArgs } catch { return truncateText(String(rawArgs), 60) }
  if (!parsed || typeof parsed !== 'object') return ''
  if (name === 'botctl') {
    const parts = [parsed.action, parsed.task_id ?? parsed.id, parsed.state, parsed.bot].filter(Boolean)
    return parts.join(' ')
  }
  if (name === 'bash') return truncateText(String(parsed.command ?? '').replace(/\s+/gu, ' '), 60)
  for (const key of ['file_path', 'path', 'pattern', 'query', 'url', 'id', 'title']) {
    if (typeof parsed[key] === 'string' && parsed[key].trim()) return truncateText(parsed[key].trim(), 60)
  }
  return ''
}

const DECISION_LINE_RE = /(?:^|\s)(?:decision\s*:|结论\s*[:：]|决定\s*[:：]|采用|改用|选择|原因\s*[:：]|根因\s*[:：]|方案\s*[:：]|because\b|decided\b|chose\b|root cause\b|instead of\b|fix\s*:)/iu

export function extractDecisions(spanEvents, maxChars = CONTEXT_BUDGET_DEFAULTS.maxDecisionChars) {
  const candidates = []
  const seen = new Set()
  const push = (line, seq) => {
    const clean = line.replace(/^[-*>\s#]+/u, '').replace(/\s+/gu, ' ').trim()
    if (!clean || clean.length < 4) return
    const key = clean.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    candidates.push(`${clean} [seq ${seq}]`)
  }
  // Prefer explicit decision/rationale lines in assistant text, then in reasoning blocks.
  for (const pass of ['text', 'reasoning']) {
    for (const event of spanEvents) {
      if (event.type !== 'assistant/message') continue
      for (const block of event.data?.message?.content ?? []) {
        if (block.type !== pass || typeof block.text !== 'string') continue
        for (const line of block.text.split(/\r?\n/u)) {
          if (DECISION_LINE_RE.test(line)) push(line, event.seq)
          if (candidates.length >= 3) break
        }
        if (candidates.length >= 3) break
      }
      if (candidates.length >= 3) break
    }
    if (candidates.length >= 2) break
  }
  if (!candidates.length) {
    // Fallback to the concise concluding sentence of the final assistant text block.
    for (let i = spanEvents.length - 1; i >= 0; i--) {
      const event = spanEvents[i]
      if (event.type !== 'assistant/message') continue
      const text = (event.data?.message?.content ?? [])
        .filter(block => block.type === 'text' && typeof block.text === 'string')
        .map(block => block.text.trim())
        .filter(Boolean)
        .join(' ')
      if (text) {
        const firstLine = text.split(/\r?\n/u).map(s => s.trim()).find(Boolean) ?? text
        push(truncateText(firstLine, Math.min(180, maxChars)), event.seq)
        break
      }
    }
  }
  if (!candidates.length && spanEvents.length) {
    return `Completed turn actions without explicit text rationale [seq ${spanEvents[0].seq}..${spanEvents.at(-1).seq}]`
  }
  return truncateText(candidates.join(' | '), maxChars)
}

export function formatFoldedTurn({
  turn,
  spanEvents,
  maxAssistantChars = CONTEXT_BUDGET_DEFAULTS.maxFoldedAssistantChars,
  maxDecisionChars = CONTEXT_BUDGET_DEFAULTS.maxDecisionChars,
  maxToolSummaryChars = CONTEXT_BUDGET_DEFAULTS.maxToolSummaryChars,
  spilledArtifacts = new Map(),
}) {
  const startSeq = spanEvents[0].seq
  const endSeq = spanEvents.at(-1).seq
  const resultsByCallId = new Map()
  for (const event of spanEvents) {
    if (event.type === 'tool/result' && event.data?.message?.toolCallId) {
      resultsByCallId.set(event.data.message.toolCallId, event)
    }
  }
  const toolEntries = []
  for (const event of spanEvents) {
    if (event.type !== 'assistant/message') continue
    for (const block of event.data?.message?.content ?? []) {
      if (block.type !== 'tool-call') continue
      const resEvent = resultsByCallId.get(block.id)
      const outcome = resEvent?.data?.message?.isError ? 'err' : 'ok'
      const arg = summarizeToolArg(block.name, block.arguments)
      const artifact = resEvent ? spilledArtifacts.get(resEvent.seq) : undefined
      const seqNote = resEvent ? `seq ${event.seq}->${resEvent.seq}` : `seq ${event.seq}`
      const artifactNote = artifact ? ` artifact=${artifact}` : ''
      toolEntries.push(`${block.name}${arg ? `(${arg})` : ''}:${outcome}[${seqNote}${artifactNote}]`)
    }
  }
  // Collect the final assistant text (excluding reasoning and tool calls).
  let finalText = ''
  for (let i = spanEvents.length - 1; i >= 0; i--) {
    const event = spanEvents[i]
    if (event.type !== 'assistant/message') continue
    const texts = (event.data?.message?.content ?? [])
      .filter(block => block.type === 'text' && typeof block.text === 'string' && block.text.trim())
      .map(block => block.text.trim())
    if (texts.length) {
      finalText = texts.join('\n')
      break
    }
  }
  const decision = extractDecisions(spanEvents, maxDecisionChars)
  const lines = [
    `[MBOT FOLDED TURN #${turn} | seq ${startSeq}..${endSeq} | raw via session_event_read]`,
  ]
  if (toolEntries.length) lines.push(`tools: ${truncateText(toolEntries.join('; '), maxToolSummaryChars)}`)
  lines.push(`decision: ${decision}`)
  if (finalText) lines.push(`assistant: ${truncateText(finalText, maxAssistantChars)}`)
  return lines.join('\n')
}

function buildTurnBoundaries(rawEvents = []) {
  const seqToTurn = new Map()
  const closedTurns = new Set()
  const turnRanges = new Map()
  const stepsByTurn = new Map()
  const recordStep = (t, stepKey) => {
    if (t === null) return
    let set = stepsByTurn.get(t)
    if (!set) { set = new Set(); stepsByTurn.set(t, set) }
    set.add(stepKey)
  }
  let activeTurn = null
  let recentCacheReadTokens = 0
  let recentCacheWriteTokens = 0
  let recentInputTokens = 0
  const recordUsage = usage => {
    if (!usage || typeof usage !== 'object') return
    if (typeof usage.cacheReadTokens === 'number') recentCacheReadTokens += usage.cacheReadTokens
    if (typeof usage.cacheWriteTokens === 'number') recentCacheWriteTokens += usage.cacheWriteTokens
    if (typeof usage.inputTokens === 'number') recentInputTokens += usage.inputTokens
  }
  for (const event of rawEvents) {
    if (!event || typeof event !== 'object') continue
    if (event.type === 'turn/start' && Number.isSafeInteger(event.data?.turn)) {
      activeTurn = event.data.turn
      turnRanges.set(activeTurn, { startSeq: event.seq, endSeq: null })
    }
    if (activeTurn !== null && Number.isSafeInteger(event.seq)) {
      seqToTurn.set(event.seq, activeTurn)
    }
    // Real DSH SDK records LLM usage on `assistant/message` (and billed `assistant/attempt`);
    // also honor `step/end.data.usage` for synthetic fixtures.
    if (event.type === 'assistant/message' || event.type === 'assistant/attempt') {
      const t = Number.isSafeInteger(event.data?.turn) ? event.data.turn : activeTurn
      if (event.type === 'assistant/message') {
        recordStep(t, Number.isSafeInteger(event.data?.step) ? event.data.step : `seq:${event.seq}`)
      }
      recordUsage(event.data?.usage)
    } else if (event.type === 'step/end') {
      const t = Number.isSafeInteger(event.data?.turn) ? event.data.turn : activeTurn
      recordStep(t, Number.isSafeInteger(event.data?.step) ? event.data.step : `seq:${event.seq}`)
      recordUsage(event.data?.usage)
    }
    if (event.type === 'turn/end' && Number.isSafeInteger(event.data?.turn)) {
      closedTurns.add(event.data.turn)
      const range = turnRanges.get(event.data.turn)
      if (range) range.endSeq = event.seq
      if (activeTurn === event.data.turn) activeTurn = null
    }
  }
  const stepCounts = [...stepsByTurn.values()].map(s => s.size).filter(n => n > 0)
  const avgStepsPerTurn = stepCounts.length
    ? Number((stepCounts.reduce((a, b) => a + b, 0) / stepCounts.length).toFixed(2))
    : 3
  return { seqToTurn, closedTurns, turnRanges, recentCacheReadTokens, recentCacheWriteTokens, recentInputTokens, avgStepsPerTurn }
}

/** Verify every tool-call inside a candidate span has its matching tool/result inside the same span and vice versa. */
function isSelfContainedToolSpan(spanEvents) {
  const callIds = new Set()
  const resultIds = new Set()
  for (const event of spanEvents) {
    if (event.type === 'assistant/message') {
      for (const block of event.data?.message?.content ?? []) {
        if (block.type === 'tool-call') {
          if (typeof block.id !== 'string' || !block.id || callIds.has(block.id)) return false
          if (block.name === 'ask_user_question' && !spanEvents.some(e => e.type === 'tool/result' && e.data?.message?.toolCallId === block.id)) return false
          callIds.add(block.id)
        }
      }
    } else if (event.type === 'tool/result') {
      const id = event.data?.message?.toolCallId
      if (typeof id !== 'string' || !id || resultIds.has(id)) return false
      resultIds.add(id)
    }
  }
  if (callIds.size !== resultIds.size) return false
  for (const id of callIds) if (!resultIds.has(id)) return false
  return true
}

function eventTurn(event, seqToTurn) {
  if (isFoldedTurnEvent(event)) {
    if (Number.isSafeInteger(event.data?.source?.turn)) return event.data.source.turn
    if (Array.isArray(event.data?.source?.turns) && Number.isSafeInteger(event.data.source.turns[0])) return event.data.source.turns[0]
  }
  if (Number.isSafeInteger(event.data?.turn)) return event.data.turn
  if (seqToTurn.has(event.seq)) return seqToTurn.get(event.seq)
  if (Array.isArray(event.sourceEventSeqs) && event.sourceEventSeqs.length) {
    for (const seq of event.sourceEventSeqs) {
      if (seqToTurn.has(seq)) return seqToTurn.get(seq)
    }
  }
  return null
}

function eventEndTurn(event, turn) {
  const end = isRollupEvent(event) ? event.data?.source?.turns?.[1] : turn
  return Number.isSafeInteger(end) && end >= turn ? end : turn
}

/**
 * Analyze the current model-visible surface into 5 budget buckets + detailed sub-breakdown.
 */
export function analyzeSurfaceBudget({
  surfaceEvents = [],
  rawEvents = [],
  currentTurn = null,
  config: rawConfig = {},
  openTurns = [],
  dreamConsumedTurns,
  dreamedBeforeSeq = -1,
  estimateMessage,
} = {}) {
  const config = normalizeContextBudgetConfig(rawConfig)
  const pinnedTurns = new Set(Array.isArray(openTurns) ? openTurns.filter(Number.isSafeInteger) : [])
  const dreamTurns = new Set(dreamConsumedTurns instanceof Set ? dreamConsumedTurns : Array.isArray(dreamConsumedTurns) ? dreamConsumedTurns.filter(Number.isSafeInteger) : [])
  // An explicit (even empty) exact set is authoritative; the legacy seq cutoff
  // is only a fallback for callers that have not supplied one.
  const hasExactDreamTurns = dreamConsumedTurns instanceof Set || Array.isArray(dreamConsumedTurns)
  const isDreamConsumed = (turn, endTurn, maxSourceSeq) => {
    if (!hasExactDreamTurns) return Number.isSafeInteger(dreamedBeforeSeq) && dreamedBeforeSeq >= 0 && maxSourceSeq <= dreamedBeforeSeq
    for (let t = turn; t <= endTurn; t++) if (!dreamTurns.has(t)) return false
    return true
  }
  const { seqToTurn, closedTurns, recentCacheReadTokens, recentCacheWriteTokens, recentInputTokens, avgStepsPerTurn } = buildTurnBoundaries(rawEvents)

  const breakdown = { system: 0, reasoning: 0, toolCall: 0, toolResult: 0, user: 0, assistantText: 0, other: 0 }
  const nodeTokens = new Map()
  const turnMap = new Map()

  for (let idx = 0; idx < surfaceEvents.length; idx++) {
    const event = surfaceEvents[idx]
    const sub = estimateEventSubTokens(event, estimateMessage)
    const total = sumSubTokens(sub)
    nodeTokens.set(event.seq, total)
    addSubTokens(breakdown, sub)
    if (idx === 0 && event.type === 'system/message') continue
    if (isTaskStateEvent(event) || isRuntimeSnapshotEvent(event) || isCompactCheckpointEvent(event)) continue
    const turn = eventTurn(event, seqToTurn)
    if (turn === null) continue
    let entry = turnMap.get(turn)
    if (!entry) {
      entry = {
        turn,
        endTurn: turn,
        closed: closedTurns.has(turn) && (currentTurn === null || turn < currentTurn),
        pinned: pinnedTurns.has(turn),
        events: [],
        userEvents: [],
        assistantToolEvents: [],
        alreadyFolded: false,
        tokens: 0,
        subTokens: { system: 0, reasoning: 0, toolCall: 0, toolResult: 0, user: 0, assistantText: 0, other: 0 },
      }
      turnMap.set(turn, entry)
    }
    entry.events.push(event)
    entry.endTurn = Math.max(entry.endTurn, eventEndTurn(event, turn))
    entry.closed &&= closedTurns.has(entry.endTurn) && (currentTurn === null || entry.endTurn < currentTurn)
    entry.pinned ||= [...pinnedTurns].some(t => t >= entry.turn && t <= entry.endTurn)
    entry.tokens += total
    addSubTokens(entry.subTokens, sub)
    if (isFoldedTurnEvent(event)) {
      entry.alreadyFolded = true
    } else if (event.type === 'user/message') {
      entry.userEvents.push(event)
    } else if (event.type === 'assistant/message' || event.type === 'tool/result') {
      entry.assistantToolEvents.push(event)
    }
  }

  const orderedTurns = [...turnMap.values()].sort((a, b) => a.turn - b.turn)
  const closedList = orderedTurns.filter(t => t.closed)
  const rawClosedTurns = [...closedTurns].filter(t => currentTurn === null || t < currentTurn).sort((a, b) => a - b)
  const recentFullCutoff = config.keepRecentFullTurns === 0
    ? Infinity
    : rawClosedTurns.length > config.keepRecentFullTurns
      ? rawClosedTurns[rawClosedTurns.length - config.keepRecentFullTurns]
      : (rawClosedTurns[0] ?? Infinity)
  const recentFullTurns = new Set(orderedTurns.filter(t => !t.closed || t.turn >= recentFullCutoff).map(t => t.turn))

  // Compute exact 5 buckets across every surface event without double counting.
  const buckets = { cards: 0, taskState: 0, recentFull: 0, recentQa: 0, folded: 0 }
  for (let idx = 0; idx < surfaceEvents.length; idx++) {
    const event = surfaceEvents[idx]
    const tokens = nodeTokens.get(event.seq) ?? 0
    if (idx === 0 && event.type === 'system/message') {
      buckets.cards += tokens
      continue
    }
    if (isTaskStateEvent(event) || isRuntimeSnapshotEvent(event)) {
      buckets.taskState += tokens
      continue
    }
    if (isFoldedTurnEvent(event) || isCompactCheckpointEvent(event)) {
      buckets.folded += tokens
      continue
    }
    const turn = eventTurn(event, seqToTurn)
    if (turn === null || recentFullTurns.has(turn)) {
      buckets.recentFull += tokens
    } else {
      buckets.recentQa += tokens
    }
  }

  const totalTokens = buckets.cards + buckets.taskState + buckets.recentFull + buckets.recentQa + buckets.folded

  // Identify foldable closed turns: closed, not pinned, outside recentFull, not already folded,
  // with a non-empty contiguous self-contained assistant+tool span on surface.
  const surfaceIndex = new Map(surfaceEvents.map((event, idx) => [event.seq, idx]))
  const eligible = []
  const rollupEligible = []
  for (const entry of closedList) {
    if (entry.endTurn >= recentFullCutoff) continue
    if (entry.pinned) continue
    if (entry.alreadyFolded) {
      // Existing rollups must remain eligible so repeated maintenance can bound
      // the surface. Never absorb unrelated user/context nodes inside the span.
      const indices = entry.events.map(e => surfaceIndex.get(e.seq)).filter(i => i !== undefined).sort((a, b) => a - b)
      if (indices.length) {
        const firstIdx = indices[0], lastIdx = indices.at(-1)
        const span = surfaceEvents.slice(firstIdx, lastIdx + 1)
        if (span.every(e => e.type === 'user/message' && entry.events.includes(e)
          && (isFoldedTurnEvent(e) || e.data?.source?.kind !== 'runtime-context'))) {
          const spanTokens = span.reduce((sum, e) => sum + (nodeTokens.get(e.seq) ?? 0), 0)
          const sourceSeqs = span.flatMap(e => (isFoldedTurnEvent(e) && Array.isArray(e.sourceEventSeqs) ? e.sourceEventSeqs : [e.seq]))
          const maxSourceSeq = Math.max(...sourceSeqs)
          const dreamConsumed = isDreamConsumed(entry.turn, entry.endTurn, maxSourceSeq)
          const originalSeqs = span.flatMap(e => isFoldedTurnEvent(e) && Array.isArray(e.data?.source?.seqRange) ? e.data.source.seqRange : [e.seq])
          rollupEligible.push({
            turn: entry.turn,
            endTurn: entry.endTurn,
            startIdx: firstIdx,
            endIdx: lastIdx,
            startSeq: span[0].seq,
            endSeq: span.at(-1).seq,
            originalStartSeq: Math.min(...originalSeqs),
            originalEndSeq: Math.max(...originalSeqs),
            spanEvents: span,
            spanTokens,
            dreamConsumed,
          })
        }
      }
      continue
    }
    if (!entry.assistantToolEvents.length) continue
    // Find contiguous slices of assistant/message + tool/result belonging to this turn
    // (never absorbing any user/message node!).
    const indices = entry.assistantToolEvents.map(e => surfaceIndex.get(e.seq)).filter(i => i !== undefined).sort((a, b) => a - b)
    if (!indices.length) continue
    const firstIdx = indices[0], lastIdx = indices.at(-1)
    const span = surfaceEvents.slice(firstIdx, lastIdx + 1)
    if (span.some(e => e.type !== 'assistant/message' && e.type !== 'tool/result')) continue
    if (!isSelfContainedToolSpan(span)) continue
    const spanTokens = span.reduce((sum, e) => sum + (nodeTokens.get(e.seq) ?? 0), 0)
    const maxSourceSeq = Math.max(...span.map(e => e.seq))
    const dreamConsumed = isDreamConsumed(entry.turn, entry.endTurn, maxSourceSeq)
    eligible.push({
      turn: entry.turn,
      startIdx: firstIdx,
      endIdx: lastIdx,
      startSeq: span[0].seq,
      endSeq: span.at(-1).seq,
      spanEvents: span,
      spanTokens,
      dreamConsumed,
    })
  }

  const unfoldedClosed = closedList.filter(t => !t.alreadyFolded).length
  const foldedClosed = closedList.filter(t => t.alreadyFolded).length
  const totalPromptTokens = recentInputTokens + recentCacheReadTokens + recentCacheWriteTokens
  const cacheHitRatio = totalPromptTokens > 0 ? Number((recentCacheReadTokens / totalPromptTokens).toFixed(4)) : null

  return {
    mode: config.mode,
    config,
    totalTokens,
    buckets,
    breakdown,
    turns: {
      totalClosed: closedList.length,
      unfoldedClosed,
      foldedClosed,
      eligibleForFold: eligible.length,
      eligibleForRollup: rollupEligible.length,
      keepRecentFullTurns: config.keepRecentFullTurns,
    },
    cacheMetrics: {
      recentCacheReadTokens,
      recentCacheWriteTokens,
      recentInputTokens,
      cacheHitRatio,
      avgStepsPerTurn,
    },
    eligible,
    rollupEligible,
    nodeTokens,
    orderedTurns,
  }
}

function formatRollupBatch(batch, dreamConsumed, maxDecisionChars = 800, maxToolChars = 600) {
  const firstTurn = batch[0].turn
  const lastTurn = batch.at(-1).endTurn
  const turnCount = batch.reduce((sum, item) => sum + item.endTurn - item.turn + 1, 0)
  const startSeq = Math.min(...batch.map(item => item.originalStartSeq))
  const endSeq = Math.max(...batch.map(item => item.originalEndSeq))
  const decisions = []
  const tools = []
  const seenDecisions = new Set()
  const seenTools = new Set()
  for (const item of batch) {
    for (const ev of item.spanEvents) {
      if (!isFoldedTurnEvent(ev)) continue
      const text = (ev.data?.content ?? []).filter(b => b.type === 'text').map(b => b.text).join('\n')
      for (const line of text.split(/\r?\n/u)) {
        if (/^decisions?: /u.test(line)) {
          const val = line.replace(/^decisions?: /u, '').trim()
          if (val && !seenDecisions.has(val)) { seenDecisions.add(val); decisions.push(val) }
        } else if (line.startsWith('tools: ')) {
          const val = line.slice('tools: '.length).trim()
          if (val && !seenTools.has(val)) { seenTools.add(val); tools.push(val) }
        }
      }
    }
  }
  const header = dreamConsumed
    ? `[MBOT DREAM-ARCHIVED TURNS #${firstTurn}..#${lastTurn} (${turnCount} turns) | seq ${startSeq}..${endSeq} | consolidated into MEMORY; read raw via session_event_read]`
    : `[MBOT OVERFLOW ROLLUP TURNS #${firstTurn}..#${lastTurn} (${turnCount} turns, pending Dream) | seq ${startSeq}..${endSeq} | read raw via session_event_read]`
  const lines = [header]
  if (decisions.length) lines.push(`decisions: ${truncateText(decisions.slice(0, 8).join(' | '), maxDecisionChars)}`)
  if (tools.length) lines.push(`tools: ${truncateText(tools.slice(0, 8).join('; '), maxToolChars)}`)
  return lines.join('\n')
}

/**
 * Plan budgeted surface replacements in off / shadow / active mode.
 * Returns full observability + cache economics + exact DSH surfaceOp replacements (active mode only).
 */
export function planSurfaceBudget({
  surfaceEvents = [],
  rawEvents = [],
  currentTurn = null,
  config: rawConfig = {},
  openTurns = [],
  dreamConsumedTurns,
  dreamedBeforeSeq = -1,
  estimateMessage,
  spillToolResult,
} = {}) {
  const analysis = analyzeSurfaceBudget({
    surfaceEvents, rawEvents, currentTurn, config: rawConfig, openTurns, dreamConsumedTurns, dreamedBeforeSeq, estimateMessage,
  })
  const { config, totalTokens, turns, eligible, rollupEligible, nodeTokens, cacheMetrics } = analysis

  const overTokenWatermark = totalTokens >= config.highTokens
  const overTurnWatermark = turns.unfoldedClosed >= config.highTurns
  const triggered = (overTokenWatermark || overTurnWatermark) && (eligible.length > 0 || (overTokenWatermark && rollupEligible.length >= 2))

  const planned = []
  let projectedTokens = totalTokens
  let projectedUnfolded = turns.unfoldedClosed
  let plannedSavedTokens = 0

  if (triggered) {
    // Prefer Dream-consumed oldest turns first, then chronological oldest turns.
    const candidates = [...eligible].sort((a, b) => {
      if (a.dreamConsumed !== b.dreamConsumed) return a.dreamConsumed ? -1 : 1
      return a.turn - b.turn
    })
    for (const candidate of candidates) {
      if (projectedTokens <= config.lowTokens && projectedUnfolded <= config.lowTurns) break
      const spilledArtifacts = new Map()
      if (config.mode === 'active' && config.maxSpillToolResultChars > 0 && typeof spillToolResult === 'function') {
        for (const event of candidate.spanEvents) {
          if (event.type !== 'tool/result') continue
          const text = (event.data?.message?.content ?? [])
            .filter(b => b.type === 'text' && typeof b.text === 'string')
            .map(b => b.text)
            .join('\n')
          if (text.length > config.maxSpillToolResultChars) {
            const path = spillToolResult({ turn: candidate.turn, seq: event.seq, text })
            if (typeof path === 'string' && path) spilledArtifacts.set(event.seq, path)
          }
        }
      }
      const text = formatFoldedTurn({
        turn: candidate.turn,
        spanEvents: candidate.spanEvents,
        maxAssistantChars: config.maxFoldedAssistantChars,
        maxDecisionChars: config.maxDecisionChars,
        maxToolSummaryChars: config.maxToolSummaryChars,
        spilledArtifacts,
      })
      const replacementTokens = estimateTextTokens(text) + 4
      const saved = candidate.spanTokens - replacementTokens
      if (saved <= 0) continue
      const source = {
        kind: 'runtime-context',
        form: 'mbot-folded-turn',
        version: 1,
        turn: candidate.turn,
        seqRange: [candidate.startSeq, candidate.endSeq],
        ...(candidate.dreamConsumed ? { dreamConsumed: true } : {}),
      }
      planned.push({
        turn: candidate.turn,
        startIdx: candidate.startIdx,
        endIdx: candidate.endIdx,
        startSeq: candidate.startSeq,
        endSeq: candidate.endSeq,
        sourceEventSeqs: candidate.spanEvents.map(e => e.seq),
        originalTokens: candidate.spanTokens,
        replacementTokens,
        savedTokens: saved,
        dreamConsumed: candidate.dreamConsumed,
        type: 'user/message',
        text,
        source,
      })
      projectedTokens -= saved
      projectedUnfolded -= 1
      plannedSavedTokens += saved
    }

    // Stage 2 high-age rollup: if already-folded history still keeps surface above lowTokens,
    // collapse contiguous runs of oldest already-folded turns (preferring Dream-consumed runs,
    // falling back to un-dreamed overflow rollup) so folded history never grows unbounded.
    if (overTokenWatermark && projectedTokens > config.lowTokens && rollupEligible.length >= 2) {
      const occupiedIndices = new Set()
      for (const item of planned) {
        for (let i = item.startIdx; i <= item.endIdx; i++) occupiedIndices.add(i)
      }
      // Always retain the newest `lowTurns` folded turns as verbatim-user thin Q&A;
      // only roll up excess high-age folded turns beyond `lowTurns`.
      const sortedRollup = [...rollupEligible]
        .filter(item => {
          for (let i = item.startIdx; i <= item.endIdx; i++) if (occupiedIndices.has(i)) return false
          return true
        })
        .sort((a, b) => a.startIdx - b.startIdx)
      let retainedTurns = 0
      let poolEnd = sortedRollup.length
      while (poolEnd > 0 && retainedTurns < config.lowTurns) {
        const item = sortedRollup[--poolEnd]
        retainedTurns += item.endTurn - item.turn + 1
      }
      const rollupPool = sortedRollup.slice(0, poolEnd)
      // Group into contiguous surface runs with matching dreamConsumed status (never crossing
      // unrelated nodes or breaking tool pairing).
      const runs = []
      for (const item of rollupPool) {
        const lastRun = runs.at(-1)
        const prev = lastRun?.at(-1)
        if (prev && prev.endIdx + 1 === item.startIdx && prev.dreamConsumed === item.dreamConsumed) {
          lastRun.push(item)
        } else {
          runs.push([item])
        }
      }
      // Prioritize Dream-consumed runs first, then oldest overflow runs.
      runs.sort((a, b) => {
        if (a[0].dreamConsumed !== b[0].dreamConsumed) return a[0].dreamConsumed ? -1 : 1
        return a[0].startIdx - b[0].startIdx
      })
      for (const run of runs) {
        if (projectedTokens <= config.lowTokens) break
        if (run.length < 2) continue
        // Pick the smallest prefix of this contiguous run (at least 2 turns) that brings projectedTokens <= lowTokens.
        const selected = []
        let runTokens = 0
        let batchText = ''
        let batchReplacementTokens = 0
        const batchDreamConsumed = run[0].dreamConsumed
        for (const item of run) {
          selected.push(item)
          runTokens += item.spanTokens
          if (selected.length >= 2 && projectedTokens - runTokens <= config.lowTokens) {
            batchText = formatRollupBatch(selected, batchDreamConsumed)
            batchReplacementTokens = estimateTextTokens(batchText) + 4
            if (projectedTokens - runTokens + batchReplacementTokens <= config.lowTokens) break
          }
        }
        const dreamConsumed = selected.every(item => item.dreamConsumed)
        const text = batchText || formatRollupBatch(selected, dreamConsumed)
        const replacementTokens = batchReplacementTokens || (estimateTextTokens(text) + 4)
        const saved = runTokens - replacementTokens
        if (saved <= 0) continue
        const sourceEventSeqs = selected.flatMap(item => item.spanEvents.map(e => e.seq))
        const first = selected[0], last = selected.at(-1)
        planned.push({
          turn: first.turn,
          turns: [first.turn, last.endTurn],
          startIdx: first.startIdx,
          endIdx: last.endIdx,
          startSeq: first.startSeq,
          endSeq: last.endSeq,
          sourceEventSeqs,
          originalTokens: runTokens,
          replacementTokens,
          savedTokens: saved,
          dreamConsumed,
          rollup: true,
          type: 'user/message',
          text,
          source: {
            kind: 'runtime-context',
            form: dreamConsumed ? 'mbot-dream-folded' : 'mbot-overflow-rollup',
            version: 1,
            turns: [first.turn, last.endTurn],
            seqRange: [Math.min(...selected.map(item => item.originalStartSeq)), Math.max(...selected.map(item => item.originalEndSeq))],
            dreamConsumed,
          },
        })
        projectedTokens -= saved
        plannedSavedTokens += saved
      }
    }
  }

  // Sort planned replacements in ascending surface order so sequential surfaceOp appends are deterministic.
  planned.sort((a, b) => a.startIdx - b.startIdx)

  // Cache economics: everything on surface AFTER the earliest fold point must be re-prefilled once.
  let oneTimeReprefillTokens = 0
  if (planned.length) {
    const earliestIdx = planned[0].startIdx
    const replacedIndices = new Set()
    for (const item of planned) {
      for (let i = item.startIdx; i <= item.endIdx; i++) replacedIndices.add(i)
    }
    for (let i = earliestIdx; i < surfaceEvents.length; i++) {
      if (!replacedIndices.has(i)) oneTimeReprefillTokens += nodeTokens.get(surfaceEvents[i].seq) ?? 0
    }
    for (const item of planned) oneTimeReprefillTokens += item.replacementTokens
  }
  const estimatedPaybackTurns = plannedSavedTokens > 0
    ? Number(((config.missHitRatio * oneTimeReprefillTokens) / (plannedSavedTokens * Math.max(1, cacheMetrics.avgStepsPerTurn))).toFixed(2))
    : null
  const meetsMinSavings = planned.length > 0 && plannedSavedTokens >= config.minSavedTokens
  const applied = config.mode === 'active' && meetsMinSavings

  const publicAnalysis = {
    mode: analysis.mode,
    totalTokens: analysis.totalTokens,
    buckets: analysis.buckets,
    breakdown: analysis.breakdown,
    turns: analysis.turns,
    cacheMetrics: analysis.cacheMetrics,
  }
  const economics = {
    triggered,
    overTokenWatermark,
    overTurnWatermark,
    plannedFoldCount: planned.length,
    plannedSavedTokens,
    projectedTokens: planned.length ? projectedTokens : totalTokens,
    oneTimeReprefillTokens,
    estimatedPaybackTurns,
    minSavedTokens: config.minSavedTokens,
    meetsMinSavings,
  }

  return {
    analysis: publicAnalysis,
    economics,
    applied,
    plannedReplacements: planned,
    replacements: applied ? planned : [],
  }
}
