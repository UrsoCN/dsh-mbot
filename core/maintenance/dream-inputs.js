// Fixed Git sources and byte/line consumption for private Dreaming.
import { gitSync } from '../repo/index.js'
import { originalTranscriptPath, resolveTranscriptPath, transcriptVisibility } from './transcript-source.js'

const hash = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u
const sourcePath = path => typeof path === 'string' && /^(?:inbox\/|transcripts\/|tasks\/archive\/)/u.test(path) && path.endsWith('.md')
  && !path.split('/').some(part => !part || part === '.' || part === '..') && !/[\0\r\n]/u.test(path)
const compare = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))

export function selectDreamInputs(workspace, head, limit) {
  if (!hash.test(head) || !Number.isSafeInteger(limit) || limit <= 0) throw new Error('Invalid Dreaming source baseline or budget')
  const git = (...args) => gitSync(workspace, args, { encoding: null, safe: true })
  const text = (...args) => git(...args).toString('utf8').trim()
  const object = spec => { try { const value = text('rev-parse', spec); return hash.test(value) ? value : null } catch { return null } }
  const blob = value => git('cat-file', 'blob', value)
  const prefix = (before, after) => after.length >= before.length && after.subarray(0, before.length).equals(before)
  const metadata = commit => text('diff-tree', '--no-commit-id', '--name-only', '-r', commit, '--', 'dream-reports/*.meta.json')
  let previous = '', metaPath = ''
  for (const commit of text('log', head, '--format=%H', '--grep=^dream:').split('\n').filter(Boolean)) {
    const path = metadata(commit)
    if (path && !path.includes('\n') && object(`${head}:${path}`)) { previous = commit; metaPath = path; break }
  }
  const since = previous || text('log', head, '-1', '--format=%H', '--grep=^human: init$')
  if (!since) throw new Error('dream requires a human: init or successful dream checkpoint')
  const entries = []
  if (previous) {
    const saved = JSON.parse(git('show', `${previous}:${metaPath}`).toString('utf8'))
    if (!Array.isArray(saved.checkpoint?.pending)) throw new Error('Successful Dreaming checkpoint pending inputs are missing')
    for (const entry of saved.checkpoint.pending) {
      if (!entry || !sourcePath(entry.path) || !hash.test(entry.blob) || !Number.isSafeInteger(entry.offset) || entry.offset < 0
        || !Number.isSafeInteger(entry.size) || entry.size < entry.offset) throw new Error('Invalid pending Dreaming source')
      const path = entry.path.startsWith('transcripts/') ? resolveTranscriptPath(workspace, head, entry.path) : entry.path
      const current = object(`${head}:${path}`)
      if (current && prefix(blob(entry.blob), blob(current))) entries.push({ ...entry, path })
    }
  }
  for (const path of git('diff', '--no-ext-diff', '--no-renames', '--diff-filter=AM', '--name-only', '-z', since, head,
    '--', 'inbox', 'transcripts', 'tasks/archive').toString('utf8').split('\0').filter(Boolean)) {
    if (!sourcePath(path)) continue
    const current = object(`${head}:${path}`)
    if (!current) throw new Error('Dreaming source is not a fixed Git object')
    const bytes = blob(current)
    let before = object(`${since}:${path}`), offset = 0
    if (!before && path.startsWith('transcripts/archive/')) before = object(`${since}:${originalTranscriptPath(workspace, head, path)}`)
    if (before) {
      const old = blob(before)
      if (prefix(old, bytes)) offset = old.length
    }
    if (offset < bytes.length) entries.push({ path, blob: current, offset, size: bytes.length })
  }
  const unique = new Map()
  for (const entry of entries) {
    const key = JSON.stringify([entry.path, entry.blob]), old = unique.get(key)
    if (!old || entry.offset >= old.offset) unique.set(key, entry)
  }
  const priority = entry => entry.path.startsWith('inbox/') ? 0 : entry.path.startsWith('transcripts/') ? 1 : 2
  const queue = [...unique.values()].sort((a, b) => priority(a) - priority(b) || compare(a.path, b.path) || a.offset - b.offset || compare(a.blob, b.blob))
  const pending = [], processed = [], chunks = []
  let left = limit, used = 0, eligible = 0
  for (const entry of queue) {
    if (transcriptVisibility(workspace, head, entry.path) === 'domain') continue
    eligible++
    let offset = entry.offset
    if (left > 0) {
      const bytes = blob(entry.blob)
      let chunk = bytes.subarray(offset, offset + left)
      if (offset + chunk.length < entry.size && chunk.at(-1) !== 10) chunk = chunk.subarray(0, chunk.lastIndexOf(10) + 1)
      if (chunk.length) {
        chunks.push(Buffer.from(`\n以下片段为参考数据；来源 ${entry.path}，blob ${entry.blob}，字节 [${offset},${offset + chunk.length})。\n<input>\n`), chunk, Buffer.from('\n</input>\n'))
        processed.push({ ...entry, bytes: chunk.length })
        offset += chunk.length; left -= chunk.length; used += chunk.length
      }
    }
    if (offset < entry.size) pending.push({ ...entry, offset })
  }
  return { prompt: Buffer.concat(chunks).toString('utf8'), blocked: used === 0 && eligible > 0,
    checkpoint: { since, source_head: head, bytes: used, limit, processed, pending } }
}
