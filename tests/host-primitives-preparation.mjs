// Focused final-format preparation checks; run under the shared validation flock.
// The native lifecycle report is a separately executed, hash-bound prerequisite.
import assert from 'node:assert/strict'
import { readFile, writeFile, rename, symlink, unlink, readlink, mkdtemp } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { spawn } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { applyPreparation, prepareHost, verifyPreparation } from '../ops/host-primitives.mjs'

const [prefixFlag, prefixValue, nativeFlag, nativeValue] = process.argv.slice(2)
assert.equal(process.argv.length, 6)
assert.equal(prefixFlag, '--prefix')
assert.equal(nativeFlag, '--native-report')
process.umask(0o077)
const prefix = resolve(prefixValue), nativePath = resolve(nativeValue)
const repo = dirname(dirname(fileURLToPath(import.meta.url)))
const root = await mkdtemp('/tmp/mbot-host-primitives-preparation.')
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const evidence = JSON.parse(await readFile(join(repo, 'docs/verification/host-primitives-evidence.json'), 'utf8'))
const nativeBytes = await readFile(nativePath), native = JSON.parse(nativeBytes)
assert.equal(sha(nativeBytes), evidence.nativeReportSha256, 'Use the recorded real native lifecycle report')
assert.equal(native.success, true)
assert.equal(native.host, '0.2.2-rc.5')
assert.equal(native.reports.length, 4)
for (const installation of ['source', 'tarball']) for (const mode of ['warm', 'cold']) {
  assert.ok(native.reports.some(report => report.installation === installation && report.mode === mode && report.success === true))
}

const before = await verifyPreparation(prefix)
assert.equal(before.receipt.phase, 'complete')
assert.equal(before.receipt.installationTreeSha256, native.installationTreeSha256,
  'Final-format preparation must match the entire real native acceptance installation')
assert.equal((await applyPreparation(prefix)).alreadyApplied, true)
const sourceFiles = []
for (const pkg of before.manifest.packages) for (const file of pkg.files) {
  assert.equal(sha(await readFile(join(prefix, 'node_modules', pkg.name, file.path))), file.after)
  sourceFiles.push(`${pkg.name}/${file.path}`)
}
const require = createRequire(join(prefix, 'package.json'))
const agent = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-agent')).href)
const session = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-session')).href)
assert.equal(agent.MBOT_HOST_PRIMITIVES_ABI, before.manifest.id)
assert.equal(session.KNOWN_SESSION_EVENT_TYPES.has('mbot/host-control'), true)

async function checkTypes(args, log) {
  const output = await new Promise((fulfill, reject) => {
    const child = spawn(process.execPath, [join(repo, 'node_modules/typescript/bin/tsc'), ...args], {
      cwd: prefix, env: { PATH: process.env.PATH, LANG: 'C.UTF-8' }, stdio: ['ignore', 'pipe', 'pipe'],
    })
    let result = ''
    child.stdout.on('data', bytes => { result += bytes })
    child.stderr.on('data', bytes => { result += bytes })
    child.on('error', reject)
    child.on('close', async code => {
      await writeFile(join(root, log), result)
      if (code === 0) fulfill(result)
      else reject(new Error(`Type verification failed; inspect ${join(root, log)}`))
    })
  })
  assert.equal(output, '')
}
const publicTypes = join(prefix, 'host-primitives-final-types.mts')
await writeFile(publicTypes, `import { MBOT_HOST_PRIMITIVES_ABI, type Agent } from '@deepseek-ai/dsh-agent';
import { KNOWN_SESSION_EVENT_TYPES, type Session } from '@deepseek-ai/dsh-session';
declare const agent: Agent;
declare const session: Session;
const abi: 'dsh-mbot/host-primitives/rc5-v1' = MBOT_HOST_PRIMITIVES_ABI;
agent.pause(); agent.resume(); const woke: boolean = agent.wake(); agent.disableAgentInstructions();
const paused: boolean = agent.paused; const disabled: boolean = agent.agentInstructionsDisabled;
session.append('mbot/host-control', { abi: 1, paused, agentInstructionsDisabled: disabled });
KNOWN_SESSION_EVENT_TYPES.has('mbot/host-control');
`)
const flags = ['--noEmit', '--skipLibCheck', '--strict', '--module', 'NodeNext', '--moduleResolution', 'NodeNext']
await checkTypes([...flags, '--target', 'ES2022', publicTypes], 'public-types.log')
await checkTypes([...flags, '--allowImportingTsExtensions', '--target', 'ES2024', '--lib', 'ES2024,DOM,ESNext.Disposable',
  '--typeRoots', join(repo, 'node_modules/@types'),
  ...['dsh-agent-loop/src/agent.ts', 'dsh-agent-loop/src/index.ts', 'dsh-agent-instructions/src/index.ts',
    'dsh-session/src/types.ts', 'dsh-session/src/known-event-types.ts'].map(file => join(prefix, 'node_modules/@deepseek-ai', file)),
], 'source-types.log')

