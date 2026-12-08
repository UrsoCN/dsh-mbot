// Working-set task-state card, cross-turn tool artifact spilling, and Dream cursor
// alignment for budgeted main Session context construction (Phase 2).
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { safeRepoPathSync } from '../repo/index.js'
import { resolveStateRoot, workspaceKey } from '../transaction/state.js'
import { parseBoardRows } from '../workspace/lint.js'
import { scrubText } from '../transaction/render.js'
import { extractDecisions } from './surface-budget.js'

function workingSetDir(workspace, env = process.env) {
  let canonical = workspace
  try { canonical = realpathSync(workspace) } catch {}
  return join(resolveStateRoot(env), 'working-set', workspaceKey(canonical))
}

function truncate(text, max) {
  const s = String(text ?? '').replace(/\s+/gu, ' ').trim()
  return s.length <= max ? s : `${s.slice(0, Math.max(0, max - 3)).trimEnd()}...`
}

function uniqueTail(items, limit) {
  const seen = new Set()
  const out = []
  for (let i = items.length - 1; i >= 0; i--) {
    const val = items[i]
    if (!val || seen.has(val)) continue
    seen.add(val)
    out.unshift(val)
    if (out.length >= limit) break
  }
  return out
}

export function readTaskState(workspace, env = process.env) {
  if (!workspace) return null
  let path
  try { path = join(workingSetDir(workspace, env), 'task-state.json') } catch { return null }
  if (!existsSync(path)) return null
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (!parsed || parsed.schemaVersion !== 1 || typeof parsed !== 'object') return null
    return parsed
  } catch {
    return null
  }
}

export function writeTaskState(workspace, state, secrets = [], env = process.env) {
  const dir = workingSetDir(workspace, env)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const target = join(dir, 'task-state.json')
  const payload = JSON.stringify({
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    goal: truncate(scrubText(state.goal ?? '', secrets), 240),
    touchedFiles: uniqueTail((state.touchedFiles ?? []).map(f => truncate(scrubText(f, secrets), 160)), 16),
    decisions: uniqueTail((state.decisions ?? []).map(d => truncate(scrubText(d, secrets), 220)), 8),
    openQuestions: uniqueTail((state.openQuestions ?? []).map(q => truncate(scrubText(q, secrets), 200)), 6),
    lastError: state.lastError ? truncate(scrubText(state.lastError, secrets), 240) : null,
    evidence: uniqueTail((state.evidence ?? []).map(e => truncate(scrubText(e, secrets), 160)), 12),
    openTurns: [...new Set((state.openTurns ?? []).filter(Number.isSafeInteger))].slice(-4),
    lastTurn: Number.isSafeInteger(state.lastTurn) ? state.lastTurn : null,
  }, null, 2) + '\n'
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, payload, { mode: 0o600 })
  renameSync(tmp, target)
  return JSON.parse(payload)
}

export function extractTaskStateUpdate({ previous = null, turn, requestText = '', events = [], outcome = 'completed' }) {
  const prev = previous && previous.schemaVersion === 1 ? previous : {
    goal: '', touchedFiles: [], decisions: [], openQuestions: [], lastError: null, evidence: [], openTurns: [],
  }
  const touched = [...(prev.touchedFiles ?? [])]
  const decisions = [...(prev.decisions ?? [])]
  const evidence = [...(prev.evidence ?? [])]
  const openQuestions = [...(prev.openQuestions ?? [])]
  let lastError = outcome === 'completed' ? null : (prev.lastError ?? null)

  let minSeq = Infinity, maxSeq = -1
  for (const event of events) {
    if (!event || typeof event !== 'object') continue
    if (Number.isSafeInteger(event.seq)) {
      if (event.seq < minSeq) minSeq = event.seq
      if (event.seq > maxSeq) maxSeq = event.seq
    }
    if (event.type === 'assistant/message') {
      for (const block of event.data?.message?.content ?? []) {
        if (block.type !== 'tool-call') continue
        let parsed
        try { parsed = typeof block.arguments === 'string' ? JSON.parse(block.arguments) : block.arguments } catch {}
        if (parsed && typeof parsed === 'object') {
          for (const key of ['file_path', 'path']) {
            if (typeof parsed[key] === 'string' && parsed[key].trim()) touched.push(parsed[key].trim())
          }
          if (block.name === 'botctl' && parsed.task_id) touched.push(`tasks/${parsed.task_id}.md`)
        }
      }
    }
    if (event.type === 'tool/result' && event.data?.message?.isError) {
      const errText = (event.data.message.content ?? [])
        .filter(b => b.type === 'text' && typeof b.text === 'string')
        .map(b => b.text)
        .join(' ')
      if (errText.trim()) lastError = `${truncate(errText, 180)} [seq ${event.seq}]`
    }
  }

  const turnDecision = extractDecisions(events, 220)
  if (turnDecision && !turnDecision.startsWith('Completed turn actions')) decisions.push(turnDecision)
  if (Number.isSafeInteger(turn) && minSeq <= maxSeq) {
    evidence.push(`turn#${turn}:seq ${minSeq}..${maxSeq}`)
  }

  // Pin turn if it ended with an error or unresolved tool error; clear openTurns once a clean turn completes.
  const openTurns = outcome !== 'completed' || lastError
    ? [...new Set([...(prev.openTurns ?? []), ...(Number.isSafeInteger(turn) ? [turn] : [])])].slice(-4)
    : []

  const cleanRequest = truncate(requestText, 240)
  return {
    schemaVersion: 1,
    goal: cleanRequest || prev.goal || '',
    touchedFiles: uniqueTail(touched, 16),
    decisions: uniqueTail(decisions, 8),
    openQuestions: outcome === 'completed' ? [] : uniqueTail(openQuestions, 6),
    lastError,
    evidence: uniqueTail(evidence, 12),
    openTurns,
    lastTurn: Number.isSafeInteger(turn) ? turn : (prev.lastTurn ?? null),
  }
}

