// Pure Node replacement for lib/guard.sh:
// Symlink-safe parent repair, ignored-file snapshotting, allowed-path verification,
// HEAD movement detection, board rollback, and lock-inode integrity checks.
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync, appendFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { gitSync, safeRepoPathSync } from '../repo/index.js'
import { checkBoard, checkBudget } from '../workspace/lint.js'

const IGNORED_EXCLUDES = new Set(['.mbot/lock', '.mbot/botctl.lock', '.mbot/PAUSED'])

export function repoGit(workspace, args, { gitDir, encoding = 'utf8', maxBuffer = 64 * 1024 * 1024 } = {}) {
  const effectiveGitDir = gitDir || join(workspace, '.git')
  return gitSync(workspace, ['--git-dir', effectiveGitDir, '--work-tree', workspace, ...args], {
    safe: true,
    encoding,
    maxBuffer,
  })
}

export function gitHasObject(workspace, spec, gitDir) {
  try {
    repoGit(workspace, ['cat-file', '-e', spec], { gitDir })
    return true
  } catch {
    return false
  }
}

export function lockInodeStamp(workspace) {
  const parts = []
  for (const rel of ['.mbot/lock', '.mbot/botctl.lock']) {
    const info = statSync(join(workspace, rel))
    parts.push(`${info.dev}:${info.ino}`)
  }
  return parts.join('\n')
}

export function tryLockInodeStamp(workspace) {
  try { return lockInodeStamp(workspace) } catch { return '' }
}

/** Replace unsafe ancestor nodes without following an Agent-created symlink. */
export function guardParent(workspace, rel) {
  const parts = rel.split('/')
  let current = workspace
  for (const part of parts.slice(0, -1)) {
    current = join(current, part)
    let info = null
    try { info = lstatSync(current) } catch (error) { if (error.code !== 'ENOENT') throw error }
    if (info && (info.isSymbolicLink() || !info.isDirectory())) {
      rmSync(current, { force: true })
    }
    mkdirSync(current, { recursive: true })
  }
}

export function markPaused(workspace, reason) {
  guardParent(workspace, '.mbot/PAUSED')
  const target = join(workspace, '.mbot/PAUSED')
  let info = null
  try { info = lstatSync(target) } catch (error) { if (error.code !== 'ENOENT') throw error }
  if (info && (info.isSymbolicLink() || info.isDirectory())) {
    rmSync(target, { recursive: true, force: true })
  }
  writeFileSync(target, `${reason}\n`, 'utf8')
}

export function recordViolation(scratch, path, reason) {
  appendFileSync(join(scratch, 'violations.jsonl'), JSON.stringify({ path, reason }) + '\n', 'utf8')
}

function copyEntryPreservingSymlink(src, dest) {
  const info = lstatSync(src)
  if (info.isSymbolicLink()) {
    rmSync(dest, { recursive: true, force: true })
    symlinkSync(readlinkSync(src), dest)
    return
  }
  rmSync(dest, { recursive: true, force: true })
  cpSync(src, dest, { verbatimSymlinks: true, preserveTimestamps: true, force: true })
}

export function restorePath(workspace, scratch, baseHead, rel, { gitDir } = {}) {
  guardParent(workspace, rel)
  const target = join(workspace, rel)
  let info = null
  try { info = lstatSync(target) } catch (error) { if (error.code !== 'ENOENT') throw error }
  if (info && (info.isSymbolicLink() || info.isDirectory())) {
    rmSync(target, { recursive: true, force: true })
  }
  if (gitHasObject(workspace, `${baseHead}:${rel}`, gitDir)) {
    repoGit(workspace, ['restore', `--source=${baseHead}`, '--worktree', '--', rel], { gitDir })
    return
  }
  const saved = join(scratch, 'ignored', rel)
  let savedInfo = null
  try { savedInfo = lstatSync(saved) } catch (error) { if (error.code !== 'ENOENT') throw error }
  if (savedInfo) {
    copyEntryPreservingSymlink(saved, target)
  } else {
    rmSync(target, { recursive: true, force: true })
  }
}

