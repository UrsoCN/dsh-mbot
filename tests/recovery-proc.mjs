// Test-only refusal evidence. Production recovery never retries on this basis.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { lstat, readFile, readdir, readlink, mkdtemp, open } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const hash = value => createHash('sha256').update(value).digest('hex')
const bootPattern = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}'
const refusalPattern = new RegExp(`Cannot inspect possible writer pid (\\d+) \\(start (\\d+), boot (${bootPattern})\\)`, 'u')
const git = (workspace, ...args) => execFileSync('git', ['--no-optional-locks', '-C', workspace, ...args])
const optionalRead = async file => readFile(file).catch(error => {
  if (error.code === 'ENOENT') return null
  throw error
})

export async function processIdentity(pid) {
  const bootId = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim()
  try {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8')
    const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/u)
    return { pid: Number(pid), start: fields[19], bootId, state: fields[0] }
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ESRCH') return { pid: Number(pid), bootId, state: 'absent' }
    throw error
  }
}

// Hash every data file, including ignored/untracked bytes and symlink targets;
// porcelain alone cannot detect an edit of an already dirty file. Never follow
// links or print contents. Lock/Git inode changes are also evidence changes.
export async function recoveryScene(workspace) {
  const entries = []
  async function walk(directory, base = workspace, target = entries) {
    for (const name of (await readdir(directory)).sort()) {
      const file = join(directory, name), path = relative(base, file)
      if (base === workspace && path === '.git') continue
      const stat = await lstat(file)
      const entry = { path, mode: stat.mode & 0o7777, type: stat.isDirectory() ? 'dir' : stat.isSymbolicLink() ? 'link' : stat.isFile() ? 'file' : 'special' }
      if (stat.isSymbolicLink()) entry.hash = hash(await readlink(file))
      else if (stat.isFile()) entry.hash = hash(await readFile(file))
      else if (!stat.isDirectory()) entry.identity = `${stat.dev}:${stat.ino}`
      if (['.mbot/lock', '.mbot/botctl.lock'].includes(path)) entry.identity = `${stat.dev}:${stat.ino}`
      target.push(entry)
      if (stat.isDirectory()) await walk(file, base, target)
    }
  }
  await walk(workspace)
  const gitDir = git(workspace, 'rev-parse', '--absolute-git-dir').toString().trim()
  const commonDir = resolve(workspace, git(workspace, 'rev-parse', '--git-common-dir').toString().trim())
  const gitStat = await lstat(gitDir)
  const journalBytes = await optionalRead(join(workspace, '.mbot/runs/active-turn.json'))
  // Current journal-contract/proof and frozen historical snapshots live outside
  // the data tree. Include their bytes without logging private contents or
  // following a journal-supplied symlink. Invalid scenes still reach the public
  // verifier; no retry is allowed if their recorded shape later changes.
  let privateState = null, scratch
  try { scratch = JSON.parse(journalBytes?.toString() ?? 'null')?.scratch } catch {}
  if (typeof scratch === 'string' && scratch.startsWith('/')) {
    const info = await lstat(scratch).catch(error => { if (error.code === 'ENOENT') return null; throw error })
    if (info) {
      const files = []
      if (info.isDirectory() && !info.isSymbolicLink()) await walk(scratch, scratch, files)
      privateState = { path: scratch, inode: `${info.dev}:${info.ino}`, mode: info.mode,
        uid: info.uid, linkHash: info.isSymbolicLink() ? hash(await readlink(scratch)) : null,
        filesHash: hash(JSON.stringify(files)) }
    }
  }
  return { head: git(workspace, 'rev-parse', 'HEAD').toString().trim(),
    statusHash: hash(git(workspace, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=matching')),
    diffHash: hash(git(workspace, 'diff', 'HEAD', '--binary')),
    indexHash: hash(await optionalRead(join(gitDir, 'index')) ?? ''),
    headBindingHash: hash(await readFile(join(gitDir, 'HEAD'))),
    refsHash: hash(git(workspace, 'for-each-ref', '--format=%(refname) %(objectname)')),
    configHash: hash(await optionalRead(join(commonDir, 'config')) ?? ''),
    gitIdentity: { path: gitDir, inode: `${gitStat.dev}:${gitStat.ino}` },
    worktreeHash: hash(JSON.stringify(entries)), journalHash: journalBytes === null ? null : hash(journalBytes), privateState }
}

export async function recoverAfterExitedScan({ workspace, recover, evidenceRoot, onRefusal, timeoutMs = 5000, maxRetries = 3 }) {
  const before = await recoveryScene(workspace)
  for (let attempt = 0; ; attempt++) {
    try { return await recover() }
    catch (error) {
      const match = refusalPattern.exec(error.message)
      if (!match || attempt >= maxRetries) throw error
      const observed = { pid: Number(match[1]), start: match[2], bootId: match[3] }
      const directory = await mkdtemp(join(evidenceRoot ?? '/tmp', 'mbot-proc-refusal.'))
      assert.ok(relative(resolve(workspace), resolve(directory)).startsWith('..'), 'Refusal evidence must remain outside the data worktree')
      const file = await open(join(directory, 'evidence.jsonl'), 'wx', 0o600)
      const record = async value => { await file.writeFile(JSON.stringify(value) + '\n'); await file.sync() }
      try {
        const refused = await recoveryScene(workspace)
        await record({ phase: 'refused', attempt, observed, before, refused })
        assert.deepEqual(refused, before, `Recovery refusal changed its scene; evidence: ${directory}`)
        await onRefusal?.({ observed, directory })
        let exited = false
        const deadline = Date.now() + timeoutMs
        do {
          const current = await processIdentity(observed.pid)
          await record({ phase: 'process', current })
          if (current.bootId !== observed.bootId || current.state !== 'absent' && current.start !== observed.start) break
          if (current.state === 'absent' || current.state === 'Z') { exited = true; break }
          await delay(20)
        } while (Date.now() < deadline)
        if (!exited) throw error
        const after = await recoveryScene(workspace)
        await record({ phase: 'exit-verified', observed, after })
        assert.deepEqual(after, before, `Data changed while awaiting the exact PID; evidence: ${directory}`)
        await record({ phase: 'retry-public-api' })
      } finally { await file.close() }
    }
  }
}
