// Pure Node/Git proof shared by standalone helpers; no Harness peer imports.
import { isDeepStrictEqual } from 'node:util'
import { contextSnapshotType, contextHash, contentHash, knowledgeFiles, validateContextSnapshot } from './context-state.js'
import { readDomainView } from './domain-view.js'
import { validateDomainScope } from './domain-contract.js'
import { createGitBatchReader as createRawBatchReader } from '../core/repo/batch.js'

export { contextGit } from './context-git.js'
import { contextGit } from './context-git.js'

/** Batch-load Git objects and knowledge snapshots via core/repo/batch.js. */
export function createGitBatchReader(workspace) {
  const raw = createRawBatchReader(workspace)
  const knowledgeCache = new Map()
  const readKnowledgeAsync = async (commit, role, conversation) => {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(commit)) throw new Error('Invalid knowledge Git commit')
    const cacheKey = `${commit}:${role}:${conversation ? contextHash(validateDomainScope(conversation)) : 'private'}`
    if (knowledgeCache.has(cacheKey)) return knowledgeCache.get(cacheKey)
    if (conversation) {
      const knowledge = readDomainView(workspace, commit, conversation, role).knowledge
      knowledgeCache.set(cacheKey, knowledge)
      return knowledge
    }
    const files = knowledgeFiles(role)
    const objs = await Promise.all(files.map(path => raw.readBlob(`${commit}:${path}`)))
    const documents = files.map((path, index) => ({ path, blob: objs[index].oid, contentHash: raw.hashBlob(objs[index].oid, objs[index].body) }))
    const result = { schemaVersion: 1, role, documents, version: contextHash({ role, documents }) }
    knowledgeCache.set(cacheKey, result)
    return result
  }
  return { readObject: raw.readObject, readBlob: raw.readBlob, readKnowledge: readKnowledgeAsync, close: raw.close }
}

export function readKnowledge(workspace, commit, role, conversation) {
  if (conversation) return readDomainView(workspace, commit, conversation, role).knowledge
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(commit)) throw new Error('Invalid knowledge Git commit')
  const documents = knowledgeFiles(role).map(path => ({ path,
    blob: contextGit(workspace, 'rev-parse', `${commit}:${path}`).toString('utf8').trim(),
    contentHash: contentHash(contextGit(workspace, 'show', `${commit}:${path}`)),
  }))
  return { schemaVersion: 1, role, documents, version: contextHash({ role, documents }) }
}

/** Seal only a captured native snapshot; older turns retain their old format. */
export function sealContextAudit(meta, events, workspace, knownKnowledge) {
  const snapshots = events.filter(event => event.type === contextSnapshotType)
  if (!snapshots.length) {
    if (meta.runtime?.conversation && meta.success) throw new Error('Completed domain turn requires its context snapshot')
    return undefined
  }
  if (snapshots.length !== 1 || snapshots[0].ignorable !== true) throw new Error('Conflicting context snapshots in one turn')
  const event = snapshots[0], snapshot = validateContextSnapshot(event.data, event.seq)
  const start = events.find(item => item.type === 'turn/start' && item.data.turn === meta.runtime.turn)
  const end = events.findLast(item => item.type === 'turn/end' && item.data.turn === meta.runtime.turn)
  const conversation = meta.runtime.conversation
  if (conversation) {
    validateDomainScope(conversation)
    if (![4, 5, 6].includes(meta.runtime.journal_schema_version) || snapshot.schemaVersion !== 2
      || snapshot.candidateVersion !== ([5, 6].includes(meta.runtime.journal_schema_version) ? 1 : undefined)
      || snapshot.compactionPolicyVersion !== (meta.runtime.journal_schema_version === 6 ? 2 : undefined)
      || !isDeepStrictEqual(snapshot.knowledge.scope, conversation)) throw new Error('Domain context requires its original domain audit and scope')
  } else if (snapshot.schemaVersion !== 1 || [4, 5, 6].includes(meta.runtime.journal_schema_version)) throw new Error('Context audit dropped its domain identity')
  const knowledge = knownKnowledge ?? readKnowledge(workspace, meta.base_head, meta.bot, conversation)
  if (!start || !end || event.seq <= start.seq || event.seq >= end.seq
    || snapshot.botId !== meta.runtime.bot_id || snapshot.sessionId !== meta.runtime.session_id || snapshot.turn !== meta.runtime.turn
    || snapshot.runId !== meta.run_id || snapshot.memoryCommit !== meta.base_head || snapshot.role !== meta.bot
    || snapshot.compactionPolicyVersion !== meta.runtime.compaction_policy_version
    || !isDeepStrictEqual(snapshot.knowledge, knowledge)) throw new Error('Context snapshot contradicts its Git audit')
  return { schemaVersion: 1, snapshotSeq: event.seq, snapshotHash: contextHash(snapshot), snapshot }
}
