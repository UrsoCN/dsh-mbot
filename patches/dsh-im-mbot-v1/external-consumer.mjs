// Maintained MBot contract; not an upstream dsh-im 5.12.0 capability.
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, lstat, open, link, unlink } from 'node:fs/promises';
import { resolve, dirname, join, parse } from 'node:path';

export function refusal(code) { return Object.assign(new Error(code), { code }); }
function awaitWithAbort(task, signal) {
  if (!signal) return task;
  let abort;
  const cancelled = new Promise((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
  return Promise.race([task, cancelled]).finally(() => signal.removeEventListener('abort', abort));
}
export function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort()
    .map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  if (value === undefined) throw refusal('invalid-inbound');
  return JSON.stringify(value);
}
export const digest = value => createHash('sha256').update(canonical(value)).digest('hex');
const id = value => typeof value === 'string' && value.length > 0 && value.length <= 512 ? value : null;
const numberId = value => Number.isSafeInteger(value) && value !== 0 ? String(value) : null;
const time = value => {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.getTime() <= 0) throw refusal('invalid-inbound');
  return date.toISOString();
};
export function accountFingerprint(channel, botId, identity) {
  return digest({ version: 1, channel, botId, identity });
}
export function normalizeConsumerMode(value) {
  if (value !== undefined && !['standalone', 'external-consumer'].includes(value))
    throw refusal('invalid-consumer-mode');
  return value ?? 'standalone';
}
function envelope(channel, botId, fingerprint, eventId, messageId, actorId, conversation, at, text, mentions, source, extra = {}) {
  if (!id(eventId) || !id(messageId) || !id(actorId) || !id(conversation.id)
    || !/^[a-f0-9]{64}$/.test(fingerprint) || typeof text !== 'string' || !text.trim() || text.length > 16000)
    throw refusal('invalid-inbound');
  if (canonical(source).length > 131072) throw refusal('invalid-inbound');
  return { version: 1, platformContractVersion: 2, channel, botId, fingerprint, eventId, messageId,
    actor: { kind: 'user', id: actorId }, conversation, at, text, mentions,
    source: { kind: 'authenticated-provider-event', hash: digest(source), payload: structuredClone(source) },
    reply: { eventId, messageId, conversationId: conversation.id, actorId, ...extra },
    replay: { kind: channel === 'telegram' ? 'poll-cursor-after-acceptance' : 'provider-redelivery',
      resumeCursor: channel === 'telegram', gapPossible: true },
    mentionedAccount: mentions.some(mention => mention.isAccount === true),
  };
}
export function normalizeTelegramExternal(update, { botId, fingerprint, identity }) {
  if (!Number.isSafeInteger(update?.update_id) || update.update_id < 0) throw refusal('invalid-inbound');
  // Edited/channel/anonymous/forwarded updates and all attachments are outside this contract.
  const message = update.message;
  if (!message || !['private', 'group', 'supergroup'].includes(message.chat?.type)) throw refusal('capability-unavailable');
  if (message.sender_chat || message.forward_origin || message.forward_from || message.forward_from_chat
    || message.from?.is_bot !== false) throw refusal('invalid-inbound');
  if (['photo', 'document', 'audio', 'video', 'voice', 'sticker', 'animation', 'contact', 'location', 'poll']
    .some(key => message[key] !== undefined) || typeof message.text !== 'string') throw refusal('capability-unavailable');
  const actorId = numberId(message.from?.id), chatId = numberId(message.chat.id), messageId = numberId(message.message_id);
  if (!actorId || !chatId || !messageId || message.message_id < 1 || !Number.isSafeInteger(message.date)
    || (message.chat.type === 'private' && chatId !== actorId)) throw refusal('invalid-inbound');
  if (message.entities !== undefined && (!Array.isArray(message.entities) || message.entities.length > 100)) throw refusal('invalid-inbound');
  const mentions = [];
  for (const entity of message.entities ?? []) {
    if (!['mention', 'text_mention'].includes(entity.type)) continue;
    if (!Number.isInteger(entity.offset) || !Number.isInteger(entity.length) || entity.offset < 0
      || entity.length <= 0 || entity.offset + entity.length > message.text.length) throw refusal('invalid-inbound');
    const key = message.text.slice(entity.offset, entity.offset + entity.length);
    if (entity.type === 'text_mention') {
      const mentionId = numberId(entity.user?.id);
      if (!mentionId) throw refusal('invalid-inbound');
      mentions.push({ id: mentionId, key, offset: entity.offset, length: entity.length, isAccount: mentionId === identity.id });
    } else {
      if (!/^@[a-z0-9_]{1,32}$/i.test(key)) throw refusal('invalid-inbound');
      // A username mention identifies a username, never an arbitrary numeric account.
      mentions.push({ username: key.slice(1), key, offset: entity.offset, length: entity.length,
        isAccount: key.slice(1).toLowerCase() === identity.username?.toLowerCase() });
    }
  }
  let extra = {};
  if (message.message_thread_id !== undefined) {
    const threadId = numberId(message.message_thread_id);
    if (!threadId || message.message_thread_id < 1 || message.chat.type !== 'supergroup') throw refusal('invalid-inbound');
    extra = { threadId };
  }
  return envelope('telegram', botId, fingerprint, String(update.update_id), messageId, actorId,
    { kind: message.chat.type === 'private' ? 'dm' : 'group', id: chatId }, time(message.date * 1000),
    message.text, mentions, update, extra);
}
export function normalizeQqExternal(message, { botId, fingerprint, identity }) {
  const type = message?.rawEventType, raw = message?.raw;
  if (!['C2C_MESSAGE_CREATE', 'GROUP_AT_MESSAGE_CREATE', 'GROUP_MESSAGE_CREATE'].includes(type) || !raw)
    throw refusal('capability-unavailable');
  if (raw.attachments?.length || raw.msg_elements?.length || (raw.message_type !== undefined && raw.message_type !== 0))
    throw refusal('capability-unavailable');
  if (raw.author?.bot === true) throw refusal('invalid-inbound');
  const group = type !== 'C2C_MESSAGE_CREATE';
  const actorId = id(group ? raw.author?.member_openid : raw.author?.user_openid);
  const conversationId = group ? id(raw.group_openid) : actorId;
  if (!actorId || !conversationId || !id(raw.id) || message.messageId !== raw.id
    || message.senderId !== actorId || message.kind !== (group ? 'group' : 'c2c')
    || (group && message.groupOpenid !== conversationId)) throw refusal('invalid-inbound');
  if (raw.mentions !== undefined && (!Array.isArray(raw.mentions) || raw.mentions.length > 100)) throw refusal('invalid-inbound');
  const mentions = (raw.mentions ?? []).map(mention => {
    const mentionId = id(mention.member_openid ?? mention.user_openid ?? mention.id);
    if (!mentionId || mention.scope === 'all') throw refusal('capability-unavailable');
    return { id: mentionId, isAccount: mention.is_you === true || mentionId === identity.id };
  });
  const evidence = envelope('qq', botId, fingerprint, `${type}:${raw.id}`, raw.id, actorId,
    { kind: group ? 'group' : 'dm', id: conversationId }, time(raw.timestamp), raw.content, mentions,
    { eventType: type, raw });
  // Gateway event kind is platform evidence of addressing; body aliases are not.
  evidence.mentionedAccount ||= type === 'GROUP_AT_MESSAGE_CREATE';
  return evidence;
}

