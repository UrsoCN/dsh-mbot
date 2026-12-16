// An actual native Host process, using the byte-verified maintained IM package.
// Only the final transport is local. It is never a real platform ack claim.
import { readFile, writeFile, open } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { Context, Service } from '@deepseek-ai/cordis'
import Sessions from '@deepseek-ai/dsh-session-store'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import * as Persistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import Projections from '@deepseek-ai/dsh-session-projection'
import Agents from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import Llm, { LlmAdapter } from '@deepseek-ai/dsh-llm'
import Query from '@deepseek-ai/dsh-session-query'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import PersistedPersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import LocalSubprocess from '@deepseek-ai/dsh-subprocess-local'
const [mode, configPath] = process.argv.slice(2)
const config = JSON.parse(await readFile(configPath, 'utf8'))
const packageRoot = config.packageRoot ?? fileURLToPath(new URL('../', import.meta.url))
const moduleAt = path => import(pathToFileURL(join(packageRoot, path)).href)
const host = await moduleAt('plugin/index.js'), runtime = await moduleAt('plugin/runtime.js')
const { contextHash } = await moduleAt('core/conversation/hash.js')
const manifest = JSON.parse(await readFile(join(packageRoot, 'patches/dsh-im-mbot-v1/manifest.json'), 'utf8'))
const imFile = join(config.imPackage, 'src/channels/shared/external-consumer.mjs')
const actualHash = createHash('sha256').update(await readFile(imFile)).digest('hex')
if (actualHash !== manifest.addedFiles['src/channels/shared/external-consumer.mjs'].sha256) throw new Error('Fixed IM SDK source mismatch')
const { CapturedInboundStore } = await import(pathToFileURL(imFile).href)
const commands = createInterface({ input: process.stdin })[Symbol.asyncIterator]()
const wait = async () => { await commands.next() }
const report = (stage, data = {}) => new Promise((resolve, reject) => process.stdout.write(JSON.stringify({ stage, pid: process.pid, ...data }) + '\n', e => e ? reject(e) : resolve()))
const ctx = new Context()
ctx.on('agent/error', ({ error }) => process.stderr.write(String(error.stack ?? error) + '\n'))
await ctx.plugin(PersistedSessionDataService); await ctx.plugin(Sessions); await ctx.plugin(Persistence, { root: config.storage, compression: 'none' })
await ctx.plugin(Projections); await ctx.plugin(Agents); await ctx.plugin(Llm); await ctx.plugin(SystemPrompt)
await ctx.plugin(Tools); await ctx.plugin(NativeToolRegistry); await ctx.plugin(LocalSubprocess); await ctx.plugin(Query)
await ctx.plugin(host, { workspace: config.workspace, registry: config.registry })
await ctx.plugin(AgentLoop, { agents: [] })
class Policy extends Service {
  constructor(ctx) { super(ctx, 'sandboxPolicy') }
  resolve() { return { mode: 'danger-full-access', workspaceRoot: config.workspace } }
}
await ctx.plugin(Policy); const owner = ctx.plugin(runtime, { workers: false }); await owner
let modelCalls = 0
class Scripted extends LlmAdapter {
  async resolveModel(provider, model) { return { provider, id: model, name: model, context: { contextWindow: 16384 } } }
  async *stream() { modelCalls++; throw new Error('Outbox restart must never replay a model') }
}
ctx.llm.registerAdapter(['runtime-test'], new Scripted())
const handle = await ctx.agents.resume({ resumeSessionId: config.sessionId, agentOptions: { provider: 'runtime-test', model: 'scripted' } })
const agent = handle.agent
const bot = config.registry.bots.find(bot => bot.mainSessionId === agent.id)
await ctx.mbotRuntime.attach(agent, { botId: bot.botId })
const store = new CapturedInboundStore(config.externalDirectory)
const controller = { async replyChecked(accountId, route, text, options) {
  if (mode === 'before-sdk') { await report('CLAIMED_BEFORE_SDK'); await wait() }
  const result = await store.reply(config.target.channel, accountId, options.expectedFingerprint, route, text, async evidence => {
    // A durable stand-in for the external system, held outside both journals.
    const external = await open(config.sendsPath, 'a', 0o600)
    try { await external.writeFile(JSON.stringify({ route: evidence.reply, text }) + '\n'); await external.sync() }
    finally { await external.close() }
    if (mode === 'during-sdk') { await report('EXTERNAL_ACCEPTED'); await wait() }
    return { id: 'local-confirmed-provider' }
  }, options.signal)
  if (mode === 'after-sdk') { await report('SDK_RECEIPT_DURABLE'); await wait() }
  return result
} }
const transport = runtime.capturedReplyTransport(controller, config.target)
const mailbox = ctx.mbotRuntime.ownerMailbox(agent, { ...config.ownerBinding, replyRoute: transport.target.replyRoute })
const outbox = ctx.mbotRuntime.replyOutbox(mailbox, transport)
const before = await outbox.inspect(config.requestId)
const nativeBefore = await ctx.sessionQuery.readSession(agent.id)
const nativeHash = contextHash(nativeBefore.events)
const sourcePrefixHash = contextHash(nativeBefore.events.slice(0, config.sourcePrefixCount))
if (nativeBefore.events.length < config.sourcePrefixCount) throw new Error('Missing native source prefix')
await report('RESTORED', { outbox: before, sessionId: agent.id, nativeHash, sourcePrefixHash,
  nativeEventCount: nativeBefore.events.length, modelCalls })
if (mode !== 'inspect') {
  const delivered = await outbox.deliver(config.requestId)
  await report('DELIVERY', { outbox: delivered, modelCalls })
  if (mode === 'after-delivery') await wait()
  if (['recover', 'ack', 'ack-intent'].includes(mode) && delivered.phase === 'delivered') {
    const acknowledgement = { replyId: delivered.replyId, replyHash: delivered.replyHash, targetHash: delivered.targetHash,
      attemptId: delivered.attemptId, receipt: delivered.receipt }
    const acked = await outbox.ack(config.requestId, acknowledgement)
    await writeFile(config.ackPath, JSON.stringify(acknowledgement), { mode: 0o600 })
    await report('ACKED', { outbox: acked, modelCalls })
  }
}
await owner.dispose(); await ctx.sessions.flush(agent.session)
await report('CLOSED', { modelCalls })
// No dispose of AgentHandle: SIGKILL or real exit is the tested boundary.
process.exit(0)
