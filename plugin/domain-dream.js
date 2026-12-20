import { runMaintenanceLifecycle, recoverMaintenanceLifecycle } from '../core/maintenance/lifecycle.js'
import { AuxiliaryResponse } from './dsh-adapter/llm.js'
import { resolveNativeAgent } from './dsh-adapter/sessions.js'
import { maintenanceConnection as connection, domainMaintenanceOwner as owner } from './domain-maintenance.js'
import { isDeepStrictEqual } from 'node:util'
import { randomUUID } from 'node:crypto'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import { processStart, currentBootId } from './recovery.js'
import { readMaintenanceJournal } from '../core/maintenance/journal.js'
import { validateDomainDreamPlan } from '../core/maintenance/domain-dream-plan.js'
import { dreamInputType, dreamOutputType, dreamResultType, dreamUsage } from '../core/maintenance/domain-dream-audit.js'
import { contextHash, freezeContext } from './context-hash.js'
import { restoreContext } from './context-checkpoint.js'
import { redact } from './redact.js'

async function publishResult(runtime, agent, result) {
  const expected = { schemaVersion: 1, maintenanceId: result.maintenanceId, outcome: result.kind,
    ...(result.commit ? { commit: result.commit, checkpointHash: contextHash(result.checkpoint) } : {}) }
  const log = await runtime.ctx.sessionQuery.readSession(agent.id)
  const prior = log.events.filter(event => event.type === dreamResultType && event.data.maintenanceId === result.maintenanceId)
  if (prior.length > 1 || prior.length && (!prior[0].ignorable || !isDeepStrictEqual(prior[0].data, expected))) throw new Error('Native Dreaming settlement contradicts its journal')
  if (!prior.length) appendPluginRecord(agent.session, dreamResultType, expected)
  await runtime.ctx.sessions.flush(agent.session)
}

/** Explicit owner maintenance; reserved still blocks all business dispatch. */
export async function runDomainDream(runtime, agent, options = {}) {
  options = { ...options }
  if (options.timeoutMs !== undefined && (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1 || options.timeoutMs > 3600000)) throw new Error('Invalid domain maintenance timeout')
  const { state, bot, scope, cell } = owner(runtime, agent)
  const parentSleep = options.parentSleep
  const barrier = options.holdBarrier === false ? null : await runtime.coordinator.acquireBarrier(bot.botId, 'domain-dream', options)
  let transport
  const controller = new AbortController(), maintenanceId = `dream-${randomUUID()}`
  runtime.domainDreamControllers ??= new Set()
  runtime.domainDreamControllers.add(controller)
  try {
    const host = { pid: process.pid, start: await processStart(), bootId: await currentBootId() }
    return await agent.runMaintenance(async nativeSignal => {
      const signal = AbortSignal.any([nativeSignal, controller.signal, AbortSignal.timeout(options.timeoutMs ?? 300000), ...(options.signal ? [options.signal] : [])])
      let activeSignal = signal
      try {
        return await runMaintenanceLifecycle({
          execution: 'model',
          checkCancellation: () => activeSignal.throwIfAborted(),
          begin: async () => {
            signal.throwIfAborted()
            await runtime.ctx.sessions.flush(agent.session)
            const log = await runtime.ctx.sessionQuery.readSession(agent.id), selection = agent.model.current()
            if (!selection?.provider || !selection.model) {
              if (!parentSleep) throw new Error('Domain Dreaming requires an explicit current model selection')
            }
            const model = selection?.provider && selection.model ? { provider: selection.provider, model: selection.model, maxTokens: 4096 } : null
            if (parentSleep) {
              if (await readMaintenanceJournal(bot.workspacePath, process.env, { slot: 'child' })) throw new Error('Existing child maintenance requires recovery')
            } else if (await readMaintenanceJournal(bot.workspacePath) || await readMaintenanceJournal(bot.workspacePath, process.env, { slot: 'child' })) {
              throw new Error('Existing maintenance requires recovery')
            }
            transport = await connection(runtime, bot.workspacePath, 'begin')
            const lost = new AbortController()
            void transport.child.done.then(() => lost.abort(new Error('Maintenance writer exited')), error => lost.abort(error))
            activeSignal = AbortSignal.any([signal, lost.signal])
            cell.domainDreamProof = { maintenanceId, host, drained: false }
            return transport.request({ kind: 'begin', scope, role: bot.defaultRole, log, model, host, maintenanceId, ...(parentSleep ? { parentSleep } : {}) })
          },
          start: async prepared => {
            appendPluginRecord(agent.session, dreamInputType, { schemaVersion: 1, maintenanceId: prepared.maintenanceId, scope,
              head: prepared.capture.head, captureHash: prepared.capture.captureHash, requestHash: contextHash(prepared.request) })
            await runtime.ctx.sessions.flush(agent.session)
            await transport.request({ kind: 'start' })
          },
          execute: async prepared => {
            const request = Object.freeze({ ...prepared.request, messages: freezeContext(prepared.request.messages), signal: activeSignal })
            cell.domainDreamRequests ??= new WeakSet()
            cell.domainDreamRequests.add(request); cell.activeDomainDream = prepared.maintenanceId
            const assembler = new AuxiliaryResponse('Domain Dreaming stream exceeds its byte budget')
            try { await assembler.consume(agent.ctx, request) }
            finally { cell.activeDomainDream = undefined; cell.domainDreamRequests.delete(request) }
            activeSignal.throwIfAborted()
            const blocks = assembler.blocks()
            if (!assembler.isCompleteText(blocks)) throw new Error(`Domain Dreaming did not complete a text-only response (${assembler.finish.kind}${assembler.finish.failure?.message ? ': ' + assembler.finish.failure.message : ''})`)
            const raw = blocks.filter(block => block.type === 'text').map(block => block.text).join('')
            return { raw, plan: await validateDomainDreamPlan(bot.workspacePath, prepared.capture, raw), usage: dreamUsage(assembler.usage) }
          },
          plan: async (prepared, output) => {
            owner(runtime, agent)
            appendPluginRecord(agent.session, dreamOutputType, { schemaVersion: 1, maintenanceId: prepared.maintenanceId,
              captureHash: prepared.capture.captureHash, requestHash: contextHash(prepared.request), planHash: output.plan.planHash,
              rawOutputHash: output.plan.rawOutputHash, usage: output.usage })
            await runtime.ctx.sessions.flush(agent.session)
            await transport.request({ kind: 'plan', raw: output.raw, log: await runtime.ctx.sessionQuery.readSession(agent.id) })
          },
          commit: () => transport.request({ kind: 'commit' }),
          publish: result => publishResult(runtime, agent, result),
          refresh: () => restoreContext(state),
          finish: () => transport.request({ kind: 'finish' }),
          abort: () => transport.request({ kind: 'abort' }),
          close: async () => {
            await transport?.close(); transport = undefined
            if (cell.domainDreamProof?.maintenanceId === maintenanceId) cell.domainDreamProof.drained = true
          },
        })
      } catch (error) { throw new Error(await redact(error.message ?? String(error), bot.workspacePath)) }
    })
  } finally {
    runtime.domainDreamControllers.delete(controller)
    barrier?.release()
  }
}

