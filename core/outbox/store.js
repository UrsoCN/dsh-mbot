// Private, versioned external-effect ledger. This is never an Inbox or a Git
// success authority. Only the Host's native/Git/journal verifier can enroll it.
import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, link, unlink, realpath } from 'node:fs/promises'
import { dirname, join, resolve, parse } from 'node:path'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { canonical, contextHash, contentHash } from '../conversation/hash.js'
import { acquireFlock } from '../repo/lock.js'
import { resolveStateRoot, workspaceKey, atomicWriteSync } from '../transaction/state.js'

export const outboxFormat = 'mbot-reply-outbox'
const hash = value => /^[a-f0-9]{64}$/u.test(value ?? '')
const id = value => typeof value === 'string' && !!value && value.length <= 2048 && !/[\0\r\n]/u.test(value)
export const outboxKey = identity => contextHash(identity)
export const replyIdentity = reply => ({ botId: reply.botId, sessionId: reply.sessionId, rpcId: reply.rpcId })
const stamp = value => ({ format: outboxFormat, version: 1, ...value })

function validateIdentity(identity) {
  if (!identity || !isDeepStrictEqual(Object.keys(identity).sort(), ['botId', 'rpcId', 'sessionId'])
    || !Object.values(identity).every(id)) throw new Error('Invalid outbox request identity')
}
export function validateOutboxEntry(entry) {
  if (!entry || entry.format !== outboxFormat || entry.version !== 1) throw new Error('Unsupported outbox format')
  validateIdentity(entry.identity)
  const reply = entry.reply
  if (!reply || ![1, 2].includes(reply.schemaVersion) || !id(reply.replyId) || !id(reply.requestId)
    || !id(reply.replyRoute) || typeof reply.text !== 'string' || !isDeepStrictEqual(replyIdentity(reply), entry.identity)
    || entry.key !== outboxKey(entry.identity) || entry.replyHash !== contextHash(reply)
    || entry.textHash !== contentHash(reply.text) || entry.targetHash !== contextHash(entry.target)
    || entry.target?.contract !== 'captured-route-v1' || entry.target.replyRoute !== reply.replyRoute
    || !hash(entry.targetHash) || !entry.audit || entry.audit.commit !== reply.commit
    || !/^[a-f0-9]{40,64}$/u.test(reply.commit ?? '') || entry.audit.outcome !== reply.outcome
    || !['completed', 'failed', 'cancelled'].includes(reply.outcome) || !id(entry.audit.meta) || !id(entry.audit.runId)) {
    throw new Error('Outbox reply, route or audit identity changed')
  }
  const { entryHash, ...body } = entry
  if (entryHash !== contextHash(body)) throw new Error('Outbox entry hash mismatch')
  return entry
}
export function createOutboxEntry(reply, audit, target) {
  const identity = replyIdentity(reply)
  // observedHead is a query cut and may advance without changing this audit.
  const { observedHead, ...proof } = audit
  const body = stamp({ identity, key: outboxKey(identity), reply: structuredClone(reply), audit: proof,
    target: structuredClone(target), replyHash: contextHash(reply), textHash: contentHash(reply.text), targetHash: contextHash(target) })
  return validateOutboxEntry({ ...body, entryHash: contextHash(body) })
}

async function privatePath(path, create = false, strict = true) {
  const root = parse(path).root
  let current = root
  for (const part of path.slice(root.length).split('/').filter(Boolean)) {
    current = join(current, part)
    if (create) await mkdir(current, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error })
    const info = await lstat(current)
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Unsafe outbox state ancestor')
  }
  const info = await lstat(path)
  if (strict && (info.uid !== process.getuid() || (info.mode & 0o777) !== 0o700)) throw new Error('Unsafe private outbox directory')
}
async function readJson(file) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o777) !== 0o600
      || info.size > 1024 * 1024) throw new Error('Unsafe outbox state file')
    return JSON.parse(await handle.readFile('utf8'))
  } finally { await handle.close() }
}
async function syncDirectory(path) {
  const handle = await open(path, 'r')
  try { await handle.sync() } finally { await handle.close() }
}
async function publish(file, value) {
  // Immutable publication: a crash before link leaves only an unreferenced
  // private temporary; after link the complete fsynced stage is recoverable.
  const temporary = `${file}.${randomUUID()}.tmp`
  const handle = await open(temporary, 'wx', 0o600)
  try { await handle.writeFile(canonical(value) + '\n'); await handle.sync() }
  finally { await handle.close() }
  try { await link(temporary, file); await unlink(temporary); await syncDirectory(dirname(file)) }
  catch (error) {
    if (error.code !== 'EEXIST') throw error
    await unlink(temporary)
    if (!isDeepStrictEqual(await readJson(file), value)) throw new Error('Conflicting immutable outbox publication')
  }
}

