// Process birth identity and kernel boot_id helpers for recovery verification.
import { readFile } from 'node:fs/promises'
import { bootIdPattern } from './state.js'

export async function processStart(pid = process.pid) {
  const value = await readFile(`/proc/${pid}/stat`, 'utf8')
  return value.slice(value.lastIndexOf(')') + 2).trim().split(/\s+/u)[19]
}

export async function currentBootId() {
  const raw = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim().toLowerCase()
  if (!bootIdPattern.test(raw)) throw new Error('Invalid kernel boot identity')
  return raw
}

export function validBootId(value) {
  return typeof value === 'string' && bootIdPattern.test(value)
}

/** The caller retains ownership unless the provider positively observes an empty range. */
export async function requireManagedExit(handle) {
  if (await handle.waitForExit() !== true) throw new Error('Managed writer range exit is unconfirmed; preserve its ownership and recovery evidence')
}
