// Invoked by the real SDK drain test in a fresh OS process after the previous
// Controller has proven closure. All identities and HTTP traffic are local fixtures.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const [root, baseUrl, fingerprint] = process.argv.slice(2);
const source = process.env.MBOT_IM_PACKAGE_ROOT;
const mod = path => import(pathToFileURL(join(source, path)).href);
const { QqController } = await mod('src/channels/qq/qq-controller.mjs');
const { QqRuntime } = await mod('src/channels/qq/qq-runtime.mjs');
const { QqConfigStore } = await mod('src/channels/qq/config-store.mjs');
const { QqStateStore } = await mod('src/channels/qq/state-store.mjs');
const { CapturedInboundStore } = await mod('src/channels/shared/external-consumer.mjs');
const { QQBot } = await mod('vendor/qqbot-nodejs/dist/QQBot.js');
const logger = { error() {}, warn() {}, info() {}, debug() {} };
const configStore = await new QqConfigStore(join(root, 'config.json')).load();
const state = await new QqStateStore(join(root, 'state.json')).load();
const config = configStore.list()[0];
assert.equal(config.consumerMode, 'external-consumer');
let standalone = 0, sdk;
const controller = new QqController({ configStore, logger,
  credentials: { resolve: async () => ({ value: 'FIXTURE_ONLY_NOT_A_REAL_SECRET' }), set: async () => {}, unset: async () => {} },
  qrAuth: { start() { throw new Error('No real QR'); } },
  createRuntime: async options => new QqRuntime({ ...options, logger, state, connectTimeoutMs: 3000,
    harness: { ensureRunning() { standalone++; throw new Error('Cold process must not start Harness'); } },
    externalStore: new CapturedInboundStore(join(root, 'evidence')),
    createBot: options => sdk = new QQBot({ ...options, baseUrl, tokenBaseUrl: baseUrl }),
  }) });
try {
  await controller.initialize();
  const account = await controller.describeDeliveryAccount(config.botId);
  assert.equal(account.account.fingerprint, fingerprint);
  assert.equal(sdk.start, QQBot.prototype.start); assert.equal(sdk.stop, QQBot.prototype.stop);
  await assert.rejects(controller.replyChecked(config.botId, {}, 'fixture', { expectedFingerprint: fingerprint }), { code: 'consumer-unavailable' });
  const dispose = await controller.consumeInbound(config.botId, { expectedFingerprint: fingerprint, onEvent: async () => ({ accepted: true }) });
  await assert.rejects(controller.consumeInbound(config.botId, { expectedFingerprint: fingerprint, onEvent: async () => ({ accepted: true }) }), { code: 'consumer-conflict' });
  dispose();
  assert.equal(standalone, 0);
  assert.equal((await new QqConfigStore(join(root, 'config.json')).load()).get(config.botId).consumerMode, 'external-consumer');
} finally { await controller.close(); }
console.log(JSON.stringify({ passed: true, freshOsProcess: true, persistedExternalMode: true, exclusiveConsumer: true, sdkStartStopUnreplaced: true, standalone: 0, externalTraffic: false }));
