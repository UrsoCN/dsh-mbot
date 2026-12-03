import { requireMaintenanceEvidence } from './evidence.js'
// Standalone domain summaries require reachable Git evidence, not display records.
import { isDeepStrictEqual } from 'node:util'
import { contextHash, freezeContext } from '../conversation/hash.js'
import { gitSync } from '../repo/index.js'
const contextGit = (workspace, ...args) => gitSync(workspace, args, { safe: true, encoding: null })
import { readDomainView } from '../conversation/profile.js'
import { nativeCut } from './domain-dream-source.js'
import { sealCompactionAudit, verifyCompactionSources, domainHistoryAuthority } from '../conversation/compaction.js'

export const domainCompactResultType = 'plugin:mbot/domain-compact-result'
export const compactReportPath = (scope, id) => `memory/conversations/${scope.conversationId}/${id}.compact.json`
const git = (ws, ...args) => contextGit(ws, '--no-replace-objects', '--literal-pathspecs', ...args)

export async function captureDomainCompact(workspace, { scope, role, log, head }, authority) {
  requireMaintenanceEvidence(authority)
  const cut = nativeCut(log, workspace, scope), view = readDomainView(workspace, head, scope, role)
  const restored = await authority.readEvidence(workspace, { botId: scope.botId, conversation: scope, log },
    { head: view.head, requireSettled: true })
  await authority.verifyCuts(log, restored.snapshots)
  const audited = new Set(restored.domainTurns.map(turn => turn.turn))
  if (log.events.some(event => event.type === 'turn/start' && !audited.has(event.data.turn))) throw new Error('Domain compact has an unaudited native turn')
  const data = { schemaVersion: 1, scope, role, head: view.head, knowledge: view.knowledge, cut, snapshots: restored.snapshots }
  return freezeContext({ ...data, captureHash: contextHash(data) })
}

export function sealDomainCompact(capture, id, log, workspace) {
  const { captureHash, ...data } = capture
  if (data.schemaVersion !== 1 || captureHash !== contextHash(data)
    || log.session.id !== capture.scope.sessionId || log.session.cwd !== workspace || log.inheritedEventCount !== 0
    || log.events.some((event, i) => event.seq !== i)
    || contextHash(log.events.slice(0, capture.cut.throughSeq + 1)) !== capture.cut.eventsHash) throw new Error('Domain compact native source cut changed')
  let slice = log.events.filter(event => event.seq > capture.cut.throughSeq)
  if (slice.some(event => ['turn/start', 'turn/end'].includes(event.type))) throw new Error('Domain compact overlapped a business turn')
  const starts = slice.filter(event => event.type === 'compaction/start')
  if (starts.some(start => start.data.turn !== null
    || slice.filter(event => event.type === 'compaction/end' && event.data.compactionId === start.data.compactionId).length !== 1)
    || slice.some(event => ['compaction/summary', 'compaction/end'].includes(event.type)
      && !starts.some(start => start.data.compactionId === event.data.compactionId))) throw new Error('Domain compact has an invalid native lifetime')
  // Native selection may fail before reaching the managed LLM gate. Such a
  // closed error cannot authorize a replacement or contribute summary text.
  const rejected = new Set(slice.filter(event => event.type === 'compaction/start'
    && !slice.some(item => ['plugin:mbot/compact-input', 'compaction/summary'].includes(item.type) && item.data.compactionId === event.data.compactionId)
    && slice.some(item => item.type === 'compaction/end' && item.data.compactionId === event.data.compactionId && item.data.error))
    .map(event => event.data.compactionId))
  slice = slice.filter(event => !rejected.has(event.data?.compactionId))
  const meta = { run_id: id, base_head: capture.head, runtime: { bot_id: capture.scope.botId, session_id: capture.scope.sessionId,
    turn: null, conversation: capture.scope, knowledge: capture.knowledge, maintenance_schema_version: 1, compaction_policy_version: 2 } }
  const proofs = sealCompactionAudit(meta, slice, { standalone: true }) ?? []
  if (proofs.some(proof => proof.native.endSeq === null)) throw new Error('Domain compact has an open native lifetime')
  if (proofs.some(proof => proof.native.replacementSeq !== null && proof.native.endSeq <= proof.native.replacementSeq)) {
    throw new Error('Domain compact ended before its native replacement')
  }
  return proofs
}

