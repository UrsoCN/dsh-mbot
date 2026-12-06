import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const source = process.env.MBOT_IM_PACKAGE_ROOT;
if (!source) throw new Error('MBOT_IM_PACKAGE_ROOT must name the reviewed patched package');
const mod = name => import(pathToFileURL(join(source,name)).href);
const { CapturedInboundStore } = await mod('src/channels/shared/external-consumer.mjs');
const { TelegramController } = await mod('src/channels/telegram/telegram-controller.mjs');
const { TelegramRuntime } = await mod('src/channels/telegram/telegram-runtime.mjs');
const { TelegramConfigStore, deriveTelegramBotIdentity } = await mod('src/channels/telegram/config-store.mjs');
const { TelegramStateStore } = await mod('src/channels/telegram/state-store.mjs');
const { inspectTelegramToken } = await mod('src/channels/telegram/telegram-api.mjs');
const { QqController } = await mod('src/channels/qq/qq-controller.mjs');
const { QqRuntime } = await mod('src/channels/qq/qq-runtime.mjs');
const { QqConfigStore, deriveQqBotIdentity } = await mod('src/channels/qq/config-store.mjs');
const { QqStateStore } = await mod('src/channels/qq/state-store.mjs');
const { QQBot } = await mod('node_modules/@tencent-connect/qqbot-nodejs/dist/QQBot.js');
const logger = {error(){}, warn(){}, info(){}, debug(){}};
const token = '90000:FIXTURE_ONLY_NEVER_A_REAL_TOKEN';
const credentials = { resolve: async () => ({value:token}), set: async () => {}, unset: async () => {} };
const fetchImpl = async (url, options = {}) => {
 const method = new URL(url).pathname.split('/').at(-1);
 if(method==='getMe') return new Response(JSON.stringify({ok:true,result:{id:90000,is_bot:true,first_name:'fixture',username:'mbot_fixture'}}));
 if(method==='getWebhookInfo') return new Response(JSON.stringify({ok:true,result:{url:''}}));
 if (method === 'getUpdates') return new Promise((_, reject) => {
  const abort = () => reject(options.signal.reason);
  options.signal.addEventListener('abort', abort, { once: true });
  if (options.signal.aborted) abort();
 });
 throw new Error('Unexpected transport call: '+method);
};
async function tgFixture(t){
 const root=await mkdtemp('/tmp/mbot-im-tg-lifecycle.');
 const store=await new TelegramConfigStore(join(root,'config.json')).load();
 const identity=deriveTelegramBotIdentity('90000');
 await store.save({...identity,platformId:'90000',name:'fixture',username:'mbot_fixture',consumerMode:'external-consumer'});
 const state=await new TelegramStateStore(join(root,'state.json')).load();
 let starts=0, runtime;
 const harness={ensureRunning(){starts++; throw new Error('QA blocked standalone startup');}};
 const controller=new TelegramController({credentials,configStore:store,logger,
  inspectToken: token => inspectTelegramToken(token,{fetchImpl,FormDataImpl:FormData}),
  createRuntime: async options=>runtime=new TelegramRuntime({...options,state,harness,logger,
   externalStore:new CapturedInboundStore(join(root,'evidence')),
   createHttpTransport:()=>({fetchImpl,FormDataImpl:FormData,destroy:async()=>{}})})});
 t.after(async()=>{ await controller.close(); await rm(root,{recursive:true,force:true}); });
 await controller.initialize();
 assert.equal(starts,0,'cold external startup must not touch Harness');
 return {controller,store,identity,root,runtime:()=>runtime,starts:()=>starts};
}
async function qqFixture(t){
 const root=await mkdtemp('/tmp/mbot-im-qq-lifecycle.');
 const store=await new QqConfigStore(join(root,'config.json')).load();
 const identity=deriveQqBotIdentity('fixture-app');
 await store.save({...identity,appId:'fixture-app',ownerUserOpenid:'fixture-owner',consumerMode:'external-consumer'});
 const state=await new QqStateStore(join(root,'state.json')).load();
 let starts=0, runtime;
 const harness={ensureRunning(){starts++; throw new Error('QA blocked standalone startup');}};
 const qrAuth={callbacks:null,start(callbacks){this.callbacks=callbacks;callbacks.onQrDisplayed('https://example.invalid/fixture');return ()=>{};}};
 const controller=new QqController({credentials,configStore:store,logger,qrAuth,
  createRuntime:async options=>runtime=new QqRuntime({...options,state,harness,logger,connectTimeoutMs:1000,
   externalStore:new CapturedInboundStore(join(root,'evidence')),
   createBot: options=>{
    const bot=new QQBot(options);
    bot.start=async signal=>{await bot.emit('ready',{user:{id:'authenticated-qq-fixture'}}); await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));};
    bot.stop=()=>{};
    return bot;
   }})});
 t.after(async()=>{ await controller.close(); await rm(root,{recursive:true,force:true}); });
 await controller.initialize();
 assert.equal(starts,0,'cold external startup must not touch Harness');
 return {controller,store,identity,root,qrAuth,runtime:()=>runtime,starts:()=>starts};
}
test('Telegram credential rebind preserves external Runtime mode',async t=>{
 const f=await tgFixture(t);
 await f.controller.bindCredentials({token});
 assert.equal(f.store.get(f.identity.botId).consumerMode,'external-consumer');
 assert.equal(f.starts(),0,'credential rebind re-entered standalone Harness while disk stayed external');
});
test('QQ credential rebind preserves external Runtime mode',async t=>{
 const f=await qqFixture(t);
 await f.controller.bindCredentials({appId:'fixture-app',appSecret:'FIXTURE_ONLY_NOT_A_REAL_SECRET'});
 assert.equal(f.store.get(f.identity.botId).consumerMode,'external-consumer');
 assert.equal(f.starts(),0,'credential rebind re-entered standalone Harness while disk stayed external');
});
test('Telegram save cannot normalize undefined mode back to standalone',async t=>{
 const f=await tgFixture(t);
 const before=f.store.get(f.identity.botId);
 await f.store.save({...before,consumerMode:undefined});
 assert.equal(f.store.get(f.identity.botId).consumerMode,'external-consumer');
});
test('QQ save cannot normalize undefined mode back to standalone',async t=>{
 const f=await qqFixture(t);
 const before=f.store.get(f.identity.botId);
 await f.store.save({...before,consumerMode:undefined});
 assert.equal(f.store.get(f.identity.botId).consumerMode,'external-consumer');
});

