import { readFileSync, lstatSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { safeRepoPath, safeRepoPathSync } from '../repo/index.js'

export const workspaceDefaults = Object.freeze({
  MBOT_MEMORY_MAX_LINES: 150, MBOT_MEMORY_MAX_CHARS: 3000, MBOT_SOUL_MAX_CHARS: 5000,
  MBOT_WIKI_MAX_LINES: 200, MBOT_BOARD_MAX_LINES: 80, MBOT_TIMEOUT: 300,
  MBOT_DREAM_MAX_BYTES: 64000, MBOT_GRANTS: '', MBOT_DSH: 'dsh',
  MBOT_PUSH_AFTER_DREAM: 0, MBOT_PUSH_TIMEOUT: 30,
  MBOT_HEADLESS_SANDBOX: 'workspace-write',
})

export const HEADLESS_SANDBOX_MODES = Object.freeze(['read-only', 'workspace-write', 'danger-full-access'])

/** Static KEY=value data, never shell code. Preserve the CLI's first value wins rule. */
export function parseConfig(text, { scope = 'workspace', file = '<config>' } = {}) {
  if (!['workspace', 'user'].includes(scope)) throw new Error('invalid config scope')
  const values = {}
  for (const line of text.split('\n')) {
    if (/^\s*(#|$)/u.test(line)) continue
    const match = /^([A-Z_]+)=([\s\S]*)$/u.exec(line)
    if (!match) throw new Error(`invalid config line in ${file}`)
    const key = match[1]
    if (scope === 'user' ? key !== 'MBOT_WS' : !Object.hasOwn(workspaceDefaults, key)) throw new Error(`unknown ${scope} config key: ${key}`)
    let value = match[2]
    if ((value.startsWith('"') && value.endsWith('"') || value.startsWith("'") && value.endsWith("'")) && value.length >= 2) value = value.slice(1, -1)
    if (value.includes('\r')) throw new Error(`config must use LF: ${file}`)
    if (value.includes('\0')) throw new Error(`config must not contain NUL: ${file}`)
    if (!Object.hasOwn(values, key)) values[key] = value
  }
  return values
}

export async function readConfigFile(file, scope = 'workspace') {
  try {
    const info = await lstat(file)
    if (info.isSymbolicLink()) throw new Error(`symlink not allowed: ${file}`)
    if (!info.isFile()) return {}
    return parseConfig(await readFile(file, 'utf8'), { scope, file })
  } catch (error) {
    if (error.code === 'ENOENT') return {}
    throw error
  }
}

export function readConfigFileSync(file, scope = 'workspace') {
  try {
    const info = lstatSync(file)
    if (info.isSymbolicLink()) throw new Error(`symlink not allowed: ${file}`)
    if (!info.isFile()) return {}
    return parseConfig(readFileSync(file, 'utf8'), { scope, file })
  } catch (error) {
    if (error.code === 'ENOENT') return {}
    throw error
  }
}

export async function readWorkspaceConfigFile(workspace) {
  const file = await safeRepoPath(workspace, '.mbot/config')
  return readConfigFile(file, 'workspace')
}

export function readWorkspaceConfigFileSync(workspace) {
  const file = safeRepoPathSync(workspace, '.mbot/config')
  return readConfigFileSync(file, 'workspace')
}

/** Content fence independent of unrelated Git commits. Missing and empty files differ. */
export function workspaceConfigVersion(text) {
  return `config-v1:${createHash('sha256').update(text === null ? 'absent\0' : 'file\0').update(text ?? '').digest('hex')}`
}

export function workspaceConfigSnapshot(workspace, environment = {}) {
  if (!lstatSync(workspace).isDirectory()) throw new Error('Bot data path must be a regular directory')
  const file = safeRepoPathSync(workspace, '.mbot/config')
  let text = null
  try {
    const info = lstatSync(file)
    if (!info.isFile() || info.isSymbolicLink()) throw new Error('regular file required for .mbot/config')
    text = readFileSync(file)
  } catch (error) { if (error.code !== 'ENOENT') throw error }
  const values = text === null ? {} : parseConfig(text.toString('utf8'), { file })
  resolveWorkspaceConfig(values)
  return { version: workspaceConfigVersion(text), values, effective: resolveWorkspaceConfig(values, environment) }
}

/** Environment > first file value > default; empty selected values use defaults. */
export function resolveWorkspaceConfig(fileValues, environment = {}) {
  const result = {}
  for (const [key, fallback] of Object.entries(workspaceDefaults)) {
    let raw, source
    if (Object.hasOwn(environment, key) && environment[key] !== undefined) { raw = String(environment[key]); source = 'env' }
    else if (Object.hasOwn(fileValues, key)) { raw = String(fileValues[key]); source = 'workspace-config' }
    if (raw === undefined || raw === '') { raw = String(fallback); source = 'default' }
    if (key === 'MBOT_PUSH_AFTER_DREAM') {
      if (!/^[01]$/u.test(raw)) throw new Error('MBOT_PUSH_AFTER_DREAM must be 0 or 1')
    } else if (key === 'MBOT_HEADLESS_SANDBOX') {
      if (!HEADLESS_SANDBOX_MODES.includes(raw)) throw new Error(`MBOT_HEADLESS_SANDBOX must be one of ${HEADLESS_SANDBOX_MODES.join(', ')}`)
    } else if (typeof fallback === 'number') {
      if (!/^[1-9][0-9]{0,8}$/u.test(raw)) throw new Error(`${key} must be a positive integer`)
    } else if (key === 'MBOT_DSH' && (!raw || /[\r\n\0]/u.test(raw))) throw new Error('MBOT_DSH must be nonempty')
    result[key] = { value: typeof fallback === 'number' ? Number(raw) : raw, source }
  }
  return result
}
