// Persisted MBot outcome semantics. No Host, process, filesystem or SDK access.
const versioned = version => [2, 3, 4, 5, 6].includes(version)

export function failureCountEffect(outcome) {
  const effect = { completed: 'reset', cancelled: 'preserve', failed: 'increment' }[outcome]
  if (!effect) throw new Error('invalid managed outcome')
  return effect
}

import { readManagedOutcome as historicalOutcome } from '../history/turn-outcome-v1-v6.js'
import { validateCurrentAudit } from '../journal/contract.js'
export function readManagedOutcome(meta, version) {
  if (!meta.runtime?.journal_contract && !meta.runtime?.journal_proof) return historicalOutcome(meta, version)
  validateCurrentAudit(meta)
  if (version !== 1 || typeof meta.success !== 'boolean' || meta.runtime.outcome_schema_version !== 1 || typeof meta.runtime.execution_fault !== 'boolean' || !Array.isArray(meta.violations)) throw new Error('Current outcome proof is incomplete')
  if (meta.outcome === 'completed' && meta.success && meta.failure_count_effect === 'reset' && meta.violations.length === 0) return 'completed'
  if (meta.outcome === 'cancelled' && !meta.success && meta.failure_count_effect === 'preserve' && meta.reason?.kind === 'aborted' && meta.reason.reason?.kind === 'user' && meta.violations.length === 0 && !meta.runtime.execution_fault) return 'cancelled'
  if (meta.outcome === 'failed' && !meta.success && meta.failure_count_effect === 'increment') return 'failed'
  throw new Error('Invalid current outcome effect')
}

/** The caller supplies the execution fact from its own execution backend. */
export function createManagedOutcome(meta, journalVersion, executionFault, current = false) {
  if (typeof meta.success !== 'boolean' || typeof executionFault !== 'boolean' || !Array.isArray(meta.violations)) throw new Error('invalid managed outcome input')
  const success = meta.success && !executionFault
  const outcome = success ? 'completed'
    : (current || versioned(journalVersion)) && meta.reason?.kind === 'aborted' && meta.reason.reason?.kind === 'user'
      && meta.violations.length === 0 && !executionFault ? 'cancelled' : 'failed'
  return { success, outcome, failure_count_effect: failureCountEffect(outcome) }
}
