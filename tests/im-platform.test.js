import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, readdir, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { normalizeTelegramExternal, normalizeQqExternal, accountFingerprint, CapturedInboundStore,
  ExternalConsumerController } from '../patches/dsh-im-mbot-v1/external-consumer.mjs';
const identity = { id: '900', username: 'mbot_fixture' };
const account = { botId: 'fixture', identity, fingerprint: accountFingerprint('telegram', 'fixture', identity) };
const update = () => ({ update_id: 41, message: { message_id: 12, date: 1800000000,
  from: { id: 11, is_bot: false }, chat: { id: -22, type: 'supergroup' }, message_thread_id: 5,
  text: '@mbot_fixture @源 hello', entities: [{ type: 'mention', offset: 0, length: 13 }] } });
async function temporary(t) { const path = await mkdtemp(join(tmpdir(), 'mbot-im-contract-')); t.after(() => rm(path, { recursive: true, force: true })); return path; }
test('Telegram captures authenticated sender, mention entity and topic without body alias identity', () => {
  const evidence = normalizeTelegramExternal(update(), account);
  assert.equal(evidence.actor.id, '11'); assert.equal(evidence.conversation.id, '-22');
  assert.equal(evidence.reply.threadId, '5'); assert.equal(evidence.mentionedAccount, true);
  assert.equal(evidence.mentions.length, 1); assert.equal(evidence.version, 1);
  assert.equal(evidence.platformContractVersion, 2); assert.match(evidence.source.hash, /^[a-f0-9]{64}$/);
  const unmentioned = update(); unmentioned.message.entities = [];
  assert.equal(normalizeTelegramExternal(unmentioned, account).mentionedAccount, false);
});
test('Telegram refuses anonymous, forwarded, edited, attachment and invalid topic evidence', () => {
  for (const change of [m => m.sender_chat = { id: -1 }, m => m.forward_origin = {}, m => m.voice = {},
    m => m.from.is_bot = true, m => m.message_thread_id = -1, m => m.entities[0].length = 999]) {
    const value = update(); change(value.message); assert.throws(() => normalizeTelegramExternal(value, account));
  }
  assert.throws(() => normalizeTelegramExternal({ update_id: 41, edited_message: update().message }, account), { code: 'capability-unavailable' });
});
test('QQ trusts raw SDK event identity and preserves original text before middleware', () => {
  const raw = { id: 'qq-message', timestamp: '2026-12-06T12:00:00Z', group_openid: 'group-fixture',
    author: { member_openid: 'member-fixture' }, content: '@源 @u 原文 <faceType=1>', mentions: [{ id: '900', is_you: true }] };
  const message = { rawEventType: 'GROUP_AT_MESSAGE_CREATE', kind: 'group', messageId: raw.id,
    senderId: raw.author.member_openid, groupOpenid: raw.group_openid, content: 'transformed', raw };
  const evidence = normalizeQqExternal(message, { ...account, fingerprint: accountFingerprint('qq', 'fixture', identity) });
  assert.equal(evidence.text, raw.content); assert.equal(evidence.actor.id, 'member-fixture'); assert.equal(evidence.mentionedAccount, true);
  assert.throws(() => normalizeQqExternal({ ...message, senderId: 'forged' }, account), { code: 'invalid-inbound' });
  assert.throws(() => normalizeQqExternal({ ...message, raw: { ...raw, attachments: [{}] } }, account), { code: 'capability-unavailable' });
  assert.throws(() => normalizeQqExternal({ ...message, rawEventType: 'AT_MESSAGE_CREATE' }, account), { code: 'capability-unavailable' });
});
test('captured route is durable, immutable and rejects redirect or uncaptured reply', async t => {
  const path = await temporary(t), store = new CapturedInboundStore(path);
  const sealed = await store.capture(normalizeTelegramExternal(update(), account)); await store.accept(sealed);
  const restarted = new CapturedInboundStore(path); let sends = 0;
  const send = async evidence => { sends++; assert.equal(evidence.reply.threadId, '5'); return { id: 'receipt' }; };
  await assert.rejects(restarted.reply('telegram', 'fixture', account.fingerprint,
    { ...sealed.reply, conversationId: 'another' }, 'reply', send), { code: 'invalid-target' });
  await assert.rejects(restarted.reply('telegram', 'fixture', account.fingerprint,
    { ...sealed.reply, capturedEvidenceHash: undefined }, 'reply', send), { code: 'bad-request' });
  assert.equal(sends, 0);
  const result = await restarted.reply('telegram', 'fixture', account.fingerprint, sealed.reply, 'reply', send);
  assert.equal(result.deliveryOutcome, 'confirmed');
  assert.deepEqual(await restarted.reply('telegram', 'fixture', account.fingerprint, sealed.reply, 'reply', send), result);
  assert.equal(sends, 1);
  await assert.rejects(restarted.reply('telegram', 'fixture', account.fingerprint, sealed.reply, 'different', send), { code: 'reply-conflict' });
});
test('unknown send and crash after dispatch marker never invoke the platform twice', async t => {
  const path = await temporary(t), store = new CapturedInboundStore(path);
  const sealed = await store.capture(normalizeTelegramExternal(update(), account)); await store.accept(sealed);
  let sends = 0;
  const send = async () => { sends++; throw new Error('connection lost after send'); };
  assert.equal((await store.reply('telegram', 'fixture', account.fingerprint, sealed.reply, 'reply', send)).deliveryOutcome, 'unknown');
  const resultFile = (await readdir(path)).find(name => name.endsWith('.result.json')); await rm(join(path, resultFile));
  assert.equal((await new CapturedInboundStore(path).reply('telegram', 'fixture', account.fingerprint, sealed.reply, 'reply', send)).deliveryOutcome, 'unknown');
  assert.equal(sends, 1);
});
test('source collision, tampered evidence and symlink stores are rejected', async t => {
  const path = await temporary(t), store = new CapturedInboundStore(path), original = normalizeTelegramExternal(update(), account);
  const sealed = await store.capture(original); await store.accept(sealed);
  await assert.rejects(store.capture({ ...original, text: 'altered' }), { code: 'evidence-conflict' });
  const file = join(path, (await readdir(path)).find(name => name.endsWith('.event.json')));
  const record = JSON.parse(await readFile(file, 'utf8')); record.evidence.actor.id = 'forged'; await writeFile(file, JSON.stringify(record));
  await assert.rejects(store.reply('telegram', 'fixture', account.fingerprint, sealed.reply, 'reply', async () => ({ id: 'no' })), { code: 'invalid-target' });
  const parent = await temporary(t); await symlink(path, join(parent, 'link'));
  await assert.rejects(new CapturedInboundStore(join(parent, 'link')).capture(original), { code: 'unsafe-evidence-path' });
});
test('consumer persists takeover, drains standalone and remains exclusive after disposal/restart', async t => {
  const path = await temporary(t), events = []; let config = { botId: 'fixture', consumerMode: 'standalone' };
  let generation = 0, runtime, controller;
  const create = () => ({ generation: ++generation, status: { ready: true }, externalStore: new CapturedInboundStore(path), externalAccount: async () => account });
  runtime = create(); let stopped = 0;
  controller = new ExternalConsumerController({ channel: 'telegram', closed: () => false, config: () => config, runtime: () => runtime,
    transition: async (_, action) => action(), save: async next => config = next,
    stop: async () => { stopped++; runtime.status.ready = false; }, start: async () => runtime = create(), normalize: normalizeTelegramExternal });
  const dispose = await controller.consume('fixture', { expectedFingerprint: account.fingerprint, onEvent: async event => { events.push(event); return { accepted: true }; } });
  assert.equal(config.consumerMode, 'external-consumer'); assert.equal(stopped, 1);
  await assert.rejects(controller.consume('fixture', { expectedFingerprint: account.fingerprint, onEvent: async () => ({ accepted: true }) }), { code: 'consumer-conflict' });
  await controller.accept('fixture', runtime, update()); assert.equal(events.length, 1);
  const old = runtime; runtime = create(); await assert.rejects(controller.accept('fixture', old, update()), { code: 'consumer-unavailable' });
  dispose(); assert.equal(config.consumerMode, 'external-consumer');
  await assert.rejects(controller.accept('fixture', runtime, update()), { code: 'consumer-unavailable' });
  assert.throws(() => controller.history(), { code: 'capability-unavailable' });
});
test('cancellation after persisting external mode still drains the old standalone consumer', async () => {
  let config = { consumerMode: 'standalone' }, stopped = false, started = false;
  const signal = new AbortController(), runtime = { status: { ready: true }, externalAccount: async () => account };
  const controller = new ExternalConsumerController({ channel: 'telegram', closed: () => false,
    config: () => config, runtime: () => runtime, transition: async (_, action) => action(),
    save: async next => { config = next; signal.abort(new Error('cancel fixture')); return next; },
    stop: async () => { stopped = true; runtime.status.ready = false; }, start: async () => { started = true; }, normalize: normalizeTelegramExternal });
  await assert.rejects(controller.consume('fixture', { expectedFingerprint: account.fingerprint,
    signal: signal.signal, onEvent: async () => ({ accepted: true }) }));
  assert.equal(config.consumerMode, 'external-consumer'); assert.equal(stopped, true); assert.equal(started, false);
});
test('cached reply receipt must remain bound to the original evidence and body', async t => {
  const path = await temporary(t), store = new CapturedInboundStore(path);
  const evidence = await store.capture(normalizeTelegramExternal(update(), account)); await store.accept(evidence);
  let calls = 0;
  const send = async () => { calls++; return { id: 'receipt' }; };
  await store.reply('telegram', 'fixture', account.fingerprint, evidence.reply, 'reply', send);
  const file = join(path, (await readdir(path)).find(name => name.endsWith('.result.json')));
  const result = JSON.parse(await readFile(file, 'utf8')); result.evidenceHash = 'another'; await writeFile(file, JSON.stringify(result));
  await assert.rejects(store.reply('telegram', 'fixture', account.fingerprint, evidence.reply, 'reply', send), { code: 'invalid-receipt' });
  assert.equal(calls, 1);
});
