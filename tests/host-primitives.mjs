// Run under the shared validation flock with a NEW maintained Host prefix.
import assert from 'node:assert/strict'
import { readFile, writeFile, mkdir, mkdtemp, rename, symlink, unlink, readlink } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { verifyPreparation, applyPreparation } from '../ops/host-primitives.mjs'
const args = process.argv.slice(2), at = args.indexOf('--prefix')
if (at < 0 || !args[at + 1]) throw new Error('Usage: node tests/host-primitives.mjs --prefix <prepared-prefix>')
process.umask(0o077)
const prefix = resolve(args[at + 1]), repo = dirname(dirname(fileURLToPath(import.meta.url)))
const verified = await verifyPreparation(prefix)
assert.equal(verified.receipt.phase, 'complete')
assert.equal((await applyPreparation(prefix)).alreadyApplied, true)
const root = await mkdtemp('/tmp/mbot-host-primitives-acceptance.')
const command = join(prefix, 'node_modules/.bin/dsh')
const yaml = createRequire(join(prefix, 'package.json'))('js-yaml')
const env = { PATH: `${dirname(process.execPath)}:${join(prefix, 'node_modules/.bin')}:${process.env.PATH || '/usr/bin:/bin'}`,
  LANG: 'C.UTF-8', DSH_HOME: join(root, 'home'), AGENTS_HOME: join(root, 'agents'),
  XDG_CONFIG_HOME: join(root, 'config'), XDG_DATA_HOME: join(root, 'data'), XDG_CACHE_HOME: join(root, 'cache'), XDG_STATE_HOME: join(root, 'state'),
  DSH_TELEMETRY_MODE: 'DISABLED', TMPDIR: root,
  COREPACK_HOME: join(root, 'corepack'), COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
  GIT_AUTHOR_NAME: 'Host primitives fixture', GIT_COMMITTER_NAME: 'Host primitives fixture',
  GIT_AUTHOR_EMAIL: 'host-primitives@example.invalid', GIT_COMMITTER_EMAIL: 'host-primitives@example.invalid' }
async function run(executable, argv, log, killReady = false) {
  return new Promise((fulfill, reject) => {
    const child = spawn(executable, argv, { env, cwd: root, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = '', killed = false
    const timeout = setTimeout(() => child.kill('SIGKILL'), 120_000)
    child.stdout.on('data', data => {
      output += data
      if (killReady && !killed && output.includes('HOST_PRIMITIVES_INBOX_FLUSHED\n')) { killed = true; child.kill('SIGKILL') }
    })
    child.stderr.on('data', data => { output += data })
    child.on('error', reject)
    child.on('close', async (code, signal) => {
      clearTimeout(timeout); await writeFile(join(root, log), output)
      if (killReady ? killed && signal === 'SIGKILL' : code === 0) fulfill(output)
      else reject(new Error(`Acceptance failed (${code ?? signal}); inspect ${join(root, log)}`))
    })
  })
}
await mkdir(join(env.DSH_HOME, 'profiles'), { recursive: true })
await writeFile(join(env.DSH_HOME, 'AGENTS.md'), 'HOST_GLOBAL_CANARY\n')
const cwd = join(root, 'project')
await mkdir(join(cwd, '.git'), { recursive: true })
await writeFile(join(cwd, 'AGENTS.md'), 'HOST_PROJECT_CANARY\n')
await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'host-primitives-acceptance', private: true, type: 'module' }))
const probe = join(root, 'probe.mjs')
await writeFile(probe, await readFile(join(repo, 'tests/host-primitives-probe.mjs')))
const types = join(prefix, 'host-primitives-acceptance.mts')
await writeFile(types, `import { MBOT_HOST_PRIMITIVES_ABI, type Agent } from '@deepseek-ai/dsh-agent';\ndeclare const agent: Agent;\nconst abi: 'dsh-mbot/host-primitives/rc5-v1' = MBOT_HOST_PRIMITIVES_ABI;\nagent.pause(); agent.resume(); const woke: boolean = agent.wake(); agent.disableAgentInstructions();\nconst paused: boolean = agent.paused; const disabled: boolean = agent.agentInstructionsDisabled;\n`)
await run(process.execPath, [join(repo, 'node_modules/typescript/bin/tsc'), '--noEmit', '--skipLibCheck', '--module', 'NodeNext', '--moduleResolution', 'NodeNext', '--target', 'ES2022', types], 'types.log')
await run(process.execPath, [join(repo, 'node_modules/typescript/bin/tsc'), '--noEmit', '--skipLibCheck', '--strict', '--allowImportingTsExtensions', '--module', 'NodeNext', '--moduleResolution', 'NodeNext', '--target', 'ES2024', '--lib', 'ES2024,DOM,ESNext.Disposable', '--typeRoots', join(repo, 'node_modules/@types'),
  ...['dsh-agent-loop/src/agent.ts', 'dsh-agent-loop/src/index.ts', 'dsh-agent-instructions/src/index.ts', 'dsh-session/src/types.ts', 'dsh-session/src/known-event-types.ts'].map(file => join(prefix, 'node_modules/@deepseek-ai', file))], 'source-types.log')
