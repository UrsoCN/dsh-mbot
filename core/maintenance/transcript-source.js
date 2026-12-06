import { validateCurrentAudit, isDomainTurn } from '../journal/contract.js'
import { gitSync } from '../repo/index.js'

const daily = /^transcripts\/(\d{4}-\d{2})-(\d{2})\/([^/]+\.md)$/u
const archived = /^transcripts\/archive\/(\d{4}-\d{2})\/(\d{2})\/([^/]+\.md)$/u
const managed = /^transcripts\/\d{4}-\d{2}-\d{2}\/\d{8}T\d{6}Z-turn-[a-f0-9]{16}\.md$/u
const hash = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u

function git(workspace, ...args) {
  return gitSync(workspace, ['--no-replace-objects', '--literal-pathspecs', ...args])
}

function entry(workspace, commit, path) {
  const result = git(workspace, 'ls-tree', '-z', commit, '--', path)
  if (!result) return null
  const match = /^(100644|100755) blob ([a-f0-9]{40,64})\t([^\0]+)\0$/u.exec(result)
  if (!match || match[3] !== path) throw new Error('Invalid transcript blob')
  return `${match[1]} ${match[2]}`
}

/** An archive alias must be an exact committed move, including its sidecar. */
export function originalTranscriptPath(workspace, commit, path) {
  const parts = archived.exec(path)
  if (!parts) return path
  const original = `transcripts/${parts[1]}-${parts[2]}/${parts[3]}`
  const additions = git(workspace, 'log', '--format=%H', '--diff-filter=A', '--no-renames', commit, '--', path).trim().split('\n')
  if (additions.length !== 1 || !hash.test(additions[0])) throw new Error('Ambiguous transcript archive origin')
  const [move, parent, ...extra] = git(workspace, 'rev-list', '--parents', '-n', '1', additions[0]).trim().split(' ')
  if (!parent || extra.length || entry(workspace, move, original) || entry(workspace, commit, original)) {
    throw new Error('Transcript archive is not an unambiguous move')
  }
  for (const suffix of ['', '.meta.json']) {
    const from = suffix ? original.replace(/\.md$/u, suffix) : original
    const to = suffix ? path.replace(/\.md$/u, suffix) : path
    const before = entry(workspace, parent, from), after = entry(workspace, move, to)
    if ((!suffix && !before) || before !== after || entry(workspace, parent, to) || entry(workspace, move, from)) {
      throw new Error('Transcript archive changed source bytes or metadata')
    }
  }
  return original
}

/** Resolve an old pending cursor to its new location without resetting offset. */
export function resolveTranscriptPath(workspace, commit, path) {
  if (archived.test(path)) { originalTranscriptPath(workspace, commit, path); return path }
  const parts = daily.exec(path)
  if (!parts || entry(workspace, commit, path)) return path
  const target = `transcripts/archive/${parts[1]}/${parts[2]}/${parts[3]}`
  if (!entry(workspace, commit, target)) return path
  originalTranscriptPath(workspace, commit, target)
  return target
}

export function transcriptVisibility(workspace, commit, path) {
  if (!hash.test(commit) || typeof path !== 'string') throw new Error('Invalid Dreaming source')
  const originalPath = originalTranscriptPath(workspace, commit, path)
  if (!managed.test(originalPath)) return 'private'
  const additions = git(workspace, 'log', '--format=%H', '--diff-filter=A', '--no-renames', commit, '--', originalPath).trim().split('\n')
  if (additions.length !== 1 || !hash.test(additions[0])) throw new Error('Ambiguous managed transcript origin')
  const read = (at, name) => JSON.parse(git(workspace, 'show', `${at}:${name.replace(/\.md$/u, '.meta.json')}`))
  const original = read(additions[0], originalPath), current = read(commit, path)
  const domain = meta => {
    if (meta.runtime?.journal_contract ? !validateCurrentAudit(meta) : meta.runtime?.journal_schema_version !== undefined && ![1, 2, 3, 4, 5, 6].includes(meta.runtime.journal_schema_version)) {
      throw new Error('Unknown transcript writer contract')
    }
    return meta.runtime?.conversation !== undefined || isDomainTurn(meta.runtime)
      || meta.runtime?.context?.snapshot?.schemaVersion === 2 || meta.runtime?.candidates !== undefined
  }
  if (original.run_id !== originalPath.split('/').at(-1).slice(0, -3) || current.run_id !== original.run_id) {
    throw new Error('Managed transcript identity changed')
  }
  return domain(original) || domain(current) ? 'domain' : 'private'
}
