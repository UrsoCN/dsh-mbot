import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const source = process.env.MBOT_IM_PACKAGE_ROOT;
if (!source) throw new Error('MBOT_IM_PACKAGE_ROOT must name the rebuilt maintained package');
const mod = path => import(pathToFileURL(join(source, path)).href);
const { QqController } = await mod('src/channels/qq/qq-controller.mjs');
const { QqRuntime } = await mod('src/channels/qq/qq-runtime.mjs');
const { QqConfigStore, deriveQqBotIdentity } = await mod('src/channels/qq/config-store.mjs');
const { QqStateStore } = await mod('src/channels/qq/state-store.mjs');
const { CapturedInboundStore } = await mod('src/channels/shared/external-consumer.mjs');
const { QQBot } = await mod('vendor/qqbot-nodejs/dist/QQBot.js');
const nativeStart = QQBot.prototype.start, nativeStop = QQBot.prototype.stop;
const logger = { error() {}, warn() {}, info() {}, debug() {} };
const reports = [];
after(async () => {
  if (process.env.MBOT_IM_QQ_DRAIN_REPORT) await writeFile(process.env.MBOT_IM_QQ_DRAIN_REPORT,
    JSON.stringify({ passed: reports.length === 8, tests: 8, sdkStartStopUnreplaced: true,
      localHttpAndWebSocket: true, externalTraffic: false, reports }, null, 2) + '\n');
});
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
function gate() { let resolve; return { promise: new Promise(r => resolve = r), resolve }; }
async function until(predicate) {
  const deadline = Date.now() + 12_000;
  while (!predicate()) { if (Date.now() > deadline) throw new Error('Local QQ transport deadline'); await delay(5); }
}
function frame(payload, opcode = 1) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(JSON.stringify(payload));
  const header = body.length < 126 ? Buffer.from([0x80 | opcode, body.length]) : Buffer.from([0x80 | opcode, 126, body.length >> 8, body.length & 255]);
  return Buffer.concat([header, body]);
}

