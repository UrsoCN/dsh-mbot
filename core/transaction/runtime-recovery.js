import { hasCurrentContract, hasWorkers, isDomainTurn, hasCandidates, hasDomainCompaction, validateCurrentTurn } from '../journal/contract.js'
// Recovery data orchestration; native proof interpretation is supplied by the Host.
import { join } from 'node:path'
import { lstat } from 'node:fs/promises'
import { gitSync } from '../repo/index.js'
import { atomicWriteSync } from './state.js'

export async function runRuntimeRecovery({ mode, file, workspace, commit, input }, hooks) {
  if (mode === 'audit-input') {
    const meta = JSON.parse(gitSync(input.workspace, ['show', `${input.result.head}:${input.result.meta}`], { safe: true }))
    const actors = hasWorkers(meta.runtime) ? hooks.verifyWorkerAudit(meta.runtime.actors, input.workers,
      { workspace: input.workspace, sessionId: input.header.sessionId, runId: input.result.runId, memoryCommit: meta.base_head }) : undefined
    await hooks.verifyRecoveryAudit(input.workspace, input.header, input.events, input.result, actors)
    return
  }
  const journal = await hooks.readJournal(workspace)
  const proof = await hooks.validateRecoveryProof(file, journal)
  async function derived(name, value) {
    const target = join(journal.scratch, name)
    let exists = false
    try { await lstat(target); exists = true } catch (error) { if (error.code !== 'ENOENT') throw error }
    if (exists) {
      if (await hooks.privateFile(target) !== value) throw new Error('Derived recovery inputs changed; preserve evidence and review')
      return
    }
    await atomicWriteSync(target, value, 0o600)
  }
  if (mode === 'materialize') {
    await derived('runtime-recovery.events.jsonl', proof.input.events.map(event => JSON.stringify(event) + '\n').join(''))
    await derived('runtime-recovery.finish.json', JSON.stringify({ kind: 'finish', token: journal.token, ...proof.input.finish }))
    if (hasWorkers(journal)) await derived('runtime-recovery.ledger.json', JSON.stringify({ ...journal, phase: 'abandoned', actors: proof.input.actors }))
  } else if (mode === 'audit-existing') {
    const intent = JSON.parse(await hooks.privateFile(join(journal.scratch, 'commit-intent.json')))
    const meta = JSON.parse(await hooks.privateFile(join(journal.scratch, 'meta.json')))
    const header = JSON.parse(await hooks.privateFile(join(journal.scratch, 'header.json')))
    const result = { head: commit, runId: journal.runId, meta: intent.meta, success: meta.success, outcome: meta.outcome, failureCountEffect: meta.failure_count_effect }
    await hooks.verifyRecoveryAudit(workspace, header, proof.input.events, result, proof.input.actors?.map(({ token, ...actor }) => actor))
  } else if (mode !== 'validate') throw new Error('Invalid Runtime recovery operation')
}
