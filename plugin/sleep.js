import { readAgentInboxCounts, pauseNativeAgents, fenceNativeWake } from './dsh-adapter/agents.js'
import { resolveNativeAgent } from './dsh-adapter/sessions.js'
// Staged Sleep/Wake lifecycle for a managed Bot (R4).
// Stages:
//   1. Acquire BotCoordinator maintenance barrier ('sleep') + Bot data lock
//   2. Fix completed history cutoff (HEAD + native session seqs) while native Inbox keeps accepting messages
//   3. Write durable maintenance journal ('sleep', phase='dreaming')
//   4. Run Dreaming (mbot dream) with lock handoff; record dreamCommit + dreamOutcome in journal
//   5. Optional conversation compact/checkpoint refresh (skips Dreaming on recovery if Git commit already landed)
//   6. Mark Bot sleeping (durable sleeping marker + release live Agent if requested; Session ID & Inbox preserved)
//   7. Wake: clear sleeping state, resolve original main Session (never create a replacement), restore context
import { readWorkspaceConfigFile, resolveWorkspaceConfig } from '../core/workspace/config.js'
import { parseBoardRows, countLines, countChars } from '../core/workspace/lint.js'
import { safeRepoPath, gitSync } from '../core/repo/index.js'
import { withRepoLock } from '../core/repo/lock.js'
import { lstatSync, readFileSync } from 'node:fs'
import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { readMaintenanceJournal, writeMaintenanceJournal, clearMaintenanceJournal, isMaintenanceOwnerLive,
  registerActiveMaintenance, isMaintenanceOwnerCurrentProcess, isMaintenanceActiveInProcess } from '../core/maintenance/journal.js'
import { readJournal } from './recovery-proof.js'
import { readKnowledge } from './context-audit.js'
import { restoreContext } from './context-checkpoint.js'
import { runManualCompaction } from './compaction.js'
import { runtimeCells as cells } from './runtime-cells.js'
import { resolveSleepCohort, captureSleepCohort } from './sleep-cohort.js'

const gitHash = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u

function gitHead(workspace) {
  return gitSync(workspace, ['rev-parse', 'HEAD']).trim()
}

function gitIsAncestor(workspace, ancestor, descendant) {
  try {
    gitSync(workspace, ['merge-base', '--is-ancestor', ancestor, descendant])
    return true
  } catch { return false }
}

async function withBotLock(_runtime, workspace, signal, operation) {
  return withRepoLock(workspace, { kind: 'data', nonBlocking: true, signal,
    busyMessage: 'Bot data lock is busy; settle active writers before sleep' }, operation)
}

/**
 * Sleep a managed Bot:
 * - Blocks new turns via BotCoordinator barrier while native Inbox keeps accepting messages
 * - Fixes cutoff HEAD & session seqs
 * - Runs independent Dreaming (unless skipDream: true) and records committed HEAD in durable maintenance journal
 * - Optionally compacts conversation history after Dreaming (if compact: true and compactor available)
 * - Publishes durable sleeping state (cleared by wake), retaining original mainSessionId and queued Inbox
 */
