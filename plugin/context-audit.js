import { isDomainTurn, hasCandidates, hasDomainCompaction } from '../core/journal/contract.js'
// Pure Node/Git proof shared by standalone helpers; no Harness peer imports.
import { isDeepStrictEqual } from 'node:util'
import { contextSnapshotType, contextHash, contentHash, validateContextSnapshot } from './context-state.js'
import { validateDomainScope } from './domain-contract.js'

export { contextGit } from './context-git.js'
import { contextGit } from './context-git.js'

export { createConversationKnowledgeReader as createGitBatchReader, readKnowledgeAtScope as readKnowledge } from '../core/conversation/knowledge.js'
import { readKnowledgeAtScope as readKnowledge } from '../core/conversation/knowledge.js'

/** Seal only a captured native snapshot; older turns retain their old format. */
export function sealContextAudit(meta, events, workspace, knownKnowledge) {
  const snapshots = events.filter(event => event.type === contextSnapshotType)
  if (!snapshots.length) {
    if (meta.runtime?.conversation && meta.success) throw new Error('Completed domain turn requires its context snapshot')
    return undefined
  }
  if (snapshots.length !== 1 || snapshots[0].ignorable !== true) throw new Error('Conflicting context snapshots in one turn')
  const event = snapshots[0], snapshot = validateContextSnapshot(event.data, event.seq)
  if (!isDeepStrictEqual(snapshot.journalContract, meta.runtime.journal_contract) || !isDeepStrictEqual(snapshot.journalProof, meta.runtime.journal_proof)) throw new Error('Context audit dropped or changed its native journal contract')
  const start = events.find(item => item.type === 'turn/start' && item.data.turn === meta.runtime.turn)
  const end = events.findLast(item => item.type === 'turn/end' && item.data.turn === meta.runtime.turn)
  const conversation = meta.runtime.conversation
  if (conversation) {
    validateDomainScope(conversation)
    if (!isDomainTurn(meta.runtime) || snapshot.schemaVersion !== 2
      || snapshot.candidateVersion !== (hasCandidates(meta.runtime) ? 1 : undefined)
      || snapshot.compactionPolicyVersion !== (hasDomainCompaction(meta.runtime) ? 2 : undefined)
      || !isDeepStrictEqual(snapshot.knowledge.scope, conversation)) throw new Error('Domain context requires its original domain audit and scope')
  } else if (snapshot.schemaVersion !== 1 || isDomainTurn(meta.runtime)) throw new Error('Context audit dropped its domain identity')
  const knowledge = knownKnowledge ?? readKnowledge(workspace, meta.base_head, meta.bot, conversation)
  if (!start || !end || event.seq <= start.seq || event.seq >= end.seq
    || snapshot.botId !== meta.runtime.bot_id || snapshot.sessionId !== meta.runtime.session_id || snapshot.turn !== meta.runtime.turn
    || snapshot.runId !== meta.run_id || snapshot.memoryCommit !== meta.base_head || snapshot.role !== meta.bot
    || snapshot.compactionPolicyVersion !== meta.runtime.compaction_policy_version
    || !isDeepStrictEqual(snapshot.knowledge, knowledge)) throw new Error('Context snapshot contradicts its Git audit')
  return { schemaVersion: 1, snapshotSeq: event.seq, snapshotHash: contextHash(snapshot), snapshot }
}
