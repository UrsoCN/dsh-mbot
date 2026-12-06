import { journalNativeType } from '../core/journal/native.js'
import { verifyRecoveryAudit as current } from './turn-audit.js'
import { verifyRecoveryAudit as historical } from './history/turn-audit-v1-v6.js'
import { gitSync } from '../core/repo/index.js'
export { computeManagedOutcome, computeExecutionFault } from './dsh-adapter/turn-outcome.js'
export function verifyRecoveryAudit(workspace, header, events, result, actors, preloaded) {
  const meta = preloaded?.meta ?? JSON.parse(gitSync(workspace, ['show', `${result.head}:${result.meta}`], { safe: true }))
  return (meta.runtime?.journal_contract || meta.runtime?.journal_proof || events.some(event => event.type === journalNativeType) ? current : historical)(workspace, header, events, result, actors, preloaded)
}
