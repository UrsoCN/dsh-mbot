import { normalizeTelegramExternal, CapturedInboundStore, type CapturedRoute, type DeliveryResult }
  from '../patches/dsh-im-mbot-v1/external-consumer.mjs';
const normalized = normalizeTelegramExternal({}, { botId: 'fixture', fingerprint: 'hash', identity: { id: 'account' } });
const store = new CapturedInboundStore('/tmp/fixture');
store.capture(normalized).then(async evidence => {
  const route: CapturedRoute = evidence.reply;
  const reply: DeliveryResult = await store.reply('telegram', 'fixture', 'hash', route, 'reply', async () => ({ id: 'receipt' }));
  const outcome: 'confirmed' | 'unknown' = reply.deliveryOutcome;
  void outcome;
});
