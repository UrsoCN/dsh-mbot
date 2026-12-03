import { DomainMaintenanceTransaction } from './domain-transaction.js'
import { captureDomainCompact, verifyDomainCompactResult, compactReportPath } from './domain-compact-audit.js'
import { contextHash } from '../conversation/hash.js'
import { gitSync } from '../repo/index.js'
const contextGit = (workspace, ...args) => gitSync(workspace, args, { safe: true, encoding: null })
import { verifyBaseline } from './files.js'

export class DomainCompactTransaction extends DomainMaintenanceTransaction {
  constructor(workspace, limits, authority) { super(workspace, limits, 'domain-compact'); this.authority = authority }

  async prepare({ scope, role, log, head }) {
    return { previous: null, request: null, capture: await captureDomainCompact(this.workspace, { scope, role, log, head }, this.authority) }
  }

  async derive(state, raw, log) {
    if (state.report) log = { ...log, events: log.events.slice(0, state.report.throughSeq + 1) }
    const proofs = await verifyDomainCompactResult(this.workspace, state.capture, state.maintenanceId, log, this.authority)
    const report = { schemaVersion: 1, scope: state.scope, maintenanceId: state.maintenanceId, baseHead: state.original.head,
      capture: state.capture, throughSeq: log.events.at(-1)?.seq ?? -1, eventsHash: contextHash(log.events), proofs, raw: null }
    const path = compactReportPath(state.scope, state.maintenanceId)
    const write = { path, text: JSON.stringify(report) + '\n', mode: 0o600,
      tempPath: `memory/conversations/${state.scope.conversationId}/.${state.maintenanceId}-0.tmp` }
    if (state.original.files[path] || state.original.files[write.tempPath]) throw new Error('Compaction audit path already exists')
    return { plan: { proofsHash: contextHash(proofs) }, report, checkpoint: { reportHash: contextHash(report) }, writes: [write] }
  }

  async verifyCommitted(state, log) {
    // Rebuilds all proofs against the original Git/native source, without a model.
    const result = await this.derive(state, null, { ...log, events: log.events.slice(0, state.report.throughSeq + 1) })
    const path = compactReportPath(state.scope, state.maintenanceId)
    const bytes = contextGit(this.workspace, '--no-replace-objects', '--literal-pathspecs', 'cat-file', 'blob', `${state.commit}:${path}`).toString()
    if (bytes !== state.writes[0].text) throw new Error('Committed compact audit differs from its sealed write set')
    await this.authority.readEvidence(this.workspace, { botId: state.scope.botId, conversation: state.scope,
      log: { ...log, events: log.events.slice(0, state.report.throughSeq + 1) } }, { head: state.commit, requireSettled: true })
    return result.checkpoint
  }

  async recoverUnplanned(state, log) {
    verifyBaseline(this.workspace, state.original)
    const suffix = log.events.filter(event => event.seq > state.capture.cut.throughSeq)
    const pending = suffix.filter(event => event.type === 'compaction/start'
      && !suffix.some(item => item.type === 'compaction/end' && item.data.compactionId === event.data.compactionId))
    if (pending.length) {
      const closures = pending.map(start => {
        if (start.data.turn !== null) throw new Error('Domain compact recovery found a business turn')
        const summary = suffix.find(event => event.type === 'compaction/summary' && event.data.compactionId === start.data.compactionId)
        const replacement = summary && suffix.find(event => event.seq === summary.seq + 1 && event.type === 'user/message'
          && event.data.source?.kind === 'compact-checkpoint' && event.data.source.compactionId === start.data.compactionId)
        if (summary && !replacement) throw new Error('Interrupted domain compact summary has no native replacement')
        return { compactionId: start.data.compactionId, turn: null,
          ...(replacement ? {} : { error: { name: 'Error', message: 'Domain compact interrupted before replacement; recovered' } }) }
      })
      // Validate every available input/output/replacement before authorizing a closer.
      const closed = { ...log, events: [...log.events, ...closures.map((data, i) => ({ seq: log.events.length + i, type: 'compaction/end', data }))] }
      await verifyDomainCompactResult(this.workspace, state.capture, state.maintenanceId, closed, this.authority)
      return { kind: 'native-pending', closures }
    }
    if (!suffix.some(event => event.type.startsWith('compaction/') || event.type.startsWith('plugin:mbot/compact-'))) return null
    return this.derive(state, null, log)
  }
}
