import { archiveJournalPath } from '../maintenance/archive.js'
// Pure Node managed-turn and recovery transaction engine.
// Replaces bin/mbot-turn, lib/turn.sh, and lib/turn-recovery.sh without DSH/Cordis dependencies.
import { createHash, randomBytes } from 'node:crypto'
import {
  appendFileSync, closeSync, copyFileSync, existsSync, fsyncSync, lstatSync,
  mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync,
  rmSync, statSync, writeFileSync, writeSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { formatLocalDate } from '../board/index.js'
import { safeRepoPathSync } from '../repo/index.js'
import { withRepoDescriptors } from '../repo/lock-context.js'
import { acquireFlock, withRepoLock } from '../repo/lock.js'
import { loadWorkspace, selectWorkspace, validateRole } from '../workspace/index.js'
import { lintWorkspace } from '../workspace/lint.js'
import { guardParent, lockInodeStamp, markPaused, recordViolation, repoGit, restorePath, runGuard, snapshotIgnoredFiles } from './guard.js'
import { readManagedOutcome } from './outcome.js'
import { currentBootId, processStart, validBootId } from './process.js'
import { captureSecrets, renderAudit, scrubValue } from './render.js'
import { atomicWriteSync, createDurableTurnDir, runIdPattern, syncDir, syncFile, validateTurnScratch } from './state.js'

const REQUIRED_SNAPSHOT_FILES = [
  'ledger.json', 'header.json', 'token.json', 'ignored.list', 'settings',
  'session-events.jsonl', 'violations.jsonl', 'stderr', 'grants.json', 'secrets.json',
]
const IGNORED_EXCLUDES = new Set(['.mbot/lock', '.mbot/botctl.lock', '.mbot/PAUSED'])
const SETTING_KEYS = [
  'MBOT_MEMORY_MAX_LINES', 'MBOT_MEMORY_MAX_CHARS', 'MBOT_SOUL_MAX_CHARS',
  'MBOT_WIKI_MAX_LINES', 'MBOT_BOARD_MAX_LINES', 'MBOT_TIMEOUT',
]
const SHA_HEX_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u
const ROLE_RE = /^[a-z][a-z0-9_-]{0,31}$/u
const TOKEN_RE = /^[a-f0-9]{64}$/u

function isSingleLineNonEmpty(value) {
  return typeof value === 'string' && value.length > 0 && !/[\0\r\n]/u.test(value)
}

function statDevInode(path) {
  const info = statSync(path)
  return `${info.dev}:${info.ino}`
}

function tryRealpath(path) {
  try { return realpathSync(path) } catch { return '' }
}

function tryStatDevInode(path) {
  try { return statDevInode(path) } catch { return '' }
}

function readJsonSync(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

function writeFilePrivateSync(targetPath, data) {
  const dir = dirname(targetPath)
  const temp = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 10)}.tmp`
  const fd = openSync(temp, 'wx', 0o600)
  try {
    writeSync(fd, data)
    fsyncSync(fd)
  } catch (error) {
    try { closeSync(fd) } catch {}
    try { rmSync(temp, { force: true }) } catch {}
    throw error
  }
  closeSync(fd)
  renameSync(temp, targetPath)
  try {
    const dirFd = openSync(dir, 'r')
    try { fsyncSync(dirFd) } catch {} finally { closeSync(dirFd) }
  } catch {}
}

export function readFailureCount(workspace) {
  const file = safeRepoPathSync(workspace, '.mbot/failures')
  let value = '0'
  if (existsSync(file)) {
    value = readFileSync(file, 'utf8').trimEnd()
  }
  if (!/^[0-9]{1,8}$/u.test(value)) throw new Error('invalid failure counter')
  return Number.parseInt(value, 10)
}

export function requireNoMaintenanceSync(workspace, env = process.env) {
  try { lstatSync(archiveJournalPath(workspace, env)); throw new Error('Transcript archive needs recovery before a turn') }
  catch (error) { if (error.code !== 'ENOENT') throw error }
  const file = safeRepoPathSync(workspace, '.mbot/runs/maintenance.json')
  try {
    lstatSync(file)
    throw new Error('Host maintenance is active or needs recovery; use /mbot recover')
  } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
}

export function requireNoTurnSync(workspace, env = process.env) {
  const file = safeRepoPathSync(workspace, '.mbot/runs/active-turn.json')
  try {
    lstatSync(file)
    throw new Error('managed turn is active or needs recovery; inspect active-turn.json')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  requireNoMaintenanceSync(workspace, env)
}

export function saveTurnSettings(scratch, config) {
  const lines = SETTING_KEYS.map(key => `${key}=${config[key]}`)
  writeFileSync(join(scratch, 'settings'), lines.join('\n') + '\n', { encoding: 'utf8', mode: 0o600 })
}

export function loadTurnSettings(scratch) {
  const raw = readFileSync(join(scratch, 'settings'), 'utf8')
  const limits = {}
  const lines = raw.split('\n')
  if (lines.at(-1) === '') lines.pop()
  for (const line of lines) {
    const eq = line.indexOf('=')
    if (eq <= 0) throw new Error('invalid saved turn settings')
    const key = line.slice(0, eq)
    const value = line.slice(eq + 1)
    if (!SETTING_KEYS.includes(key)) throw new Error('invalid saved turn settings')
    if (!/^[1-9][0-9]{0,8}$/u.test(value)) throw new Error('invalid saved turn limit')
    if (Object.hasOwn(limits, key)) throw new Error('duplicate saved turn limit')
    limits[key] = Number.parseInt(value, 10)
  }
  if (Object.keys(limits).length !== SETTING_KEYS.length) throw new Error('missing saved turn limit')
  return limits
}

async function writeLedgerPhase(workspace, scratch, phase) {
  guardParent(workspace, '.mbot/runs/active-turn.json')
  const target = safeRepoPathSync(workspace, '.mbot/runs/active-turn.json')
  let info = null
  try { info = lstatSync(target) } catch (error) { if (error.code !== 'ENOENT') throw error }
  if (info && (info.isSymbolicLink() || info.isDirectory())) {
    rmSync(target, { recursive: true, force: true })
  }
  const ledgerObj = readJsonSync(join(scratch, 'ledger.json'))
  await atomicWriteSync(target, JSON.stringify({ ...ledgerObj, phase }) + '\n', 0o600)
}

function writeLedgerPhaseSync(workspace, scratch, phase) {
  guardParent(workspace, '.mbot/runs/active-turn.json')
  const target = safeRepoPathSync(workspace, '.mbot/runs/active-turn.json')
  let info = null
  try { info = lstatSync(target) } catch (error) { if (error.code !== 'ENOENT') throw error }
  if (info && (info.isSymbolicLink() || info.isDirectory())) {
    rmSync(target, { recursive: true, force: true })
  }
  const ledgerObj = readJsonSync(join(scratch, 'ledger.json'))
  writeFilePrivateSync(target, JSON.stringify({ ...ledgerObj, phase }) + '\n')
}

export function validateBeginHeader(header) {
  if (!header || typeof header !== 'object' || Array.isArray(header)
    || header.kind !== 'begin' || header.schemaVersion !== 1
    || !isSingleLineNonEmpty(header.botId) || !isSingleLineNonEmpty(header.sessionId)
    || !Number.isSafeInteger(header.turn) || header.turn <= 0
    || typeof header.request !== 'string' || header.request.includes('\0')
    || !Array.isArray(header.requestIds) || !header.requestIds.every(isSingleLineNonEmpty)) {
    throw new Error('Invalid managed turn begin header')
  }
  const writerScope = header.writerScope ?? 'data-subprocesses'
  if (writerScope !== 'data-subprocesses' && writerScope !== 'agent-runtime') {
    throw new Error('Invalid managed turn writerScope')
  }
  if (header.compactionPolicyVersion !== undefined && header.compactionPolicyVersion !== null) {
    const validPolicy = writerScope === 'agent-runtime'
      && (header.compactionPolicyVersion === 1 || (header.compactionPolicyVersion === 2 && header.conversation != null))
    if (!validPolicy) throw new Error('Invalid managed turn compactionPolicyVersion')
  }
  const finalizationTimeoutMs = header.finalizationTimeoutMs ?? 30000
  if (!Number.isSafeInteger(finalizationTimeoutMs) || finalizationTimeoutMs <= 0 || finalizationTimeoutMs > 2147483647) {
    throw new Error('Invalid managed turn finalizationTimeoutMs')
  }
  return { writerScope, finalizationTimeoutMs }
}

/** Validate saved scratch structure before recovery reads or overwrites any private path. */
export function validateSnapshotIntegrity(scratch) {
  for (const name of REQUIRED_SNAPSHOT_FILES) {
    let info
    try { info = lstatSync(join(scratch, name)) } catch { throw new Error('Incomplete or unsafe turn snapshot') }
    if (!info.isFile() || info.isSymbolicLink()) throw new Error('Incomplete or unsafe turn snapshot')
  }
  let ignoredInfo
  try { ignoredInfo = lstatSync(join(scratch, 'ignored')) } catch { throw new Error('Unsafe ignored-file snapshot') }
  if (!ignoredInfo.isDirectory() || ignoredInfo.isSymbolicLink()) throw new Error('Unsafe ignored-file snapshot')

  const manifest = readFileSync(join(scratch, 'ignored.list'), 'utf8')
  if (manifest && !manifest.endsWith('\0')) throw new Error('Invalid ignored-file manifest')
  const paths = new Set(manifest.split('\0').filter(Boolean))
  for (const rel of paths) {
    const parts = rel.split('/')
    if (parts.some(part => !part || part === '.' || part === '..') || /[\r\n]/u.test(rel)) {
      throw new Error('Invalid ignored-file path')
    }
    if (IGNORED_EXCLUDES.has(rel)) continue
    let parent = join(scratch, 'ignored')
    for (const part of parts.slice(0, -1)) {
      parent = join(parent, part)
      let dirInfo
      try { dirInfo = lstatSync(parent) } catch { throw new Error('Unsafe ignored-file ancestor') }
      if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink()) throw new Error('Unsafe ignored-file ancestor')
    }
    let leafInfo
    try { leafInfo = lstatSync(join(scratch, 'ignored', rel)) } catch { throw new Error('Incomplete ignored-file snapshot') }
    if (!leafInfo.isFile() && !leafInfo.isSymbolicLink()) throw new Error('Incomplete ignored-file snapshot')
  }

  function walk(directory, relative = '') {
    for (const name of readdirSync(directory)) {
      const relPath = relative ? `${relative}/${name}` : name
      const file = join(directory, name)
      const info = lstatSync(file)
      if (info.isSymbolicLink()) {
        if (!relPath.startsWith('ignored/') || !paths.has(relPath.slice(8))) {
          throw new Error('Unsafe private snapshot link')
        }
      } else if (info.isDirectory()) {
        walk(file, relPath)
      } else if (!info.isFile()) {
        throw new Error('Unsafe private snapshot node')
      }
    }
  }
  walk(scratch)
}

export function eventsToRawJsonl(events, header, finish) {
  const lines = []
  for (const event of events) {
    if (event.type === 'tool/call') {
      let input = event.data?.arguments
      if (typeof input === 'string') {
        try { input = JSON.parse(input) } catch {}
      }
      lines.push(JSON.stringify({ type: 'tool_call', tool: event.data?.name, input }))
    } else if (event.type === 'tool/result') {
      const content = Array.isArray(event.data?.message?.content) ? event.data.message.content : []
      const result = content.filter(item => item && item.type === 'text').map(item => item.text).join('\n')
      lines.push(JSON.stringify({ type: 'tool_result', result }))
    } else if ((event.type === 'assistant/message' || event.type === 'plugin:mbot/compact-output') && event.data?.usage) {
      lines.push(JSON.stringify({ type: 'status', phase: 'step_end', usage: event.data.usage }))
    }
  }
  lines.push(JSON.stringify({ type: 'final', text: finish.text, reason: finish.reason, sessionId: header.sessionId }))
  return lines.join('\n') + '\n'
}

function createLineReader(stream) {
  let buffer = ''
  let ended = false
  let streamErr = null
  const queue = []
  let waiter = null

  const flushWaiter = () => {
    if (!waiter) return
    const current = waiter
    if (queue.length > 0) {
      waiter = null
      current.resolve({ value: queue.shift(), done: false })
    } else if (streamErr) {
      waiter = null
      current.reject(streamErr)
    } else if (ended) {
      waiter = null
      current.resolve({ value: undefined, done: true })
    }
  }

  const onData = chunk => {
    buffer += chunk
    for (;;) {
      const nl = buffer.indexOf('\n')
      if (nl === -1) break
      let line = buffer.slice(0, nl)
      if (line.endsWith('\r')) line = line.slice(0, -1)
      buffer = buffer.slice(nl + 1)
      queue.push(line)
    }
    flushWaiter()
  }
  const onEnd = () => {
    if (buffer.length > 0) {
      queue.push(buffer.endsWith('\r') ? buffer.slice(0, -1) : buffer)
      buffer = ''
    }
    ended = true
    flushWaiter()
  }
  const onError = error => {
    streamErr = error
    flushWaiter()
  }

  stream.setEncoding('utf8')
  stream.on('data', onData)
  stream.on('end', onEnd)
  stream.on('error', onError)

  return {
    close() {
      ended = true
      stream.removeListener?.('data', onData)
      stream.removeListener?.('end', onEnd)
      stream.removeListener?.('error', onError)
      stream.pause?.()
      stream.destroy?.()
      if (waiter) {
        const current = waiter
        waiter = null
        current.resolve({ value: undefined, done: true })
      }
    },
    nextLine(timeoutMs, signal) {
      if (queue.length > 0) return Promise.resolve({ value: queue.shift(), done: false })
      if (streamErr) return Promise.reject(streamErr)
      if (ended) return Promise.resolve({ value: undefined, done: true })
      if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('Aborted'))
      return new Promise((resolve, reject) => {
        let timer
        const onAbort = () => {
          cleanup()
          reject(signal.reason ?? new Error('Aborted'))
        }
        const cleanup = () => {
          if (timer) clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          if (waiter?.resolve === wrappedResolve) waiter = null
        }
        const wrappedResolve = res => { cleanup(); resolve(res) }
        const wrappedReject = err => { cleanup(); reject(err) }
        waiter = { resolve: wrappedResolve, reject: wrappedReject }
        if (timeoutMs > 0 && timeoutMs <= 2147483647) {
          timer = setTimeout(() => {
            cleanup()
            const err = new Error('Timed out waiting for turn input')
            err.code = 'ETIMEDOUT'
            reject(err)
          }, timeoutMs)
          timer.unref()
        }
        signal?.addEventListener('abort', onAbort, { once: true })
      })
    },
  }
}

function outcomeFailureEffect(turnOutcome) {
  if (turnOutcome === 'completed') return 'reset'
  if (turnOutcome === 'cancelled') return 'preserve'
  if (turnOutcome === 'failed') return 'increment'
  throw new Error('invalid managed outcome; retained for recovery')
}

function settleTurn(workspace, scratch, metaRel, ledgerSchemaVersion, baseFailures) {
  const metaFile = safeRepoPathSync(workspace, metaRel)
  const meta = readJsonSync(metaFile)
  const failed = meta.success ? 0 : 1
  let turnOutcome
  try {
    turnOutcome = readManagedOutcome(meta, ledgerSchemaVersion)
  } catch {
    throw new Error('invalid managed outcome; retained for recovery')
  }
  const failureCountEffect = outcomeFailureEffect(turnOutcome)
  let nextFailures = baseFailures
  if (failureCountEffect === 'reset') nextFailures = 0
  else if (failureCountEffect === 'increment') nextFailures = baseFailures + 1

  const failuresPath = safeRepoPathSync(workspace, '.mbot/failures')
  writeFileSync(failuresPath, `${nextFailures}\n`, 'utf8')
  if (nextFailures >= 3) {
    markPaused(workspace, 'Automatically paused after three failed managed turns.')
  }
  const activeLedger = safeRepoPathSync(workspace, '.mbot/runs/active-turn.json')
  rmSync(activeLedger, { force: true })
  return { failed, turnOutcome, failureCountEffect, failuresPath }
}

async function finalizeTurn({
  workspace,
  scratch,
  gitDir,
  gitInode,
  lockInode,
  baseHead,
  baseRef,
  runId,
  role,
  startedAt,
  startedMs,
  baseFailures,
  header,
  ledger,
  turnLedger,
  eventsFile,
  finishFile,
  boardMaxLines,
  recovering = false,
  runtimeRecoveryProof = '',
  hooks,
}) {
  if (ledger.schemaVersion === 3) {
    if (recovering) {
      await hooks.validateRecoveryProof(runtimeRecoveryProof, workspace)
    } else {
      await hooks.prepareActorFinalization(scratch, workspace)
    }
  }
  if (tryStatDevInode(gitDir) !== gitInode || tryRealpath(gitDir) !== gitDir) {
    throw new Error('Git directory replaced during managed turn')
  }

  const isDomain = [4, 5, 6].includes(ledger.schemaVersion)
  const domainGuard = isDomain
    ? rel => hooks.checkDomainGuard(scratch, workspace, rel, eventsFile)
    : null
  const { observedHead } = runGuard({
    workspace,
    scratch,
    baseHead,
    baseRef,
    gitDir,
    lockInode,
    boardMaxLines,
    mode: 'run',
    domainGuard,
  })

  let candidate = ''
  if ([5, 6].includes(ledger.schemaVersion)) {
    candidate = await hooks.domainCandidatePath(scratch, workspace)
    if (!hooks.checkDomainGuard(scratch, workspace, candidate, eventsFile)) {
      recordViolation(scratch, candidate, 'candidate_receipt_mismatch')
      restorePath(workspace, scratch, baseHead, candidate, { gitDir })
    }
  }

  await writeLedgerPhase(workspace, scratch, 'committing')

  const eventsRaw = readFileSync(eventsFile, 'utf8')
  const events = eventsRaw.trim() ? eventsRaw.trim().split('\n').map(line => JSON.parse(line)) : []
  const finish = readJsonSync(finishFile)
  const rawJsonl = eventsToRawJsonl(events, header, finish)
  writeFileSync(join(scratch, 'raw.jsonl'), rawJsonl, { encoding: 'utf8', mode: 0o600 })

  const rc = finish.reason?.kind === 'completed' ? 0 : 1
  const elapsed = Date.now() - startedMs
  // Re-read secrets.json here because actor delegation may have added actor tokens during the turn.
  const secrets = readJsonSync(join(scratch, 'secrets.json'))
  const grants = readJsonSync(join(scratch, 'grants.json'))

  const { meta } = renderAudit({
    workspace,
    scratch,
    runId,
    mode: 'run',
    bot: role,
    task: '',
    request: header.request,
    elapsed,
    rc,
    baseHead,
    observedHead,
    startedAt,
    secrets,
    grants,
    recordViolation,
  })

  const sealedMeta = await hooks.buildAndSealMeta({
    meta,
    header,
    turnLedger,
    events,
    finish,
    secrets,
    workspace,
    scratch,
    recovering,
    runtimeRecoveryProof,
  })

  try {
    readManagedOutcome(sealedMeta, ledger.schemaVersion)
  } catch {
    throw new Error('invalid managed outcome; retained for recovery')
  }

  writeFileSync(join(scratch, 'meta.json'), JSON.stringify(sealedMeta, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
  const managedLine = JSON.stringify({
    runtime: sealedMeta.runtime,
    outcome: sealedMeta.outcome,
    failure_count_effect: sealedMeta.failure_count_effect,
  })
  appendFileSync(join(scratch, 'transcript.md'), `\n## Managed turn\n\n    ${managedLine}\n`, 'utf8')

  const day = formatLocalDate()
  const transcriptRel = `transcripts/${day}/${runId}.md`
  const metaRel = `transcripts/${day}/${runId}.meta.json`
  safeRepoPathSync(workspace, transcriptRel)
  safeRepoPathSync(workspace, metaRel)
  mkdirSync(join(workspace, 'transcripts', day), { recursive: true })
  copyFileSync(join(scratch, 'transcript.md'), join(workspace, transcriptRel))
  copyFileSync(join(scratch, 'meta.json'), join(workspace, metaRel))
  copyFileSync(join(scratch, 'raw.jsonl'), join(workspace, '.mbot/runs', `${runId}.jsonl`))
  copyFileSync(eventsFile, join(workspace, '.mbot/runs', `${runId}.session.jsonl`))

  repoGit(workspace, ['add', '-A', '--', 'BOARD.md', 'tasks', 'inbox', transcriptRel, metaRel], { gitDir })
  if ([5, 6].includes(ledger.schemaVersion) && candidate && existsSync(join(workspace, candidate))) {
    repoGit(workspace, ['add', '--', candidate], { gitDir })
  }

  const summary = sealedMeta.summary ?? ''
  const commitMessage = `run(${role}): ${runId} ${summary}`
  const tree = repoGit(workspace, ['write-tree'], { gitDir }).trim()
  await atomicWriteSync(join(scratch, 'commit-intent.json'), JSON.stringify({
    tree,
    parent: baseHead,
    ref: baseRef,
    message: commitMessage,
    meta: metaRel,
    transcript: transcriptRel,
  }) + '\n', 0o600)

  for (const path of [join(scratch, 'meta.json'), join(scratch, 'transcript.md'), join(scratch, 'raw.jsonl'), eventsFile]) {
    await syncFile(path)
  }
  await syncDir(scratch)

  if (recovering && runtimeRecoveryProof) {
    await hooks.validateRecoveryProof(runtimeRecoveryProof, workspace)
  }

  try {
    repoGit(workspace, ['commit', '-q', '-m', commitMessage], { gitDir })
  } catch (error) {
    throw new Error('managed turn commit failed; preserved for recovery', { cause: error })
  }

  const head = repoGit(workspace, ['rev-parse', 'HEAD'], { gitDir }).trim()
  await writeLedgerPhase(workspace, scratch, 'committed')

  if (recovering && runtimeRecoveryProof) {
    await hooks.validateRecoveryProof(runtimeRecoveryProof, workspace)
  }

  const settled = settleTurn(workspace, scratch, metaRel, ledger.schemaVersion, baseFailures)
  await syncFile(settled.failuresPath)
  await syncDir(join(workspace, '.mbot/runs'))

  return {
    kind: recovering ? 'recovered' : 'finished',
    runId,
    head,
    meta: metaRel,
    transcript: transcriptRel,
    success: settled.failed === 0,
    outcome: settled.turnOutcome,
    failureCountEffect: settled.failureCountEffect,
    ...(recovering ? { needed: true, alreadyCommitted: false } : {}),
  }
}

