import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { appendPluginRecord } from '@deepseek-ai/dsh-session'
import { maintenanceConnection, domainMaintenanceOwner } from './domain-maintenance.js'
import { readMaintenanceJournal } from './maintenance-journal.js'
import { processStart, currentBootId } from './recovery.js'
import { contextHash } from './context-hash.js'
import { restoreContext } from './context-checkpoint.js'
import { domainCompactResultType } from './domain-compact-audit.js'
import { redact } from './redact.js'
import { ensureNativeCompaction } from './compaction-backend.js'

async function publish(runtime, agent, result) {
  const data = { schemaVersion: 1, maintenanceId: result.maintenanceId, outcome: result.kind,
    ...(result.commit ? { commit: result.commit, checkpointHash: contextHash(result.checkpoint) } : {}) }
  const log = await runtime.ctx.sessionQuery.readSession(agent.id)
  const prior = log.events.filter(event => event.type === domainCompactResultType && event.data.maintenanceId === result.maintenanceId)
  if (prior.length > 1 || prior.length && (!prior[0].ignorable || !isDeepStrictEqual(prior[0].data, data))) throw new Error('Domain compact settlement changed')
  if (!prior.length) appendPluginRecord(agent.session, domainCompactResultType, data)
  await runtime.ctx.sessions.flush(agent.session)
}

/** Explicit trusted Host operation; no public domain admission is implied. */
export async function runDomainCompact(runtime, agent, options = {}) {
  options = { ...options }
  if (options.timeoutMs !== undefined && (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1 || options.timeoutMs > 3600000)) throw new Error('Invalid domain maintenance timeout')
  const { state, bot, scope, cell } = domainMaintenanceOwner(runtime, agent)
  const compactor = await ensureNativeCompaction(agent, cell)
  if (!compactor) throw new Error('No native compaction backend is available for this Session')
  const barrier = await runtime.coordinator.acquireBarrier(bot.botId, 'domain-compact', options)
  const controller = new AbortController(), maintenanceId = `compact-${randomUUID()}`
  runtime.domainCompactControllers ??= new Set(); runtime.domainCompactControllers.add(controller)
  let transport, prepared, nativeEntered = false
  try {
    const host = { pid: process.pid, start: await processStart(), bootId: await currentBootId() }
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(options.timeoutMs ?? 300000), ...(options.signal ? [options.signal] : [])])
    // compactNow accepts ManualCompactAgentContext. Delegate its maintenance
    // callback to the real Agent and keep audit/flush/helper drain inside it.
    const owner = { session: agent.session, options: agent.options,
      runMaintenance: task => agent.runMaintenance(async nativeSignal => {
        try {
          const activeSignal = AbortSignal.any([signal, nativeSignal])
          activeSignal.throwIfAborted()
          await runtime.ctx.sessions.flush(agent.session)
          if (await readMaintenanceJournal(bot.workspacePath)) throw new Error('Existing maintenance requires recovery')
          transport = await maintenanceConnection(runtime, bot.workspacePath, 'begin')
          const lost = new AbortController()
          void transport.child.done.then(() => lost.abort(new Error('Maintenance writer exited')), error => lost.abort(error))
          const operationSignal = AbortSignal.any([activeSignal, lost.signal])
          cell.domainCompactProof = { maintenanceId, host, drained: false }
          prepared = await transport.request({ kind: 'begin', maintenanceKind: 'domain-compact', maintenanceId, host,
            scope, role: bot.defaultRole, log: await runtime.ctx.sessionQuery.readSession(agent.id), model: null })
          await restoreContext(state)
          await transport.request({ kind: 'start' })
          operationSignal.throwIfAborted()
          cell.activeMaintenanceCompaction = { schemaVersion: 2, maintenanceId, workspace: bot.workspacePath,
            memoryCommit: prepared.capture.head, knowledgeVersion: prepared.capture.knowledge.version, conversation: scope }
          let result, failure
          try { nativeEntered = true; result = await task(operationSignal) }
          catch (error) { failure = error }
          finally { cell.activeMaintenanceCompaction = undefined }
          domainMaintenanceOwner(runtime, agent)
          await runtime.ctx.sessions.flush(agent.session)
          await transport.request({ kind: 'plan', raw: null, log: await runtime.ctx.sessionQuery.readSession(agent.id) })
          const committed = await transport.request({ kind: 'commit' })
          await publish(runtime, agent, committed)
          await restoreContext(state)
          await transport.request({ kind: 'finish' })
          if (failure) throw failure
          return { kind: 'compacted', maintenanceId, compacted: result !== null, memoryCommit: prepared.capture.head,
            knowledgeVersion: prepared.capture.knowledge.version, commit: committed.commit,
            ...(result ? { compactionId: result.compactionId, shadowedCount: result.shadowedSeqs.length,
              shadowedTokenCount: result.shadowedTokenCount, summarySeq: result.summarySeq } : {}),
            proofs: [...state.compactionCatalog.values()].filter(proof => proof.input.runId === maintenanceId) }
        } catch (error) {
          if (prepared && !nativeEntered) {
            try { const result = await transport.request({ kind: 'abort' }); await publish(runtime, agent, result); await transport.request({ kind: 'finish' }) } catch {}
          }
          throw new Error(await redact(error.message ?? String(error), bot.workspacePath))
        } finally {
          cell.activeMaintenanceCompaction = undefined
          await transport?.close(); transport = undefined
          if (cell.domainCompactProof?.maintenanceId === maintenanceId) cell.domainCompactProof.drained = true
        }
      }) }
    return await compactor.compactNow(owner, signal, options.sourceCommandId)
  } finally { runtime.domainCompactControllers.delete(controller); barrier.release() }
}

