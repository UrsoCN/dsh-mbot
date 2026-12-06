import { rejectCurrentInHistory } from '../journal/contract.js'
// Frozen v1–v6 persisted turn contracts. Read/validate only; no migration or writes.
// New lifecycle/schema support belongs in a separate codec, never by widening this reader.
import { isDeepStrictEqual } from 'node:util'
import { validBootId } from '../transaction/process.js'
import { contextHash } from '../conversation/hash.js'

export function validateOwnership(value, allowWorkers = false) {
  const tools = names => Array.isArray(names) && names.length > 0 && names.every(name => typeof name === 'string' && name
    && !/[\0\r\n]/u.test(name) && !['run_code', 'spawn_agent', 'send_message'].includes(name)) && new Set(names).size === names.length
  const foreground = value?.schemaVersion === 1 && value.mode === 'foreground-only' && value.workerDepth === 0
    && Object.keys(value).every(key => ['schemaVersion', 'mode', 'workerDepth', 'tools'].includes(key))
  const workers = allowWorkers && value?.schemaVersion === 2 && value.mode === 'foreground-workers' && value.workerDepth === 1
    && value.maxWorkers === 2 && tools(value.workerTools)
    && Object.keys(value).every(key => ['schemaVersion', 'mode', 'workerDepth', 'maxWorkers', 'tools', 'workerTools'].includes(key))
  if (!value || !(foreground || workers) || !tools(value.tools)) throw new Error('Unsupported Runtime writer ownership contract')
  return value
}
const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}'
const digest = /^[a-f0-9]{64}$/u
const gitHash = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u
const roleName = /^[a-z][a-z0-9_-]{0,31}$/u

export const domainOwnership = Object.freeze({ schemaVersion: 3, mode: 'domain-foreground', workerDepth: 0, tools: Object.freeze(['botctl']) })
export const domainCandidateOwnership = Object.freeze({ schemaVersion: 4, mode: 'domain-candidates', workerDepth: 0, tools: Object.freeze(['botctl']), candidateVersion: 1 })
export const domainCompactionOwnership = Object.freeze({ schemaVersion: 5, mode: 'domain-compaction', workerDepth: 0,
  tools: Object.freeze(['botctl']), candidateVersion: 1, compactionPolicyVersion: 2 })

export const domainJournalVersion = ownership => ({ 3: 4, 4: 5, 5: 6 })[validateDomainOwnership(ownership).schemaVersion]

export function validateDomainScope(scope) {
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)
    || Object.keys(scope).sort().join() !== ['accessHash', 'botId', 'conversationId', 'conversationKey', 'sessionId', 'visibility'].join()
    || !new RegExp(`^bot-${uuid}$`, 'u').test(scope.botId ?? '')
    || !new RegExp(`^conversation-${uuid}$`, 'u').test(scope.conversationId ?? '')
    || !new RegExp(`^session-${uuid}$`, 'u').test(scope.sessionId ?? '')
    || !/^domain:[a-f0-9]{64}$/u.test(scope.conversationKey ?? '') || !digest.test(scope.accessHash ?? '')
    || !['user-private', 'group', 'peer'].includes(scope.visibility)) throw new Error('Invalid conversation scope')
  return scope
}

export function validateDomainOwnership(value) {
  if (!isDeepStrictEqual(value, domainOwnership) && !isDeepStrictEqual(value, domainCandidateOwnership)
    && !isDeepStrictEqual(value, domainCompactionOwnership)) throw new Error('Unsupported domain writer ownership contract')
  return value
}

export function validateDomainHeader(header) {
  const scope = validateDomainScope(header.conversation)
  validateDomainOwnership(header.runtimeOwnership)
  if (header.botId !== scope.botId || header.sessionId !== scope.sessionId || header.writerScope !== 'agent-runtime'
    || header.compactionPolicyVersion !== header.runtimeOwnership.compactionPolicyVersion) throw new Error('Domain turn identity or maintenance contract is unsupported')
  return scope
}

export function validateDomainJournal(journal) {
  validateDomainHeader(journal)
  if (journal.schemaVersion !== domainJournalVersion(journal.runtimeOwnership) || journal.actors !== undefined || !digest.test(journal.contextHash ?? '')) throw new Error('Domain turn requires its versioned journal without Worker permits and with its context hash')
  return journal
}

export function domainPath(path, scope) {
  validateDomainScope(scope)
  if (typeof path !== 'string' || path.length > 1024 || !path.endsWith('.md') || /[\x00-\x1f\x7f\\]/u.test(path)
    || path.split('/').some(part => !part || part.startsWith('.') || part.trim() !== part)
    || !(path.startsWith('memory/shared/') || path.startsWith(`memory/conversations/${scope.conversationId}/`))) {
    throw new Error('Conversation document must be a Markdown file in shared memory or its own domain')
  }
  return path
}

