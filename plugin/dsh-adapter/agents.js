// Native Inbox operations; caller owns admission, cancellation and flush policy.

export function readAgentInboxCounts(agent) {
  return { nextTurn: agent.inbox.nextTurn.length, nextStep: agent.inbox.nextStep.length }
}

/** Put back original undispatched claims, preserving order and native identities. */
export function restoreAgentClaims(agent, messages, dispatched = new Set()) {
  const queued = new Set([...agent.inbox.nextTurn, ...agent.inbox.nextStep].map(message => message.id))
  const fresh = messages.filter(message => !dispatched.has(message.id) && !queued.has(message.id))
  if (fresh.length) agent.inbox.splice('next-turn', 0, 0, fresh)
}

/** Pre-assembly gate failures have not dispatched their captured claims. */
export function parkAgentMessages(agent, messages) {
  if (messages.length) agent.inbox.splice('next-turn', 0, 0, messages)
}