export async function runManagedTurn({
  cliWorkspace,
  role,
  frameworkRoot,
  env = process.env,
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
  hooks,
}) {
  if (Object.hasOwn(env, 'MBOT_RUN_ID') && env.MBOT_RUN_ID !== undefined) {
    throw new Error('nested managed turn is forbidden')
  }
  const { workspace, config } = loadWorkspace({ cliWorkspace, frameworkRoot, env })
  validateRole(workspace, role)
  if (role === 'human') throw new Error('managed turn requires a Bot role')

  const abortController = new AbortController()
  let signalCode = 0
  const onSignal = sig => {
    signalCode = sig === 'SIGINT' ? 130 : 143
    abortController.abort(new Error(`Signal ${sig}`))
  }
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)
  process.on('SIGHUP', onSignal)

  const lockPath = safeRepoPathSync(workspace, '.mbot/lock')
  const dataLock = await acquireFlock([lockPath], { nonBlocking: false, cwd: workspace, signal: abortController.signal })
  let scratch = ''
  let open = false
  let settled = false
  let ledger = null
  let lineReader = null

  try {
    return await withRepoDescriptors(workspace, dataLock.descriptors, async () => {
      requireNoTurnSync(workspace, env)
      if (existsSync(safeRepoPathSync(workspace, '.mbot/PAUSED'))) {
        throw new Error('workspace is PAUSED')
      }
      const gitDir = realpathSync(repoGit(workspace, ['rev-parse', '--absolute-git-dir']).trim())
      const gitInode = statDevInode(gitDir)
      if (repoGit(workspace, ['status', '--porcelain'], { gitDir }).trim() !== '') {
        throw new Error('workspace must be clean before managed turn')
      }
      const lint = lintWorkspace(workspace, config)
      if (!lint.ok) throw new Error(lint.errors.join('\n'))

      const baseHead = repoGit(workspace, ['rev-parse', 'HEAD'], { gitDir }).trim()
      let baseRef = ''
      try { baseRef = repoGit(workspace, ['symbolic-ref', '-q', 'HEAD'], { gitDir }).trim() } catch {}

      const now = new Date()
      const stamp = now.toISOString().replace(/[-:]/gu, '').replace(/\.\d{3}Z$/u, 'Z')
      const runId = `${stamp}-turn-${randomBytes(8).toString('hex')}`
      const bootId = await currentBootId()
      const createdDir = await createDurableTurnDir(workspace, runId, env)
      scratch = createdDir.dir

      lineReader = createLineReader(stdin)
      const headerLine = await lineReader.nextLine(config.MBOT_TIMEOUT * 1000, abortController.signal)
      if (headerLine.done) throw new Error('missing managed turn header')

      writeFileSync(join(scratch, 'header.json'), headerLine.value, { encoding: 'utf8', mode: 0o600 })
      const header = JSON.parse(headerLine.value)
      const { writerScope, finalizationTimeoutMs } = validateBeginHeader(header)

      if (Object.hasOwn(header, 'conversation') || [3, 4, 5].includes(header.runtimeOwnership?.schemaVersion)) {
        await hooks.validateDomainHeader(header)
      }
      const isDomainTurn = Object.hasOwn(header, 'conversation')
      let contextHash = ''
      if (isDomainTurn) {
        const domainSnap = await hooks.buildDomainSnapshot(header, workspace, baseHead, role, config)
        const snapJson = JSON.stringify(domainSnap) + '\n'
        writeFileSync(join(scratch, 'context.json'), snapJson, { encoding: 'utf8', mode: 0o600 })
        contextHash = createHash('sha256').update(snapJson).digest('hex')
      }

      const transportTimeoutMs = config.MBOT_TIMEOUT * 1000 + Math.ceil((finalizationTimeoutMs + 999) / 1000) * 1000
      mkdirSync(safeRepoPathSync(workspace, '.mbot/runs'), { recursive: true })

      let permitToken = ''
      let startedAt = ''
      let startedMs = 0
      let baseFailures = 0
      let lockInode = ''

      await withRepoLock(workspace, { kind: 'tool', nonBlocking: false, signal: abortController.signal }, async () => {
        permitToken = randomBytes(32).toString('hex')
        writeFileSync(join(scratch, 'token.json'), JSON.stringify(permitToken) + '\n', { encoding: 'utf8', mode: 0o600 })
        startedAt = new Date().toISOString().replace(/\.\d{3}Z$/u, 'Z')
        startedMs = Date.now()
        baseFailures = readFailureCount(workspace)
        const pidStart = await processStart(process.pid)
        lockInode = lockInodeStamp(workspace)

        const schemaVersion = header.conversation != null
          ? (header.runtimeOwnership?.schemaVersion === 5 ? 6 : header.runtimeOwnership?.schemaVersion === 4 ? 5 : 4)
          : (header.runtimeOwnership?.schemaVersion === 2 ? 3 : 2)

        ledger = {
          schemaVersion,
          phase: 'active',
          runId,
          token: permitToken,
          botId: header.botId,
          sessionId: header.sessionId,
          turn: header.turn,
          role,
          writerScope,
          baseHead,
          baseRef,
          gitDir,
          gitInode,
          lockInodes: lockInode,
          scratch,
          scratchFormatVersion: 1,
          bootId,
          workspace,
          pid: process.pid,
          pidStart,
          expiresAt: startedMs + config.MBOT_TIMEOUT * 1000,
          startedAt,
          startedMs,
          baseFailures,
          ownerPid: Number(env.MBOT_OWNER_PID || 0),
          ownerStart: env.MBOT_OWNER_START || '',
          ...(header.runtimeOwnership == null ? {} : { runtimeOwnership: header.runtimeOwnership }),
          ...(header.compactionPolicyVersion == null ? {} : { compactionPolicyVersion: header.compactionPolicyVersion }),
          ...(header.conversation == null ? {} : { conversation: header.conversation, contextHash }),
          ...(header.runtimeOwnership?.schemaVersion === 2 ? { actors: [] } : {}),
        }
        writeFileSync(join(scratch, 'ledger.json'), JSON.stringify(ledger) + '\n', { encoding: 'utf8', mode: 0o600 })
        writeFileSync(join(scratch, 'violations.jsonl'), '', { encoding: 'utf8', mode: 0o600 })
        writeFileSync(join(scratch, 'session-events.jsonl'), '', { encoding: 'utf8', mode: 0o600 })
        writeFileSync(join(scratch, 'stderr'), '', { encoding: 'utf8', mode: 0o600 })
        writeFileSync(join(scratch, 'grants.json'), '[]\n', { encoding: 'utf8', mode: 0o600 })

        const secrets = captureSecrets(workspace, { ...env, MBOT_PERMIT_TOKEN: permitToken })
        writeFileSync(join(scratch, 'secrets.json'), JSON.stringify(secrets) + '\n', { encoding: 'utf8', mode: 0o600 })
        snapshotIgnoredFiles(workspace, scratch, { gitDir })
        saveTurnSettings(scratch, config)

        for (const name of [
          'header.json', 'token.json', 'ledger.json', 'ignored.list', 'settings',
          'secrets.json', 'grants.json', 'session-events.jsonl', 'violations.jsonl', 'stderr',
        ]) {
          await syncFile(join(scratch, name))
        }
        await syncDir(scratch)
        if (isDomainTurn) await syncFile(join(scratch, 'context.json'))

        await writeLedgerPhase(workspace, scratch, 'active')
        open = true

        const ignoredRunsDir = join(scratch, 'ignored/.mbot/runs')
        mkdirSync(ignoredRunsDir, { recursive: true })
        copyFileSync(safeRepoPathSync(workspace, '.mbot/runs/active-turn.json'), join(ignoredRunsDir, 'active-turn.json'))
        const ignoredListPath = join(scratch, 'ignored.list')
        const ignoredList = readFileSync(ignoredListPath, 'utf8')
        if (!ignoredList.split('\0').includes('.mbot/runs/active-turn.json')) {
          appendFileSync(ignoredListPath, '.mbot/runs/active-turn.json\0', 'utf8')
        }
        await syncFile(join(ignoredRunsDir, 'active-turn.json'))
        await syncFile(ignoredListPath)
        await syncDir(ignoredRunsDir)
        await syncDir(scratch)

        let contextSnap
        if (isDomainTurn) {
          contextSnap = readJsonSync(join(scratch, 'context.json'))
        } else {
          const readBlob = rel => repoGit(workspace, ['show', `${baseHead}:${rel}`], { gitDir })
          const rawContext = {
            head: baseHead,
            role,
            workspace,
            protocol: readBlob('AGENTS.md'),
            memory: readBlob('MEMORY.md'),
            board: readBlob('BOARD.md'),
            soul: readBlob(`bots/${role}/SOUL.md`),
            roleMemory: readBlob(`bots/${role}/MEMORY.md`),
          }
          contextSnap = scrubValue(rawContext, secrets)
          contextSnap.knowledge = await hooks.readKnowledge(workspace, baseHead, role)
          writeFileSync(join(scratch, 'context.json'), JSON.stringify(contextSnap) + '\n', { encoding: 'utf8', mode: 0o600 })
        }

        const readyFrame = {
          kind: 'ready',
          journalSchemaVersion: ledger.schemaVersion,
          runId: ledger.runId,
          token: ledger.token,
          expiresAt: ledger.expiresAt,
          snapshot: contextSnap,
          ...(ledger.compactionPolicyVersion == null ? {} : { compactionPolicyVersion: ledger.compactionPolicyVersion }),
        }
        stdout.write(JSON.stringify(readyFrame) + '\n')
      })

      for (;;) {
        const frameLine = await lineReader.nextLine(transportTimeoutMs, abortController.signal)
        if (frameLine.done) break
        writeFileSync(join(scratch, 'frame.json'), frameLine.value, { encoding: 'utf8', mode: 0o600 })
        const frame = JSON.parse(frameLine.value)
        const kind = frame?.kind
        if (typeof kind !== 'string' || !kind) throw new Error('unknown managed turn frame')

        if (kind === 'event') {
          if (!frame.event || typeof frame.event !== 'object' || Array.isArray(frame.event) || typeof frame.event.type !== 'string') {
            throw new Error('invalid managed turn event frame')
          }
          appendFileSync(join(scratch, 'session-events.jsonl'), JSON.stringify(frame.event) + '\n', 'utf8')
          continue
        }

        if (kind === 'delegate' || kind === 'revoke' || kind === 'actor-event' || kind === 'actor-seal') {
          await withRepoLock(workspace, { kind: 'tool', nonBlocking: false, signal: abortController.signal }, async () => {
            const reply = await hooks.handleActorFrame(scratch, workspace, frameLine.value)
            stdout.write(reply.endsWith('\n') ? reply : reply + '\n')
          })
          continue
        }

        if (kind !== 'finish') throw new Error('unknown managed turn frame')
        if (frame.token !== permitToken || typeof frame.reason?.kind !== 'string' || typeof frame.text !== 'string') {
          throw new Error('invalid managed turn finish frame')
        }
        await atomicWriteSync(join(scratch, 'finish.json'), frameLine.value, 0o600)

        const result = await withRepoLock(workspace, { kind: 'tool', nonBlocking: false }, async () => {
          // Re-read current ledger from scratch in case actor delegation mutated actors[].
          const currentLedger = readJsonSync(join(scratch, 'ledger.json'))
          return finalizeTurn({
            workspace,
            scratch,
            gitDir,
            gitInode,
            lockInode,
            baseHead,
            baseRef,
            runId,
            role,
            startedAt,
            startedMs,
            baseFailures,
            header,
            ledger: currentLedger,
            turnLedger: currentLedger,
            eventsFile: join(scratch, 'session-events.jsonl'),
            finishFile: join(scratch, 'finish.json'),
            boardMaxLines: config.MBOT_BOARD_MAX_LINES,
            recovering: false,
            hooks,
          })
        })
        settled = true
        stdout.write(JSON.stringify(result) + '\n')
        return { exitCode: 0 }
      }

      throw new Error('managed turn disconnected or timed out; no completion was received')
    })
  } catch (error) {
    if (open && !settled && ledger) {
      try { markPaused(workspace, 'Managed turn interrupted; inspect active-turn.json and surviving work before recovery.') } catch {}
      try { writeLedgerPhaseSync(workspace, scratch, 'abandoned') } catch {}
      stderr.write(`mbot: managed turn abandoned; recovery evidence: ${scratch}\n`)
    }
    if (signalCode) {
      return { exitCode: signalCode }
    }
    throw error
  } finally {
    process.removeListener('SIGINT', onSignal)
    process.removeListener('SIGTERM', onSignal)
    process.removeListener('SIGHUP', onSignal)
    if ((!open || settled) && scratch) {
      try { rmSync(scratch, { recursive: true, force: true }) } catch {}
    }
    try {
      if (lineReader) lineReader.close()
      else {
        stdin.pause?.()
        stdin.destroy?.()
      }
    } catch {}
    await dataLock.release()
  }
}