const phaseTransitions = {
  pending: ['claimed'], claimed: ['delivered', 'uncertain'], uncertain: ['claimed'], delivered: ['acked'], acked: [],
}
function fold(entry, stages) {
  let phase = 'pending', previousHash = entry.entryHash, attempt = null, delivery = null, ack = null
  for (const [index, stage] of stages.entries()) {
    const { stageHash, ...body } = stage
    if (stage.format !== outboxFormat || stage.version !== 1 || stage.entryHash !== entry.entryHash
      || stage.index !== index + 1 || stage.previousHash !== previousHash || stageHash !== contextHash(body)
      || !phaseTransitions[phase].includes(stage.phase) || !id(stage.at)) throw new Error('Invalid outbox stage chain')
    if (stage.phase === 'claimed') {
      if (!isDeepStrictEqual(Object.keys(stage.detail).sort(), ['attemptId']) || !id(stage.detail.attemptId)) throw new Error('Invalid outbox claim')
      attempt = stage.detail.attemptId
    } else if (stage.phase === 'uncertain') {
      if (stage.detail.attemptId !== attempt || !['transport-unknown', 'interrupted-claim'].includes(stage.detail.reason)
        || !isDeepStrictEqual(Object.keys(stage.detail).sort(), ['attemptId', 'reason'])) throw new Error('Invalid uncertain delivery')
    } else if (stage.phase === 'delivered') {
      if (stage.detail.attemptId !== attempt || stage.detail.verification !== 'captured-route-v1'
        || stage.detail.platformContractVersion !== 2 || !id(stage.detail.receipt?.messageId)
        || !isDeepStrictEqual(Object.keys(stage.detail).sort(), ['attemptId', 'platformContractVersion', 'receipt', 'verification'])
        || !isDeepStrictEqual(Object.keys(stage.detail.receipt), ['messageId'])) throw new Error('Invalid outbox provider receipt')
      delivery = stage.detail
    } else if (stage.phase === 'acked') {
      const expected = { replyId: entry.reply.replyId, replyHash: entry.replyHash, targetHash: entry.targetHash,
        attemptId: attempt, receipt: delivery.receipt }
      if (!isDeepStrictEqual(stage.detail, expected)) throw new Error('Outbox ack does not match the durable delivery')
      ack = stage.detail
    }
    phase = stage.phase; previousHash = stageHash
  }
  return { entry, stages, phase, attempt, delivery, ack, previousHash }
}

