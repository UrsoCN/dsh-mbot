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

async function ensurePrivateDir(path) {
  await mkdir(path, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error })
  const info = await lstat(path)
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid() || (info.mode & 0o777) !== 0o700) {
    throw new Error('Unsafe durable maintenance state directory')
  }
}

export async function maintenanceLocation(workspace, env = process.env) {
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
  return { root: realRoot, base, bucket, file: join(bucket, 'current.json') }
}

async function readContractAnchor(file, workspace) {
  let info
  try { info = await lstat(file) } catch (error) { if (error.code === 'ENOENT') return null; throw error }
  if (!info.isFile() || info.isSymbolicLink() || info.uid !== process.getuid() || (info.mode & 0o777) !== 0o600 || info.size > 1024 * 1024) throw new Error('Unsafe maintenance contract anchor')
  const anchor = JSON.parse(await readFile(file, 'utf8'))
  if (anchor.schemaVersion !== 1 || !['active', 'cleared'].includes(anchor.state)) throw new Error('Invalid maintenance contract anchor')
  validateMaintenanceRecord(anchor.record, workspace)
  return anchor
}

export async function readMaintenanceJournal(workspace, env = process.env) {
  const root = resolveStateRoot(env)
  let realRoot
  try { realRoot = await realpath(root) } catch (error) { if (error.code === 'ENOENT') return null; throw error }
  const bucket = join(realRoot, 'maintenance', workspaceKey(workspace))
  const file = join(bucket, 'current.json'), anchor = await readContractAnchor(join(bucket, 'current.contract.json'), workspace)
  let info
  try { info = await lstat(file) } catch (error) {
    if (error.code !== 'ENOENT') throw error
    // The anchor contains the exact intent if publication crashed. Clearing is
    // certified before either file is removed, so an interrupted clear is final.
    return anchor?.state === 'active' ? { file, record: anchor.record } : null
  }
  if (!info.isFile() || info.isSymbolicLink() || info.uid !== process.getuid() || (info.mode & 0o777) !== 0o600 || info.size > 1024 * 1024) throw new Error('Unsafe maintenance journal file')
  const parsed = JSON.parse(await readFile(file, 'utf8'))
  if (hasCurrentContract(parsed)) {
    validateMaintenanceRecord(parsed, workspace)
    if (!anchor || !isDeepStrictEqual(anchor.record.journalContract, parsed.journalContract)
      || anchor.record.maintenanceId !== parsed.maintenanceId || anchor.record.botId !== parsed.botId || anchor.record.sessionId !== parsed.sessionId) throw new Error('Maintenance contract anchor changed')
  } else {
    if (anchor) throw new Error('Maintenance journal cannot drop its durable contract anchor')
    validateHistoricalMaintenance(parsed, workspace)
  }
  return { file, record: parsed }
}

export async function writeMaintenanceJournal(workspace, record, env = process.env) {
  const loc = await maintenanceLocation(workspace, env)
  const payload = {
    schemaVersion: maintenanceSchemaVersion,
    ...record,
    workspace,
    ownerPid: process.pid,
    ownerStart: await processStart(),
    bootId: await currentBootId(),
    updatedAt: new Date().toISOString(),
  }
  const previous = await readMaintenanceJournal(workspace, env)
  if (previous && !hasCurrentContract(previous.record)) throw new Error('Historical maintenance must settle through its original recovery path before current admission')
  const current = createMaintenanceRecord(payload)
  validateMaintenanceTransition(previous?.record, current)
  await atomicWriteSync(join(loc.bucket, 'current.contract.json'), JSON.stringify({ schemaVersion: 1, state: 'active', record: current }) + '\n', 0o600)
  await atomicWriteSync(loc.file, JSON.stringify(current, null, 2) + '\n', 0o600)
  return { file: loc.file, record: current }
}

export async function clearMaintenanceJournal(workspace, env = process.env) {
  const existing = await readMaintenanceJournal(workspace, env)
  if (!existing) return
  if (hasCurrentContract(existing.record)) await atomicWriteSync(join(existing.file, '..', 'current.contract.json'), JSON.stringify({ schemaVersion: 1, state: 'cleared', record: existing.record }) + '\n', 0o600)
  await rm(existing.file, { force: true })
  await syncDir(join(existing.file, '..'))
  await rm(join(existing.file, '..', 'current.contract.json'), { force: true })
  await syncDir(join(existing.file, '..'))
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
