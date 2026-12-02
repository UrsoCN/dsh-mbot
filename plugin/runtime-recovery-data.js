import { runRuntimeRecovery } from '../core/transaction/runtime-recovery.js'
import { validateRecoveryProof, readJournal, privateFile } from './recovery-proof.js'
import { verifyRecoveryAudit } from './recovery-audit.js'
import { verifyWorkerAudit } from './worker-recovery-proof.js'

export async function runtimeRecoveryData(options) {
  try {
    return await runRuntimeRecovery(options, { validateRecoveryProof, readJournal, privateFile, verifyRecoveryAudit, verifyWorkerAudit })
  } catch (error) {
    if (error.code) throw new Error('Runtime recovery proof could not be validated')
    throw error
  }
}
