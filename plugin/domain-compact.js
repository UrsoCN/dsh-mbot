import { runMaintenanceLifecycle, recoverMaintenanceLifecycle } from '../core/maintenance/lifecycle.js'
import { resolveNativeAgent } from './dsh-adapter/sessions.js'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import { maintenanceConnection, domainMaintenanceOwner } from './domain-maintenance.js'
import { readMaintenanceJournal } from '../core/maintenance/journal.js'
import { processStart, currentBootId } from './recovery.js'
import { contextHash } from './context-hash.js'
import { restoreContext } from './context-checkpoint.js'
import { domainCompactResultType } from '../core/maintenance/domain-compact-audit.js'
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
  const parentSleep = options.parentSleep
  const barrier = options.holdBarrier === false ? null : await runtime.coordinator.acquireBarrier(bot.botId, 'domain-compact', options)
  const controller = new AbortController(), maintenanceId = `compact-${randomUUID()}`
  runtime.domainCompactControllers ??= new Set(); runtime.domainCompactControllers.add(controller)
  let transport
  try {
    const host = { pid: process.pid, start: await processStart(), bootId: await currentBootId() }
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(options.timeoutMs ?? 300000), ...(options.signal ? [options.signal] : [])])
    // compactNow accepts ManualCompactAgentContext. Delegate its maintenance
    // callback to the real Agent and keep audit/flush/helper drain inside it.
    const owner = { session: agent.session, options: agent.options,
      runMaintenance: task => agent.runMaintenance(async nativeSignal => {
        const activeSignal = AbortSignal.any([signal, nativeSignal])
        let operationSignal = activeSignal
        try {
          return await runMaintenanceLifecycle({
            execution: 'native', checkCancellation: () => operationSignal.throwIfAborted(),
            begin: async () => {
              activeSignal.throwIfAborted()
              await runtime.ctx.sessions.flush(agent.session)
              if (parentSleep) {
                if (await readMaintenanceJournal(bot.workspacePath, process.env, { slot: 'child' })) throw new Error('Existing child maintenance requires recovery')
              } else if (await readMaintenanceJournal(bot.workspacePath) || await readMaintenanceJournal(bot.workspacePath, process.env, { slot: 'child' })) {
                throw new Error('Existing maintenance requires recovery')
              }
              transport = await maintenanceConnection(runtime, bot.workspacePath, 'begin')
              const lost = new AbortController()
              void transport.child.done.then(() => lost.abort(new Error('Maintenance writer exited')), error => lost.abort(error))
              operationSignal = AbortSignal.any([activeSignal, lost.signal])
              cell.domainCompactProof = { maintenanceId, host, drained: false }
              return transport.request({ kind: 'begin', maintenanceKind: 'domain-compact', maintenanceId, host, ...(parentSleep ? { parentSleep } : {}),
                scope, role: bot.defaultRole, log: await runtime.ctx.sessionQuery.readSession(agent.id), model: null })
            },
            start: async () => { await restoreContext(state); await transport.request({ kind: 'start' }) },
            execute: async prepared => {
              cell.activeMaintenanceCompaction = { schemaVersion: 2, maintenanceId, workspace: bot.workspacePath,
                memoryCommit: prepared.capture.head, knowledgeVersion: prepared.capture.knowledge.version, conversation: scope }
              try { return await task(operationSignal) } finally { cell.activeMaintenanceCompaction = undefined }
            },
            plan: async () => {
              domainMaintenanceOwner(runtime, agent)
              await runtime.ctx.sessions.flush(agent.session)
              await transport.request({ kind: 'plan', raw: null, log: await runtime.ctx.sessionQuery.readSession(agent.id) })
            },
            commit: () => transport.request({ kind: 'commit' }),
            publish: result => publish(runtime, agent, result), refresh: () => restoreContext(state),
            finish: () => transport.request({ kind: 'finish' }), abort: () => transport.request({ kind: 'abort' }),
            close: async () => {
              cell.activeMaintenanceCompaction = undefined
              await transport?.close(); transport = undefined
              if (cell.domainCompactProof?.maintenanceId === maintenanceId) cell.domainCompactProof.drained = true
            },
            result: (prepared, result, committed) => ({ kind: 'compacted', maintenanceId, compacted: result !== null,
              memoryCommit: prepared.capture.head, knowledgeVersion: prepared.capture.knowledge.version, commit: committed.commit,
              ...(result ? { compactionId: result.compactionId, shadowedCount: result.shadowedSeqs.length,
                shadowedTokenCount: result.shadowedTokenCount, summarySeq: result.summarySeq } : {}),
              proofs: [...state.compactionCatalog.values()].filter(proof => proof.input.runId === maintenanceId) }),
          })
        } catch (error) { throw new Error(await redact(error.message ?? String(error), bot.workspacePath)) }
      }) }
    return await compactor.compactNow(owner, signal, options.sourceCommandId)
  } finally { runtime.domainCompactControllers.delete(controller); barrier?.release() }
}

export async function recoverDomainCompact(runtime, bot, options = {}) {
  const parentSleep = options.parentSleep
  const journal = await readMaintenanceJournal(bot.workspacePath, process.env, { slot: parentSleep ? 'child' : 'primary' })
  if (journal?.record.kind !== 'domain-compact') return
  let agent = runtime.ctx.agents.get(journal.record.sessionId)
  if (!agent) {
    const controller = runtime.ctx.get('sessionController')
    if (!controller) throw new Error('Cold domain compact recovery requires native Session Controller')
    agent = await resolveNativeAgent(runtime.ctx, journal.record.sessionId)
  }
  const owned = domainMaintenanceOwner(runtime, agent)
  const barrier = options.holdBarrier === false ? null : await runtime.coordinator.acquireBarrier(bot.botId, 'domain-compact', options)
  let transport
  try {
    return await agent.runMaintenance(async nativeSignal => {
      try {
        const signal = AbortSignal.any([nativeSignal, AbortSignal.timeout(60000), ...(options.signal ? [options.signal] : [])])
        signal.throwIfAborted()
        await runtime.ctx.sessions.flush(agent.session)
        const host = { pid: process.pid, start: await processStart(), bootId: await currentBootId() }, proof = owned.cell.domainCompactProof
        transport = await maintenanceConnection(runtime, bot.workspacePath, 'recover')
        const request = { kind: 'recover', maintenanceKind: 'domain-compact', scope: owned.scope, role: bot.defaultRole, host, ...(parentSleep ? { parentSleep } : {}),
          captured: proof?.maintenanceId === journal.record.maintenanceId && proof.drained && isDeepStrictEqual(proof.host, host) }
        return await recoverMaintenanceLifecycle({
          recover: async () => transport.request({ ...request, log: await runtime.ctx.sessionQuery.readSession(agent.id) }),
          closeNative: async closures => {
            signal.throwIfAborted()
            for (const closure of closures) agent.session.append('compaction/end', closure)
            await runtime.ctx.sessions.flush(agent.session)
          },
          publish: result => publish(runtime, agent, result), refresh: () => restoreContext(owned.state),
          finish: () => transport.request({ kind: 'finish' }),
          close: async () => { await transport?.close(); transport = undefined },
          result: result => ({ kind: 'recovered', needed: true, maintenanceRecovered: true, domainCompactRecovered: true,
            maintenanceId: result.maintenanceId, ...(result.commit ? { head: result.commit } : {}) }),
        })
      } finally { await transport?.close(); transport = undefined }
    })
  } finally { barrier?.release() }
}
