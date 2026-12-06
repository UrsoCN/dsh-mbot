import * as current from './worker-journal.js'
import * as historical from './history/worker-journal-v3.js'
import { hasCurrentContract } from '../core/journal/contract.js'
export const verifyWorkerAudit = current.verifyWorkerAudit
export function workerRecoveryContract(journal) { return (hasCurrentContract(journal) ? current : historical).workerRecoveryContract(journal) }
export function workerRecoveryInput(journal, logs) { return (hasCurrentContract(journal) ? current : historical).workerRecoveryInput(journal, logs) }
export function workerRecoveryPrefix(journal, actor, log) { return (hasCurrentContract(journal) ? current : historical).workerRecoveryPrefix(journal, actor, log) }
