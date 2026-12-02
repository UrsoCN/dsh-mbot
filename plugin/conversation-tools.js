// One native registration/approval/execution lifecycle with scope-specific policies.
import { isDeepStrictEqual } from 'node:util'
import { conversationForSession } from './conversations.js'
import { conversationViewScope } from './conversation-view.js'
import { validateDomainScope } from '../core/conversation/profile.js'
import { freezeContext } from '../core/conversation/hash.js'
import { requiredToolText, toolCommand, domainToolCommand, toolResult } from '../core/conversation/tools.js'
import { privateDefinition, domainDefinition } from './tool-definitions.js'
import { requestFullAccessApproval } from './dsh-adapter/tools.js'

function privateCall(ctx, args, exec) {
  let approval
  if (process.env.MBOT_RUN_ID !== undefined) throw new Error('Managed runs use Bash botctl under the host guard; native botctl is unavailable here')
  const selection = { sessionId: exec.agent?.id ?? exec.agent?.session?.id }
  if (conversationForSession(ctx.mbot.registry(), selection.sessionId)) throw new Error('Reserved conversation has no data tool permission')
  const runtime = ctx.get('mbotRuntime')
  if (args.action.startsWith('worker_')) {
    if (!exec.agent || !runtime) throw new Error('Worker operations require an active native Chief Session')
    if (args.action === 'worker_spawn') {
      requiredToolText(args.bot, 'bot'); requiredToolText(args.task_id, 'task_id')
      approval = { subject: 'MBot task delegation', justification: `Delegate task ${args.task_id} to ${args.bot}, with permission to append that task result and its memory candidates.` }
    } else requiredToolText(args.worker_id, 'worker_id')
    if (args.action === 'worker_message') requiredToolText(args.text, 'text', false)
    return { approval, invoke: async () => JSON.stringify(await runtime.workerAction(exec.agent, args.action, args, exec.signal)) }
  }
  const lease = exec.agent && runtime?.managed(exec.agent) ? runtime.dataLease(exec.agent) : undefined
  if (lease && ['task_result', 'remember'].includes(args.action) && args.as !== undefined && args.as !== lease.snapshot.role) {
    throw new Error('Result/candidate author must match the managed role')
  }
  const command = toolCommand(lease && ['task_result', 'remember'].includes(args.action) ? { ...args, as: lease.snapshot.role } : args)
  // Capture the target before approval so another window cannot redirect this call.
  const workspace = lease?.snapshot.workspace ?? ctx.mbot.workspace(selection)
  if (!exec.agent || !runtime?.worker(exec.agent)) approval = { subject: 'MBot workspace operation',
    justification: `botctl ${args.action} on the configured bot repository; updates create audited Git commits.` }
  return { approval, invoke: () => lease
    ? lease.execute(command.program, command.argv, { signal: exec.signal, input: command.input })
    : ctx.mbot.execute(command.program, command.argv, { signal: exec.signal, input: command.input, workspace }) }
}

function domainCall(ctx, scope, candidates, args, exec) {
  if (process.env.MBOT_RUN_ID !== undefined) throw new Error('Nested native domain tools are unavailable')
  const runtime = ctx.get('mbotRuntime')
  if (!exec.agent || !runtime?.managed(exec.agent)) throw new Error('Domain tool requires its managed Agent')
  const registration = conversationForSession(ctx.mbot.registry(), exec.agent.id)
  if (!registration || !isDeepStrictEqual(conversationViewScope(registration), scope)) throw new Error('Domain tool ownership changed')
  const lease = runtime.dataLease(exec.agent)
  if (lease.identity.botId !== scope.botId || lease.identity.sessionId !== scope.sessionId
    || !isDeepStrictEqual(lease.snapshot.conversation, scope)
    || (lease.snapshot.candidateVersion === 1) !== candidates) throw new Error('Domain tool does not own this turn')
  const argv = domainToolCommand(args, lease.snapshot, exec.callId)
  return { approval: {
    subject: args.action === 'remember' ? 'MBot conversation candidate' : 'MBot published conversation documents',
    justification: args.action === 'remember' ? 'Submit an untrusted memory candidate to this conversation domain.' : 'Read the fixed, explicitly published document view for this conversation.' },
    fallback: 'Domain data operation failed', invoke: () => lease.execute('botctl', argv, { signal: exec.signal }) }
}

export function registerConversationBotctl(ctx, options = {}) {
  const domain = options.scope !== undefined
  const scope = domain ? freezeContext(structuredClone(validateDomainScope(options.scope))) : undefined
  const candidates = options.candidates ?? true
  const execute = async (input, exec) => {
    if (!input || typeof input !== 'object' || Array.isArray(input) || typeof input.action !== 'string') throw new Error('Invalid botctl arguments')
    const args = structuredClone(input)
    const call = domain ? domainCall(ctx, scope, candidates, args, exec) : privateCall(ctx, args, exec)
    if (call.approval) await requestFullAccessApproval(ctx, { ...call.approval, agent: exec.agent, callId: exec.callId, signal: exec.signal })
    return toolResult(await call.invoke(), call.fallback)
  }
  return ctx.tools.register(domain ? domainDefinition(execute, candidates) : privateDefinition(execute, options))
}
