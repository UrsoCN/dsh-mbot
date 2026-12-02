// Pure conversation profile abstraction unifying owner-private main conversations and explicit domain views.
import { isDeepStrictEqual } from 'node:util'
import { contentHash, contextHash, freezeContext } from './hash.js'
import { gitSync } from '../repo/index.js'

const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}'
const digest = /^[a-f0-9]{64}$/u
const gitHash = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u
const roleName = /^[a-z][a-z0-9_-]{0,31}$/u

export const domainOwnership = Object.freeze({ schemaVersion: 3, mode: 'domain-foreground', workerDepth: 0, tools: Object.freeze(['botctl']) })
export const domainCandidateOwnership = Object.freeze({ schemaVersion: 4, mode: 'domain-candidates', workerDepth: 0, tools: Object.freeze(['botctl']), candidateVersion: 1 })
export const domainCompactionOwnership = Object.freeze({ schemaVersion: 5, mode: 'domain-compaction', workerDepth: 0,
  tools: Object.freeze(['botctl']), candidateVersion: 1, compactionPolicyVersion: 2 })

export const conversationViewLimits = Object.freeze({ policyBytes: 32768, documentBytes: 65536, totalBytes: 262144, documents: 64 })

export const domainJournalVersion = ownership => validateDomainOwnership(ownership).schemaVersion + 1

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

function exactFields(value, fields, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).length !== fields.length || fields.some(key => !Object.hasOwn(value, key))) throw new Error(`Invalid conversation ${label} fields`)
}

export function policyAtScope(input, scope, role) {
  if (typeof role !== 'string' || !roleName.test(role) || role === 'human') throw new Error('Invalid conversation role')
  exactFields(input, ['schemaVersion', 'botId', 'conversationId', 'conversationKey', 'role', 'protocol', 'soul', 'memory', 'references'], 'view policy')
  if (input.schemaVersion !== 1 || input.botId !== scope.botId || input.conversationId !== scope.conversationId
    || input.conversationKey !== scope.conversationKey || input.role !== role) throw new Error('Conversation view policy does not match its Bot, domain or role')
  const { protocol, soul, memory, references } = input
  if (!Array.isArray(memory) || !Array.isArray(references)
    || memory.length + references.length + 2 > conversationViewLimits.documents) throw new Error('Invalid conversation document lists')
  const paths = [protocol, soul, ...memory, ...references].map(path => domainPath(path, scope))
  if (new Set(paths).size !== paths.length) throw new Error('Duplicate conversation document')
  return { schemaVersion: 1, botId: scope.botId, conversationId: scope.conversationId, conversationKey: scope.conversationKey,
    role, protocol, soul, memory: [...memory], references: [...references] }
}

function viewEntries(policy) {
  return [{ kind: 'protocol', path: policy.protocol }, { kind: 'soul', path: policy.soul },
    ...policy.memory.map(path => ({ kind: 'memory', path })), ...policy.references.map(path => ({ kind: 'reference', path }))]
}

function textBytes(bytes, label) {
  let text
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) }
  catch { throw new Error(`Conversation ${label} must be valid UTF-8`) }
  if (text.includes('\0')) throw new Error(`Conversation ${label} cannot contain NUL bytes`)
  return text
}

function viewGit(workspace, ...args) {
  try { return gitSync(workspace, ['--no-replace-objects', '--literal-pathspecs', ...args], { safe: true, encoding: null }) }
  catch { throw new Error('Cannot read committed conversation view; verify repository and Git objects') }
}

function documentsAt(workspace, head, paths, perFileLimit, totalLimit) {
  const rows = viewGit(workspace, 'ls-tree', '-lz', '--full-tree', head, '--', ...paths).toString('utf8').split('\0').filter(Boolean)
  const found = new Map()
  for (const row of rows) {
    const match = /^(100644|100755) blob ([a-f0-9]+)\s+(\d+)\t(.+)$/u.exec(row)
    if (!match || !gitHash.test(match[2]) || !paths.includes(match[4]) || found.has(match[4])) throw new Error('Conversation view requires regular Git blobs')
    const size = Number(match[3])
    if (!Number.isSafeInteger(size) || size > perFileLimit) throw new Error('Conversation document exceeds its byte limit')
    found.set(match[4], { path: match[4], blob: match[2], bytes: size })
  }
  if (paths.some(path => !found.has(path))) throw new Error('Conversation view is incomplete; every declared file must be committed')
  if ([...found.values()].reduce((sum, item) => sum + item.bytes, 0) > totalLimit) throw new Error('Conversation view exceeds its total byte limit')
  return paths.map(path => {
    const record = found.get(path), bytes = viewGit(workspace, 'cat-file', 'blob', record.blob)
    if (bytes.length !== record.bytes) throw new Error('Conversation document size changed while reading Git')
    return { ...record, contentHash: contentHash(bytes), text: textBytes(bytes, 'document') }
  })
}