export async function sleepBot(runtime, botId, options = {}) {
  const bot = runtime.ctx.mbot.bot({ botId })
  if (!bot) throw new Error('Sleep requires a registered Bot')
  const signal = options.signal ?? new AbortController().signal
  signal.throwIfAborted()
  const existing = await readMaintenanceJournal(bot.workspacePath)
  if (existing) {
    if (existing.record.kind === 'sleep' && existing.record.phase === 'sleeping') {
      const sleepingCohort = await resolveSleepCohort(runtime, bot, existing.record.cohort)
      await pauseNativeAgents(runtime, sleepingCohort.entries.filter(entry => entry.agent).map(entry => entry.agent))
      return {
        kind: 'slept',
        alreadySleeping: true,
        botId: bot.botId,
        maintenanceId: existing.record.maintenanceId,
        sessionId: bot.mainSessionId ?? existing.record.sessionId ?? null,
        cutoffHead: existing.record.cutoffHead,
        dreamCommit: existing.record.dreamCommit ?? null,
        dreamSkipped: existing.record.dreamSkipped === true,
        compacted: existing.record.compacted === true,
        knowledgeVersion: existing.record.knowledgeVersion,
      }
    }
    throw new Error(`Bot has an unfinished ${existing.record.kind} maintenance journal (${existing.record.phase}); run /mbot recover first`)
  }
  const cohort = await resolveSleepCohort(runtime, bot)
  if (cohort.entries.some(entry => entry.kind === 'domain' && !entry.absent) && (options.skipDream !== true || options.compact === true)) {
    throw new Error('Multi-conversation Dreaming and compaction need the staged sleep workflow; use skipDream without compact until it is available')
  }
  const barrier = await runtime.coordinator.acquireBarrier(bot.botId, 'sleep', { signal })
  let releaseActive
  try {
    await pauseNativeAgents(runtime, cohort.entries.filter(entry => entry.agent).map(entry => entry.agent))
    const turnJournal = await readJournal(bot.workspacePath)
    if (turnJournal) throw new Error('Managed turn journal is pending; run /mbot recover before sleep')
    const paused = await lstat(join(bot.workspacePath, '.mbot/PAUSED')).then(() => true, error => {
      if (error.code === 'ENOENT') return false
      throw error
    })
    if (paused) throw new Error('Workspace is PAUSED; inspect status and /mbot resume before sleep')

    const mainState = cohort.entries.find(entry => entry.kind === 'private')?.state
    let cutoff, cutoffHead, beforeKnowledge
    const sessionId = mainState?.agent.id ?? bot.mainSessionId ?? null
    const sessionCutoffs = {}
    const maintenanceId = `sleep-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`
    const skipDream = options.skipDream === true
    releaseActive = registerActiveMaintenance({
      kind: 'sleep',
      maintenanceId,
      workspace: bot.workspacePath,
      botId: bot.botId,
      sessionId,
    })

    await withBotLock(runtime, bot.workspacePath, signal, async () => {
      cutoff = await captureSleepCohort(runtime, cohort)
      cutoffHead = cutoff.head
      beforeKnowledge = readKnowledge(bot.workspacePath, cutoffHead, bot.defaultRole)
      for (const entry of cutoff.entries) if (!entry.absent) {
        const agent = cohort.entries.find(member => member.sessionId === entry.sessionId).agent
        sessionCutoffs[entry.sessionId] = { throughSeq: entry.cut.throughSeq,
          queuedNextTurn: readAgentInboxCounts(agent).nextTurn, queuedNextStep: readAgentInboxCounts(agent).nextStep }
      }
      signal.throwIfAborted()
      await writeMaintenanceJournal(bot.workspacePath, {
        kind: 'sleep',
        phase: skipDream ? 'post-dream' : 'dreaming',
        maintenanceId,
        botId: bot.botId,
        sessionId,
        cutoffHead,
        beforeKnowledgeVersion: beforeKnowledge.version,
        knowledgeVersion: beforeKnowledge.version,
        sessionCutoffs,
        cohort: cutoff,
        dreamSkipped: skipDream,
        dreamCommit: null,
        compacted: false,
      })
    })

    // Stage 1: Dreaming runs under mbot dream's own Bot lock (no active turn can enter because barrier is held).
    let dreamCommit = null
    let dreamSucceeded = true
    let dreamOutput = ''
    if (!skipDream) {
      const owned = await readMaintenanceJournal(bot.workspacePath)
      if (!owned || owned.record.kind !== 'sleep' || owned.record.phase !== 'dreaming'
        || owned.record.maintenanceId !== maintenanceId || owned.record.botId !== bot.botId || owned.record.cutoffHead !== cutoffHead) throw new Error('Sleep Dreaming maintenance identity changed')
      const maintenanceCheck = path => {
        if (path !== owned.file) return false
        const info = lstatSync(path)
        return info.isFile() && !info.isSymbolicLink() && info.uid === process.getuid() && info.size <= 1024 * 1024 && (info.mode & 0o777) === 0o600
          && isDeepStrictEqual(JSON.parse(readFileSync(path, 'utf8')), owned.record)
          && gitHead(bot.workspacePath) === cutoffHead
      }
      const dreamResult = await runtime.ctx.mbot.execute('mbot', ['dream'], { botId: bot.botId, signal, maintenanceCheck })
      dreamOutput = dreamResult.stdout + dreamResult.stderr
      const afterDreamHead = gitHead(bot.workspacePath)
      if (afterDreamHead !== cutoffHead && gitIsAncestor(bot.workspacePath, cutoffHead, afterDreamHead)) {
        dreamCommit = afterDreamHead
      }
      dreamSucceeded = dreamResult.exitCode === 0
      if (!dreamSucceeded) {
        // Dreaming failed: do not advance epoch or enter sleeping state; preserve failure audit and clear journal.
        await clearMaintenanceJournal(bot.workspacePath)
        throw new Error(`Sleep Dreaming failed: ${dreamOutput.trim() || `exit ${dreamResult.exitCode}`}`)
      }
    }

    const postDreamHead = gitHead(bot.workspacePath)
    const afterKnowledge = readKnowledge(bot.workspacePath, postDreamHead, bot.defaultRole)
    await writeMaintenanceJournal(bot.workspacePath, {
      kind: 'sleep',
      phase: 'checkpointing',
      maintenanceId,
      botId: bot.botId,
      sessionId,
      cutoffHead,
      beforeKnowledgeVersion: beforeKnowledge.version,
      knowledgeVersion: afterKnowledge.version,
      sessionCutoffs,
      cohort: cutoff,
      dreamSkipped: skipDream,
      dreamCommit,
      compacted: false,
    })

    // Stage 2: Optional compact & context checkpoint verification for active main Session.
    let compacted = false
    if (mainState && options.compact === true && mainState.agent.ctx.get('compaction')) {
      const cell = cells.get(mainState.agent)
      if (cell) {
        // Temporarily release the sleep barrier's exclusivity only for our nested maintenance compaction
        // by invoking compactor directly under Bot data lock with activeMaintenanceCompaction.
        const compactRes = await withBotLock(runtime, bot.workspacePath, signal, async () => {
          cell.activeMaintenanceCompaction = {
            maintenanceId: `${maintenanceId}-compact`,
            workspace: bot.workspacePath,
            memoryCommit: postDreamHead,
            knowledgeVersion: afterKnowledge.version,
          }
          try {
            const res = await mainState.agent.ctx.get('compaction').compactNow(mainState.agent, signal)
            await runtime.ctx.sessions.flush(mainState.agent.session)
            return res
          } finally {
            cell.activeMaintenanceCompaction = undefined
          }
        })
        compacted = compactRes !== null
      }
    }

    for (const entry of cohort.entries) if (entry.state) await restoreContext(entry.state)

    // Stage 3: Publish durable sleeping state. The Bot stays blocked from business turns
    // until explicit wake(); native Inbox continues accepting new messages.
    await writeMaintenanceJournal(bot.workspacePath, {
      kind: 'sleep',
      phase: 'sleeping',
      maintenanceId,
      botId: bot.botId,
      sessionId,
      cutoffHead,
      beforeKnowledgeVersion: beforeKnowledge.version,
      knowledgeVersion: afterKnowledge.version,
      sessionCutoffs,
      cohort: cutoff,
      dreamSkipped: skipDream,
      dreamCommit,
      compacted,
    })
    runtime.coordinator.setSleeping(bot.botId, {
      maintenanceId,
      sessionId,
      cutoffHead,
      dreamCommit,
      knowledgeVersion: afterKnowledge.version,
      compacted,
    })

    return {
      kind: 'slept',
      alreadySleeping: false,
      botId: bot.botId,
      maintenanceId,
      sessionId,
      cutoffHead,
      dreamCommit,
      dreamSkipped: skipDream,
      compacted,
      knowledgeVersion: afterKnowledge.version,
    }
  } finally {
    try { barrier.release() } finally { releaseActive?.() }
  }
}

