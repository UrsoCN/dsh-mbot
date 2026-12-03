// Host-owned single-writer proxy for managed turns:
// - Revocable in-memory leases bound to (hostGeneration, workspace, runId, token)
// - Serialized per-workspace write queue with deterministic idempotency by requestId
// - Immediate rejection of new requests on revoke/close while draining already-accepted writes
// - Private Unix socket transport separate from owner mailbox IPC (no parent turn FIFO reentry)
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createConnection, createServer } from 'node:net'
import { chmod, lstat, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { freezeContext } from '../conversation/hash.js'
import { withRepoLock } from '../repo/lock.js'
import { loadWorkspace } from '../workspace/index.js'
import { redact, redactValue } from '../workspace/redact.js'
import { checkActorCommandScope, isReadOnlyCommand, runCoreBotctlCommand, verifyPermit } from './botctl-exec.js'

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
  #handlers = new Set()
  #starting = null
  #directory = null
  #closing = null

  constructor({ hostGeneration = randomUUID(), frameworkRoot } = {}) {
    this.hostGeneration = hostGeneration
    this.frameworkRoot = frameworkRoot
  }

  get closed() { return this.#closed }
  get socketPath() { return this.#socketPath }
  get pendingRequests() { return this.#inFlight.size }

  /** Register a revocable write lease for an active managed turn or delegated actor. */
  issueLease({
    workspace,
    runId,
    role,
    baseHead,
    token = randomBytes(32).toString('hex'),
    expiresAt = null,
    taskId = null,
    actorId = null,
    actorSnapshot = null,
    mode = 'private',
    allowedCommands = null,
    requireActiveTurn = false,
    domainExecutor = null,
    secrets = [],
  }) {
    if (this.#closed) throw new Error('Host write proxy is closed')
    if (typeof token !== 'string' || !/^[a-f0-9]{64}$/u.test(token)) {
      throw new Error('Invalid write proxy lease token')
    }
    const lease = {
      token,
      hostGeneration: this.hostGeneration,
      workspace,
      runId,
      role,
      baseHead: baseHead ?? null,
      expiresAt,
      taskId,
      actorId,
      actorSnapshot: actorSnapshot === null ? null : freezeContext(structuredClone(actorSnapshot)),
      mode,
      allowedCommands: allowedCommands ? new Set(allowedCommands) : null,
      requireActiveTurn: Boolean(requireActiveTurn),
      domainExecutor,
      secrets: [...new Set([token, ...secrets])],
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

  hasLease(token) {
    const lease = this.#leases.get(token)
    if (!lease || lease.revoked) return false
    if (typeof lease.expiresAt === 'number' && lease.expiresAt <= Date.now()) return false
    return true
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
  async execute(request, { executor, signal } = {}) {
    if (this.#closed) {
      const err = new Error('Host write proxy is closed')
      err.code = 'PROXY_CLOSED'
      throw err
    }
    const { hostGeneration, token, runId, requestId, command, args: requestedArgs = [], input } = request ?? {}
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
    if (typeof lease.expiresAt === 'number' && lease.expiresAt <= Date.now()) {
      const err = new Error('Managed write lease is stale or expired')
      err.code = 'LEASE_EXPIRED'
      throw err
    }
    if (typeof requestId !== 'string' || !requestId || requestId.length > 128 || /[\0\r\n]/u.test(requestId)) {
      const err = new Error('Invalid proxy requestId')
      err.code = 'INVALID_REQUEST'
      throw err
    }
    if (typeof command !== 'string' || !Array.isArray(requestedArgs) || requestedArgs.some(a => typeof a !== 'string' || a.includes('\0'))
      || input !== undefined && typeof input !== 'string') {
      const err = new Error('Invalid proxy command')
      err.code = 'INVALID_REQUEST'
      throw err
    }
    // Own accepted bytes before queueing; caller mutation cannot change the
    // operation covered by its idempotency fingerprint.
    const args = [...requestedArgs]
    if (lease.allowedCommands && !lease.allowedCommands.has(command)) {
      const err = new Error(`Command outside lease scope: ${command}`)
      err.code = 'SCOPE_DENIED'
      throw err
    }
    signal?.throwIfAborted()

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
      signal?.throwIfAborted()
      if (executor) return executor({ lease, command, args, input, signal })
      if (lease.mode === 'domain') {
        if (lease.domainExecutor) return lease.domainExecutor({ lease, command, args, input, signal })
        throw new Error('Operation is outside the domain data scope')
      }
      return this.#runCoreCommand(lease, command, args, input, { signal })
    })

    lease.inFlight.add(run)
    this.#inFlight.add(run)
    this.#queues.set(lease.workspace, run)

    const record = { fingerprint, promise: run }
    lease.receipts.set(requestId, record)

    const cleanup = aborted => {
      if (aborted && lease.receipts.get(requestId) === record) lease.receipts.delete(requestId)
      lease.inFlight.delete(run)
      this.#inFlight.delete(run)
      if (this.#queues.get(lease.workspace) === run) this.#queues.delete(lease.workspace)
    }
    void run.then(() => cleanup(false), () => cleanup(Boolean(signal?.aborted)))
    return run
  }

  async #runCoreCommand(lease, command, args, input, { signal } = {}) {
    if (!['boot', 'lint', 'board', 'task', 'remember'].includes(command)) {
      throw new Error(`unknown command: ${command}`)
    }
    const mutation = !isReadOnlyCommand(command, args)
    return withRepoLock(lease.workspace, { kind: 'tool', nonBlocking: false, signal }, async () => {
      signal?.throwIfAborted()
      const loaded = loadWorkspace({ cliWorkspace: lease.workspace, frameworkRoot: this.frameworkRoot, env: process.env })
      const ws = loaded.workspace
      const config = loaded.config
      let auth
      if (lease.requireActiveTurn) {
        auth = await verifyPermit(ws, { runId: lease.runId, token: lease.token }, mutation, process.env)
      } else {
        const actor = lease.actorId ? { actorId: lease.actorId, taskId: lease.taskId, role: lease.role } : null
        auth = { inRun: true, runId: lease.runId, role: lease.role, actor, baseHead: lease.baseHead ?? '', ledger: null, hasPermit: true }
      }
      checkActorCommandScope(ws, auth.actor, command, args)
      const stdout = runCoreBotctlCommand({
        workspace: ws,
        config,
        command,
        args,
        input,
        auth,
        baseHead: lease.baseHead ?? auth.baseHead ?? '',
        env: process.env,
        actorSnapshot: lease.actorSnapshot,
      })
      return { stdout }
    })
  }

  /** Start private Unix socket listener for in-turn CLI forwarding (separate from owner IPC). */
  listen(directory) {
    if (this.#closed) return Promise.reject(new Error('Host write proxy is closed'))
    if (this.#directory !== null && this.#directory !== directory) return Promise.reject(new Error('Write proxy listener cannot change its owned directory'))
    if (this.#starting) return this.#starting
    if (this.#server) return Promise.resolve(this.#socketPath)
    this.#directory = directory
    const starting = this.#openListener(directory)
    this.#starting = starting
    void starting.then(() => { if (this.#starting === starting) this.#starting = null }, () => {
      if (this.#starting === starting) { this.#starting = null; this.#directory = null }
    })
    return starting
  }

  async #openListener(directory) {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    await verifyPrivateSocket(directory, 'directory')
    if (this.#closed) throw new Error('Host write proxy is closed')
    const socketPath = join(directory, 'turn-proxy.sock')
    // Never unlink an occupied endpoint: it may belong to another live Host.
    const server = createServer(socket => this.#accept(socket))
    server.maxConnections = 64
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(socketPath, resolve)
      })
      await chmod(socketPath, 0o600)
      if (this.#closed) throw new Error('Host write proxy is closed')
      this.#server = server
      this.#socketPath = socketPath
      return socketPath
    } catch (error) {
      for (const socket of this.#sockets) socket.destroy()
      await new Promise(resolve => server.close(() => resolve()))
      throw error
    }
  }

  #accept(socket) {
    if (this.#closed || !this.#server) { socket.destroy(); return }
    this.#sockets.add(socket)
    socket.once('close', () => this.#sockets.delete(socket))
    socket.on('error', () => {})
    const chunks = []
    let bytes = 0, handled = false
    socket.on('data', chunk => {
      if (this.#closed) { handled = true; socket.destroy(); return }
      if (handled) return
      bytes += chunk.length
      if (bytes > MAX_FRAME_BYTES) { handled = true; socket.destroy(); return }
      chunks.push(chunk)
      if (!chunk.includes(10)) return
      handled = true
      socket.pause()
      const handling = this.#handleFrame(socket, Buffer.concat(chunks))
      this.#handlers.add(handling)
      void handling.finally(() => this.#handlers.delete(handling)).catch(() => {})
    })
  }

  async #handleFrame(socket, raw) {
    let requestId = null
    let workspace = ''
    let secrets = []
    try {
      const frame = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw))
      requestId = typeof frame?.requestId === 'string' ? frame.requestId : null
      if (frame?.schemaVersion !== proxyProtocolVersion) throw new Error('Unsupported write proxy protocol version')
      const lease = this.#leases.get(frame.token)
      workspace = lease?.workspace ?? ''
      secrets = lease?.secrets ?? (typeof frame?.token === 'string' ? [frame.token] : [])
      const value = await this.execute(frame)
      const safe = await redactValue({ schemaVersion: proxyProtocolVersion, ok: true, requestId, hostGeneration: this.hostGeneration, value }, workspace, secrets)
      if (!socket.destroyed) socket.end(JSON.stringify(safe) + '\n')
    } catch (error) {
      const msg = await redactValue(error.message ?? String(error), workspace, secrets)
      const safe = {
        schemaVersion: proxyProtocolVersion,
        ok: false,
        requestId,
        hostGeneration: this.hostGeneration,
        error: { code: error.code ?? 'PROXY_ERROR', message: msg },
      }
      if (!socket.destroyed) socket.end(JSON.stringify(safe) + '\n')
    }
  }

  /** Stop ingress while the Host retains this endpoint through its other writer drains. */
  stopAdmission() {
    this.#closed = true
    for (const lease of this.#leases.values()) lease.revoked = true
    for (const socket of this.#sockets) socket.destroy()
  }

  /** Reject new requests, revoke all leases, drain accepted writes, and close socket. */
  close() {
    if (this.#closing) return this.#closing
    this.stopAdmission()
    this.#closing = (async () => {
      // Startup must either publish an owned listener or close its local server
      // before shutdown can finish. No late bind may outlive this completion.
      await this.#starting?.catch(() => {})
      for (const socket of this.#sockets) socket.destroy()
      await Promise.allSettled([...this.#inFlight])
      await Promise.allSettled([...this.#handlers])
      this.#leases.clear()
      // Retain the endpoint binding until every transferred operation settles.
      // Destroying clients stops ingress; releasing the listener is the final handoff.
      if (this.#server?.listening) await new Promise(resolve => this.#server.close(resolve))
      // Node's Unix server owns removal of its socket on close. A second unlink
      // here could delete an endpoint established after that close completed.
      this.#socketPath = null
      this.#server = null
    })()
    return this.#closing
  }
}

/** Client helper for CLI processes forwarding a managed data command to HostWriteProxy. */
export async function sendProxyRequest(socketPath, payload, { timeoutMs = 15000 } = {}) {
  await verifyPrivateSocket(dirname(socketPath), 'directory')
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
