// Run with the Node required by the supplied, independently installed Host.
// Example: node tests/sdk-compat.mjs --dsh /tmp/sdk/node_modules/.bin/dsh
import assert from 'node:assert/strict'
import { readFile, writeFile, mkdir, mkdtemp } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { resolveDshPackage } from '../plugin/dsh-adapter/compat.js'

process.umask(0o077)
const args = process.argv.slice(2)
const get = flag => { const at = args.indexOf(flag); return at < 0 ? undefined : args[at + 1] }
const command = get('--dsh')
if (!command) throw new Error('Supply --dsh with an independently installed Harness executable')
const repo = dirname(dirname(fileURLToPath(import.meta.url)))
const manifest = JSON.parse(await readFile(join(repo, 'docs/verification/sdk-compatibility-evidence.json'), 'utf8'))
const host = await resolveDshPackage(command)
const audited = manifest.sdks.find(sdk => sdk.version === host.version)
assert.ok(audited, `SDK ${host.version} is outside the dated verification matrix`)
// Use the independently installed Host's semver only to validate engines.
const npmRequire = createRequire(host.require.resolve('semver/package.json'))
assert.ok(npmRequire('semver').satisfies(process.version, audited.node), `Node ${process.version} does not satisfy Host ${audited.node}`)
const httpFile = host.require.resolve('@deepseek-ai/dsh-http-proxy/package.json')
const http = JSON.parse(await readFile(httpFile, 'utf8'))
const httpRequire = createRequire(httpFile)
const undici = JSON.parse(await readFile(httpRequire.resolve('undici/package.json'), 'utf8'))
assert.equal(http.version, host.version)
let expectedUndici = audited.undici
let securityLayer
if (get('--security-layer')) {
  const { verifyPreparedHost, patch } = await import('../ops/host-security/common.mjs')
  const verified = await verifyPreparedHost(resolve(get('--security-layer')))
  assert.equal(verified.hostPackage, host.packageFile, 'Security receipt must belong to the supplied actual Host')
  expectedUndici = patch.after
  securityLayer = { id: patch.layerId, prefix: resolve(get('--security-layer')), packages: verified.packages.length }
}
assert.equal(http.dependencies.undici, expectedUndici)
assert.equal(undici.version, expectedUndici)
assert.ok(npmRequire('semver').satisfies(process.version, undici.engines.node))

const root = get('--output') ? resolve(get('--output')) : await mkdtemp(join(tmpdir(), 'mbot-sdk-compat.'))
if (get('--output')) {
  await mkdir(dirname(root), { recursive: true })
  await mkdir(root, { mode: 0o700 }) // Refuse to reuse native logs from a previous run.
}
const sourceEvidence = []
for (const [name, relative] of [
  ['dsh-agent', 'lib/types/runtime-types.d.ts'],
  ['dsh-agent', 'src/runtime-types.ts'],
  ['dsh-agent-loop', 'src/agent.ts'],
  ['dsh-agent-instructions', 'lib/types/index.d.ts'],
  ['dsh-agent-instructions', 'src/config.ts'],
  ['dsh-agent-instructions', 'src/index.ts'],
  ['dsh-api-session-controller', 'lib/types/index.d.ts'],
]) {
  const packageFile = host.require.resolve(`@deepseek-ai/${name}/package.json`)
  const pkg = JSON.parse(await readFile(packageFile, 'utf8'))
  assert.equal(pkg.version, host.version, 'Do not mix SDK packages from a developer override')
  const content = await readFile(join(dirname(packageFile), relative), 'utf8')
  const digest = createHash('sha256').update(content).digest('hex')
  assert.equal(digest, audited.sources.find(s => s.package === pkg.name && s.file === relative)?.sha256,
    'Installed SDK source must match the integrity-checked published package')
  sourceEvidence.push({ package: pkg.name, version: pkg.version, file: relative,
    sha256: digest })
}
if (host.version === '0.2.3-alpha.4') {
  const pkgFile = host.require.resolve('@deepseek-ai/dsh-session-auto-resume/package.json')
  const source = await readFile(join(dirname(pkgFile), 'src/index.ts'), 'utf8')
  assert.ok(source.includes('resolved.agent.followup(createUserMessage('))
  assert.equal(createHash('sha256').update(source).digest('hex'),
    audited.sources.find(s => s.package === '@deepseek-ai/dsh-session-auto-resume')?.sha256)
  sourceEvidence.push({ package: '@deepseek-ai/dsh-session-auto-resume', version: host.version,
    file: 'src/index.ts', sha256: createHash('sha256').update(source).digest('hex'),
    continuationAddsMessage: true })
}
const home = join(root, 'home')
const cwd = join(root, 'workspace')
// A standalone fixture, outside the MBot package boundary: candidate Hosts
// correctly reject MBot's rc.5 engine declaration. Do not exempt that package
// just to inspect the candidate's own SDK primitives.
const probeFile = join(root, 'probe.mjs')
await writeFile(probeFile, await readFile(join(repo, 'tests/sdk-lifecycle-probe.mjs')))
await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'mbot-sdk-lifecycle-fixture', private: true, type: 'module' }))
await mkdir(join(home, 'profiles'), { recursive: true })
await mkdir(join(cwd, '.git'), { recursive: true })
await writeFile(join(home, 'AGENTS.md'), 'SDK_GLOBAL_INSTRUCTIONS_CANARY\n')
await writeFile(join(cwd, 'AGENTS.md'), 'SDK_PROJECT_INSTRUCTIONS_CANARY\n')
// Whitelist the process environment: no real DSH profile or API credentials.
const env = { PATH: `${dirname(process.execPath)}:${dirname(resolve(command))}:${process.env.PATH || '/usr/bin:/bin'}`,
  LANG: 'C.UTF-8', DSH_HOME: home, AGENTS_HOME: join(root, 'agents'),
  XDG_CONFIG_HOME: join(root, 'config'), XDG_DATA_HOME: join(root, 'data'),
  XDG_CACHE_HOME: join(root, 'cache'), XDG_STATE_HOME: join(root, 'state'),
  DSH_TELEMETRY_MODE: 'DISABLED', TMPDIR: root }
