// Run UNDER the repository validation flock. Temporarily changes only this
// worktree's ignored node_modules symlink; the shared dependency tree is read-only.
import assert from 'node:assert/strict'
import { lstat, readlink, unlink, symlink, mkdtemp, writeFile, realpath } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { spawn } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { verifyPreparedHost, isolatedEnv } from '../ops/host-security/common.mjs'
// Runtime permission tests deliberately create unsafe paths. Keep their normal
// umask; this runner's logs/profile remain under its private mkdtemp root.
process.umask(0o022)
const [flag, supplied, mode] = process.argv.slice(2)
assert.equal(flag, '--prefix', 'Usage: node tests/host-security-validation.mjs --prefix /tmp/<prepared>/maintained regression|install')
assert.ok(['regression', 'install'].includes(mode))
const prefix = resolve(supplied)
await verifyPreparedHost(prefix)
const repo = dirname(dirname(fileURLToPath(import.meta.url)))
const root = await mkdtemp('/tmp/mbot-host-security-validation.')
const modules = join(repo, 'node_modules')
const stat = await lstat(modules)
assert.ok(stat.isSymbolicLink(), 'This validator only replaces an existing ignored worktree symlink; never renames a dependency directory')
const old = await readlink(modules)
const oldAbsolute = resolve(repo, old)
const hostModules = join(prefix, 'node_modules')
assert.notEqual(await realpath(oldAbsolute), await realpath(hostModules), 'Supply the original worktree symlink for safe restoration')
const env = isolatedEnv(root)
env.NODE_OPTIONS = '--import ' + JSON.stringify(join(prefix, 'fetch-preload.mjs'))
env.PATH = `${dirname(process.execPath)}:${join(prefix, 'bin')}:${join(hostModules, '.bin')}:${join(oldAbsolute, '.bin')}:${process.env.PATH || '/usr/bin:/bin'}`
const compilerRequire = createRequire(join(oldAbsolute, 'typescript/package.json')) // Verify the compiler is actually present before replacing the link.
assert.ok(compilerRequire.resolve('typescript'))
let npmCommand
for (const directory of (process.env.PATH || '/usr/bin:/bin').split(':')) {
  try { npmCommand = await realpath(join(directory, 'npm')); break } catch {}
}
assert.ok(npmCommand, 'npm is required')
await unlink(modules)
try {
  await symlink(hostModules, modules)
  const log = join(root, mode + '.log')
  const output = []
  const code = await new Promise((accept, reject) => {
    const child = spawn(npmCommand, mode === 'regression' ? ['test'] : ['run', 'test:install'], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] })
    child.stdout.on('data', bytes => output.push(bytes)); child.stderr.on('data', bytes => output.push(bytes))
    child.on('error', reject); child.on('close', accept)
  })
  await writeFile(log, Buffer.concat(output))
  console.log(JSON.stringify({ mode, exitCode: code, log, node: process.version, actualHostModules: hostModules }))
  assert.equal(code, 0, `Validation failed; inspect ${log}`)
} finally {
  // Only remove the link this runner created; never clobber an independent edit.
  assert.equal(await readlink(modules), hostModules, 'Worktree dependency symlink changed during validation; inspect before restoring')
  await unlink(modules)
  await symlink(old, modules)
}
