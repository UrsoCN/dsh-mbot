import { runMaintenanceProtocol } from '../core/maintenance/protocol.js'
import { DomainDreamTransaction } from './domain-dream-transaction.js'
import { DomainCompactTransaction } from './domain-compact-transaction.js'
import { redact } from './redact.js'

export function maintenanceProtocol(options) {
  return runMaintenanceProtocol(options, { redact,
    createTransaction: (kind, workspace, limits) => kind === 'domain-compact'
      ? new DomainCompactTransaction(workspace, limits) : new DomainDreamTransaction(workspace, limits) })
}
