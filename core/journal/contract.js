// Current durable contract. Format version describes storage, never a capability ladder.
import { isDeepStrictEqual } from 'node:util'
import { readFileSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import { contextHash } from '../conversation/hash.js'

export const journalFormat = 'mbot-journal'
const policies = Object.freeze({
  'private-data': ['data-turn', false, false, false],
  'private-foreground': ['agent-turn', false, false, false],
  'private-workers': ['agent-turn', false, true, false],
  'domain-readonly': ['agent-turn', true, false, false],
  'domain-candidates': ['agent-turn', true, false, true],
  'domain-compaction': ['agent-turn', true, false, true],
  'private-compact': ['maintenance', false, false, false],
  'bot-sleep': ['maintenance', false, false, false],
  'domain-dream': ['maintenance', true, false, true],
  'domain-compact': ['maintenance', true, false, false],
})
export function journalContract(policy) {
  const spec = policies[policy]
  if (!spec) throw new Error('Unsupported journal policy')
  const proofs = spec[0] === 'maintenance' ? ['stage-intent-v1', 'native-cut-v1', 'knowledge-v1', 'native-flush-v1']
    : ['input-identity-v1', 'repo-locks-v1', 'git-intent-v1', 'outcome-v1']
  if (spec[0] === 'agent-turn') proofs.push('native-turn-v1', 'context-if-captured-v1', 'compaction-if-captured-v1', 'native-flush-v1')
  if (spec[1]) proofs.push('domain-scope-v1', 'domain-knowledge-v2')
  if (spec[2]) proofs.push('scoped-workers-v1')
  if (spec[3]) proofs.push('domain-candidates-v1')
  return Object.freeze({ format: journalFormat, version: 1, lifecycle: spec[0], policy, proofs: Object.freeze(proofs) })
}
export const hasCurrentContract = value => value?.journalContract !== undefined || value?.journalProof !== undefined || value?.format !== undefined
export function validateContract(contract) {
  if (!isDeepStrictEqual(contract, journalContract(contract?.policy))) throw new Error('Unsupported journal lifecycle contract')
  return contract
}
export function rejectCurrentInHistory(value) {
  if (hasCurrentContract(value) || value?.runtime?.journal_contract !== undefined || value?.runtime?.journal_proof !== undefined) throw new Error('Current journal cannot enter a historical reader')
}
// These selectors read the persisted contract directly. Historical selection is explicit
// and confined to existing v1–v6 facts; no record is normalized to an older wire format.
export function turnPolicy(value) {
  if (hasCurrentContract(value)) {
    if (value.schemaVersion !== 1 || value.format !== journalFormat) throw new Error('Current journal policy cannot be downgraded')
    return validateContract(value.journalContract).policy
  }
  if (value?.journal_contract !== undefined) {
    if (value.journal_schema_version !== 1) throw new Error('Current audit policy cannot be downgraded')
    return validateContract(value.journal_contract).policy
  }
  const version = value?.journal_schema_version ?? value?.schemaVersion
  return ({ 1: 'private-foreground', 2: 'private-foreground', 3: 'private-workers', 4: 'domain-readonly', 5: 'domain-candidates', 6: 'domain-compaction' })[version]
}
export const isDomainTurn = value => ['domain-readonly', 'domain-candidates', 'domain-compaction'].includes(turnPolicy(value))
export const hasWorkers = value => turnPolicy(value) === 'private-workers'
export const hasCandidates = value => ['domain-candidates', 'domain-compaction'].includes(turnPolicy(value))
export const hasDomainCompaction = value => turnPolicy(value) === 'domain-compaction'
export function selectTurnContract(header) {
  let policy
  if (header.conversation) policy = { 'domain-foreground': 'domain-readonly', 'domain-candidates': 'domain-candidates', 'domain-compaction': 'domain-compaction' }[header.runtimeOwnership?.mode]
  else policy = (header.writerScope ?? 'data-subprocesses') === 'data-subprocesses' ? 'private-data'
    : header.runtimeOwnership?.mode === 'foreground-workers' ? 'private-workers' : 'private-foreground'
  return journalContract(policy)
}
const immutableTurn = record => {
  const { phase, actors, journalProof, ...identity } = record
  return identity
}
export function createTurnProof(record, header) {
  return { version: 1, contractHash: contextHash(record.journalContract), headerHash: contextHash(header), identityHash: contextHash(immutableTurn(record)) }
}
export function validateCurrentTurn(record, header) {
  validateContract(record.journalContract)
  if (!/^\d{8}T\d{6}Z-turn-[a-f0-9]{16}$/u.test(record.runId ?? '') || !/^[a-f0-9]{64}$/u.test(record.token ?? '')
    || typeof record.workspace !== 'string' || !record.workspace.startsWith('/') || typeof record.scratch !== 'string'
    || !/^[a-f0-9]{40,64}$/u.test(record.baseHead ?? '') || typeof record.baseRef !== 'string'
    || typeof record.gitDir !== 'string' || !record.gitDir.startsWith('/') || typeof record.gitInode !== 'string' || !record.gitInode
    || typeof record.lockInodes !== 'string' || !record.lockInodes || record.scratchFormatVersion !== 1
    || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(record.bootId ?? '')
    || !Number.isSafeInteger(record.pid) || record.pid < 1 || !/^[0-9]+$/u.test(record.pidStart ?? '')
    || !Number.isSafeInteger(record.ownerPid) || record.ownerPid < 0 || record.ownerPid > 0 && !/^[0-9]+$/u.test(record.ownerStart ?? '')
    || !Number.isSafeInteger(record.turn) || record.turn < 1 || typeof record.botId !== 'string' || !record.botId || typeof record.sessionId !== 'string' || !record.sessionId
    || !/^[a-z][a-z0-9_-]{0,31}$/u.test(record.role ?? '') || record.role === 'human'
    || typeof record.startedAt !== 'string' || !Number.isFinite(record.startedMs) || record.startedMs <= 0
    || !Number.isSafeInteger(record.baseFailures) || record.baseFailures < 0 || !Number.isFinite(record.expiresAt) || record.expiresAt <= record.startedMs
    || record.format !== journalFormat || record.schemaVersion !== 1 || !['data-turn', 'agent-turn'].includes(record.journalContract.lifecycle)
    || !['active', 'abandoned', 'committing', 'committed'].includes(record.phase)
    || record.writerScope !== (record.journalContract.lifecycle === 'data-turn' ? 'data-subprocesses' : 'agent-runtime')
    || !/^[a-f0-9]{64}$/u.test(record.journalProof?.headerHash ?? '')
    || record.journalProof?.version !== 1 || record.journalProof.contractHash !== contextHash(record.journalContract)
    || record.journalProof.identityHash !== contextHash(immutableTurn(record))) throw new Error('Invalid current turn journal proof')
  if (header && (!isDeepStrictEqual(record.journalContract, selectTurnContract(header))
    || record.journalProof.headerHash !== contextHash(header))) throw new Error('Turn contract contradicts its captured input')
  if (isDomainTurn(record) !== !!record.conversation || hasWorkers(record) !== Array.isArray(record.actors)
    || isDomainTurn(record) && !/^[a-f0-9]{64}$/u.test(record.contextHash ?? '')
    || hasCandidates(record) !== (record.runtimeOwnership?.candidateVersion === 1)
    || hasDomainCompaction(record) !== (record.compactionPolicyVersion === 2)) throw new Error('Turn policy dropped its required ownership proof')
  return record
}
export function validateTurnAnchor(record) {
  const file = join(record.scratch, 'journal-contract.json')
  let anchor
  try {
    const info = lstatSync(file)
    if (!info.isFile() || info.isSymbolicLink() || info.uid !== process.getuid() || (info.mode & 0o777) !== 0o600) throw new Error('Unsafe journal anchor')
    anchor = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    if (!hasCurrentContract(record) && error.code === 'ENOENT') return
    throw error
  }
  validateCurrentTurn(record)
  if (!isDeepStrictEqual(anchor, { journalContract: record.journalContract, journalProof: record.journalProof })) throw new Error('Journal cannot drop or downgrade its durable contract anchor')
}
export function validateCurrentAudit(meta) {
  const runtime = meta.runtime, contract = validateContract(runtime?.journal_contract)
  if (!['data-turn', 'agent-turn'].includes(contract.lifecycle) || runtime.journal_schema_version !== 1
    || runtime.journal_proof?.version !== 1 || runtime.journal_proof.contractHash !== contextHash(contract)
    || !/^[a-f0-9]{64}$/u.test(runtime.journal_proof.headerHash ?? '')
    || !/^[a-f0-9]{64}$/u.test(runtime.journal_proof.identityHash ?? '')) throw new Error('Audit dropped its current journal proof')
  return contract
}
