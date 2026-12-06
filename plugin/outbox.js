import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { OutboxStore, createOutboxEntry } from '../core/outbox/store.js'
import { capturedTransport } from './outbox-transport.js'
import { mailboxCapability } from './mailbox-facade.js'

function summary(state, verified = true) {
  if (!state) return undefined
  const { entry } = state
  return { schemaVersion: 1, phase: state.phase, verified, replyId: entry.reply.replyId,
    requestId: entry.reply.requestId, rpcId: entry.reply.rpcId, botId: entry.reply.botId, sessionId: entry.reply.sessionId,
    replyRoute: entry.reply.replyRoute, replyHash: entry.replyHash, textHash: entry.textHash, targetHash: entry.targetHash,
    audit: structuredClone(entry.audit),
    attempts: state.stages.filter(stage => stage.phase === 'claimed').length,
    ...(state.attempt ? { attemptId: state.attempt } : {}),
    ...(state.delivery ? { receipt: structuredClone(state.delivery.receipt) } : {}),
    ...(state.ack ? { ack: structuredClone(state.ack) } : {}) }
}
function refusal() {
  const error = new Error('Reply is not confirmed by the current native, reachable Git and settled journal proof')
  error.code = 'MBOT_REPLY_UNVERIFIED'
  return error
}

export function createReplyOutbox(runtime, mailbox, capability) {
  const bound = mailboxCapability(runtime, mailbox)
  const transport = capturedTransport(capability)
  if (bound.binding.replyRoute !== transport.target.replyRoute) throw new Error('Mailbox and captured IM target differ')
  const workspace = runtime.ctx.mbot.bot({ botId: bound.binding.botId }).workspacePath
  const store = new OutboxStore(workspace)
  const identity = requestId => ({ botId: bound.binding.botId, sessionId: bound.agent.id, rpcId: bound.requestId(requestId) })
  const check = () => { bound.check(); if (!runtime.ready || runtime.closed) throw new Error('Outbox Host is unavailable') }
  const verify = async (requestId, existing) => {
    check()
    const receipt = await mailbox.receipt(requestId)
    if (receipt?.confirmation !== 'confirmed' || !receipt.result.final || !receipt.result.reply || !receipt.result.audit) throw refusal()
    if (!receipt.result.reply.text.trim() || receipt.result.reply.text.length > 4000) throw new Error('Captured IM replies require 1–4000 text characters')
    const entry = createOutboxEntry(receipt.result.reply, receipt.result.audit, transport.target)
    if (!isDeepStrictEqual(entry.identity, identity(requestId)) || existing && !isDeepStrictEqual(entry, existing)) throw refusal()
    check()
    return entry
  }
  const operation = run => {
    try { check() } catch (error) { return Promise.reject(error) }
    const task = Promise.resolve().then(run)
    runtime.outboxOperations ??= new Set()
    runtime.outboxOperations.add(task)
    task.then(() => runtime.outboxOperations.delete(task), () => runtime.outboxOperations.delete(task))
    return task
  }
  return Object.freeze({
    target: transport.target,
    enqueue: requestId => operation(async () => {
      const entry = await verify(requestId)
      return store.transaction(entry.identity, async tx => { check(); await tx.enroll(entry); return summary(tx.state) })
    }),
    inspect: requestId => operation(async () => {
      const state = await store.inspect(identity(requestId))
      if (!state) return undefined
      let verified = true
      try { await verify(requestId, state.entry) } catch { verified = false }
      // Inspection never exposes stored reply text. A broken proof cannot be
      // used as a substitute for a current mailbox receipt or a delivery.
      return summary(state, verified)
    }),
    deliver: (requestId, options = {}) => {
      const signal = options.signal
      return operation(async () => {
        signal?.throwIfAborted()
        return store.transaction(identity(requestId), async tx => {
          if (!tx.state) throw new Error('Enqueue a verified reply before delivery')
          await verify(requestId, tx.state.entry)
          if (['delivered', 'acked'].includes(tx.state.phase)) return summary(tx.state)
          // Kernel lock ownership proves any earlier claiming Host no longer
          // holds this delivery. No PID heuristic or writer boundary is changed.
          if (tx.state.phase === 'claimed') await tx.advance('uncertain', { attemptId: tx.state.attempt, reason: 'interrupted-claim' })
          signal?.throwIfAborted(); check()
          const attemptId = randomUUID()
          await tx.advance('claimed', { attemptId })
          let result
          try { check(); result = await transport.dispatch(tx.state.entry.reply, signal) }
          catch { result = undefined }
          // Provider receipt is saved even if shutdown/caller cancellation has
          // started. The Host drains this actual operation before releasing.
          if (result?.sent === true && result.deliveryOutcome === 'confirmed' && result.verification === 'captured-route-v1'
            && result.platformContractVersion === 2 && typeof result.receipt?.messageId === 'string'
            && result.receipt.messageId && result.receipt.messageId.length <= 2048 && !/[\0\r\n]/u.test(result.receipt.messageId)) {
            await tx.advance('delivered', { attemptId, verification: 'captured-route-v1', platformContractVersion: 2,
              receipt: { messageId: result.receipt.messageId } })
          } else await tx.advance('uncertain', { attemptId, reason: 'transport-unknown' })
          return summary(tx.state)
        }, signal)
      })
    },
    ack: (requestId, input) => {
      // Capture caller bytes before awaiting verification or the kernel lock.
      const acknowledgement = structuredClone(input)
      return operation(() => store.transaction(identity(requestId), async tx => {
        if (!tx.state || !['delivered', 'acked'].includes(tx.state.phase)) throw new Error('Cannot ack an unconfirmed external delivery')
        await verify(requestId, tx.state.entry)
        const expected = { replyId: tx.state.entry.reply.replyId, replyHash: tx.state.entry.replyHash, targetHash: tx.state.entry.targetHash,
          attemptId: tx.state.attempt, receipt: tx.state.delivery.receipt }
        if (!isDeepStrictEqual(acknowledgement, expected)) throw new Error('Ack belongs to a different reply, attempt or target')
        if (tx.state.phase !== 'acked') await tx.advance('acked', expected)
        return summary(tx.state)
      }))
    },
  })
}
