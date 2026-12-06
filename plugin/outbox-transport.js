// Trusted same-Host adapter for the maintained IM captured-route-v1 contract.
// The target is owned before any await; dispatch cannot choose another route.
import { canonical, contextHash, freezeContext } from '../core/conversation/hash.js'
import { isDeepStrictEqual } from 'node:util'

const transports = new WeakMap()
const id = value => typeof value === 'string' && !!value && value.length <= 1024 && !/[\0\r\n]/u.test(value)
export function capturedReplyTarget(input) {
  const target = structuredClone(input)
  const route = target?.route
  if (!target || !isDeepStrictEqual(Object.keys(target).sort(), ['accountId', 'channel', 'fingerprint', 'route'])
    || !['telegram', 'qq'].includes(target.channel) || !id(target.accountId) || !/^[a-f0-9]{64}$/u.test(target.fingerprint ?? '')
    || !route || !['eventId', 'messageId', 'conversationId', 'actorId'].every(key => id(route[key]))
    || route.threadId !== undefined && !id(route.threadId) || !/^[a-f0-9]{64}$/u.test(route.capturedEvidenceHash ?? '')
    || Object.keys(route).some(key => !['eventId', 'messageId', 'conversationId', 'actorId', 'threadId', 'capturedEvidenceHash'].includes(key))) {
    throw new Error('Invalid captured IM reply target')
  }
  return freezeContext({ contract: 'captured-route-v1', ...target, replyRoute: `im-captured-v1:${contextHash(target)}` })
}

/** Controller is the authenticated IM Host service, never a model tool. */
export function capturedReplyTransport(controller, input) {
  if (typeof controller?.replyChecked !== 'function') throw new Error('IM Host lacks replyChecked')
  const target = capturedReplyTarget(input)
  // Own the actual service method too; later mutation cannot redirect it.
  const checked = controller.replyChecked.bind(controller)
  const capability = Object.freeze({ target })
  transports.set(capability, { target, async dispatch(reply, signal) {
    if (reply.replyRoute !== target.replyRoute || typeof reply.text !== 'string' || !reply.text.trim() || reply.text.length > 4000) {
      throw new Error('Reply is incompatible with the captured IM route')
    }
    return checked(target.accountId, structuredClone(target.route), reply.text, { expectedFingerprint: target.fingerprint, signal })
  } })
  return capability
}

export function capturedTransport(capability) {
  const transport = transports.get(capability)
  if (!transport || canonical(capability.target) !== canonical(transport.target)) throw new Error('Expected a trusted captured reply transport')
  return transport
}
