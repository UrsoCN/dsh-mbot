import { validateCurrentAudit, isDomainTurn, hasWorkers } from '../core/journal/contract.js'
// Current journal proof reader; validates lifecycle policies without rewriting persisted facts.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { nativeReply } from './native-reply.js'
import { applyRedactions } from './reply-proof.js'
import { sealContextAudit } from './context-audit.js'
import { sealCompactionAudit, compactInputType, compactOutputType } from './../core/conversation/compaction.js'
import { validateDomainScope } from '../core/journal/ownership.js'
import { verifyCandidateAudit } from './domain-candidates.js'
import { computeManagedOutcome } from './dsh-adapter/turn-outcome.js'
export { computeManagedOutcome, computeExecutionFault } from './dsh-adapter/turn-outcome.js'
const digest = text => createHash('sha256').update(text).digest('hex')

/** Git/turn proof independent of display cards, for recovery acknowledgement. */
export function verifyRecoveryAudit(workspace, header, events, result, actors, preloaded) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(result.head ?? '')
    || !new RegExp(`^transcripts/\\d{4}-\\d{2}-\\d{2}/${result.runId}\\.meta\\.json$`, 'u').test(result.meta ?? '')
    || !/^\d{8}T\d{6}Z-turn-[a-f0-9]{16}$/u.test(result.runId ?? '')) throw new Error('Invalid recovered Git audit identity')
  let meta, parentHash, commitBody
  if (preloaded) {
    meta = preloaded.meta
    parentHash = preloaded.parentHash
    commitBody = preloaded.commitBody
  } else {
    const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-C', workspace, ...args],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024 })
    git('merge-base', '--is-ancestor', result.head, 'HEAD')
    meta = JSON.parse(git('show', `${result.head}:${result.meta}`))
    parentHash = git('show', '-s', '--format=%P', result.head).trim()
    commitBody = git('show', '-s', '--format=%B', result.head)
  }
  const end = events.findLast(event => event.type === 'turn/end' && event.data.turn === header.turn)
  const assistant = events.findLast(event => event.type === 'assistant/message' && event.data.turn === header.turn && event.seq < end?.seq)
  const text = assistant?.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('\n') ?? ''
  if (!end || meta.runtime?.kind !== 'managed-turn' || meta.runtime.bot_id !== header.botId || meta.runtime.session_id !== header.sessionId
    || meta.runtime.turn !== header.turn || meta.run_id !== result.runId || meta.success !== result.success
    || meta.base_head !== parentHash
    || commitBody.replace(/\n$/u, '') !== `run(${meta.bot}): ${meta.run_id} ${meta.summary}\n`
    || meta.reason?.kind !== end.data.reason.kind || (meta.reason.kind === 'aborted' && meta.reason.reason?.kind !== end.data.reason.reason?.kind)) throw new Error('Recovered Git audit contradicts its native turn')
  if (Array.isArray(header.messages)) {
    const native = nativeReply(header, events, { reason: end.data.reason, text })
    const reply = meta.runtime.reply
    if (!reply || reply.schemaVersion !== native.schemaVersion || reply.endEventSeq !== native.endEventSeq || reply.assistantEventSeq !== native.assistantEventSeq
      || reply.nativeTextHash !== native.nativeTextHash || !isDeepStrictEqual(reply.targets, native.targets)
      || applyRedactions(text, reply.redactions) !== reply.text || reply.textHash !== digest(reply.text)) throw new Error('Recovered audit reply does not match native evidence')
  }
  validateCurrentAudit(meta)
  const version = meta.runtime.journal_schema_version
  if (isDomainTurn(meta.runtime) || meta.runtime.conversation || header.conversation) {
    validateDomainScope(meta.runtime.conversation)
    if (!isDomainTurn(meta.runtime) || !isDeepStrictEqual(meta.runtime.conversation, header.conversation)) throw new Error('Recovered audit changed its domain ownership')
  }
  const sealedContext = preloaded?.sealedContext ?? (isDomainTurn(meta.runtime) || meta.runtime.context ? sealContextAudit(meta, events, workspace, preloaded?.knowledge) : undefined)
  if ((isDomainTurn(meta.runtime) || meta.runtime.context) && !isDeepStrictEqual(meta.runtime.context, sealedContext)) throw new Error('Recovered context does not match its native/Git evidence')
  if (([1, 2].includes(meta.runtime.compaction_policy_version) || events.some(event => [compactInputType, compactOutputType].includes(event.type)))
    && !isDeepStrictEqual(meta.runtime.compactions, sealCompactionAudit(meta, events))) throw new Error('Recovered compaction does not match native evidence')
  if (!hasWorkers(meta.runtime) && meta.runtime.actors !== undefined) throw new Error('Foreground audit unexpectedly contains Worker ownership')
  verifyCandidateAudit(workspace, result.head, meta, events)
  if (hasWorkers(meta.runtime) && !isDeepStrictEqual(meta.runtime.actors, actors)) throw new Error('Recovered Worker audit lacks matching child proof')
  const outcome = computeManagedOutcome(meta, events, version)
  if (result.outcome !== outcome || result.failureCountEffect !== meta.failure_count_effect) throw new Error('Recovered outcome does not match its Git audit')
  return meta
}