/**
 * Wake a sleeping Bot:
 * - Clears durable sleeping state and unblocks business turns
 * - Preserves original mainSessionId (resolves existing Agent, never creates a duplicate)
 * - Refreshes context checkpoint from current Git HEAD/MEMORY and reports queued Inbox count
 */
export async function wakeBot(runtime, botId, options = {}) {
  const bot = runtime.ctx.mbot.bot({ botId })
  if (!bot) throw new Error('Wake requires a registered Bot')
  const signal = options.signal ?? new AbortController().signal
  signal.throwIfAborted()
  const existing = await readMaintenanceJournal(bot.workspacePath)
  if (existing && (existing.record.kind !== 'sleep' || existing.record.phase !== 'sleeping')) {
    throw new Error(`Bot has an unfinished ${existing.record.kind} maintenance journal (${existing.record.phase}); run /mbot recover first`)
  }
  const cohort = await resolveSleepCohort(runtime, bot, existing?.record.cohort)
  const barrier = await runtime.coordinator.acquireBarrier(bot.botId, 'wake', { signal })
  let fence, releaseWake = false
  try {
    fence = await fenceNativeWake(runtime, cohort.entries.filter(entry => entry.agent).map(entry => entry.agent))
    return await withBotLock(runtime, bot.workspacePath, signal, async () => {
      if (!isDeepStrictEqual((await readMaintenanceJournal(bot.workspacePath))?.record, existing?.record)) throw new Error('Sleep journal changed during wake')
      if (await readJournal(bot.workspacePath)) throw new Error('Managed turn journal is pending; run /mbot recover before wake')
      const paused = await lstat(join(bot.workspacePath, '.mbot/PAUSED')).then(() => true, error => {
        if (error.code === 'ENOENT') return false
        throw error
      })
      if (paused) throw new Error('Workspace is PAUSED; inspect status and /mbot resume before wake')
      const wasSleeping = Boolean(existing || runtime.coordinator.isSleeping(bot.botId))
      if (existing?.record.cohort) await captureSleepCohort(runtime, cohort, { saved: existing.record.cohort })
      for (const entry of cohort.entries) if (entry.state) await restoreContext(entry.state)
      signal.throwIfAborted()
      const head = gitHead(bot.workspacePath)
      const knowledge = readKnowledge(bot.workspacePath, head, bot.defaultRole)
      // Keep all admission closed until every original Session has been resolved
      // and verified. A failed wake retains the durable sleeping record.
      await fence.resume()
      signal.throwIfAborted()
      fence.check()
      if (existing) await clearMaintenanceJournal(bot.workspacePath)
      runtime.coordinator.clearSleeping(bot.botId)
      releaseWake = true
      const main = cohort.entries.find(entry => entry.kind === 'private')
      const queues = cohort.entries.filter(entry => entry.agent).map(entry => ({ sessionId: entry.sessionId,
        ...readAgentInboxCounts(entry.agent) }))
      return { kind: 'woken', wasSleeping, botId: bot.botId,
        sessionId: main?.sessionId ?? bot.mainSessionId ?? null, head, knowledgeVersion: knowledge.version,
        queued: { nextTurn: queues.reduce((sum, entry) => sum + entry.nextTurn, 0), nextStep: queues.reduce((sum, entry) => sum + entry.nextStep, 0) } }
    })
  } catch (error) {
    if (fence) await fence.retainPause()
    throw error
  } finally {
    barrier.release()
    if (fence) await fence.release(releaseWake)
  }
}

