import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import { verifyPreparedHost } from './common.mjs'
const [flag, prefix] = process.argv.slice(2)
assert.equal(flag, '--prefix', 'Usage: node ops/host-security/verify.mjs --prefix /tmp/<prepared>/maintained')
const report = await verifyPreparedHost(prefix)
console.log(JSON.stringify({ host: report.host, node: process.version, undici: report.undici,
  affectedAdvisories: report.affected.length, packages: report.packages.length, verified: true }))
