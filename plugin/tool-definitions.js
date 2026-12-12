import { defineTool, projectToolSchema } from './dsh-adapter/tools.js'
import { actions } from '../core/conversation/tools.js'
import { freezeContext } from '../core/conversation/hash.js'

export function privateDefinition(execute, options = {}) {
  const workerActions = ['worker_spawn', 'worker_wait', 'worker_message', 'worker_stop']
  const available = options.role ? ['boot', 'lint', 'board_show', 'task_show', 'task_result', 'remember'] : options.workers ? [...actions, ...workerActions] : actions
  return defineTool({
    name: 'botctl',
    timeoutMs: 60000,
    description: 'Inspect and update the configured MBot Markdown/Git task board, task results and memory candidates. boot reads a role, status/lint inspect the workspace; remember only appends to inbox. Never writes MEMORY directly. Enabled native Chief Sessions may delegate a fixed task to a fresh Worker, wait, send a correction or stop that Worker. Calls require danger-full-access or approval because the bot data repository is host-managed; approval is for this call and does not change session permissions. Managed Sessions join their current audited turn; legacy headless mbot runs use Bash botctl. Human setup and run/dream controls use /mbot.',
    parameters: {
      action: { type: 'string', required: true, enum: available, description: 'Workspace operation.' },
      bot: { type: 'string', description: 'Role for boot, such as chief or coder.' },
      task_id: { type: 'string', description: 'Existing task id, for example 001.' },
      text: { type: 'string', description: 'Task title, result or memory fact candidate; task_result allows multiple lines.' },
      kind: { type: 'string', enum: ['fact', 'insight'], description: 'Candidate kind for remember (default fact; insight requires before, evidence, after and salience 1-5).' },
      before: { type: 'string', description: 'Prior belief/model invalidated by evidence (required for remember kind=insight).' },
      evidence: { type: 'string', description: 'Concrete counterexample, measurement, path or seq anchor (required for remember kind=insight).' },
      after: { type: 'string', description: 'Updated belief/criterion after revision (required for remember kind=insight).' },
      salience: { type: 'number', description: 'Integer salience 1-5 (required for remember kind=insight).' },
      topic: { type: 'string', description: 'Optional short topic label for remember kind=insight.' },
      state: { type: 'string', enum: ['todo', 'doing', 'blocked', 'done'], description: 'State for board_set or filter for board_show.' },
      owner: { type: 'string', description: 'Task owner role.' },
      reason: { type: 'string', description: 'Required explanation when marking blocked.' },
      ...(options.workers ? { worker_id: { type: 'string', description: 'Worker name or id belonging to this active turn.' } } : {}),
      as: { type: 'string', description: 'Result/candidate author role.' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute,
    presentCall: args => ({ card: 'generic', title: `botctl ${args.action}`, kind: ['boot', 'status', 'lint', 'board_show', 'task_show'].includes(args.action) ? 'read' : 'write' }),
  })
}

export const domainDefinition = (execute, candidates = false) => defineTool({
  name: 'botctl', timeoutMs: 60000,
  description: 'Read this conversation\'s explicitly published documents from its fixed Git snapshot. boot reads the current role and lists available references; view reads one listed path. The Host binds the Bot, conversation, role and snapshot. ' + (candidates ? 'remember submits an untrusted candidate for this domain only; it does not change long-term memory.' : 'Only these read operations are available.'),
  parameters: {
    action: { type: 'string', required: true, enum: ['boot', 'view', ...(candidates ? ['remember'] : [])], description: candidates ? 'Read the domain view or submit a domain memory candidate.' : 'Read the domain role or one published document.' },
    bot: { type: 'string', description: 'The current role, required only for boot.' },
    path: { type: 'string', description: 'Exact published document path, required only for view.' },
    ...(candidates ? { text: { type: 'string', description: 'Candidate text (1–16384 UTF-8 bytes), required only for remember.' } } : {}),
  },
  output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
  execute,
  presentCall: args => ({ card: 'generic', title: `botctl ${args.action}`, kind: args.action === 'remember' ? 'write' : 'read' }),
})

// Compare the actual native model declaration, not just the tool's name.
export const domainToolSchema = freezeContext(projectToolSchema(domainDefinition(async () => { throw new Error('Schema only') }), false))
export const domainCandidateToolSchema = freezeContext(projectToolSchema(domainDefinition(async () => { throw new Error('Schema only') }, true), false))
export function domainSchema(snapshot) {
  if (snapshot.candidateVersion !== undefined && snapshot.candidateVersion !== 1) throw new Error('Unsupported domain candidate version')
  return snapshot.candidateVersion === 1 ? domainCandidateToolSchema : domainToolSchema
}