async function assertRecoverableSleepOwner(runtime, bot, record, { checkCoordinator = true } = {}) {
  if (!await isMaintenanceOwnerLive(record)) return
  if (!await isMaintenanceOwnerCurrentProcess(record)) {
    throw new Error(`Sleep maintenance owner (PID ${record.ownerPid}) is still alive in another process; wait for it to finish or restart that process before running /mbot recover`)
  }
  if (isMaintenanceActiveInProcess(record) || (checkCoordinator && runtime.coordinator.maintenance.has(bot.botId))) {
    throw new Error('Sleep maintenance owner is still alive; wait for it to finish')
  }
}

/**
 * Cold-recover an interrupted sleep maintenance journal (phase !== 'sleeping'):
 * - If Dreaming already advanced Git HEAD, never re-runs Dreaming; only completes
 *   context restoration and settles into clean idle/sleeping state.
 * - Rejects if the previous owner is still live in another process or actively
 *   running in this Host process; allows recovering stale in-process journals.
 */
export async function recoverSleepMaintenance(runtime, bot, options = {}) {
  const existing = await readMaintenanceJournal(bot.workspacePath)
  if (!existing || existing.record.kind !== 'sleep' || existing.record.phase === 'sleeping') return null
  const record = existing.record
  await assertRecoverableSleepOwner(runtime, bot, record)
  const cohort = record.cohort ? await resolveSleepCohort(runtime, bot, record.cohort) : null
  const barrier = await runtime.coordinator.acquireBarrier(bot.botId, 'sleep-recover', options)
  try {
    return await withBotLock(runtime, bot.workspacePath, options.signal, async () => {
      if (!isDeepStrictEqual((await readMaintenanceJournal(bot.workspacePath))?.record, record)) throw new Error('Sleep journal changed during recovery')
      await assertRecoverableSleepOwner(runtime, bot, record, { checkCoordinator: false })
      if (cohort) await captureSleepCohort(runtime, cohort, { saved: record.cohort })
      const currentHead = gitHead(bot.workspacePath)
      const dreamAlreadyCommitted = record.dreamSkipped !== true && Boolean(record.dreamCommit && gitHash.test(record.dreamCommit)
        && gitIsAncestor(bot.workspacePath, record.dreamCommit, currentHead))
      let agent = record.sessionId ? runtime.ctx.agents.get(record.sessionId) : undefined
      if (!agent && record.sessionId && runtime.ctx.get('sessionController')) {
        agent = await resolveNativeAgent(runtime.ctx, record.sessionId)
      }
      const state = agent ? runtime.states.get(agent) : undefined
      for (const current of cohort ? cohort.entries.map(entry => entry.state).filter(Boolean) : state ? [state] : []) {
        await runtime.ctx.sessions.flush(current.agent.session)
        await restoreContext(current)
      }
      await clearMaintenanceJournal(bot.workspacePath)
      runtime.coordinator.clearSleeping(bot.botId)
      return {
        kind: 'recovered',
        needed: true,
        maintenanceRecovered: true,
        sleepRecovered: true,
        maintenanceId: record.maintenanceId,
        dreamAlreadyCommitted,
        head: currentHead,
      }
    })
  } finally {
    barrier.release()
  }
}

