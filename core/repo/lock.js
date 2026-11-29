// Kernel-backed repository lock adapter (flock) shared by Host, CLI, and maintenance.
// Never unlinks lock files so inode identity stays stable across concurrent writers.
import { spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { lstat, mkdir, open } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { withRepoDescriptors } from './lock-context.js'
import { safeRepoPath } from './index.js'

/**
 * Node owns the open file descriptions. A short-lived flock process acquires
 * each inherited descriptor; its exit does not unlock the parent's copy.
 * Git receives copies of those same descriptors and keeps the locks if the
 * Host dies. Release closes descriptors without LOCK_UN (which would also
 * unlock surviving children).
 */
export async function acquireFlock(lockPaths, { nonBlocking = true, cwd = process.cwd(), signal, busyMessage = 'Bot data lock is busy' } = {}) {
  const paths = Array.isArray(lockPaths) ? lockPaths : [lockPaths]
  if (!paths.length) throw new Error('at least one lock path is required')
  const handles = [], identities = []
  const release = async () => { await Promise.all(handles.splice(0).map(handle => handle.close())) }
  try {
    for (const path of paths) {
      signal?.throwIfAborted()
      await mkdir(dirname(path), { recursive: true })
      const handle = await open(path, constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600)
      handles.push(handle)
      const info = await handle.stat(), named = await lstat(path)
      if (!info.isFile() || named.isSymbolicLink() || named.dev !== info.dev || named.ino !== info.ino) {
        throw new Error(`unsafe lock file: ${path}`)
      }
      await new Promise((resolve, reject) => {
        const child = spawn('flock', [...(nonBlocking ? ['-n'] : []), '3'], {
          cwd, stdio: ['ignore', 'ignore', 'pipe', handle.fd],
        })
        let failure, stderr = ''
        child.stderr.setEncoding('utf8')
        child.stderr.on('data', chunk => { if (stderr.length < 8000) stderr += chunk })
        const abort = () => child.kill('SIGTERM')
        signal?.addEventListener('abort', abort, { once: true })
        if (signal?.aborted) abort()
        child.once('error', error => { failure = error })
        child.once('close', code => {
          signal?.removeEventListener('abort', abort)
          if (signal?.aborted) return reject(signal.reason)
          if (failure) return reject(failure)
          if (code === 0) return resolve()
          const error = new Error(busyMessage)
          error.code = 'MBOT_LOCK_BUSY'
          if (stderr.trim()) error.diagnostics = stderr.trim()
          reject(error)
        })
      })
      identities.push(Object.freeze({ path, dev: info.dev, ino: info.ino }))
    }
    signal?.throwIfAborted()
    return Object.freeze({ descriptors: Object.freeze(handles.map(handle => handle.fd)),
      identities: Object.freeze(identities), release })
  } catch (error) {
    await release()
    throw error
  }
}

export async function withRepoLock(workspace, { kind = 'data', nonBlocking = true, signal, busyMessage } = {}, operation) {
  const lockPaths = kind === 'both'
    ? [await safeRepoPath(workspace, '.mbot/lock'), await safeRepoPath(workspace, '.mbot/botctl.lock')]
    : [await safeRepoPath(workspace, kind === 'tool' ? '.mbot/botctl.lock' : '.mbot/lock')]
  const lock = await acquireFlock(lockPaths, { nonBlocking, cwd: workspace, signal, busyMessage })
  try {
    signal?.throwIfAborted()
    return await withRepoDescriptors(workspace, lock.descriptors, () => operation(lock))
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
