// Kernel-backed repository lock adapter (flock) shared by Host, CLI, and maintenance.
// Never unlinks lock files so inode identity stays stable across concurrent writers.
import { spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { lstat, mkdir, open } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { safeRepoPath } from './index.js'

const LOCK_HELPER = 'printf "ready\\n"; cat >/dev/null'

async function ensureLockFile(lockPath) {
  await mkdir(dirname(lockPath), { recursive: true })
  const handle = await open(lockPath, constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600)
  try {
    const info = await lstat(lockPath)
    if (!info.isFile() || info.isSymbolicLink()) throw new Error(`unsafe lock file: ${lockPath}`)
    return { dev: info.dev, ino: info.ino }
  } finally {
    await handle.close()
  }
}

/**
 * Acquire one or more kernel flock locks via a dedicated helper process.
 * Returns a lock handle whose `.release()` terminates the helper and waits for exit,
 * and whose `.closed` resolves if the helper dies unexpectedly (lock loss).
 */
export async function acquireFlock(lockPaths, { nonBlocking = true, cwd = process.cwd(), signal, busyMessage = 'Bot data lock is busy' } = {}) {
  const paths = Array.isArray(lockPaths) ? lockPaths : [lockPaths]
  if (!paths.length) throw new Error('at least one lock path is required')
  signal?.throwIfAborted()

  const identities = []
  for (const path of paths) {
    identities.push({ path, ...(await ensureLockFile(path)) })
  }

  // Nest `flock` invocations so a single helper process holds all locks in order.
  const argv = []
  for (const path of paths) {
    argv.push('flock', ...(nonBlocking ? ['-n'] : []), path)
  }
  argv.push('sh', '-c', LOCK_HELPER)

  const child = spawn(argv[0], argv.slice(1), {
    cwd,
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  child.stdin.on('error', () => {})

  const killGroup = sig => {
    try { process.kill(-child.pid, sig) } catch {
      try { child.kill(sig) } catch {}
    }
  }

  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => { if (stderr.length < 8000) stderr += chunk })

  let released = false
  const closed = new Promise(resolve => {
    child.once('exit', (code, sig) => resolve({ code, signal: sig, expected: released }))
    child.once('error', error => resolve({ code: 1, error, expected: released }))
  })

  const onAbort = () => killGroup('SIGTERM')
  signal?.addEventListener('abort', onAbort, { once: true })

  const reader = createInterface({ input: child.stdout })
  try {
    const first = await reader[Symbol.asyncIterator]().next()
    signal?.throwIfAborted()
    if (first.done || first.value !== 'ready') {
      await closed
      const error = new Error(busyMessage)
      error.code = 'MBOT_LOCK_BUSY'
      if (stderr.trim()) error.diagnostics = stderr.trim()
      throw error
    }
  } catch (error) {
    signal?.removeEventListener('abort', onAbort)
    reader.close()
    try { child.stdin.end() } catch {}
    killGroup('SIGTERM')
    await closed
    throw error
  } finally {
    signal?.removeEventListener('abort', onAbort)
    reader.close()
  }

  let releasePromise
  const release = () => {
    if (releasePromise) return releasePromise
    released = true
    releasePromise = (async () => {
      try { child.stdin.end() } catch {}
      killGroup('SIGTERM')
      const timer = setTimeout(() => killGroup('SIGKILL'), 3000)
      timer.unref()
      try { await closed } finally { clearTimeout(timer) }
    })()
    return releasePromise
  }

  return Object.freeze({
    pid: child.pid,
    identities: Object.freeze(identities.map(item => Object.freeze(item))),
    closed,
    release,
  })
}

export async function withRepoLock(workspace, { kind = 'data', nonBlocking = true, signal, busyMessage } = {}, operation) {
  const lockPaths = kind === 'both'
    ? [await safeRepoPath(workspace, '.mbot/lock'), await safeRepoPath(workspace, '.mbot/botctl.lock')]
    : [await safeRepoPath(workspace, kind === 'tool' ? '.mbot/botctl.lock' : '.mbot/lock')]
  const lock = await acquireFlock(lockPaths, { nonBlocking, cwd: workspace, signal, busyMessage })
  try {
    return await operation(lock)
  } finally {
    await lock.release()
  }
}

/**
 * Run a child command while holding one or more flock descriptors directly inherited by the child
 * (and by any grandchild, such as a git subprocess that may outlive a killed parent).
 */
export function buildFlockExecArgs(lockPaths, commandArgv, { nonBlocking = true } = {}) {
  const paths = Array.isArray(lockPaths) ? lockPaths : [lockPaths]
  const argv = []
  for (const path of paths) {
    argv.push('flock', ...(nonBlocking ? ['-n'] : []), path)
  }
  argv.push(...commandArgv)
  return argv
}

/** Verify lock files exist as non-symlink regular files inside `.mbot/` (used when workspace may be absent). */
export async function hasUsableRepoLock(workspace) {
  try {
    const parent = await lstat(join(workspace, '.mbot'))
    const lock = await lstat(join(workspace, '.mbot/lock'))
    return parent.isDirectory() && !parent.isSymbolicLink() && lock.isFile() && !lock.isSymbolicLink()
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false
    throw error
  }
}
