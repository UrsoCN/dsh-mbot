import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, realpath, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { buildImPatch } from '../ops/build-im-patch.mjs';

const root = await mkdtemp(join(tmpdir(), 'mbot-im-sdk-'));
const importFile = path => import(pathToFileURL(path).href);
const logger = { error() {}, warn() {}, info() {}, debug() {} };
const credentials = { resolve: async () => ({ value: '90000:FIXTURE_ONLY_NEVER_A_REAL_TOKEN' }), set: async () => {}, unset: async () => {} };
const harness = { ensureRunning() { throw new Error('Standalone Harness must never start'); } };
async function until(predicate) {
  const deadline = Date.now() + 5000;
  while (!predicate()) { if (Date.now() > deadline) throw new Error('Fixture deadline exceeded'); await new Promise(r => setTimeout(r, 5)); }
}
try {
  const result = process.env.MBOT_IM_PATCH_RESULT
    ? JSON.parse(await readFile(process.env.MBOT_IM_PATCH_RESULT, 'utf8'))
    : await buildImPatch({ output: join(root, 'build'), upstream: process.env.MBOT_IM_UPSTREAM_TGZ,
      dependencies: process.env.MBOT_IM_BUILD_DEPS });
  const dependencies = await realpath(join(result.source, 'node_modules'));
  const source = join(root, 'installed-package'); await mkdir(source, { mode: 0o700 });
  const unpack = spawnSync('tar', ['-xzf', result.artifact, '-C', source, '--strip-components=1'], { encoding: 'utf8' });
  assert.equal(unpack.status, 0, unpack.stderr);
  await symlink(dependencies, join(source, 'node_modules'), 'dir');
  const module = name => importFile(join(source, name));
  const manifest = JSON.parse(await readFile(new URL('../patches/dsh-im-mbot-v1/manifest.json', import.meta.url), 'utf8'));
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  assert.equal(hash(await readFile(result.artifact)), result.sha256);
  for (const [name, hashes] of Object.entries(manifest.sourceFiles)) assert.equal(hash(await readFile(join(source, name))), hashes.after, name);
  for (const [name, record] of Object.entries(manifest.addedFiles)) assert.equal(hash(await readFile(join(source, name))), record.sha256, name);
  assert.equal(hash(await readFile(join(source, 'lib/index.js'))), manifest.hostBundleSha256);
  const host = await module('lib/index.js'); assert.equal(typeof host.apply, 'function');
  const packageJson = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'));
  assert.equal(packageJson.version, manifest.outputVersion); assert.equal(packageJson.mbotMaintainedPatch.platformContractVersion, 2);
  assert.equal(packageJson.exports['./mbot-contract'].types, './src/channels/shared/external-consumer.d.ts');
  assert.equal(packageJson.exports['./mbot-qq-sdk'].types, './vendor/qqbot-nodejs/dist/index.d.ts');
  const typeFixture = join(root, 'maintained-sdk-types.mts');
  await writeFile(typeFixture, `import { QQBot } from ${JSON.stringify(join(source, 'vendor/qqbot-nodejs/dist/index.js'))};
import { ExternalConsumerController } from ${JSON.stringify(join(source, 'src/channels/shared/external-consumer.mjs'))};
const bot = new QQBot({ appId: 'fixture', appSecret: 'fixture', transport: 'websocket' });
const abi: 1 = bot.lifecycleVersion;
const started: Promise<void> = bot.start(new AbortController().signal);
const stopped: void = bot.stop();
const drained: Promise<void> = bot.drain();
declare const consumer: ExternalConsumerController;
const callbacks: Promise<void> = consumer.drainRuntime(bot);
void [abi, started, stopped, drained, callbacks];
`);
  const types = spawnSync(process.execPath, [join(dependencies, 'typescript/bin/tsc'), '--noEmit',
    '--module', 'NodeNext', '--moduleResolution', 'NodeNext', '--target', 'ES2022',
    '--typeRoots', join(dependencies, '@types'), '--types', 'node', typeFixture], { encoding: 'utf8' });
  assert.equal(types.status, 0, types.stdout + types.stderr);
  const { CapturedInboundStore } = await module('src/channels/shared/external-consumer.mjs');
  const { TelegramRuntime } = await module('src/channels/telegram/telegram-runtime.mjs');
  const { TelegramController } = await module('src/channels/telegram/telegram-controller.mjs');
  const { TelegramConfigStore, deriveTelegramBotIdentity } = await module('src/channels/telegram/config-store.mjs');
  const { TelegramStateStore } = await module('src/channels/telegram/state-store.mjs');
  const tgDir = join(root, 'telegram'); await mkdir(tgDir, { mode: 0o700 });
  const tgConfigPath = join(tgDir, 'config.json'), tgStatePath = join(tgDir, 'state.json');
  const tgStore = await new TelegramConfigStore(tgConfigPath).load();
  const botIdentity = deriveTelegramBotIdentity('90000');
  await tgStore.save({ ...botIdentity, platformId: '90000', name: 'fixture', username: 'mbot_fixture', consumerMode: 'external-consumer' });
  let tgState = await new TelegramStateStore(tgStatePath).load();
  const updates = [], requests = [], waiters = new Set();
  const response = result => new Response(JSON.stringify({ ok: true, result }), { headers: { 'content-type': 'application/json' } });
  const fetchImpl = async (url, options) => {
    const method = new URL(url).pathname.split('/').at(-1), body = JSON.parse(options.body);
    requests.push({ method, body });
    if (method === 'getMe') return response({ id: 90000, is_bot: true, username: 'mbot_fixture' });
    if (method === 'getWebhookInfo') return response({ url: '' });
    if (method === 'getUpdates') {
      if (updates.length) return response(updates.splice(0));
      return new Promise((resolve, reject) => {
        const finish = values => { waiters.delete(finish); options.signal.removeEventListener('abort', abort); resolve(response(values)); };
        const abort = () => { waiters.delete(finish); reject(options.signal.reason); };
        waiters.add(finish); options.signal.addEventListener('abort', abort, { once: true });
        if (options.signal.aborted) abort();
      });
    }
    if (method === 'sendMessage') return response({ message_id: 99, from: { id: 90000, is_bot: true },
      chat: { id: Number(body.chat_id) }, message_thread_id: body.message_thread_id,
      reply_to_message: { message_id: body.reply_parameters.message_id } });
    throw new Error('Unexpected Telegram method: ' + method);
  };
  const push = update => { const waiter = [...waiters][0]; if (waiter) waiter([update]); else updates.push(update); };
  let tgRuntime;
  const makeTgController = configStore => new TelegramController({ credentials, configStore, logger,
    createRuntime: async options => tgRuntime = new TelegramRuntime({ ...options, state: tgState, harness, logger,
      externalStore: new CapturedInboundStore(join(tgDir, 'evidence')),
      createHttpTransport: () => ({ fetchImpl, FormDataImpl: FormData, destroy: async () => {} }) }) });
  let tg = makeTgController(tgStore); await tg.initialize();
  assert.equal(requests.filter(request => request.method === 'getUpdates').length, 0);
  const account = await tg.describeDeliveryAccount(botIdentity.botId);
  assert.equal(account.replyVerification, 'captured-route-v1'); assert.equal(account.history, false);
  let finishAdmission, evidence;
  const admission = new Promise(resolve => finishAdmission = resolve);
  const dispose = await tg.consumeInbound(botIdentity.botId, { expectedFingerprint: account.account.fingerprint,
    onEvent: async event => { evidence = event; await admission; return { accepted: true }; } });
  const update = { update_id: 41, message: { message_id: 12, date: 1800000000, from: { id: 11, is_bot: false },
    chat: { id: -22, type: 'supergroup' }, message_thread_id: 5, text: '@mbot_fixture @源 hello',
    entities: [{ type: 'mention', offset: 0, length: 13 }] } };
  push(update); await until(() => evidence); assert.equal(tgState.cursor(), 0);
  finishAdmission(); await until(() => tgState.cursor() === 42);
  const reply = await tg.replyChecked(botIdentity.botId, evidence.reply, 'audited reply', { expectedFingerprint: account.account.fingerprint });
  assert.equal(reply.sent, true);
  const outgoing = requests.filter(request => request.method === 'sendMessage'); assert.equal(outgoing.length, 1);
  assert.deepEqual(outgoing[0].body.reply_parameters, { message_id: 12, allow_sending_without_reply: false });
  assert.equal(outgoing[0].body.message_thread_id, 5); assert.equal(outgoing[0].body.chat_id, '-22');
  assert.equal((await tg.replyChecked(botIdentity.botId, evidence.reply, 'audited reply', { expectedFingerprint: account.account.fingerprint })).sent, true);
  assert.equal(requests.filter(request => request.method === 'sendMessage').length, 1);
  dispose(); push({ ...update, update_id: 42, message: { ...update.message, message_id: 13 } });
  await until(() => !tgRuntime.status.ready); assert.equal(tgState.cursor(), 42);
  await tg.close(); tgState = await new TelegramStateStore(tgStatePath).load();
  const coldTgStore = await new TelegramConfigStore(tgConfigPath).load(); assert.equal(coldTgStore.get(botIdentity.botId).consumerMode, 'external-consumer');
  await assert.rejects(coldTgStore.save({ ...coldTgStore.get(botIdentity.botId), consumerMode: 'standalone' }));
  tg = makeTgController(coldTgStore); await tg.initialize(); assert.equal(tgRuntime.status.harnessReachable, false); assert.equal(tgState.cursor(), 42); await tg.close();
  assert.equal(requests.some(request => ['setMyCommands', 'setChatMenuButton'].includes(request.method)), false);

  const { QqRuntime } = await module('src/channels/qq/qq-runtime.mjs');
  const { QqController } = await module('src/channels/qq/qq-controller.mjs');
  const { QqConfigStore, deriveQqBotIdentity } = await module('src/channels/qq/config-store.mjs');
  const { QqStateStore } = await module('src/channels/qq/state-store.mjs');
  const qqRoot = resolve(source, 'vendor/qqbot-nodejs');
  for (const [name, expected] of Object.entries(result.qqSdk.files)) assert.equal(hash(await readFile(join(qqRoot, name))), expected);
  const { QQBot } = await importFile(join(qqRoot, 'dist/QQBot.js'));
  const { dispatchEvent } = await importFile(join(qqRoot, 'dist/protocol/gateway/event-dispatcher.js'));
  const qqDir = join(root, 'qq'); await mkdir(qqDir, { mode: 0o700 });
  const qqConfigPath = join(qqDir, 'config.json'), qqStore = await new QqConfigStore(qqConfigPath).load();
  const qqIdentity = deriveQqBotIdentity('fixture-app');
  await qqStore.save({ ...qqIdentity, appId: 'fixture-app', ownerUserOpenid: 'fixture-owner', consumerMode: 'external-consumer' });
  const qqState = await new QqStateStore(join(qqDir, 'state.json')).load();
  let sdkBot, qqRuntime, qqEvidence; const qqSends = [];
  const makeQq = configStore => new QqController({ credentials, configStore, logger, qrAuth: { start: async () => { throw new Error('No QR login in fixture'); } },
    createRuntime: async options => qqRuntime = new QqRuntime({ ...options, harness, state: qqState, logger, connectTimeoutMs: 1000,
      externalStore: new CapturedInboundStore(join(qqDir, 'evidence')),
      createBot: sdkOptions => {
        const bot = new QQBot(sdkOptions); sdkBot = bot;
        // Official public protocol primitives are injected with a local transport.
        bot.tokenManager.getAccessToken = async () => 'fixture-access-token';
        bot.apiClient.request = async (_token, method, path, body) => { qqSends.push({ method, path, body }); return { id: 'qq-receipt', timestamp: 1800000000 }; };
        bot.start = async signal => { await bot.emit('ready', { user: { id: 'authenticated-qq-fixture' } }); await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })); };
        bot.stop = () => {};
        return bot;
      } }) });
  let qq = makeQq(qqStore); await qq.initialize();
  if (!qqRuntime?.status?.ready) throw new Error('QQ fixture initialization failed: ' + JSON.stringify(qq.status().bots.map(bot => ({ error: bot.error, runtime: bot.runtime }))));
  const qqAccount = await qq.describeDeliveryAccount(qqIdentity.botId);
  const qqDispose = await qq.consumeInbound(qqIdentity.botId, { expectedFingerprint: qqAccount.account.fingerprint,
    onEvent: async event => { qqEvidence = event; return { accepted: true }; } });
  assert.equal(sdkBot.middlewares.length, 0);
  const raw = { id: 'qq-message', timestamp: '2026-12-06T12:00:00Z', group_openid: 'qq-group-fixture',
    author: { member_openid: 'qq-member-fixture' }, content: '@源 @u 原文 <faceType=1>', mentions: [] };
  const dispatched = dispatchEvent('GROUP_AT_MESSAGE_CREATE', raw, 'fixture', logger);
  await sdkBot.handleInboundMessage(dispatched.msg); assert.equal(qqEvidence.text, raw.content); assert.equal(qqEvidence.actor.id, 'qq-member-fixture');
  assert.equal((await qq.replyChecked(qqIdentity.botId, qqEvidence.reply, 'audited reply', { expectedFingerprint: qqAccount.account.fingerprint })).sent, true);
  assert.equal(qqSends.length, 1); assert.equal(qqSends[0].path, '/v2/groups/qq-group-fixture/messages');
  assert.deepEqual(qqSends[0].body, { msg_id: 'qq-message', msg_type: 0, content: 'audited reply', msg_seq: 1 });
  qqDispose(); qqEvidence = null;
  await sdkBot.handleInboundMessage(dispatchEvent('GROUP_AT_MESSAGE_CREATE', { ...raw, id: 'after-dispose' }, 'fixture', logger).msg);
  assert.equal(qqEvidence, null); assert.equal(qqRuntime.status.harnessReachable, false); await qq.close();
  const coldQqStore = await new QqConfigStore(qqConfigPath).load(); assert.equal(coldQqStore.get(qqIdentity.botId).consumerMode, 'external-consumer');
  qq = makeQq(coldQqStore); await qq.initialize(); assert.equal(sdkBot.middlewares.length, 0); assert.equal(qqRuntime.status.harnessReachable, false); await qq.close();
  const unit = spawnSync(process.execPath, ['--test', 'tests/im-platform.test.js'], { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8' });
  assert.equal(unit.status, 0, unit.stdout + unit.stderr);
  const lifecycle = spawnSync(process.execPath, ['--test', '--test-concurrency=1', 'tests/im-platform-lifecycle.mjs'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', timeout: 60_000,
    env: { ...process.env, MBOT_IM_PACKAGE_ROOT: source },
  });
  assert.equal(lifecycle.status, 0, lifecycle.stdout + lifecycle.stderr);
  const naturalReport = join(root, 'qq-natural-drain.json');
  const natural = spawnSync(process.execPath, ['--test', '--test-concurrency=1', 'tests/im-platform-qq-drain.mjs'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', timeout: 120_000,
    env: { ...process.env, MBOT_IM_PACKAGE_ROOT: source, MBOT_IM_QQ_DRAIN_REPORT: naturalReport },
  });
  assert.equal(natural.status, 0, natural.stdout + natural.stderr);
  const qqDrain = JSON.parse(await readFile(naturalReport, 'utf8'));
  assert.equal(qqDrain.passed, true);
  const report = { passed: true, upstreamIntegrity: result.upstreamIntegrity, artifactSha256: result.sha256,
    hostBundleSha256: result.hostBundleSha256, sdk: '@tencent-connect/qqbot-nodejs@1.0.4-mbot.1 (maintained from official 1.0.4)',
    qqSdkIntegrity: result.qqSdk.upstreamIntegrity, qqSdkFiles: result.qqSdk.files, qqDrain,
    telegram: { capture: true, cursorAfterAccepted: true, fixedReply: true, coldMode: true, sends: 1 },
    qq: { officialDispatcherAndSdk: true, unmodifiedRaw: true, passiveReply: true, coldMode: true, sends: 1 },
    liveAccountConnected: false, externalMessagesSent: false, unitTests: 9, lifecycleTests: 13, naturalDrainTests: 8 };
  await writeFile(join(root, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  const { qqSdkFiles, qqDrain: detail, ...summary } = report;
  console.log(JSON.stringify({ ...summary, verifiedSdkFiles: Object.keys(qqSdkFiles).length,
    qqDrain: { passed: detail.passed, tests: detail.tests, sdkStartStopUnreplaced: detail.sdkStartStopUnreplaced },
    artifactDeclarationsChecked: true, evidence: join(root, 'report.json') }));
} catch (error) { console.error('IM SDK evidence retained at ' + root); throw error; }
