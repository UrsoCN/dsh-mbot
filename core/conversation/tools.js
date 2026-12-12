// Scope-specific argv projection; no shell evaluation or Host dependencies.
import { validateDomainScope } from './profile.js'
import { candidateText } from './candidates.js'

export const actions = ['boot', 'status', 'lint', 'board_show', 'board_add', 'board_set', 'task_show', 'task_result', 'remember']

export function requiredToolText(value, field, singleLine = true) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || (singleLine && /[\r\n]/u.test(value))
    || value === '--help' || value === '-h') throw new Error(`${field} requires nonempty ${singleLine ? 'single-line ' : ''}text`)
  return value
}

/** Convert a fixed operation into argv; user/model text is never evaluated by a shell. */
export function toolCommand(args) {
  const id = () => requiredToolText(args.task_id, 'task_id')
  const text = () => requiredToolText(args.text, 'text')
  switch (args.action) {
    case 'status': return { program: 'mbot', argv: ['status'] }
    case 'lint': return { program: 'botctl', argv: ['lint'] }
    case 'boot': return { program: 'botctl', argv: ['boot', requiredToolText(args.bot, 'bot'), ...(args.task_id ? ['--task', id()] : [])] }
    case 'board_show': return { program: 'botctl', argv: ['board', 'show', ...(args.state ? ['--status', args.state] : [])] }
    case 'board_add': return { program: 'botctl', argv: ['board', 'add', text(), ...(args.owner ? ['--owner', args.owner] : [])] }
    case 'board_set': return { program: 'botctl', argv: ['board', 'set', id(), requiredToolText(args.state, 'state'),
      ...(args.owner ? ['--owner', args.owner] : []), ...(args.reason ? ['--reason', requiredToolText(args.reason, 'reason')] : [])] }
    case 'task_show': return { program: 'botctl', argv: ['task', 'show', id()] }
    case 'task_result': return { program: 'botctl', argv: ['task', 'result', id(), ...(args.as ? ['--as', args.as] : [])], input: requiredToolText(args.text, 'text', false) }
    case 'remember': {
      const kind = args.kind ?? 'fact'
      if (!['fact', 'insight'].includes(kind)) throw new Error('kind must be fact or insight')
      if (kind === 'insight') {
        if (args.text !== undefined) throw new Error('insight remember uses before, evidence, after and salience instead of text')
        const salience = args.salience
        if (!Number.isSafeInteger(salience) || salience < 1 || salience > 5) throw new Error('salience must be an integer between 1 and 5')
        return {
          program: 'botctl',
          argv: [
            'remember', '--kind', 'insight',
            '--before', requiredToolText(args.before, 'before'),
            '--evidence', requiredToolText(args.evidence, 'evidence'),
            '--after', requiredToolText(args.after, 'after'),
            '--salience', String(salience),
            ...(args.topic !== undefined ? ['--topic', requiredToolText(args.topic, 'topic')] : []),
            ...(args.as ? ['--as', args.as] : []),
            ...(args.task_id ? ['--task', id()] : []),
          ],
        }
      }
      if (args.before !== undefined || args.evidence !== undefined || args.after !== undefined || args.salience !== undefined || args.topic !== undefined) {
        throw new Error('before/evidence/after/salience/topic require kind=insight')
      }
      return { program: 'botctl', argv: ['remember', text(), ...(args.as ? ['--as', args.as] : []), ...(args.task_id ? ['--task', id()] : [])] }
    }
    default: throw new Error('unknown botctl action')
  }
}


export function domainToolCommand(args, snapshot, callId) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Invalid domain tool arguments')
  validateDomainScope(snapshot.conversation)
  if (args.action === 'boot' && Object.keys(args).sort().join() === 'action,bot' && args.bot === snapshot.role) return ['boot', snapshot.role]
  if (args.action === 'view' && Object.keys(args).sort().join() === 'action,path'
    && typeof args.path === 'string' && snapshot.documents?.some(item => item.path === args.path)) return ['view', args.path]
  if (snapshot.candidateVersion === 1 && args.action === 'remember' && Object.keys(args).sort().join() === 'action,text'
    && typeof callId === 'string' && callId.length) return ['remember', candidateText(args.text), '--call', callId]
  throw new Error('Operation is outside the published conversation view')
}


export function toolResult(result, fallback) {
  if (typeof result === 'string') return result
  if (result.exitCode) throw new Error(result.stderr || result.stdout || fallback || `botctl failed (${result.exitCode})`)
  return result.stdout + (result.truncated ? '\n[Output truncated]' : '')
}
