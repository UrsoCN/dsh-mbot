// Loaded by the installed rc.5 Web Harness, in a private fixture profile only.
import assert from 'node:assert/strict'
import { readFile, writeFile, rename } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { createHash } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { inspectBot } from '../plugin/management.js'
import { processIdentity, recoveryScene } from './recovery-proc.mjs'

export const inject = ['mbot', 'mbotRuntime', 'mbotIpc', 'mbotManagement', 'workspaceController', 'workspaceRegistry', 'sessionController', 'sessionPersistence', 'sessions', 'sessionQuery', 'llm', 'appExit']
export function apply(ctx) { void setImmediate().then(() => probe(ctx)) }
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

async function probe(ctx) {
  const file = process.env.MBOT_RECOVERY_ENTITIES_STATE
  const phase = process.env.MBOT_RECOVERY_ENTITIES_PHASE
  let modelCalls = 0
  ctx.on('llm/before-request', () => { modelCalls++ })
  try {
    let state, bot
    if (phase === 'seed') {
      const initialized = await ctx.mbot.initialize(process.env.MBOT_RECOVERY_ENTITIES_WS)
      assert.equal(initialized.exitCode, 0, initialized.stderr)
      bot = ctx.mbot.registry().bots[0]
      const { agent } = await ctx.sessionController.resolveAgent(bot.mainSessionId)
      assert.ok(agent)
      const offline = `${bot.workspacePath}.offline`
      await rename(bot.workspacePath, offline)
      try {
        assert.ok((await inspectBot(ctx.mbot, bot)).issues.some(issue => issue.code === 'data-missing'))
        assert.deepEqual(ctx.mbot.registry().bots[0], bot)
      } finally { await rename(offline, bot.workspacePath) }
      await ctx.workspaceController.archiveSession({ sessionId: agent.id })
      assert.ok((await inspectBot(ctx.mbot, bot)).issues.some(issue => issue.code === 'session-archived'))
      await assert.rejects(ctx.mbot.resolveMainSession(bot.botId), /archived/u)
      await ctx.workspaceController.unarchiveSession({ sessionId: agent.id })
      assert.equal((await ctx.mbot.resolveMainSession(bot.botId)).mainSessionId, agent.id)
      const pending = createUserMessage({ content: [{ type: 'text', text: 'Original pending Inbox\n原字节 🌱  "quoted"\t尾部 ' }], source: { kind: 'user' } })
      agent.inbox.splice('next-turn', 0, 0, [pending])
      await ctx.sessions.flush(agent.session)
      const log = await ctx.sessionQuery.readSession(agent.id)
      state = { bot, pending: structuredClone(agent.inbox.nextTurn), nativeHash: digest(log.events), nativeCount: log.events.length,
        location: ctx.sessionPersistence.locate(agent.session.header).path, scene: await recoveryScene(bot.workspacePath), endpoint: ctx.mbotIpc.status(),
        identity: await processIdentity(process.pid), checks: ['real-missing-data-observation', 'real-controller-archive-refusal', 'real-controller-return-same-session', 'flushed-inbox'] }
      assert.equal(modelCalls, 0)
      await writeFile(file, JSON.stringify(state), { mode: 0o600 })
      process.stdout.write('RECOVERY_ENTITIES_READY\n')
      await createInterface({ input: process.stdin })[Symbol.asyncIterator]().next()
      // True process boundary. Explicit Agent disposal would discard Inbox.
      process.exit(0)
    }
    state = JSON.parse(await readFile(file, 'utf8'))
    bot = ctx.mbot.bot({ botId: state.bot.botId })
    assert.deepEqual(bot, state.bot)
    if (phase === 'contend') {
      const resolved = await ctx.sessionController.resolveAgent(bot.mainSessionId)
      assert.equal(resolved.error?.code, 'session/writer-held', resolved.error?.message)
      assert.equal(ctx.mbotIpc.status().state, 'busy')
      assert.deepEqual(await recoveryScene(bot.workspacePath), state.scene)
      assert.equal(modelCalls, 0)
      await writeFile(`${file}.contend`, JSON.stringify({ checks: ['real-two-host-writer-held', 'real-two-host-endpoint-busy'], identity: await processIdentity(process.pid) }))
    } else if (phase === 'missing') {
      assert.ok((await inspectBot(ctx.mbot, bot)).issues.some(issue => issue.code === 'session-missing'))
      const create = ctx.sessionController.create.bind(ctx.sessionController)
      let creations = 0
      ctx.sessionController.create = async request => { creations++; return create(request) }
      const absent = await ctx.sessionController.resolveAgent(bot.mainSessionId)
      assert.equal(absent.error?.code, 'session/not-found', absent.error?.message)
      await assert.rejects(ctx.mbot.resolveMainSession(bot.botId), /not found|workspace needs .*repair/u)
      assert.equal(creations, 0)
      assert.deepEqual(ctx.mbot.registry().bots[0], bot)
      assert.deepEqual(await recoveryScene(bot.workspacePath), state.scene)
      assert.equal(modelCalls, 0)
      await writeFile(`${file}.missing`, JSON.stringify({ checks: ['real-missing-session-no-replacement', 'identity-and-data-retained'] }))
    } else if (phase === 'restored') {
      assert.equal((await ctx.mbot.resolveMainSession(bot.botId)).mainSessionId, bot.mainSessionId)
      const { agent } = await ctx.sessionController.resolveAgent(bot.mainSessionId)
      assert.deepEqual(agent.inbox.nextTurn, state.pending)
      const log = await ctx.sessionQuery.readSession(agent.id)
      assert.equal(digest(log.events.slice(0, state.nativeCount)), state.nativeHash)
      assert.equal(ctx.mbotIpc.status().state, 'ready')
      assert.notEqual(ctx.mbotIpc.status().instanceId, state.endpoint.instanceId)
      assert.deepEqual(await recoveryScene(bot.workspacePath), state.scene)
      assert.equal(modelCalls, 0)
      await ctx.sessions.flush(agent.session)
      await writeFile(`${file}.restored`, JSON.stringify({ checks: ['real-crash-restart-same-session', 'original-inbox-and-native-prefix', 'endpoint-handoff-after-exit', 'zero-model-replay'],
        identity: await processIdentity(process.pid), inboxHash: digest(agent.inbox.nextTurn), nativeHash: state.nativeHash }))
      process.exit(0)
    } else throw new Error('Unknown entity acceptance phase')
    ctx.appExit(0)
  } catch (error) {
    await writeFile(`${file}.${phase}.failure`, JSON.stringify({ error: error.stack }))
    ctx.appExit(1)
  }
}
