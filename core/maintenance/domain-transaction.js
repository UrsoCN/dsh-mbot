import { hasCurrentContract } from '../journal/contract.js'
// Runs inside the locked maintenance helper; Git inherits its scoped lock descriptors.
import { mkdir, readFile, lstat, realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { gitSync } from '../repo/index.js'
import { isDeepStrictEqual } from 'node:util'
import { contextHash } from '../conversation/hash.js'
import { resolveStateRoot, atomicWriteSync, syncDir } from '../transaction/state.js'
import { currentBootId, processStart } from '../transaction/process.js'
import { maintenanceLocation, readMaintenanceJournal, writeMaintenanceJournal, writeHistoricalMaintenanceRecovery, clearMaintenanceJournal, isMaintenanceOwnerLive } from './journal.js'
import { baseline, lockIdentity, verifyBaseline, applyWrites, rollbackWrites, maintenanceHead, maintenanceMarker, markerMatches, ensureMaintenanceParents } from './files.js'

async function privateJson(path, max = 32 * 1024 * 1024) {
  const info = await lstat(path)
  if (!info.isFile() || info.nlink !== 1 || info.isSymbolicLink() || info.uid !== process.getuid() || (info.mode & 0o777) !== 0o600 || info.size > max) throw new Error('Unsafe domain maintenance evidence')
  return JSON.parse(await readFile(path, 'utf8'))
}
function git(ws, args, options = {}) {
  lockIdentity(ws)
  return gitSync(ws, ['--no-replace-objects', '--literal-pathspecs', '-c', 'commit.gpgsign=false', ...args], {
    encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, ...options,
  }).trim()
}

async function verifyParentSleep(workspace, parentSleep, kind, { requirePhase = false } = {}) {
  if (!parentSleep || typeof parentSleep !== 'object' || typeof parentSleep.maintenanceId !== 'string' || !parentSleep.maintenanceId) {
    throw new Error('Invalid parent sleep maintenance identity')
  }
  const parent = await readMaintenanceJournal(workspace)
  if (!parent || parent.record.kind !== 'sleep' || parent.record.maintenanceId !== parentSleep.maintenanceId) {
    throw new Error('Nested domain maintenance requires a matching active sleep journal')
  }
  const expectedPhase = kind === 'domain-dream' ? 'domain-dreaming' : 'checkpointing'
  if (requirePhase && parent.record.phase !== expectedPhase) {
    throw new Error(`Nested ${kind} requires sleep phase ${expectedPhase}`)
  }
}

export class DomainMaintenanceTransaction {
  constructor(workspace, limits, kind) { this.workspace = workspace; this.limits = limits; this.kind = kind; this.prefix = kind.slice(7); this.journalSlot = 'primary' }

  async save(phase, additions = {}) {
    const state = { ...this.state, ...additions, phase }, hash = contextHash(state)
    const path = join(this.directory, `${hash}.json`)
    await atomicWriteSync(path, JSON.stringify(state) + '\n')
    const write = this.historicalRecovery ? writeHistoricalMaintenanceRecovery : writeMaintenanceJournal
    await write(this.workspace, { ...(this.historicalRecovery ? { schemaVersion: 2 } : {}), kind: this.kind, phase,
      maintenanceId: state.maintenanceId, botId: state.scope.botId, sessionId: state.scope.sessionId,
      directory: this.directory, stateHash: hash, host: state.host,
      ...(this.kind === 'domain-compact' ? { baselineSeq: state.capture.cut.throughSeq } : {}) },
      process.env, this.historicalRecovery ? undefined : { slot: this.journalSlot })
    this.state = state
  }

  async begin({ scope, role, log, model, host, maintenanceId: id, parentSleep }) {
    if (!new RegExp(`^${this.prefix}-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$`, 'u').test(id ?? '')) throw new Error('Invalid maintenance identity')
    if (parentSleep) {
      await verifyParentSleep(this.workspace, parentSleep, this.kind, { requirePhase: true })
      if (await readMaintenanceJournal(this.workspace, process.env, { slot: 'child' })) throw new Error('Existing child maintenance requires recovery')
      this.journalSlot = 'child'
      this.parentSleep = parentSleep
    } else {
      if (await readMaintenanceJournal(this.workspace)) throw new Error('Existing maintenance requires recovery')
      if (await readMaintenanceJournal(this.workspace, process.env, { slot: 'child' })) throw new Error('Existing child maintenance requires recovery')
      this.journalSlot = 'primary'
    }
    if (host.pid !== process.ppid || host.start !== await processStart(host.pid) || host.bootId !== await currentBootId()) throw new Error('Maintenance Host birth identity changed')
    const loc = await maintenanceLocation(this.workspace)
    if (await realpath(resolveStateRoot()) !== resolveStateRoot()) throw new Error('Maintenance state root cannot traverse a symlink')
    ensureMaintenanceParents(this.workspace, scope)
    const original = baseline(this.workspace)
    const prepared = await this.prepare({ scope, role, log, head: original.head, model })
    if (prepared.kind === 'empty') return prepared
    const { previous, capture, request } = prepared
    this.directory = join(loc.bucket, id)
    await mkdir(this.directory, { mode: 0o700 }); await syncDir(loc.bucket)
    const marker = { schemaVersion: 1, kind: this.kind, maintenanceId: id, workspace: this.workspace, scope, directory: this.directory }
    this.state = { schemaVersion: 1, maintenanceId: id, scope, role, host, original, previous, capture, request, model, marker }
    await this.save('prepared')
    await atomicWriteSync(join(this.workspace, maintenanceMarker), JSON.stringify(marker) + '\n')
    markerMatches(this.workspace, marker); verifyBaseline(this.workspace, original)
    return { kind: 'prepared', maintenanceId: id, capture, request }
  }

  async start() {
    if (this.state.phase !== 'prepared') throw new Error('Domain maintenance request already started')
    markerMatches(this.workspace, this.state.marker); verifyBaseline(this.workspace, this.state.original)
    await this.save('running')
    return { kind: 'running' }
  }

  async plan({ raw, log }) {
    const state = this.state
    if (state.phase !== 'running') throw new Error('Domain maintenance is not waiting for its model result')
    markerMatches(this.workspace, state.marker); verifyBaseline(this.workspace, state.original)
    await this.save('planned', await this.derive(state, raw, log))
    return { kind: 'planned', planHash: this.state.plan.planHash ?? contextHash(this.state.plan) }
  }

  async commit() {
    let state = this.state
    if (!['planned', 'applying', 'committing'].includes(state.phase)) throw new Error('Domain maintenance has no durable model result to commit')
    markerMatches(this.workspace, state.marker)
    verifyBaseline(this.workspace, state.original, state.phase === 'planned' ? [] : state.writes, state.phase !== 'planned')
    await this.save('applying')
    applyWrites(this.workspace, state.writes)
    verifyBaseline(this.workspace, state.original, state.writes)
    const index = join(this.directory, 'index'), env = { ...process.env, GIT_INDEX_FILE: index }
    await rm(index, { force: true })
    git(this.workspace, ['read-tree', state.original.head], { env })
    for (const write of state.writes) {
      const blob = git(this.workspace, ['hash-object', '-w', '--stdin'], { input: write.text })
      git(this.workspace, ['update-index', '--add', '--cacheinfo', write.mode & 0o111 ? '100755' : '100644', blob, write.path], { env })
    }
    const tree = git(this.workspace, ['write-tree'], { env })
    const message = `${this.prefix}(${state.scope.conversationId}): ${state.maintenanceId}`
    const commit = git(this.workspace, ['commit-tree', tree, '-p', state.original.head], { env, input: message + '\n' })
    await this.save('committing', { commit, tree })
    state = this.state
    verifyBaseline(this.workspace, state.original, state.writes)
    git(this.workspace, ['update-ref', state.original.ref, commit, state.original.head])
    // Do not reset arbitrary staging. Baseline verification proved this exact index.
    git(this.workspace, ['read-tree', commit])
    await this.save('committed')
    verifyBaseline(this.workspace, state.original, state.writes, false, commit)
    return { kind: 'committed', maintenanceId: state.maintenanceId, commit, checkpoint: state.checkpoint, more: state.capture.more }
  }

  async finish() {
    const state = this.state
    if (!['committed', 'aborted'].includes(state.phase)) throw new Error('Maintenance is not ready for settlement')
    markerMatches(this.workspace, state.marker)
    verifyBaseline(this.workspace, state.original, state.phase === 'committed' ? state.writes : [], false,
      state.phase === 'committed' ? state.commit : state.original.head)
    await this.save('settled', { settledFrom: state.phase })
    await rm(join(this.workspace, maintenanceMarker)); await syncDir(join(this.workspace, '.mbot/runs'))
    await clearMaintenanceJournal(this.workspace, process.env, { slot: this.journalSlot })
    return { kind: 'settled' }
  }

  async abort() {
    const state = this.state
    if (['committed', 'settled'].includes(state.phase) || state.commit && maintenanceHead(this.workspace) === state.commit) throw new Error('Committed maintenance must settle; it cannot roll back')
    if (this.kind === 'domain-compact' && state.plan) throw new Error('A sealed native compaction must commit its audit')
    markerMatches(this.workspace, state.marker)
    await this.save('aborting')
    if (state.writes) rollbackWrites(this.workspace, state.original, state.writes)
    else verifyBaseline(this.workspace, state.original)
    await this.save('aborted')
    return { kind: 'aborted', maintenanceId: state.maintenanceId }
  }

  async recover({ scope, role, log, captured = false, host, parentSleep }) {
    if (host.pid !== process.ppid || host.start !== await processStart(host.pid) || host.bootId !== await currentBootId()) throw new Error('Recovery Host birth identity changed')
    if (parentSleep) {
      await verifyParentSleep(this.workspace, parentSleep, this.kind)
      this.journalSlot = 'child'
      this.parentSleep = parentSleep
    } else {
      this.journalSlot = 'primary'
    }
    const journal = await readMaintenanceJournal(this.workspace, process.env, { slot: this.journalSlot }), record = journal?.record
    if (!record || (!hasCurrentContract(record) && record.schemaVersion !== 2) || record.kind !== this.kind) throw new Error('No supported domain maintenance journal')
    if (await isMaintenanceOwnerLive(record)) throw new Error('Original maintenance writer is still alive')
    if (await isMaintenanceOwnerLive({ ownerPid: record.host?.pid, ownerStart: record.host?.start, bootId: record.host?.bootId })
      && !(captured && record.host.pid === host.pid && record.host.start === host.start && record.host.bootId === host.bootId)) throw new Error('Original maintenance Host has no drained ownership proof')
    const loc = await maintenanceLocation(this.workspace)
    if (await realpath(resolveStateRoot()) !== resolveStateRoot()) throw new Error('Maintenance state root cannot traverse a symlink')
    if (!new RegExp(`^${this.prefix}-[0-9a-f-]{36}$`, 'u').test(record.maintenanceId) || !/^[a-f0-9]{64}$/u.test(record.stateHash)
      || record.directory !== join(loc.bucket, record.maintenanceId)) throw new Error('Invalid maintenance snapshot identity')
    for (const path of [loc.root, loc.base, loc.bucket, record.directory]) {
      const info = await lstat(path)
      if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid() || (info.mode & 0o777) !== 0o700) throw new Error('Unsafe maintenance snapshot directory')
    }
    this.directory = record.directory
    const state = await privateJson(join(this.directory, `${record.stateHash}.json`))
    if (state.schemaVersion !== 1 || contextHash(state) !== record.stateHash || state.maintenanceId !== record.maintenanceId || state.phase !== record.phase
      || record.botId !== scope.botId || record.sessionId !== scope.sessionId || state.original?.head !== state.capture?.head
      || this.kind === 'domain-compact' && record.baselineSeq !== state.capture?.cut?.throughSeq
      || !isDeepStrictEqual(state.scope, scope) || state.role !== role || !isDeepStrictEqual(state.host, record.host)) throw new Error('Maintenance snapshot contradicts its journal or registration')
    const expectedMarker = { schemaVersion: 1, kind: this.kind, maintenanceId: state.maintenanceId, workspace: this.workspace, scope, directory: this.directory }
    if (!isDeepStrictEqual(state.marker, expectedMarker)
      || this.kind === 'domain-compact' && state.plan && (['aborting', 'aborted'].includes(state.phase) || state.settledFrom === 'aborted')
      || ['planned', 'applying', 'committing', 'committed'].includes(state.phase) && !state.plan
      || ['prepared', 'running'].includes(state.phase) && (state.plan || state.writes || state.commit)
      || ['committing', 'committed'].includes(state.phase) && (!/^[a-f0-9]{40,64}$/u.test(state.commit ?? '') || !/^[a-f0-9]{40,64}$/u.test(state.tree ?? ''))
      || state.phase === 'settled' && !['committed', 'aborted'].includes(state.settledFrom)) throw new Error('Invalid maintenance phase evidence')
    this.state = state
    this.historicalRecovery = !hasCurrentContract(record)
    try { markerMatches(this.workspace, state.marker) }
    catch (error) {
      if (error.code !== 'ENOENT' || !['prepared', 'settled'].includes(state.phase)) throw error
      const committed = state.phase === 'settled' && state.settledFrom === 'committed'
      verifyBaseline(this.workspace, state.original, committed ? state.writes : [], false, committed ? state.commit : state.original.head)
      await atomicWriteSync(join(this.workspace, maintenanceMarker), JSON.stringify(state.marker) + '\n')
    }
    const prepared = await this.prepare({ scope, role, log: { ...log, events: log.events.slice(0, state.capture.cut.throughSeq + 1) },
      head: state.original.head, model: state.model, limits: state.capture.limits })
    if (!isDeepStrictEqual(prepared.capture, state.capture) || !isDeepStrictEqual(prepared.previous, state.previous)
      || !isDeepStrictEqual(prepared.request, state.request)) throw new Error('Maintenance source proof changed')
    if (state.plan) {
      const derived = await this.derive(state, state.report.raw, log)
      for (const key of ['plan', 'report', 'checkpoint', 'writes']) {
        if (!isDeepStrictEqual(derived[key], state[key])) throw new Error('Maintenance result or derived write set changed')
      }
    }
    if (state.commit && maintenanceHead(this.workspace) === state.commit) {
      verifyBaseline(this.workspace, state.original, state.writes, false, state.commit)
      const checkpoint = await this.verifyCommitted(state, log)
      if (!isDeepStrictEqual(checkpoint, state.checkpoint)) throw new Error('Committed maintenance checkpoint changed')
      git(this.workspace, ['read-tree', state.commit])
      await this.save('committed')
      return { kind: 'committed', maintenanceId: state.maintenanceId, commit: state.commit, checkpoint, more: state.capture.more }
    }
    if (state.phase === 'committed' || state.phase === 'settled' && state.settledFrom === 'committed') throw new Error('Committed maintenance HEAD changed')
    if (state.phase === 'settled') {
      verifyBaseline(this.workspace, state.original)
      await this.save('aborted')
      return { kind: 'aborted', maintenanceId: state.maintenanceId }
    }
    if (state.plan && !['aborting', 'aborted'].includes(state.phase)) return this.commit()
    if (this.recoverUnplanned && !['aborting', 'aborted', 'settled'].includes(state.phase)) {
      const derived = await this.recoverUnplanned(state, log)
      if (derived?.kind === 'native-pending') return derived
      if (derived) { await this.save('planned', derived); return this.commit() }
    }
    await this.abort()
    return { kind: 'aborted', maintenanceId: state.maintenanceId }
  }
}