async function validateSavedCommit({
  workspace,
  scratch,
  gitDir,
  ledger,
  header,
  scope,
  runtimeRecoveryProof,
  hooks,
}) {
  const { runId, baseHead, baseRef } = ledger
  const intentPath = join(scratch, 'commit-intent.json')
  const intentExists = existsSync(intentPath)
  const head = repoGit(workspace, ['rev-parse', 'HEAD'], { gitDir }).trim()

  if (ledger.phase === 'committed' && (!intentExists || head === baseHead)) {
    throw new Error('committed turn HEAD or commit intent changed; review manually')
  }
  if (!intentExists || head === baseHead) {
    return { commit: '', meta: '' }
  }

  let intent
  try { intent = readJsonSync(intentPath) } catch { throw new Error('invalid saved commit intent') }
  const metaPattern = new RegExp(`^transcripts/[0-9]{4}-[0-9]{2}-[0-9]{2}/${runId}\\.meta\\.json$`, 'u')
  if (!intent || intent.parent !== baseHead || intent.ref !== baseRef
    || !SHA_HEX_RE.test(intent.tree ?? '') || !metaPattern.test(intent.meta ?? '')
    || intent.transcript !== intent.meta.replace(/\.meta\.json$/u, '.md')
    || typeof intent.message !== 'string') {
    throw new Error('invalid saved commit intent')
  }

  const parents = repoGit(workspace, ['show', '-s', '--format=%P', 'HEAD'], { gitDir }).trim()
  const tree = repoGit(workspace, ['rev-parse', 'HEAD^{tree}'], { gitDir }).trim()
  const message = repoGit(workspace, ['show', '-s', '--format=%B', 'HEAD'], { gitDir }).replace(/\n+$/u, '')
  let observedRef = ''
  try { observedRef = repoGit(workspace, ['symbolic-ref', '-q', 'HEAD'], { gitDir }).trim() } catch {}
  const porcelain = repoGit(workspace, ['status', '--porcelain'], { gitDir })

  if (parents !== baseHead || tree !== intent.tree || message !== intent.message || observedRef !== baseRef || porcelain !== '') {
    throw new Error('HEAD does not match the saved turn commit; review manually')
  }

  safeRepoPathSync(workspace, intent.meta)
  const committedMeta = JSON.parse(repoGit(workspace, ['show', `${head}:${intent.meta}`], { gitDir }))
  if (committedMeta.run_id !== runId || committedMeta.base_head !== baseHead
    || typeof committedMeta.success !== 'boolean' || committedMeta.runtime?.kind !== 'managed-turn'
    || committedMeta.runtime?.bot_id !== header.botId || committedMeta.runtime?.session_id !== header.sessionId
    || committedMeta.runtime?.turn !== header.turn) {
    throw new Error('committed turn metadata does not match saved identity')
  }
  if (scope === 'agent-runtime') {
    await hooks.auditExistingCommit(runtimeRecoveryProof, workspace, head)
  }
  return { commit: head, meta: intent.meta }
}