if (securityLayer) env.NODE_OPTIONS = '--import ' + JSON.stringify(join(securityLayer.prefix, 'fetch-preload.mjs'))

async function run(argv, logFile, ready) {
  return new Promise((fulfill, reject) => {
    const child = spawn(resolve(command), argv, { env, cwd: root, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = '', killedAfterFlush = false
    const timeout = setTimeout(() => { child.kill('SIGKILL') }, 60_000)
    child.stdout.on('data', data => {
      output += data
      if (ready && !killedAfterFlush && output.includes('SDK_INBOX_FLUSHED\n')) {
        killedAfterFlush = true
        child.kill('SIGKILL')
      }
    })
    child.stderr.on('data', data => { output += data })
    child.on('error', reject)
    child.on('close', async (code, signal) => {
      clearTimeout(timeout)
      await writeFile(logFile, output)
      if (ready ? killedAfterFlush && signal === 'SIGKILL' : code === 0) fulfill()
      else reject(new Error(`Host failed (${code ?? signal}); inspect ${logFile}`))
    })
  })
}
const profile = 'sdk-lifecycle'
await run(['--profile', profile, '--from-default-profile', 'web', '--dump-config'], join(root, 'default.log'))
const results = []
for (const mode of ['warm', 'cold', 'global-preset']) {
  const result = join(root, `${mode}.json`)
  const config = { mode, cwd, result, hostPackage: host.packageFile,
    sessionId: results[0]?.sessionId }
  const patch = (mode === 'global-preset' ? '- id: agent-instructions\n  disabled: false\n' : '')
    + `- insert:\n    - id: sdk-lifecycle-probe\n      name: ${JSON.stringify(probeFile)}\n      config: ${JSON.stringify(config)}\n`
  await writeFile(join(home, 'profiles', profile, 'cordis.patch.yml'), patch)
  await run(['--profile', profile, '--no-open', '--host', '127.0.0.1', '--port', '0'], join(root, `${mode}.log`), mode === 'warm')
  const value = JSON.parse(await readFile(result, 'utf8'))
  assert.equal(value.success, true)
  assert.ok(Object.values(value.publicMethods).every(type => type === 'undefined'), 'A changed public lifecycle surface needs a new contract review')
  results.push(value)
}
assert.equal(results[1].sessionId, results[0].sessionId)
assert.deepEqual(results[1].pending, results[0].pending, 'Cold Host must retain the exact original Inbox bytes and identities')
const report = { checkedAt: new Date().toISOString(), node: process.version, host: host.version, securityLayer,
  undici: { declared: http.dependencies.undici, installed: undici.version, node: undici.engines.node,
    advisorySnapshot: manifest.checkedAt, affected: manifest.advisories.filter(a => a.affectedVersions.includes(undici.version)).map(a => a.id),
    fixedVersion: manifest.fixedUndici }, sourceEvidence, results }
await writeFile(join(root, 'report.json'), JSON.stringify(report, null, 2) + '\n')
console.log(JSON.stringify({ host: host.version, node: process.version, undici: undici.version,
  affectedAdvisories: report.undici.affected.length, lifecycle: 'blocked', report: join(root, 'report.json') }))
