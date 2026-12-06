import { durableArchive, archiveJournalPath } from './archive.js'
// Pure Node maintenance utilities for Bot data repositories:
// - Transcript monthly archiving (`transcripts/YYYY-MM-DD/*` -> `transcripts/archive/YYYY-MM/DD/*`)
// - Safe repository `git gc --auto` / explicit `git gc` under Bot repo locks
// - Atomic workspace `.mbot/config` editing with validation and human audit commit (P2)
import { chmodSync, lstatSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { gitSync, safeRepoPathSync } from '../repo/index.js'
import { withRepoLock } from '../repo/lock.js'
import { parseConfig, resolveWorkspaceConfig, workspaceDefaults, workspaceConfigVersion } from '../workspace/config.js'
import { resolveStateRoot, workspaceKey } from '../transaction/state.js'

const EDITABLE_CONFIG_KEYS = Object.freeze(Object.keys(workspaceDefaults))

// A free lock/clean worktree does not imply a settled transaction. Ignored
// markers and the external maintenance journal survive their owner process.
export function requireSettledRepository(workspace, env, maintenanceCheck) {
  const paths = ['.mbot/runs/active-turn.json', '.mbot/runs/maintenance.json']
    .map(path => safeRepoPathSync(workspace, path))
  let stateRoot = resolveStateRoot(env)
  try { stateRoot = realpathSync(stateRoot) } catch (error) { if (error.code !== 'ENOENT') throw error }
  paths.push(join(stateRoot, 'maintenance', workspaceKey(workspace), 'current.json'), archiveJournalPath(workspace, env))
  for (const path of paths) {
    try { lstatSync(path) } catch (error) { if (error.code === 'ENOENT') continue; throw error }
    if (path === paths[2] && maintenanceCheck && maintenanceCheck(path) === true) continue
    throw new Error('Bot transaction or maintenance needs recovery before repository maintenance')
  }
}

/**
 * Archive daily transcript directories older than `beforeMonth` (default: current UTC YYYY-MM)
 * into `transcripts/archive/YYYY-MM/DD/`, creating a single audited `chore(archive)` Git commit.
 * Never touches active month directories or symlinks, and requires a clean worktree.
 */
export async function archiveTranscripts(workspace, options = {}) {
  return durableArchive(workspace, { ...options, assertSettled: () => requireSettledRepository(workspace, options.env ?? process.env) })
}
export async function recoverTranscriptArchive(workspace, options = {}) {
  return durableArchive(workspace, { ...options, recover: true })
}

/**
 * Run safe repository `git gc` under both Bot repository locks so maintenance never races active turns.
 */
export async function runRepoGc(workspace, { aggressive = false, auto = true, env = process.env, signal } = {}) {
  if (typeof aggressive !== 'boolean' || typeof auto !== 'boolean') throw new Error('Invalid git gc options')
  if (['MBOT_RUN_ID', 'DSH_MBOT_RUN_ID', 'MBOT_PERMIT_TOKEN', 'DSH_MBOT_PERMIT_TOKEN', 'DSH_MBOT_PROXY_SOCK', 'DSH_MBOT_HOST_GEN'].some(key => env[key] !== undefined)) throw new Error('Managed tools cannot enter repository maintenance')
  if (realpathSync(workspace) !== workspace || !lstatSync(join(workspace, '.git')).isDirectory() || lstatSync(join(workspace, '.git')).isSymbolicLink()) throw new Error('GC requires an independent canonical repository')
  env = { ...env, GIT_DIR: join(workspace, '.git'), GIT_WORK_TREE: workspace, GIT_INDEX_FILE: join(workspace, '.git/index') }
  for (const key of ['GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE']) delete env[key]
  return withRepoLock(workspace, { kind: 'both', nonBlocking: true, signal,
    busyMessage: 'Bot repository is busy; retry git gc after active runs finish' }, async () => {
    requireSettledRepository(workspace, env)
    const args = ['-c', 'gc.autoDetach=false', 'gc', '--quiet']
    if (auto && !aggressive) args.push('--auto')
    if (aggressive) args.push('--aggressive')
    gitSync(workspace, args, { safe: true, env, maxBuffer: 16 * 1024 * 1024 })
    const countObjects = gitSync(workspace, ['count-objects', '-v'], { safe: true, env }).trim()
    return { ok: true, countObjects }
  })
}

function formatConfigValue(value) {
  const s = String(value)
  if (/[\0\r\n]/u.test(s)) throw new Error('config values must be single-line strings without NUL')
  if (s === '' || /^[A-Za-z0-9._:/-]+$/u.test(s)) return s
  // The parser removes one pair of outer quotes; it never evaluates escapes.
  return `'${s}'`
}

function serializeWorkspaceConfig(entries) {
  const lines = ['# MBot workspace configuration (managed by Host/CLI; key=value single-line literals)']
  for (const key of EDITABLE_CONFIG_KEYS) {
    if (!Object.hasOwn(entries, key)) continue
    lines.push(`${key}=${formatConfigValue(entries[key])}`)
  }
  return lines.join('\n') + '\n'
}

function configContents(workspace, env) {
  if (!lstatSync(workspace).isDirectory()) throw new Error('Bot data path must be a regular directory')
  const path = safeRepoPathSync(workspace, '.mbot/config')
  let bytes = Buffer.alloc(0), existed = false, mode = 0o600
  try {
    const info = lstatSync(path)
    if (!info.isFile() || info.isSymbolicLink()) throw new Error('symlink not allowed for .mbot/config')
    bytes = readFileSync(path); existed = true; mode = info.mode & 0o777
  } catch (error) { if (error.code !== 'ENOENT') throw error }
  const version = workspaceConfigVersion(existed ? bytes : null)
  const values = parseConfig(bytes.toString('utf8'), { scope: 'workspace' })
  resolveWorkspaceConfig(values)
  return { path, bytes, existed, mode, version, values, effective: resolveWorkspaceConfig(values, env) }
}

/** A fixed content fence; unrelated Git commits do not invalidate the form. */
export async function readWorkspaceConfiguration(workspace, { env = process.env, signal } = {}) {
  return withRepoLock(workspace, { kind: 'both', nonBlocking: true, signal,
    busyMessage: 'Bot repository is busy; retry reading configuration' }, async () => {
    const { version, values, effective } = configContents(workspace, env)
    return { version, values, effective, defaults: { ...workspaceDefaults } }
  })
}

/**
 * Atomically validate and update `<workspace>/.mbot/config`, committing as `human: update config`.
 * Rejects unknown keys, invalid numeric/boolean values, symlinks, or dirty worktrees without altering effective config.
 */
export async function updateWorkspaceConfig(workspace, updates, { env = process.env, signal, expectedVersion, verify } = {}) {
  if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
    throw new Error('config updates must be a key-value object')
  }
  // Own the accepted values before waiting for a repository lock.
  updates = { ...updates }
  if (expectedVersion !== undefined && (typeof expectedVersion !== 'string' || !/^config-v1:[0-9a-f]{64}$/u.test(expectedVersion))) throw new Error('Invalid configuration version')
  const updateKeys = Object.keys(updates)
  if (!updateKeys.length) throw new Error('no config fields specified')
  for (const key of updateKeys) {
    if (!EDITABLE_CONFIG_KEYS.includes(key)) throw new Error(`unknown workspace config key: ${key}`)
    const val = updates[key]
    if (val !== null && val !== undefined && typeof val !== 'string' && typeof val !== 'number') {
      throw new Error(`invalid value type for ${key}`)
    }
    if (val !== null && val !== undefined && /[\0\r\n]/u.test(String(val))) {
      throw new Error(`config value for ${key} must be a single line`)
    }
  }

  return withRepoLock(workspace, { kind: 'both', nonBlocking: true, signal,
    busyMessage: 'Bot repository is busy; retry config update after active runs finish' }, async () => {
    requireSettledRepository(workspace, env)
    signal?.throwIfAborted()
    verify?.()
    const status = gitSync(workspace, ['status', '--porcelain'], { safe: true, env }).trim()
    if (status) throw new Error('workspace must be clean before updating .mbot/config')

    const { path: configPath, bytes, existed, mode, version, values: current } = configContents(workspace, env)
    if (expectedVersion !== undefined && expectedVersion !== version) throw new Error('Configuration changed; reload before saving (CONFIG_CONFLICT)')
    const head = gitSync(workspace, ['rev-parse', 'HEAD'], { safe: true, env }).trim()
    const merged = { ...current }
    for (const [key, val] of Object.entries(updates)) {
      if (val === null || val === undefined || val === '') delete merged[key]
      else merged[key] = String(val)
    }

    // Validate the resulting config before touching disk.
    const serialized = serializeWorkspaceConfig(merged)
    const reparsed = parseConfig(serialized, { scope: 'workspace' })
    resolveWorkspaceConfig(reparsed)
    const effective = resolveWorkspaceConfig(reparsed, env)
    if (isDeepStrictEqual(merged, current)) return { changed: false, commit: head, version, effective, values: current }

    signal?.throwIfAborted()
    verify?.()
    const tempPath = `${configPath}.${process.pid}.${Date.now()}.tmp`
    try {
      writeFileSync(tempPath, serialized, { mode, flag: 'wx' })
      chmodSync(tempPath, mode)
      renameSync(tempPath, configPath)
      const diff = gitSync(workspace, ['status', '--porcelain', '--', '.mbot/config'], { safe: true, env }).trim()
      if (!diff) {
        return { changed: false, commit: head, version: configContents(workspace, env).version, effective, values: reparsed }
      }
      gitSync(workspace, ['add', '--', '.mbot/config'], { safe: true, env })
      gitSync(workspace, ['commit', '-q', '-m', `human: update config (${updateKeys.sort().join(', ')})`], { safe: true, env })
      const commit = gitSync(workspace, ['rev-parse', 'HEAD'], { safe: true, env }).trim()
      return { changed: true, commit, version: configContents(workspace, env).version, effective, values: reparsed }
    } catch (error) {
      rmSync(tempPath, { force: true })
      // Never undo a commit that succeeded before an acknowledgment failed.
      if (gitSync(workspace, ['rev-parse', 'HEAD'], { safe: true, env }).trim() === head) {
        if (existed) writeFileSync(configPath, bytes, { mode })
        else rmSync(configPath, { force: true })
        gitSync(workspace, ['reset', '-q', 'HEAD', '--', '.mbot/config'], { safe: true, env })
      }
      throw error
    }
  })
}
