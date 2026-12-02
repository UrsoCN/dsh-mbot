// Durable transcript moves. Caller owns the Bot maintenance barrier; this module owns both data locks.
import { createHash, randomUUID } from 'node:crypto'
import { constants, openSync, closeSync, fsyncSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, rmdirSync } from 'node:fs'
import { dirname, join, parse } from 'node:path'
import { gitSync, safeRepoPathSync } from '../repo/index.js'
import { withRepoLock } from '../repo/lock.js'
import { atomicWriteSync, resolveStateRoot, syncDir, syncFile, workspaceKey } from '../transaction/state.js'
import { currentBootId, processStart } from '../transaction/process.js'
const drained = new Map()
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const dayPattern = /^\d{4}-\d{2}-\d{2}$/u
const monthPattern = /^\d{4}-(?:0[1-9]|1[0-2])$/u
const present = path => { try { return lstatSync(path) } catch (error) { if (error.code === 'ENOENT') return null; throw error } }
const git = (workspace, env, ...args) => gitSync(workspace, ['--no-replace-objects', '--literal-pathspecs', ...args], { env }).trim()
const markerPath = workspace => safeRepoPathSync(workspace, '.mbot/runs/maintenance.json')
export function archiveJournalPath(workspace, env = process.env) { return join(resolveStateRoot(env), 'repo-archive', workspaceKey(workspace), 'current.json') }
function syncDirectory(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try { fsyncSync(fd) } finally { closeSync(fd) }
}
function directories(path, create = false, mode = 0o700) {
  let cursor = parse(path).root
  for (const part of path.slice(cursor.length).split('/')) {
    const parent = cursor
    cursor = join(cursor, part)
    if (!present(cursor) && create) { mkdirSync(cursor, { mode }); syncDirectory(parent); syncDirectory(cursor) }
    const info = lstatSync(cursor)
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Unsafe archive state ancestor')
  }
}
function privateDirectory(path, create = false) {
  directories(path, create)
  const info = lstatSync(path)
  if (info.uid !== process.getuid() || (info.mode & 0o777) !== 0o700) throw new Error('Unsafe archive state directory')
  if (create) { syncDirectory(dirname(path)); syncDirectory(path) }
}
function location(workspace, env, create = false) {
  if (realpathSync(workspace) !== workspace) throw new Error('Archive workspace must be canonical')
  const root = resolveStateRoot(env)
  if (root === workspace || root.startsWith(workspace + '/') || workspace.startsWith(root + '/')) throw new Error('Archive state must be outside data worktree')
  const file = archiveJournalPath(workspace, env)
  for (const dir of [root, join(root, 'repo-archive'), dirname(file)]) privateDirectory(dir, create)
  return file
}
function readJournal(workspace, env) {
  const file = location(workspace, env)
  const info = lstatSync(file)
  if (!info.isFile() || info.isSymbolicLink() || info.uid !== process.getuid() || (info.mode & 0o777) !== 0o600 || info.size > 16 * 1024 * 1024) throw new Error('Unsafe archive journal')
  const record = JSON.parse(readFileSync(file, 'utf8'))
  const { phase, planHash, ...plan } = record
  if (!['planned', 'moving', 'committed'].includes(phase) || planHash !== digest(plan)
    || plan.schemaVersion !== 1 || plan.kind !== 'transcript-archive' || plan.writerScope !== 'repo-archive-sync-git' || plan.workspace !== workspace
    || !/^[a-f0-9-]{36}$/u.test(plan.id ?? '') || !monthPattern.test(plan.cutoff ?? '')
    || !['baseHead', 'baseTree', 'tree', 'commit'].every(key => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(plan[key] ?? ''))
    || !Number.isSafeInteger(plan.ownerPid) || plan.ownerPid < 1 || !/^[0-9]+$/u.test(plan.ownerStart ?? '')
    || !/^[a-f0-9-]{36}$/u.test(plan.bootId ?? '') || !Array.isArray(plan.files) || !Array.isArray(plan.days)) throw new Error('Invalid archive plan')
  return record
}
function fingerprint(path) {
  const info = lstatSync(path)
  if (info.isSymbolicLink()) return ['link', readlinkSync(path)]
  if (!info.isFile()) throw new Error('Unexpected archive filesystem node')
  return ['file', info.mode & 0o777, createHash('sha256').update(readFileSync(path)).digest('hex')]
}
function ignored(workspace, env) {
  const omit = new Set(['.mbot/lock', '.mbot/botctl.lock', '.mbot/runs/maintenance.json'])
  return git(workspace, env, 'ls-files', '--others', '--ignored', '--exclude-standard', '-z').split('\0').filter(x => x && !omit.has(x)).sort()
    .map(path => [path, fingerprint(join(dirname(path) === '.' ? workspace : safeRepoPathSync(workspace, dirname(path)), path.split('/').at(-1)))])
}
function treeFiles(workspace, env, head, days) {
  const rows = git(workspace, env, 'ls-tree', '-r', '-z', head, '--', 'transcripts').split('\0').filter(Boolean)
  return rows.flatMap(row => {
    const match = /^(\d{6}) blob ([a-f0-9]{40,64})\t(.+)$/u.exec(row)
    if (!match) throw new Error('Invalid transcript tree entry')
    const [, mode, blob, source] = match, parts = /^transcripts\/([^/]+)\/(.+)$/u.exec(source)
    if (!parts || !days.includes(parts[1])) return []
    if (!['100644', '100755'].includes(mode)) throw new Error('Archive requires regular transcript blobs')
    const target = `transcripts/archive/${parts[1].slice(0, 7)}/${parts[1].slice(8)}/${parts[2]}`
    if (git(workspace, env, 'ls-tree', '-z', head, '--', target)) throw new Error('Archive destination is already committed')
    return [{ source, target, mode, blob }]
  }).sort((a, b) => a.source < b.source ? -1 : a.source > b.source ? 1 : 0)
}
function verifyFiles(workspace, env, record) {
  const allowed = new Set([record.reportPath, ...record.files.flatMap(file => [file.source, file.target])])
  for (const path of git(workspace, env, 'diff', '--name-only', '-z', record.baseHead).split('\0').filter(Boolean)) if (!allowed.has(path)) throw new Error('Unknown archive worktree modification')
  for (const path of git(workspace, env, 'ls-files', '--others', '--exclude-standard', '-z').split('\0').filter(Boolean)) if (!allowed.has(path)) throw new Error('Unknown archive untracked modification')
  if (digest(ignored(workspace, env)) !== digest(record.ignored)) throw new Error('Unknown archive ignored modification')
  for (const file of record.files) {
    const source = safeRepoPathSync(workspace, file.source), target = safeRepoPathSync(workspace, file.target)
    const from = present(source), to = present(target)
    if (Boolean(from) === Boolean(to)) throw new Error('Archive source/destination state is ambiguous')
    const at = from ? source : target, info = from ?? to
    if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o111 ? '100755' : '100644') !== file.mode
      || gitSync(workspace, ['hash-object', '--stdin'], { env, input: readFileSync(at) }).trim() !== file.blob) throw new Error('Archive source bytes changed')
  }
  const report = safeRepoPathSync(workspace, record.reportPath)
  if (present(report) && (!present(report).isFile() || readFileSync(report, 'utf8') !== record.report)) throw new Error('Archive report changed')
}
function makeTree(workspace, env, directory, baseHead, files, reportPath, report) {
  const index = join(directory, 'index')
  rmSync(index, { force: true })
  const isolated = { ...env, GIT_INDEX_FILE: index }
  git(workspace, isolated, 'read-tree', baseHead)
  const blob = gitSync(workspace, ['hash-object', '-w', '--stdin'], { env: isolated, input: report }).trim()
  const zeros = '0'.repeat(baseHead.length)
  const entries = files.flatMap(file => [`0 ${zeros}\t${file.source}\0`, `${file.mode} ${file.blob}\t${file.target}\0`])
  entries.push(`100644 ${blob}\t${reportPath}\0`)
  gitSync(workspace, ['update-index', '-z', '--index-info'], { env: isolated, input: entries.join('') })
  return git(workspace, isolated, 'write-tree')
}
async function ensureDead(record) {
  if (record.bootId !== await currentBootId()) return
  if (drained.get(record.workspace) === record.planHash) return
  try {
    const stat = readFileSync(`/proc/${record.ownerPid}/stat`, 'utf8'), state = stat.slice(stat.lastIndexOf(')') + 2).split(/\s+/u)[0]
    if (state !== 'Z' && await processStart(record.ownerPid) === record.ownerStart) throw new Error('Archive owner is still alive')
  } catch (error) { if (error.code !== 'ENOENT') throw error }
}
async function apply(workspace, env, record, lock, file, onStep, signal, validateOnly = false) {
  signal?.throwIfAborted()
  if (digest(lock.identities) !== digest(record.locks)) throw new Error('Archive lock identities changed')
  if (git(workspace, env, 'symbolic-ref', 'HEAD') !== record.baseRef) throw new Error('Archive branch changed')
  const head = git(workspace, env, 'rev-parse', 'HEAD')
  if (![record.baseHead, record.commit].includes(head)) throw new Error('Archive HEAD changed')
  const gitDir = lstatSync(safeRepoPathSync(workspace, '.git'))
  if (!gitDir.isDirectory() || `${gitDir.dev}:${gitDir.ino}` !== record.gitInode) throw new Error('Archive Git directory changed')
  const sourceDays = [...new Set(git(workspace, env, 'ls-tree', '-r', '--name-only', '-z', record.baseHead, '--', 'transcripts').split('\0')
    .map(path => path.split('/')[1]).filter(day => dayPattern.test(day ?? '') && day.slice(0, 7) < record.cutoff))].sort()
  if (digest(sourceDays) !== digest(record.days) || record.baseTree !== git(workspace, env, 'rev-parse', `${record.baseHead}^{tree}`)
    || record.reportPath !== `archive-reports/${record.id}.json`) throw new Error('Archive scope changed')
  const expectedFiles = treeFiles(workspace, env, record.baseHead, record.days)
  const expectedReport = JSON.stringify({ schemaVersion: 1, kind: 'transcript-archive', id: record.id, baseHead: record.baseHead, cutoff: record.cutoff, files: expectedFiles }) + '\n'
  if (record.report !== expectedReport) throw new Error('Archive report plan changed')
  if (digest(expectedFiles) !== digest(record.files)) throw new Error('Archive write set changed')
  const expectedTree = makeTree(workspace, env, dirname(file), record.baseHead, record.files, record.reportPath, record.report)
  const commit = git(workspace, env, 'cat-file', 'commit', record.commit)
  if (expectedTree !== record.tree || !commit.startsWith(`tree ${record.tree}\nparent ${record.baseHead}\n`)
    || commit.split('\n\n').slice(1).join('\n\n') !== record.message) throw new Error('Archive commit intent changed')
  const indexTree = git(workspace, env, 'write-tree')
  if (![record.baseTree, record.tree].includes(indexTree)) throw new Error('Unknown archive index state')
  verifyFiles(workspace, env, record)
  if (validateOnly) return head
  if (head === record.baseHead) {
    record.phase = 'moving'; await atomicWriteSync(file, JSON.stringify(record), 0o600)
    for (const item of record.files) {
      signal?.throwIfAborted()
      const source = safeRepoPathSync(workspace, item.source), target = safeRepoPathSync(workspace, item.target)
      if (present(source)) {
        directories(dirname(target), true, 0o755)
        await syncFile(source)
        renameSync(source, target); await syncDir(dirname(source)); await syncDir(dirname(target))
        await onStep?.(`moved:${item.source}`)
      }
    }
    const report = safeRepoPathSync(workspace, record.reportPath)
    directories(dirname(report), true, 0o755)
    await atomicWriteSync(report, record.report, 0o644)
    verifyFiles(workspace, env, record)
    git(workspace, env, '-c', 'core.fsync=all', 'update-ref', record.baseRef, record.commit, record.baseHead)
    await onStep?.('committed')
  } else if (record.files.some(item => present(safeRepoPathSync(workspace, item.source))) || !present(safeRepoPathSync(workspace, record.reportPath))) throw new Error('Committed archive worktree is incomplete')
  signal?.throwIfAborted()
  git(workspace, env, '-c', 'core.fsync=all', 'read-tree', record.commit)
  if (git(workspace, env, 'status', '--porcelain')) throw new Error('Archive did not close to a clean worktree')
  record.phase = 'committed'; await atomicWriteSync(file, JSON.stringify(record), 0o600)
  await onStep?.('indexed')
  for (const day of record.days) {
    const path = safeRepoPathSync(workspace, `transcripts/${day}`)
    if (present(path) && !readdirSync(path).length) rmdirSync(path)
  }
  rmSync(markerPath(workspace)); await syncDir(dirname(markerPath(workspace)))
  await onStep?.('marker-cleared')
  rmSync(file); await syncDir(dirname(file))
  drained.delete(workspace)
  return { archivedMonths: [...new Set(record.days.map(day => day.slice(0, 7)))], movedDays: record.days, commit: record.commit }
}
export async function durableArchive(workspace, { beforeMonth, dryRun = false, env = process.env, signal, recover = false, onStep, assertSettled } = {}) {
  if (['MBOT_RUN_ID', 'DSH_MBOT_RUN_ID', 'MBOT_PERMIT_TOKEN', 'DSH_MBOT_PERMIT_TOKEN'].some(key => env[key] !== undefined)) throw new Error('Managed tools cannot enter repository maintenance')
  const cutoff = beforeMonth ?? new Date().toISOString().slice(0, 7)
  if (!monthPattern.test(cutoff)) throw new Error('beforeMonth must match YYYY-MM')
  env = { ...env, GIT_DIR: join(workspace, '.git'), GIT_WORK_TREE: workspace, GIT_INDEX_FILE: join(workspace, '.git/index') }
  for (const key of ['GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE']) delete env[key]
  let owned
  try {
    return await withRepoLock(workspace, { kind: 'both', nonBlocking: true, signal, busyMessage: 'Bot repository is busy; retry transcript archiving after active runs finish' }, async lock => {
      for (const path of [safeRepoPathSync(workspace, '.mbot/runs/active-turn.json'),
        join(resolveStateRoot(env), 'maintenance', workspaceKey(workspace), 'current.json')]) {
        if (present(path)) throw new Error('Other Bot transaction needs recovery before archive')
      }
      let file, record
      if (recover) {
        if (!present(archiveJournalPath(workspace, env)) && !present(markerPath(workspace))) return { needed: false, archivedMonths: [], movedDays: [], commit: null }
        file = location(workspace, env); record = readJournal(workspace, env)
        await ensureDead(record)
        const marker = markerPath(workspace)
        if (present(marker) && readFileSync(marker, 'utf8') !== JSON.stringify({ kind: 'transcript-archive', id: record.id, planHash: record.planHash })) throw new Error('Archive marker changed')
        await apply(workspace, env, record, lock, file, undefined, signal, true)
      } else {
        assertSettled()
        if (present(archiveJournalPath(workspace, env))) throw new Error('Archive needs recovery')
        if (git(workspace, env, 'status', '--porcelain')) throw new Error('workspace must be clean before archiving transcripts')
        const transcripts = safeRepoPathSync(workspace, 'transcripts')
        const days = present(transcripts) ? readdirSync(transcripts).sort().filter(day => dayPattern.test(day) && day.slice(0, 7) < cutoff && lstatSync(safeRepoPathSync(workspace, `transcripts/${day}`)).isDirectory()) : []
        const baseHead = git(workspace, env, 'rev-parse', 'HEAD'), files = treeFiles(workspace, env, baseHead, days)
        const usedDays = days.filter(day => files.some(item => item.source.startsWith(`transcripts/${day}/`)))
        const expected = new Set(files.map(file => file.source))
        const checkDirectory = (relative) => {
          for (const name of readdirSync(safeRepoPathSync(workspace, relative))) {
            const path = `${relative}/${name}`, info = lstatSync(join(workspace, path))
            if (info.isSymbolicLink()) throw new Error('Archive source contains a link')
            if (info.isDirectory()) checkDirectory(path)
            else if (!info.isFile() || !expected.has(path)) throw new Error('Archive source contains unrecorded files')
          }
        }
        for (const day of days) checkDirectory(`transcripts/${day}`)
        if (!files.length) return { archivedMonths: [], movedDays: [], commit: null }
        if (dryRun) return { archivedMonths: [...new Set(usedDays.map(day => day.slice(0, 7)))], movedDays: usedDays, commit: null, dryRun: true }
        file = location(workspace, env, true)
        const id = randomUUID(), reportPath = `archive-reports/${id}.json`
        const report = JSON.stringify({ schemaVersion: 1, kind: 'transcript-archive', id, baseHead, cutoff, files }) + '\n'
        const tree = makeTree(workspace, env, dirname(file), baseHead, files, reportPath, report)
        const message = `chore(archive): archive ${usedDays.length} transcript day(s) (${[...new Set(usedDays.map(day => day.slice(0, 7)))].join(', ')})`
        const commit = git(workspace, env, '-c', 'core.fsync=committed', 'commit-tree', tree, '-p', baseHead, '-m', message)
        const info = lstatSync(safeRepoPathSync(workspace, '.git'))
        const plan = { schemaVersion: 1, kind: 'transcript-archive', writerScope: 'repo-archive-sync-git', id, workspace, cutoff, days: usedDays, files, reportPath, report,
          baseHead, baseTree: git(workspace, env, 'rev-parse', `${baseHead}^{tree}`), baseRef: git(workspace, env, 'symbolic-ref', 'HEAD'), tree, commit, message,
          gitInode: `${info.dev}:${info.ino}`, locks: lock.identities, ignored: ignored(workspace, env), ownerPid: process.pid, ownerStart: await processStart(), bootId: await currentBootId() }
        record = { ...plan, planHash: digest(plan), phase: 'planned' }
        verifyFiles(workspace, env, record)
        await atomicWriteSync(file, JSON.stringify(record), 0o600)
        owned = record
      }
      owned = record
      mkdirSync(dirname(markerPath(workspace)), { recursive: true })
      await atomicWriteSync(markerPath(workspace), JSON.stringify({ kind: 'transcript-archive', id: record.id, planHash: record.planHash }), 0o600)
      await onStep?.('planned')
      return apply(workspace, env, record, lock, file, onStep, signal)
    })
  } catch (error) { if (owned) drained.set(workspace, owned.planHash); throw error }
}