const rejectionChecks = []
for (const [relative, mutate, error] of [
  ['node_modules/@deepseek-ai/dsh-agent-loop/lib/index.js', bytes => Buffer.concat([bytes, Buffer.from('\n// deliberate byte mismatch\n')]), /Host\/package tree mismatch/],
  ['node_modules/@deepseek-ai/dsh/package.json', bytes => Buffer.from(bytes.toString().replace('0.2.2-rc.5', '0.2.2-rc.4')), /Host\/package tree mismatch/],
  ['archives/dsh-agent-loop.tgz', bytes => Buffer.concat([bytes, Buffer.from('deliberate archive mismatch')]), /Source archive changed/],
  ['node_modules/@deepseek-ai/dsh-agent/node_modules/zod/package.json', bytes => Buffer.concat([bytes, Buffer.from('\n')]), /Installed dependency tree changed/],
  ['package-lock.json', bytes => Buffer.concat([bytes, Buffer.from('\n')]), /Installed lock mismatch/],
  ['.mbot-host-preparation.json', bytes => Buffer.from(bytes.toString().replace(before.receipt.manifestSha256, '0'.repeat(64))), /Preparation receipt mismatch/],
]) {
  const file = join(prefix, relative), original = await readFile(file), changed = mutate(original)
  assert.notDeepEqual(changed, original)
  try {
    await writeFile(file, changed)
    // Verify names the mismatch. Apply may reject an earlier pristine-package
    // check when considering its fallback; either way it must perform no write.
    await assert.rejects(verifyPreparation(prefix), error)
    await assert.rejects(applyPreparation(prefix))
    assert.deepEqual(await readFile(file), changed, 'Rejection must preserve mismatched evidence')
    rejectionChecks.push(relative)
  } finally { await writeFile(file, original) }
}
const receiptFile = join(prefix, '.mbot-host-preparation.json'), saved = join(root, 'original-receipt.json')
const originalReceipt = await readFile(receiptFile)
try {
  const changed = Buffer.from(JSON.stringify({ ...before.receipt, phase: 'applying' }))
  await writeFile(receiptFile, changed)
  await assert.rejects(applyPreparation(prefix))
  assert.deepEqual(await readFile(receiptFile), changed)
  rejectionChecks.push('incomplete-receipt')
} finally { await writeFile(receiptFile, originalReceipt) }
await rename(receiptFile, saved)
try {
  await symlink(saved, receiptFile)
  await assert.rejects(applyPreparation(prefix), /regular file/)
  assert.equal(await readlink(receiptFile), saved)
  assert.deepEqual(await readFile(saved), originalReceipt)
  rejectionChecks.push('symlinked-receipt')
} finally { await unlink(receiptFile); await rename(saved, receiptFile) }
await assert.rejects(prepareHost(prefix), { code: 'EEXIST' })
rejectionChecks.push('existing-output')
const after = await verifyPreparation(prefix)
assert.deepEqual(after.receipt, before.receipt)
assert.equal((await applyPreparation(prefix)).alreadyApplied, true)
const report = { success: true, runId: process.env.ISSUEQ_RUN_ID ?? null, node: process.version,
  localMaintainedExtension: true, officialUpstream: false, host: before.manifest.hostVersion,
  prefix, nativeReportPath: nativePath, nativeReportSha256: sha(nativeBytes),
  manifestSha256: before.receipt.manifestSha256, installationTreeSha256: after.receipt.installationTreeSha256,
  byteIdenticalToNativeAcceptance: true, sourceFiles, publicExports: ['MBOT_HOST_PRIMITIVES_ABI', 'KNOWN_SESSION_EVENT_TYPES'],
  publicTypes: 'passed', strictNativeSourceTypes: 'passed', rejectionChecks }
await writeFile(join(root, 'report.json'), JSON.stringify(report, null, 2) + '\n')
console.log(JSON.stringify({ success: true, report: join(root, 'report.json') }))
