// Shared batch Git object reader (`git cat-file --batch`) for high-throughput audit/checkpoint verification.
import { spawn } from 'node:child_process'
import { contentHash } from '../conversation/hash.js'

export function createGitBatchReader(workspace) {
  const blobCache = new Map()
  let child = null
  let buffer = Buffer.alloc(0)
  let waiters = []
  let closed = false

  const start = () => {
    if (child) return
    child = spawn('git', ['--no-replace-objects', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-C', workspace, 'cat-file', '--batch'],
      { stdio: ['pipe', 'pipe', 'pipe'] })
    child.stdout.on('data', chunk => {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk
      drain()
    })
    const failAll = err => {
      closed = true
      for (const w of waiters) w.reject(err)
      waiters = []
    }
    child.on('error', failAll)
    child.on('exit', () => {
      if (waiters.length) failAll(new Error('git cat-file exited unexpectedly'))
    })
  }

  const drain = () => {
    while (waiters.length) {
      const nl = buffer.indexOf(10)
      if (nl === -1) return
      const header = buffer.subarray(0, nl).toString('utf8')
      if (header.endsWith(' missing')) {
        buffer = buffer.subarray(nl + 1)
        waiters.shift().reject(new Error(`Git object missing: ${header}`))
        continue
      }
      const parts = header.split(' ')
      const size = Number(parts[2])
      const need = nl + 1 + size + 1
      if (buffer.length < need) return
      const body = buffer.subarray(nl + 1, nl + 1 + size)
      buffer = buffer.subarray(need)
      waiters.shift().resolve({ oid: parts[0], type: parts[1], size, body: Buffer.from(body) })
    }
  }

  const readObject = spec => new Promise((resolve, reject) => {
    if (closed) { reject(new Error('git cat-file reader is closed')); return }
    start()
    waiters.push({ resolve, reject })
    child.stdin.write(`${spec}\n`)
  })

  const readBlob = async spec => {
    const obj = await readObject(spec)
    if (obj.type !== 'blob') throw new Error(`Expected blob for ${spec}, got ${obj.type}`)
    return obj
  }

  const hashBlob = (oid, body) => {
    let hash = blobCache.get(oid)
    if (!hash) {
      hash = contentHash(body)
      blobCache.set(oid, hash)
    }
    return hash
  }

  const close = () => {
    if (child && !closed) {
      closed = true
      child.stdin.end()
      child.kill('SIGTERM')
    }
  }

  return { readObject, readBlob, hashBlob, close }
}
