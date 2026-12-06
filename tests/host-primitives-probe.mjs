// Real Web Host fixture, resolved exclusively through its installed package.
import assert from 'node:assert/strict'
import { writeFile, unlink, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { setImmediate, setTimeout as delay } from 'node:timers/promises'
export const inject = ['agents', 'sessions', 'sessionQuery', 'llm', 'appExit', 'sessionController', 'mbot', 'mbotRuntime']
export function apply(ctx, config) {
  void setImmediate().then(() => probe(ctx, config)).catch(async error => {
    await writeFile(config.result, JSON.stringify({ success: false, error: String(error), stack: error.stack }))
    ctx.appExit(1)
  })
}
async function probe(ctx, config) {
  const require = createRequire(config.hostPackage)
  const { MBOT_HOST_PRIMITIVES_ABI } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-agent')))
  const { LlmAdapter, createUserMessage } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-llm')))
  assert.equal(MBOT_HOST_PRIMITIVES_ABI, 'dsh-mbot/host-primitives/rc5-v1')
  const requests = [], aborting = Promise.withResolvers()
  class Scripted extends LlmAdapter {
    async resolveModel(provider, model) { return { provider, id: model, name: model, context: { contextWindow: 64000 } } }
    async *stream(request) {
      requests.push({ id: request.sessionId, messages: JSON.stringify(request.messages) })
      if (JSON.stringify(request.messages).includes('HOST_PRIMITIVES_CANCEL_ACTIVE')) {
        aborting.resolve()
        await new Promise(resolve => request.signal.addEventListener('abort', resolve, { once: true }))
        request.signal.throwIfAborted()
      }
      yield { type: 'block-start', index: 0, block: { type: 'text', text: '' } }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Host primitive fixture reply' } }
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  ctx.llm.registerAdapter(['host-primitives-fixture'], new Scripted())
  const message = text => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
  const read = async agent => {
    assert.equal(await ctx.sessions.flush(agent.session), true)
    return (await ctx.sessionQuery.readSession(agent.id)).events
  }
  const turns = events => events.filter(e => e.type === 'turn/start').length
  const resolveAgent = async id => {
    const res = await ctx.sessionController.resolveAgent(id)
    if ('error' in res) throw res.error
    return res.agent
  }
  const create = async id => {
    id = config.fixtureId + '-' + id
    await ctx.sessionController.create({ sessionId: id, cwd: config.cwd, agentPreset: 'minimal' })
    const agent = await resolveAgent(id)
    agent.model.select({ provider: 'host-primitives-fixture', model: 'scripted' })
    assert.equal(agent.mbotHostPrimitivesAbi, MBOT_HOST_PRIMITIVES_ABI)
    return agent
  }
  const result = { success: true, abi: MBOT_HOST_PRIMITIVES_ABI, mode: config.mode, assertions: [] }
  if (config.mode === 'warm') {
    const a = await create('hp-domain-a'), b = await create('hp-domain-b')
    a.disableAgentInstructions()
    a.followup(message('isolated domain A'))
    b.followup(message('ordinary domain B'))
    await Promise.all([a.whenIdle(), b.whenIdle()])
    assert.ok(requests.filter(r => r.id === a.id).every(r => !r.messages.includes('HOST_GLOBAL_CANARY') && !r.messages.includes('HOST_PROJECT_CANARY')))
    assert.ok(requests.some(r => r.id === b.id && r.messages.includes('HOST_GLOBAL_CANARY') && r.messages.includes('HOST_PROJECT_CANARY')))
    assert.ok((await read(a)).some(e => e.type === 'assistant/message'))
    assert.throws(() => b.disableAgentInstructions(), /previously contributed/)
    result.assertions.push('scoped exclusion preserves global contributor for another Session; contaminated history refuses')

    const p = await create('hp-paused')
    p.disableAgentInstructions(); p.pause()
    const queued = [message('pause followup'), message('pause steering'), message('pause injected')]
    p.followup(queued[0]); p.steer(queued[1]); p.inject(queued[2])
    assert.equal(p.wake(), false)
    p.cancel({ kind: 'user' }, { keepInbox: true })
    const release = Promise.withResolvers()
    const maintenance = p.runMaintenance(async () => { await release.promise })
    const late = message('late input during cancelled maintenance')
    p.cancel({ kind: 'user' }, { keepInbox: true }); p.followup(late)
    release.resolve(); await maintenance; await p.whenIdle(); await delay(100)
    assert.equal(turns(await read(p)), 0)
    assert.deepEqual([...p.inbox.nextTurn, ...p.inbox.nextStep].map(m => m.id), [queued[0].id, late.id, queued[1].id, queued[2].id])
    p.resume(); assert.equal(turns(await read(p)), 0)
    assert.equal(p.wake(), true); await p.whenIdle()
    assert.equal(turns(await read(p)), 2)
    const originalIds = new Set([...queued, late].map(m => m.id))
    assert.deepEqual(new Set((await read(p)).filter(e => e.type === 'user/message' && e.data.source.kind === 'user').map(e => e.data.id)), originalIds)
    assert.equal(p.wake(), false)
    assert.equal(turns(await read(p)), 2)
    result.assertions.push('pause accepts native Inbox with zero turns; keepInbox cancel, maintenance and late input preserve identities; input-free wake drains once; empty wake is no-op')

    const active = await create('hp-cancel-active')
    active.disableAgentInstructions(); active.followup(message('HOST_PRIMITIVES_CANCEL_ACTIVE'))
    await aborting.promise
    assert.throws(() => active.pause(), /active work/)
    active.cancel({ kind: 'user' }, { keepInbox: true }); await active.whenIdle()
    active.pause(); const afterCancel = message('late after active cancel')
    active.followup(afterCancel); await delay(100)
    assert.equal(turns(await read(active)), 1)
    assert.equal(active.inbox.nextTurn[0].id, afterCancel.id)
    active.cancel({ kind: 'user' }); assert.equal(active.paused, true); assert.equal(active.inbox.nextTurn.length, 0)
    result.assertions.push('busy pause refuses; real model cancellation settles; later paused input cannot create a turn; clear cancel preserves pause')

    const handle = await ctx.agents.create({ sessionId: config.fixtureId + '-hp-closed', agentOptions: { provider: 'host-primitives-fixture', model: 'scripted' } })
    handle.agent.pause(); const saved = message('close preserves paused Inbox'); handle.agent.followup(saved)
    await read(handle.agent); await handle.dispose()
    assert.throws(() => handle.agent.followup(message('too late')), /disposed/)
    assert.throws(() => handle.agent.wake(), /disposed/)
    const closed = (await ctx.sessionQuery.readSession(handle.agent.id)).events
    assert.equal(turns(closed), 0)
    assert.ok(closed.some(e => e.type === 'agent/inbox/spliced' && e.data.inserted.some(m => m.id === saved.id)))
    assert.ok(!closed.some(e => e.type === 'agent/inbox/spliced' && e.data.outcome === 'canceled'))
    result.assertions.push('paused native handle disposal flushes Inbox and rejects late delivery/wake')

    const initialized = await ctx.mbot.initialize(config.botWorkspace)
    assert.equal(initialized.exitCode, 0, initialized.stderr)
    const bot = ctx.mbot.bot({})
    const main = await resolveAgent(bot.mainSessionId)
    main.model.select({ provider: 'host-primitives-fixture', model: 'scripted' })
    main.disableAgentInstructions()
    await ctx.mbotRuntime.sleep(bot.botId, { skipDream: true })
    assert.equal(main.paused, true)
    const pending = [message('original sleeping Inbox one'), message('original sleeping Inbox two')]
    pending.forEach(m => main.followup(m)); await main.whenIdle()
    assert.equal(turns(await read(main)), 0)
    const cancelWake = ctx.on('session/event', (session, event) => {
      if (session === main.session && event.type === 'mbot/host-control' && event.data.paused === false) main.cancel({ kind: 'user' }, { keepInbox: true })
    })
    await assert.rejects(ctx.mbotRuntime.wake(bot.botId), reason => reason?.kind === 'user')
    cancelWake()
    assert.equal(main.paused, true)
    assert.equal((await ctx.mbotRuntime.status(main)).state, 'sleeping')
    assert.deepEqual([...main.inbox.nextTurn], pending)
    assert.equal(turns(await read(main)), 0)
    const pausedPath = config.botWorkspace + '/.mbot/PAUSED'
    await writeFile(pausedPath, 'Host primitive rejection fixture\n')
    await assert.rejects(ctx.mbotRuntime.wake(bot.botId), /Workspace is PAUSED/)
    assert.equal(await readFile(pausedPath, 'utf8'), 'Host primitive rejection fixture\n')
    assert.equal(main.paused, true)
    await unlink(pausedPath)
    result.assertions.push('cancel during actual native resume retains sleep journal/pause/original Inbox; PAUSED wake refuses and preserves evidence')
    // Deliberate public native unpause without wake tests that the MBot journal,
    // rather than an incidental native control latch, reattaches before input.
    main.resume(); await read(main)
    result.sessionId = main.id; result.botId = bot.botId; result.pending = [...main.inbox.nextTurn]
    result.assertions.push('real MBot sleep journal and native Inbox flushed before SIGKILL; native unpause deliberately tests journal restoration')
    await writeFile(config.result, JSON.stringify(result, null, 2))
    process.stdout.write('HOST_PRIMITIVES_INBOX_FLUSHED\n')
    return
  }
  const main = await resolveAgent(config.sessionId)
  assert.equal(main.paused, true, 'MBot sleep journal must reattach native pause before publication')
  assert.equal((await ctx.mbotRuntime.status(main)).state, 'sleeping')
  const before = await read(main)
  assert.equal(turns(before), 0)
  assert.deepEqual([...main.inbox.nextTurn], config.pending)
  await main.whenIdle(); await main.runMaintenance(async () => {}); await delay(100)
  assert.equal(turns(await read(main)), 0)
  assert.equal(requests.length, 0)
  const a = await resolveAgent(config.fixtureId + '-hp-domain-a')
  assert.equal(a.agentInstructionsDisabled, true, 'Session exclusion survives native persistence')
  const wake = await ctx.mbotRuntime.wake(config.botId)
  assert.equal(wake.sessionId, config.sessionId)
  await main.whenIdle(); await ctx.mbotRuntime.settled(main)
  const after = await read(main)
  assert.equal(main.paused, false)
  assert.equal(turns(after), 2)
  assert.equal(requests.filter(r => r.id === main.id).length, 2)
  assert.equal(main.inbox.nextTurn.length, 0)
  assert.deepEqual(after.filter(e => e.type === 'user/message' && e.data.source.kind === 'user').map(e => e.data.id), config.pending.map(m => m.id))
  assert.ok(after.filter(e => e.type === 'plugin:mbot/runtime-turn').length >= 2, 'Native turns must carry MBot audit receipts')
  result.assertions.push('SIGKILL/new process retains exact Inbox/Session; MBot journal rehangs pause; wake adds no input and audits both original turns; exclusion persists')
  result.sessionId = main.id
  await writeFile(config.result, JSON.stringify(result, null, 2))
  ctx.appExit(0)
}
