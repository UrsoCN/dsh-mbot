import { verifyNativeJournal } from '../../core/journal/native.js'
import { hasCurrentContract, hasWorkers, isDomainTurn, hasCandidates, hasDomainCompaction, validateCurrentTurn } from '../../core/journal/contract.js'
// Translate native DSH events into the execution fact consumed by the core.
// Plain Node helpers also use this adapter; it must not load a DSH profile.
import { createManagedOutcome, readManagedOutcome } from '../../core/transaction/outcome.js'

const cancellationCodes = new Set(['ABORTED', 'ABORTED_BEFORE_DISPATCH', 'APPROVAL_CANCELLED'])

export function computeExecutionFault(events) {
  for (const event of events) {
    if (event.type === 'assistant/message' || event.type === 'assistant/attempt') {
      const stream = event.data?.stream
      for (const item of Array.isArray(stream) ? stream : []) {
        const reason = item?.chunk?.type === 'finish' ? item.chunk.reason : null
        if (reason?.kind === 'max-tokens' || reason?.kind === 'error' && !cancellationCodes.has(reason.failure?.code)) return true
      }
    } else if (event.type === 'tool/result' && event.data?.message?.isError === true && !cancellationCodes.has(event.data?.error?.code)) return true
  }
  return false
}

const actorFault = actors => Array.isArray(actors) && actors.some(actor => actor?.native?.executionFault === true)

export function computeManagedOutcome(meta, events, version) {
  verifyNativeJournal(meta, events)
  const outcome = readManagedOutcome(meta, version)
  if (meta.runtime?.execution_fault !== (computeExecutionFault(events) || actorFault(meta.runtime?.actors))) throw new Error('native execution fault mismatch')
  return outcome
}

export function createManagedMeta(meta, header, journal, events, reply) {
  const executionFault = computeExecutionFault(events) || actorFault(journal.actors)
  const requestIds = [...header.requestIds]
  for (const event of events) {
    const source = event.type === 'user/message' ? event.data.source : undefined
    if (!['user', 'retry'].includes(source?.kind)) continue
    const id = source.rpcId ?? source.requestId
    if (typeof id === 'string' && id.length > 0) requestIds.push(id)
  }
  const result = { ...meta, ...createManagedOutcome(meta, journal.schemaVersion, executionFault, hasCurrentContract(journal)), runtime: {
    kind: 'managed-turn', schemaVersion: 1,
    ...(hasCurrentContract(journal) ? { journal_contract: journal.journalContract, journal_proof: journal.journalProof, journal_schema_version: 1 } : {}), outcome_schema_version: 1, execution_fault: executionFault,
    bot_id: header.botId, session_id: header.sessionId, turn: header.turn, request_ids: [...new Set(requestIds)],
    ...(reply == null ? {} : { writer_scope: 'agent-runtime', journal_schema_version: journal.schemaVersion, reply }),
    ...(hasWorkers(journal) ? { actors: journal.actors.map(({ token, ...actor }) => actor) } : {}),
  } }
  computeManagedOutcome(result, events, journal.schemaVersion)
  return result
}
