// One conservative source for working-set and folded-history decisions.
// Reasoning and tool-call narration are never published as recorded decisions.
export const TASK_EXTRACTION_VERSION = 2

export function finalAssistantText(events = []) {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event?.type !== 'assistant/message') continue
    const content = event.data?.message?.content ?? []
    if (content.some(block => block.type === 'tool-call')) continue
    const text = content.filter(block => block.type === 'text' && typeof block.text === 'string')
      .map(block => block.text.trim()).filter(Boolean).join('\n')
    if (text) return { text, seq: event.seq }
  }
  return null
}

const marker = /^(?:decision|决定|决策|结论)\s*[:：]\s*/iu
const action = /(?:决定|选择|选用|采用|改用|改为|保留|回退|拒绝|不(?:再|使用|采用|选择)|\b(?:choose|chose|chosen|decide|decided|keep|kept|retain|retained|switch|switched|use|adopt|adopted|fallback|fall back|reject|rejected)\b)/iu
const speculation = /[?？]|\b(?:hmm|wait|actually|maybe|perhaps|might|may|could|probably)\b|(?:也许|或许|可能|再想想)/iu
const sentences = new Intl.Segmenter('en', { granularity: 'sentence' })

/** Return at most two complete, attributed final-text decisions within a total character budget. */
export function extractDecisionEntries(events, maxChars = 400) {
  const final = finalAssistantText(events)
  if (!final || !Number.isSafeInteger(final.seq)) return []
  const candidates = [], seen = new Set()
  let fenced = false
  for (const rawLine of final.text.split(/\r?\n/u)) {
    if (/^\s*(?:```|~~~)/u.test(rawLine)) { fenced = !fenced; continue }
    if (fenced || /^\s*>/u.test(rawLine)) continue
    const line = rawLine.replace(/^\s*(?:[-*>#]+\s*|\d+[.)]\s*)/u, '').replace(/\*\*/gu, '').trim()
    // Reject the whole question/speculative line, including self-answers after it.
    if (!line || speculation.test(line) || /(?:\.\.\.|…)/u.test(line)) continue
    const explicit = marker.test(line)
    const body = line.replace(marker, '')
    let firstSentence = true
    for (const { segment } of sentences.segment(body)) {
      const text = segment.replace(/\s+/gu, ' ').trim()
      const marked = explicit && firstSentence
      firstSentence = false
      if (text.length < 4 || (!marked && !action.test(text))) continue
      if (!marked && !/[.!。！]["'”’）)]?$/u.test(text)) continue
      if (/(?:\b(?:the|a|an|to|because|and|or|with|for|of)|因为|所以)\s*[.!。！]?$/iu.test(text)) continue
      const value = `${text} [seq ${final.seq}]`
      // Skip oversized sentences; never manufacture a truncated decision or seq.
      if (value.length > Math.min(220, maxChars) || seen.has(text.toLowerCase())) continue
      seen.add(text.toLowerCase())
      candidates.push({ value, explicit: marked })
    }
  }
  candidates.sort((a, b) => Number(b.explicit) - Number(a.explicit))
  const entries = []
  let chars = 0
  for (const { value } of candidates) {
    const size = value.length + (entries.length ? 3 : 0)
    if (chars + size > maxChars) continue
    entries.push(value); chars += size
    if (entries.length === 2) break
  }
  return entries
}

export function extractDecisions(events, maxChars = 400) {
  return extractDecisionEntries(events, maxChars).join(' | ')
}

export function isOperationalGoal(text) {
  return /^\s*(?:\[SCHEDULE (?:REMINDER(?: BATCH)?|CHANGE)\]|\[(?:SYSTEM[-_ ]REMINDER|REMINDER)\]|<system-reminder\b|reminders_json\s*:)/iu.test(String(text ?? ''))
}

export function extractHumanGoal(messages = []) {
  return messages.filter(message => ['user', 'retry'].includes(message?.source?.kind))
    .flatMap(message => (message.content ?? []).filter(block => block.type === 'text' && typeof block.text === 'string').map(block => block.text))
    .filter(text => !isOperationalGoal(text)).join('\n').trim()
}
