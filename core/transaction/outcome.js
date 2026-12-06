// Persisted MBot outcome semantics. No Host, process, filesystem or SDK access.
const versioned = version => [2, 3, 4, 5, 6].includes(version)

export function failureCountEffect(outcome) {
  const effect = { completed: 'reset', cancelled: 'preserve', failed: 'increment' }[outcome]
  if (!effect) throw new Error('invalid managed outcome')
  return effect
}

export { readManagedOutcome } from '../history/turn-outcome-v1-v6.js'

/** The caller supplies the execution fact from its own execution backend. */
export function createManagedOutcome(meta, journalVersion, executionFault) {
  if (typeof meta.success !== 'boolean' || typeof executionFault !== 'boolean' || !Array.isArray(meta.violations)) throw new Error('invalid managed outcome input')
  const success = meta.success && !executionFault
  const outcome = success ? 'completed'
    : versioned(journalVersion) && meta.reason?.kind === 'aborted' && meta.reason.reason?.kind === 'user'
      && meta.violations.length === 0 && !executionFault ? 'cancelled' : 'failed'
  return { success, outcome, failure_count_effect: failureCountEffect(outcome) }
}
