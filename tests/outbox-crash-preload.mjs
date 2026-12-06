// Test-only process crash exactly after the ack intent's directory fsync,
// before immutable stage publication. Production has no fault-injection API.
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
const originalOpen = fs.promises.open.bind(fs.promises)
fs.promises.open = async (path, ...args) => {
  const handle = await originalOpen(path, ...args)
  if (typeof path === 'string' && /\/reply-outbox-v1\/[a-f0-9]{32}\/[a-f0-9]{64}$/u.test(path)) {
    const originalSync = handle.sync.bind(handle)
    handle.sync = async () => {
      await originalSync()
      let stage
      try { stage = JSON.parse(await fs.promises.readFile(join(path, 'current.json'), 'utf8')) }
      catch (error) { if (error.code !== 'ENOENT') throw error }
      if (stage?.phase === 'acked') process.kill(process.pid, 'SIGKILL')
    }
  }
  return handle
}
syncBuiltinESMExports()
