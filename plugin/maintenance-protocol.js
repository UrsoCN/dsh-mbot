import { maintenanceEvidenceAuthority } from './dsh-adapter/maintenance-evidence.js'
import { runMaintenanceProtocol } from '../core/maintenance/protocol.js'
import { DomainDreamTransaction } from '../core/maintenance/domain-dream-transaction.js'
import { DomainCompactTransaction } from '../core/maintenance/domain-compact-transaction.js'
import { redact } from './redact.js'

export function maintenanceProtocol(options) {
  return runMaintenanceProtocol(options, { redact,
    createTransaction: (kind, workspace, limits) => kind === 'domain-compact'
      ? new DomainCompactTransaction(workspace, limits, maintenanceEvidenceAuthority()) : new DomainDreamTransaction(workspace, limits, maintenanceEvidenceAuthority()) })
}
