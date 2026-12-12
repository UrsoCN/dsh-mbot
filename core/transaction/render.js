// Pure Node replacement for lib/render.sh:
// Secret capture, deep JSON/string scrubbing, and audit meta.json + transcript.md rendering.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { extractCredentialYamlSecrets } from '../workspace/redact.js'

const SECRET_ENV_KEY = /(?:API_KEY|TOKEN|PASSWORD|SECRET)$/u
const ENV_LINE = /^(?:export\s+)?[A-Z_]*(?:API_KEY|TOKEN|PASSWORD|SECRET)=(.*)$/u

export function captureSecrets(workspace, env = process.env) {
  const raw = []
  for (const [key, value] of Object.entries(env)) {
    if (SECRET_ENV_KEY.test(key) && typeof value === 'string') raw.push(value)
  }
  const dshHome = env.DSH_HOME || join(homedir(), '.dsh')
  for (const file of [join(workspace, '.env'), join(dshHome, '.env')]) {
    if (!existsSync(file)) continue
    let text
    try { text = readFileSync(file, 'utf8') } catch { continue }
    for (const line of text.split(/\r?\n/u)) {
      const match = ENV_LINE.exec(line)
      if (!match) continue
      let value = match[1]
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1)
      }
      raw.push(value)
    }
  }
  const credentialsFile = join(dshHome, '.credentials.yaml')
  if (existsSync(credentialsFile)) {
    try { raw.push(...extractCredentialYamlSecrets(readFileSync(credentialsFile, 'utf8'))) } catch {}
  }
  return [...new Set(raw.filter(s => typeof s === 'string' && s.length >= 8))].sort()
}

export function scrubText(text, secrets = []) {
  let out = String(text)
  for (const s of secrets) {
    if (s && out.includes(s)) out = out.split(s).join('[REDACTED]')
  }
  return out
    .replace(/sk-[A-Za-z0-9_-]{12,}/gu, '[REDACTED]')
    .replace(/(https?:\/\/)[^/@\s]+@/gu, '$1[REDACTED]@')
    .replace(/Bearer [A-Za-z0-9._~+/-]{8,}/gu, 'Bearer [REDACTED]')
}

export function scrubValue(value, secrets = []) {
  if (typeof value === 'string') return scrubText(value, secrets)
  if (Array.isArray(value)) return value.map(item => scrubValue(item, secrets))
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      out[scrubText(k, secrets)] = scrubValue(v, secrets)
    }
    return out
  }
  return value
}

function indentBlock(value) {
  return '    ' + String(value).replace(/\n/gu, '\n    ')
}

export function parseRawEvents(rawText) {
  const events = []
  let offset = 0
  while (offset < rawText.length) {
    while (/[ \t\r\n]/u.test(rawText[offset] ?? '') && offset < rawText.length) offset++
    if (offset === rawText.length) break
    if (rawText[offset] !== '{') throw new Error('invalid event')
    const start = offset
    let depth = 0, quoted = false, escaped = false
    for (; offset < rawText.length; offset++) {
      const char = rawText[offset]
      if (quoted) {
        if (escaped) escaped = false
        else if (char === '\\') escaped = true
        else if (char === '"') quoted = false
      } else if (char === '"') quoted = true
      else if (char === '{' || char === '[') depth++
      else if (char === '}' || char === ']') {
        depth--
        if (depth === 0) { offset++; break }
      }
    }
    if (depth !== 0 || quoted) throw new Error('invalid event')
    const parsed = JSON.parse(rawText.slice(start, offset))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.type !== 'string') {
      throw new Error('invalid event')
    }
    events.push(parsed)
  }
  return events
}

export function collectRemembers(workspace, runId) {
  const inboxDir = join(workspace, 'inbox')
  if (!existsSync(inboxDir)) return ''
  const needle = `run: ${runId};`
  const matched = []
  for (const name of readdirSync(inboxDir).sort()) {
    if (!name.endsWith('.md')) continue
    const text = readFileSync(join(inboxDir, name), 'utf8')
    for (const line of text.split('\n')) {
      if (line.includes(needle)) matched.push(line)
    }
  }
  return matched.length ? matched.join('\n') + '\n' : ''
}

const SANDBOX_UNAVAILABLE_RE = /\bSANDBOX_UNAVAILABLE\b|sandbox mode\s+["']?[^"'\s]+["']?\s+is requested but no sandbox backend is usable|no sandbox backend is usable on this host/iu

export function detectSandboxDegradation(cleanEvents = [], diagnostics = '') {
  let calls = 0
  for (const event of cleanEvents) {
    if (!event || typeof event !== 'object') continue
    if (event.type === 'tool_result') {
      const text = typeof event.error === 'string' ? event.error
        : typeof event.result === 'string' ? event.result
          : JSON.stringify(event.error ?? event.result ?? '')
      if (SANDBOX_UNAVAILABLE_RE.test(text)) calls++
    } else if (event.type === 'error') {
      const code = typeof event.code === 'string' ? event.code : ''
      const msg = typeof event.message === 'string' ? event.message : ''
      if (SANDBOX_UNAVAILABLE_RE.test(`${code} ${msg}`)) calls++
    }
  }
  return {
    degraded: calls > 0 || SANDBOX_UNAVAILABLE_RE.test(String(diagnostics ?? '')),
    calls,
  }
}

