// Trusted Host async peer bridge over registered `visibility: 'peer'` conversations.
// Never uses `ownerMailbox`, `botctl talk`, or DSH Agent Teams, and never holds sender
// locks while waiting for recipient execution.
import {
  PeerRateLimiter,
  advancePeerHop,
  authorizePeerRoute,
  createPeerEnvelope,
  formatPeerEnvelopeText,
} from '../core/conversation/peer.js'
import { captureSecrets } from '../core/transaction/render.js'

function codedError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

export function createPeerBridge(runtime, options = {}) {
  const rateLimiter = new PeerRateLimiter({
    maxRequests: options.maxRequests ?? 30,
    windowMs: options.windowMs ?? 60_000,
  })

  const resolvePeerRoute = (fromBotId, toBotId) => {
    if (!runtime.ready || runtime.closed) throw new Error('MBot Runtime is unavailable for peer delivery')
    if (fromBotId === toBotId) throw codedError('MBOT_PEER_SELF_MESSAGE', 'Peer Bot cannot send an envelope to itself')
    const fromBot = runtime.ctx.mbot.bot({ botId: fromBotId })
    if (!fromBot) throw codedError('MBOT_PEER_UNAUTHORIZED', `Unknown or retired sender Bot: ${fromBotId}`)
    const toBot = runtime.ctx.mbot.bot({ botId: toBotId })
    if (!toBot) throw codedError('MBOT_PEER_UNAUTHORIZED', `Unknown or retired target Bot: ${toBotId}`)
    const registry = runtime.ctx.mbot.registry()
    const record = (registry.conversations ?? []).find(item => (
      item.botId === toBot.botId
      && item.source?.visibility === 'peer'
      && item.source.principalId === fromBot.botId
      && Array.isArray(item.allowedSenders)
      && item.allowedSenders.includes(fromBot.botId)
    ))
    if (!record) {
      throw codedError('MBOT_PEER_UNAUTHORIZED', 'Target Bot has no authorized peer conversation for this sender')
    }
    const targetAgent = runtime.ctx.agents.get(record.sessionId)
    if (!targetAgent) {
      throw new Error(`Target peer conversation Session is not live or attached: ${record.sessionId}`)
    }
    const mailbox = runtime.conversationMailbox(targetAgent, {
      ...record.source,
      senderId: fromBot.botId,
      replyRoute: record.replyRoute,
    })
    return { fromBot, toBot, record, targetAgent, mailbox }
  }

  return Object.freeze({
    async send(input = {}) {
      const captured = structuredClone({
        fromBotId: input.fromBotId,
        toBotId: input.toBotId,
        requestId: input.requestId,
        text: input.text,
        correlationId: input.correlationId,
        causationId: input.causationId,
        hop: input.hop,
        maxHops: input.maxHops,
        ttlMs: input.ttlMs,
        kind: input.kind,
        parentEnvelope: input.parentEnvelope,
        now: input.now,
      })
      let senderBotId = captured.fromBotId
      if (input.fromAgent !== undefined) {
        const senderState = runtime.states.get(input.fromAgent)
        if (!senderState) throw codedError('MBOT_PEER_UNAUTHORIZED', 'Sender Agent is not managed by this MBot Runtime')
        if (senderBotId !== undefined && senderBotId !== senderState.botId) {
          throw codedError('MBOT_PEER_UNAUTHORIZED', 'Sender Bot identity does not match the attested Agent')
        }
        senderBotId = senderState.botId
      }
      const { fromBot, toBot, record, mailbox } = resolvePeerRoute(senderBotId, captured.toBotId)
      try {
        // Redact sender credentials BEFORE the envelope leaves the sender's boundary.
        const secrets = captureSecrets(fromBot.workspacePath, process.env)
        const now = captured.now ?? new Date()
        const envelope = captured.parentEnvelope
          ? advancePeerHop(captured.parentEnvelope, {
            fromBotId: senderBotId,
            toBotId: toBot.botId,
            requestId: captured.requestId,
            text: captured.text,
            kind: captured.kind,
            ttlMs: captured.ttlMs,
            now,
            secrets,
          })
          : createPeerEnvelope({
            fromBotId: senderBotId,
            toBotId: toBot.botId,
            requestId: captured.requestId,
            text: captured.text,
            correlationId: captured.correlationId,
            causationId: captured.causationId,
            hop: captured.hop,
            maxHops: captured.maxHops,
            ttlMs: captured.ttlMs,
            kind: captured.kind,
            now,
            secrets,
          })
        authorizePeerRoute(
          { toBotId: toBot.botId, allowedPeers: record.allowedSenders, maxHops: options.maxHops },
          envelope,
          { now, rateLimiter },
        )
        // Non-blocking: returns once target Inbox flush confirms, never waiting for recipient turn.
        const delivery = await mailbox.send({
          requestId: envelope.requestId,
          correlationId: envelope.correlationId,
          text: formatPeerEnvelopeText(envelope),
        })
        return {
          envelope,
          delivery,
          conversationId: record.conversationId,
          sessionId: record.sessionId,
          replyRoute: record.replyRoute,
        }
      } finally {
        mailbox.dispose()
      }
    },

    async receipt({ fromBotId, toBotId, requestId }) {
      const { mailbox } = resolvePeerRoute(fromBotId, toBotId)
      try {
        return await mailbox.receipt(requestId)
      } finally {
        mailbox.dispose()
      }
    },

    outbox({ fromBotId, toBotId, transport }) {
      const { mailbox } = resolvePeerRoute(fromBotId, toBotId)
      try {
        return { outbox: runtime.replyOutbox(mailbox, transport), dispose: () => mailbox.dispose() }
      } catch (error) {
        mailbox.dispose()
        throw error
      }
    },
  })
}
