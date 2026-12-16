import { journalNativeType } from '../core/journal/native.js'
import { domainHistoryAuthority } from '../core/conversation/compaction.js'
import { conversationContextFields, validateProfileSnapshot } from '../core/conversation/profile.js'
import { appendPluginRecord, foldSurface } from '@deepseek-ai/dsh-session-store'
import { contextSnapshotType, contextHash, contextReferences, validateKnowledge } from './context-state.js'
import { verifyWorkerAudit } from './worker-recovery-proof.js'
import { readContextEvidence, contextEvidence } from './context-restore.js'
import { conversationForSession } from './conversations.js'
import { conversationViewScope } from './conversation-view.js'
class ContextObservationChanged extends Error {
  name = 'ContextObservationChanged'
  code = 'MBOT_CONTEXT_OBSERVATION_CHANGED'
}

/** Recovery may inspect a retired Bot without making it an active Runtime state. */
export async function recoverCompactionCatalog(runtime, bot, agent, log, { withAuthority = false } = {}) {
  if (!runtime.recoveries.has(bot.botId) || runtime.closed || log.session.id !== agent.id || log.session.cwd !== bot.workspacePath) throw new Error('Detached compaction evidence requires its held recovery owner')
  const reg = conversationForSession(runtime.ctx.mbot.registry(), agent.id)
  let restored
  try {
    restored = await readContextEvidence(bot.workspacePath, { botId: bot.botId, log,
      ...(reg ? { conversation: conversationViewScope(reg) } : {}) })
  } catch {
    throw new Error('Detached compaction catalog does not match native/Git evidence')
  }
  const catalog = contextEvidence(restored, log, bot.botId, foldSurface)
  if (restored.checkpoint?.actors) {
    const checkpoint = restored.checkpoint
    const start = log.events.find(event => event.type === 'turn/start' && event.data.turn === checkpoint.turn)
    const end = log.events.find(event => event.type === 'turn/end' && event.data.turn === checkpoint.turn)
    const workers = await runtime.workerLogs(log.events.filter(event => event.seq >= start.seq && event.seq <= end.seq))
    verifyWorkerAudit(checkpoint.actors, workers, { workspace: bot.workspacePath, sessionId: agent.id,
      runId: checkpoint.snapshot.runId, memoryCommit: checkpoint.snapshot.memoryCommit })
  }
  return withAuthority ? { catalog, authority: restored.domainTurns ? domainHistoryAuthority(log.events, restored.domainTurns) : undefined } : catalog
}

export async function captureContext(state, record) {
  const { agent, runtime } = state, snapshot = record.lease.snapshot
  if (record.lease.journalContract) appendPluginRecord(agent.session, journalNativeType, {
    schemaVersion: 1, ...record.lease.identity, journalContract: record.lease.journalContract, journalProof: record.lease.journalProof,
  })
  validateKnowledge(snapshot.knowledge, snapshot.role)
  validateProfileSnapshot(state.profile, snapshot)
  if (record.lease.identity.botId !== state.profile.botId || record.lease.identity.sessionId !== state.profile.sessionId) throw new Error('Turn context changed its conversation owner')
  if (state.checkpoint && state.checkpoint.commit !== snapshot.head) await restoreContext(state)
  const prior = state.checkpoint
  const previous = prior ? { schemaVersion: 1, snapshotHash: prior.snapshotHash, knowledgeVersion: prior.snapshot.knowledge.version,
    contextEpoch: prior.snapshot.contextEpoch, commit: prior.commit } : null
  for (;;) {
    record.signal.throwIfAborted()
    const surface = await runtime.ctx.sessionQuery.readSurface(agent.id)
    const throughSeq = surface.capturedThroughSeq ?? -1
    if (throughSeq !== agent.session.seq - 1) continue
    if (surface.session.id !== agent.id || surface.session.cwd !== snapshot.workspace) throw new Error('Context capture Session identity changed')
    const data = { ...conversationContextFields(state.profile),
      ...(record.lease.journalContract ? { journalContract: record.lease.journalContract, journalProof: record.lease.journalProof } : {}),
      turn: record.turn, runId: record.lease.identity.runId, role: snapshot.role, memoryCommit: snapshot.head, knowledge: snapshot.knowledge,
      ...(record.lease.compactionPolicyVersion ? { compactionPolicyVersion: record.lease.compactionPolicyVersion } : {}),
      ...(snapshot.candidateVersion !== undefined ? { candidateVersion: snapshot.candidateVersion } : {}),
      contextEpoch: previous === null ? 1 : previous.contextEpoch + (previous.knowledgeVersion === snapshot.knowledge.version ? 0 : 1),
      previous, sourceCut: { throughSeq, events: contextReferences(surface.events) },
      input: record.messages.map(message => ({ messageId: message.id, hash: contextHash(message) })) }
    const seq = appendPluginRecord(agent.session, contextSnapshotType, data)
    record.context = { schemaVersion: 1, snapshotSeq: seq, snapshotHash: contextHash(data), snapshot: data }
    return
  }
}

