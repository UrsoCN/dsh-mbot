import { rejectCurrentInHistory } from '../journal/contract.js'
// Frozen committed v1–v6 outcome reader; never synthesizes missing evidence.
const versioned = version => [2, 3, 4, 5, 6].includes(version)

/** Read old committed records without upgrading or synthesizing their evidence. */
export function readManagedOutcome(meta, journalVersion) {
  rejectCurrentInHistory(meta)
  if (![1, 2, 3, 4, 5, 6].includes(journalVersion)) throw new Error('Unsupported historical turn outcome version')
  if (typeof meta.success !== 'boolean') throw new Error('invalid success')
  if (versioned(journalVersion) && meta.runtime?.outcome_schema_version !== 1) throw new Error('versioned journal requires versioned outcome')
  if ('outcome' in meta || 'failure_count_effect' in meta || meta.runtime?.outcome_schema_version != null) {
    if (meta.runtime?.outcome_schema_version !== 1 || typeof meta.runtime?.execution_fault !== 'boolean' || !Array.isArray(meta.violations)) {
      throw new Error('invalid outcome version')
    }
    if (meta.outcome === 'completed' && meta.success && meta.failure_count_effect === 'reset' && meta.violations.length === 0) return 'completed'
    if (meta.outcome === 'cancelled' && !meta.success && meta.failure_count_effect === 'preserve'
      && versioned(journalVersion) && meta.reason?.kind === 'aborted' && meta.reason.reason?.kind === 'user'
      && meta.violations.length === 0 && !meta.runtime.execution_fault) return 'cancelled'
    if (meta.outcome === 'failed' && !meta.success && meta.failure_count_effect === 'increment') return 'failed'
    throw new Error('invalid outcome effect')
  }
  return meta.success ? 'completed' : 'failed'
}
