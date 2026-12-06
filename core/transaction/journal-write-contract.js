// Current writer policy. This selects a fresh turn's wire format; it never
// converts a persisted journal. A unified turn/maintenance codec is deferred.
import { validateOwnership, validateDomainHeader } from '../history/turn-journal-v1-v6.js'

const contract = (lifecycle, policy, schemaVersion) => Object.freeze({ lifecycle, policy, schemaVersion })
const data = contract('data-subprocesses', 'private', 2)
const foreground = contract('agent-turn', 'private-foreground', 2)
const workers = contract('agent-turn', 'private-workers', 3)
const domains = Object.freeze({
  'domain-foreground': contract('agent-turn', 'domain-readonly', 4),
  'domain-candidates': contract('agent-turn', 'domain-candidates', 5),
  'domain-compaction': contract('agent-turn', 'domain-compaction', 6),
})

export function selectTurnWriteContract(header) {
  const scope = header.writerScope ?? 'data-subprocesses'
  const ownership = header.runtimeOwnership
  if (Object.hasOwn(header, 'conversation') || [3, 4, 5].includes(ownership?.schemaVersion)) {
    validateDomainHeader(header)
    return domains[ownership.mode]
  }
  if (scope === 'data-subprocesses') {
    if (ownership != null || header.compactionPolicyVersion != null) throw new Error('Data subprocess turn cannot acquire Agent policies')
    return data
  }
  if (scope !== 'agent-runtime') throw new Error('Unsupported turn write lifecycle')
  if (header.compactionPolicyVersion != null && header.compactionPolicyVersion !== 1) throw new Error('Unsupported private turn compaction policy')
  // The public data bridge still accepts the legacy unowned Host header.
  // Its recovery restrictions remain those of the frozen v1–v6 reader.
  if (ownership == null) return foreground
  validateOwnership(ownership, true)
  return ownership.mode === 'foreground-workers' ? workers : foreground
}
