import { durableArchive, archiveJournalPath } from './archive.js'
// Pure Node maintenance utilities for Bot data repositories:
// - Transcript monthly archiving (`transcripts/YYYY-MM-DD/*` -> `transcripts/archive/YYYY-MM/DD/*`)
// - Safe repository `git gc --auto` / explicit `git gc` under Bot repo locks
// - Atomic workspace `.mbot/config` editing with validation and human audit commit (P2)
import { existsSync, lstatSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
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

/**
 * Atomically validate and update `<workspace>/.mbot/config`, committing as `human: update config`.
 * Rejects unknown keys, invalid numeric/boolean values, symlinks, or dirty worktrees without altering effective config.
 */
export async function updateWorkspaceConfig(workspace, updates, { env = process.env, signal, expectedVersion } = {}) {
  if (expectedVersion !== undefined && (typeof expectedVersion !== 'string' || !/^[a-f0-9]{64}$/u.test(expectedVersion))) {
    throw new Error('invalid workspace config version')
  }
  if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
    throw new Error('config updates must be a key-value object')
  }
  const updateKeys = Object.keys(updates)
  updates = { ...updates }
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
    const status = gitSync(workspace, ['status', '--porcelain'], { safe: true, env }).trim()
    if (status) throw new Error('workspace must be clean before updating .mbot/config')

    const configPath = safeRepoPathSync(workspace, '.mbot/config')
    let existingText = ''
    let existingBytes = null
    let existed = false
    if (existsSync(configPath)) {
      const info = lstatSync(configPath)
      if (!info.isFile() || info.isSymbolicLink()) throw new Error('symlink not allowed for .mbot/config')
      existingBytes = readFileSync(configPath)
      existingText = existingBytes.toString('utf8')
      existed = true
    }
    if (expectedVersion !== undefined && workspaceConfigVersion(existingBytes) !== expectedVersion) {
      throw new Error('Bot configuration changed; reload the configuration before saving')
    }
    const current = existingText ? parseConfig(existingText, { scope: 'workspace' }) : {}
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
    const version = workspaceConfigVersion(serialized)

    if (existed && existingBytes.equals(Buffer.from(serialized))) {
      return { changed: false, commit: gitSync(workspace, ['rev-parse', 'HEAD'], { safe: true, env }).trim(), effective, version, values: reparsed }
    }
    signal?.throwIfAborted()

    const tempPath = `${configPath}.${process.pid}.${Date.now()}.tmp`
    try {
      writeFileSync(tempPath, serialized, { mode: 0o600, flag: 'wx' })
      renameSync(tempPath, configPath)
      const diff = gitSync(workspace, ['status', '--porcelain', '--', '.mbot/config'], { safe: true, env }).trim()
      if (!diff) {
        return { changed: false, commit: gitSync(workspace, ['rev-parse', 'HEAD'], { safe: true, env }).trim(), effective, version, values: reparsed }
      }
      gitSync(workspace, ['add', '--', '.mbot/config'], { safe: true, env })
      gitSync(workspace, ['commit', '-q', '-m', `human: update config (${updateKeys.sort().join(', ')})`], { safe: true, env })
      const commit = gitSync(workspace, ['rev-parse', 'HEAD'], { safe: true, env }).trim()
      return { changed: true, commit, effective, version, values: reparsed }
    } catch (error) {
      rmSync(tempPath, { force: true })
      if (existed) {
        try { writeFileSync(configPath, existingBytes) } catch {}
      } else { try { rmSync(configPath, { force: true }) } catch {} }
      try { gitSync(workspace, ['reset', '-q', 'HEAD', '--', '.mbot/config'], { safe: true, env }) } catch {}
      throw error
    }
  })
}
