// Actual Host process boundary: drain native/tool/Git/flush before exit, then
// resume the same persisted Session without disposing its Inbox.
import { readFile, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context, Service } from '@deepseek-ai/cordis'
import Sessions, { foldSurface } from '@deepseek-ai/dsh-session-store'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import * as Persistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import Projections from '@deepseek-ai/dsh-session-projection'
import Agents from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import Llm, { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm'
import Query from '@deepseek-ai/dsh-session-query'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools, { defineTool } from '@deepseek-ai/dsh-tools'
import LocalSubprocess from '@deepseek-ai/dsh-subprocess-local'
const [mode, configFile, storage, packedRoot] = process.argv.slice(2)
const packageRoot = packedRoot ?? fileURLToPath(new URL('../', import.meta.url))
const moduleAt = path => import(pathToFileURL(join(packageRoot, path)).href)
const host = await moduleAt('plugin/index.js')
const runtime = await moduleAt('plugin/runtime.js')
const { readContextEvidence, contextEvidence } = await moduleAt('plugin/context-restore.js')
const { proveTurnReceipt } = await moduleAt('plugin/receipt-proof.js')
const { MessageIndex } = await moduleAt('plugin/messages.js')
const { contextAuditEvent } = await moduleAt('plugin/context-state.js')
const config = JSON.parse(await readFile(configFile, 'utf8'))
const commands = createInterface({ input: process.stdin })[Symbol.asyncIterator]()
const command = async expected => {
  const value = await commands.next()
  if (value.done || value.value !== expected) throw new Error(`Expected ${expected}`)
}
const report = (stage, value) => new Promise((resolve, reject) => process.stdout.write(JSON.stringify({ stage, ...value }) + '\n', error => error ? reject(error) : resolve()))
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const message = text => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
const ctx = new Context()
ctx.on('agent/error', ({ error }) => process.stderr.write(String(error.stack ?? error) + '\n'))
await ctx.plugin(PersistedSessionDataService); await ctx.plugin(Sessions)
await ctx.plugin(Persistence, { root: storage, compression: 'none' })
await ctx.plugin(Projections)
await ctx.plugin(Agents)
await ctx.plugin(Llm)
await ctx.plugin(SystemPrompt)
await ctx.plugin(Tools); await ctx.plugin(NativeToolRegistry)
await ctx.plugin(LocalSubprocess)
await ctx.plugin(Query)
const hostOwner = ctx.plugin(host, config); await hostOwner
await ctx.plugin(AgentLoop, { agents: [] })
class Policy extends Service {
  constructor(ctx) { super(ctx, 'sandboxPolicy') }
  resolve() { return { mode: 'danger-full-access', workspaceRoot: config.workspace } }
}
await ctx.plugin(Policy)
const owner = ctx.plugin(runtime, { workers: false }); await owner
let requests = 0
class Scripted extends LlmAdapter {
  async resolveModel(provider, model) { return { provider, id: model, name: model, context: { contextWindow: 16384 } } }
  async *stream() {
    requests++
    const block = mode === 'drain' ? { type: 'tool-call', id: 'drain-writer-call', name: 'drain_writer', arguments: '{}' } : { type: 'text', text: 'Continued after actual Host restart.' }
    yield { type: 'block-start', index: 0, blockType: block.type }
    yield { type: 'block-end', index: 0, block }
    yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }
    yield { type: 'finish', reason: { kind: mode === 'drain' ? 'tool-calls' : 'stop' } }
  }
}
// Native resume retains the persisted CallConfig provider from the seed Session.
ctx.llm.registerAdapter(['runtime-test', 'drain-fixture'], new Scripted())
const entered = Promise.withResolvers(), cancelled = Promise.withResolvers(), release = Promise.withResolvers()
if (mode === 'drain') {
  ctx.tools.register(defineTool({ name: 'drain_writer', description: 'A known writer whose cancellation cleanup must drain', parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(_args, exec) {
      entered.resolve()
      await new Promise(resolve => exec.signal.aborted ? resolve() : exec.signal.addEventListener('abort', resolve, { once: true }))
      cancelled.resolve()
      await release.promise
      await writeFile(join(config.workspace, 'inbox/drain-writer.md'), 'Late known writer joined before Host exit.\n')
      return 'joined'
    } }))
  ctx.mbotRuntime.foregroundTool('drain_writer')
}
const handle = await ctx.agents.resume({ resumeSessionId: config.sessionId, agentOptions: { provider: 'drain-fixture', model: 'scripted' } })
const agent = handle.agent
await ctx.mbotRuntime.attach(agent, { botId: config.registry.bots.find(bot => bot.mainSessionId === agent.id).botId })
async function evidence() {
  const log = await ctx.sessionQuery.readSession(agent.id)
  const botId = config.registry.bots.find(bot => bot.mainSessionId === agent.id).botId
  const restored = await readContextEvidence(config.workspace, { botId, log })
  const { actors, ...checkpoint } = restored.checkpoint
  const compactions = [...contextEvidence(restored, log, botId, foldSurface).values()]
  const index = new MessageIndex()
  for (const event of log.events) index.apply(event, log.inheritedEventCount)
  const record = [...index.requests.values()].find(record => record.message.source.mbot?.requestId === 'before-drain')
  const turn = index.turns.get(record.turn)
  const events = log.events.filter(event => event.seq >= turn.startSeq && event.seq <= turn.endSeq && contextAuditEvent(event))
  const proof = await proveTurnReceipt({ workspace: config.workspace, botId, sessionId: agent.id, record, turn, events, workers: [], confirmation: 'confirmed' })
  if (!proof.final) throw new Error('Historical reply lost its native/Git proof')
  return { pid: process.pid, sessionId: agent.id, pending: structuredClone(agent.inbox.nextTurn), requests, checkpoint, compactions, reply: proof.reply,
    eventCount: log.events.length, eventHash: hash(log.events), prefixHash: hash(log.events.slice(0, config.prefixCount ?? log.events.length)) }
}
await report('RESTORED', await evidence())
if (mode === 'drain') {
  agent.followup(message('Start the known drain writer.'))
  await entered.promise
  agent.inbox.splice('next-turn', 0, 0, [message('Queued while draining one.\n原字节：空格  与 emoji 🌱'), message('Queued while draining two.\n"quoted" \\ literal\t尾部 ')])
  await ctx.sessions.flush(agent.session)
  await report('DRAIN_READY', {})
  await command('CLOSE')
  let closed = false
  const closing = (async () => {
    await owner.dispose()
    await hostOwner.dispose()
    closed = true
  })()
  await cancelled.promise
  await delay(30)
  await report('DRAIN_BLOCKED', { closed, ...await evidence() })
  await command('RELEASE'); release.resolve()
  await closing
  await ctx.sessions.flush(agent.session)
  await report('DRAIN_DONE', { closed, ...await evidence() })
} else if (mode === 'resume') {
  await command('RUN')
  agent.followup(message('Explicit input drives the retained native Inbox.'))
  await agent.whenIdle(); await ctx.mbotRuntime.settled(agent)
  await owner.dispose(); await hostOwner.dispose(); await ctx.sessions.flush(agent.session)
  await report('CONTINUED', await evidence())
} else throw new Error('Unsupported drain fixture mode')
// AgentHandle.dispose discards Inbox. Exit only after the tested native flush.
process.exit(0)
