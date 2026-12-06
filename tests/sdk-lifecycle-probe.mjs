// Loaded by an actual, isolated DSH profile. Only the published Host SDK is used.
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { setImmediate, setTimeout as delay } from 'node:timers/promises'

export const inject = ['agents', 'sessions', 'sessionQuery', 'llm', 'appExit', 'fs', 'workingDirectory', 'sessionController']
export function apply(ctx, config) {
  void setImmediate().then(() => probe(ctx, config)).catch(async error => {
    await writeFile(config.result, JSON.stringify({ success: false, error: String(error), stack: error.stack }))
    ctx.appExit(1)
  })
}

async function probe(ctx, config) {
  const require = createRequire(config.hostPackage)
  const { LlmAdapter, createUserMessage } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-llm')))
  const requests = []
  class Scripted extends LlmAdapter {
    async *stream(request) {
      requests.push(JSON.stringify(request.messages))
      yield { type: 'block-start', index: 0, block: { type: 'text', text: '' } }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'SDK fixture response' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  ctx.llm.registerAdapter(['sdk-lifecycle-fixture'], new Scripted())
  const message = text => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
  const read = async agent => {
    assert.equal(await ctx.sessions.flush(agent.session), true)
    return (await ctx.sessionQuery.readSession(agent.id)).events
  }
  const controller = ctx.get('sessionController')
  const create = async (sessionId, agentPreset) => {
    const created = await controller.create({ sessionId, cwd: config.cwd, agentPreset })
    const resolved = await controller.resolveAgent(created.sessionId)
    if ('error' in resolved) throw resolved.error
    resolved.agent.model.select({ provider: 'sdk-lifecycle-fixture', model: 'scripted' })
    return resolved.agent
  }
  const result = { success: true, mode: config.mode, sessionId: config.sessionId,
    publicMethods: { controllerWake: typeof controller.wakeSession, controllerPause: typeof controller.pauseSession },
    autoResumeService: Boolean(ctx.get('sessionAutoResume')) }

  if (config.mode === 'global-preset') {
    // The official minimal preset omits its own contributor, but cannot veto
    // an ancestor's globally mounted pre-step listener.
    const agent = await create('sdk-minimal-global', 'minimal')
    agent.followup(message('minimal preset with global contributor'))
    await agent.whenIdle()
    const log = await read(agent)
    assert.ok(log.some(e => e.type === 'assistant/message'))
    assert.ok(requests.some(text => text.includes('SDK_GLOBAL_INSTRUCTIONS_CANARY')))
    result.minimalPresetCannotExcludeGlobal = true
    await writeFile(config.result, JSON.stringify(result, null, 2))
    ctx.appExit(0)
    return
  }

  if (config.mode === 'warm') {
    // The standard preset's shipped contributor stays enabled. Both scopes see the
    // same user-global canary; no test-only exclusion or prompt rewrite is used.
    const a = await create('sdk-instructions-a')
    const b = await create('sdk-instructions-b')
    result.publicMethods.agentPause = typeof a.pause
    result.publicMethods.agentWake = typeof a.wake
    for (const agent of [a, b]) {
      const start = requests.length
      agent.followup(message(`instruction fixture ${agent.id}`))
      await agent.whenIdle()
      const log = await read(agent)
      assert.ok(log.some(e => e.type === 'assistant/message'), 'Fixture must reach the actual model boundary')
      assert.ok(requests.slice(start).some(text => text.includes('SDK_GLOBAL_INSTRUCTIONS_CANARY')))
      assert.ok(requests.slice(start).some(text => text.includes('SDK_PROJECT_INSTRUCTIONS_CANARY')))
    }
    result.globalInstructionsInBothAgents = true
    const minimal = await create('sdk-minimal-local', 'minimal')
    const minimalStart = requests.length
    minimal.followup(message('official minimal preset without its own contributor'))
    await minimal.whenIdle()
    assert.ok((await read(minimal)).some(e => e.type === 'assistant/message'))
    assert.ok(requests.slice(minimalStart).every(text => !text.includes('SDK_GLOBAL_INSTRUCTIONS_CANARY')))
    result.minimalPresetOmitsOwnInstructions = true

    const entered = Promise.withResolvers()
    const release = Promise.withResolvers()
    const maintenance = a.runMaintenance(async () => { entered.resolve(); await release.promise })
    await entered.promise
    const before = await read(a)
    let idle = false
    const idleWait = a.whenIdle().then(() => { idle = true })
    const queued = message('warm maintenance queued input')
    a.followup(queued)
    await delay(100)
    assert.equal(a.status, 'idle')
    assert.equal(idle, false)
    assert.deepEqual(a.inbox.nextTurn.map(m => m.id), [queued.id])
    const held = await read(a)
    assert.equal(held.filter(e => e.type === 'turn/start').length, before.filter(e => e.type === 'turn/start').length)
    release.resolve()
    await maintenance
    await idleWait
    const after = await read(a)
    assert.equal(after.filter(e => e.type === 'turn/start').length, before.filter(e => e.type === 'turn/start').length + 1)
    assert.equal(a.inbox.nextTurn.length, 0)
    result.warmMaintenance = { queuedId: queued.id, heldWithoutTurn: true, whenIdleWaited: true, replayedOnce: true }

    const cold = await create('sdk-cold-inbox')
    result.sessionId = cold.id
    // Keep this maintenance alive until the parent kills the process after the
    // real persistence flush. dispose() would discard the Inbox.
    void cold.runMaintenance(async () => { await new Promise(() => {}) })
    const pending = message('original cold Inbox input')
    cold.followup(pending)
    const events = await read(cold)
    assert.equal(events.filter(e => e.type === 'turn/start').length, 0)
    result.pending = [...cold.inbox.nextTurn]
    result.eventCount = events.length
    await writeFile(config.result, JSON.stringify(result, null, 2))
    process.stdout.write('SDK_INBOX_FLUSHED\n')
    return
  }

  // A fresh OS process resolves the same Session, without sending any message.
  const resolved = await controller.resolveAgent(result.sessionId)
  if ('error' in resolved) throw resolved.error
  const agent = resolved.agent
  result.publicMethods.agentPause = typeof agent.pause
  result.publicMethods.agentWake = typeof agent.wake
  const before = await read(agent)
  const pending = [...agent.inbox.nextTurn]
  await agent.whenIdle()
  await agent.runMaintenance(async () => {})
  await delay(150)
  const after = await read(agent)
  assert.deepEqual([...agent.inbox.nextTurn], pending)
  assert.equal(before.filter(e => e.type === 'turn/start').length, 0)
  assert.equal(after.filter(e => e.type === 'turn/start').length, 0)
  assert.equal(requests.length, 0)
  result.pending = [...agent.inbox.nextTurn]
  result.eventCount = after.length
  result.noInputColdResolve = { modelCalls: requests.length, unchangedInbox: true, turnStarts: 0 }
  await writeFile(config.result, JSON.stringify(result, null, 2))
  ctx.appExit(0)
}