export class OutboxStore {
  constructor(workspace, env = process.env) {
    this.workspace = resolve(workspace)
    this.root = resolveStateRoot(env)
    if (this.root === this.workspace || this.root.startsWith(this.workspace + '/') || this.workspace.startsWith(this.root + '/')) {
      throw new Error('Outbox state must be outside the Bot data worktree')
    }
    this.bucket = join(this.root, 'reply-outbox-v1', workspaceKey(this.workspace))
  }
  async location(identity, create = false) {
    validateIdentity(identity)
    if (await realpath(this.workspace) !== this.workspace) throw new Error('Outbox workspace must be canonical')
    await privatePath(this.root, create)
    await privatePath(join(this.root, 'reply-outbox-v1'), create)
    await privatePath(this.bucket, create)
    const directory = join(this.bucket, outboxKey(identity))
    await privatePath(directory, create)
    if (create) {
      await syncDirectory(this.root); await syncDirectory(join(this.root, 'reply-outbox-v1')); await syncDirectory(this.bucket)
    }
    return directory
  }
  async read(directory, identity, retry = 0) {
    let entry
    try { entry = validateOutboxEntry(await readJson(join(directory, 'entry.json'))) }
    catch (error) {
      if (error.code !== 'ENOENT') throw error
      if ((await readdir(directory)).some(name => name === 'current.json' || /^stage-\d+\.json$/u.test(name))) throw new Error('Missing outbox entry')
      return undefined
    }
    if (!isDeepStrictEqual(identity, entry.identity)) throw new Error('Outbox request identity changed')
    const readAnchor = async () => {
      try { return await readJson(join(directory, 'current.json')) }
      catch (error) { if (error.code !== 'ENOENT') throw error }
    }
    const before = await readAnchor()
    const names = (await readdir(directory)).filter(name => /^stage-\d+\.json$/u.test(name)).sort()
    const stages = []
    for (const [index, name] of names.entries()) {
      if (name !== `stage-${String(index + 1).padStart(10, '0')}.json`) throw new Error('Missing outbox stage')
      stages.push(await readJson(join(directory, name)))
    }
    const anchor = await readAnchor()
    if (!isDeepStrictEqual(before, anchor)) {
      if (retry < 4) return this.read(directory, identity, retry + 1)
      const error = new Error('Outbox stage publication is in progress'); error.code = 'MBOT_OUTBOX_BUSY'; throw error
    }
    if (!anchor && stages.length) throw new Error('Missing outbox stage anchor')
    if (anchor) {
      // The complete next stage is fsynced before publishing its immutable
      // file. A crash in between reuses precisely that intent, including ack.
      if (anchor.index === stages.length + 1) stages.push(anchor)
      else if (!isDeepStrictEqual(anchor, stages.at(-1))) throw new Error('Outbox stages contradict the durable anchor')
    }
    return fold(entry, stages)
  }
  async inspect(identity) {
    let directory
    try { directory = await this.location(identity) }
    catch (error) { if (error.code === 'ENOENT') return undefined; throw error }
    return this.read(directory, identity)
  }
  async transaction(identity, operation, signal) {
    const directory = await this.location(identity, true)
    const lock = await acquireFlock(join(directory, 'delivery.lock'), { cwd: this.workspace, signal, busyMessage: 'Outbox delivery is already claimed by a live Host' })
    try {
      const info = await lstat(join(directory, 'delivery.lock'))
      if (info.uid !== process.getuid() || (info.mode & 0o777) !== 0o600) throw new Error('Unsafe outbox lock')
      let state = await this.read(directory, identity)
      if (state?.stages.length) {
        const last = state.stages.at(-1)
        await publish(join(directory, `stage-${String(last.index).padStart(10, '0')}.json`), last)
      }
      const tx = {
        get state() { return state },
        enroll: async entry => {
          validateOutboxEntry(entry)
          if (!isDeepStrictEqual(entry.identity, identity)) throw new Error('Wrong outbox request')
          if (state && !isDeepStrictEqual(state.entry, entry)) throw new Error('Request already has a different outbox reply or target')
          await publish(join(directory, 'entry.json'), entry)
          state = state ?? fold(entry, [])
        },
        advance: async (phase, detail) => {
          if (!state) throw new Error('Outbox entry is not enrolled')
          const body = stamp({ entryHash: state.entry.entryHash, index: state.stages.length + 1,
            previousHash: state.previousHash, phase, at: new Date().toISOString(), detail: structuredClone(detail) })
          const stage = { ...body, stageHash: contextHash(body) }
          const next = fold(state.entry, [...state.stages, stage])
          await atomicWriteSync(join(directory, 'current.json'), canonical(stage) + '\n', 0o600)
          await publish(join(directory, `stage-${String(body.index).padStart(10, '0')}.json`), stage)
          state = next
        },
      }
      return await operation(tx)
    } finally { await lock.release() }
  }
}
