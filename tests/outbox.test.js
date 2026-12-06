import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, writeFile, chmod, symlink, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { OutboxStore, createOutboxEntry } from '../core/outbox/store.js'
import { capturedReplyTarget } from '../plugin/outbox-transport.js'
import { contextHash } from '../core/conversation/hash.js'

async function fixture() {
  const root = await mkdtemp('/tmp/mbot-outbox-core-')
  const workspace = join(root, 'data'); await mkdir(workspace)
  const target = capturedReplyTarget({ channel: 'telegram', accountId: 'fixture-account', fingerprint: 'a'.repeat(64),
    route: { eventId: 'update-1', messageId: 'message-1', conversationId: 'owner-chat', actorId: 'owner', capturedEvidenceHash: 'b'.repeat(64) } })
  const reply = { schemaVersion: 1, replyId: 'mbot-reply:fixture', requestId: 'request-1', botId: 'bot-1', sessionId: 'session-1', rpcId: 'rpc-1',
    replyRoute: target.replyRoute, text: 'Audited text', commit: 'c'.repeat(40), outcome: 'completed' }
  const audit = { commit: reply.commit, observedHead: reply.commit, outcome: 'completed', meta: 'transcripts/fixture.meta.json', runId: 'run-1' }
  const entry = createOutboxEntry(reply, audit, target)
  const store = new OutboxStore(workspace, { MBOT_STATE_DIR: join(root, 'state') })
  return { root, workspace, target, reply, audit, entry, store }
}

test('outbox storage keeps route/hash/ack across a new reader and rejects conflicting enrollment', async () => {
  const f = await fixture()
  await f.store.transaction(f.entry.identity, async tx => {
    await tx.enroll(f.entry); await tx.advance('claimed', { attemptId: 'attempt-1' })
    await tx.advance('delivered', { attemptId: 'attempt-1', verification: 'captured-route-v1', platformContractVersion: 2, receipt: { messageId: 'provider-1' } })
    await tx.advance('acked', { replyId: f.reply.replyId, replyHash: f.entry.replyHash, targetHash: f.entry.targetHash, attemptId: 'attempt-1', receipt: { messageId: 'provider-1' } })
  })
  const cold = new OutboxStore(f.workspace, { MBOT_STATE_DIR: join(f.root, 'state') })
  assert.equal((await cold.inspect(f.entry.identity)).phase, 'acked')
  await assert.rejects(cold.transaction(f.entry.identity, tx => tx.enroll(createOutboxEntry({ ...f.reply, text: 'changed' }, f.audit, f.target))), /different outbox/)
  assert.equal((await cold.inspect(f.entry.identity)).phase, 'acked')
})

test('outbox reuses a durable stage intent and rejects a missing earlier stage or anchor', async () => {
  const f = await fixture()
  await f.store.transaction(f.entry.identity, async tx => {
    await tx.enroll(f.entry); await tx.advance('claimed', { attemptId: 'attempt-1' })
    await tx.advance('uncertain', { attemptId: 'attempt-1', reason: 'transport-unknown' })
  })
  const directory = await f.store.location(f.entry.identity)
  await unlink(join(directory, 'stage-0000000002.json'))
  assert.equal((await f.store.inspect(f.entry.identity)).phase, 'uncertain', 'Complete anchored intent is reusable')
  await f.store.transaction(f.entry.identity, () => {})
  assert.equal(JSON.parse(await readFile(join(directory, 'stage-0000000002.json'))).phase, 'uncertain')
  await unlink(join(directory, 'stage-0000000001.json'))
  await assert.rejects(f.store.inspect(f.entry.identity), /Missing outbox stage/)
})

test('outbox rejects route tampering, version downgrade, unsafe files and overlapping state', async () => {
  const f = await fixture()
  await f.store.transaction(f.entry.identity, tx => tx.enroll(f.entry))
  const directory = await f.store.location(f.entry.identity), path = join(directory, 'entry.json')
  const changed = structuredClone(f.entry); changed.target.route.actorId = 'another-user'
  const { entryHash, ...body } = changed; changed.entryHash = contextHash(body)
  await writeFile(path, JSON.stringify(changed))
  await assert.rejects(f.store.inspect(f.entry.identity), /identity changed/)
  await writeFile(path, JSON.stringify({ ...f.entry, version: 0 }))
  await assert.rejects(f.store.inspect(f.entry.identity), /Unsupported outbox/)
  await writeFile(path, JSON.stringify(f.entry)); await chmod(path, 0o644)
  await assert.rejects(f.store.inspect(f.entry.identity), /Unsafe outbox/)
  await unlink(path); await symlink(join(f.root, 'other'), path)
  await assert.rejects(f.store.inspect(f.entry.identity))
  assert.throws(() => new OutboxStore(f.workspace, { MBOT_STATE_DIR: join(f.workspace, 'state') }), /outside/)
})

test('an active delivery keeps its kernel lock and inspect can observe its durable claim', async () => {
  const f = await fixture(), entered = Promise.withResolvers(), release = Promise.withResolvers()
  const working = f.store.transaction(f.entry.identity, async tx => {
    await tx.enroll(f.entry); await tx.advance('claimed', { attemptId: 'live-attempt' }); entered.resolve(); await release.promise
  })
  await entered.promise
  try {
    assert.equal((await f.store.inspect(f.entry.identity)).phase, 'claimed')
    await assert.rejects(f.store.transaction(f.entry.identity, () => {}), { code: 'MBOT_LOCK_BUSY' })
  } finally { release.resolve(); await working }
})
