import { hasCurrentContract, hasWorkers, isDomainTurn, hasCandidates, hasDomainCompaction, validateCurrentTurn } from '../journal/contract.js'
// Fixed domain snapshots and scoped data operations, shared by Host and CLI.
import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { gitSync } from '../repo/index.js'
import { validateDomainHeader, validateDomainJournal, validateDomainKnowledge, readDomainView } from '../conversation/profile.js'
import { contentHash } from '../conversation/hash.js'
import { validateDomainBudgets } from '../conversation/budget.js'
import { appendCandidate, candidatePath, readCandidateFileSync, sealDomainCandidates } from '../conversation/candidates.js'
import { redactValue } from '../workspace/redact.js'

export function readDomainJson(path) {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== process.getuid() || stat.size > 2 * 1024 * 1024) throw new Error('Unsafe domain transaction input')
  return JSON.parse(readFileSync(path, 'utf8'))
}

export async function buildDomainSnapshot(header, workspace, commit, role, budgets) {
  const scope = validateDomainHeader(header)
  const view = readDomainView(workspace, commit, scope, role)
  validateDomainBudgets(view.documents, budgets)
  const texts = await redactValue(view.documents.map(document => document.text), workspace)
  const documents = view.documents.map(({ bytes, text, ...document }, i) => ({ ...document, text: texts[i] }))
  return { ...(header.runtimeOwnership.candidateVersion === 1 ? { candidateVersion: 1 } : {}),
    head: commit, workspace, role, conversation: scope, knowledge: view.knowledge, documents,
    protocol: documents[0].text, soul: documents[1].text,
    memory: documents.filter(document => document.kind === 'memory').map(document => document.text).join('\n\n'), roleMemory: '', board: '' }
}

export function readDomainTransaction(scratch, workspace, { active = false } = {}) {
  const journal = validateDomainJournal(readDomainJson(join(scratch, 'ledger.json')))
  if (journal.workspace !== workspace || active && journal.phase !== 'active') throw new Error('Domain data identity changed')
  const bytes = readFileSync(join(scratch, 'context.json'))
  const snapshot = readDomainJson(join(scratch, 'context.json'))
  if (contentHash(bytes) !== journal.contextHash || snapshot.workspace !== workspace || snapshot.head !== journal.baseHead
    || snapshot.role !== journal.role || !isDeepStrictEqual(snapshot.conversation, journal.conversation)) throw new Error('Domain snapshot contradicts its journal')
  validateDomainKnowledge(snapshot.knowledge, journal.role)
  if (snapshot.candidateVersion !== journal.runtimeOwnership.candidateVersion) throw new Error('Candidate capability cannot be downgraded')
  return { journal, snapshot }
}

export async function executeDomainData(workspace, journal, snapshot, args) {
  const [command, value] = args
  if (command === 'boot' && args.length === 2 && value === journal.role) {
    return { role: snapshot.role, documents: snapshot.documents.filter(item => item.kind !== 'reference'),
      references: snapshot.documents.filter(item => item.kind === 'reference').map(item => item.path) }
  }
  if (command === 'view' && args.length === 2) {
    const document = snapshot.documents.find(item => item.path === value)
    if (!document) throw new Error('Document is outside this conversation view')
    return document
  }
  if (command === 'remember' && args.length === 4 && args[2] === '--call') {
    return appendCandidate(workspace, journal, snapshot, args[3], value, await redactValue(value, workspace))
  }
  throw new Error('Operation is outside the domain data scope')
}

export function checkDomainCandidate(scratch, workspace, relative, eventsFile) {
  const { journal, snapshot } = readDomainTransaction(scratch, workspace)
  if (!hasCandidates(journal) || relative !== candidatePath(journal.conversation, journal.runId)) throw new Error('Write is outside the domain candidate scope')
  if (gitSync(workspace, ['--no-replace-objects', '--literal-pathspecs', 'ls-tree', '-z', journal.baseHead, '--', relative], { safe: true, encoding: null }).length) throw new Error('Candidate path existed before this turn')
  const bytes = readCandidateFileSync(workspace, relative)
  const events = readFileSync(eventsFile, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
  sealDomainCandidates({ run_id: journal.runId, bot: journal.role,
    runtime: { turn: journal.turn, conversation: journal.conversation, context: { snapshot } } }, events, bytes)
}
