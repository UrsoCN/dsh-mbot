// Secret redaction shared across Host, CLI, and core transactions.
import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

const fileCache = new Map()
const registeredSecrets = new Set()

/** Register a dynamic runtime secret fingerprint (e.g., short-lived tokens). */
export function registerSecret(secret) {
  if (typeof secret === 'string' && secret.length >= 8) registeredSecrets.add(secret)
  return () => { registeredSecrets.delete(secret) }
}

async function readCachedFile(path) {
  let info
  try { info = await stat(path) } catch (error) {
    if (error.code === 'ENOENT') { fileCache.delete(path); return null }
    throw error
  }
  const hit = fileCache.get(path)
  if (hit && hit.ino === info.ino && hit.mtimeMs === info.mtimeMs && hit.size === info.size) return hit.content
  const content = await readFile(path, 'utf8')
  fileCache.set(path, { ino: info.ino, mtimeMs: info.mtimeMs, size: info.size, content })
  return content
}

function extractEnvSecrets(contents) {
  const found = []
  for (const line of contents.split('\n')) {
    const match = /^(?:export\s+)?[A-Z_]*(?:API_KEY|TOKEN|PASSWORD|SECRET|COOKIE|PRIVATE_KEY)=(.*)$/u.exec(line)
    if (match) found.push(match[1].replace(/^(['"])(.*)\1$/u, '$2'))
  }
  return found
}

const CREDENTIAL_YAML_SECRET_KEY = /^(?:access|refresh)$|(?:api[_-]?key|access[_-]?key|secret|token|password|cookie|private[_-]?key)/iu

function parseYamlScalar(raw) {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (trimmed.startsWith('"')) {
    let end = 1, escaped = false
    for (; end < trimmed.length; end++) {
      const ch = trimmed[end]
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') break
    }
    if (end < trimmed.length && trimmed[end] === '"') {
      const slice = trimmed.slice(0, end + 1)
      try { return JSON.parse(slice) } catch { return trimmed.slice(1, end) }
    }
    return trimmed.slice(1)
  }
  if (trimmed.startsWith("'")) {
    let out = ''
    for (let i = 1; i < trimmed.length; i++) {
      if (trimmed[i] === "'") {
        if (trimmed[i + 1] === "'") { out += "'"; i++ }
        else break
      } else out += trimmed[i]
    }
    return out
  }
  return trimmed.replace(/\s+#.*$/u, '').trim()
}

export function extractCredentialYamlSecrets(contents) {
  const found = []
  const lines = String(contents).split(/\r?\n/u)
  let section = null
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line.trim() || /^\s*#/u.test(line)) continue
    const indent = line.length - line.trimStart().length
    if (indent === 0) {
      const top = /^([A-Za-z0-9_-]+)\s*:(.*)$/u.exec(line)
      section = top && !top[2].replace(/\s+#.*$/u, '').trim() ? top[1] : null
      continue
    }
    if (section !== 'refs' && section !== 'records') continue
    const match = /^\s*([^:#\s][^:]*?)\s*:\s*(.*)$/u.exec(line)
    if (!match) continue
    const key = match[1].replace(/^(['"])(.*)\1$/u, '$2').trim()
    const rest = match[2]
    const shouldCapture = section === 'refs' || CREDENTIAL_YAML_SECRET_KEY.test(key)
    const block = /^([|>])([+-]?\d*|\d*[+-]?)(?:\s+#.*)?$/u.exec(rest.trim())
    if (block) {
      const style = block[1], chomp = block[2]
      const blockLines = []
      let blockIndent = null
      while (i + 1 < lines.length) {
        const next = lines[i + 1]
        if (!next.trim()) { blockLines.push(''); i++; continue }
        const nextIndent = next.length - next.trimStart().length
        if (nextIndent <= indent) break
        if (blockIndent === null) blockIndent = nextIndent
        blockLines.push(next.slice(Math.min(blockIndent, nextIndent)))
        i++
      }
      if (shouldCapture && blockLines.length) {
        while (blockLines.length && blockLines[blockLines.length - 1] === '') blockLines.pop()
        const joined = style === '>' ? blockLines.join(' ') : blockLines.join('\n')
        const value = chomp.includes('-') ? joined.replace(/\n+$/u, '') : joined
        if (value) found.push(value)
        for (const item of blockLines) if (item.trim()) found.push(item.trim())
      }
      continue
    }
    if (!shouldCapture || !rest.trim() || rest.trim().startsWith('#')) continue
    const value = parseYamlScalar(rest)
    if (value) found.push(value)
  }
  return found
}

async function redactor(workspace = '', extra = []) {
  const secrets = [
    ...extra,
    ...registeredSecrets,
    ...Object.entries(process.env).filter(([key]) => /(API_KEY|TOKEN|PASSWORD|SECRET|COOKIE|PRIVATE_KEY)$/u.test(key)).map(([, value]) => value),
  ]
  const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const files = [join(dshHome, '.env')]
  let target = workspace || process.env.MBOT_WS
  if (!target) {
    const config = await readCachedFile(join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'mbot', 'config'))
    if (config) {
      const match = /^MBOT_WS=(.*)$/mu.exec(config)
      target = match?.[1].replace(/^(['"])(.*)\1$/u, '$2')
    }
  }
  target ||= join(homedir(), '.mbot-ws')
  if (target === '~' || target.startsWith('~/')) target = join(homedir(), target.slice(2))
  files.push(join(target, '.env'))
  for (const file of files) {
    const contents = await readCachedFile(file)
    if (contents) secrets.push(...extractEnvSecrets(contents))
  }
  try {
    const credentialsYaml = await readCachedFile(join(dshHome, '.credentials.yaml'))
    if (credentialsYaml) secrets.push(...extractCredentialYamlSecrets(credentialsYaml))
  } catch {}
  return text => {
    for (const secret of secrets) if (secret?.length >= 8) text = text.split(secret).join('[REDACTED]')
    return text
      .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu, '[REDACTED_PRIVATE_KEY]')
      .replace(/sk-[A-Za-z0-9_-]{12,}/gu, '[REDACTED]')
      .replace(/(https?:\/\/)[^/@\s]+@/gu, '$1[REDACTED]@')
      .replace(/([?&](?:token|access_token|api_key|apikey|secret|key|auth)=)[^&\s#]+/giu, '$1[REDACTED]')
      .replace(/Bearer [A-Za-z0-9._~+/-]{8,}/gu, 'Bearer [REDACTED]')
  }
}

export async function redact(text, workspace = '') { return (await redactor(workspace))(text) }

export async function redactValue(value, workspace = '', extra = []) {
  const filter = await redactor(workspace, extra)
  const walk = input => {
    if (typeof input === 'string') return filter(input)
    if (Array.isArray(input)) {
      const next = input.map(walk)
      return next.some((item, index) => item !== input[index]) ? next : input
    }
    if (input && typeof input === 'object') {
      let changed = false
      const next = Object.entries(input).map(([key, val]) => {
        const name = filter(key), item = walk(val)
        changed ||= name !== key || item !== val
        return [name, item]
      })
      return changed ? Object.fromEntries(next) : input
    }
    return input
  }
  return walk(value)
}