await run('npm', ['pack', repo, '--json', '--ignore-scripts', '--pack-destination', root], 'pack.log')
const pack = JSON.parse(await readFile(join(root, 'pack.log'), 'utf8'))[0]
for (const file of ['patches/host-primitives/manifest.json', 'patches/host-primitives/package-lock.json', 'ops/host-primitives.mjs']) assert.ok(pack.files.some(f => f.path === file))
const reports = []
for (const mode of ['source', 'tarball']) {
  const profile = `hp-${mode}`, botWorkspace = join(root, `${mode}-bot`)
  await run(command, ['--profile', profile, '--from-default-profile', 'web', '--dump-config'], `${mode}-default.log`)
  await run(command, ['plugin', '--profile', profile, 'add', mode === 'source' ? repo : join(root, pack.filename)], `${mode}-install.log`)
  const patchFile = join(env.DSH_HOME, 'profiles', profile, 'cordis.patch.yml')
  let warm
  for (const phase of ['warm', 'cold']) {
    const result = join(root, `${mode}-${phase}.json`)
    const config = { fixtureId: profile, mode: phase, cwd, botWorkspace, result, hostPackage: join(prefix, 'node_modules/@deepseek-ai/dsh/package.json'),
      sessionId: warm?.sessionId, botId: warm?.botId, pending: warm?.pending }
    const patches = yaml.load(await readFile(patchFile, 'utf8')) ?? []
    assert.ok(Array.isArray(patches))
    if (phase === 'warm') patches.push({ id: 'agent-instructions', disabled: false },
      { id: 'mbot-runtime', config: { workers: false } },
      { insert: [{ id: 'host-primitives-probe', name: probe, config }] })
    else {
      let updated = false
      const update = rows => { for (const row of rows) {
        if (row.id === 'host-primitives-probe') { row.config = config; updated = true }
        if (Array.isArray(row.insert)) update(row.insert)
      } }
      update(patches)
      assert.ok(updated, 'Retain the ConfigEditor-written registry and update only the fixture entry')
    }
    await writeFile(patchFile, yaml.dump(patches))
    await run(command, ['--profile', profile, '--no-open', '--host', '127.0.0.1', '--port', '0'], `${mode}-${phase}.log`, phase === 'warm')
    const value = JSON.parse(await readFile(result, 'utf8'))
    assert.equal(value.success, true)
    reports.push({ installation: mode, ...value })
    if (phase === 'warm') warm = value
  }
  await run(command, ['plugin', '--profile', profile, 'remove', 'dsh-mbot'], `${mode}-uninstall.log`)
}
// Real installed-byte and receipt mismatches must be refused without further mutation.
const rejectionChecks = []
for (const [relative, mutate] of [
  ['node_modules/@deepseek-ai/dsh-agent-loop/lib/index.js', bytes => Buffer.concat([bytes, Buffer.from('\n// deliberate acceptance tamper\n')])],
  ['node_modules/@deepseek-ai/dsh/package.json', bytes => Buffer.from(bytes.toString().replace('0.2.2-rc.5', '0.2.2-rc.4'))],
  ['archives/dsh-agent-loop.tgz', bytes => Buffer.concat([bytes, Buffer.from('archive tamper fixture')])],
  ['.mbot-host-preparation.json', bytes => Buffer.from(bytes.toString().replace(verified.receipt.manifestSha256, '0'.repeat(64)))],
]) {
  const file = join(prefix, relative), original = await readFile(file), changed = mutate(original)
  try {
    await writeFile(file, changed)
    await assert.rejects(applyPreparation(prefix))
    assert.deepEqual(await readFile(file), changed, 'Refusal must preserve the mismatched evidence')
    rejectionChecks.push(relative)
  } finally { await writeFile(file, original) }
}
const receiptFile = join(prefix, '.mbot-host-preparation.json'), savedReceipt = receiptFile + '.fixture-original'
await rename(receiptFile, savedReceipt)
try {
  await symlink(savedReceipt, receiptFile)
  await assert.rejects(applyPreparation(prefix), /regular file/)
  assert.equal(await readlink(receiptFile), savedReceipt)
  rejectionChecks.push('symlinked-receipt')
} finally { await unlink(receiptFile); await rename(savedReceipt, receiptFile) }
await verifyPreparation(prefix)
const report = { success: true, localMaintainedExtension: true, officialUpstream: false,
  host: '0.2.2-rc.5', node: process.version, manifestSha256: verified.receipt.manifestSha256,
  installationTreeSha256: verified.receipt.installationTreeSha256, rejectionChecks, packageSha256: createHash('sha256').update(await readFile(join(root, pack.filename))).digest('hex'), reports }
await writeFile(join(root, 'report.json'), JSON.stringify(report, null, 2) + '\n')
console.log(JSON.stringify({ success: true, report: join(root, 'report.json') }))
