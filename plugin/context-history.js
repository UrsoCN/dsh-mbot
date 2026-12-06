import { verifyNativeJournal } from '../core/journal/native.js'
import { hasCurrentContract, validateCurrentTurn, validateCurrentAudit, validateTurnAnchor, isDomainTurn, hasWorkers, hasCandidates, hasDomainCompaction, validateContract } from '../core/journal/contract.js'
// Ordered context history verifies each audit through its declared current or frozen reader.
// Shared native/Git evidence reader for checkpoint restore and domain maintenance.
import { isDeepStrictEqual } from 'node:util'
import { contextSnapshotType, contextAuditEvent, contextHash, verifyContextCut } from './context-state.js'
import { contextGit, createGitBatchReader, sealContextAudit } from './context-audit.js'
import { verifyRecoveryAudit } from './recovery-audit.js'
import { readJournal } from './recovery-proof.js'
import { validateDomainScope } from '../core/journal/ownership.js'
import { domainHistoryAuthority, verifyCompactionSources, sealCompactionAudit, compactInputType, compactOutputType } from './../core/conversation/compaction.js'
import { readDomainCompactAudits } from './dsh-adapter/maintenance-evidence.js'
import { readMaintenanceJournal } from './../core/maintenance/journal.js'

export async function readContextEvidence(workspace, { botId, log, conversation }, { head = 'HEAD', requireSettled = false, includeAudits = false } = {}) {
  if (head !== 'HEAD' && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(head)) throw new Error('Context restore requires an exact Git commit')
  if (conversation) {
    validateDomainScope(conversation)
    if (conversation.botId !== botId || conversation.sessionId !== log.session.id) throw new Error('Context restore changed its domain ownership')
  }
  const journal = await readJournal(workspace)
  if (requireSettled && journal) throw new Error('Dreaming requires every data turn to be settled')
  if (journal && (!(hasCurrentContract(journal) ? validateCurrentTurn(journal) : [1, 2, 3, 4, 5, 6].includes(journal.schemaVersion)) || typeof journal.runId !== 'string')) throw new Error('Unknown turn journal while restoring context')
  // Single-pass index of native events by turn to eliminate O(T * E) scans.
  const snapshots = new Map()
  const turnStarts = new Map()
  const turnEnds = new Map()
  const eventsByTurn = new Map()
  let activeTurn = null
  for (const event of log.events) {
    if (event.type === contextSnapshotType) snapshots.set(event.data.turn, event)
    if (event.type === 'turn/start') {
      activeTurn = event.data.turn
      turnStarts.set(activeTurn, event)
      if (!eventsByTurn.has(activeTurn)) eventsByTurn.set(activeTurn, [])
    }
    if (activeTurn !== null && contextAuditEvent(event)) {
      eventsByTurn.get(activeTurn).push(event)
    }
    if (event.type === 'turn/end') {
      turnEnds.set(event.data.turn, event)
      if (activeTurn === event.data.turn) activeTurn = null
    }
  }
  // Single git log invocation captures commit hash, parent hash, full body, and added transcript files.
  const history = contextGit(workspace, '--no-replace-objects', 'log', '--no-merges', '--format=%x1e%H%x1f%P%x1f%B%x1f', '--name-only', '-z', '--diff-filter=A', head, '--', 'transcripts').toString('utf8')
  const entries = []
  for (const chunk of history.split('\x1e')) {
    if (!chunk) continue
    const parts = chunk.split('\x1f')
    if (parts.length < 4) continue
    const [head, parentHash, rawCommitBody, filesPart] = parts
    const commitBody = rawCommitBody.endsWith('\n') ? rawCommitBody : `${rawCommitBody}\n`
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(head)) continue
    for (const field of filesPart.split('\0')) {
      const value = field.replace(/^\n+/u, '')
      if (/^transcripts\/\d{4}-\d{2}-\d{2}\/\d{8}T\d{6}Z-turn-[a-f0-9]{16}\.meta\.json$/u.test(value)) {
        entries.push({ head, parentHash: parentHash.trim(), commitBody, value })
      }
    }
  }
  const gitBatch = createGitBatchReader(workspace)
  let checkpoint = null
  const proofs = [], audits = []
  try {
    for (const entry of entries) {
      const { head, parentHash, commitBody, value } = entry
      const metaObj = await gitBatch.readBlob(`${head}:${value}`)
      const meta = JSON.parse(metaObj.body.toString('utf8'))
      if (meta.runtime?.bot_id !== botId || meta.runtime.session_id !== log.session.id) continue
      verifyNativeJournal(meta, eventsByTurn.get(meta.runtime.turn) ?? [])
      if (meta.runtime.journal_contract || meta.runtime.journal_proof) validateCurrentAudit(meta)
      if (!isDeepStrictEqual(meta.runtime.conversation, conversation)) throw new Error('Context audit changed its registered conversation')
      // Git can have committed before counters/permit settlement. That run's
      // checkpoint stays unpublished until its original journal is resolved.
      if (journal?.runId === meta.run_id) continue
      if (!meta.runtime.context) {
        if (snapshots.has(meta.runtime.turn)) throw new Error('Audited turn dropped its captured context proof')
        continue
      }
      const snapshot = snapshots.get(meta.runtime.turn)
      if (!snapshot) {
        if (meta.runtime.context.snapshotSeq > (log.events.at(-1)?.seq ?? -1)) {
          throw Object.assign(new Error('Context observations crossed a new commit'), { code: 'MBOT_CONTEXT_OBSERVATION_CHANGED' })
        }
        throw new Error('Audited context snapshot is missing from the native Session')
      }
      const start = turnStarts.get(meta.runtime.turn)
      const end = turnEnds.get(meta.runtime.turn)
      if (start && !end) throw Object.assign(new Error('Context observations crossed a turn completion'), { code: 'MBOT_CONTEXT_OBSERVATION_CHANGED' })
      if (!start || !end) throw new Error('Audited context turn is incomplete')
      const events = eventsByTurn.get(meta.runtime.turn) ?? []
      const knowledge = await gitBatch.readKnowledge(meta.base_head, meta.bot, conversation)
      const sealed = sealContextAudit(meta, events, workspace, knowledge)
      let messages = events.filter(event => event.type === 'user/message').map(event => event.data)
      if (conversation) {
        // Failed admission may never append user/message. The captured native
        // Inbox cut is still the initial reply-target authority for that turn.
        const accepted = new Map()
        for (const event of log.events) if (event.seq <= snapshot.data.sourceCut.throughSeq && event.type === 'agent/inbox/spliced') {
          for (const message of event.data.inserted) accepted.set(message.id, message)
        }
        messages = snapshot.data.input.map(input => {
          const message = accepted.get(input.messageId)
          if (!message || contextHash(message) !== input.hash) throw new Error('Domain reply input is missing from its captured native cut')
          return message
        })
      }
      const result = { head, meta: value, runId: meta.run_id, success: meta.success, outcome: meta.outcome, failureCountEffect: meta.failure_count_effect }
      verifyRecoveryAudit(workspace, { botId, sessionId: log.session.id, turn: meta.runtime.turn, ...(conversation ? { conversation } : {}),
        ...(meta.runtime.reply ? { messages } : {}) }, events, result, meta.runtime.actors,
        { meta, parentHash, commitBody: commitBody.replace(/\n$/u, '') + '\n\n', knowledge, sealedContext: sealed })
      if (!isDeepStrictEqual(sealed, meta.runtime.context)) throw new Error('Git context seal contradicts its native snapshot')
      if (includeAudits) audits.push({ commit: head, path: value, meta })
      proofs.push({ ...sealed, commit: head, meta: value, actors: meta.runtime.actors, turn: meta.runtime.turn,
        ...(meta.runtime.compactions?.length ? { compactions: meta.runtime.compactions } : {}) })
    }
  } finally {
    gitBatch.close()
  }
  proofs.sort((left, right) => left.turn - right.turn)
  const seen = new Set()
  for (const proof of proofs) {
    if (seen.has(proof.turn)) throw new Error('Multiple Git audits claim the same context turn')
    seen.add(proof.turn)
    const previous = checkpoint === null ? null : { schemaVersion: 1, snapshotHash: checkpoint.snapshotHash,
      knowledgeVersion: checkpoint.snapshot.knowledge.version, contextEpoch: checkpoint.snapshot.contextEpoch, commit: checkpoint.commit }
    if (!isDeepStrictEqual(proof.snapshot.previous, previous)) throw new Error('Context checkpoint chain changed or is incomplete')
    checkpoint = proof
  }
  const domainTurns = conversation ? proofs.map(proof => ({ turn: proof.turn, startSeq: turnStarts.get(proof.turn).seq,
    endSeq: turnEnds.get(proof.turn).seq, commit: proof.commit })) : undefined
  const compactions = proofs.flatMap(proof => proof.compactions ?? [])
  if (conversation) {
    compactions.push(...await readDomainCompactAudits(workspace, conversation, log, head, domainTurns,
      proofs.map(proof => ({ seq: proof.snapshotSeq, hash: proof.snapshotHash }))))
    compactions.sort((a, b) => a.native.startSeq - b.native.startSeq)
    if (new Set(compactions.map(proof => proof.compactionId)).size !== compactions.length) throw new Error('Duplicate domain compaction ownership')
    const pending = (await readMaintenanceJournal(workspace))?.record
    const supportedPending = pending?.kind === 'domain-compact' && pending.botId === botId && pending.sessionId === log.session.id
    for (const event of log.events.filter(event => event.type === 'compaction/start' && event.data.turn === null)) {
      const id = event.data.compactionId
      if (compactions.some(proof => proof.compactionId === id)) continue
      if (supportedPending && event.seq > pending.baselineSeq) continue
      if (log.events.some(item => [compactInputType, 'compaction/summary'].includes(item.type) && item.data.compactionId === id)
        || !log.events.some(item => item.type === 'compaction/end' && item.data.compactionId === id && item.data.error)) {
        throw new Error('Standalone domain compaction has no committed maintenance audit')
      }
    }
    const authority = domainHistoryAuthority(log.events, domainTurns), trusted = new Map()
    for (const proof of compactions) {
      if (!isDeepStrictEqual(proof.input.conversation, conversation)) throw new Error('Restored summary changed its conversation scope')
      verifyCompactionSources(proof, log.events, trusted, authority)
      trusted.set(proof.compactionId, proof)
    }
  }
  return { checkpoint, snapshots: proofs.map(proof => ({ seq: proof.snapshotSeq, hash: proof.snapshotHash })),
    compactions,
    ...(conversation ? { domainTurns } : {}),
    ...(includeAudits ? { audits: audits.sort((a, b) => a.meta.runtime.turn - b.meta.runtime.turn) } : {}) }
}

