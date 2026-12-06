// Admission validates captured ownership before selecting the current durable contract.
import { validateOwnership, validateDomainHeader } from '../journal/ownership.js'

import { journalContract } from '../journal/contract.js'
const data = journalContract('private-data')
const foreground = journalContract('private-foreground')
const workers = journalContract('private-workers')
const domains = Object.freeze({
  'domain-foreground': journalContract('domain-readonly'),
  'domain-candidates': journalContract('domain-candidates'),
  'domain-compaction': journalContract('domain-compaction'),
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
  // Data-only callers may omit Agent ownership; their native recovery remains restricted.
  if (ownership == null) return foreground
  validateOwnership(ownership, true)
  return ownership.mode === 'foreground-workers' ? workers : foreground
}
