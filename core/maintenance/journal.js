import { isDeepStrictEqual } from 'node:util'
import { hasCurrentContract } from '../journal/contract.js'
import { createMaintenanceRecord, validateMaintenanceRecord, validateMaintenanceTransition } from '../journal/maintenance.js'
import { validateHistoricalMaintenance } from '../history/maintenance-journal-v1-v3.js'
// Durable maintenance journal for R3 (manual compact) & R4 (sleep/wake).
// Lives under <stateRoot>/maintenance/<workspaceHash>/current.json outside
// the Bot data worktree, using atomic write + fsync and boot_id binding.
import { lstat, mkdir, readFile, realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { atomicWriteSync, resolveStateRoot, syncDir, workspaceKey } from '../transaction/state.js'
import { currentBootId, processStart, validBootId } from '../transaction/process.js'
import { contextHash } from '../conversation/hash.js'

export const maintenanceSchemaVersion = 1

const activeMaintenanceKey = Symbol.for('dsh-mbot.maintenance.active')
let activeMaintenanceRegistry = globalThis[activeMaintenanceKey]
if (activeMaintenanceRegistry === undefined) {
  activeMaintenanceRegistry = Object.freeze({ schemaVersion: 1, active: new Map() })
  Object.defineProperty(globalThis, activeMaintenanceKey, {
    value: activeMaintenanceRegistry, configurable: false, enumerable: false, writable: false,
  })
}
if (activeMaintenanceRegistry.schemaVersion !== 1 || !(activeMaintenanceRegistry.active instanceof Map)) {
  throw new Error('Unsupported MBot active maintenance registry; restart the Host')
}

/** Track in-process maintenance ownership across ESM reloads within one Host process. */
export function registerActiveMaintenance({ kind, maintenanceId, workspace, botId, sessionId }) {
  const entry = Object.freeze({ kind, maintenanceId, workspace, botId, sessionId: sessionId ?? null })
  activeMaintenanceRegistry.active.set(maintenanceId, entry)
  let released = false
  return () => {
    if (released) return
    released = true
    if (activeMaintenanceRegistry.active.get(maintenanceId) === entry) {
      activeMaintenanceRegistry.active.delete(maintenanceId)
    }
  }
}

/** Check whether a maintenance journal was written by this exact running process. */
export async function isMaintenanceOwnerCurrentProcess(record) {
  if (!record?.ownerPid || !record.ownerStart) return false
  if (record.ownerPid !== process.pid) return false
  if (record.bootId && record.bootId !== await currentBootId()) return false
  return record.ownerStart === await processStart()
}

/** Check whether this process still has an active maintenance task for this journal/Bot. */
export function isMaintenanceActiveInProcess(record) {
  if (!record) return false
  if (record.maintenanceId && activeMaintenanceRegistry.active.has(record.maintenanceId)) return true
  for (const entry of activeMaintenanceRegistry.active.values()) {
    if (record.workspace && entry.workspace === record.workspace) return true
    if (record.botId && entry.botId === record.botId) return true
  }
  return false
}

async function ensurePrivateDir(path) {
  await mkdir(path, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error })
  const info = await lstat(path)
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid() || (info.mode & 0o777) !== 0o700) {
    throw new Error('Unsafe durable maintenance state directory')
  }
}

function slotNames(slot = 'primary') {
  if (slot === 'primary') return { file: 'current.json', anchor: 'current.contract.json' }
  if (slot === 'child') return { file: 'child.json', anchor: 'child.contract.json' }
  throw new Error(`Invalid maintenance journal slot: ${String(slot)}`)
}

export async function maintenanceLocation(workspace, env = process.env, options = {}) {
  const names = slotNames(options?.slot ?? 'primary')
  const realWs = await realpath(workspace)
  if (realWs !== workspace) throw new Error('Bot workspace must be canonical')
  const root = resolveStateRoot(env)
  await mkdir(root, { recursive: true, mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error })
  const realRoot = await realpath(root)
  if (realRoot === realWs || realRoot.startsWith(`${realWs}/`) || realWs.startsWith(`${realRoot}/`)) {
    throw new Error('Durable maintenance state root must be outside Bot data worktree')
  }
  await ensurePrivateDir(realRoot)
  const base = join(realRoot, 'maintenance')
  const bucket = join(base, workspaceKey(realWs))
  await ensurePrivateDir(base)
  await ensurePrivateDir(bucket)
  return { root: realRoot, base, bucket, file: join(bucket, names.file), anchorFile: join(bucket, names.anchor) }
}

async function readContractAnchor(file, workspace) {
  let info
  try { info = await lstat(file) } catch (error) { if (error.code === 'ENOENT') return null; throw error }
  if (!info.isFile() || info.isSymbolicLink() || info.uid !== process.getuid() || (info.mode & 0o777) !== 0o600 || info.size > 1024 * 1024) throw new Error('Unsafe maintenance contract anchor')
  const anchor = JSON.parse(await readFile(file, 'utf8'))
  if (anchor.schemaVersion !== 1 || !['active', 'cleared'].includes(anchor.state)
    || Object.keys(anchor).some(key => !['schemaVersion', 'state', 'record', 'previousRecord'].includes(key))) throw new Error('Invalid maintenance contract anchor')
  validateMaintenanceRecord(anchor.record, workspace)
  // Older anchors certify only record. Never infer a predecessor from a phase
  // number or from a mutable current.json with a recomputed hash.
  if (anchor.previousRecord !== undefined && anchor.previousRecord !== null) {
    validateMaintenanceRecord(anchor.previousRecord, workspace)
    validateMaintenanceTransition(anchor.previousRecord, anchor.record)
  }
  return anchor
}