async function until(predicate) {
 const deadline=Date.now()+3000;
 while(!predicate()) { if(Date.now()>deadline) throw new Error('Lifecycle fixture deadline'); await new Promise(r=>setTimeout(r,5)); }
}
for(const [channel,fixture,Store,bind] of [
 ['Telegram',tgFixture,TelegramConfigStore,c=>c.bindCredentials({token})],
 ['QQ',qqFixture,QqConfigStore,c=>c.bindCredentials({appId:'fixture-app',appSecret:'FIXTURE_ONLY_NOT_A_REAL_SECRET'})],
]) {
 test(`${channel} serializes takeover against a queued stale downgrade and preserves cold mode`,async t=>{
  const f=await fixture(t), path=join(f.root,'race.json');
  const store=await new Store(path).load();
  const baseline={...f.store.get(f.identity.botId),consumerMode:'standalone'};
  await store.save(baseline);
  const [takeover,stale]=await Promise.allSettled([
   store.save({...baseline,consumerMode:'external-consumer'}), store.save(baseline),
  ]);
  assert.equal(takeover.status,'fulfilled'); assert.equal(stale.status,'rejected');
  const omitted={...store.get(f.identity.botId)}; delete omitted.consumerMode;
  await store.save(omitted);
  await assert.rejects(store.save({...omitted,consumerMode:null}));
  assert.equal((await new Store(path).load()).get(f.identity.botId).consumerMode,'external-consumer');
 });
 test(`${channel} reconnect ignores a previously captured standalone configuration`,async t=>{
  const f=await fixture(t), current=f.store.get.bind(f.store);
  let first=true;
  // Reproduce the public caller's stale snapshot before its queued transition;
  // all later reads return the real, already durable external account.
  f.store.get=id=>{const value=current(id);if(first){first=false;return {...value,consumerMode:'standalone'};}return value;};
  try {await f.controller.reconnectBot(f.identity.botId);} finally {f.store.get=current;}
  assert.equal(f.starts(),0); assert.equal(f.runtime().status.harnessReachable,false);
  assert.equal(f.store.get(f.identity.botId).consumerMode,'external-consumer');
 });
 test(`${channel} keeps an attached and released external consumer after credential rebind`,async t=>{
  const f=await fixture(t), account=await f.controller.describeDeliveryAccount(f.identity.botId);
  const dispose=await f.controller.consumeInbound(f.identity.botId,{expectedFingerprint:account.account.fingerprint,onEvent:async()=>({accepted:true})});
  await Promise.all([bind(f.controller),f.controller.reconnectBot(f.identity.botId)]);
  assert.equal(f.starts(),0);
  assert.equal((await f.controller.describeDeliveryAccount(f.identity.botId)).account.fingerprint,account.account.fingerprint);
  dispose(); await bind(f.controller);
  assert.equal(f.starts(),0); assert.equal(f.runtime().status.harnessReachable,false);
  assert.equal((await new Store(join(f.root,'config.json')).load()).get(f.identity.botId).consumerMode,'external-consumer');
 });
 test(`${channel} refuses replacement when the external Runtime has not drained`,async t=>{
  const f=await fixture(t), runtime=f.runtime(), stop=runtime.stopForExternal.bind(runtime);
  const account=await f.controller.describeDeliveryAccount(f.identity.botId);
  runtime.stopForExternal=async()=>{throw new Error('Fixture drain failure');};
  try {
   await bind(f.controller);
   assert.equal(f.runtime(),runtime); assert.equal(f.starts(),0);
   assert.equal((await f.controller.describeDeliveryAccount(f.identity.botId)).account.fingerprint,account.account.fingerprint);
  } finally {runtime.stopForExternal=stop;}
 });
}
test('QQ QR activation reuses the durable external account mode',async t=>{
 const f=await qqFixture(t), attempt=await f.controller.startProvisioning();
 f.qrAuth.callbacks.onSuccess([{appId:'fixture-app',appSecret:'FIXTURE_ONLY_NOT_A_REAL_SECRET',userOpenid:'verified-fixture-owner'}]);
 await until(()=>['connected','failed'].includes(f.controller.registrationStatus(attempt.attemptId).status));
 assert.equal(f.controller.registrationStatus(attempt.attemptId).status,'connected');
 assert.equal(f.store.get(f.identity.botId).consumerMode,'external-consumer');
 assert.equal(f.starts(),0); assert.equal(f.runtime().status.harnessReachable,false);
});
