// Working-set task-state card, cross-turn tool artifact spilling, and Dream cursor
// alignment for budgeted main Session context construction (Phase 2).
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { gitSync, safeRepoPathSync } from '../repo/index.js'
import { resolveTranscriptPath } from '../maintenance/transcript-source.js'
import { resolveStateRoot, workspaceKey } from '../transaction/state.js'
import { parseBoardRows } from '../workspace/lint.js'
import { scrubText } from '../transaction/render.js'
import { extractDecisionEntries, extractHumanGoal, isNonTaskGoal, TASK_EXTRACTION_VERSION } from './decisions.js'
import { readInsights, selectRelevantInsights } from './insights.js'

const WRITE_FILE_TOOLS = new Set([
  'write', 'edit', 'apply_patch', 'create_file', 'write_file', 'edit_file', 'replace_file_content', 'multi_replace_file_content',
])
const BOTCTL_WRITE_ACTIONS = new Set(['board_add', 'board_set', 'task_result', 'remember'])
const MAX_TOUCHED_FILES = 8
const MAX_DECISIONS = 6
const MAX_EVIDENCE = 6
const MAX_OPEN_QUESTIONS = 4
const DEFAULT_GOAL_MAX_STALE_TURNS = 8

function filterExistingTouchedFiles(workspace, files) {
  if (!workspace || !existsSync(workspace)) return files
  return files.filter(file => {
    if (!file || typeof file !== 'string') return false
    try {
      const target = isAbsolute(file) ? file : safeRepoPathSync(workspace, file)
      return existsSync(target)
    } catch {
      return false
    }
  })
}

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
    // Legacy cards may contain reasoning guesses, reminder JSON, and read-only
    // touchedFiles bloat. Filter the derived read view immediately; the next
    // audited turn refreshes the file without rewriting legacy state on read.
    if (parsed.extractionVersion === TASK_EXTRACTION_VERSION) {
      return {
        ...parsed,
        goal: isNonTaskGoal(parsed.goal) ? '' : parsed.goal,
      }
    }
    return {
      ...parsed,
      goal: isNonTaskGoal(parsed.goal) ? '' : parsed.goal,
      touchedFiles: [],
      decisions: [],
      evidence: Array.isArray(parsed.evidence) ? parsed.evidence.slice(-MAX_EVIDENCE) : [],
    }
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
    extractionVersion: TASK_EXTRACTION_VERSION,
    updatedAt: new Date().toISOString(),
    goal: truncate(scrubText(state.goal ?? '', secrets), 240),
    goalTurn: Number.isSafeInteger(state.goalTurn) ? state.goalTurn : null,
    touchedFiles: uniqueTail((state.touchedFiles ?? []).map(f => truncate(scrubText(f, secrets), 160)), MAX_TOUCHED_FILES),
    decisions: uniqueTail((state.decisions ?? []).map(d => scrubText(d, secrets)).filter(d => d.length <= 220), MAX_DECISIONS),
    openQuestions: uniqueTail((state.openQuestions ?? []).map(q => truncate(scrubText(q, secrets), 200)), MAX_OPEN_QUESTIONS),
    lastError: state.lastError ? truncate(scrubText(state.lastError, secrets), 240) : null,
    evidence: uniqueTail((state.evidence ?? []).map(e => truncate(scrubText(e, secrets), 160)), MAX_EVIDENCE),
    openTurns: [...new Set((state.openTurns ?? []).filter(Number.isSafeInteger))].slice(-4),
    lastTurn: Number.isSafeInteger(state.lastTurn) ? state.lastTurn : null,
  }, null, 2) + '\n'
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, payload, { mode: 0o600 })
  renameSync(tmp, target)
  return JSON.parse(payload)
}