export function readActiveBoardSummary(workspace, maxRows = 12) {
  if (!workspace) return []
  let boardPath
  try { boardPath = safeRepoPathSync(workspace, 'BOARD.md') } catch { return [] }
  if (!existsSync(boardPath)) return []
  try {
    const rows = parseBoardRows(readFileSync(boardPath, 'utf8'))
    const active = rows.filter(row => row.state === 'doing' || row.state === 'todo' || row.state === 'blocked')
    const order = { doing: 0, blocked: 1, todo: 2 }
    active.sort((a, b) => (order[a.state] ?? 9) - (order[b.state] ?? 9) || a.id.localeCompare(b.id))
    return active.slice(0, maxRows).map(row => ({
      id: row.id,
      state: row.state,
      owner: row.owner,
      title: truncate(row.title, 80),
    }))
  } catch {
    return []
  }
}

export function formatTailWorkingContext({ workspace, taskState = null, maxBoardRows = 12 }) {
  const board = readActiveBoardSummary(workspace, maxBoardRows)
  const state = taskState ?? readTaskState(workspace)
  const payload = {}
  if (state && (state.goal || state.decisions?.length || state.touchedFiles?.length || state.lastError || state.evidence?.length)) {
    payload.taskState = {
      goal: state.goal,
      ...(state.touchedFiles?.length ? { touchedFiles: state.touchedFiles } : {}),
      ...(state.decisions?.length ? { decisions: state.decisions } : {}),
      ...(state.openQuestions?.length ? { openQuestions: state.openQuestions } : {}),
      ...(state.lastError ? { lastError: state.lastError } : {}),
      ...(state.evidence?.length ? { evidence: state.evidence } : {}),
      ...(state.openTurns?.length ? { openTurns: state.openTurns } : {}),
    }
  }
  if (board.length) payload.activeBoard = board
  return Object.keys(payload).length ? payload : null
}

/** Spill an oversized historical tool result outside the Git worktree (0600, redacted). */
export function spillToolArtifact(workspace, { runId = 'turn', turn = 0, seq = 0, text = '', secrets = [], env = process.env }) {
  const safeRun = String(runId).replace(/[^0-9A-Za-z_-]/gu, '_').slice(0, 64) || 'turn'
  const dir = join(workingSetDir(workspace, env), 'tool-artifacts')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const target = join(dir, `${safeRun}-t${turn}-seq${seq}.txt`)
  const redacted = scrubText(String(text ?? ''), secrets)
  writeFileSync(target, redacted, { mode: 0o600 })
  return target
}

/**
 * Determine the highest closed-turn endSeq already consumed by a committed Dreaming run.
 * Matches committed dream-reports/*.meta.json timestamps against native turn/end timestamps.
 */
export function readDreamConsumedBeforeSeq(workspace, rawEvents = []) {
  if (!workspace || !Array.isArray(rawEvents) || !rawEvents.length) return -1
  let dir
  try { dir = safeRepoPathSync(workspace, 'dream-reports') } catch { return -1 }
  if (!existsSync(dir)) return -1
  let latestDreamMs = -1
  try {
    for (const name of readdirSync(dir).sort()) {
      if (!name.endsWith('.meta.json')) continue
      let meta
      try { meta = JSON.parse(readFileSync(join(dir, name), 'utf8')) } catch { continue }
      if (meta?.success !== true || typeof meta.started_at !== 'string') continue
      const ms = Date.parse(meta.started_at)
      if (Number.isFinite(ms) && ms > latestDreamMs) latestDreamMs = ms
    }
  } catch {
    return -1
  }
  if (latestDreamMs < 0) return -1
  let consumedSeq = -1
  for (const event of rawEvents) {
    if (event?.type !== 'turn/end' || !Number.isSafeInteger(event.seq)) continue
    const ts = typeof event.timestamp === 'number'
      ? event.timestamp
      : typeof event.timestamp === 'string' ? Date.parse(event.timestamp) : NaN
    if (Number.isFinite(ts) && ts <= latestDreamMs && event.seq > consumedSeq) {
      consumedSeq = event.seq
    }
  }
  return consumedSeq
}
