// Safe repository paths, Git subprocess execution, and targeted rollback transactions.
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { repoLockStdio } from './lock-context.js'

export function isSingleLine(value) {
  return typeof value === 'string' && value.length > 0 && !/[\r\n\0]/u.test(value)
}

export function expandHome(value, env = process.env) {
  const home = env.HOME || homedir()
  if (value === '~') return home
  if (value.startsWith('~/')) return join(home, value.slice(2))
  return value
}

/** Resolve a path like GNU `realpath -m`: follow existing prefixes, normalize missing tail. */
export function resolveCanonicalPath(target, cwd = process.cwd()) {
  const absolute = isAbsolute(target) ? resolve(target) : resolve(cwd, target)
  let existing = absolute
  const missing = []
  while (true) {
    try {
      const real = realpathSync(existing)
      return missing.length ? join(real, ...missing.reverse()) : real
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error
      const parent = dirname(existing)
      if (parent === existing) return resolve(existing, ...missing.reverse())
      missing.push(existing.slice(parent === '/' ? 1 : parent.length + 1))
      existing = parent
    }
  }
}

/** Reject absolute, traversal, control-char, or symlinked managed relative paths. */
export function safeRepoPathSync(workspace, rel) {
  if (typeof rel !== 'string' || !rel || rel.startsWith('/') || /[\r\n\0]/u.test(rel)) {
    throw new Error(`invalid relative path: ${rel}`)
  }
  let current = workspace
  for (const part of rel.split('/')) {
    if (!part || part === '.' || part === '..') throw new Error(`invalid relative path: ${rel}`)
    current = join(current, part)
    try {
      if (lstatSync(current).isSymbolicLink()) throw new Error(`symlink not allowed: ${rel}`)
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue
      throw error
    }
  }
  return current
}

export async function safeRepoPath(workspace, rel) {
  if (typeof rel !== 'string' || !rel || rel.startsWith('/') || /[\r\n\0]/u.test(rel)) {
    throw new Error(`invalid relative path: ${rel}`)
  }
  let current = workspace
  for (const part of rel.split('/')) {
    if (!part || part === '.' || part === '..') throw new Error(`invalid relative path: ${rel}`)
    current = join(current, part)
    try {
      if ((await lstat(current)).isSymbolicLink()) throw new Error(`symlink not allowed: ${rel}`)
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue
      throw error
    }
  }
  return current
}

export function gitSync(workspace, args, { safe = true, encoding = 'utf8', maxBuffer = 32 * 1024 * 1024, env, input } = {}) {
  const prefix = safe ? ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'] : []
  return execFileSync('git', [...prefix, '-C', workspace, ...args], {
    encoding,
    stdio: input === undefined ? repoLockStdio(workspace) : ['pipe', ...repoLockStdio(workspace).slice(1)],
    ...(input === undefined ? {} : { input }),
    maxBuffer,
    ...(env ? { env } : {}),
  })
}

export function isIndependentGitRepo(workspace) {
  try {
    return gitSync(workspace, ['rev-parse', '--show-toplevel'], { safe: false }).trim() === workspace
  } catch {
    return false
  }
}

export function hasAncestorGitRepo(directory) {
  let ancestor = directory
  while (!existsSync(ancestor)) {
    const parent = dirname(ancestor)
    if (parent === ancestor) break
    ancestor = parent
  }
  try {
    gitSync(ancestor, ['rev-parse', '--show-toplevel'], { safe: false })
    return true
  } catch {
    return false
  }
}

/**
 * Targeted file transaction with rollback.
 * Outside a managed/headless run, requires clean target paths and commits only those paths.
 */
export function runFileTransaction(workspace, { prefix = 'human', message, paths, inRun = false, env }, action) {
  const safeGit = prefix !== 'human'
  for (const rel of paths) {
    safeRepoPathSync(workspace, rel)
    if (!inRun) {
      const status = gitSync(workspace, ['status', '--porcelain', '--', rel], { safe: safeGit, env }).trim()
      if (status) throw new Error(`uncommitted changes in ${rel}; commit or restore them first`)
    }
  }
  const mbotDir = safeRepoPathSync(workspace, '.mbot')
  mkdirSync(mbotDir, { recursive: true })
  const snapshot = mkdtempSync(join(mbotDir, 'txn.'))
  for (const rel of paths) {
    const src = join(workspace, rel)
    const dst = join(snapshot, rel)
    mkdirSync(dirname(dst), { recursive: true })
    if (existsSync(src)) copyFileSync(src, dst)
  }
  try {
    const result = action()
    if (!inRun) {
      gitSync(workspace, ['add', '--', ...paths], { safe: safeGit, env })
      gitSync(workspace, ['commit', '-q', '--only', '-m', `${prefix}: ${message}`, '--', ...paths], { safe: safeGit, env })
    }
    return result
  } catch (error) {
    for (const rel of paths) {
      const saved = join(snapshot, rel)
      const target = join(workspace, rel)
      if (existsSync(saved)) {
        mkdirSync(dirname(target), { recursive: true })
        copyFileSync(saved, target)
      } else {
        rmSync(target, { force: true })
      }
    }
    if (!inRun) {
      try { gitSync(workspace, ['reset', '-q', 'HEAD', '--', ...paths], { safe: safeGit, env }) } catch {}
    }
    throw error
  } finally {
    rmSync(snapshot, { recursive: true, force: true })
  }
}