export async function recoverDomainCompact(runtime, bot, options = {}) {
  const journal = await readMaintenanceJournal(bot.workspacePath)
  if (journal?.record.kind !== 'domain-compact') return
  let agent = runtime.ctx.agents.get(journal.record.sessionId)
  if (!agent) {
    const controller = runtime.ctx.get('sessionController')
    if (!controller) throw new Error('Cold domain compact recovery requires native Session Controller')
    const resolved = await controller.resolveAgent(journal.record.sessionId)
    if ('error' in resolved) throw resolved.error
    agent = resolved.agent
  }
  const owned = domainMaintenanceOwner(runtime, agent)
  const barrier = await runtime.coordinator.acquireBarrier(bot.botId, 'domain-compact', options)
  let transport
  try {
    return await agent.runMaintenance(async nativeSignal => {
      try {
        const signal = AbortSignal.any([nativeSignal, AbortSignal.timeout(60000), ...(options.signal ? [options.signal] : [])])
        signal.throwIfAborted()
        await runtime.ctx.sessions.flush(agent.session)
        const host = { pid: process.pid, start: await processStart(), bootId: await currentBootId() }, proof = owned.cell.domainCompactProof
        transport = await maintenanceConnection(runtime, bot.workspacePath, 'recover')
        const request = { kind: 'recover', maintenanceKind: 'domain-compact', scope: owned.scope, role: bot.defaultRole, host,
          captured: proof?.maintenanceId === journal.record.maintenanceId && proof.drained && isDeepStrictEqual(proof.host, host) }
        let result = await transport.request({ ...request, log: await runtime.ctx.sessionQuery.readSession(agent.id) })
        if (result.kind === 'native-pending') {
          signal.throwIfAborted()
          for (const closure of result.closures) agent.session.append('compaction/end', closure)
          await runtime.ctx.sessions.flush(agent.session)
          result = await transport.request({ ...request, log: await runtime.ctx.sessionQuery.readSession(agent.id) })
        }
        await publish(runtime, agent, result)
        await restoreContext(owned.state)
        await transport.request({ kind: 'finish' })
        return { kind: 'recovered', needed: true, maintenanceRecovered: true, domainCompactRecovered: true,
          maintenanceId: result.maintenanceId, ...(result.commit ? { head: result.commit } : {}) }
      } finally { await transport?.close(); transport = undefined }
    })
  } finally { barrier.release() }
}