export async function recoverDomainDream(runtime, bot, options = {}) {
  const parentSleep = options.parentSleep
  const journal = await readMaintenanceJournal(bot.workspacePath, process.env, { slot: parentSleep ? 'child' : 'primary' })
  if (journal?.record.kind !== 'domain-dream') return
  let agent = runtime.ctx.agents.get(journal.record.sessionId)
  if (!agent) {
    const controller = runtime.ctx.get('sessionController')
    if (!controller) throw new Error('Cold Dreaming recovery requires the native Session Controller')
    agent = await resolveNativeAgent(runtime.ctx, journal.record.sessionId)
  }
  const owned = owner(runtime, agent)
  const barrier = options.holdBarrier === false ? null : await runtime.coordinator.acquireBarrier(bot.botId, 'domain-dream', options)
  let transport
  try {
    return await agent.runMaintenance(async nativeSignal => {
      try {
        const signal = AbortSignal.any([nativeSignal, AbortSignal.timeout(60000), ...(options.signal ? [options.signal] : [])])
        signal.throwIfAborted()
        await runtime.ctx.sessions.flush(agent.session)
        const host = { pid: process.pid, start: await processStart(), bootId: await currentBootId() }
        const proof = owned.cell.domainDreamProof
        signal.throwIfAborted()
        transport = await connection(runtime, bot.workspacePath, 'recover')
        return await recoverMaintenanceLifecycle({
          recover: async () => transport.request({ kind: 'recover', scope: owned.scope, role: bot.defaultRole,
            log: await runtime.ctx.sessionQuery.readSession(agent.id), host, ...(parentSleep ? { parentSleep } : {}),
            captured: proof?.maintenanceId === journal.record.maintenanceId && proof.drained && isDeepStrictEqual(proof.host, host) }),
          publish: result => publishResult(runtime, agent, result), refresh: () => restoreContext(owned.state),
          finish: () => transport.request({ kind: 'finish' }), close: async () => { await transport?.close(); transport = undefined },
          result: result => ({ kind: 'recovered', needed: true, maintenanceRecovered: true, domainDreamRecovered: true,
            maintenanceId: result.maintenanceId, ...(result.commit ? { head: result.commit } : {}) }),
        })
      } finally { await transport?.close(); transport = undefined }
    })
  } finally { barrier?.release() }
}
