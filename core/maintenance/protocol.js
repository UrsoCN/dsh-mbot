// Locked maintenance protocol; native transaction interpretation is injected by the Host.
export async function runMaintenanceProtocol({ workspace, mode, limits, timeout, stdin, stdout, stderr, onTimeout }, { createTransaction, redact }) {
let transaction
let pending = '', first = true
const output = value => stdout.write(JSON.stringify(value) + '\n')
const timer = setTimeout(onTimeout, (Number(timeout) + 60) * 1000)
timer.unref()
stdin.setEncoding('utf8')
try {
  for await (const chunk of stdin) {
    pending += chunk
    if (Buffer.byteLength(pending) > 32 * 1024 * 1024) throw new Error('Maintenance protocol input budget exceeded')
    let newline
    while ((newline = pending.indexOf('\n')) !== -1) {
      const frame = JSON.parse(pending.slice(0, newline)); pending = pending.slice(newline + 1)
      try {
        let result
        if (first) {
          if (frame.kind !== mode) throw new Error('Invalid initial maintenance operation')
          if (frame.maintenanceKind !== undefined && !['domain-dream', 'domain-compact'].includes(frame.maintenanceKind)) throw new Error('Unknown maintenance kind')
          transaction = createTransaction(frame.maintenanceKind, workspace, limits)
          first = false
          result = await transaction[mode](frame)
        } else {
          if (!['start', 'plan', 'commit', 'abort', 'finish', ...(mode === 'recover' ? ['recover'] : [])].includes(frame.kind)) throw new Error('Invalid maintenance operation')
          result = await transaction[frame.kind](frame)
        }
        output({ ok: true, result })
      } catch (error) {
        // Keep the connection available for a verified no-write abort; ambiguous
        // commit failures are left to the next recovery owner.
        output({ ok: false, error: await redact(error.message ?? String(error), workspace) })
      }
    }
  }
  if (pending.trim()) throw new Error('Truncated maintenance protocol frame')
} catch (error) {
  stderr.write(await redact(error.message ?? String(error), workspace) + '\n')
  return 1
} finally { clearTimeout(timer) }

return 0
}
