// Installed native/Git history authority for the shared maintenance algorithms.
import { readContextEvidence } from '../context-restore.js'
import { verifyNativeContextCuts } from '../native-context.js'
import * as dreamSource from '../../core/maintenance/domain-dream-source.js'
import * as dreamAudit from '../../core/maintenance/domain-dream-audit.js'
import * as compactAudit from '../../core/maintenance/domain-compact-audit.js'

// Resolve live bindings only at invocation: context restore itself verifies
// standalone compact reports through this adapter and the core report reader.
export function maintenanceEvidenceAuthority() {
  return Object.freeze({ readEvidence: readContextEvidence, verifyCuts: verifyNativeContextCuts })
}
export function captureDomainDream(workspace, input) {
  return dreamSource.captureDomainDream(workspace, input, maintenanceEvidenceAuthority())
}
export function restoreDreamCheckpoint(workspace, scope, role, log, head, visiting) {
  return dreamAudit.restoreDreamCheckpoint(workspace, scope, role, log, head, maintenanceEvidenceAuthority(), visiting)
}
export function captureDomainCompact(workspace, input) {
  return compactAudit.captureDomainCompact(workspace, input, maintenanceEvidenceAuthority())
}
export function verifyDomainCompactResult(workspace, capture, id, log) {
  return compactAudit.verifyDomainCompactResult(workspace, capture, id, log, maintenanceEvidenceAuthority())
}
export function readDomainCompactAudits(workspace, scope, log, head, turns, snapshots) {
  return compactAudit.readDomainCompactAudits(workspace, scope, log, head, turns, snapshots, maintenanceEvidenceAuthority())
}
