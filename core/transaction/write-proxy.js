// Host-owned single-writer proxy prototype for managed turns:
// - Revocable in-memory leases bound to (hostGeneration, workspace, runId, token)
// - Serialized per-workspace write queue with deterministic idempotency by requestId
// - Immediate rejection of new requests on revoke/close while draining already-accepted writes
// - Private Unix socket transport separate from owner mailbox IPC (no parent turn FIFO reentry)
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createConnection, createServer } from 'node:net'
import { chmod, lstat, mkdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { addBoardTask, appendRememberCandidate, appendTaskResult, setBoardTask, showBoard, showTask } from '../board/index.js'
import { loadWorkspace, renderBootContext } from '../workspace/index.js'
import { lintWorkspace } from '../workspace/lint.js'
import { redact, redactValue } from '../workspace/redact.js'

export const proxyProtocolVersion = 1
const MAX_FRAME_BYTES = 1024 * 1024

function hashRequest(command, args, input) {
  return createHash('sha256').update(JSON.stringify({ command, args, input: input ?? null })).digest('hex')
}

async function verifyPrivateSocket(path, kind) {
  const info = await lstat(path)
  if (info.isSymbolicLink() || info.uid !== process.getuid() || (info.mode & 0o077)
    || (kind === 'directory' ? !info.isDirectory() : !info.isSocket())) {
    throw new Error('Write proxy IPC path must be private and owned by this user')
  }
  return info
}

/**
 * In-process lease registry & serialized mutation executor.
 * One proxy owns a stable `hostGeneration`; a restarted Host mints a new generation
 * so stale in-flight CLI requests from a dead Host can never accidentally execute.
 */
export class HostWriteProxy {
  #leases = new Map()
  #queues = new Map()
  #inFlight = new Set()
  #closed = false
  #server = null
  #socketPath = null
  #sockets = new Set()

  constructor({ hostGeneration = randomUUID(), frameworkRoot } = {}) {
    this.hostGeneration = hostGeneration
    this.frameworkRoot = frameworkRoot
  }

  get closed() { return this.#closed }
  get socketPath() { return this.#socketPath }

  /** Register a revocable write lease for an active managed turn or delegated actor. */
  issueLease({ workspace, runId, role, baseHead, taskId = null, mode = 'private', allowedCommands = null }) {
    if (this.#closed) throw new Error('Host write proxy is closed')
    const token = randomBytes(32).toString('hex')
    const lease = {
      token,
      hostGeneration: this.hostGeneration,
      workspace,
      runId,
      role,
      baseHead: baseHead ?? null,
      taskId,
      mode,
      allowedCommands: allowedCommands ? new Set(allowedCommands) : null,
      revoked: false,
      inFlight: new Set(),
      receipts: new Map(), // requestId -> { fingerprint, promise }
    }
    this.#leases.set(token, lease)
    return Object.freeze({
      token,
      hostGeneration: this.hostGeneration,
      workspace,
      runId,
      role,
      revoke: () => this.revokeLease(token),
      isRevoked: () => lease.revoked,
    })
  }

  /**
   * Immediately reject all future requests on this lease and drain every already-accepted
   * request to completion before resolving.
   */
  async revokeLease(token) {
    const lease = this.#leases.get(token)
    if (!lease) return { drained: 0 }
    lease.revoked = true
    const pending = [...lease.inFlight]
    await Promise.allSettled(pending)
    this.#leases.delete(token)
    return { drained: pending.length }
  }

  /**
   * Execute a single data command through the Host proxy.
   * Enforces hostGeneration, active lease, idempotency by requestId, and per-workspace serialization.
   */
  async execute(request, { executor } = {}) {
    if (this.#closed) {
      const err = new Error('Host write proxy is closed')
      err.code = 'PROXY_CLOSED'
      throw err
    }
    const { hostGeneration, token, runId, requestId, command, args = [], input } = request ?? {}
    if (hostGeneration !== this.hostGeneration) {
      const err = new Error('Host generation mismatch; stale writer rejected')
      err.code = 'STALE_HOST_GENERATION'
      throw err
    }
    const lease = this.#leases.get(token)
    if (!lease || lease.revoked || lease.runId !== runId) {
      const err = new Error('Managed write lease is revoked or unknown')
      err.code = 'LEASE_REVOKED'
      throw err
    }
    if (typeof requestId !== 'string' || !requestId || requestId.length > 128 || /[\0\r\n]/u.test(requestId)) {
      const err = new Error('Invalid proxy requestId')
      err.code = 'INVALID_REQUEST'
      throw err
    }
    if (typeof command !== 'string' || !Array.isArray(args) || args.some(a => typeof a !== 'string' || a.includes('\0'))) {
      const err = new Error('Invalid proxy command')
      err.code = 'INVALID_REQUEST'
      throw err
    }
    if (lease.allowedCommands && !lease.allowedCommands.has(command)) {
      const err = new Error(`Command outside lease scope: ${command}`)
      err.code = 'SCOPE_DENIED'
      throw err
    }

    const fingerprint = hashRequest(command, args, input)
    const prior = lease.receipts.get(requestId)
    if (prior) {
      if (prior.fingerprint !== fingerprint) {
        const err = new Error('Idempotency key reused with different command payload')
        err.code = 'IDEMPOTENCY_CONFLICT'
        throw err
      }
      return prior.promise
    }

    // Reserve acceptance synchronously before yielding so revokeLease() drains this operation.
    const previous = this.#queues.get(lease.workspace) ?? Promise.resolve()
    const run = previous.catch(() => {}).then(async () => {
      if (executor) return executor({ lease, command, args, input })
      return this.#runCoreCommand(lease, command, args, input)
    })

    lease.inFlight.add(run)
    this.#inFlight.add(run)
    this.#queues.set(lease.workspace, run)

    const record = { fingerprint, promise: run }
    lease.receipts.set(requestId, record)

    const cleanup = () => {
      lease.inFlight.delete(run)
      this.#inFlight.delete(run)
      if (this.#queues.get(lease.workspace) === run) this.#queues.delete(lease.workspace)
    }
    void run.then(cleanup, cleanup)
    return run
  }

  #runCoreCommand(lease, command, args, input) {
    const loaded = loadWorkspace({ cliWorkspace: lease.workspace, frameworkRoot: this.frameworkRoot, env: process.env })
    const ws = loaded.workspace
    const config = loaded.config

    if (command === 'lint') {
      if (args.length !== 0) throw new Error('usage: botctl lint')
      const res = lintWorkspace(ws, config)
      if (!res.ok) throw new Error(res.errors.join('\n'))
      return { stdout: 'lint: OK\n' }
    }
    if (command === 'boot') {
      const [role, flag, taskId] = args
      if (!role || (args.length !== 1 && !(args.length === 3 && flag === '--task'))) throw new Error('usage: botctl boot <bot> [--task id]')
      return { stdout: renderBootContext(ws, role, { taskId, baseHead: lease.baseHead ?? undefined }) }
    }
    if (command === 'board') {
      const [op, ...rest] = args
      if (op === 'show') {
        const status = rest.length === 2 && rest[0] === '--status' ? rest[1] : undefined
        if (rest.length !== 0 && status === undefined) throw new Error('usage: botctl board show [--status state]')
        return { stdout: showBoard(ws, { status }) }
      }
      if (op === 'add') {
        if (!(rest.length === 1 || (rest.length === 3 && rest[1] === '--owner'))) throw new Error('usage: botctl board add "summary" [--owner bot]')
        const id = addBoardTask(ws, { title: rest[0], owner: rest[2] ?? 'chief', boardMaxLines: config.MBOT_BOARD_MAX_LINES, inRun: true })
        return { stdout: `${id}\n` }
      }
      if (op === 'set') {
        if (rest.length < 2) throw new Error('usage: botctl board set <id> <state> [--owner bot] [--reason text]')
        const [id, state, ...flags] = rest
        let owner = '', reason = ''
        for (let i = 0; i < flags.length; i += 2) {
          if (i + 1 >= flags.length) throw new Error('option requires a value')
          if (flags[i] === '--owner') owner = flags[i + 1]
          else if (flags[i] === '--reason') reason = flags[i + 1]
          else throw new Error(`unknown option: ${flags[i]}`)
        }
        const res = setBoardTask(ws, { id, state, owner, reason, actor: lease.role, runId: lease.runId, inRun: true })
        return { stdout: res.changed ? `${res.id} ${res.state}\n` : `${res.id} unchanged\n` }
      }
      throw new Error('usage: botctl board show|add|set ...')
    }
    if (command === 'task') {
      const [op, id, ...rest] = args
      if (op === 'show' && id && rest.length === 0) return { stdout: showTask(ws, id) }
      if (op === 'result' && id) {
        const actor = rest.length === 2 && rest[0] === '--as' ? rest[1] : lease.role
        if (rest.length !== 0 && !(rest.length === 2 && rest[0] === '--as')) throw new Error('usage: botctl task result <id> [--as bot]')
        if (actor !== lease.role) throw new Error('author must match the managed role')
        appendTaskResult(ws, { id, actor, runId: lease.runId, body: input ?? '', inRun: true })
        return { stdout: `Recorded result for ${id}\n` }
      }
      throw new Error('usage: botctl task show|result <id>')
    }
    if (command === 'remember') {
      const [fact, ...flags] = args
      if (!fact) throw new Error('usage: botctl remember "fact" [--as bot] [--task id]')
      let actor = lease.role, taskId = lease.taskId ?? ''
      for (let i = 0; i < flags.length; i += 2) {
        if (i + 1 >= flags.length) throw new Error('option requires a value')
        if (flags[i] === '--as') actor = flags[i + 1]
        else if (flags[i] === '--task') taskId = flags[i + 1]
        else throw new Error(`unknown option: ${flags[i]}`)
      }
      if (actor !== lease.role) throw new Error('author must match the managed role')
      if (lease.taskId && taskId !== lease.taskId) throw new Error('candidate task must match the delegated task')
      const rel = appendRememberCandidate(ws, { fact, actor, taskId, runId: lease.runId, inRun: true })
      return { stdout: `Remembered in ${rel}\n` }
    }
    throw new Error(`unknown command: ${command}`)
  }

  /** Start private Unix socket listener for in-turn CLI forwarding (separate from owner IPC). */
  async listen(directory) {
    if (this.#closed) throw new Error('Host write proxy is closed')
    if (this.#server) return this.#socketPath
    await mkdir(directory, { recursive: true, mode: 0o700 })
    await verifyPrivateSocket(directory, 'directory')
    const socketPath = join(directory, 'turn-proxy.sock')
    try { await unlink(socketPath) } catch (error) { if (error.code !== 'ENOENT') throw error }

    const server = createServer(socket => this.#accept(socket))
    server.maxConnections = 64
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(socketPath, resolve)
    })
    await chmod(socketPath, 0o600)
    this.#server = server
    this.#socketPath = socketPath
    return socketPath
  }

  #accept(socket) {
    if (this.#closed) { socket.destroy(); return }
    this.#sockets.add(socket)
    socket.once('close', () => this.#sockets.delete(socket))
    socket.on('error', () => {})
    const chunks = []
    let bytes = 0, handled = false
    socket.on('data', chunk => {
      if (handled) return
      bytes += chunk.length
      if (bytes > MAX_FRAME_BYTES) { handled = true; socket.destroy(); return }
      chunks.push(chunk)
      if (!chunk.includes(10)) return
      handled = true
      socket.pause()
      void this.#handleFrame(socket, Buffer.concat(chunks))
    })
  }

  async #handleFrame(socket, raw) {
    let requestId = null
    let workspace = ''
    try {
      const frame = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw))
      requestId = typeof frame?.requestId === 'string' ? frame.requestId : null
      if (frame?.schemaVersion !== proxyProtocolVersion) throw new Error('Unsupported write proxy protocol version')
      const lease = this.#leases.get(frame.token)
      workspace = lease?.workspace ?? ''
      const value = await this.execute(frame)
      const safe = await redactValue({ schemaVersion: proxyProtocolVersion, ok: true, requestId, hostGeneration: this.hostGeneration, value }, workspace)
      if (!socket.destroyed) socket.end(JSON.stringify(safe) + '\n')
    } catch (error) {
      const safe = {
        schemaVersion: proxyProtocolVersion,
        ok: false,
        requestId,
        hostGeneration: this.hostGeneration,
        error: { code: error.code ?? 'PROXY_ERROR', message: await redact(error.message ?? String(error), workspace) },
      }
      if (!socket.destroyed) socket.end(JSON.stringify(safe) + '\n')
    }
  }

  /** Reject new requests, revoke all leases, drain accepted writes, and close socket. */
  async close() {
    this.#closed = true
    for (const lease of this.#leases.values()) lease.revoked = true
    const serverClose = this.#server?.listening ? new Promise(resolve => this.#server.close(resolve)) : Promise.resolve()
    for (const socket of this.#sockets) socket.destroy()
    await Promise.allSettled([...this.#inFlight])
    this.#leases.clear()
    await serverClose
    if (this.#socketPath) {
      await unlink(this.#socketPath).catch(error => { if (error.code !== 'ENOENT') throw error })
      this.#socketPath = null
    }
    this.#server = null
  }
}

/** Client helper for CLI processes forwarding a managed data command to HostWriteProxy. */
export async function sendProxyRequest(socketPath, payload, { timeoutMs = 15000 } = {}) {
  await verifyPrivateSocket(socketPath, 'socket')
  const frame = Buffer.from(JSON.stringify({ schemaVersion: proxyProtocolVersion, ...payload }) + '\n')
  if (frame.length > MAX_FRAME_BYTES) throw new Error('Write proxy request exceeds frame limit')
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath)
    let done = false, bytes = 0
    const chunks = []
    const finish = (err, val) => {
      if (done) return
      done = true
      clearTimeout(timer)
      socket.destroy()
      if (err) reject(err)
      else resolve(val)
    }
    const timer = setTimeout(() => finish(new Error('Write proxy request timed out')), timeoutMs)
    socket.once('connect', () => socket.write(frame))
    socket.on('data', chunk => {
      bytes += chunk.length
      if (bytes > MAX_FRAME_BYTES) { finish(new Error('Write proxy response exceeds frame limit')); return }
      chunks.push(chunk)
      if (!chunk.includes(10)) return
      try {
        const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)).trim())
        if (parsed.schemaVersion !== proxyProtocolVersion || typeof parsed.ok !== 'boolean') {
          throw new Error('Invalid write proxy response')
        }
        finish(undefined, parsed)
      } catch (err) {
        finish(err)
      }
    })
    socket.once('error', finish)
    socket.once('end', () => finish(new Error('Write proxy closed before response')))
  })
}