export function snapshotIgnoredFiles(workspace, scratch, { gitDir } = {}) {
  const ignoredDir = join(scratch, 'ignored')
  mkdirSync(ignoredDir, { recursive: true })
  const raw = repoGit(workspace, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z'], { gitDir, encoding: null })
  writeFileSync(join(scratch, 'ignored.list'), raw)
  const items = raw.toString('utf8').split('\0').filter(Boolean)
  for (const rel of items) {
    if (IGNORED_EXCLUDES.has(rel)) continue
    const dest = join(ignoredDir, rel)
    mkdirSync(dirname(dest), { recursive: true })
    copyEntryPreservingSymlink(join(workspace, rel), dest)
  }
  return lockInodeStamp(workspace)
}

function isRegularFile(path) {
  try {
    const info = lstatSync(path)
    return info.isFile() && !info.isSymbolicLink()
  } catch {
    return false
  }
}

function isPathMissing(path) {
  try {
    lstatSync(path)
    return false
  } catch (error) {
    return error.code === 'ENOENT'
  }
}

export function isGuardAllowed(workspace, rel, { mode = 'run', baseHead, gitDir, dreamReport = '', domainGuard } = {}) {
  if (domainGuard) {
    return Boolean(domainGuard(rel))
  }
  if (mode === 'dream') {
    if (rel === 'wiki/ops-log.md') return false
    if (rel === dreamReport) {
      try { safeRepoPathSync(workspace, rel) } catch { return false }
      return isRegularFile(join(workspace, rel))
    }
    const isMemory = rel === 'MEMORY.md'
    const isBotMemory = /^bots\/[^/]+\/MEMORY\.md$/u.test(rel)
    const isWiki = /^wiki\/[^/]+\.md$/u.test(rel)
    if (!isMemory && !isBotMemory && !isWiki) return false
    if (isBotMemory && !gitHasObject(workspace, `${baseHead}:${rel}`, gitDir)) return false
    try { safeRepoPathSync(workspace, rel) } catch { return false }
    if (isRegularFile(join(workspace, rel))) return true
    if (isWiki && rel !== 'wiki/_index.md' && isPathMissing(join(workspace, rel))) {
      return gitHasObject(workspace, `${baseHead}:${rel}`, gitDir)
    }
    return false
  }
  // mode === 'run'
  if (rel === 'tasks/_template.md') return false
  if (!(rel === 'BOARD.md' || rel.startsWith('tasks/') || rel.startsWith('inbox/'))) return false
  try { safeRepoPathSync(workspace, rel) } catch { return false }
  const target = join(workspace, rel)
  if (!isRegularFile(target)) return false
  if (rel.startsWith('inbox/') && gitHasObject(workspace, `${baseHead}:${rel}`, gitDir)) {
    const prefix = repoGit(workspace, ['show', `${baseHead}:${rel}`], { gitDir, encoding: null })
    const actual = readFileSync(target)
    if (actual.length < prefix.length || !actual.subarray(0, prefix.length).equals(prefix)) return false
  }
  return true
}

function filesEqual(pathA, pathB) {
  const a = readFileSync(pathA)
  const b = readFileSync(pathB)
  return a.equals(b)
}

/**
 * Run the full post-turn/post-run repository guard.
 * Returns { observedHead } and appends any violations to `<scratch>/violations.jsonl`.
 */
export function runGuard({
  workspace,
  scratch,
  baseHead,
  baseRef = '',
  gitDir,
  lockInode,
  boardMaxLines = 80,
  mode = 'run',
  dreamReport = '',
  domainGuard = null,
}) {
  const observedHead = repoGit(workspace, ['rev-parse', 'HEAD'], { gitDir }).trim()
  let observedRef = ''
  try { observedRef = repoGit(workspace, ['symbolic-ref', '-q', 'HEAD'], { gitDir }).trim() } catch {}
  if (observedHead !== baseHead || observedRef !== baseRef) {
    recordViolation(scratch, '.git/HEAD', 'head_moved')
    markPaused(workspace, 'HEAD moved during run; review transcript before resuming.')
    if (baseRef) repoGit(workspace, ['symbolic-ref', 'HEAD', baseRef], { gitDir })
    repoGit(workspace, ['reset', '--soft', baseHead], { gitDir })
  }
  repoGit(workspace, ['reset', '-q', baseHead], { gitDir })

  const allowOpts = { mode, baseHead, gitDir, dreamReport, domainGuard }
  const diffFiles = repoGit(workspace, ['diff', '--no-ext-diff', '--name-only', '-z', baseHead], { gitDir })
    .split('\0').filter(Boolean)
  for (const rel of diffFiles) {
    if (!isGuardAllowed(workspace, rel, allowOpts)) {
      recordViolation(scratch, rel, 'forbidden_change_or_nonappend')
      restorePath(workspace, scratch, baseHead, rel, { gitDir })
    }
  }

  // Enumerate again after tracked restoration: parent symlinks may have vanished.
  const untrackedFiles = repoGit(workspace, ['ls-files', '--others', '--exclude-standard', '-z'], { gitDir })
    .split('\0').filter(Boolean)
  for (const rel of untrackedFiles) {
    if (!isGuardAllowed(workspace, rel, allowOpts)) {
      recordViolation(scratch, rel, 'forbidden_new_file')
      restorePath(workspace, scratch, baseHead, rel, { gitDir })
    }
  }

  const currentIgnored = repoGit(workspace, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z'], { gitDir })
    .split('\0').filter(Boolean)
  for (const rel of currentIgnored) {
    if (IGNORED_EXCLUDES.has(rel)) continue
    const savedPath = join(scratch, 'ignored', rel)
    const livePath = join(workspace, rel)
    let savedInfo = null
    try { savedInfo = lstatSync(savedPath) } catch (error) { if (error.code !== 'ENOENT') throw error }
    if (savedInfo) {
      let liveInfo = null
      try { liveInfo = lstatSync(livePath) } catch (error) { if (error.code !== 'ENOENT') throw error }
      if (savedInfo.isSymbolicLink() && liveInfo?.isSymbolicLink()
        && readlinkSync(savedPath) === readlinkSync(livePath)) {
        continue
      }
      if (savedInfo.isSymbolicLink() || !liveInfo || liveInfo.isSymbolicLink() || !liveInfo.isFile() || !filesEqual(livePath, savedPath)) {
        recordViolation(scratch, rel, 'ignored_file_changed')
        restorePath(workspace, scratch, baseHead, rel, { gitDir })
      }
    } else {
      recordViolation(scratch, rel, 'forbidden_ignored_file')
      restorePath(workspace, scratch, baseHead, rel, { gitDir })
    }
  }

  const savedIgnored = readFileSync(join(scratch, 'ignored.list'), 'utf8').split('\0').filter(Boolean)
  for (const rel of savedIgnored) {
    if (IGNORED_EXCLUDES.has(rel)) continue
    if (isPathMissing(join(workspace, rel))) {
      recordViolation(scratch, rel, 'ignored_file_deleted')
      restorePath(workspace, scratch, baseHead, rel, { gitDir })
    }
  }

  const pausedPath = join(workspace, '.mbot/PAUSED')
  let pausedInfo = null
  try { pausedInfo = lstatSync(pausedPath) } catch (error) { if (error.code !== 'ENOENT') throw error }
  if (tryLockInodeStamp(workspace) !== lockInode || pausedInfo?.isSymbolicLink() || pausedInfo?.isDirectory()) {
    recordViolation(scratch, '.mbot', 'runtime_control_path_replaced')
    markPaused(workspace, 'Runtime control path replaced; review before resuming.')
  }

  const boardCheck = checkBoard(workspace)
  const budgetErr = boardCheck.ok ? checkBudget(workspace, 'BOARD.md', boardMaxLines, 'lines') : null
  if (!boardCheck.ok || budgetErr) {
    const stderrText = [...boardCheck.errors, ...(budgetErr ? [budgetErr] : [])].join('\n') + '\n'
    writeFileSync(join(scratch, 'board.stderr'), stderrText, 'utf8')
    recordViolation(scratch, 'BOARD.md', 'board_lint_failed')
    const dirtyBoard = [
      ...repoGit(workspace, ['diff', '--no-ext-diff', '--name-only', '-z', baseHead, '--', 'BOARD.md', 'tasks'], { gitDir }).split('\0').filter(Boolean),
      ...repoGit(workspace, ['ls-files', '--others', '--exclude-standard', '-z', '--', 'tasks'], { gitDir }).split('\0').filter(Boolean),
    ]
    for (const rel of new Set(dirtyBoard)) {
      restorePath(workspace, scratch, baseHead, rel, { gitDir })
    }
  }

  const finalBoard = checkBoard(workspace)
  if (!finalBoard.ok) {
    throw new Error(finalBoard.errors.join('\n'))
  }
  return { observedHead }
}
