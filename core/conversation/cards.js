// Optional declarative prefix-stable card deck (Phase 3).
// Backward-compatible: when absent from a repository, knowledge hashes and
// system prompt sections remain byte-for-byte identical to the baseline 4 files.
import { gitSync } from '../repo/index.js'

export const OPTIONAL_CARD_KINDS = Object.freeze([
  { kind: 'world', shared: 'WORLD.md', roleFile: 'WORLD.md', label: 'Worldview' },
  { kind: 'relations', shared: 'RELATIONS.md', roleFile: 'RELATIONS.md', label: 'Relations' },
  { kind: 'events', shared: 'EVENTS.md', roleFile: 'EVENTS.md', label: 'Events' },
])

export function optionalCardCandidates(role) {
  if (!/^[a-z][a-z0-9_-]{0,31}$/u.test(role) || role === 'human') throw new Error('Invalid context role')
  const list = []
  for (const spec of OPTIONAL_CARD_KINDS) {
    list.push({ kind: spec.kind, scope: 'shared', path: spec.shared, label: spec.label })
    list.push({ kind: spec.kind, scope: 'role', path: `bots/${role}/${spec.roleFile}`, label: `${role} ${spec.label}` })
  }
  return list
}

/** Read committed optional regular-blob cards at `commit` (sync Git path). */
export function readOptionalCardsAtCommit(workspace, commit, role) {
  const candidates = optionalCardCandidates(role)
  const paths = candidates.map(c => c.path)
  let output = ''
  try {
    output = gitSync(workspace, ['ls-tree', '-r', '--full-tree', commit, '--', ...paths], { safe: true }).trim()
  } catch {
    return []
  }
  if (!output) return []
  const present = new Map()
  for (const line of output.split(/\r?\n/u)) {
    const match = /^([0-7]{6})\s+(\S+)\s+([a-f0-9]{40}|[a-f0-9]{64})\t(.+)$/u.exec(line)
    if (!match || match[2] !== 'blob' || match[1] === '120000') continue
    present.set(match[4], match[3])
  }
  const found = []
  for (const candidate of candidates) {
    const oid = present.get(candidate.path)
    if (!oid) continue
    const bytes = gitSync(workspace, ['show', `${commit}:${candidate.path}`], { safe: true, encoding: null })
    found.push({ ...candidate, blob: oid, bytes, text: bytes.toString('utf8') })
  }
  return found
}

/** Render optional cards into prefix-stable `<mbot-card>` blocks (omits section if empty). */
export function renderOptionalCardBlocks(cards = []) {
  if (!Array.isArray(cards) || !cards.length) return []
  const blocks = []
  for (const card of cards) {
    if (!card || typeof card.path !== 'string' || typeof card.text !== 'string') continue
    const kind = typeof card.kind === 'string' ? card.kind : 'card'
    blocks.push(`<mbot-card kind="${kind}" file="${card.path}">`, card.text.replaceAll('</mbot-card', '<\\/mbot-card'), '</mbot-card>')
  }
  return blocks
}
