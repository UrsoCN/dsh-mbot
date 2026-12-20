import { isDeepStrictEqual } from 'node:util'
import { contextHash } from '../conversation/hash.js'
import { journalFormat, journalContract, validateContract } from './contract.js'
import { validBootId } from '../transaction/process.js'
const kinds = { compact: 'private-compact', sleep: 'bot-sleep', 'domain-dream': 'domain-dream', 'domain-compact': 'domain-compact' }
const phases = {
  compact: ['running', 'flushed'], sleep: ['dreaming', 'domain-dreaming', 'post-dream', 'checkpointing', 'sleeping'],
  'domain-dream': ['prepared', 'running', 'planned', 'applying', 'committing', 'committed', 'aborting', 'aborted', 'settled'],
  'domain-compact': ['prepared', 'running', 'planned', 'applying', 'committing', 'committed', 'aborting', 'aborted', 'settled'],
}
const sleepPhaseOrder = Object.freeze({ dreaming: 0, 'domain-dreaming': 1, 'post-dream': 2, checkpointing: 3, sleeping: 4 })
const gitHashRe = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u
function validateDomainSleepResults(list, cutoffEntries, kind) {
  if (list === undefined) return
  if (!Array.isArray(list)) throw new Error(`Sleep maintenance ${kind} results must be an array`)
  const domainBySession = new Map(cutoffEntries.filter(entry => entry.kind === 'domain' && !entry.absent).map(entry => [entry.sessionId, entry]))
  const seen = new Set()
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error(`Invalid sleep ${kind} result entry`)
    const entry = domainBySession.get(item.sessionId)
    if (!entry || item.conversationId !== entry.scope?.conversationId || seen.has(item.sessionId)) {
      throw new Error(`Sleep ${kind} result does not match a unique cohort domain`)
    }
    seen.add(item.sessionId)
    if (item.commit !== null && !gitHashRe.test(item.commit ?? '')) throw new Error(`Invalid sleep ${kind} commit hash`)
    if (item.maintenanceId !== null && (typeof item.maintenanceId !== 'string' || !item.maintenanceId)) {
      throw new Error(`Invalid sleep ${kind} maintenanceId`)
    }
    if (kind === 'dream') {
      if (!['committed', 'noop'].includes(item.outcome)) throw new Error('Invalid sleep domain Dream outcome')
    } else {
      if (typeof item.compacted !== 'boolean') throw new Error('Invalid sleep domain compact flag')
      if (item.compactionId !== null && (typeof item.compactionId !== 'string' || !item.compactionId)) {
        throw new Error('Invalid sleep domain compactionId')
      }
    }
  }
}
const body = record => { const { journalProof, ...value } = record; return value }
export function createMaintenanceRecord(record) {
  const result = { ...record, format: journalFormat, schemaVersion: 1, journalContract: journalContract(kinds[record.kind]) }
  result.journalProof = { version: 1, contractHash: contextHash(result.journalContract), stateHash: contextHash(body(result)) }
  return validateMaintenanceRecord(result, result.workspace)
}
export function validateMaintenanceRecord(record, workspace) {
  const contract = validateContract(record?.journalContract)
  if (contract.lifecycle !== 'maintenance' || contract.policy !== kinds[record.kind] || record.format !== journalFormat || record.schemaVersion !== 1
    || record.workspace !== workspace || !phases[record.kind]?.includes(record.phase)
    || record.journalProof?.version !== 1 || record.journalProof.contractHash !== contextHash(contract)
    || record.journalProof.stateHash !== contextHash(body(record))
    || !Number.isSafeInteger(record.ownerPid) || record.ownerPid < 1 || !/^[0-9]+$/u.test(record.ownerStart ?? '') || !validBootId(record.bootId)
    || typeof record.maintenanceId !== 'string' || !record.maintenanceId || typeof record.botId !== 'string' || !record.botId) throw new Error('Invalid current maintenance journal proof')
  if (record.kind.startsWith('domain-')) {
    if (!/^[a-f0-9]{64}$/u.test(record.stateHash ?? '') || typeof record.directory !== 'string' || !record.sessionId
      || !Number.isSafeInteger(record.host?.pid) || record.host.pid < 1 || !/^[0-9]+$/u.test(record.host.start ?? '') || !validBootId(record.host.bootId)
      || record.kind === 'domain-compact' && (!Number.isSafeInteger(record.baselineSeq) || record.baselineSeq < -1)) throw new Error('Domain maintenance dropped its stage proof')
  } else if (record.kind === 'compact') {
    if (!record.sessionId || !/^[a-f0-9]{40,64}$/u.test(record.memoryCommit ?? '') || !/^[a-f0-9]{64}$/u.test(record.knowledgeVersion ?? '')
      || !Number.isSafeInteger(record.baselineSeq) || record.baselineSeq < -1) throw new Error('Compact maintenance dropped its source proof')
  } else {
    const { hash, ...cutoff } = record.cohort ?? {}
    if (cutoff.schemaVersion !== 1 || hash !== contextHash(cutoff) || cutoff.identity?.botId !== record.botId
      || cutoff.identity.workspace !== workspace || cutoff.identity.privateSessionId !== record.sessionId || cutoff.head !== record.cutoffHead
      || !Array.isArray(cutoff.entries) || !Array.isArray(cutoff.identity.domains)
      || typeof record.dreamSkipped !== 'boolean' || typeof record.compacted !== 'boolean') throw new Error('Sleep maintenance dropped its cohort proof')
    validateDomainSleepResults(record.domainDreamResults, cutoff.entries, 'dream')
    validateDomainSleepResults(record.domainCompactResults, cutoff.entries, 'compact')
  }
  return record
}
export function validateMaintenanceTransition(previous, next) {
  if (!previous) return
  if (!isDeepStrictEqual(previous.journalContract, next.journalContract) || previous.maintenanceId !== next.maintenanceId
    || previous.botId !== next.botId || previous.sessionId !== next.sessionId || previous.workspace !== next.workspace) throw new Error('Maintenance lifecycle identity changed')
  // Recovery may repeat a certified committed/aborted stage. It may never return
  // from a committed replacement to an unplanned model phase.
  if (['committing', 'committed', 'settled'].includes(previous.phase) && ['prepared', 'running', 'planned', 'applying', 'aborting', 'aborted'].includes(next.phase)
    || previous.kind === 'sleep' && previous.phase === 'sleeping' && next.phase !== 'sleeping'
    || previous.kind === 'sleep' && sleepPhaseOrder[next.phase] < sleepPhaseOrder[previous.phase]
    || previous.kind === 'sleep' && Array.isArray(previous.domainDreamResults) && Array.isArray(next.domainDreamResults) && next.domainDreamResults.length < previous.domainDreamResults.length
    || previous.kind === 'sleep' && Array.isArray(previous.domainCompactResults) && Array.isArray(next.domainCompactResults) && next.domainCompactResults.length < previous.domainCompactResults.length
    || previous.kind === 'compact' && previous.phase === 'flushed' && next.phase !== 'flushed') throw new Error('Maintenance phase proof cannot be downgraded')
}