// A local RFC6455 peer deliberately controls close acknowledgement. The SDK's
// actual ws client, start/stop, HTTP token/gateway and background refresh run.
// No SDK method or field is replaced, including token/gateway acquisition.
async function fixture(t) {
  const root = await mkdtemp('/tmp/mbot-im-qq-natural-drain-');
  const holds = {}, allHolds = new Set(), sockets = new Set(), bots = [], runtimes = [], events = [];
  const refusals = [];
  const runtimeLogger = { ...logger, warn(message, code) { if (message === '[dsh-im:qq] inbound refused:') refusals.push(code); } };
  const stats = { connections: 0, gatewayQueries: 0, tokenQueries: 0, closeAcks: 0, standalone: 0 };
  const server = createServer(async (request, response) => {
    const kind = request.url === '/app/getAppAccessToken' ? 'token' : request.url === '/gateway' ? 'gateway' : null;
    if (!kind) { response.writeHead(404); response.end(); return; }
    stats[kind + 'Queries']++;
    const hold = holds[kind];
    if (hold) { delete holds[kind]; hold.entered.resolve(); await hold.release.promise; }
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(kind === 'token' ? { access_token: 'FIXTURE_ONLY_NOT_A_REAL_TOKEN', expires_in: 7200 } : { url: wsUrl }));
  });
  let wsUrl;
  server.on('upgrade', (request, socket, head) => {
    const accept = createHash('sha1').update(request.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    stats.connections++; sockets.add(socket); events.push('socket-open');
    socket.on('error', () => {});
    socket.on('close', () => { sockets.delete(socket); events.push('socket-close'); });
    socket.write(frame({ op: 10, d: { heartbeat_interval: 60_000 } }));
    let buffer = head;
    socket.on('data', data => {
      buffer = Buffer.concat([buffer, data]);
      while (buffer.length >= 2) {
        let length = buffer[1] & 127, offset = 2;
        if (length === 126) { if (buffer.length < 4) return; length = buffer.readUInt16BE(2); offset = 4; }
        if (length === 127) throw new Error('Fixture frame too large');
        const masked = !!(buffer[1] & 128), mask = buffer.subarray(offset, offset + 4);
        if (masked) offset += 4;
        if (buffer.length < offset + length) return;
        const opcode = buffer[0] & 15, payload = Buffer.from(buffer.subarray(offset, offset + length));
        if (masked) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
        buffer = buffer.subarray(offset + length);
        if (opcode === 8) {
          const hold = holds.close; delete holds.close;
          hold?.entered.resolve();
          void (async () => {
            if (hold) await hold.release.promise;
            stats.closeAcks++; events.push('close-ack');
            socket.end(frame(payload, 8));
          })();
        } else if (opcode === 1) {
          const message = JSON.parse(payload.toString());
          if (message.op === 2 || message.op === 6) socket.write(frame({ op: 0, t: 'READY', s: 1,
            d: { session_id: 'LOCAL_FIXTURE_SESSION', user: { id: 'authenticated-qq-fixture' } } }));
        }
      }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`; wsUrl = baseUrl.replace('http:', 'ws:');
  const configPath = join(root, 'config.json'), identity = deriveQqBotIdentity('fixture-app');
  const store = await new QqConfigStore(configPath).load();
  await store.save({ ...identity, appId: 'fixture-app', ownerUserOpenid: 'fixture-owner', consumerMode: 'external-consumer' });
  const state = await new QqStateStore(join(root, 'state.json')).load();
  const credentials = { resolve: async () => {
    const hold = holds.secret;
    if (hold) { delete holds.secret; hold.entered.resolve(); await hold.release.promise; }
    return { value: 'FIXTURE_ONLY_NOT_A_REAL_SECRET' };
  }, set: async () => {}, unset: async () => {} };
  const make = configStore => new QqController({ logger, credentials, configStore, qrAuth: { start() { throw new Error('No QR account'); } },
    createRuntime: async options => {
      events.push('runtime-create');
      const runtime = new QqRuntime({ ...options, state, logger: runtimeLogger, connectTimeoutMs: 3000,
        harness: { ensureRunning() { stats.standalone++; throw new Error('No standalone Harness'); } },
        externalStore: new CapturedInboundStore(join(root, 'evidence')),
        createBot: options => {
          const bot = new QQBot({ ...options, baseUrl, tokenBaseUrl: baseUrl });
          assert.equal(bot.start, nativeStart); assert.equal(bot.stop, nativeStop);
          assert.equal(bot.lifecycleVersion, 1); bots.push(bot); return bot;
        } });
      runtimes.push(runtime); return runtime;
    } });
  let controller = make(store);
  t.after(async () => {
    for (const hold of allHolds) hold.release.resolve();
    await controller.close().catch(() => {});
    for (const socket of sockets) socket.destroy();
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  });
  await controller.initialize(); assert.equal(runtimes.at(-1)?.status.ready, true, controller.status().bots[0]?.error?.message);
  return { root, store, configPath, identity, state, stats, events, bots, runtimes, refusals,
    baseUrl, controller: () => controller,
    hold(kind) { const hold = { entered: gate(), release: gate() }; holds[kind] = hold; allHolds.add(hold); return hold; },
    send(payload) { for (const socket of sockets) socket.write(frame(payload)); },
    async cold() { controller = make(await new QqConfigStore(configPath).load()); await controller.initialize(); return controller; },
    async record(extra) {
      const report = { passed: true, ...stats, ...extra, sdkStartStopUnreplaced: true,
        localHttpAndWebSocket: true, externalTraffic: false, source };
      const path = join(root, 'report.json');
      await writeFile(path, JSON.stringify(report, null, 2) + '\n'); reports.push({ path, ...report });
    },
  };
}

for (const kind of ['gateway', 'token']) {
  test(`natural RECONNECT drains delayed ${kind} before repeated reconnect/rebind`, async t => {
    const f = await fixture(t), old = f.runtimes[0], baseline = f.stats.connections;
    if (kind === 'token') f.bots[0].tokenManager.clearCache();
    const hold = f.hold(kind);
    f.send({ op: 7, d: null }); await hold.entered.promise;
    let settled = false;
    const reconnect = f.controller().reconnectBot(f.identity.botId).then(() => settled = true);
    const rebind = f.controller().bindCredentials({ appId: 'fixture-app', appSecret: 'FIXTURE_ONLY_NOT_A_REAL_SECRET' });
    await delay(150); assert.equal(settled, false); assert.equal(f.runtimes.length, 1);
    assert.equal(f.runtimes[0], old); assert.equal(old.status.qqConnectionState, 'stopping');
    hold.release.resolve(); await reconnect; await rebind;
    assert.equal(f.runtimes.length, 3); assert.equal(f.stats.connections, baseline + 2);
    assert.equal(old.status.qqConnectionState, 'idle'); assert.equal(f.stats.standalone, 0);
    assert.equal(f.store.get(f.identity.botId).consumerMode, 'external-consumer');
    await f.record({ delayed: kind, oldRuntimeRetainedWhilePending: true, noLateOldSocket: true });
  });
}

test('real socket close acknowledgement and late READY/message precede stop and cold consumer ownership', async t => {
  const f = await fixture(t); let delivered = 0;
  const account = await f.controller().describeDeliveryAccount(f.identity.botId);
  const dispose = await f.controller().consumeInbound(f.identity.botId, { expectedFingerprint: account.account.fingerprint,
    onEvent: async () => { delivered++; return { accepted: true }; } });
  f.send({ op: 0, t: 'GROUP_AT_MESSAGE_CREATE', s: 2, d: { id: 'unsupported', timestamp: '2026-12-06T12:00:00Z',
    group_openid: 'fixture-group', author: { member_openid: 'fixture-member' }, content: 'fixture', attachments: [{}], mentions: [] } });
  await until(() => f.refusals.includes('capability-unavailable')); assert.equal(delivered, 0);
  const old = f.runtimes.at(-1), count = f.runtimes.length, hold = f.hold('close');
  let stopped = false; const close = f.controller().close().then(() => stopped = true);
  await hold.entered.promise;
  f.send({ op: 0, t: 'READY', s: 2, d: { session_id: 'LATE', user: { id: 'changed-fixture' } } });
  f.send({ op: 0, t: 'GROUP_AT_MESSAGE_CREATE', s: 3, d: { id: 'late', timestamp: '2026-12-06T12:00:00Z',
    group_openid: 'fixture-group', author: { member_openid: 'fixture-member' }, content: 'fixture', mentions: [] } });
  await delay(150); assert.equal(stopped, false); assert.equal(f.runtimes.length, count);
  assert.equal(old.status.ready, false); assert.equal(delivered, 0);
  hold.release.resolve(); await close; assert.equal(old.status.qqConnectionState, 'idle'); dispose();
  const child = spawn(process.execPath, [fileURLToPath(new URL('./im-platform-qq-cold.mjs', import.meta.url)),
    f.root, f.baseUrl, account.account.fingerprint], { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
  let stdout = '', stderr = '';
  child.stdout.on('data', bytes => stdout += bytes); child.stderr.on('data', bytes => stderr += bytes);
  assert.equal(await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); }), 0, stderr);
  const coldProcess = JSON.parse(stdout); assert.equal(coldProcess.freshOsProcess, true);
  const cold = await f.cold(); assert.equal(f.stats.standalone, 0);
  await assert.rejects(cold.replyChecked(f.identity.botId, {}, 'fixture', { expectedFingerprint: account.account.fingerprint }), { code: 'consumer-unavailable' });
  const coldAccount = await cold.describeDeliveryAccount(f.identity.botId);
  assert.equal(coldAccount.account.fingerprint, account.account.fingerprint);
  const release = await cold.consumeInbound(f.identity.botId, { expectedFingerprint: coldAccount.account.fingerprint, onEvent: async () => ({ accepted: true }) });
  await assert.rejects(cold.consumeInbound(f.identity.botId, { expectedFingerprint: coldAccount.account.fingerprint, onEvent: async () => ({ accepted: true }) }), { code: 'consumer-conflict' });
  release(); await cold.close();
  await f.record({ socketCloseAwaited: true, lateReadyAndMessageRefused: true, coldExclusiveConsumer: true,
    unsupportedAttachmentRefusedBeforeCallback: true, coldProcess });
});

test('cancelled consumer receipt does not drain the still-running actual application callback', async t => {
  const f = await fixture(t), callback = f.hold('application');
  const account = await f.controller().describeDeliveryAccount(f.identity.botId);
  const dispose = await f.controller().consumeInbound(f.identity.botId, { expectedFingerprint: account.account.fingerprint,
    onEvent: async () => { callback.entered.resolve(); await callback.release.promise; return { accepted: true }; } });
  const old = f.runtimes.at(-1), count = f.runtimes.length;
  f.send({ op: 0, t: 'GROUP_AT_MESSAGE_CREATE', s: 2, d: { id: 'callback', timestamp: '2026-12-06T12:00:00Z',
    group_openid: 'fixture-group', author: { member_openid: 'fixture-member' }, content: 'fixture', mentions: [] } });
  await callback.entered.promise;
  let settled = false; const reconnect = f.controller().reconnectBot(f.identity.botId).then(() => settled = true);
  await delay(150); assert.equal(settled, false); assert.equal(f.runtimes.length, count);
  callback.release.resolve(); await reconnect; assert.equal(f.runtimes.length, count + 1);
  assert.equal(old.status.ready, false); dispose();
  await f.record({ actualApplicationCallbackAwaited: true });
});

test('failed actual SDK callback retains Controller Runtime and rejects repeated replacement and close', async t => {
  const f = await fixture(t), entered = gate();
  const account = await f.controller().describeDeliveryAccount(f.identity.botId);
  await f.controller().consumeInbound(f.identity.botId, { expectedFingerprint: account.account.fingerprint,
    onEvent: async () => { entered.resolve(); throw new Error('LOCAL_FIXTURE_CALLBACK_FAILURE'); } });
  const old = f.runtimes.at(-1), count = f.runtimes.length;
  f.send({ op: 0, t: 'GROUP_AT_MESSAGE_CREATE', s: 2, d: { id: 'failure', timestamp: '2026-12-06T12:00:00Z',
    group_openid: 'fixture-group', author: { member_openid: 'fixture-member' }, content: 'fixture', mentions: [] } });
  await entered.promise; await delay(50);
  await assert.rejects(f.controller().reconnectBot(f.identity.botId));
  await assert.rejects(f.controller().reconnectBot(f.identity.botId));
  await assert.rejects(f.controller().close(), /drain incomplete/);
  assert.equal(f.runtimes.length, count); assert.equal(f.runtimes.at(-1), old);
  assert.equal(old.status.qqConnectionState, 'stopping');
  await f.record({ failedCallbackRetainsOriginalRuntime: true });
});

for (const kind of ['token', 'gateway']) {
  test(`native SDK startup stop drains delayed ${kind} without late socket`, async t => {
    const f = await fixture(t), hold = f.hold(kind), before = f.stats.connections;
    const bot = new QQBot({ appId: 'fixture-app', appSecret: 'FIXTURE_ONLY_NOT_A_REAL_SECRET',
      logger, transport: 'websocket', tokenPrefetch: 'sync', baseUrl: f.baseUrl, tokenBaseUrl: f.baseUrl });
    assert.equal(bot.start, nativeStart); assert.equal(bot.stop, nativeStop);
    const start = bot.start(); await hold.entered.promise;
    bot.stop(); let settled = false; const drain = bot.drain().then(() => settled = true);
    await delay(150); assert.equal(settled, false);
    hold.release.resolve(); await start; await drain;
    assert.equal(f.stats.connections, before); assert.equal(bot.tokenManager.isBackgroundRefreshRunning(), false);
    await f.record({ startupDelayed: kind, nativeStartupDrain: true, noLateSocket: true });
  });
}

test('SDK message capture and reentrant queued reply close while reconnect owns the account transition', async t => {
  const f = await fixture(t), entered = gate(); let replyCancelled = false;
  const account = await f.controller().describeDeliveryAccount(f.identity.botId);
  const dispose = await f.controller().consumeInbound(f.identity.botId, { expectedFingerprint: account.account.fingerprint,
    onEvent: async (evidence, { signal }) => {
      entered.resolve();
      try { await f.controller().replyChecked(f.identity.botId, evidence.reply, 'local fixture', { expectedFingerprint: account.account.fingerprint }); }
      catch (error) { assert.equal(error, signal.reason); replyCancelled = true; }
      return { accepted: true };
    } });
  const count = f.runtimes.length, secret = f.hold('secret');
  const reconnect = f.controller().reconnectBot(f.identity.botId); await secret.entered.promise;
  f.send({ op: 0, t: 'GROUP_AT_MESSAGE_CREATE', s: 2, d: { id: 'reentrant', timestamp: '2026-12-06T12:00:00Z',
    group_openid: 'fixture-group', author: { member_openid: 'fixture-member' }, content: 'fixture', mentions: [] } });
  await until(() => f.events.length > 0);
  // Capture must enter onEvent even while the reconnect owns the queue.
  await Promise.race([entered.promise, delay(1000).then(() => { throw new Error('SDK callback deadlocked behind stop transition'); })]);
  assert.equal(f.runtimes.length, count); secret.release.resolve();
  await reconnect; assert.equal(replyCancelled, true); assert.equal(f.runtimes.length, count + 1);
  dispose(); await f.record({ captureWithoutTransitionDeadlock: true, queuedReplyCancelledBeforeDispatch: true });
});
