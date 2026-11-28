// Consolidated DSH Adapter: Tool escalation approval and schema projection helpers.
import { defineTool, projectToolSchema } from '@deepseek-ai/dsh-tools'
import { approveEscalation } from '@deepseek-ai/dsh-sandbox'

export { defineTool, projectToolSchema, approveEscalation }

export async function requestFullAccessApproval(ctx, { agent, callId, toolName = 'botctl', subject, justification, signal }) {
  const policy = ctx.sandboxPolicy.resolve(agent ? { session: agent.session } : {})
  await approveEscalation(
    { requestedMode: 'danger-full-access', effectiveMode: policy.mode, subject, justification },
    { approver: ctx.get('approval'), agent, callId, toolName, signal },
  )
}
