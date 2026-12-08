// Shared private/domain knowledge materialization; legacy readers retain their schemas.
import { contextHash, contentHash } from './hash.js'
import { readDomainView, validateDomainScope, validateConversationProfile } from './profile.js'
import { readOptionalCardsAtCommit } from './cards.js'
import { gitSync } from '../repo/index.js'
import { createGitBatchReader } from '../repo/batch.js'

export function knowledgeFiles(role) {
  if (!/^[a-z][a-z0-9_-]{0,31}$/u.test(role) || role === 'human') throw new Error('Invalid context role')
  return ['AGENTS.md', `bots/${role}/SOUL.md`, 'MEMORY.md', `bots/${role}/MEMORY.md`]
}

export function readKnowledgeAtScope(workspace, commit, role, scope) {
  if (scope) return readDomainView(workspace, commit, scope, role).knowledge
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(commit)) throw new Error('Invalid knowledge Git commit')
  const git = (...args) => gitSync(workspace, args, { safe: true, encoding: null })
  const documents = knowledgeFiles(role).map(path => ({ path, blob: git('rev-parse', `${commit}:${path}`).toString('utf8').trim(),
    contentHash: contentHash(git('show', `${commit}:${path}`)) }))
  for (const card of readOptionalCardsAtCommit(workspace, commit, role)) {
    documents.push({ path: card.path, blob: card.blob, contentHash: contentHash(card.bytes) })
  }
  return { schemaVersion: 1, role, documents, version: contextHash({ role, documents }) }
}

export function readConversationKnowledge(workspace, commit, profile) {
  validateConversationProfile(profile)
  return readKnowledgeAtScope(workspace, commit, profile.role, profile.scope)
}

export function createConversationKnowledgeReader(workspace) {
  const raw = createGitBatchReader(workspace), cache = new Map()
  const readKnowledge = async (commit, role, scope) => {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(commit)) throw new Error('Invalid knowledge Git commit')
    const key = `${commit}:${role}:${scope ? contextHash(validateDomainScope(scope)) : 'private'}`
    if (cache.has(key)) return cache.get(key)
    let result
    if (scope) result = readDomainView(workspace, commit, scope, role).knowledge
    else {
      const files = knowledgeFiles(role), objects = await Promise.all(files.map(path => raw.readBlob(`${commit}:${path}`)))
      const documents = files.map((path, index) => ({ path, blob: objects[index].oid, contentHash: raw.hashBlob(objects[index].oid, objects[index].body) }))
      for (const card of readOptionalCardsAtCommit(workspace, commit, role)) {
        documents.push({ path: card.path, blob: card.blob, contentHash: raw.hashBlob(card.blob, card.bytes) })
      }
      result = { schemaVersion: 1, role, documents, version: contextHash({ role, documents }) }
    }
    cache.set(key, result); return result
  }
  return { readObject: raw.readObject, readBlob: raw.readBlob, readKnowledge, close: raw.close }
}