export function validateDomainKnowledge(knowledge, role) {
  const scope = validateDomainScope(knowledge?.scope)
  const policy = knowledge.policy
  if (knowledge.schemaVersion !== 2 || knowledge.role !== role || !roleName.test(role) || role === 'human'
    || !policy || policy.path !== `memory/conversations/${scope.conversationId}/VIEW.json`
    || !gitHash.test(policy.blob ?? '') || !digest.test(policy.contentHash ?? '')
    || !Array.isArray(knowledge.documents) || knowledge.documents.length < 2 || knowledge.documents.length > 64
    || knowledge.documents[0]?.kind !== 'protocol' || knowledge.documents[1]?.kind !== 'soul') throw new Error('Invalid domain knowledge identity')
  let references = false
  for (const [index, document] of knowledge.documents.entries()) {
    domainPath(document.path, scope)
    if (!gitHash.test(document.blob ?? '') || !digest.test(document.contentHash ?? '')) throw new Error('Invalid domain document identity')
    if (index < 2) continue
    if (document.kind === 'reference') references = true
    else if (document.kind !== 'memory' || references) throw new Error('Invalid domain knowledge order')
  }
  if (new Set(knowledge.documents.map(item => item.path)).size !== knowledge.documents.length
    || knowledge.version !== contextHash({ scope, role, policy, documents: knowledge.documents })) throw new Error('Invalid domain knowledge version')
  return knowledge
}


export function supportsTurnJournal(version, writerScope) {
  return [1, 2].includes(version) && ['data-subprocesses', 'agent-runtime'].includes(writerScope)
    || [3, 4, 5, 6].includes(version) && writerScope === 'agent-runtime'
}

const TOKEN_RE = /^[a-f0-9]{64}$/u
const ROLE_RE = /^[a-z][a-z0-9_-]{0,31}$/u
const SHA_HEX_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u
const runIdPattern = /^\d{8}T\d{6}Z-turn-[a-f0-9]{16}$/u
const isSingleLineNonEmpty = value => typeof value === 'string' && value.length > 0 && !/[\0\r\n]/u.test(value)

export function validateHistoricalJournalIdentity(ledger, workspace) {
  rejectCurrentInHistory(ledger)
  const validVersion = supportsTurnJournal(ledger?.schemaVersion, ledger?.writerScope)
  const validJournal = Boolean(
    validVersion
    && ledger.workspace === workspace
    && (ledger.writerScope === 'data-subprocesses' || ledger.writerScope === 'agent-runtime')
    && typeof ledger.runId === 'string' && runIdPattern.test(ledger.runId)
    && typeof ledger.token === 'string' && TOKEN_RE.test(ledger.token)
    && isSingleLineNonEmpty(ledger.scratch)
    && (ledger.scratchFormatVersion === undefined || ledger.scratchFormatVersion === 1)
    && (ledger.bootId === undefined || validBootId(ledger.bootId))
    && Number.isSafeInteger(ledger.pid) && ledger.pid > 0
    && typeof ledger.pidStart === 'string' && /^[0-9]+$/u.test(ledger.pidStart)
    && Number.isSafeInteger(ledger.ownerPid) && ledger.ownerPid >= 0
    && typeof ledger.ownerStart === 'string' && (ledger.ownerPid === 0 || /^[0-9]+$/u.test(ledger.ownerStart))
    && typeof ledger.role === 'string' && ledger.role !== 'human' && ROLE_RE.test(ledger.role)
    && typeof ledger.baseHead === 'string' && SHA_HEX_RE.test(ledger.baseHead)
    && typeof ledger.baseRef === 'string'
    && typeof ledger.startedAt === 'string'
    && typeof ledger.startedMs === 'number' && ledger.startedMs > 0
    && typeof ledger.baseFailures === 'number' && ledger.baseFailures >= 0
    && ['active', 'abandoned', 'committing', 'committed'].includes(ledger.phase),
  )
  if (!validJournal) throw new Error('invalid or incomplete turn journal; review manually')
  return ledger
}

export function validateHistoricalHeaderIdentity(header, ledger, token) {
  if (header?.schemaVersion !== 1 || header?.kind !== 'begin'
    || header.botId !== ledger.botId || header.sessionId !== ledger.sessionId
    || header.turn !== ledger.turn
    || typeof header.request !== 'string' || header.request.includes('\0')
    || !Array.isArray(header.requestIds) || !header.requestIds.every(isSingleLineNonEmpty)
    || token !== ledger.token) {
    throw new Error('turn inputs do not match their private identity')
  }
  return header
}
