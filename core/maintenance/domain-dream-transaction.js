// Domain Dreaming semantics over the shared locked maintenance transaction.
import { dirname } from 'node:path'
import { DomainMaintenanceTransaction } from './domain-transaction.js'
import { contextHash } from '../conversation/hash.js'
import { captureDomainDream } from './domain-dream-source.js'
import { domainDreamRequest, validateDomainDreamPlan } from './domain-dream-plan.js'
import { restoreDreamCheckpoint, dreamNativeProof, dreamReportPath, dreamCheckpointPath, dreamKnowledge } from './domain-dream-audit.js'

function deriveResult(state, plan, raw, log) {
  for (const write of plan.writes) {
    const file = state.original.files[write.path]
    if (file?.kind !== 'file' || file.hash !== write.beforeHash) throw new Error('Dreaming worktree bytes differ from their source Git blob')
  }
  const native = dreamNativeProof(state.capture, state.request, plan, log, state.maintenanceId, state.marker.workspace)
  const report = { schemaVersion: 1, maintenanceId: state.maintenanceId, scope: state.scope, baseHead: state.original.head,
    previous: state.previous, capture: state.capture, model: state.model, requestHash: contextHash(state.request), raw, plan, native,
    knowledge: dreamKnowledge(state.capture, plan) }
  const checkpoint = { schemaVersion: 1, scope: state.scope, maintenanceId: state.maintenanceId,
    reportHash: contextHash(report), cursor: state.capture.nextCursor }
  const writes = [...plan.writes.map(write => ({ path: write.path, text: write.text, mode: state.original.files[write.path].mode })),
    { path: dreamReportPath(state.scope, state.maintenanceId), text: JSON.stringify(report) + '\n', mode: 0o600 },
    { path: dreamCheckpointPath(state.scope), text: JSON.stringify(checkpoint) + '\n', mode: 0o600 }]
    .map((write, i) => ({ ...write, tempPath: `${dirname(write.path)}/.${state.maintenanceId}-${i}.tmp` }))
  for (const write of writes) if (state.original.files[write.tempPath]) throw new Error('Maintenance temporary path already exists')
  if (state.original.files[dreamReportPath(state.scope, state.maintenanceId)]) throw new Error('Maintenance report already exists')
  return { plan, report, checkpoint, writes }
}

export class DomainDreamTransaction extends DomainMaintenanceTransaction {
  constructor(workspace, limits, authority) { super(workspace, limits, 'domain-dream'); this.authority = authority }

  async prepare({ scope, role, log, head, model, limits = this.limits }) {
    const previous = await restoreDreamCheckpoint(this.workspace, scope, role, log, head, this.authority)
    const capture = await captureDomainDream(this.workspace, { scope, role, log, head, after: previous?.cursor ?? null, limits }, this.authority)
    if (!capture.input.sources.length) return { kind: 'empty', more: false, cursor: previous?.cursor ?? null }
    if (!model) throw new Error('Domain Dreaming requires an explicit current model selection')
    return { previous, capture, request: domainDreamRequest(capture, model) }
  }

  async derive(state, raw, log) {
    const plan = await validateDomainDreamPlan(this.workspace, state.capture, raw)
    return deriveResult(state, plan, raw, log)
  }

  verifyCommitted(state, log) { return restoreDreamCheckpoint(this.workspace, state.scope, state.role, log, state.commit, this.authority) }
}