function cleanupRetryArtifacts(workspace, scratch, gitDir, runId, baseHead, baseRef) {
  const intentPath = join(scratch, 'commit-intent.json')
  if (!existsSync(intentPath)) return
  let intent
  try { intent = readJsonSync(intentPath) } catch { throw new Error('invalid saved commit intent; preserve recovery evidence') }
  const metaPattern = new RegExp(`^transcripts/[0-9]{4}-[0-9]{2}-[0-9]{2}/${runId}\\.meta\\.json$`, 'u')
  if (!intent || intent.parent !== baseHead || intent.ref !== baseRef
    || !SHA_HEX_RE.test(intent.tree ?? '') || !metaPattern.test(intent.meta ?? '')
    || intent.transcript !== intent.meta.replace(/\.meta\.json$/u, '.md')
    || typeof intent.message !== 'string') {
    throw new Error('invalid saved commit intent; preserve recovery evidence')
  }
  const pairs = [
    [intent.meta, 'meta.json'],
    [intent.transcript, 'transcript.md'],
    [`.mbot/runs/${runId}.jsonl`, 'raw.jsonl'],
    [`.mbot/runs/${runId}.session.jsonl`, 'session-events.jsonl'],
  ]
  for (const [rel, source] of pairs) {
    safeRepoPathSync(workspace, rel)
    const livePath = join(workspace, rel)
    const srcPath = join(scratch, source)
    let liveInfo = null
    let srcInfo = null
    try { liveInfo = lstatSync(livePath) } catch {}
    try { srcInfo = lstatSync(srcPath) } catch {}
    if (liveInfo && liveInfo.isFile() && !liveInfo.isSymbolicLink()
      && srcInfo && srcInfo.isFile() && !srcInfo.isSymbolicLink()) {
      let inBase = false
      try { repoGit(workspace, ['cat-file', '-e', `${baseHead}:${rel}`], { gitDir }); inBase = true } catch {}
      if (!inBase && readFileSync(livePath).equals(readFileSync(srcPath))) {
        rmSync(livePath, { force: true })
      }
    }
  }
}

