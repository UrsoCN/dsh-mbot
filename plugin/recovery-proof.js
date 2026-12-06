import * as current from './turn-recovery.js'
import * as historical from './history/turn-recovery-v1-v6.js'
import { hasCurrentContract, validateTurnAnchor } from '../core/journal/contract.js'
export { validateOwnership } from '../core/journal/ownership.js'
export const journalDigest = current.journalDigest
export const privateFile = current.privateFile
export const readJournal = current.readJournal
export async function recoveryInput(journal, log) {
  validateTurnAnchor(journal)
  return (hasCurrentContract(journal) ? current : historical).recoveryInput(journal, log)
}
export async function validateRecoveryProof(path, journal) {
  validateTurnAnchor(journal)
  return (hasCurrentContract(journal) ? current : historical).validateRecoveryProof(path, journal)
}
