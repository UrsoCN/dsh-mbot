// Consolidated DSH Adapter: Agent gate/inbox/maintenance/LLM stream helpers.
import { createUserMessage } from '@deepseek-ai/dsh-llm'

export { createUserMessage }

export function readAgentInboxCounts(agent) {
  return {
    nextTurn: agent?.inbox?.nextTurn?.length ?? 0,
    nextStep: agent?.inbox?.nextStep?.length ?? 0,
  }
}

export function parkAgentMessages(agent, messages) {
  if (!agent?.inbox || !Array.isArray(messages) || !messages.length) return
  agent.inbox.splice('next-turn', 0, 0, messages)
}

export function isAgentIdle(agent) {
  return agent?.status === 'idle'
}

export async function streamAuxiliaryLlm(ctx, request, { maxBytes = 262144, signal } = {}) {
  const chunks = []
  let bytes = 0
  let usage = null
  for await (const event of ctx.llm.stream({ ...request, signal })) {
    if (event.type === 'block-end' && event.block?.type === 'text') {
      const text = event.block.text ?? ''
      bytes += Buffer.byteLength(text)
      if (bytes > maxBytes) throw new Error('Auxiliary model output exceeded byte budget')
      chunks.push(text)
    } else if (event.type === 'usage' && event.usage) {
      usage = event.usage
    } else if (event.type === 'finish' && event.reason?.kind && event.reason.kind !== 'stop') {
      throw new Error(`Auxiliary model finished unexpectedly: ${event.reason.kind}`)
    }
  }
  return { text: chunks.join(''), usage }
}