/** Readers and their native flushes must drain before a Runtime handoff. */
export function restoreContext(state, options = {}) {
  if (state.closing || state.runtime.closed) return Promise.reject(new Error('MBot context owner is unavailable'))
  const operation = state.contextOperations.then(() => restoreContextNow(state, options))
  state.contextOperations = operation.catch(() => {})
  return operation
}

/** Internal mutation only at initialization, admission or recovery boundaries. */
async function restoreContextNow(state, { update = true } = {}, attempt = 0) {
  const { runtime, agent, botId } = state
  if (state.closing || runtime.closed) throw new Error('MBot context owner is unavailable')
  const log = await runtime.ctx.sessionQuery.readSession(agent.id)
  const workspace = runtime.ctx.mbot.bot({ botId }).workspacePath
  if (log.session.id !== agent.id || log.session.cwd !== workspace) throw new Error('Context restore Session identity changed')
  let retry = false
  try {
    let restored
    try {
      restored = await readContextEvidence(workspace, { botId, log, ...(state.domainScope ? { conversation: state.domainScope } : {}) })
    } catch (error) {
      if (error.code === 'MBOT_CONTEXT_OBSERVATION_CHANGED' && agent.session.seq - 1 > (log.events.at(-1)?.seq ?? -1)) {
        throw new ContextObservationChanged('Native/Git observations crossed a new context commit')
      }
      throw new Error('Context checkpoint does not match native/Git evidence; preserve it for recovery', { cause: error })
    }
    const checkpoint = restored.checkpoint
    const compactions = contextEvidence(restored, log, botId, foldSurface)
    if (checkpoint) {
      if (checkpoint.actors) {
        const start = log.events.find(event => event.type === 'turn/start' && event.data.turn === checkpoint.turn)
        const end = log.events.find(event => event.type === 'turn/end' && event.data.turn === checkpoint.turn)
        const events = log.events.filter(event => event.seq >= start.seq && event.seq <= end.seq)
        const workers = await runtime.workerLogs(events)
        verifyWorkerAudit(checkpoint.actors, workers, { workspace, sessionId: agent.id,
          runId: checkpoint.snapshot.runId, memoryCommit: checkpoint.snapshot.memoryCommit })
      }
    }
    // A restored snapshot becomes effective only after native persistence confirms it.
    await runtime.ctx.sessions.flush(agent.session)
    if (state.closing || runtime.closed) throw new Error('MBot context owner is unavailable')
    const verified = checkpoint ? (({ actors, ...value }) => value)(checkpoint) : null
    if (update) {
      state.checkpoint = verified; state.compactionCatalog = compactions
      if (state.domainScope) {
        const turns = restored.domainTurns ?? []
        state.domainVerifiedEvents = new Map(log.events.filter(event => turns.some(turn => event.seq >= turn.startSeq && event.seq <= turn.endSeq))
          .map(event => [event.seq, contextHash(event)]))
      }
    }
    return verified
  } catch (error) {
    if (error instanceof ContextObservationChanged) {
      if (attempt < 2) retry = true
      else throw error
    }
    else {
      if (!state.closing && !runtime.closed) state.error ??= error
      throw error
    }
  }
  if (retry) return restoreContextNow(state, { update }, attempt + 1)
}