export async function verifyDomainCompactResult(workspace, capture, id, log, authority) {
  requireMaintenanceEvidence(authority)
  const prefix = { ...log, events: log.events.slice(0, capture.cut.throughSeq + 1) }
  const restored = await authority.readEvidence(workspace, { botId: capture.scope.botId, conversation: capture.scope, log: prefix },
    { head: capture.head, requireSettled: true })
  await authority.verifyCuts(prefix, restored.snapshots)
  const proofs = sealDomainCompact(capture, id, log, workspace)
  const authorized = domainHistoryAuthority(log.events, restored.domainTurns)
  const trusted = new Map(restored.compactions.map(proof => [proof.compactionId, proof]))
  for (const proof of proofs) { verifyCompactionSources(proof, log.events, trusted, authorized); trusted.set(proof.compactionId, proof) }
  return proofs
}

/** Read all historical additions, so deletion/replacement cannot hide a proof. */
export async function readDomainCompactAudits(workspace, scope, log, head, turns, snapshots, authority) {
  requireMaintenanceEvidence(authority)
  const directory = `memory/conversations/${scope.conversationId}`
  const history = git(workspace, 'log', '--no-merges', '--no-renames', '--format=%x1e%H%x1f%P%x1f%s%x1f', '--name-only', '-z', '--diff-filter=A', head, '--', directory).toString()
  const proofs = [], ids = new Set(), reports = []
  for (const chunk of history.split('\x1e').filter(Boolean)) {
    const [commit, parent, subject, paths] = chunk.split('\x1f')
    if (!paths) continue
    for (const path of paths.split('\0').map(path => path.replace(/^\n+/u, ''))) {
      if (!path.startsWith(directory + '/') || !/^compact-[0-9a-f-]{36}\.compact\.json$/u.test(path.slice(directory.length + 1))) continue
      const id = path.slice(directory.length + 1, -'.compact.json'.length)
      if (ids.has(id) || ids.size >= 1024) throw new Error('Duplicate or excessive standalone compaction audits')
      ids.add(id)
      const raw = git(workspace, 'cat-file', 'blob', `${commit}:${path}`)
      if (raw.length > 16 * 1024 * 1024 || !raw.equals(git(workspace, 'cat-file', 'blob', `${head}:${path}`))) throw new Error('Domain compact audit was changed or removed')
      const report = JSON.parse(raw), capture = report.capture
      if (report.schemaVersion !== 1 || report.maintenanceId !== id || !isDeepStrictEqual(report.scope, scope)
        || !isDeepStrictEqual(capture?.scope, scope) || capture.head !== parent.trim()
        || report.baseHead !== capture.head || subject !== `compact(${scope.conversationId}): ${id}`
        || !Number.isSafeInteger(report.throughSeq) || report.throughSeq < capture.cut.throughSeq
        || !Number.isSafeInteger(capture.cut.throughSeq) || capture.cut.throughSeq < -1
        || report.throughSeq >= log.events.length) throw new Error('Domain compact Git ownership changed')
      const changed = git(workspace, 'diff-tree', '--no-commit-id', '--name-only', '-r', '-z', commit).toString().split('\0').filter(Boolean)
      if (!isDeepStrictEqual(changed, [path]) || [commit, head].some(at => git(workspace, 'ls-tree', '-z', at, '--', path).toString().slice(0, 6) !== '100644')) throw new Error('Domain compact exceeded its audited write set')
      const prefix = { ...log, events: log.events.slice(0, capture.cut.throughSeq + 1) }
      const cut = nativeCut(prefix, workspace, scope)
      const expectedSnapshots = snapshots.filter(snapshot => snapshot.seq <= cut.throughSeq)
      if (!isDeepStrictEqual(cut, capture.cut) || !isDeepStrictEqual(capture.snapshots, expectedSnapshots)
        || prefix.events.some(event => event.type === 'turn/start' && !turns.some(turn => turn.turn === event.data.turn && turn.endSeq <= cut.throughSeq))
        || !isDeepStrictEqual(readDomainView(workspace, capture.head, scope, capture.role).knowledge, capture.knowledge)) throw new Error('Domain compact capture changed')
      for (const turn of turns.filter(turn => turn.endSeq <= cut.throughSeq)) {
        git(workspace, 'merge-base', '--is-ancestor', turn.commit, capture.head)
      }
      await authority.verifyCuts(prefix, capture.snapshots)
      const auditedLog = { ...log, events: log.events.slice(0, report.throughSeq + 1) }
      if (report.eventsHash !== contextHash(auditedLog.events)) throw new Error('Domain compact native audit cut changed')
      const sealed = sealDomainCompact(capture, id, auditedLog, workspace)
      if (!isDeepStrictEqual(sealed, report.proofs)) throw new Error('Domain compact audit contradicts native events')
      reports.push({ commit, report })
      proofs.push(...sealed)
    }
  }
  for (const { report } of reports) for (const previous of reports) {
    if (previous.report.throughSeq <= report.capture.cut.throughSeq) git(workspace, 'merge-base', '--is-ancestor', previous.commit, report.baseHead)
  }
  return proofs
}
