// Frozen validation of maintenance v1–v3; recovery only, never new admission.
import { validBootId } from '../transaction/process.js'
import { contextHash } from '../conversation/hash.js'
import { rejectCurrentInHistory } from '../journal/contract.js'
const maintenanceSchemaVersion = 1
export function validateHistoricalMaintenance(parsed, workspace) {
  rejectCurrentInHistory(parsed)
  const domain = parsed?.schemaVersion === 2 && ['domain-dream', 'domain-compact'].includes(parsed.kind)
  const sleep = parsed?.schemaVersion === 3 && parsed.kind === 'sleep'
  if (!sleep && parsed?.cohort !== undefined) throw new Error('Sleep cohort journal cannot be downgraded')
  if (!parsed || (!domain && !sleep && parsed.schemaVersion !== maintenanceSchemaVersion) || parsed.workspace !== workspace
    || !(domain || ['compact', 'sleep'].includes(parsed.kind))
    || (parsed.bootId !== undefined && !validBootId(parsed.bootId))) {
    throw new Error('Invalid maintenance journal record')
  }
  if (domain && (!['prepared', 'running', 'planned', 'applying', 'committing', 'committed', 'aborting', 'aborted', 'settled'].includes(parsed.phase)
    || !new RegExp(`^${parsed.kind.slice(7)}-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$`, 'u').test(parsed.maintenanceId ?? '')
    || parsed.kind === 'domain-compact' && (!Number.isSafeInteger(parsed.baselineSeq) || parsed.baselineSeq < -1)
    || !/^[a-f0-9]{64}$/u.test(parsed.stateHash ?? '') || typeof parsed.directory !== 'string'
    || typeof parsed.botId !== 'string' || !parsed.botId || typeof parsed.sessionId !== 'string' || !parsed.sessionId
    || !Number.isSafeInteger(parsed.ownerPid) || parsed.ownerPid < 1 || !/^[0-9]+$/u.test(parsed.ownerStart ?? '') || !validBootId(parsed.bootId)
    || !Number.isSafeInteger(parsed.host?.pid) || parsed.host.pid < 1 || !/^[0-9]+$/u.test(parsed.host.start ?? '') || !validBootId(parsed.host.bootId))) {
    throw new Error('Invalid domain maintenance journal record')
  }
  if (sleep) {
    const { hash, ...cutoff } = parsed.cohort ?? {}
    if (cutoff.schemaVersion !== 1 || hash !== contextHash(cutoff)
      || !Number.isSafeInteger(parsed.ownerPid) || parsed.ownerPid < 1 || !/^[0-9]+$/u.test(parsed.ownerStart ?? '') || !validBootId(parsed.bootId)
      || cutoff.identity?.botId !== parsed.botId || cutoff.identity.workspace !== workspace
      || cutoff.identity.privateSessionId !== parsed.sessionId || cutoff.head !== parsed.cutoffHead
      || !Array.isArray(cutoff.entries) || !Array.isArray(cutoff.identity.domains)
      || !['dreaming', 'checkpointing', 'sleeping', 'post-dream'].includes(parsed.phase)
      || typeof parsed.dreamSkipped !== 'boolean' || typeof parsed.compacted !== 'boolean') throw new Error('Invalid sleep cohort journal')
  }
  return parsed
}
