// Child Host fixture for testing real OS SIGKILL crash idempotency after budgeted surfaceOp flush.
import { Context, Service } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Sessions from '@deepseek-ai/dsh-session-store'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import * as SessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import Projections from '@deepseek-ai/dsh-session-projection'
import Agents from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import Llm, { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm'
import Query from '@deepseek-ai/dsh-session-query'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import PersistedPersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import LocalSubprocess from '@deepseek-ai/dsh-subprocess-local'
import * as mbot from '../plugin/index.js'
import * as botTools from '../plugin/tools.js'
import * as runtime from '../plugin/runtime.js'

const [ws, sessionRoot, sessionId, budgetJson] = process.argv.slice(2)
const budgetCfg = JSON.parse(budgetJson)

const ctx = new Context()
await ctx.plugin(PersistedSessionDataService); await ctx.plugin(Sessions)
await ctx.plugin(SessionPersistence, { root: sessionRoot, compression: 'none' })
await ctx.plugin(Projections)
await ctx.plugin(Agents)
await ctx.plugin(Llm)
await ctx.plugin(SystemPrompt)
await ctx.plugin(Tools); await ctx.plugin(NativeToolRegistry)
await ctx.plugin(LocalSubprocess)
class Policy extends Service {
  constructor(c) { super(c, 'sandboxPolicy') }
  resolve() { return { mode: 'danger-full-access', workspaceRoot: ws } }
}
await ctx.plugin(Policy)
class Reads extends Query {}
await ctx.plugin(Reads)
class MemoryLoader extends Loader { commit() {} }
await ctx.plugin(MemoryLoader)
ctx.loader.builtins.mbot = mbot
const id = await ctx.loader.create({ name: 'cordis:mbot', config: { workspace: ws } })
await ctx.loader.await()
const entry = ctx.loader.resolve(id)
let cfg = { workspace: ws }
class Editor extends Service {
  constructor(c) { super(c, 'configEditor') }
  entries() { return [entry] }
  configuration() { return [{ entry, inherited: {}, override: structuredClone(cfg) }] }
  async edit(_target, update) { cfg = update(cfg, {}); await ctx.loader.update(id, { config: cfg }) }
}
await ctx.plugin(Editor)
await ctx.mbot.execute('mbot', ['init'])
const bot = await ctx.mbot.importBot(ws, { defaultRole: 'chief' })
await ctx.plugin(botTools)
await ctx.plugin(AgentLoop, { agents: [] })
await ctx.plugin(runtime, { workers: false, contextBudget: budgetCfg })

let turnCount = 0
class Scripted extends LlmAdapter {
  async resolveModel(provider, model) { return { provider, id: model, name: model, context: { contextWindow: 16384 } } }
  async *stream() {
    turnCount++
    if (turnCount === 5) {
      // Turn 5 pre-step has already applied surfaceOp folding Turns 1..3; flush Session
      // and hold before Turn 5 finishes or commits its Git checkpoint so parent sends SIGKILL.
      const agent = ctx.agents.get(sessionId)
      await ctx.sessions.flush(agent.session)
      const folded = (await ctx.sessionQuery.readSurface(sessionId)).events
        .filter(e => e.data?.source?.form === 'mbot-folded-turn')
        .map(e => e.seq)
      process.stdout.write(`${JSON.stringify({ ready: true, botId: bot.botId, foldedSeqs: folded, registry: ctx.mbot.registry() })}\n`)
      await new Promise(() => {})
    }
    yield { type: 'block-start', index: 0, blockType: 'reasoning' }
    yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: `${'长推理分析：'.repeat(160)}\n决定：选择路径 ${turnCount}，原因：稳定。\n` } }
    yield { type: 'block-start', index: 1, blockType: 'text' }
    yield { type: 'block-end', index: 1, block: { type: 'text', text: `Turn ${turnCount} done.` } }
    yield { type: 'usage', usage: { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 9000, totalTokens: 10100 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}
ctx.llm.registerAdapter(['runtime-test'], new Scripted())
const handle = await ctx.agents.create({
  sessionId,
  meta: { cwd: ws },
  agentOptions: { provider: 'runtime-test', model: 'scripted' },
  setup: (_c, agent) => ctx.mbotRuntime.attach(agent, { botId: bot.botId }),
})
await ctx.configEditor.edit(entry, current => ({
  ...current,
  registry: {
    ...current.registry,
    revision: current.registry.revision + 1,
    bots: current.registry.bots.map(item => item.botId !== bot.botId ? item : {
      ...item, workspaceId: 'ws-sigkill', mainSessionId: sessionId,
      binding: { state: 'ready', pendingSessionId: null, error: null },
    }),
  },
}))
for (let i = 1; i <= 4; i++) {
  handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: `SIGKILL fixture turn ${i}` }], source: { kind: 'user' } }))
  await handle.agent.whenIdle()
  await ctx.mbotRuntime.settled(handle.agent)
}
handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'SIGKILL fixture turn 5 (will crash mid-turn)' }], source: { kind: 'user' } }))
