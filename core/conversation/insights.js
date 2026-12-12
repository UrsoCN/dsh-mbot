// Deterministic, SDK-free parser and tail-context retriever for wiki/insights.md
// (model-revision / "aha" insights promoted by Dreaming, see Issue #4).
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { safeRepoPathSync } from '../repo/index.js'

const MAX_INSIGHTS_BYTES = 65536

function truncate(text, max) {
  const s = String(text ?? '').replace(/\s+/gu, ' ').trim()
  return s.length <= max ? s : `${s.slice(0, Math.max(0, max - 3)).trimEnd()}...`
}

function tokenize(text) {
  const tokens = new Set()
  const lower = String(text ?? '').toLowerCase()
  for (const word of lower.match(/[a-z0-9][a-z0-9._/-]{1,}/gu) ?? []) {
    tokens.add(word)
  }
  // Extract CJK bigrams so Chinese topic/keyword retrieval works without external segmenters.
  for (const run of lower.match(/[\u4e00-\u9fff]{2,}/gu) ?? []) {
    for (let i = 0; i < run.length - 1; i++) tokens.add(run.slice(i, i + 2))
  }
  return tokens
}

function parseMetaBracket(metaText) {
  const meta = { source: '', added: '', lastUsed: '' }
  for (const part of String(metaText ?? '').split(';')) {
    const idx = part.indexOf(':')
    if (idx < 0) continue
    const key = part.slice(0, idx).trim().toLowerCase()
    const val = part.slice(idx + 1).trim()
    if (!val) continue
    if (key === 'source') meta.source = val
    else if (key === 'added' || key === 'at') meta.added = val
    else if (key === 'last_used' || key === 'lastused' || key === 'used') meta.lastUsed = val
  }
  return meta
}

/**
 * Parse committed `wiki/insights.md` into structured insight records.
 * Expected format under optional `## <topic>` headings:
 *   - [salience=4] before: ... | evidence: ... | after: ... [source: ...; added: YYYY-MM-DD; last_used: YYYY-MM-DD]
 * Also accepts `[insight|salience=4|topic=...]`.
 */
export function parseInsightsMarkdown(markdown) {
  const items = []
  let currentTopic = ''
  for (const rawLine of String(markdown ?? '').split(/\r?\n/u)) {
    const heading = /^##+\s+(.+?)\s*$/u.exec(rawLine)
    if (heading) {
      currentTopic = heading[1].trim()
      continue
    }
    const bullet = /^\s*-\s+\[([^\]]+)\]\s+(.+?)\s*$/u.exec(rawLine)
    if (!bullet) continue
    const tagText = bullet[1]
    const salienceMatch = /\bsalience\s*=\s*([1-5])\b/iu.exec(tagText)
    if (!salienceMatch) continue
    const salience = Number(salienceMatch[1])
    const inlineTopic = /\btopic\s*=\s*([^|\]]+)/iu.exec(tagText)?.[1]?.trim() || ''

    let body = bullet[2]
    let meta = { source: '', added: '', lastUsed: '' }
    const trailingMeta = /\s+\[([^\]]+)\]\s*$/u.exec(body)
    if (trailingMeta && /\b(?:source|added|last_used|at)\s*:/iu.test(trailingMeta[1])) {
      meta = parseMetaBracket(trailingMeta[1])
      body = body.slice(0, trailingMeta.index).trim()
    }

    const fields = {}
    for (const segment of body.split(/\s+\|\s+/u)) {
      const m = /^(before|evidence|after)\s*[:：]\s*(.+)$/iu.exec(segment.trim())
      if (m) fields[m[1].toLowerCase()] = m[2].trim()
    }
    if (!fields.before || !fields.evidence || !fields.after) continue
    items.push({
      topic: inlineTopic || currentTopic || 'general',
      salience,
      before: fields.before,
      evidence: fields.evidence,
      after: fields.after,
      source: meta.source,
      added: meta.added,
      lastUsed: meta.lastUsed || meta.added,
    })
  }
  return items
}

export function readInsights(workspace) {
  if (!workspace) return []
  let file
  try { file = safeRepoPathSync(workspace, 'wiki/insights.md') } catch { return [] }
  if (!existsSync(file)) return []
  try {
    const info = lstatSync(file)
    if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_INSIGHTS_BYTES) return []
    return parseInsightsMarkdown(readFileSync(file, 'utf8'))
  } catch {
    return []
  }
}

function recencyFactor(dateText, nowMs) {
  if (!dateText) return 0.7
  const parsed = Date.parse(dateText)
  if (!Number.isFinite(parsed)) return 0.7
  const ageDays = Math.max(0, (nowMs - parsed) / 86400000)
  return 1 / (1 + ageDays / 30)
}

/**
 * Select top-k insights for tail working-set injection (never prefix-polluting).
 * Scores by salience × recency plus topic/keyword overlap against `query`.
 */
export function selectRelevantInsights(insights = [], { query = '', maxItems = 3, now = new Date() } = {}) {
  if (!Array.isArray(insights) || !insights.length || maxItems <= 0) return []
  const nowMs = now instanceof Date ? now.getTime() : Number(now)
  const queryTokens = tokenize(query)
  const scored = insights.map((item, index) => {
    const recency = recencyFactor(item.lastUsed || item.added, nowMs)
    const base = item.salience * recency
    let overlap = 0
    let topicHit = false
    if (queryTokens.size) {
      const topicTokens = tokenize(item.topic)
      const bodyTokens = tokenize(`${item.before} ${item.evidence} ${item.after}`)
      for (const tok of queryTokens) {
        if (topicTokens.has(tok)) { overlap++; topicHit = true }
        else if (bodyTokens.has(tok)) overlap++
      }
    }
    const score = base + overlap * 3 + (topicHit ? 4 : 0)
    return { item, index, score, overlap }
  })

  // When a query is present, prefer matched insights first and only backfill
  // with high-salience (>=4) insights; without a query, keep salience >= 3.
  const filtered = queryTokens.size
    ? scored.filter(entry => entry.overlap > 0 || entry.item.salience >= 4)
    : scored.filter(entry => entry.item.salience >= 3)

  filtered.sort((a, b) => (b.overlap > 0) - (a.overlap > 0) || b.score - a.score || b.item.salience - a.item.salience || a.index - b.index)
  return filtered.slice(0, maxItems).map(({ item }) => ({
    topic: truncate(item.topic, 60),
    salience: item.salience,
    before: truncate(item.before, 140),
    evidence: truncate(item.evidence, 140),
    after: truncate(item.after, 160),
    ...(item.source ? { source: truncate(item.source, 120) } : {}),
  }))
}
