// Node's --import runs this before any Host/plugin captures the ambient Web APIs.
// Use undici's public installer rather than retaining Node's older bundled fetch.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
const prefix = dirname(fileURLToPath(import.meta.url))
const require = createRequire(join(prefix, 'node_modules/@deepseek-ai/dsh-http-proxy/package.json'))
const pkg = JSON.parse(readFileSync(require.resolve('undici/package.json'), 'utf8'))
assert.equal(pkg.version, '8.14.1', 'Refuse an unpatched Host Web API implementation')
const undici = require('undici')
undici.install()
for (const name of ['fetch', 'Headers', 'Response', 'Request', 'FormData', 'WebSocket', 'CloseEvent', 'ErrorEvent', 'MessageEvent', 'EventSource']) {
  assert.equal(globalThis[name], undici[name], `Host global ${name} must use fixed undici`)
}
Object.defineProperty(globalThis, Symbol.for('dsh-mbot.host-security'), { value: Object.freeze({
  layerId: 'rc5-undici-8.14.1-v1', undici: pkg.version, prefix, builtinUndici: process.versions.undici,
}), writable: false, configurable: false })