export function extractTaskStateUpdate({
  previous = null,
  turn,
  requestText = '',
  requestMessages,
  events = [],
  outcome = 'completed',
  workspace = null,
  goalMaxStaleTurns = DEFAULT_GOAL_MAX_STALE_TURNS,
}) {
  const prev = previous && previous.schemaVersion === 1 ? previous : {
    goal: '', goalTurn: null, touchedFiles: [], decisions: [], openQuestions: [], lastError: null, evidence: [], openTurns: [],
  }
  const sameVersion = prev.extractionVersion === TASK_EXTRACTION_VERSION
  let touched = sameVersion ? [...(prev.touchedFiles ?? [])] : []
  const decisions = sameVersion ? [...(prev.decisions ?? [])] : []
  const evidence = [...(prev.evidence ?? [])]
  const openQuestions = [...(prev.openQuestions ?? [])]
  let lastError = outcome === 'completed' ? null : (prev.lastError ?? null)
  // Only the turn's final tool observation decides whether an error remains
  // unresolved; errors followed by a successful tool result were recovered.
  let trailingError = null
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
        if (!parsed || typeof parsed !== 'object') continue
        if (WRITE_FILE_TOOLS.has(block.name)) {
          for (const key of ['file_path', 'path', 'target_file', 'TargetFile']) {
            if (typeof parsed[key] === 'string' && parsed[key].trim()) touched.push(parsed[key].trim())
          }
          if (block.name === 'apply_patch') {
            const patchText = parsed.patch ?? parsed.input ?? parsed.diff ?? ''
            if (typeof patchText === 'string' && patchText) {
              for (const match of patchText.matchAll(/^\*\*\* (Add|Update|Delete) File:\s*(.+?)\s*$/gmu)) {
                const target = match[2].trim()
                if (!target) continue
                if (match[1] === 'Delete') touched = touched.filter(item => item !== target)
                else touched.push(target)
              }
            }
          }
        } else if (block.name === 'botctl' && BOTCTL_WRITE_ACTIONS.has(parsed.action)) {
          if (parsed.task_id) touched.push(`tasks/${parsed.task_id}.md`)
          if (parsed.action === 'board_add') touched.push('BOARD.md')
        }
      }
    }
    if (event.type === 'tool/result') {
      if (!event.data?.message?.isError) { trailingError = null; continue }
      const errText = (event.data.message.content ?? [])
        .filter(b => b.type === 'text' && typeof b.text === 'string')
        .map(b => b.text)
        .join(' ')
      trailingError = `${truncate(errText.trim() || 'tool error', 180)} [seq ${event.seq}]`
    }
  }
  if (trailingError) lastError = trailingError
  if (workspace) touched = filterExistingTouchedFiles(workspace, touched)

  decisions.push(...extractDecisionEntries(events))
  if (Number.isSafeInteger(turn) && minSeq <= maxSeq) {
    evidence.push(`turn#${turn}:seq ${minSeq}..${maxSeq}`)
  }

  // Pin a turn only when it did not complete or its last tool observation is an
  // unresolved error; a clean completed turn clears earlier pins.
  const openTurns = outcome !== 'completed' || trailingError
    ? [...new Set([...(prev.openTurns ?? []), ...(Number.isSafeInteger(turn) ? [turn] : [])])].slice(-4)
    : []

  const humanRequest = requestMessages === undefined ? requestText : extractHumanGoal(requestMessages)
  const cleanRequest = isNonTaskGoal(humanRequest) ? '' : truncate(humanRequest, 240)
  const prevGoal = isNonTaskGoal(prev.goal) ? '' : (prev.goal || '')
  const prevGoalTurn = Number.isSafeInteger(prev.goalTurn)
    ? prev.goalTurn
    : (Number.isSafeInteger(prev.lastTurn) ? prev.lastTurn : null)
  let goal = ''
  let goalTurn = null
  if (cleanRequest) {
    goal = cleanRequest
    goalTurn = Number.isSafeInteger(turn) ? turn : prevGoalTurn
  } else if (prevGoal) {
    const expired = outcome === 'completed'
      && !trailingError
      && Number.isSafeInteger(turn)
      && Number.isSafeInteger(prevGoalTurn)
      && goalMaxStaleTurns >= 0
      && (turn - prevGoalTurn) > goalMaxStaleTurns
    if (!expired) {
      goal = prevGoal
      goalTurn = prevGoalTurn
    }
  }
  return {
    schemaVersion: 1,
    extractionVersion: TASK_EXTRACTION_VERSION,
    goal,
    goalTurn,
    touchedFiles: uniqueTail(touched, MAX_TOUCHED_FILES),
    decisions: uniqueTail(decisions, MAX_DECISIONS),
    openQuestions: outcome === 'completed' ? [] : uniqueTail(openQuestions, MAX_OPEN_QUESTIONS),
    lastError,
    evidence: uniqueTail(evidence, MAX_EVIDENCE),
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

export function formatTailWorkingContext({ workspace, taskState = null, query = '', maxBoardRows = 12, maxInsights = 3 }) {
  const board = readActiveBoardSummary(workspace, maxBoardRows)
  const state = taskState ?? readTaskState(workspace)
  const insights = selectRelevantInsights(readInsights(workspace), {
    query: query || state?.goal || '',
    maxItems: maxInsights,
  })
  const payload = {}
  const rawTouched = Array.isArray(state?.touchedFiles) ? state.touchedFiles : []
  const touchedFiles = workspace && rawTouched.length ? filterExistingTouchedFiles(workspace, rawTouched) : rawTouched
  if (state && (state.goal || state.decisions?.length || touchedFiles.length || state.lastError || state.evidence?.length)) {
    payload.taskState = {
      goal: state.goal,
      ...(touchedFiles.length ? { touchedFiles } : {}),
      ...(state.decisions?.length ? { decisions: state.decisions } : {}),
      ...(state.openQuestions?.length ? { openQuestions: state.openQuestions } : {}),
      ...(state.lastError ? { lastError: state.lastError } : {}),
      ...(state.evidence?.length ? { evidence: state.evidence } : {}),
      ...(state.openTurns?.length ? { openTurns: state.openTurns } : {}),
    }
  }
  if (board.length) payload.activeBoard = board
  if (insights.length) payload.relevantInsights = insights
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

const GIT_HASH_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u

/**
 * Determine the exact set of turns for `sessionId` that have been fully consumed by
 * the latest reachable committed `dream:` checkpoint in Git (excluding any transcript
 * still present in `checkpoint.pending` with `offset < size`).
 */
export function readDreamConsumedTurns(workspace, sessionId) {
  const consumed = new Set()
  if (!workspace || typeof sessionId !== 'string' || !sessionId) return consumed
  const git = (...args) => gitSync(workspace, args, { safe: true }).trim()
  let head
  try { head = git('rev-parse', 'HEAD') } catch { return consumed }
  if (!GIT_HASH_RE.test(head)) return consumed
  let dreamCommit = '', metaPath = ''
  try {
    const commits = git('log', head, '--format=%H', '--grep=^dream:').split('\n').filter(Boolean)
    for (const commit of commits) {
      const path = git('diff-tree', '--no-commit-id', '--name-only', '-r', commit, '--', 'dream-reports/*.meta.json')
      if (path && !path.includes('\n')) {
        try {
          const oid = git('rev-parse', `${head}:${path}`)
          if (GIT_HASH_RE.test(oid)) { dreamCommit = commit; metaPath = path; break }
        } catch {}
      }
    }
  } catch {
    return consumed
  }
  if (!dreamCommit || !metaPath) return consumed
  let saved
  try { saved = JSON.parse(git('show', `${dreamCommit}:${metaPath}`)) } catch { return consumed }
  if (saved?.success !== true || !Array.isArray(saved.checkpoint?.pending)) return consumed
  const pendingPaths = new Set()
  for (const entry of saved.checkpoint.pending) {
    if (!entry || typeof entry.path !== 'string') continue
    if (Number.isSafeInteger(entry.offset) && Number.isSafeInteger(entry.size) && entry.offset >= entry.size) continue
    pendingPaths.add(entry.path)
    if (entry.path.startsWith('transcripts/')) {
      try { pendingPaths.add(resolveTranscriptPath(workspace, dreamCommit, entry.path)) } catch {}
    }
  }
  let files = []
  try {
    files = git('ls-tree', '-r', '--name-only', dreamCommit, '--', 'transcripts').split('\n').filter(p => p.endsWith('.meta.json'))
  } catch {
    return consumed
  }
  for (const metaRel of files) {
    const mdRel = `${metaRel.slice(0, -'.meta.json'.length)}.md`
    if (pendingPaths.has(mdRel)) continue
    let meta
    try { meta = JSON.parse(git('show', `${dreamCommit}:${metaRel}`)) } catch { continue }
    const origMd = typeof meta?.runtime?.transcript === 'string' ? meta.runtime.transcript : null
    if (origMd && pendingPaths.has(origMd)) continue
    if (meta?.runtime?.session_id === sessionId && Number.isSafeInteger(meta.runtime.turn)) {
      consumed.add(meta.runtime.turn)
    }
  }
  return consumed
}

/**
 * Determine the highest closed-turn endSeq already consumed by a committed Dreaming checkpoint.
 * Uses Git-verified `readDreamConsumedTurns` when `sessionId` is supplied, and reads native `event.time`.
 */
export function readDreamConsumedBeforeSeq(workspace, rawEvents = [], sessionId = '') {
  if (!workspace || !Array.isArray(rawEvents) || !rawEvents.length) return -1
  if (sessionId) {
    const consumedTurns = readDreamConsumedTurns(workspace, sessionId)
    let consumedSeq = -1
    for (const event of rawEvents) {
      if (event?.type === 'turn/end' && Number.isSafeInteger(event.seq) && consumedTurns.has(event.data?.turn) && event.seq > consumedSeq) {
        consumedSeq = event.seq
      }
    }
    return consumedSeq
  }
  // Fallback when caller does not supply sessionId: verify committed dream checkpoint has no pending transcripts
  // and compare against native `event.time` (with `event.timestamp` fallback for synthetic tests).
  const git = (...args) => gitSync(workspace, args, { safe: true }).trim()
  let latestDreamMs = -1
  try {
    const head = git('rev-parse', 'HEAD')
    for (const commit of git('log', head, '--format=%H', '--grep=^dream:').split('\n').filter(Boolean)) {
      const path = git('diff-tree', '--no-commit-id', '--name-only', '-r', commit, '--', 'dream-reports/*.meta.json')
      if (!path || path.includes('\n')) continue
      const meta = JSON.parse(git('show', `${commit}:${path}`))
      if (meta?.success !== true || typeof meta.started_at !== 'string') continue
      if (Array.isArray(meta.checkpoint?.pending) && meta.checkpoint.pending.some(e => e.offset < e.size)) continue
      const ms = Date.parse(meta.started_at)
      if (Number.isFinite(ms) && ms > latestDreamMs) { latestDreamMs = ms; break }
    }
  } catch {
    return -1
  }
  if (latestDreamMs < 0) return -1
  let consumedSeq = -1
  for (const event of rawEvents) {
    if (event?.type !== 'turn/end' || !Number.isSafeInteger(event.seq)) continue
    const rawTime = event.time ?? event.timestamp
    const ts = typeof rawTime === 'number' ? rawTime : typeof rawTime === 'string' ? Date.parse(rawTime) : NaN
    if (Number.isFinite(ts) && ts <= latestDreamMs && event.seq > consumedSeq) {
      consumedSeq = event.seq
    }
  }
  return consumedSeq
}