async function readMaintenanceState(workspace, env, options = {}) {
  const names = slotNames(options?.slot ?? 'primary')
  const root = resolveStateRoot(env)
  let realRoot
  try { realRoot = await realpath(root) } catch (error) { if (error.code === 'ENOENT') return null; throw error }
  const bucket = join(realRoot, 'maintenance', workspaceKey(workspace))
  const file = join(bucket, names.file), anchorFile = join(bucket, names.anchor)
  const anchor = await readContractAnchor(anchorFile, workspace)
  let info
  try { info = await lstat(file) } catch (error) {
    if (error.code !== 'ENOENT') throw error
    // The anchor contains the exact intent if publication crashed. Clearing is
    // certified before either file is removed, so an interrupted clear is final.
    return { file, anchorFile, anchor, published: null, record: anchor?.state === 'active' ? anchor.record : null }
  }
  if (!info.isFile() || info.isSymbolicLink() || info.uid !== process.getuid() || (info.mode & 0o777) !== 0o600 || info.size > 1024 * 1024) throw new Error('Unsafe maintenance journal file')
  const parsed = JSON.parse(await readFile(file, 'utf8'))
  if (hasCurrentContract(parsed)) {
    validateMaintenanceRecord(parsed, workspace)
    if (!anchor || !isDeepStrictEqual(anchor.record, parsed) && !isDeepStrictEqual(anchor.previousRecord, parsed)) throw new Error('Maintenance contract anchor changed: uncertified stage contents')
  } else {
    if (anchor) throw new Error('Maintenance journal cannot drop its durable contract anchor')
    validateHistoricalMaintenance(parsed, workspace)
  }
  return { file, anchorFile, anchor, published: parsed, record: anchor ? anchor.state === 'active' ? anchor.record : null : parsed }
}

export async function readMaintenanceJournal(workspace, env = process.env, options = {}) {
  const state = await readMaintenanceState(workspace, env, options)
  return state?.record ? { file: state.file, record: state.record } : null
}

async function removeMaintenancePublication(file, anchorFile = join(file, '..', 'current.contract.json')) {
  // Keep the cleared certificate until deletion of current is durable. A
  // retry (including new admission) completes these same operations.
  await rm(file, { force: true })
  await syncDir(join(file, '..'))
  await rm(anchorFile, { force: true })
  await syncDir(join(file, '..'))
}

export async function writeMaintenanceJournal(workspace, record, env = process.env, options = {}) {
  const loc = await maintenanceLocation(workspace, env, options)
  const payload = {
    schemaVersion: maintenanceSchemaVersion,
    ...record,
    workspace,
    ownerPid: process.pid,
    ownerStart: await processStart(),
    bootId: await currentBootId(),
    updatedAt: new Date().toISOString(),
  }
  const state = await readMaintenanceState(workspace, env, options)
  const previous = state?.record ? { record: state.record } : null
  if (previous && !hasCurrentContract(previous.record)) throw new Error('Historical maintenance must settle through its original recovery path before current admission')
  const current = createMaintenanceRecord(payload)
  validateMaintenanceTransition(previous?.record, current)
  if (state?.anchor?.state === 'cleared') await removeMaintenancePublication(loc.file, loc.anchorFile)
  // Complete a lagging publication before advancing again; the new anchor's
  // predecessor must be the exact state that can remain at the next crash.
  if (previous && !isDeepStrictEqual(state.published, previous.record)) await atomicWriteSync(loc.file, JSON.stringify(previous.record, null, 2) + '\n', 0o600)
  await atomicWriteSync(loc.anchorFile, JSON.stringify({ schemaVersion: 1, state: 'active', record: current, previousRecord: previous?.record ?? null }) + '\n', 0o600)
  await atomicWriteSync(loc.file, JSON.stringify(current, null, 2) + '\n', 0o600)
  return { file: loc.file, record: current }
}

export async function clearMaintenanceJournal(workspace, env = process.env, options = {}) {
  const state = await readMaintenanceState(workspace, env, options)
  if (!state || !state.record && !state.anchor) return
  if (state.record && hasCurrentContract(state.record)) await atomicWriteSync(state.anchorFile, JSON.stringify({
    schemaVersion: 1, state: 'cleared', record: state.record, previousRecord: state.anchor.previousRecord ?? null,
  }) + '\n', 0o600)
  await removeMaintenancePublication(state.file, state.anchorFile)
}

/** Check whether a previous maintenance journal's owning process is still live in the same boot. */
export async function isMaintenanceOwnerLive(record) {
  if (!record?.ownerPid || !record.ownerStart) return false
  if (record.bootId && record.bootId !== await currentBootId()) return false
  try {
    const stat = await readFile(`/proc/${record.ownerPid}/stat`, 'utf8')
    const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/u)
    return fields[0] !== 'Z' && fields[19] === record.ownerStart
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ESRCH') return false
    throw error
  }
}

export async function writeHistoricalMaintenanceRecovery(workspace, record, env = process.env) {
  const existing = await readMaintenanceJournal(workspace, env)
  if (!existing || hasCurrentContract(existing.record) || existing.record.kind !== record.kind || existing.record.maintenanceId !== record.maintenanceId) throw new Error('Historical maintenance recovery lost its original contract')
  const loc = await maintenanceLocation(workspace, env)
  const payload = { ...record, workspace, ownerPid: process.pid, ownerStart: await processStart(), bootId: await currentBootId(), updatedAt: new Date().toISOString() }
  validateHistoricalMaintenance(payload, workspace)
  await atomicWriteSync(loc.file, JSON.stringify(payload, null, 2) + '\n', 0o600)
  return { file: loc.file, record: payload }
}