// Host supplies the official fold; plain Node helpers load this reader without SDK imports.
export function contextEvidence(restored, log, botId, foldSurface) {
  if (typeof foldSurface !== 'function') throw new Error('Context history requires the native surface fold')
  for (const reference of restored.snapshots) {
    const event = log.events.find(event => event.seq === reference.seq && event.type === contextSnapshotType)
    if (!event || contextHash(event.data) !== reference.hash) throw new Error('Restored context snapshot identity changed')
    const prefix = log.events.filter(item => item.seq <= event.data.sourceCut.throughSeq)
    verifyContextCut(event.data, log.events, foldSurface(prefix).nodes)
  }
  const compactions = new Map()
  const authority = restored.domainTurns ? domainHistoryAuthority(log.events, restored.domainTurns) : undefined
  for (const proof of restored.compactions ?? []) {
    verifyCompactionSources(proof, log.events, compactions, authority)
    compactions.set(proof.compactionId, proof)
  }
  // Also restore verified standalone maintenance compactions (turn === null) from native log.
  // Rejected unmanaged compactNow attempts produce a compaction/start+end(error) with no
  // summary and no MBot compact-input; skip those failed non-replacement attempts while
  // still validating every standalone compaction that produced MBot input or a summary.
  if (botId && !restored.domainTurns) {
    const standaloneStarts = log.events.filter(event => event.type === 'compaction/start' && event.data.turn === null)
    const ownedIds = new Set(standaloneStarts
      .filter(start => {
        const id = start.data.compactionId
        const hasInput = log.events.some(event => event.type === compactInputType && event.data.compactionId === id)
        const hasSummary = log.events.some(event => event.type === 'compaction/summary' && event.data.compactionId === id)
        const end = log.events.find(event => event.type === 'compaction/end' && event.data.compactionId === id)
        return hasInput || hasSummary || !end?.data.error
      })
      .map(start => start.data.compactionId))
    if (ownedIds.size) {
      const standaloneEvents = log.events.filter(event =>
        (event.type === 'compaction/start' && ownedIds.has(event.data.compactionId))
        || (event.type === 'compaction/end' && ownedIds.has(event.data.compactionId))
        || (event.type === 'compaction/summary' && ownedIds.has(event.data.compactionId))
        || (event.type === 'user/message' && event.data.source?.kind === 'compact-checkpoint' && ownedIds.has(event.data.source.compactionId))
        || ([compactInputType, compactOutputType].includes(event.type) && ownedIds.has(event.data.compactionId)))
      const standaloneMeta = { run_id: 'maintenance', base_head: '', runtime: { bot_id: botId, session_id: log.session.id, turn: null } }
      const standaloneProofs = sealCompactionAudit(standaloneMeta, standaloneEvents, { standalone: true }) ?? []
      for (const proof of standaloneProofs) {
        verifyCompactionSources(proof, log.events, compactions)
        compactions.set(proof.compactionId, proof)
      }
    }
  }
  return compactions
}
