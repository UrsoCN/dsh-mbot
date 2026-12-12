// Run under the shared validation flock. Packs this exact worktree and runs
// native restart/ack verification using only its byte-compared package code.
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, mkdir, symlink } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
const cwd = fileURLToPath(new URL('../', import.meta.url))
const root = await mkdtemp('/tmp/mbot-outbox-package-')
const run = (command, args, options = {}) => {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options })
  if (result.status !== 0 || result.error) throw new Error(`${command} failed: ${result.error ?? result.stdout + result.stderr}`)
  return result.stdout
}
try {
  const pack = JSON.parse(run('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', root]))[0]
  const artifact = join(root, pack.filename), packageRoot = join(root, 'package')
  await mkdir(packageRoot, { mode: 0o700 })
  run('tar', ['-xzf', artifact, '-C', packageRoot, '--strip-components=1'])
  const required = ['core/outbox/store.js', 'plugin/outbox.js', 'plugin/outbox-transport.js', 'plugin/outbox.d.ts',
    'plugin/runtime.js', 'plugin/runtime.d.ts', 'plugin/mailbox-facade.js', 'docs/messaging/outbox.md', 'docs/messaging/request-replies.md']
  for (const path of required) {
    assert.ok(pack.files.some(file => file.path === path), `Missing ${path}`)
    assert.deepEqual(await readFile(join(packageRoot, path)), await readFile(join(cwd, path)), path)
  }
  const sourceFiles = pack.files.filter(file => /^(?:core|plugin|bin|lib)\//u.test(file.path)).map(file => file.path)
  const sourceHashes = {}
  for (const path of sourceFiles) {
    const bytes = await readFile(join(packageRoot, path))
    assert.deepEqual(bytes, await readFile(join(cwd, path)), path)
    sourceHashes[path] = createHash('sha256').update(bytes).digest('hex')
  }
  assert.ok(pack.files.every(file => !/(?:^|\/)(?:node_modules|\.env|\.issueq|\.git)(?:\/|$)/u.test(file.path)))
  await symlink(join(cwd, 'node_modules'), join(packageRoot, 'node_modules'), 'dir')
  const runtime = await import(pathToFileURL(join(packageRoot, 'plugin/runtime.js')).href)
  assert.equal(typeof runtime.capturedReplyTransport, 'function'); assert.equal(typeof runtime.capturedReplyTarget, 'function')
  assert.equal(typeof runtime.MBotRuntime.prototype.replyOutbox, 'function')
  const typesPath = join(root, 'outbox-types.mts')
  await writeFile(typesPath, `import { capturedReplyTransport, type CapturedReplyController, type OwnerMailbox, type MBotRuntime, type ReplyAcknowledgement } from ${JSON.stringify(join(packageRoot, 'plugin/runtime.js'))};
declare const controller: CapturedReplyController;
declare const mailbox: OwnerMailbox;
declare const runtime: MBotRuntime;
const transport = capturedReplyTransport(controller, { channel: 'qq', accountId: 'fixture', fingerprint: 'hash', route: { eventId: 'event', messageId: 'message', actorId: 'owner', conversationId: 'private', capturedEvidenceHash: 'hash' } });
const outbox = runtime.replyOutbox(mailbox, transport);
const pending = await outbox.enqueue('request');
const outcome: 'completed' | 'failed' | 'cancelled' = pending.audit.outcome;
declare const ack: ReplyAcknowledgement;
await outbox.ack('request', ack);
// @ts-expect-error A model/caller object is not a Host transport capability.
runtime.replyOutbox(mailbox, { target: transport.target });
void outcome;
`)
  run(process.execPath, [join(cwd, 'node_modules/typescript/bin/tsc'), '--noEmit', '--skipLibCheck', '--module', 'NodeNext',
    '--moduleResolution', 'NodeNext', '--target', 'ES2022', typesPath])
  const output = run(process.execPath, ['--test', '--test-name-pattern=^outbox actual Host SIGKILL', 'tests/runtime.test.js'], {
    timeout: 150000, env: { ...process.env, MBOT_OUTBOX_PACKAGE_ROOT: packageRoot },
  })
  await writeFile(join(root, 'native-restart.log'), output)
  const proofLine = output.split('\n').find(line => line.includes('{"mode":"tarball"'))
  assert.ok(proofLine, 'Missing actual package restart evidence')
  const proof = JSON.parse(proofLine.slice(proofLine.indexOf('{')))
  assert.equal(proof.proofs.length, 5); assert.equal(proof.externalMessagesSent, false)
  for (const item of proof.proofs) { assert.equal(item.oldExited, true); assert.equal(item.physicalLocalSends, 1); assert.equal(item.replayModelCalls, 0) }
  const report = { passed: true, sourceCommit: run('git', ['rev-parse', 'HEAD']).trim(),
    artifact, artifactSha256: createHash('sha256').update(await readFile(artifact)).digest('hex'), packageRoot,
    comparedFiles: required, sourceHashes, declarationsChecked: true, native: proof, externalMessagesSent: false }
  await writeFile(join(root, 'report.json'), JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify({ passed: true, sourceCommit: report.sourceCommit, artifactSha256: report.artifactSha256,
    declarationsChecked: true, comparedSourceFiles: sourceFiles.length, realProcessBoundaries: 5,
    externalMessagesSent: false, evidence: join(root, 'report.json') }))
} catch (error) { console.error(`Outbox package evidence retained at ${root}`); throw error }