async function privateDirectory(path) {
  path = resolve(path);
  const parts = path.slice(parse(path).root.length).split('/');
  let current = parse(path).root;
  for (const part of parts) {
    current = join(current, part);
    try { if ((await lstat(current)).isSymbolicLink()) throw refusal('unsafe-evidence-path'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  await mkdir(path, { recursive: true, mode: 0o700 });
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid()
    || (stat.mode & 0o077)) throw refusal('unsafe-evidence-path');
}
async function safeRead(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw refusal('unsafe-evidence-path');
    return await file.readFile('utf8');
  } finally { await file.close(); }
}
async function publish(path, value) {
  const data = canonical(value) + '\n', temporary = path + '.' + randomUUID();
  const file = await open(temporary, 'wx', 0o600);
  try { await file.writeFile(data); await file.sync(); } finally { await file.close(); }
  try {
    try { await link(temporary, path); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (await safeRead(path) !== data) throw refusal('evidence-conflict');
    }
    const directory = await open(dirname(path), 'r');
    try { await directory.sync(); } finally { await directory.close(); }
  } finally { await unlink(temporary); }
}
export class CapturedInboundStore {
  #path;
  constructor(path) { this.#path = resolve(path); }
  #key(evidence) { return digest({ channel: evidence.channel, botId: evidence.botId, fingerprint: evidence.fingerprint, eventId: evidence.eventId }); }
  async capture(evidence) {
    await privateDirectory(this.#path);
    const hash = digest(evidence), sealed = structuredClone(evidence);
    sealed.reply.capturedEvidenceHash = hash;
    await publish(join(this.#path, this.#key(evidence) + '.event.json'), { hash, evidence: sealed });
    return sealed;
  }
  async accept(evidence) {
    await publish(join(this.#path, this.#key(evidence) + '.accepted.json'), { hash: evidence.reply.capturedEvidenceHash });
  }
  async reply(channel, botId, fingerprint, route, text, send, signal) {
    signal?.throwIfAborted();
    if (!/^[a-f0-9]{64}$/.test(route?.capturedEvidenceHash ?? '') || !id(route.eventId)
      || typeof text !== 'string' || !text.trim() || text.length > 4000) throw refusal('bad-request');
    await privateDirectory(this.#path);
    const key = this.#key({ channel, botId, fingerprint, eventId: route.eventId });
    const record = JSON.parse(await safeRead(join(this.#path, key + '.event.json')));
    const evidence = structuredClone(record.evidence);
    delete evidence.reply.capturedEvidenceHash;
    if (digest(evidence) !== record.hash || record.hash !== route.capturedEvidenceHash
      || canonical(record.evidence.reply) !== canonical(route) || evidence.fingerprint !== fingerprint
      || evidence.channel !== channel || evidence.botId !== botId) throw refusal('invalid-target');
    const accepted = JSON.parse(await safeRead(join(this.#path, key + '.accepted.json')));
    if (accepted.hash !== record.hash) throw refusal('invalid-target');
    const attemptPath = join(this.#path, key + '.attempt.json'), resultPath = join(this.#path, key + '.result.json');
    const attempt = { version: 1, evidenceHash: record.hash, textHash: digest(text) };
    let claimed = false;
    const temporary = attemptPath + '.' + randomUUID();
    await publish(temporary, attempt);
    try { await link(temporary, attemptPath); claimed = true; }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    finally { await unlink(temporary); }
    const directory = await open(this.#path, 'r');
    try { await directory.sync(); } finally { await directory.close(); }
    if (!claimed) {
      if (canonical(JSON.parse(await safeRead(attemptPath))) !== canonical(attempt)) throw refusal('reply-conflict');
      try {
        const saved = JSON.parse(await safeRead(resultPath));
        if (saved.version !== 1 || saved.evidenceHash !== attempt.evidenceHash || saved.textHash !== attempt.textHash
          || !['confirmed', 'unknown'].includes(saved.deliveryOutcome)
          || saved.sent !== (saved.deliveryOutcome === 'confirmed')
          || (saved.sent && !id(saved.receipt?.messageId))) throw refusal('invalid-receipt');
        return saved;
      }
      catch (error) { if (error.code !== 'ENOENT') throw error; return { sent: false, deliveryOutcome: 'unknown' }; }
    }
    let result;
    try {
      signal?.throwIfAborted();
      const receipt = await send(record.evidence, text, signal);
      if (!id(receipt?.id)) throw refusal('send-result-unknown');
      result = { sent: true, deliveryOutcome: 'confirmed', receipt: { messageId: String(receipt.id) },
        verification: 'captured-route-v1', platformContractVersion: 2 };
    } catch {
      // Dispatch may have reached the platform. No automatic second send.
      result = { sent: false, deliveryOutcome: 'unknown' };
    }
    result = { ...attempt, ...result };
    await publish(resultPath, result);
    return result;
  }
}

export class ExternalConsumerController {
  #options;
  #entries = new Map();
  #callbacks = new WeakMap();
  #callbackErrors = new WeakMap();
  async drainRuntime(runtime) {
    const tasks = this.#callbacks.get(runtime);
    while (tasks?.size) await Promise.allSettled([...tasks]);
    const error = this.#callbackErrors.get(runtime);
    if (error) throw error;
  }
  constructor(options) { this.#options = options; }
  #assert(botId, runtime, expectedFingerprint) {
    const o = this.#options;
    if (o.closed() || !runtime || o.runtime(botId) !== runtime) throw refusal('consumer-unavailable');
    if (expectedFingerprint !== undefined) {
      if (!runtime.status?.ready) throw refusal('consumer-unavailable');
      if (o.config(botId)?.consumerMode !== 'external-consumer') throw refusal('consumer-unavailable');
      const entry = this.#entries.get(botId);
      if (!entry) throw refusal('consumer-unavailable');
      if (entry.fingerprint !== expectedFingerprint) throw refusal('account-changed');
      return entry;
    }
  }
  async #account(botId, runtime) {
    this.#assert(botId, runtime);
    const account = await runtime.externalAccount();
    this.#assert(botId, runtime);
    return account;
  }
  describe(botId) {
    const o = this.#options;
    return o.transition(botId, async () => {
      const account = await this.#account(botId, o.runtime(botId));
      return { version: 1, platformContractVersion: 2, channel: o.channel, botId,
        account: { fingerprint: account.fingerprint }, connected: o.runtime(botId)?.status?.ready === true,
        capabilities: ['exclusive-text-consumer', 'reply-text-checked'],
        replyVerification: 'captured-route-v1', history: false, attachments: [] };
    });
  }
  consume(botId, { expectedFingerprint, onEvent, signal } = {}) {
    const o = this.#options;
    return o.transition(botId, async () => {
      signal?.throwIfAborted();
      if (typeof onEvent !== 'function' || !/^[a-f0-9]{64}$/.test(expectedFingerprint ?? '')) throw refusal('bad-request');
      if (this.#entries.has(botId)) throw refusal('consumer-conflict');
      const account = await this.#account(botId, o.runtime(botId));
      if (account.fingerprint !== expectedFingerprint) throw refusal('account-changed');
      const controller = new AbortController();
      const entry = { fingerprint: expectedFingerprint, controller, onEvent };
      const dispose = () => {
        if (this.#entries.get(botId) === entry) this.#entries.delete(botId);
        controller.abort(refusal('consumer-unavailable'));
        signal?.removeEventListener('abort', dispose);
      };
      entry.dispose = dispose;
      this.#entries.set(botId, entry);
      signal?.addEventListener('abort', dispose, { once: true });
      try {
        signal?.throwIfAborted();
        const config = o.config(botId);
        const saved = await o.save({ ...config, consumerMode: 'external-consumer' });
        // Once mode is persisted the previous standalone consumer must drain,
        // including cancellation or missing credentials during the transition.
        await o.stop(botId);
        signal?.throwIfAborted();
        await o.start(saved);
        signal?.throwIfAborted();
        const current = await this.#account(botId, o.runtime(botId));
        if (current.fingerprint !== expectedFingerprint) throw refusal('account-changed');
        return dispose;
      } catch (error) { dispose(); throw error; }
    });
  }
  async accept(botId, runtime, event, { signal } = {}) {
    const o = this.#options;
    // Read/capture the fixed Runtime without acquiring its transition queue.
    // A stop owns that queue while joining SDK callbacks. Repeated identity,
    // readiness and abort checks guard each async boundary instead of making
    // the callback wait behind the very stop that is trying to drain it.
    const prepared = await (async () => {
      signal?.throwIfAborted();
      const entry = this.#entries.get(botId);
      if (!entry) throw refusal('consumer-unavailable');
      this.#assert(botId, runtime, entry.fingerprint);
      const account = await this.#account(botId, runtime);
      if (account.fingerprint !== entry.fingerprint) throw refusal('account-changed');
      const deliverySignal = signal ? AbortSignal.any([signal, entry.controller.signal]) : entry.controller.signal;
      deliverySignal.throwIfAborted();
      const normalized = o.normalize(event, { botId, ...account });
      const evidence = await runtime.externalStore.capture(normalized);
      this.#assert(botId, runtime, entry.fingerprint);
      return { entry, evidence, deliverySignal };
    })();
    const { entry, evidence, deliverySignal } = prepared;
    let abort;
    const cancelled = new Promise((_, reject) => {
      abort = () => reject(deliverySignal.reason);
      deliverySignal.addEventListener('abort', abort, { once: true });
      if (deliverySignal.aborted) abort();
    });
    try {
      deliverySignal.throwIfAborted();
      const callback = Promise.resolve().then(() => { deliverySignal.throwIfAborted(); return entry.onEvent(structuredClone(evidence), { signal: deliverySignal }); });
      let tasks = this.#callbacks.get(runtime);
      if (!tasks) this.#callbacks.set(runtime, tasks = new Set());
      tasks.add(callback);
      callback.then(() => tasks.delete(callback), error => {
        if (!(deliverySignal.aborted && error === deliverySignal.reason)) this.#callbackErrors.set(runtime, error);
        tasks.delete(callback);
      });
      const result = await Promise.race([callback, cancelled]);
      deliverySignal.throwIfAborted();
      this.#assert(botId, runtime, entry.fingerprint);
      if (result?.accepted !== true) throw refusal('ingress-not-accepted');
      await runtime.externalStore.accept(evidence);
      return { accepted: true };
    } finally { deliverySignal.removeEventListener('abort', abort); }
  }
  reply(botId, route, text, { expectedFingerprint, signal } = {}) {
    const o = this.#options;
    const original = o.runtime(botId), originalEntry = this.#entries.get(botId);
    const signals = [signal, original?.externalSignal, originalEntry?.controller.signal].filter(Boolean);
    const requestSignal = signals.length ? AbortSignal.any(signals) : undefined;
    const task = o.transition(botId, async () => {
      requestSignal?.throwIfAborted();
      const runtime = o.runtime(botId), entry = this.#assert(botId, runtime, expectedFingerprint);
      if (runtime !== original || entry !== originalEntry) throw refusal('consumer-unavailable');
      if (!entry || !/^[a-f0-9]{64}$/.test(expectedFingerprint ?? '')) throw refusal('bad-request');
      const account = await this.#account(botId, runtime);
      if (account.fingerprint !== expectedFingerprint) throw refusal('account-changed');
      const deliverySignal = requestSignal ?? entry.controller.signal;
      return runtime.externalStore.reply(o.channel, botId, expectedFingerprint, structuredClone(route), text,
        (evidence, body, sendSignal) => runtime.replyFromCaptured(evidence, body, sendSignal), deliverySignal);
    });
    // The unstarted queued send still checks the captured abort before doing
    // any work. Its caller can close promptly during a draining transition.
    return awaitWithAbort(task, requestSignal);
  }
  history() { throw refusal('capability-unavailable'); }
  has(botId) { return this.#entries.has(botId); }
  remove(botId) { this.#entries.get(botId)?.dispose(); }
  close() { for (const entry of this.#entries.values()) entry.dispose(); }
}
