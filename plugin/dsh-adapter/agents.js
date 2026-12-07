import * as nativeAgent from '@deepseek-ai/dsh-agent'
// Native Inbox operations; caller owns admission, cancellation and flush policy.

export function readAgentInboxCounts(agent) {
  return { nextTurn: agent.inbox.nextTurn.length, nextStep: agent.inbox.nextStep.length }
}

/** Put back original undispatched claims, preserving order and native identities. */
export function restoreAgentClaims(agent, messages, dispatched = new Set(), { isNextStep } = {}) {
  const queued = new Set([...agent.inbox.nextTurn, ...agent.inbox.nextStep].map(message => message.id))
  const fresh = messages.filter(message => !dispatched.has(message.id) && !queued.has(message.id))
  if (!fresh.length) return
  if (!isNextStep) {
    agent.inbox.splice('next-turn', 0, 0, fresh)
    return
  }
  const nextStep = [], nextTurn = []
  for (const message of fresh) (isNextStep(message) ? nextStep : nextTurn).push(message)
  if (nextStep.length) agent.inbox.splice('next-step', 0, 0, nextStep)
  if (nextTurn.length) agent.inbox.splice('next-turn', 0, 0, nextTurn)
}

/** Pre-assembly gate failures have not dispatched their captured claims. */
export function parkAgentMessages(agent, messages, options) {
  restoreAgentClaims(agent, messages, new Set(), options)
}

// This is an explicitly maintained local Host extension, never inferred from
// a same-named third-party method and never claimed as upstream rc.5 support.
export const MAINTAINED_HOST_PRIMITIVES_ABI = 'dsh-mbot/host-primitives/rc5-v1'
export function maintainedHostPrimitives(agent) {
  if (nativeAgent.MBOT_HOST_PRIMITIVES_ABI !== MAINTAINED_HOST_PRIMITIVES_ABI
    || agent?.mbotHostPrimitivesAbi !== MAINTAINED_HOST_PRIMITIVES_ABI) return false
  if (['pause', 'resume', 'wake', 'disableAgentInstructions'].some(name => typeof agent[name] !== 'function')
    || typeof agent.paused !== 'boolean' || typeof agent.agentInstructionsDisabled !== 'boolean') {
    throw new Error('Maintained Host primitive contract is incomplete; preserve the Session')
  }
  return true
}

export async function pauseNativeAgents(runtime, agents) {
  for (const agent of agents) if (maintainedHostPrimitives(agent)) agent.pause()
  for (const agent of agents) if (maintainedHostPrimitives(agent)
    && await runtime.ctx.sessions.flush(agent.session) !== true) throw new Error('Native pause flush was not confirmed; preserve the Session')
}

/** Use the native non-turn activity while wake validates/flushes and clears its Bot barrier. */
export async function fenceNativeWake(runtime, agents) {
  const held = []
  try {
    for (const agent of agents) if (maintainedHostPrimitives(agent)) {
      const release = Promise.withResolvers()
      const entry = { agent, release }
      entry.done = agent.runMaintenance(async signal => {
        entry.signal = signal
        await release.promise
      })
      held.push(entry)
    }
  } catch (error) {
    for (const entry of held) entry.release.resolve()
    await Promise.all(held.map(entry => entry.done))
    throw error
  }
  return {
    check() { for (const entry of held) entry.signal.throwIfAborted() },
    async resume() {
      this.check()
      for (const entry of held) entry.agent.resume()
      for (const entry of held) {
        if (await runtime.ctx.sessions.flush(entry.agent.session) !== true) throw new Error('Native resume flush was not confirmed')
        this.check()
      }
    },
    async retainPause() { await pauseNativeAgents(runtime, held.map(entry => entry.agent)) },
    async release(wake) {
      try {
        if (wake) for (const entry of held) entry.agent.wake()
      } finally {
        for (const entry of held) entry.release.resolve()
        await Promise.all(held.map(entry => entry.done))
      }
    },
  }
}
