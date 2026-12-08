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
    && (event.data.source.form === 'mbot-folded-turn' || event.data.source.form === 'mbot-dream-folded'))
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
  const stepsPerTurn = new Map()
  let activeTurn = null
  let recentCacheReadTokens = 0
  let recentInputTokens = 0
  for (const event of rawEvents) {
    if (!event || typeof event !== 'object') continue
    if (event.type === 'turn/start' && Number.isSafeInteger(event.data?.turn)) {
      activeTurn = event.data.turn
      turnRanges.set(activeTurn, { startSeq: event.seq, endSeq: null })
    }
    if (activeTurn !== null && Number.isSafeInteger(event.seq)) {
      seqToTurn.set(event.seq, activeTurn)
    }
    if (event.type === 'step/end') {
      const t = Number.isSafeInteger(event.data?.turn) ? event.data.turn : activeTurn
      if (t !== null) stepsPerTurn.set(t, (stepsPerTurn.get(t) ?? 0) + 1)
      const usage = event.data?.usage
      if (usage && typeof usage === 'object') {
        if (typeof usage.cacheReadTokens === 'number') recentCacheReadTokens += usage.cacheReadTokens
        if (typeof usage.inputTokens === 'number') recentInputTokens += usage.inputTokens
      }
    }
    if (event.type === 'turn/end' && Number.isSafeInteger(event.data?.turn)) {
      closedTurns.add(event.data.turn)
      const range = turnRanges.get(event.data.turn)
      if (range) range.endSeq = event.seq
      if (activeTurn === event.data.turn) activeTurn = null
    }
  }
  const stepCounts = [...stepsPerTurn.values()].filter(n => n > 0)
  const avgStepsPerTurn = stepCounts.length
    ? Number((stepCounts.reduce((a, b) => a + b, 0) / stepCounts.length).toFixed(2))
    : 3
  return { seqToTurn, closedTurns, turnRanges, recentCacheReadTokens, recentInputTokens, avgStepsPerTurn }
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

/**
 * Analyze the current model-visible surface into 5 budget buckets + detailed sub-breakdown.
 */
export function analyzeSurfaceBudget({
  surfaceEvents = [],
  rawEvents = [],
  currentTurn = null,
  config: rawConfig = {},
  openTurns = [],
  dreamedBeforeSeq = -1,
  estimateMessage,
} = {}) {
  const config = normalizeContextBudgetConfig(rawConfig)
  const pinnedTurns = new Set(Array.isArray(openTurns) ? openTurns.filter(Number.isSafeInteger) : [])
  const { seqToTurn, closedTurns, recentCacheReadTokens, recentInputTokens, avgStepsPerTurn } = buildTurnBoundaries(rawEvents)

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
  const recentFullCutoff = closedList.length > config.keepRecentFullTurns
    ? closedList[closedList.length - config.keepRecentFullTurns].turn
    : (closedList.length ? closedList[0].turn : Infinity)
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
  for (const entry of closedList) {
    if (entry.turn >= recentFullCutoff) continue
    if (entry.pinned || entry.alreadyFolded) continue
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
    const dreamConsumed = Number.isSafeInteger(dreamedBeforeSeq) && dreamedBeforeSeq >= 0 && maxSourceSeq <= dreamedBeforeSeq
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
  const totalInputAndCache = recentInputTokens + recentCacheReadTokens
  const cacheHitRatio = totalInputAndCache > 0 ? Number((recentCacheReadTokens / totalInputAndCache).toFixed(4)) : null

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
      keepRecentFullTurns: config.keepRecentFullTurns,
    },
    cacheMetrics: {
      recentCacheReadTokens,
      recentInputTokens,
      cacheHitRatio,
      avgStepsPerTurn,
    },
    eligible,
    nodeTokens,
    orderedTurns,
  }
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
  dreamedBeforeSeq = -1,
  estimateMessage,
  spillToolResult,
} = {}) {
  const analysis = analyzeSurfaceBudget({
    surfaceEvents, rawEvents, currentTurn, config: rawConfig, openTurns, dreamedBeforeSeq, estimateMessage,
  })
  const { config, totalTokens, turns, eligible, nodeTokens, cacheMetrics } = analysis

  const overTokenWatermark = totalTokens >= config.highTokens
  const overTurnWatermark = turns.unfoldedClosed >= config.highTurns
  const triggered = (overTokenWatermark || overTurnWatermark) && eligible.length > 0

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