export function readDomainView(workspace, commit, inputScope, role) {
  const scope = structuredClone(validateDomainScope(inputScope))
  if (typeof workspace !== 'string' || !workspace.startsWith('/') || /[\0\r\n]/u.test(workspace)) throw new Error('Invalid conversation workspace')
  if (commit !== undefined && (typeof commit !== 'string' || !gitHash.test(commit))) throw new Error('Conversation view requires an exact Git commit')
  const head = commit ?? viewGit(workspace, 'rev-parse', '--verify', 'HEAD^{commit}').toString('utf8').trim()
  if (!gitHash.test(head) || viewGit(workspace, 'cat-file', '-t', head).toString('utf8').trim() !== 'commit') throw new Error('Conversation view requires a Git commit object')
  const path = `memory/conversations/${scope.conversationId}/VIEW.json`
  const [policyFile] = documentsAt(workspace, head, [path], conversationViewLimits.policyBytes, conversationViewLimits.policyBytes)
  let raw
  try { raw = JSON.parse(policyFile.text) } catch { throw new Error('Conversation VIEW.json must contain valid JSON') }
  const policy = policyAtScope(raw, scope, role)
  const selected = viewEntries(policy)
  const files = documentsAt(workspace, head, selected.map(item => item.path), conversationViewLimits.documentBytes, conversationViewLimits.totalBytes)
  const documents = files.map((file, i) => ({ kind: selected[i].kind, ...file }))
  const policyIdentity = { path, blob: policyFile.blob, contentHash: policyFile.contentHash }
  const identity = { scope, role, policy: policyIdentity,
    documents: documents.map(({ kind, path, blob, contentHash }) => ({ kind, path, blob, contentHash })) }
  const knowledge = { schemaVersion: 2, ...identity, version: contextHash(identity) }
  return freezeContext({ schemaVersion: 1, head, policy, knowledge, documents })
}

export function conversationViewDocument(view, path) {
  const index = view.knowledge.documents.findIndex(document => document.path === path)
  const file = view.documents[index], expected = view.knowledge.documents[index]
  if (!file || !expected) throw new Error('Document is outside this conversation view')
  const { text, bytes, ...identity } = file
  if (!isDeepStrictEqual(identity, expected) || Buffer.byteLength(text) !== bytes || contentHash(text) !== expected.contentHash) {
    throw new Error('Conversation document contradicts its captured knowledge')
  }
  return text
}

export function inspectConversationView(view) {
  return structuredClone({ schemaVersion: 1, head: view.head, knowledge: view.knowledge,
    documents: view.documents.map(({ text, ...document }) => document) })
}

/**
 * Unified ConversationProfile describing either the built-in owner-private main conversation
 * or an explicit domain conversation bound to `memory/conversations/<id>/VIEW.json`.
 */
export function createConversationProfile({ botId, sessionId, role, conversationScope = null, state = 'active' }) {
  if (!roleName.test(role ?? '') || role === 'human' || !['active', 'reserved'].includes(state)) throw new Error('Invalid conversation profile role or state')
  if (conversationScope) {
    const scope = validateDomainScope(conversationScope)
    if (botId !== undefined && botId !== scope.botId || sessionId !== undefined && sessionId !== scope.sessionId) throw new Error('Conversation profile identity contradicts its scope')
    return freezeContext({
      kind: 'domain',
      botId: scope.botId,
      sessionId: scope.sessionId,
      conversationId: scope.conversationId,
      conversationKey: scope.conversationKey,
      visibility: scope.visibility,
      role,
      state,
      scope,
      knowledgeSchemaVersion: 2,
      toolMode: 'domain-scoped',
    })
  }
  if (state !== 'active' || typeof botId !== 'string' || !botId || typeof sessionId !== 'string' || !sessionId
    || /[\0\r\n]/u.test(botId + sessionId)) throw new Error('Invalid private conversation profile identity')
  return freezeContext({
    kind: 'owner-private',
    botId,
    sessionId,
    conversationId: sessionId,
    conversationKey: 'main',
    visibility: 'owner-private',
    role,
    state: 'active',
    scope: null,
    knowledgeSchemaVersion: 1,
    toolMode: 'owner-full',
  })
}

export function validateConversationProfile(profile) {
  if (!profile || typeof profile !== 'object') throw new Error('Invalid conversation profile')
  const expected = createConversationProfile({ botId: profile.botId, sessionId: profile.sessionId, role: profile.role,
    conversationScope: profile.scope, state: profile.state })
  if (!isDeepStrictEqual(profile, expected)) throw new Error('Conversation profile policy or identity changed')
  return profile
}

export function conversationContextFields(profile) {
  validateConversationProfile(profile)
  return { schemaVersion: profile.knowledgeSchemaVersion, kind: 'turn-input', visibility: profile.visibility,
    botId: profile.botId, sessionId: profile.sessionId, conversationId: profile.conversationId }
}

export function validateProfileSnapshot(profile, snapshot) {
  validateConversationProfile(profile)
  if (snapshot?.role !== profile.role || snapshot.knowledge?.schemaVersion !== profile.knowledgeSchemaVersion
    || !isDeepStrictEqual(snapshot.conversation, profile.kind === 'domain' ? profile.scope : undefined)
    || !isDeepStrictEqual(snapshot.knowledge.scope, profile.kind === 'domain' ? profile.scope : undefined)) throw new Error('Conversation profile and knowledge snapshot disagree')
  return snapshot
}