/** Read-only effective config with source attribution; credentials are referenced/masked, never returned plaintext. */
export async function effectiveBotConfig(runtime, bot) {
  const ws = bot.workspacePath
  const workspace = resolveWorkspaceConfig(await readWorkspaceConfigFile(ws), process.env)
  const runtimeConfig = {
    workers: { value: runtime.workersEnabled, source: runtime.configSources.workers },
    compactMaxBytes: { value: runtime.compactMaxBytes, source: runtime.configSources.compactMaxBytes },
    ...(runtime.contextBudget ? { contextBudget: { value: runtime.contextBudget, source: runtime.configSources.contextBudget ?? 'default' } } : {}),
  }
  const credentialRefs = [
    { name: 'DEEPSEEK_API_KEY', present: Boolean(process.env.DEEPSEEK_API_KEY), source: process.env.DEEPSEEK_API_KEY ? 'env' : 'unset', masked: process.env.DEEPSEEK_API_KEY ? '[REDACTED]' : null },
  ]
  return { schemaVersion: 1, botId: bot.botId, workspace, runtime: runtimeConfig, credentialRefs }
}

export async function botOverview(runtime, bot) {
  const ws = bot.workspacePath
  let paused = null
  let failures = 0
  let head = null
  let knowledgeVersion = null
  let hasTurnJournal = false
  let maintenance = null
  let board = { todo: 0, doing: 0, blocked: 0, done: 0 }
  let memory = { lines: 0, chars: 0 }
  let workspaceExists = false
  let config = null
  let configError = null
  try {
    workspaceExists = (await lstat(ws)).isDirectory()
  } catch {}
  if (workspaceExists) {
    try { paused = (await readFile(join(ws, '.mbot/PAUSED'), 'utf8')).trim() } catch {}
    try { failures = Number((await readFile(join(ws, '.mbot/failures'), 'utf8')).trim()) || 0 } catch {}
    try {
      head = gitHead(ws)
      knowledgeVersion = readKnowledge(ws, head, bot.defaultRole).version
    } catch {}
    try { hasTurnJournal = Boolean(await readJournal(ws)) } catch { hasTurnJournal = true }
    try { maintenance = (await readMaintenanceJournal(ws))?.record ?? null } catch { maintenance = { kind: 'corrupt', phase: 'unknown' } }
    try {
      const boardText = await readFile(await safeRepoPath(ws, 'BOARD.md'), 'utf8')
      for (const row of parseBoardRows(boardText)) {
        if (row.state in board) board[row.state]++
      }
    } catch {}
    try {
      const memText = await readFile(await safeRepoPath(ws, 'MEMORY.md'), 'utf8')
      memory = { lines: countLines(memText), chars: countChars(memText) }
    } catch {}
    try { config = await effectiveBotConfig(runtime, bot) }
    catch (error) { configError = error?.message ?? String(error) }
  }
  const stateObj = [...runtime.states.values()].find(s => s.botId === bot.botId && !s.worker && !s.domainScope)
  const runtimeStatus = stateObj ? await runtime.status(stateObj.agent).catch(() => null) : null
  const contextBudget = stateObj ? await runtime.contextBudgetStatus(stateObj.agent).catch(() => stateObj.lastBudgetReport ?? null) : null
  const sleeping = runtime.coordinator.isSleeping(bot.botId) || (maintenance?.kind === 'sleep' && maintenance.phase === 'sleeping')
  const budgets = config ? {
    memoryLines: { used: memory.lines, limit: config.workspace.MBOT_MEMORY_MAX_LINES.value },
    memoryChars: { used: memory.chars, limit: config.workspace.MBOT_MEMORY_MAX_CHARS.value },
    boardMaxLines: config.workspace.MBOT_BOARD_MAX_LINES.value,
    timeoutSec: config.workspace.MBOT_TIMEOUT.value,
  } : null
  return {
    botId: bot.botId,
    name: bot.name,
    role: bot.defaultRole,
    workspacePath: ws,
    workspaceExists,
    mainSessionId: bot.mainSessionId ?? null,
    bindingState: bot.binding?.state ?? 'unbound',
    bindingError: bot.binding?.error ?? null,
    needsRepair: !workspaceExists || bot.binding?.state !== 'ready' || Boolean(paused) || hasTurnJournal || Boolean(configError) || Boolean(maintenance && !(maintenance.kind === 'sleep' && maintenance.phase === 'sleeping')),
    runtimeState: sleeping ? 'sleeping' : (runtimeStatus?.state ?? 'cold'),
    queued: runtimeStatus?.queued ?? { nextTurn: 0, nextStep: 0 },
    paused,
    failures,
    head,
    knowledgeVersion,
    hasTurnJournal,
    maintenancePhase: maintenance ? `${maintenance.kind}:${maintenance.phase}` : null,
    board,
    memory,
    budgets,
    ...(contextBudget ? { contextBudget } : {}),
    effectiveConfig: config,
    ...(configError ? { configError } : {}),
  }
}