export function renderAudit({
  workspace,
  scratch,
  runId,
  mode = 'run',
  bot,
  task = '',
  request,
  elapsed,
  rc,
  baseHead,
  observedHead,
  startedAt,
  secrets,
  grants = [],
  sandboxMode = '',
  recordViolation,
}) {
  let events = []
  try {
    const rawText = readFileSync(join(scratch, 'raw.jsonl'), 'utf8')
    events = parseRawEvents(rawText)
  } catch {
    events = []
    recordViolation?.(scratch, '.mbot/runs', 'invalid_json_stream')
  }
  writeFileSync(join(scratch, 'events.json'), JSON.stringify(events) + '\n', 'utf8')

  const cleanEvents = scrubValue(events, secrets)
  const cleanRequest = scrubText(request, secrets)
  const violationsText = existsSync(join(scratch, 'violations.jsonl')) ? readFileSync(join(scratch, 'violations.jsonl'), 'utf8') : ''
  const violations = scrubValue(
    violationsText.split('\n').filter(Boolean).map(line => JSON.parse(line)),
    secrets,
  )
  const remembers = scrubText(collectRemembers(workspace, runId), secrets)
  const stderrText = existsSync(join(scratch, 'stderr')) ? readFileSync(join(scratch, 'stderr'), 'utf8') : ''
  const diagnostics = scrubText(stderrText, secrets)

  const finals = cleanEvents.filter(e => e && typeof e === 'object' && e.type === 'final')
  const lastFinal = finals.length ? finals[finals.length - 1] : null
  const usages = cleanEvents
    .filter(e => e && typeof e === 'object' && e.type === 'status' && e.phase === 'step_end' && e.usage && typeof e.usage === 'object')
    .map(e => e.usage)
  const sumField = field => usages.reduce((sum, u) => sum + (typeof u[field] === 'number' ? u[field] : 0), 0)
  const lastEvent = cleanEvents.length ? cleanEvents[cleanEvents.length - 1] : null
  const success = rc === 0 && lastFinal?.reason?.kind === 'completed' && lastEvent?.type === 'final' && violations.length === 0
  const sandbox = detectSandboxDegradation(cleanEvents, diagnostics)

  const meta = {
    run_id: runId,
    mode,
    bot,
    task: task === '' ? null : task,
    started_at: startedAt,
    elapsed_ms: elapsed,
    dsh_exit_code: rc,
    base_head: baseHead,
    observed_head: observedHead,
    session_id: lastFinal?.sessionId ?? null,
    reason: lastFinal?.reason ?? null,
    success,
    summary: [...cleanRequest.split('\n')[0]].slice(0, 72).join(''),
    violations,
    grants,
    ...(sandboxMode ? { sandbox_mode: sandboxMode } : {}),
    ...(sandbox.degraded ? { sandbox_degraded: true, sandbox_degraded_calls: sandbox.calls } : {}),
    usage: {
      scope: 'top-level',
      input_tokens: sumField('inputTokens'),
      output_tokens: sumField('outputTokens'),
      cache_read_tokens: sumField('cacheReadTokens'),
      cache_write_tokens: sumField('cacheWriteTokens'),
      total_tokens: sumField('totalTokens'),
    },
  }

  const parts = [
    `# ${runId} (${bot})\n\n## Request\n\n${indentBlock(cleanRequest)}`,
    '\n## Tool calls\n',
  ]
  for (const event of cleanEvents) {
    if (!event || typeof event !== 'object') continue
    if (event.type === 'tool_call') {
      parts.push(`\n### ${String(event.tool ?? 'unknown')}\n\n${indentBlock(JSON.stringify(event.input))}`)
    } else if (event.type === 'tool_result') {
      parts.push(`\n${indentBlock(event.result ?? event.error ?? '')}`)
    }
  }
  parts.push(`\n## Final answer\n\n${indentBlock(lastFinal?.text ?? '(no final answer)')}`)
  parts.push(`\n## Remember candidates\n\n${indentBlock(remembers)}`)
  parts.push(`\n## Outcome\n\n${indentBlock(JSON.stringify(meta))}`)
  parts.push(`\n## Diagnostics\n\n${indentBlock(diagnostics)}`)
  const transcript = parts.join('\n') + '\n'

  writeFileSync(join(scratch, 'clean-events.json'), JSON.stringify(cleanEvents) + '\n', 'utf8')
  writeFileSync(join(scratch, 'meta.json'), JSON.stringify(meta, null, 2) + '\n', 'utf8')
  writeFileSync(join(scratch, 'transcript.md'), transcript, 'utf8')
  return { meta, transcript, cleanEvents, diagnostics }
}
