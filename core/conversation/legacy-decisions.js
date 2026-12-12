// Frozen v1 decision extraction (dev f8064fd..bee3442). Verification-only: it lets
// compaction proofs recorded by that code reconstruct their exact auxiliary
// request. New fold notes, task-state cards and compaction inputs must use
// ./decisions.js, which never reads reasoning blocks.

const DECISION_LINE_RE = /(?:^|\s)(?:decision\s*:|结论\s*[:：]|决定\s*[:：]|采用|改用|选择|原因\s*[:：]|根因\s*[:：]|方案\s*[:：]|because\b|decided\b|chose\b|root cause\b|instead of\b|fix\s*:)/iu

function truncateText(text, maxChars) {
  const cleaned = String(text ?? '').trim()
  if (cleaned.length <= maxChars) return cleaned
  return `${cleaned.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`
}

export function legacyExtractDecisionsV1(spanEvents, maxChars = 400) {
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