export async function recoverManagedTurn({
  cliWorkspace,
  frameworkRoot,
  env = process.env,
  stdout = process.stdout,
  hooks,
}) {
  const workspace = selectWorkspace({ cliWorkspace, frameworkRoot, env })
  const lockPath = safeRepoPathSync(workspace, '.mbot/lock')
  const dataLock = await acquireFlock([lockPath], {
    nonBlocking: true,
    cwd: workspace,
    busyMessage: 'turn writer is active; cannot recover it',
  })

  try {
    return await withRepoDescriptors(workspace, dataLock.descriptors, async () => {
      const ledgerPath = safeRepoPathSync(workspace, '.mbot/runs/active-turn.json')
      let ledgerStat = null
      try { ledgerStat = lstatSync(ledgerPath) } catch (error) { if (error.code !== 'ENOENT') throw error }
      if (!ledgerStat) {
        stdout.write('{"kind":"recovered","needed":false}\n')
        return { exitCode: 0 }
      }
      if (!ledgerStat.isFile() || ledgerStat.isSymbolicLink()) {
        throw new Error('invalid turn journal')
      }

      const ledger = readJsonSync(ledgerPath)
      const scope = typeof ledger?.writerScope === 'string' ? ledger.writerScope : ''
      const runtimeRecoveryProof = env.MBOT_RUNTIME_RECOVERY_PROOF || ''
      if (scope === 'agent-runtime' && !runtimeRecoveryProof) {
        throw new Error('Agent Runtime recovery needs the live Host and native Session/tool coordination; use /mbot recover or botctl recover')
      }

      const validVersion = ledger?.schemaVersion === 1 || ledger?.schemaVersion === 2
        || ([3, 4, 5, 6].includes(ledger?.schemaVersion) && ledger?.writerScope === 'agent-runtime')
      const validJournal = Boolean(
        validVersion
        && ledger.workspace === workspace
        && (ledger.writerScope === 'data-subprocesses' || ledger.writerScope === 'agent-runtime')
        && typeof ledger.runId === 'string' && runIdPattern.test(ledger.runId)
        && typeof ledger.token === 'string' && TOKEN_RE.test(ledger.token)
        && isSingleLineNonEmpty(ledger.scratch)
        && (ledger.scratchFormatVersion === undefined || ledger.scratchFormatVersion === 1)
        && (ledger.bootId === undefined || validBootId(ledger.bootId))
        && Number.isSafeInteger(ledger.pid) && ledger.pid > 0
        && typeof ledger.pidStart === 'string' && /^[0-9]+$/u.test(ledger.pidStart)
        && Number.isSafeInteger(ledger.ownerPid) && ledger.ownerPid >= 0
        && typeof ledger.ownerStart === 'string' && (ledger.ownerPid === 0 || /^[0-9]+$/u.test(ledger.ownerStart))
        && typeof ledger.role === 'string' && ledger.role !== 'human' && ROLE_RE.test(ledger.role)
        && typeof ledger.baseHead === 'string' && SHA_HEX_RE.test(ledger.baseHead)
        && typeof ledger.baseRef === 'string'
        && typeof ledger.startedAt === 'string'
        && typeof ledger.startedMs === 'number' && ledger.startedMs > 0
        && typeof ledger.baseFailures === 'number' && ledger.baseFailures >= 0
        && ['active', 'abandoned', 'committing', 'committed'].includes(ledger.phase),
      )
      if (!validJournal) throw new Error('invalid or incomplete turn journal; review manually')

      try {
        await validateTurnScratch(ledger, env)
      } catch {
        throw new Error('private turn snapshot is missing or unsafe; review manually')
      }
      const scratch = ledger.scratch
      let scratchInfo
      try { scratchInfo = lstatSync(scratch) } catch { throw new Error('private turn snapshot is missing or unsafe; review manually') }
      if (!scratchInfo.isDirectory() || scratchInfo.isSymbolicLink()
        || scratchInfo.uid !== process.getuid() || (scratchInfo.mode & 0o777) !== 0o700) {
        throw new Error('private turn snapshot is missing or unsafe; review manually')
      }

      validateSnapshotIntegrity(scratch)

      const savedLedger = readJsonSync(join(scratch, 'ledger.json'))
      const { phase: _p1, ...ledgerIdentity } = ledger
      const { phase: _p2, ...savedIdentity } = savedLedger
      if (!isDeepStrictEqual(ledgerIdentity, savedIdentity)) {
        throw new Error('turn journal does not match its private snapshot')
      }

      const header = readJsonSync(join(scratch, 'header.json'))
      const savedToken = readJsonSync(join(scratch, 'token.json'))
      if (header?.schemaVersion !== 1 || header?.kind !== 'begin'
        || header.botId !== savedLedger.botId || header.sessionId !== savedLedger.sessionId
        || header.turn !== savedLedger.turn
        || typeof header.request !== 'string' || header.request.includes('\0')
        || !Array.isArray(header.requestIds) || !header.requestIds.every(isSingleLineNonEmpty)
        || savedToken !== savedLedger.token) {
        throw new Error('turn inputs do not match their private identity')
      }

      await hooks.checkWriters(ledgerPath, env.MBOT_RECOVERY_OWNER || '0', env.MBOT_RECOVERY_START || '', runtimeRecoveryProof)

      const gitDir = ledger.gitDir
      const gitInode = ledger.gitInode
      let resolvedGitDir = ''
      try {
        resolvedGitDir = tryRealpath(repoGit(workspace, ['rev-parse', '--absolute-git-dir']).trim())
      } catch {}
      if (resolvedGitDir !== gitDir) throw new Error('workspace Git binding changed; review manually')
      if (tryRealpath(gitDir) !== gitDir || tryStatDevInode(gitDir) !== gitInode) {
        throw new Error('turn Git identity changed; review manually')
      }
      const lockInode = ledger.lockInodes
      if (lockInodeStamp(workspace) !== lockInode) {
        throw new Error('turn lock identity changed; review manually')
      }

      return await withRepoLock(workspace, {
        kind: 'tool',
        nonBlocking: true,
        busyMessage: 'a data operation is still active; retry after it settles',
      }, async () => {
        const limits = loadTurnSettings(scratch)

        if (env.MBOT_RECOVERY_CHECK === '1') {
          const saved = await validateSavedCommit({
            workspace, scratch, gitDir, ledger, header, scope, runtimeRecoveryProof, hooks,
          })
          if (saved.meta) {
            const metaObj = readJsonSync(safeRepoPathSync(workspace, saved.meta))
            try { readManagedOutcome(metaObj, ledger.schemaVersion) } catch {
              throw new Error('invalid managed outcome; retained for recovery')
            }
          }
          stdout.write(JSON.stringify({ kind: 'recovery-check', ready: true, runId: ledger.runId, writerScope: scope }) + '\n')
          return { exitCode: 0 }
        }

        if (ledger.phase === 'active') {
          await writeLedgerPhase(workspace, scratch, 'abandoned')
        }
        markPaused(workspace, 'Recovered managed turn; review status and audit before explicit resume.')

        let settled = false
        try {
          const saved = await validateSavedCommit({
            workspace, scratch, gitDir, ledger, header, scope, runtimeRecoveryProof, hooks,
          })
          if (saved.commit) {
            const result = settleTurn(workspace, scratch, saved.meta, ledger.schemaVersion, ledger.baseFailures)
            settled = true
            rmSync(scratch, { recursive: true, force: true })
            stdout.write(JSON.stringify({
              kind: 'recovered',
              needed: true,
              alreadyCommitted: true,
              runId: ledger.runId,
              head: saved.commit,
              meta: saved.meta,
              success: result.failed === 0,
              outcome: result.turnOutcome,
              failureCountEffect: result.failureCountEffect,
            }) + '\n')
            return { exitCode: 0 }
          }

          for (const rel of ['ignored', 'ignored/.mbot', 'ignored/.mbot/runs']) {
            const info = lstatSync(join(scratch, rel))
            if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('unsafe ignored-file snapshot')
          }
          const ignoredLedger = join(scratch, 'ignored/.mbot/runs/active-turn.json')
          let ignoredInfo = null
          try { ignoredInfo = lstatSync(ignoredLedger) } catch (error) { if (error.code !== 'ENOENT') throw error }
          if (ignoredInfo?.isSymbolicLink()) throw new Error('unsafe journal snapshot')
          copyFileSync(ledgerPath, ignoredLedger)

          let eventsFile = join(scratch, 'session-events.jsonl')
          let finishFile = join(scratch, 'finish.json')
          let turnLedger = savedLedger

          if (scope === 'agent-runtime') {
            await hooks.materializeRuntimeRecovery(runtimeRecoveryProof, workspace)
            eventsFile = join(scratch, 'runtime-recovery.events.jsonl')
            finishFile = join(scratch, 'runtime-recovery.finish.json')
            if (ledger.schemaVersion === 3) {
              turnLedger = readJsonSync(join(scratch, 'runtime-recovery.ledger.json'))
            }
          } else if (!existsSync(finishFile)) {
            writeFileSync(finishFile, JSON.stringify({
              kind: 'finish',
              token: savedLedger.token,
              reason: { kind: 'aborted', message: 'Recovered interrupted turn' },
              text: '',
            }) + '\n', { encoding: 'utf8', mode: 0o600 })
          }

          let finishObj
          try { finishObj = readJsonSync(finishFile) } catch { throw new Error('invalid saved turn completion; review and retry recovery') }
          if (finishObj?.token !== savedLedger.token || typeof finishObj?.reason?.kind !== 'string' || typeof finishObj?.text !== 'string') {
            throw new Error('invalid saved turn completion; review and retry recovery')
          }

          cleanupRetryArtifacts(workspace, scratch, gitDir, ledger.runId, ledger.baseHead, ledger.baseRef)

          const result = await finalizeTurn({
            workspace,
            scratch,
            gitDir,
            gitInode,
            lockInode,
            baseHead: ledger.baseHead,
            baseRef: ledger.baseRef,
            runId: ledger.runId,
            role: ledger.role,
            startedAt: ledger.startedAt,
            startedMs: ledger.startedMs,
            baseFailures: ledger.baseFailures,
            header,
            ledger,
            turnLedger,
            eventsFile,
            finishFile,
            boardMaxLines: limits.MBOT_BOARD_MAX_LINES,
            recovering: true,
            runtimeRecoveryProof,
            hooks,
          })
          settled = true
          rmSync(scratch, { recursive: true, force: true })
          stdout.write(JSON.stringify(result) + '\n')
          return { exitCode: 0 }
        } catch (error) {
          if (!settled) {
            try { markPaused(workspace, 'Turn recovery interrupted; review and retry recovery.') } catch {}
          }
          throw error
        }
      })
    })
  } finally {
    await dataLock.release()
  }
}
