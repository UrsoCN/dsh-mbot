import { MessageIndex, deliveryReceipt } from './messages.js'
import { redactValue } from './redact.js'
import { contextAuditEvent } from './context-state.js'
import { validateDomainMessage, domainMessageScope } from '../core/conversation/message.js'
import { proveTurnReceipt, pendingReceipt } from './receipt-proof.js'
import { isDeepStrictEqual } from 'node:util'

/** Caller has confirmed its bound route; query never trusts presentation cards. */
export async function messageReceipt(runtime, agent, botId, rpcId, binding, confirmation) {
  const bot = runtime.ctx.mbot.bot({ botId })
  const log = await runtime.ctx.sessionQuery.readSession(agent.id)
  if (log.session.id !== agent.id || log.session.cwd !== bot.workspacePath) throw new Error('Native receipt Session identity changed')
  const index = new MessageIndex()
  for (const event of log.events) index.apply(event, log.inheritedEventCount)
  const record = index.requests.get(rpcId)
  if (!record) return
  const conversation = binding.schemaVersion === 2 ? domainMessageScope(binding) : undefined
  if (conversation) validateDomainMessage(record.message, conversation)
  if (record.conflict || !record.message.source.mbot || Object.keys(binding).some(key => record.message.source.mbot[key] !== binding[key])) throw new Error('Native request conflicts with its owner reply route')
  const receipt = deliveryReceipt(record, confirmation)
  const observedThroughSeq = log.events.at(-1)?.seq ?? -1
  const result = (status, final = false) => ({ ...receipt, result: { schemaVersion: 1, status, final, observedThroughSeq } })
  if (record.delivery === 'queued') return result('queued')
  if (record.delivery === 'claimed') return result('running')
  if (record.delivery === 'cancelled') return result('cancelled', confirmation === 'confirmed')
  const turn = index.turns.get(record.turn)
  if (!turn || turn.endSeq !== record.endSeq) return result('unverified')
  const events = log.events.filter(event => event.seq >= turn.startSeq && event.seq <= turn.endSeq && contextAuditEvent(event))
  const workers = await runtime.workerLogs(events)
  let proved
  try {
    proved = await proveTurnReceipt({ workspace: bot.workspacePath, botId, sessionId: agent.id,
      record, turn, confirmation, events, workers, ...(conversation ? { conversation, log } : {}) })
  } catch {
    proved = pendingReceipt('unverified', 'Audit proof could not be validated')
  }
  const verified = { ...receipt, result: { ...proved, observedThroughSeq } }
  const safe = await redactValue(verified, bot.workspacePath)
  // A later credential registration can redact an already sealed answer or
  // route. Never release altered bytes under the original verified replyId.
  if (verified.result.final && !isDeepStrictEqual(safe, verified)) {
    return { ...await redactValue(receipt, bot.workspacePath), result: { schemaVersion: 1, status: 'unverified', final: false,
      observedThroughSeq, error: 'Current redaction policy changes the sealed reply or delivery identity' } }
  }
  return safe
}
