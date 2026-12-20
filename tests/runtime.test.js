import { createMaintenanceRecord } from '../core/journal/maintenance.js'
import { historicalJournalBridge } from './historical-journal-bridge.mjs'
import { recoverAfterExitedScan, recoveryScene, processIdentity } from './recovery-proc.mjs'
import { unreadableWriter } from './proc-writer-fixture.mjs'
import { openNativeRead } from '../plugin/dsh-adapter/storage.js'
import { proveTurnReceipt } from '../plugin/receipt-proof.js'
import { runtimeRecoveryData } from '../plugin/runtime-recovery-data.js'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, mkdir, chmod, lstat, symlink, unlink, rename, readdir, rm } from 'node:fs/promises'
import { execFileSync, spawn } from 'node:child_process'
import { createConnection } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context, Service } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Sessions from '@deepseek-ai/dsh-session-store'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import PersistedPersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import * as SessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import Projections from '@deepseek-ai/dsh-session-projection'
import Agents, { installModelSelection } from '@deepseek-ai/dsh-agent'
import Subagents from '@deepseek-ai/dsh-subagent'
import * as SpawnProvider from '@deepseek-ai/dsh-subagent-spawn-in-process'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import Llm, { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm'
import Query from '@deepseek-ai/dsh-session-query'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import BasicCompaction from '@deepseek-ai/dsh-compaction-basic'
import Tools, { defineTool } from '@deepseek-ai/dsh-tools'
import Bash from '@deepseek-ai/dsh-bash-local'
import Fs from '@deepseek-ai/dsh-fs-local'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import * as ShellEnv from '@deepseek-ai/dsh-shell-env'
import * as nativeBash from '@deepseek-ai/dsh-tool-bash'
import LocalSubprocess from '@deepseek-ai/dsh-subprocess-local'
import * as mbot from '../plugin/index.js'
import * as botTools from '../plugin/tools.js'
import * as runtime from '../plugin/runtime.js'
import Commands from '@deepseek-ai/dsh-commands'
import * as botCommands from '../plugin/commands.js'
import { MessageIndex } from '../plugin/messages.js'
import { runtimeCells } from '../plugin/runtime-cells.js'
import { interruptedTurnClosers } from '@deepseek-ai/dsh-session'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import { workerProof, workerCompletion } from '../plugin/worker-proof.js'
import * as ipc from '../plugin/ipc.js'
import { ipcLocation, profileLocation, requestHost, maxFrameBytes } from '../plugin/ipc-protocol.js'
import { readonlyLegacy } from '../plugin/readonly-migration.js'
import { recoveryInput } from '../plugin/recovery-proof.js'
import { verifyRecoveryAudit } from '../plugin/recovery-audit.js'
import { openTurn } from '../plugin/turn.js'
import { domainOwnership, domainCandidateOwnership, domainCompactionOwnership } from '../plugin/domain-contract.js'
import { conversationViewScope } from '../plugin/conversation-view.js'
import { captureContext } from '../plugin/context-checkpoint.js'
import { contextSnapshotType, contextHash, contextAuditEvent } from '../plugin/context-state.js'
import { compactInputType, compactOutputType, summaryPurpose, summarySources, verifyCompactionSources, domainHistoryAuthority, sealCompactionAudit } from '../core/conversation/compaction.js'
import { domainCandidateToolSchema, domainToolSchema, registerDomainBotctl } from '../plugin/domain-tools.js'
import { captureDomainDream } from '../plugin/dsh-adapter/maintenance-evidence.js'
import { domainDreamRequest, validateDomainDreamPlan } from '../core/maintenance/domain-dream-plan.js'
import { readMaintenanceJournal, writeMaintenanceJournal, registerActiveMaintenance, maintenanceLocation } from '../core/maintenance/journal.js'
import { domainCompactResultType, compactReportPath } from '../core/maintenance/domain-compact-audit.js'
import { restoreDreamCheckpoint } from '../plugin/dsh-adapter/maintenance-evidence.js'
import { normalizeContextBudgetConfig, planSurfaceBudget } from '../core/conversation/surface-budget.js'
import { readTaskState } from '../core/conversation/task-state.js'
import { dreamCheckpointPath, dreamReportPath, dreamResultType } from '../core/maintenance/domain-dream-audit.js'
import { CapturedInboundStore, normalizeTelegramExternal } from '../patches/dsh-im-mbot-v1/external-consumer.mjs'

const root = await mkdtemp('/tmp/mbot-runtime-tests.')
process.env.DSH_HOME = join(root, 'dsh')
process.env.XDG_CONFIG_HOME = join(root, 'config')
process.env.GIT_AUTHOR_NAME = process.env.GIT_COMMITTER_NAME = 'MBot Runtime tests'
process.env.GIT_AUTHOR_EMAIL = process.env.GIT_COMMITTER_EMAIL = 'mbot-tests@example.invalid'
delete process.env.MBOT_RUN_ID
delete process.env.MBOT_WS
let sequence = 0
const git = (workspace, ...args) => execFileSync('git', ['-C', workspace, ...args], { encoding: 'utf8' }).trim()
async function interruptedMaintenancePublication(t, workspace, record) {
  const location = await maintenanceLocation(workspace)
  const input = join(root, `maintenance-publication-${++sequence}.json`)
  await writeFile(input, JSON.stringify({ workspace, env: { MBOT_STATE_DIR: location.root }, record }), { mode: 0o600 })
  const child = spawn(process.execPath, [fileURLToPath(new URL('./maintenance-journal-crash.mjs', import.meta.url)),
    input, 'write', 'publish', fileURLToPath(new URL('../', import.meta.url))], { stdio: ['ignore', 'pipe', 'pipe'] })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  const timer = setTimeout(() => child.kill('SIGKILL'), 10000)
  t.after(() => { clearTimeout(timer); if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') })
  const exit = await new Promise((resolve, reject) => {
    child.once('error', reject); child.once('exit', (code, signal) => resolve({ code, signal }))
  })
  clearTimeout(timer)
  assert.equal(exit.signal, 'SIGKILL', stderr)
  await assert.rejects(readFile(`/proc/${child.pid}/stat`), { code: 'ENOENT' })
  const published = await readMaintenanceJournal(workspace)
  assert.equal(published.record.ownerPid, child.pid)
  assert.equal(published.record.phase, record.phase)
  await assert.rejects(readFile(published.file), { code: 'ENOENT' })
  return published
}
// Only the orphaned Git fixture uses this check. ESRCH from an open proc file
// is a read/exit race, not proof by itself: probe the same PID before proceeding.
function orphanedGitIdentity(pid, stat) {
  const end = stat.lastIndexOf(') '), fields = stat.slice(end + 2).trim().split(/\s+/u)
  assert.ok(end > 0 && stat.startsWith(`${pid} (`) && /^[A-Z]$/u.test(fields[0]) && /^\d+$/u.test(fields[19]),
    'Cannot identify the orphaned Git writer')
  return { state: fields[0], startTime: fields[19] }
}
async function orphanedGitExited(pid, startTime, readStat = () => readFile(`/proc/${pid}/stat`, 'utf8'),
  probe = () => process.kill(Number(pid), 0)) {
  let stat
  try { stat = await readStat() }
  catch (error) {
    if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error
    try { probe() }
    catch (inspection) { if (inspection.code === 'ESRCH') return true; throw inspection }
    return false
  }
  const identity = orphanedGitIdentity(pid, stat)
  assert.equal(identity.startTime, startTime, 'Orphaned Git writer PID identity changed')
  return identity.state === 'Z'
}
test('orphaned Git exit detection confirms ESRCH and rejects live or unknown PID identities', async () => {
  const pid = '123', startTime = '456', missing = Object.assign(new Error('gone'), { code: 'ESRCH' })
  const stat = (state, birth = startTime) => `${pid} (git fixture) ${[state, ...Array(18).fill('0'), birth].join(' ')}`
  const failedRead = async () => { throw missing }
  assert.equal(await orphanedGitExited(pid, startTime, failedRead, () => { throw missing }), true)
  assert.equal(await orphanedGitExited(pid, startTime, failedRead, () => {}), false)
  assert.equal(await orphanedGitExited(pid, startTime, async () => stat('S')), false)
  assert.equal(await orphanedGitExited(pid, startTime, async () => stat('Z')), true)
  await assert.rejects(orphanedGitExited(pid, startTime, async () => stat('Z', '789')), /PID identity changed/u)
  await assert.rejects(orphanedGitExited(pid, startTime, async () => 'invalid'), /Cannot identify/u)
  await assert.rejects(orphanedGitExited(pid, startTime, failedRead,
    () => { throw Object.assign(new Error('unknown'), { code: 'EPERM' }) }), { code: 'EPERM' })
  await assert.rejects(orphanedGitExited(pid, startTime,
    async () => { throw Object.assign(new Error('unreadable'), { code: 'EACCES' }) }), { code: 'EACCES' })
})
// The production /proc proof deliberately refuses disappearing, uninspectable
// PIDs. Retry the PUBLIC operation only after that PID exited and the refusal
// demonstrably left Git/data/journal unchanged. Live/unknown writers still fail.
async function recoverNativeTurn(ctx, options, retry = {}) {
  const registry = ctx.mbot.registry()
  const retired = registry.retiredBots.find(entry => entry.bot.botId === options.botId)
  const workspace = (retired?.bot ?? ctx.mbot.bot(options)).workspacePath
  return recoverAfterExitedScan({ workspace, recover: () => ctx.mbot.recoverTurn(options), ...retry })
}
const message = text => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })

function* response(text, tool) {
  const block = tool ? { type: 'tool-call', id: `runtime-tool-${++sequence}`, name: tool.name, arguments: JSON.stringify(tool.args) }
    : { type: 'text', text }
  yield { type: 'block-start', index: 0, blockType: block.type }
  yield { type: 'block-end', index: 0, block }
  yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }
  yield { type: 'finish', reason: { kind: tool ? 'tool-calls' : 'stop' } }
}

async function app(t, script, options = {}) {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(PersistedSessionDataService); await ctx.plugin(Sessions)
  if (options.persistence) await ctx.plugin(SessionPersistence, { root: options.sessionRoot ?? join(root, `native-sessions-${++sequence}`), compression: options.sessionCompression ?? 'none' })
  await ctx.plugin(Projections)
  await ctx.plugin(Agents)
  await ctx.plugin(Llm)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(Tools); await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(LocalSubprocess)
  if (options.bash || options.workers) { await ctx.plugin(Fs); await ctx.plugin(WorkingDirectory) }
  if (options.bash) {
    await ctx.plugin(ShellEnv, { dshHome: process.env.DSH_HOME })
    await ctx.plugin(Bash)
    await ctx.plugin(nativeBash)
  }
  class Policy extends Service {
    constructor(ctx) { super(ctx, 'sandboxPolicy') }
    resolve() { return { mode: 'danger-full-access', workspaceRoot: root } }
  }
  if (options.workers) await ctx.plugin(SandboxPolicy, { mode: options.policy ?? 'danger-full-access', workspaceRoot: root })
  else await ctx.plugin(Policy)
  class Reads extends Query {}
  await ctx.plugin(Reads)
  class MemoryLoader extends Loader { commit() {} }
  await ctx.plugin(MemoryLoader)
  ctx.loader.builtins.mbot = mbot
  const ws = join(root, `Bot ${++sequence}`)
  if (options.historicalBundle) execFileSync('git', ['clone', options.historicalBundle, ws], { stdio: 'pipe' })
  const id = await ctx.loader.create({ name: 'cordis:mbot', config: { workspace: ws } })
  await ctx.loader.await()
  const entry = ctx.loader.resolve(id)
  let config = { workspace: ws }
  class Editor extends Service {
    constructor(ctx) { super(ctx, 'configEditor') }
    entries() { return [entry] }
    configuration() { return [{ entry, inherited: {}, override: structuredClone(config) }] }
    async edit(target, update) {
      assert.equal(target.fiber.uid, entry.fiber.uid)
      config = update(config, {})
      await ctx.loader.update(id, { config })
    }
  }
  await ctx.plugin(Editor)
  if (!options.historicalBundle) assert.equal((await ctx.mbot.execute('mbot', ['init'])).exitCode, 0)
  const bot = await ctx.mbot.importBot(ws, { defaultRole: options.role ?? 'chief' })
  await ctx.plugin(botTools)
  await ctx.plugin(AgentLoop, { agents: [] })
  if (options.compaction) {
    await ctx.plugin(TokenMeter)
    if (options.compaction !== 'scoped') await ctx.plugin(BasicCompaction, { auto: options.compaction === 'automatic', headroomTokens: 0, retainTokens: 0, maxTokens: 1024 })
    if (!['automatic', 'scoped'].includes(options.compaction)) ctx.on('agent/pre-step', async ({ agent, messages, signal }, next) => {
      if (messages.some(message => message.content.some(block => block.type === 'text' && block.text.startsWith('compact:')))) {
        const surface = await ctx.sessionQuery.readSurface(agent.id)
        const first = surface.events.find(event => event.type === 'user/message' && ['user', 'compact-checkpoint'].includes(event.data.source.kind))
        const last = surface.events.findLast(event => event.type === 'assistant/message')
        if (first && last) await ctx.compaction.compactRegion(first.seq, last.seq, agent, signal)
      }
      return next()
    })
  }
  await options.beforeRuntime?.(ctx)
  let workerProvider
  if (options.workers) { await ctx.plugin(Subagents); workerProvider = ctx.plugin(SpawnProvider); await workerProvider }
  const owner = ctx.plugin(runtime, { ...(options.defaultWorkers ? {} : { workers: options.workers === true }),
    ...(options.compactMaxBytes ? { compactMaxBytes: options.compactMaxBytes } : {}),
    ...(options.contextBudget ? { contextBudget: options.contextBudget } : {}) })
  await owner
  const requests = []
  const errors = []
  ctx.on('agent/error', ({ error }) => { errors.push(error) })
  class Scripted extends LlmAdapter {
    async resolveModel(provider, model) { return { provider, id: model, name: model, context: { contextWindow: 16384 } } }
    async *stream(options) {
      requests.push({ sessionId: options.sessionId, purpose: options.purpose, messages: structuredClone(options.messages), tools: structuredClone(options.tools) })
      yield* await script(options, requests.length, ctx)
    }
  }
  ctx.llm.registerAdapter(['runtime-test'], new Scripted())
  const handle = await ctx.agents.create({ sessionId: `runtime-session-${++sequence}`, meta: { cwd: ws },
    agentOptions: { provider: 'runtime-test', model: 'scripted' }, setup: (_ctx, agent) => { if (options.modelNotices) installModelSelection(_ctx); return ctx.mbotRuntime.attach(agent, { botId: bot.botId }) } })
  if (options.main) await ctx.configEditor.edit(entry, current => ({ ...current, registry: { ...current.registry,
    revision: current.registry.revision + 1, bots: current.registry.bots.map(item => item.botId !== bot.botId ? item : {
      ...item, workspaceId: `workspace-${sequence}`, mainSessionId: handle.agent.id,
      binding: { state: 'ready', pendingSessionId: null, error: null },
    }) } }))
  return { ctx, ws, bot, agent: handle.agent, handle, requests, owner, errors, workerProvider }
}

async function settle(ctx, agent) { await agent.whenIdle(); await ctx.mbotRuntime.settled(agent) }

const conversationAccess = (spaceId = 'group-a') => ({ source: { adapterId: 'test-adapter', platform: 'qq',
  accountId: 'bot-account', spaceId, threadId: null, visibility: 'group', principalId: null },
  allowedSenders: ['alice'], replyRoute: `${spaceId}-route` })

// Exercise the real Agent/prompt/tool/audit stack before publishing domain
// activation. Only this fixture replaces reserved admission with openTurn;
// persistent registry and all production/public activation gates stay closed.
async function domainNativeFixture(t, script, options = {}) {
  const f = await app(t, script, { main: true, persistence: true, bash: true, ...options })
  const { ctx, ws, bot } = f
  const registration = await ctx.mbot.reserveConversation(bot.botId, conversationAccess())
  const directory = `memory/conversations/${registration.conversationId}`
  await mkdir(join(ws, directory), { recursive: true })
  const policy = { schemaVersion: 1, botId: bot.botId, conversationId: registration.conversationId,
    conversationKey: registration.conversationKey, role: 'chief', protocol: `${directory}/AGENTS.md`,
    soul: `${directory}/SOUL.md`, memory: [`${directory}/MEMORY.md`], references: [`${directory}/reference.md`] }
  for (const path of [policy.protocol, policy.soul, ...policy.memory, ...policy.references]) await writeFile(join(ws, path), `Published ${path.split('/').at(-1)}.\n`)
  await writeFile(join(ws, directory, 'VIEW.json'), JSON.stringify(policy))
  await writeFile(join(ws, 'MEMORY.md'), '# PRIVATE_MEMORY_CANARY\n')
  await writeFile(join(ws, 'bots/chief/SOUL.md'), '# PRIVATE_SOUL_CANARY\n')
  git(ws, 'add', '.'); git(ws, 'commit', '-m', 'human: publish domain prompt fixture')
  ctx.systemPrompt.section({ name: 'private:canary', order: 3, text: 'PRIVATE_SYSTEM_CANARY' })
  ctx.systemPrompt.context({ name: 'private:canary', order: 3, text: 'PRIVATE_CONTEXT_CANARY', required: true })
  const handle = await ctx.agents.create({ sessionId: registration.sessionId, meta: { cwd: ws },
    agentOptions: { provider: 'runtime-test', model: 'scripted' } })
  const agent = handle.agent, scope = conversationViewScope(registration)
  const begin = ctx.mbot.beginTurn.bind(ctx.mbot)
  await assert.rejects(begin({ sessionId: agent.id, turn: 1, request: 'public remains blocked' }), /Reserved conversation/u)
  const historical = options.historicalSource ? await historicalJournalBridge(t) : undefined
  const bridge = historical ? (mbot, _root, bot, request) => historical.open(mbot, bot, request) : openTurn
  ctx.mbot.beginTurn = request => request.sessionId !== agent.id ? begin(request)
    : bridge(ctx.mbot, mbot.packageRoot, bot, { ...request, conversation: scope, runtimeOwnership: options.domainCompaction ? domainCompactionOwnership : domainCandidateOwnership, compactionPolicyVersion: options.domainCompaction ? 2 : undefined })
  const openFixtureGate = () => {
    const state = ctx.mbotRuntime.states.get(agent)
    state.conversation = Object.freeze({ ...state.conversation, state: 'fixture-only' })
    return state
  }
  openFixtureGate()
  const mailbox = () => ctx.mbotRuntime.conversationMailbox(agent, { ...registration.source, senderId: 'alice', replyRoute: registration.replyRoute })
  return { ...f, agent, domainHandle: handle, registration, scope, policy, mailbox, openFixtureGate, bridge }
}

test('standalone native read adapter preserves a live writer and exact persisted Session bytes', { timeout: 30000 }, async t => {
  const sessionRoot = join(root, `readonly-adapter-${++sequence}`)
  const { ctx, agent, requests } = await app(t, () => response('read-only adapter answer'), { persistence: true, sessionRoot, sessionCompression: 'zstd' })
  agent.followup(message('capture readonly adapter evidence'))
  await settle(ctx, agent)
  await ctx.sessions.flush(agent.session)
  const expected = await ctx.sessionQuery.readSession(agent.id)
  const snapshot = async () => {
    const files = []
    for (const relative of (await readdir(sessionRoot, { recursive: true })).sort()) {
      const path = join(sessionRoot, relative), info = await lstat(path)
      assert.equal(info.isSymbolicLink(), false)
      if (info.isFile()) files.push([relative, createHash('sha256').update(await readFile(path)).digest('hex')])
    }
    return files
  }
  const before = await snapshot(), calls = requests.length
  const persisted = await ctx.sessionPersistence.stat(agent.id)
  const reader = await openNativeRead(agent.id, { sessionRoot, signal: AbortSignal.timeout(10000) })
  try {
    assert.deepEqual(reader.log.session, persisted.header)
    assert.deepEqual(reader.log.events, expected.events)
    assert.equal(reader.log.inheritedEventCount, expected.inheritedEventCount)
    assert.equal(ctx.agents.get(agent.id), agent)
    assert.equal(requests.length, calls)
  } finally { await reader.close() }
  assert.deepEqual(await snapshot(), before)
  assert.deepEqual((await ctx.sessionQuery.readSession(agent.id)).events, expected.events)
})

test('context replacements remain valid in persisted native steps after multiple turns and Runtime reload', { timeout: 30000 }, async t => {
  const sessionRoot = join(root, `context-brackets-${++sequence}`)
  const { ctx, ws, agent, owner, requests } = await app(t, () => response('persisted context reply'),
    { main: true, persistence: true, sessionRoot, sessionCompression: 'zstd' })
  agent.followup(message('first context')); await settle(ctx, agent)
  const soul = join(ws, 'bots/chief/SOUL.md')
  await writeFile(soul, await readFile(soul, 'utf8') + '\nHuman fixture persona update.\n')
  git(ws, 'add', 'bots/chief/SOUL.md'); git(ws, 'commit', '-m', 'human: change fixture persona')
  agent.followup(message('second context')); await settle(ctx, agent)
  await owner.dispose(); await ctx.plugin(await replacementRuntime())
  agent.followup(message('context after reload')); await settle(ctx, agent)
  await ctx.sessions.flush(agent.session)
  assert.equal(requests.length, 3)
  const expected = await ctx.sessionQuery.readSession(agent.id)
  assert.ok(expected.events.some(event => event.type === 'system/message' && event.surfaceOp?.op === 'replace'))
  // This independent SDK reader parses the stored zstd log, rather than the live Agent shortcut.
  const reader = await openNativeRead(agent.id, { sessionRoot, signal: AbortSignal.timeout(10000) })
  try { assert.deepEqual(reader.log.events, expected.events) } finally { await reader.close() }
})

test('domain native prompts and scoped tools retain only published knowledge across turns and Runtime reload', { timeout: 30000 }, async t => {
  let reference
  const f = await domainNativeFixture(t, (_request, count) => count === 1 ? response('', { name: 'botctl', args: { action: 'boot', bot: 'chief' } })
    : count === 2 ? response('', { name: 'botctl', args: { action: 'view', path: reference } }) : response('domain answer'))
  const { ctx, ws, agent, requests, owner, policy, mailbox } = f
  reference = policy.references[0]
  await mailbox().send({ requestId: 'domain-1', text: 'read the published view' })
  await settle(ctx, agent)
  assert.equal(requests.length, 3, f.errors.map(error => error.stack).join('\n'))
  for (const request of requests) {
    assert.deepEqual(request.tools, [domainCandidateToolSchema])
    assert.ok(!JSON.stringify(request).includes('PRIVATE_'))
    assert.match(JSON.stringify(request), /Published SOUL.md/u)
    assert.ok(!JSON.stringify(request).includes('worker_spawn'))
  }
  assert.ok(JSON.stringify(requests.at(-1)).includes('Published reference.md'))
  const first = await mailbox().receipt('domain-1')
  assert.equal(first.result.final, true)
  assert.equal(first.result.reply.schemaVersion, 2)
  const firstKnowledge = (await ctx.mbotRuntime.checkpoint(agent)).snapshot.knowledge.version
  await writeFile(join(ws, policy.memory[0]), 'Updated public memory.\n')
  git(ws, 'add', policy.memory[0]); git(ws, 'commit', '-m', 'human: publish updated domain memory')
  await mailbox().send({ requestId: 'domain-2', text: 'use updated memory' })
  await settle(ctx, agent)
  assert.equal(requests.length, 4)
  assert.ok(JSON.stringify(requests.at(-1)).includes('Updated public memory'))
  assert.notEqual((await ctx.mbotRuntime.checkpoint(agent)).snapshot.knowledge.version, firstKnowledge)
  assert.equal((await mailbox().receipt('domain-2')).result.final, true)
  await owner.dispose()
  await ctx.plugin(runtime, { workers: false })
  assert.equal((await ctx.mbotRuntime.status(agent)).state, 'reserved')
  f.openFixtureGate()
  await mailbox().send({ requestId: 'domain-3', text: 'retain domain history after reload' })
  await settle(ctx, agent)
  assert.equal(requests.length, 5)
  assert.ok(!JSON.stringify(requests.at(-1)).includes('PRIVATE_'))
  assert.equal((await mailbox().receipt('domain-1')).result.reply.replyId, first.result.reply.replyId)
  assert.equal((await mailbox().receipt('domain-3')).result.final, true)
})

test('domain native remember seals isolated candidates and preserves knowledge and replies across reload', { timeout: 30000 }, async t => {
  const candidate = '仅本群候选😀\nThis is a suggestion, not established memory.'
  const f = await domainNativeFixture(t, (_request, count) => count === 1
    ? response('', { name: 'botctl', args: { action: 'remember', text: candidate } }) : response('candidate recorded'))
  const { ctx, ws, agent, policy, owner } = f
  const privateBefore = await readFile(join(ws, 'MEMORY.md'))
  const publicBefore = await readFile(join(ws, policy.memory[0]))
  await f.mailbox().send({ requestId: 'remember', text: 'suggest a domain memory' })
  await settle(ctx, agent)
  assert.equal(f.requests.length, 2, f.errors.map(error => error.stack).join('\n'))
  const receipt = (await f.mailbox().receipt('remember')).result
  assert.equal(receipt.final, true, JSON.stringify(receipt))
  assert.equal(receipt.reply.outcome, 'completed')
  const meta = JSON.parse(git(ws, 'show', `${receipt.audit.commit}:${receipt.audit.meta}`))
  assert.equal(meta.runtime.journal_schema_version, 1)
  assert.equal(meta.runtime.context.snapshot.candidateVersion, 1)
  assert.equal(meta.runtime.candidates.count, 1)
  const rows = (await readFile(join(ws, meta.runtime.candidates.path), 'utf8')).trim().split('\n').map(JSON.parse)
  assert.equal(rows[0].text, candidate)
  assert.deepEqual(rows[0].scope, f.scope)
  assert.equal(rows[0].knowledgeVersion, meta.runtime.context.snapshot.knowledge.version)
  assert.deepEqual(await readFile(join(ws, 'MEMORY.md')), privateBefore)
  assert.deepEqual(await readFile(join(ws, policy.memory[0])), publicBefore)
  assert.equal(git(ws, 'status', '--porcelain'), '')
  await owner.dispose()
  await ctx.plugin(runtime, { workers: false })
  assert.equal((await ctx.mbotRuntime.checkpoint(agent)).snapshot.candidateVersion, 1)
  f.openFixtureGate()
  await f.mailbox().send({ requestId: 'after-remember', text: 'continue with the same published memory' })
  await settle(ctx, agent)
  assert.equal(f.requests.length, 3)
  const next = (await f.mailbox().receipt('after-remember')).result
  assert.equal(next.final, true)
  assert.equal((await ctx.mbotRuntime.checkpoint(agent)).snapshot.knowledge.version, rows[0].knowledgeVersion)
  assert.equal((await f.mailbox().receipt('remember')).result.reply.replyId, receipt.reply.replyId)
})

test('domain Dreaming captures only proven candidates with fixed knowledge, native cut and incremental positions', { timeout: 30000 }, async t => {
  const f = await domainNativeFixture(t, (_request, count) => [1, 3].includes(count)
    ? response('', { name: 'botctl', args: { action: 'remember', text: count === 1 ? '中文 first suggestion' : 'Second suggestion' } }) : response('recorded'))
  for (const id of ['first', 'second']) { await f.mailbox().send({ requestId: id, text: 'remember a suggestion' }); await settle(f.ctx, f.agent) }
  const log = await f.ctx.sessionQuery.readSession(f.agent.id)
  const options = { scope: f.scope, role: 'chief', log }
  const capture = await captureDomainDream(f.ws, options)
  assert.equal(capture.input.sources.length, 2)
  assert.deepEqual(capture.input.sources.map(source => source.text), ['中文 first suggestion', 'Second suggestion'])
  assert.equal(capture.more, false)
  assert.ok(!JSON.stringify(capture).includes('PRIVATE_'))
  assert.equal(Object.isFrozen(capture.input.documents[0]), true)
  const firstOnly = structuredClone(capture.input); firstOnly.sources.pop()
  const inputBytes = Buffer.byteLength(JSON.stringify(firstOnly))
  const first = await captureDomainDream(f.ws, { ...options, limits: { inputBytes } })
  assert.equal(first.more, true); assert.equal(first.input.sources.length, 1)
  const second = await captureDomainDream(f.ws, { ...options, after: first.nextCursor })
  assert.deepEqual(second.input.sources.map(source => source.text), ['Second suggestion'])
  const empty = await captureDomainDream(f.ws, { ...options, after: second.nextCursor })
  assert.equal(empty.input.sources.length, 0); assert.equal(empty.more, false)
  assert.deepEqual(empty.nextCursor, second.nextCursor)
  await assert.rejects(captureDomainDream(f.ws, { ...options, after: { ...first.nextCursor, index: 100 } }), /cursor/u)
  await assert.rejects(captureDomainDream(f.ws, { ...options, limits: { inputBytes: inputBytes - 1 } }), /candidate exceeds/u)
  const original = await readFile(join(f.ws, f.policy.memory[0]))
  await writeFile(join(f.ws, f.policy.memory[0]), 'UNCOMMITTED_DOMAIN_DRAFT')
  const fixed = await captureDomainDream(f.ws, { ...options, head: capture.head })
  assert.deepEqual(fixed, capture)
  await writeFile(join(f.ws, f.policy.memory[0]), original)
  assert.equal(git(f.ws, 'status', '--porcelain'), '')
})

test('domain Dreaming refuses missing native and Git evidence, foreign identity and pending settlement', { timeout: 30000 }, async t => {
  const f = await domainNativeFixture(t, (_request, count) => count === 1
    ? response('', { name: 'botctl', args: { action: 'remember', text: 'verified source' } }) : response('recorded'))
  await f.mailbox().send({ requestId: 'source', text: 'source input' }); await settle(f.ctx, f.agent)
  const log = await f.ctx.sessionQuery.readSession(f.agent.id)
  const options = { scope: f.scope, role: 'chief', log }
  const head = git(f.ws, 'rev-parse', 'HEAD')
  for (const mutate of [
    copy => { copy.session.id = 'foreign-session' },
    copy => { copy.inheritedEventCount = 1 },
    copy => { copy.events[1].seq = copy.events[0].seq },
    copy => { copy.events = copy.events.filter(event => event.type !== 'turn/end') },
    copy => { copy.events.find(event => event.type === 'tool/call').data.arguments = '{"action":"remember","text":"tampered"}' },
    copy => { copy.events.find(event => event.type === 'agent/inbox/spliced' && event.data.inserted.length).data.inserted[0].content[0].text = 'tampered Inbox' },
  ]) {
    const changed = structuredClone(log); mutate(changed)
    await assert.rejects(captureDomainDream(f.ws, { ...options, log: changed }))
  }
  await assert.rejects(captureDomainDream(f.ws, { ...options, scope: { ...f.scope, accessHash: '0'.repeat(64) } }))
  await assert.rejects(captureDomainDream(f.ws, { ...options, head: git(f.ws, 'rev-parse', 'HEAD^') }), /without a verified context audit/u)
  const journalPath = join(f.ws, '.mbot/runs/active-turn.json')
  await writeFile(journalPath, JSON.stringify({ schemaVersion: 5, runId: 'pending' }))
  await assert.rejects(captureDomainDream(f.ws, options), /settled/u)
  await unlink(journalPath)
  const capture = await captureDomainDream(f.ws, options)
  assert.equal(capture.input.sources.length, 1)
  assert.equal(git(f.ws, 'rev-parse', 'HEAD'), head)
  assert.equal(git(f.ws, 'status', '--porcelain'), '')
})

test('domain Dreaming validates attributed line edits without granting private or shared writes', { timeout: 30000 }, async t => {
  const f = await domainNativeFixture(t, (_request, count) => count === 1
    ? response('', { name: 'botctl', args: { action: 'remember', text: '用户建议：周报使用中文，待确认。' } }) : response('recorded'))
  await f.mailbox().send({ requestId: 'source', text: 'source input' }); await settle(f.ctx, f.agent)
  const capture = await captureDomainDream(f.ws, { scope: f.scope, role: 'chief', log: await f.ctx.sessionQuery.readSession(f.agent.id) })
  const document = capture.input.documents.find(item => item.path === f.policy.memory[0]), sourceId = capture.input.sources[0].id
  const raw = { decisions: [{ sourceId, action: 'merge', reason: '记录有来源的待确认偏好' }],
    changes: [{ path: document.path, baseHash: document.textHash, edits: [{ startLine: 2, deleteCount: 0,
      lines: [`用户建议：周报使用中文，待确认。 [[${f.policy.references[0]}]]`], sourceIds: [sourceId], reason: '只追加候选偏好，不覆盖既有资料' }] }], report: '保留待确认标记。' }
  const request = domainDreamRequest(capture, { provider: 'runtime-test', model: 'scripted', maxTokens: 1024 })
  assert.equal(request.purpose, 'mbot-domain-dream')
  assert.equal(request.messages.length, 2); assert.equal(request.tools, undefined)
  assert.ok(!JSON.stringify(request).includes('PRIVATE_'))
  assert.throws(() => domainDreamRequest(capture, { provider: 'p', model: 'm', tools: [] }), /options/u)
  const plan = await validateDomainDreamPlan(f.ws, capture, JSON.stringify(raw))
  assert.equal(plan.writes.length, 1)
  assert.match(plan.writes[0].text, /待确认/u)
  assert.ok(plan.writes[0].text.startsWith(document.text))
  assert.equal(await readFile(join(f.ws, document.path), 'utf8'), document.text)
  for (const mutate of [
    copy => { copy.changes[0].path = 'MEMORY.md' },
    copy => { copy.changes[0].path = f.policy.soul },
    copy => { copy.changes[0].path = 'memory/shared/fact.md' },
    copy => { copy.changes[0].baseHash = '0'.repeat(64) },
    copy => { copy.changes[0].edits[0].sourceIds = ['foreign-source'] },
    copy => { copy.changes[0].edits[0].reason = '' },
    copy => { copy.changes[0].edits[0].startLine = 0 },
    copy => { copy.changes[0].edits[0].deleteCount = 2 },
    copy => { copy.changes[0].edits.push(structuredClone(copy.changes[0].edits[0])) },
    copy => { copy.changes[0].edits[0].lines = ['[[MEMORY.md]]'] },
    copy => { copy.changes[0].edits[0].lines = ['[private](../../MEMORY.md)'] },
    copy => { copy.changes[0].edits[0].lines = ['<img src="file:///private">'] },
    copy => { copy.changes[0].edits[0].lines = [`[[${f.policy.references[0]}|<img src="file:///private">]]`] },
    copy => { copy.changes[0].edits[0].lines = ['multiline\ntext'] },
    copy => { copy.changes[0].edits[0].lines = ['😀'.repeat(3001)] },
    copy => { copy.changes[0].edits[0].lines = ['x'.repeat(65537)] },
    copy => { copy.changes[0].edits[0].lines = ['\ud800'] },
    copy => { copy.decisions[0].action = 'defer' },
    copy => { copy.decisions = [] },
    copy => { copy.changes = [] },
    copy => { copy.privatePath = 'MEMORY.md' },
  ]) {
    const changed = structuredClone(raw); mutate(changed)
    await assert.rejects(validateDomainDreamPlan(f.ws, capture, JSON.stringify(changed)))
  }
  const deferred = { decisions: [{ sourceId, action: 'defer', reason: '需要人工确认' }], changes: [], report: '未合并，保留来源供复核。' }
  assert.deepEqual((await validateDomainDreamPlan(f.ws, capture, JSON.stringify(deferred))).writes, [])
  const changedCapture = structuredClone(capture); changedCapture.input.documents[0].writable = true
  await assert.rejects(validateDomainDreamPlan(f.ws, changedCapture, JSON.stringify(raw)), /captured input changed/u)
  assert.equal(git(f.ws, 'status', '--porcelain'), '')
})

function dreamProposal(request) {
  const input = JSON.parse(request.messages[1].content[0].text)
  const document = input.documents.find(item => item.kind === 'memory' && item.writable)
  return JSON.stringify({ decisions: input.sources.map(source => ({ sourceId: source.id, action: 'merge', reason: 'Retain attributed suggestion for review' })),
    changes: [{ path: document.path, baseHash: document.textHash, edits: [{ startLine: 1, deleteCount: 0,
      lines: input.sources.map(source => `Candidate (unconfirmed): ${source.text}`), sourceIds: input.sources.map(source => source.id), reason: 'Keep existing memory and attribution' }] }], report: 'Candidates remain unconfirmed.' })
}

test('domain maintenance commits isolated memory, report and authenticated cursor once across multiple rounds', { timeout: 60000 }, async t => {
  let normal = 0
  const f = await domainNativeFixture(t, request => request.purpose === 'mbot-domain-dream' ? response(dreamProposal(request))
    : ++normal % 2 ? response('', { name: 'botctl', args: { action: 'remember', text: `Suggestion ${normal}` } }) : response('remembered'))
  const { ctx, ws, agent, requests, scope, policy } = f
  let last
  for (const id of ['one', 'two']) {
    await f.mailbox().send({ requestId: id, text: 'please remember' }); await settle(ctx, agent)
    const head = git(ws, 'rev-parse', 'HEAD'), mode = (await lstat(join(ws, policy.memory[0]))).mode & 0o777
    const result = await ctx.mbotRuntime.dream(agent)
    assert.equal(result.kind, 'committed'); assert.equal(result.more, false)
    assert.equal(git(ws, 'rev-parse', 'HEAD^'), head)
    assert.equal(git(ws, 'status', '--porcelain'), '')
    assert.equal((await lstat(join(ws, policy.memory[0]))).mode & 0o777, mode)
    const log = await ctx.sessionQuery.readSession(agent.id)
    const checkpoint = await restoreDreamCheckpoint(ws, scope, 'chief', log, result.commit)
    assert.deepEqual(checkpoint, result.checkpoint)
    const report = JSON.parse(await readFile(join(ws, dreamReportPath(scope, result.maintenanceId)), 'utf8'))
    assert.deepEqual(report.previous, last?.checkpoint ?? null)
    assert.equal(report.capture.input.sources.length, 1)
    assert.equal(log.events.filter(event => event.type === dreamResultType && event.data.maintenanceId === result.maintenanceId).length, 1)
    assert.equal(await readMaintenanceJournal(ws), null)
    await assert.rejects(readFile(join(ws, '.mbot/runs/maintenance.json')), { code: 'ENOENT' })
    const count = requests.length
    assert.deepEqual(await ctx.mbotRuntime.dream(agent), { kind: 'empty', more: false })
    assert.equal(requests.length, count); assert.equal(git(ws, 'rev-parse', 'HEAD'), result.commit)
    last = result
  }
  const dreams = requests.filter(request => request.purpose === 'mbot-domain-dream')
  assert.equal(dreams.length, 2)
  for (const request of dreams) {
    assert.equal(request.messages.length, 2); assert.equal(request.tools, undefined)
    assert.ok(!JSON.stringify(request).includes('PRIVATE_'))
  }
  assert.ok(JSON.stringify(requests.findLast(request => !request.purpose || request.purpose !== 'mbot-domain-dream')).includes('Suggestion 1'))
  assert.match(await readFile(join(ws, 'MEMORY.md'), 'utf8'), /PRIVATE_MEMORY_CANARY/u)
  await writeFile(join(ws, dreamCheckpointPath(scope)), JSON.stringify({ ...last.checkpoint, cursor: null }))
  git(ws, 'add', '.'); git(ws, 'commit', '-m', 'human: invalid checkpoint edit')
  await assert.rejects(ctx.mbotRuntime.dream(agent), /changed after|contradicts/u)
})

async function domainDreamFixture(t, dream = request => response(dreamProposal(request))) {
  let normal = 0
  const f = await domainNativeFixture(t, (request, _count, ctx) => request.purpose === 'mbot-domain-dream' ? dream(request, ctx)
    : ++normal === 1 ? response('', { name: 'botctl', args: { action: 'remember', text: 'Domain candidate for maintenance recovery' } }) : response('recorded'))
  await f.mailbox().send({ requestId: 'maintenance-source', text: 'keep this candidate' }); await settle(f.ctx, f.agent)
  return f
}

function interruptDomainWriter(ctx, operation) {
  const spawn = ctx.subprocess.spawn.bind(ctx.subprocess)
  ctx.subprocess.spawn = spec => {
    const child = spawn(spec)
    if (spec.argv[0].endsWith('/bin/mbot-maintenance') && spec.argv.at(-1) === 'begin') {
      const write = child.stdin.write.bind(child.stdin)
      child.stdin.write = (data, callback) => {
        if (JSON.parse(data).kind === operation) { child.terminate(); queueMicrotask(() => callback(new Error('fixture disconnected writer'))); return false }
        return write(data, callback)
      }
    }
    return child
  }
  return () => { ctx.subprocess.spawn = spawn }
}

test('domain maintenance aborts malformed output and cancellation without consuming candidates', { timeout: 60000 }, async t => {
  for (const kind of ['invalid', 'cancel']) await t.test(kind, async t => {
    const entered = Promise.withResolvers(), cancellation = new AbortController()
    const f = await domainDreamFixture(t, async request => {
      entered.resolve()
      if (kind === 'cancel') await delay(30000, undefined, { signal: request.signal })
      return response('invalid JSON')
    })
    const base = git(f.ws, 'rev-parse', 'HEAD')
    const pending = f.ctx.mbotRuntime.dream(f.agent, { signal: cancellation.signal })
    const refused = assert.rejects(pending)
    await entered.promise
    if (kind === 'cancel') cancellation.abort(new Error('user cancelled'))
    await refused
    assert.equal(git(f.ws, 'rev-parse', 'HEAD'), base); assert.equal(git(f.ws, 'status', '--porcelain'), '')
    assert.equal(await readMaintenanceJournal(f.ws), null)
    const capture = await captureDomainDream(f.ws, { scope: f.scope, role: 'chief', log: await f.ctx.sessionQuery.readSession(f.agent.id) })
    assert.equal(capture.input.sources.length, 1)
    await assert.rejects(readFile(join(f.ws, dreamCheckpointPath(f.scope))), { code: 'ENOENT' })
    assert.equal((await f.ctx.sessionQuery.readSession(f.agent.id)).events.filter(event => event.type === dreamResultType && event.data.outcome === 'aborted').length, 1)
  })
})

test('domain maintenance recovers durable plans and committed results after writer loss and Runtime reload', { timeout: 90000 }, async t => {
  for (const stop of ['start', 'commit', 'finish']) await t.test(stop, async t => {
    const f = await domainDreamFixture(t), { ctx, ws, bot, agent } = f
    const base = git(ws, 'rev-parse', 'HEAD'), restore = interruptDomainWriter(ctx, stop)
    await assert.rejects(ctx.mbotRuntime.dream(agent), /disconnected/u)
    restore()
    const journal = await readMaintenanceJournal(ws), calls = f.requests.length
    assert.equal(journal.record.phase, { start: 'prepared', commit: 'planned', finish: 'committed' }[stop])
    const before = git(ws, 'rev-parse', 'HEAD')
    for (const [program, args] of [['botctl', ['remember', 'forbidden']], ['mbot', ['resume']], ['mbot', ['dream']]]) {
      const result = await ctx.mbot.execute(program, args, { botId: bot.botId })
      assert.notEqual(result.exitCode, 0); assert.match(result.stderr, /maintenance/u)
    }
    const cell = runtimeCells.get(agent), proof = cell.domainDreamProof
    await assert.rejects(ctx.mbotRuntime.dream(agent), /requires recovery/u)
    assert.equal(cell.domainDreamProof, proof)
    delete cell.domainDreamProof
    await assert.rejects(recoverNativeTurn(ctx, { botId: bot.botId }), /drained ownership proof/u)
    cell.domainDreamProof = proof
    await f.owner.dispose(); await ctx.plugin(runtime, { workers: false })
    const recovered = await recoverNativeTurn(ctx, { botId: bot.botId })
    assert.equal(recovered.domainDreamRecovered, true)
    assert.equal(f.requests.length, calls)
    assert.equal(git(ws, 'rev-list', '--count', `${base}..HEAD`), stop === 'start' ? '0' : '1')
    if (stop === 'finish') assert.equal(git(ws, 'rev-parse', 'HEAD'), before)
    assert.equal(git(ws, 'status', '--porcelain'), '')
    assert.equal(await readMaintenanceJournal(ws), null)
    const results = (await ctx.sessionQuery.readSession(agent.id)).events.filter(event => event.type === dreamResultType)
    assert.equal(results.length, 1); assert.equal(results[0].data.outcome, stop === 'start' ? 'aborted' : 'committed')
    assert.equal((await recoverNativeTurn(ctx, { botId: bot.botId })).needed, false)
  })
})

test('domain maintenance preserves unknown changes and refuses forged derived writes during recovery', { timeout: 60000 }, async t => {
  const f = await domainDreamFixture(t), { ctx, ws, bot, agent } = f
  const restore = interruptDomainWriter(ctx, 'commit')
  await assert.rejects(ctx.mbotRuntime.dream(agent)); restore()
  const journal = await readMaintenanceJournal(ws), originalJournal = await readFile(journal.file, 'utf8')
  const path = join(journal.record.directory, `${journal.record.stateHash}.json`), state = JSON.parse(await readFile(path, 'utf8'))
  const tampered = structuredClone(state); tampered.writes[0].text = 'forged memory without matching model or source'
  const hash = contextHash(tampered), forged = join(journal.record.directory, `${hash}.json`)
  await writeFile(forged, JSON.stringify(tampered) + '\n', { mode: 0o600 })
  await writeFile(journal.file, JSON.stringify({ ...journal.record, stateHash: hash }))
  await assert.rejects(recoverNativeTurn(ctx, { botId: bot.botId }), /derived write set changed|journal proof/u)
  await writeFile(journal.file, originalJournal)
  const privatePath = join(ws, 'MEMORY.md'), privateBytes = await readFile(privatePath)
  await writeFile(privatePath, 'unknown concurrent writer')
  const head = git(ws, 'rev-parse', 'HEAD')
  await assert.rejects(recoverNativeTurn(ctx, { botId: bot.botId }), /worktree differs/u)
  assert.equal(await readFile(privatePath, 'utf8'), 'unknown concurrent writer')
  assert.equal(git(ws, 'rev-parse', 'HEAD'), head)
  await writeFile(privatePath, privateBytes)
  assert.equal((await recoverNativeTurn(ctx, { botId: bot.botId })).domainDreamRecovered, true)
  assert.equal(f.requests.filter(request => request.purpose === 'mbot-domain-dream').length, 1)
})

test('domain maintenance reuses the committed audit after native receipt flush failure', { timeout: 30000 }, async t => {
  const f = await domainDreamFixture(t), { ctx, ws, bot, agent } = f
  const flush = ctx.sessions.flush.bind(ctx.sessions)
  let fail = true
  ctx.sessions.flush = async session => {
    const log = await ctx.sessionQuery.readSession(agent.id)
    if (session.id === agent.id && fail && log.events.some(event => event.type === dreamResultType)) {
      fail = false; throw new Error('fixture domain receipt flush failure')
    }
    return flush(session)
  }
  await assert.rejects(ctx.mbotRuntime.dream(agent), /flush/u)
  ctx.sessions.flush = flush
  const head = git(ws, 'rev-parse', 'HEAD'), count = f.requests.length
  assert.equal((await recoverNativeTurn(ctx, { botId: bot.botId })).domainDreamRecovered, true)
  assert.equal(git(ws, 'rev-parse', 'HEAD'), head); assert.equal(f.requests.length, count)
  assert.equal((await ctx.sessionQuery.readSession(agent.id)).events.filter(event => event.type === dreamResultType).length, 1)
})

test('domain maintenance recovers SIGKILL before and after the Git ref update', { timeout: 90000 }, async t => {
  for (const phase of ['commit-tree', 'update-ref']) await t.test(phase, async t => {
    const f = await domainDreamFixture(t), { ctx, ws, bot, agent } = f
    const base = git(ws, 'rev-parse', 'HEAD'), shim = await mkdtemp(join(root, 'dream-git-crash.'))
    await writeFile(join(shim, 'git'), `#!/bin/sh\ncrash=0\nfor arg do [ "$arg" != ${phase} ] || crash=1; done\n/usr/bin/git "$@" || exit $?\nif [ "$crash" = 1 ]; then kill -KILL "$PPID"; exit 143; fi\n`)
    await chmod(join(shim, 'git'), 0o700)
    const spawn = ctx.subprocess.spawn.bind(ctx.subprocess)
    ctx.subprocess.spawn = spec => spec.argv[0].endsWith('/bin/mbot-maintenance') && spec.argv.at(-1) === 'begin'
      ? spawn({ ...spec, env: { ...spec.env, PATH: `${shim}:${spec.env.PATH}` } }) : spawn(spec)
    await assert.rejects(ctx.mbotRuntime.dream(agent), /disconnected|writer/u)
    ctx.subprocess.spawn = spawn
    const head = git(ws, 'rev-parse', 'HEAD'), count = f.requests.length
    assert.equal((await readMaintenanceJournal(ws)).record.phase, phase === 'commit-tree' ? 'applying' : 'committing')
    assert.equal((await recoverNativeTurn(ctx, { botId: bot.botId })).domainDreamRecovered, true)
    assert.equal(git(ws, 'rev-list', '--count', `${base}..HEAD`), '1')
    if (phase === 'update-ref') assert.equal(git(ws, 'rev-parse', 'HEAD'), head)
    assert.equal(f.requests.length, count); assert.equal(git(ws, 'status', '--porcelain'), '')
    assert.equal((await ctx.sessionQuery.readSession(agent.id)).events.filter(event => event.type === dreamResultType).length, 1)
  })
})

test('domain maintenance joins model cancellation on Runtime unload and retains late Inbox bytes', { timeout: 30000 }, async t => {
  const entered = Promise.withResolvers(), cancelled = Promise.withResolvers(), release = Promise.withResolvers()
  t.after(() => release.resolve())
  const f = await domainDreamFixture(t, async request => {
    entered.resolve()
    await new Promise(resolve => request.signal.aborted ? resolve() : request.signal.addEventListener('abort', resolve, { once: true }))
    cancelled.resolve(); await release.promise
    return response(dreamProposal(request))
  })
  const { ctx, ws, agent } = f, base = git(ws, 'rev-parse', 'HEAD')
  const dreaming = ctx.mbotRuntime.dream(agent), refused = assert.rejects(dreaming)
  await entered.promise
  const late = message('late maintenance inbox is preserved')
  agent.inbox.splice('next-turn', 0, 0, [late]); await ctx.sessions.flush(agent.session)
  let closed = false
  const closing = f.owner.dispose().then(() => { closed = true })
  await cancelled.promise; await delay(25)
  assert.equal(closed, false); assert.ok(await readMaintenanceJournal(ws))
  release.resolve(); await refused; await closing
  assert.equal(git(ws, 'rev-parse', 'HEAD'), base); assert.equal(await readMaintenanceJournal(ws), null)
  await ctx.plugin(await replacementRuntime(), { workers: false })
  assert.deepEqual(agent.inbox.nextTurn, [late])
  assert.equal((await ctx.mbotRuntime.status(agent)).state, 'reserved')
})

test('domain maintenance retains both data locks in an orphaned Git writer until it exits', { timeout: 60000 }, async t => {
  for (const phase of ['write-tree', 'update-ref']) await t.test(phase, async t => {
    const f = await domainDreamFixture(t), { ctx, ws, bot, agent } = f
    const shim = await mkdtemp(join(root, 'dream-orphan.')), released = join(shim, 'release'), started = join(shim, 'started')
    t.after(() => writeFile(released, 'release'))
    await writeFile(join(shim, 'git'), `#!/bin/sh
crash=0
for arg do [ "$arg" != ${phase} ] || crash=1; done
if [ "$crash" = 1 ] && [ -e "$DREAM_TEST_MARKER" ]; then
  export DREAM_TEST_HELPER=$PPID
  exec /usr/bin/setsid /bin/sh -c '
    printf "%s" "$$" > "$DREAM_TEST_STARTED"
    kill -KILL "$DREAM_TEST_HELPER"
    while [ ! -e "$DREAM_TEST_RELEASE" ]; do /usr/bin/sleep 0.02; done
    exec /usr/bin/git "$@"
  ' dream-orphan "$@"
fi
exec /usr/bin/git "$@"
  `)
    await chmod(join(shim, 'git'), 0o700)
    // The official subprocess owner normally reaps the whole cgroup. Use a raw
    // process in this fixture to exercise the fallback flock proof independently.
    const originalSpawn = ctx.subprocess.spawn.bind(ctx.subprocess)
    ctx.subprocess.spawn = spec => {
      if (!spec.argv[0].endsWith('/bin/mbot-maintenance') || spec.argv.at(-1) !== 'begin') return originalSpawn(spec)
      const child = spawn(spec.argv[0], spec.argv.slice(1), { cwd: spec.cwd, stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, ...spec.env, PATH: `${shim}:${spec.env.PATH}`, DREAM_TEST_STARTED: started, DREAM_TEST_RELEASE: released,
          DREAM_TEST_MARKER: join(ws, '.mbot/runs/maintenance.json') } })
      let stderr = ''
      child.stderr.on('data', bytes => { stderr += bytes })
      const done = new Promise((resolve, reject) => { child.on('error', reject); child.on('exit', exitCode => resolve({ exitCode })) })
      return { stdin: child.stdin, stdout: child.stdout, done, collected: { stderr: { readFrom: () => ({ text: stderr }) } },
        terminate: () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM') }, waitForExit: () => done }
    }
    const base = git(ws, 'rev-parse', 'HEAD')
    await assert.rejects(ctx.mbotRuntime.dream(agent)); ctx.subprocess.spawn = originalSpawn
    const pid = (await readFile(started, 'utf8')).trim()
    const { startTime } = orphanedGitIdentity(pid, await readFile(`/proc/${pid}/stat`, 'utf8'))
    const held = { status: git(ws, 'status', '--porcelain'), diff: git(ws, 'diff', '--binary', 'HEAD'),
      index: git(ws, 'diff', '--cached', '--binary'), journal: await readFile(join(ws, '.mbot/runs/maintenance.json'), 'utf8') }
    await assert.rejects(recoverNativeTurn(ctx, { botId: bot.botId }), /lock is busy/u)
    assert.equal(git(ws, 'rev-parse', 'HEAD'), base)
    assert.equal(git(ws, 'status', '--porcelain'), held.status)
    assert.equal(git(ws, 'diff', '--binary', 'HEAD'), held.diff)
    assert.equal(git(ws, 'diff', '--cached', '--binary'), held.index)
    assert.equal(await readFile(join(ws, '.mbot/runs/maintenance.json'), 'utf8'), held.journal)
    await writeFile(released, 'release')
    const deadline = Date.now() + 5000
    while (!await orphanedGitExited(pid, startTime)) {
      if (Date.now() > deadline) throw new Error('Git writer has not exited')
      await delay(20)
    }
    assert.equal((await recoverNativeTurn(ctx, { botId: bot.botId })).domainDreamRecovered, true)
    assert.equal(git(ws, 'rev-list', '--count', `${base}..HEAD`), phase === 'update-ref' ? '1' : '0')
    assert.equal(git(ws, 'status', '--porcelain'), '')
    assert.equal(await readMaintenanceJournal(ws), null)
  })
})

test('domain maintenance survives a real Host SIGKILL and cold native Session resolve without another model call', { timeout: 60000 }, async t => {
  const f = await domainDreamFixture(t), base = git(f.ws, 'rev-parse', 'HEAD')
  const config = join(root, `dream-cold-${++sequence}.json`), storage = join(root, `dream-native-${sequence}`)
  await writeFile(config, JSON.stringify({ workspace: f.ws, registry: f.ctx.mbot.registry(), seed: (await f.ctx.sessionQuery.readSession(f.agent.id)).events }))
  const run = mode => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL('./domain-dream-host.mjs', import.meta.url)), mode, config, storage], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = '', stderr = '', ready
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`Cold Dreaming Host timed out: ${stderr}`)) }, 15000)
    const reaped = new Promise(resolve => child.once('close', resolve))
    t.after(async () => { clearTimeout(timer); if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await reaped })
    child.stderr.on('data', data => { stderr += data })
    child.stdout.on('data', data => {
      stdout += data
      const line = stdout.split('\n').find(line => line.startsWith('DREAM_READY '))
      if (!ready && line && stdout.includes(line + '\n')) {
        ready = JSON.parse(line.slice('DREAM_READY '.length)); child.kill('SIGKILL')
      }
    })
    child.on('error', reject)
    child.on('exit', (code, signal) => {
      clearTimeout(timer)
      if (signal !== 'SIGKILL' || !ready) reject(new Error(`Cold Dreaming Host exited ${code}/${signal}: ${stderr}`))
      else resolve(ready)
    })
  })
  const first = await run('create')
  const deadline = Date.now() + 5000
  for (;;) {
    try {
      const stat = await readFile(`/proc/${first.record.ownerPid}/stat`, 'utf8')
      if (stat.slice(stat.lastIndexOf(')') + 2).split(/\s+/u)[0] === 'Z') break
    } catch (error) { if (error.code === 'ENOENT') break; throw error }
    if (Date.now() > deadline) throw new Error('Original maintenance writer has not exited')
    await delay(20)
  }
  const second = await run('resume')
  assert.equal(first.requests, 1); assert.equal(second.requests, 0)
  assert.equal(second.result.domainDreamRecovered, true)
  assert.equal(second.sessionId, f.agent.id); assert.equal(second.state, 'reserved')
  assert.deepEqual(second.pendingIds, [first.pendingId])
  assert.equal(git(f.ws, 'rev-list', '--count', `${base}..HEAD`), '1')
  assert.equal(git(f.ws, 'status', '--porcelain'), '')
  assert.equal(await readMaintenanceJournal(f.ws), null)
})

test('domain maintenance resumes a real partial memory write after SIGKILL', { timeout: 30000 }, async t => {
  const f = await domainDreamFixture(t), { ctx, ws, bot, agent } = f
  const shim = await mkdtemp(join(root, 'dream-partial.')), hook = join(shim, 'crash.mjs')
  await writeFile(hook, "import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';\nconst rename = fs.renameSync;\nfs.renameSync = (from, to) => { const result = rename(from, to); if (to.includes('/memory/conversations/') && to.endsWith('/MEMORY.md')) process.kill(process.pid, 'SIGKILL'); return result };\nsyncBuiltinESMExports();\n")
  await writeFile(join(shim, 'node'), '#!/bin/sh\nexec "$DREAM_TEST_NODE" --import "$DREAM_TEST_HOOK" "$@"\n')
  await chmod(join(shim, 'node'), 0o700)
  const spawn = ctx.subprocess.spawn.bind(ctx.subprocess)
  ctx.subprocess.spawn = spec => spec.argv[0].endsWith('/bin/mbot-maintenance') && spec.argv.at(-1) === 'begin'
    ? spawn({ ...spec, env: { ...spec.env, PATH: `${shim}:${spec.env.PATH}`, DREAM_TEST_NODE: process.execPath, DREAM_TEST_HOOK: hook } }) : spawn(spec)
  const base = git(ws, 'rev-parse', 'HEAD')
  await assert.rejects(ctx.mbotRuntime.dream(agent)); ctx.subprocess.spawn = spawn
  assert.equal((await readMaintenanceJournal(ws)).record.phase, 'applying')
  assert.equal(git(ws, 'rev-parse', 'HEAD'), base)
  assert.match(await readFile(join(ws, f.policy.memory[0]), 'utf8'), /Candidate \(unconfirmed\)/u)
  await assert.rejects(readFile(join(ws, dreamCheckpointPath(f.scope))), { code: 'ENOENT' })
  const calls = f.requests.length
  assert.equal((await recoverNativeTurn(ctx, { botId: bot.botId })).domainDreamRecovered, true)
  assert.equal(f.requests.length, calls)
  assert.equal(git(ws, 'rev-list', '--count', `${base}..HEAD`), '1')
  assert.equal(git(ws, 'status', '--porcelain'), '')
})

test('domain native candidate upgrade preserves audited v4 history and replaces the tool declaration', { timeout: 30000 }, async t => {
  const f = await domainNativeFixture(t, (_request, count) => count === 2
    ? response('', { name: 'botctl', args: { action: 'remember', text: 'new domain candidate' } }) : response('domain answer'))
  const { ctx, agent, bot, scope } = f
  const begin = ctx.mbot.beginTurn
  ctx.mbot.beginTurn = request => request.sessionId === agent.id
    ? openTurn(ctx.mbot, mbot.packageRoot, bot, { ...request, conversation: scope, runtimeOwnership: domainOwnership, compactionPolicyVersion: undefined }) : begin(request)
  const cell = runtimeCells.get(agent)
  await cell.controlTool.dispose()
  cell.controlTool = agent.ctx.inject(['tools', 'mbot', 'sandboxPolicy'], child => registerDomainBotctl(child, scope, false))
  await f.mailbox().send({ requestId: 'old-contract', text: 'original readonly domain' })
  await settle(ctx, agent)
  assert.deepEqual(f.requests[0].tools, [domainToolSchema])
  assert.equal((await f.mailbox().receipt('old-contract')).result.final, true)
  await cell.controlTool.dispose()
  cell.controlTool = agent.ctx.inject(['tools', 'mbot', 'sandboxPolicy'], child => registerDomainBotctl(child, scope))
  ctx.mbot.beginTurn = begin
  await f.mailbox().send({ requestId: 'new-contract', text: 'now record a candidate' })
  await settle(ctx, agent)
  assert.equal(f.requests.length, 3, f.errors.map(error => error.stack).join('\n'))
  assert.deepEqual(f.requests[1].tools, [domainCandidateToolSchema])
  assert.equal((await f.mailbox().receipt('old-contract')).result.final, true)
  assert.equal((await f.mailbox().receipt('new-contract')).result.reply.outcome, 'completed')
})

test('domain prompt validation rejects foreign producers, transformed input, extra tools and unaudited history', { timeout: 60000 }, async t => {
  for (const variant of ['producer', 'transform', 'runtime-body', 'complete', 'tool', 'history', 'late-context', 'local-context']) await t.test(variant, async t => {
    const f = await domainNativeFixture(t, () => response('must not execute'))
    const { ctx, agent, requests } = f
    if (variant === 'complete') agent.ctx.systemPrompt.section({ name: 'foreign:complete', order: 0, complete: true, text: 'PRIVATE_COMPLETE_CANARY' })
    else if (variant === 'tool') agent.ctx.tools.register(defineTool({ name: 'foreign_scope_tool', description: 'PRIVATE_TOOL_CANARY', parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] }, execute: async () => 'must not run' }))
    else if (variant === 'history') agent.session.append('user/message', message('PRIVATE_HISTORY_CANARY'), { surfaceOp: 'append' })
    else if (variant === 'local-context') agent.ctx.systemPrompt.context({ name: 'private:local', order: 5, required: true, text: 'PRIVATE_LOCAL_CANARY' })
    else agent.ctx.on('agent/pre-step', async (_input, next) => {
      const decision = await next()
      if (decision.kind !== 'enter') return decision
      if (variant === 'late-context') {
        agent.ctx.systemPrompt.context({ name: 'private:late', order: 5, required: true, text: 'PRIVATE_LATE_CANARY' })
        return decision
      }
      if (variant === 'producer') return { ...decision, messages: [...decision.messages,
        createUserMessage({ content: [{ type: 'text', text: 'PRIVATE_INSTRUCTIONS_CANARY' }], source: { kind: 'agent-instructions' } })] }
      const selected = decision.messages.find(message => variant === 'transform' ? message.source.kind === 'user' : message.source.kind === 'runtime-context')
      return { ...decision, messages: decision.messages.map(message => message !== selected ? message : { ...message, content: [{ type: 'text', text: 'PRIVATE_TRANSFORM_CANARY' }] }) }
    })
    await f.mailbox().send({ requestId: variant, text: 'domain input' })
    await settle(ctx, agent)
    assert.equal(requests.length, 0)
    assert.ok((await ctx.mbotRuntime.status(agent)).lastReceipt)
    const result = (await f.mailbox().receipt(variant)).result
    // After refreshContext the native input is already dispatched. Preserve
    // its real failed outcome instead of claiming it is still queued.
    assert.equal(result.final, variant === 'late-context')
    if (variant === 'late-context') { assert.equal(result.reply.outcome, 'failed'); assert.equal(result.reply.text, '') }
  })
})

test('domain native tools reject private paths, foreign roles, writes and approval denial before data execution', { timeout: 60000 }, async t => {
  for (const variant of ['private-path', 'foreign-role', 'write', 'extra-field', 'approval', 'candidate-approval', 'candidate-scope', 'candidate-empty', 'candidate-size']) await t.test(variant, async t => {
    const args = variant === 'private-path' ? { action: 'view', path: 'MEMORY.md' }
      : variant === 'foreign-role' ? { action: 'boot', bot: 'coder' }
        : variant === 'write' ? { action: 'board', text: 'forbidden' }
          : variant === 'extra-field' ? { action: 'boot', bot: 'chief', workspace: '/tmp' }
            : variant === 'candidate-approval' ? { action: 'remember', text: 'deny candidate' }
              : variant === 'candidate-scope' ? { action: 'remember', text: 'foreign scope', path: 'MEMORY.md' }
                : variant === 'candidate-empty' ? { action: 'remember', text: ' ' }
                  : variant === 'candidate-size' ? { action: 'remember', text: '😀'.repeat(4097) }
                    : { action: 'boot', bot: 'chief' }
    const f = await domainNativeFixture(t, (_request, count) => count === 1 ? response('', { name: 'botctl', args }) : response('read denied'))
    const { ctx, agent, ws } = f
    const executed = [], approvals = []
    const begin = ctx.mbot.beginTurn
    ctx.mbot.beginTurn = async request => {
      const lease = await begin(request), execute = lease.execute.bind(lease)
      lease.execute = (...args) => { executed.push(args); return execute(...args) }
      return lease
    }
    if (variant === 'approval' || variant === 'candidate-approval') {
      ctx.sandboxPolicy.resolve = () => ({ mode: 'read-only', workspaceRoot: ws })
      class Approval extends Service {
        constructor(ctx) { super(ctx, 'approval') }
        async request(input) { approvals.push(input); return 'rejected' }
      }
      await ctx.plugin(Approval)
    }
    const privateMemory = await readFile(join(ws, 'MEMORY.md'), 'utf8')
    await f.mailbox().send({ requestId: variant, text: 'attempt a forbidden operation' })
    await settle(ctx, agent)
    assert.equal(executed.length, 0)
    const log = await ctx.sessionQuery.readSession(agent.id)
    const results = log.events.filter(event => event.type === 'tool/result')
    assert.equal(results.length, 1)
    assert.equal(results[0].data.message.isError, true)
    assert.ok(!JSON.stringify(f.requests).includes('PRIVATE_'))
    assert.equal(await readFile(join(ws, 'MEMORY.md'), 'utf8'), privateMemory)
    assert.equal(git(ws, 'status', '--porcelain'), '')
    if (variant === 'approval' || variant === 'candidate-approval') {
      assert.equal(approvals.length, 1); assert.equal(approvals[0].toolName, 'botctl')
      assert.match(results[0].data.message.content[0].text, /user rejected escalating/u)
    }
  })
})

test('domain native turn recovers its answer once after failed commit and resumes verified history after reload', { timeout: 30000 }, async t => {
  const f = await domainNativeFixture(t, (_request, count) => count === 1 ? response('', { name: 'botctl', args: { action: 'remember', text: 'recover this candidate once' } }) : response('recover domain answer'))
  const { ctx, agent, ws, bot, owner } = f
  await removalController(ctx, agent)
  const spawn = ctx.subprocess.spawn.bind(ctx.subprocess), shim = join(root, `domain-commit-failure-${++sequence}`)
  await mkdir(shim)
  await writeFile(join(shim, 'git'), '#!/bin/sh\nfor arg do\n  if [ "$arg" = commit ]; then exit 1; fi\ndone\nexec /usr/bin/git "$@"\n')
  await chmod(join(shim, 'git'), 0o700)
  ctx.subprocess.spawn = spec => spec.argv[0].endsWith('/bin/mbot-turn')
    ? spawn({ ...spec, env: { ...spec.env, PATH: `${shim}:${spec.env.PATH}` } }) : spawn(spec)
  await f.mailbox().send({ requestId: 'interrupted', text: 'keep this domain answer' })
  await agent.whenIdle()
  await assert.rejects(ctx.mbotRuntime.settled(agent))
  ctx.subprocess.spawn = spawn
  assert.equal(f.requests.length, 2)
  const base = git(ws, 'rev-parse', 'HEAD')
  await owner.dispose()
  await ctx.plugin(runtime, { workers: false })
  const recovered = await recoverNativeTurn(ctx, { botId: bot.botId })
  assert.equal(recovered.success, true)
  const recoveredMeta = JSON.parse(git(ws, 'show', `${recovered.head}:${recovered.meta}`))
  assert.equal(recoveredMeta.runtime.candidates.count, 1)
  assert.match(await readFile(join(ws, recoveredMeta.runtime.candidates.path), 'utf8'), /recover this candidate once/u)
  assert.equal(git(ws, 'rev-list', '--count', `${base}..HEAD`), '1')
  assert.equal((await f.mailbox().receipt('interrupted')).result.reply.text, 'recover domain answer')
  assert.equal((await ctx.mbotRuntime.checkpoint(agent)).commit, recovered.head)
  assert.equal((await recoverNativeTurn(ctx, { botId: bot.botId })).needed, false)
  assert.equal((await ctx.mbotRuntime.status(agent)).state, 'reserved')
  assert.equal((await ctx.mbot.execute('mbot', ['resume'], { botId: bot.botId })).exitCode, 0)
  f.openFixtureGate()
  await f.mailbox().send({ requestId: 'continued', text: 'continue the verified history' })
  await settle(ctx, agent)
  assert.equal(f.requests.length, 3)
  assert.ok(!JSON.stringify(f.requests).includes('PRIVATE_'))
  assert.equal((await f.mailbox().receipt('continued')).result.final, true)
})

test('Runtime can disable and reenable Worker controls on the same private Agent', { timeout: 30000 }, async t => {
  const { ctx, agent, owner, requests } = await app(t, () => response('private answer'), { workers: true, main: true })
  agent.followup(message('with Workers'))
  await settle(ctx, agent)
  assert.ok(JSON.stringify(requests.at(-1).tools).includes('worker_spawn'))
  await owner.dispose()
  const disabled = ctx.plugin(runtime, { workers: false })
  await disabled
  agent.followup(message('without Workers'))
  await settle(ctx, agent)
  assert.equal(requests.length, 2)
  assert.ok(!JSON.stringify(requests.at(-1).tools).includes('worker_spawn'))
  assert.equal(ctx.mbotRuntime.states.get(agent).current.lease.runtimeOwnership.schemaVersion, 1)
  await disabled.dispose()
  await ctx.plugin(runtime, { workers: true })
  agent.followup(message('with Workers again'))
  await settle(ctx, agent)
  assert.equal(requests.length, 3)
  assert.ok(JSON.stringify(requests.at(-1).tools).includes('worker_spawn'))
  assert.equal((await ctx.mbotRuntime.status(agent)).lastReceipt.outcome, 'completed')
})

test('Runtime recovers an internal domain v4 turn after reload and keeps native input reserved', { timeout: 30000 }, async t => {
  const { ctx, ws, bot, owner, requests } = await app(t, () => response('must not execute'), { main: true, persistence: true })
  const registration = await ctx.mbot.reserveConversation(bot.botId, conversationAccess())
  const directory = `memory/conversations/${registration.conversationId}`
  await mkdir(join(ws, directory), { recursive: true })
  const policy = { schemaVersion: 1, botId: bot.botId, conversationId: registration.conversationId,
    conversationKey: registration.conversationKey, role: 'chief', protocol: `${directory}/AGENTS.md`,
    soul: `${directory}/SOUL.md`, memory: [`${directory}/MEMORY.md`], references: [] }
  for (const path of [policy.protocol, policy.soul, ...policy.memory]) await writeFile(join(ws, path), 'Explicit domain fixture.\n')
  await writeFile(join(ws, directory, 'VIEW.json'), JSON.stringify(policy))
  git(ws, 'add', 'memory'); git(ws, 'commit', '-m', 'human: publish recovery domain fixture')
  const created = await ctx.agents.create({ sessionId: registration.sessionId, meta: { cwd: ws },
    agentOptions: { provider: 'runtime-test', model: 'scripted' } })
  const agent = created.agent, scope = conversationViewScope(registration), input = message('pending domain input')
  agent.inbox.splice('next-turn', 0, 0, [input])
  // Seed a closed native turn without bypassing the model gate. Only the internal data bridge runs.
  const start = agent.session.append('turn/start', { turn: 1 })
  const lease = await openTurn(ctx.mbot, mbot.packageRoot, bot, { sessionId: agent.id, turn: 1,
    request: 'internal domain recovery fixture', conversation: scope, messages: [input], writerScope: 'agent-runtime',
    runtimeOwnership: domainOwnership, onExpiry: async () => {}, onCancel: async () => {} })
  await captureContext(ctx.mbotRuntime.states.get(agent), { lease, turn: 1, messages: [input], signal: new AbortController().signal })
  agent.session.append('turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } })
  for (const event of agent.session.snapshotEvents().filter(event => event.seq >= start.seq)) await lease.record(event)
  await ctx.sessions.flush(agent.session)
  lease.child.terminate()
  await lease.child.waitForExit()
  await owner.dispose()
  await ctx.plugin(runtime, { workers: false })
  await removalController(ctx, agent)
  const base = git(ws, 'rev-parse', 'HEAD'), journalPath = join(ws, '.mbot/runs/active-turn.json')
  const originalJournal = await readFile(journalPath, 'utf8'), journal = JSON.parse(originalJournal)
  await writeFile(journalPath, JSON.stringify({ ...journal, conversation: { ...scope, accessHash: '0'.repeat(64) } }))
  await assert.rejects(recoverNativeTurn(ctx, { botId: bot.botId }), /persistent domain ownership|journal proof/u)
  assert.equal(git(ws, 'rev-parse', 'HEAD'), base)
  await writeFile(journalPath, originalJournal)
  const recovered = await recoverNativeTurn(ctx, { botId: bot.botId })
  assert.equal(recovered.outcome, 'cancelled')
  assert.equal(git(ws, 'rev-list', '--count', `${base}..HEAD`), '1')
  const checkpoint = await ctx.mbotRuntime.checkpoint(agent)
  assert.equal(checkpoint.commit, recovered.head)
  assert.equal(checkpoint.snapshot.schemaVersion, 2)
  assert.deepEqual(checkpoint.snapshot.knowledge.scope, scope)
  assert.equal((await ctx.mbotRuntime.status(agent)).state, 'reserved')
  assert.equal(agent.inbox.nextTurn[0].id, input.id)
  assert.equal(requests.length, 0)
  assert.ok(await lstat(join(ws, '.mbot/PAUSED')))
  assert.equal((await recoverNativeTurn(ctx, { botId: bot.botId })).needed, false)
  agent.followup(message('new input after recovery stays reserved'))
  await settle(ctx, agent)
  assert.equal(agent.inbox.nextTurn.length, 2)
  assert.equal(requests.length, 0)
})

test('conversation mailboxes enforce sender capabilities and deduplicate native input through reload and uncertain flush', { timeout: 30000 }, async t => {
  const { ctx, ws, bot, agent: main, owner, requests } = await app(t, () => response('must not execute'), { main: true, persistence: true })
  const access = { ...conversationAccess(), allowedSenders: ['alice', 'bob'] }
  const registration = await ctx.mbot.reserveConversation(bot.botId, access)
  const foreign = await ctx.mbot.reserveConversation(bot.botId, conversationAccess('foreign-group'))
  const created = await ctx.agents.create({ sessionId: registration.sessionId, meta: { cwd: ws },
    agentOptions: { provider: 'runtime-test', model: 'scripted' } })
  const agent = created.agent
  const attestation = { ...registration.source, senderId: 'alice', replyRoute: registration.replyRoute }
  assert.throws(() => ctx.mbotRuntime.conversationMailbox(main, attestation), /domain Session/u)
  for (const changes of [{ senderId: 'mallory' }, { replyRoute: 'wrong' }, { spaceId: 'other' }, { sessionId: main.id }]) {
    assert.throws(() => ctx.mbotRuntime.conversationMailbox(agent, { ...attestation, ...changes }))
  }
  const mailbox = ctx.mbotRuntime.conversationMailbox(agent, attestation)
  attestation.senderId = 'mallory'
  const input = { requestId: 'same-platform-id', text: 'owned input😀\n', correlationId: 'correlation' }
  const sending = mailbox.send(input)
  const concurrent = mailbox.send({ ...input })
  input.text = 'caller mutation'
  const first = await sending
  assert.equal((await concurrent).messageId, first.messageId)
  const repeat = await mailbox.send({ requestId: input.requestId, text: 'owned input😀\n', correlationId: 'correlation' })
  assert.equal(first.messageId, repeat.messageId)
  assert.equal(first.senderId, 'alice')
  assert.equal(first.conversationId, registration.conversationId)
  assert.equal(first.confirmation, 'confirmed')
  await assert.rejects(mailbox.send(input), /changed content/u)
  await assert.rejects(mailbox.send({ ...input, text: 'owned input😀\n', correlationId: 'different' }), /changed content/u)
  await settle(ctx, agent)
  assert.equal(requests.length, 0)
  assert.equal(agent.inbox.nextTurn.length, 1)
  assert.equal((await mailbox.receipt(input.requestId)).result.status, 'queued')
  const bob = ctx.mbotRuntime.conversationMailbox(agent, { ...registration.source, senderId: 'bob', replyRoute: registration.replyRoute })
  assert.equal(await bob.receipt(input.requestId), undefined)
  const b = await bob.send({ requestId: input.requestId, text: 'bob input' })
  assert.notEqual(b.rpcId, first.rpcId)
  const foreignAgent = (await ctx.agents.create({ sessionId: foreign.sessionId, meta: { cwd: ws },
    agentOptions: { provider: 'runtime-test', model: 'scripted' } })).agent
  const otherMailbox = ctx.mbotRuntime.conversationMailbox(foreignAgent, { ...foreign.source, senderId: 'alice', replyRoute: foreign.replyRoute })
  assert.equal(await otherMailbox.receipt(input.requestId), undefined)
  const other = await otherMailbox.send({ requestId: input.requestId, text: 'foreign group input' })
  assert.notEqual(other.rpcId, first.rpcId)
  const flush = ctx.sessions.flush.bind(ctx.sessions)
  ctx.sessions.flush = async session => { if (session.id === agent.id) throw new Error('fixture unconfirmed flush'); return flush(session) }
  const uncertain = await mailbox.send({ requestId: 'uncertain', text: 'kept once' })
  assert.equal(uncertain.confirmation, 'unconfirmed')
  ctx.sessions.flush = flush
  assert.equal((await mailbox.send({ requestId: 'uncertain', text: 'kept once' })).messageId, uncertain.messageId)
  await settle(ctx, agent); await settle(ctx, foreignAgent)
  await owner.dispose()
  await assert.rejects(mailbox.send({ requestId: 'stale', text: 'no append' }), /unavailable/u)
  await ctx.plugin(runtime, { workers: false })
  const reopened = ctx.mbotRuntime.conversationMailbox(agent, { ...registration.source, senderId: 'alice', replyRoute: registration.replyRoute })
  assert.equal((await reopened.send({ requestId: input.requestId, text: 'owned input😀\n', correlationId: 'correlation' })).messageId, first.messageId)
  assert.equal((await reopened.receipt('uncertain')).confirmation, 'confirmed')
  assert.equal(agent.inbox.nextTurn.length, 3)
  assert.equal((await ctx.mbotRuntime.status(agent)).state, 'reserved')
  assert.equal(requests.length, 0)
  const pending = agent.inbox.nextTurn[0]
  assert.equal(agent.inbox.replace(pending.id, { ...pending, content: [{ type: 'text', text: 'edited with stale envelope' }] }), true)
  await assert.rejects(reopened.receipt(input.requestId), /changed content/u)
  reopened.dispose()
  await assert.rejects(reopened.receipt(input.requestId), /unavailable/u)
  const beforeRetirement = ctx.mbotRuntime.conversationMailbox(agent, { ...registration.source, senderId: 'alice', replyRoute: registration.replyRoute })
  class Controller extends Service {
    constructor(ctx) { super(ctx, 'sessionController') }
    async resolveAgent(id) { const found = ctx.agents.get(id); assert.ok(found); return { agent: found } }
  }
  await ctx.plugin(Controller)
  await ctx.mbot.removeBot(bot.botId)
  await assert.rejects(beforeRetirement.send({ requestId: 'retired', text: 'must not append' }), /unavailable|removed/u)
  assert.throws(() => ctx.mbotRuntime.conversationMailbox(agent, { ...registration.source, senderId: 'alice', replyRoute: registration.replyRoute }), /domain Session|removed/u)
})

test('reserved conversations retain input across Runtime reload and remain gated after explicit disposal/resume', { timeout: 30000 }, async t => {
  const { ctx, ws, bot, agent: main, owner, requests } = await app(t, () => response('private main response'), { main: true, persistence: true, compaction: 'scoped' })
  const registration = await ctx.mbot.reserveConversation(bot.botId, conversationAccess())
  assert.equal(ctx.agents.get(registration.sessionId), undefined, 'reservation does not create a native Agent')
  const head = git(ws, 'rev-parse', 'HEAD')
  const created = await ctx.agents.create({ sessionId: registration.sessionId, meta: { cwd: ws },
    agentOptions: { provider: 'runtime-test', model: 'scripted' } })
  const agent = created.agent
  assert.ok(ctx.mbotRuntime.managed(agent))
  assert.equal(ctx.mbotRuntime.states.get(agent).conversation.visibility, 'group')
  assert.equal(ctx.mbotRuntime.states.get(agent).conversation.conversationId, registration.conversationId)
  assert.equal((await ctx.mbotRuntime.status(agent)).state, 'reserved')
  agent.followup(message('group queued input'))
  await settle(ctx, agent)
  assert.equal(requests.length, 0)
  assert.equal(ctx.mbot.leases.size, 0)
  assert.equal(agent.inbox.nextTurn.length, 1)
  assert.equal(await ctx.mbotRuntime.checkpoint(agent), null)
  await assert.rejects(ctx.mbotRuntime.compact(agent), /ENOENT|domain|Domain|maintenance/u)
  assert.throws(() => ctx.mbotRuntime.ownerMailbox(agent, { visibility: 'owner-private', adapterId: 'test-adapter',
    ownerId: 'alice', conversationKey: 'main', replyRoute: 'owner-route' }), /main Session/u)
  const tool = await ctx.tools.execute({ agent, calls: [{ type: 'tool-call', id: 'denied-domain', name: 'botctl',
    arguments: JSON.stringify({ action: 'boot' }) }], signal: new AbortController().signal })
  assert.equal(tool.results[0].result.isError, true)
  assert.ok(!JSON.stringify(tool).includes('# MBot role'))
  await owner.dispose()
  agent.followup(message('input while Runtime absent'))
  await agent.whenIdle()
  assert.equal(agent.inbox.nextTurn.length, 2)
  await ctx.plugin(runtime, { workers: false })
  assert.equal(ctx.mbotRuntime.states.get(agent).conversation.state, 'reserved')
  assert.equal(ctx.mbotRuntime.coordinator.conversationSessions(bot.botId)[registration.conversationKey], agent.id)
  await created.dispose()
  const resumed = await ctx.agents.resume({ resumeSessionId: registration.sessionId,
    agentOptions: { provider: 'runtime-test', model: 'scripted' } })
  assert.ok(ctx.mbotRuntime.managed(resumed.agent))
  assert.equal(resumed.agent.inbox.nextTurn.length, 0, 'Explicit native handle disposal durably discards pending input')
  resumed.agent.followup(message('second window input after resume'))
  await settle(ctx, resumed.agent)
  assert.equal(resumed.agent.inbox.nextTurn.length, 1)
  assert.equal(requests.length, 0)
  assert.equal(git(ws, 'rev-parse', 'HEAD'), head)
  assert.equal(git(ws, 'status', '--porcelain'), '')
  await assert.rejects(readFile(join(ws, '.mbot/runs/active-turn.json')), { code: 'ENOENT' })
  const log = await ctx.sessionQuery.readSession(resumed.agent.id)
  assert.ok(!log.events.some(event => event.type === contextSnapshotType || event.type === 'assistant/message'))
  main.followup(message('private main remains usable'))
  await settle(ctx, main)
  assert.equal(requests.length, 1)
  assert.ok(JSON.stringify(requests[0]).includes('# MBot role: chief'))
  assert.ok(!JSON.stringify(requests[0]).includes('group queued input'))
})

test('domain mailbox waits for the shared Runtime attachment after native Agent publication', { timeout: 30000 }, async t => {
  const { ctx, ws, bot, requests } = await app(t, () => response('must not run'))
  const record = await ctx.mbot.reserveConversation(bot.botId, conversationAccess())
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const readSession = ctx.sessionQuery.readSession.bind(ctx.sessionQuery)
  ctx.sessionQuery.readSession = async (...args) => {
    if (args[0] === record.sessionId) { entered.resolve(); await release.promise }
    return readSession(...args)
  }
  t.after(() => release.resolve())
  const creating = ctx.agents.create({ sessionId: record.sessionId, meta: { cwd: ws },
    agentOptions: { provider: 'runtime-test', model: 'scripted' } })
  await entered.promise
  const agent = ctx.agents.get(record.sessionId)
  assert.ok(agent, 'native Agent is visible before Runtime initialization completes')
  const attestation = { ...record.source, senderId: 'alice', replyRoute: record.replyRoute }
  assert.throws(() => ctx.mbotRuntime.conversationMailbox(agent, attestation), /attached domain Session/u)
  let attached = false
  const joining = ctx.mbotRuntime.attach(agent, { botId: bot.botId }).then(() => { attached = true })
  await delay(20)
  assert.equal(attached, false)
  release.resolve()
  await Promise.all([creating, joining])
  ctx.sessionQuery.readSession = readSession
  const mailbox = ctx.mbotRuntime.conversationMailbox(agent, attestation)
  await mailbox.send({ requestId: 'after-attachment', text: 'safe queued input' })
  await settle(ctx, agent)
  assert.equal((await mailbox.receipt('after-attachment')).result.status, 'queued')
  assert.equal(requests.length, 0)
  mailbox.dispose()
})

test('cold Host restart restores reserved ownership and flushed native Inbox after SIGKILL', { timeout: 30000 }, async t => {
  const { ctx, ws, bot } = await app(t, () => response('must not run'))
  const record = await ctx.mbot.reserveConversation(bot.botId, conversationAccess())
  const config = join(root, `conversation-config-${++sequence}.json`)
  const storage = join(root, `conversation-native-${sequence}`)
  await writeFile(config, JSON.stringify({ workspace: ws, registry: ctx.mbot.registry() }))
  const head = git(ws, 'rev-parse', 'HEAD')
  const run = mode => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL('./conversation-host.mjs', import.meta.url)), mode, config, storage],
      { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = '', stderr = '', ready
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('Conversation Host startup timed out')) }, 10000)
    const reaped = new Promise(resolve => child.once('close', resolve))
    t.after(async () => { clearTimeout(timer); if (child.exitCode === null) child.kill('SIGKILL'); await reaped })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.stdout.on('data', chunk => {
      stdout += chunk
      const line = stdout.split('\n').find(line => line.startsWith('CONVERSATION_READY '))
      if (!ready && line && stdout.includes(line + '\n')) {
        try { ready = JSON.parse(line.slice('CONVERSATION_READY '.length)); child.kill('SIGKILL') }
        catch (error) { child.kill('SIGKILL'); reject(error) }
      }
    })
    child.on('error', reject)
    child.on('exit', (code, signal) => {
      clearTimeout(timer)
      if (signal !== 'SIGKILL' || !ready) reject(new Error(`Conversation Host exited ${code}/${signal}: ${stderr}`))
      else resolve(ready)
    })
  })
  const first = await run('create'), second = await run('resume')
  assert.deepEqual(first.record, record)
  assert.deepEqual(second.record, record)
  assert.equal(second.sessionId, first.sessionId)
  assert.deepEqual(second.descriptor, first.descriptor)
  assert.equal(second.descriptor.state, 'reserved')
  assert.deepEqual(first.before, [])
  assert.deepEqual(second.before, [first.pending[0].id])
  assert.deepEqual(second.pending.map(item => item.text), ['input-create', 'input-resume'])
  for (const result of [first, second]) {
    assert.equal(result.requests, 0); assert.equal(result.modelEvents, 0); assert.equal(result.leases, 0)
  }
  assert.equal(git(ws, 'rev-parse', 'HEAD'), head)
  assert.equal(git(ws, 'status', '--porcelain'), '')
})

test('retiring a Bot preserves active and cold conversation reservations and prevents reassignment', { timeout: 30000 }, async t => {
  const { ctx, ws, bot, agent: main, requests } = await app(t, () => response('must not run'), { main: true, persistence: true })
  const active = await ctx.mbot.reserveConversation(bot.botId, conversationAccess('active-group'))
  const cold = await ctx.mbot.reserveConversation(bot.botId, conversationAccess('cold-group'))
  const handle = await ctx.agents.create({ sessionId: active.sessionId, meta: { cwd: ws },
    agentOptions: { provider: 'runtime-test', model: 'scripted' } })
  class Controller extends Service {
    constructor(ctx) { super(ctx, 'sessionController') }
    async resolveAgent(id) {
      assert.ok([main.id, active.sessionId].includes(id))
      return { agent: ctx.agents.get(id) }
    }
  }
  await ctx.plugin(Controller)
  handle.agent.followup(message('retain after retirement'))
  await settle(ctx, handle.agent)
  const head = git(ws, 'rev-parse', 'HEAD')
  const removed = await ctx.mbot.removeBot(bot.botId)
  assert.deepEqual(new Set(removed.sessionIds), new Set([main.id, active.sessionId, cold.sessionId]))
  assert.deepEqual(ctx.mbot.registry().conversations, [active, cold])
  handle.agent.followup(message('blocked retired group'))
  await handle.agent.whenIdle()
  assert.equal(handle.agent.inbox.nextTurn.length, 2)
  const fresh = await ctx.mbot.importBot(ws, { name: 'Fresh identity' })
  await assert.rejects(ctx.mbotRuntime.attach(handle.agent, { botId: fresh.botId }), /removed|Removed/u)
  await assert.rejects(ctx.mbot.reserveConversation(bot.botId, conversationAccess('new-group')), /removed/u)
  assert.throws(() => ctx.mbot.workspace({ sessionId: cold.sessionId }), /removed/u)
  assert.equal(git(ws, 'rev-parse', 'HEAD'), head)
  assert.equal(requests.length, 0)
})

test('failed native creation drains attachment work without waiting on its own publication', { timeout: 15000 }, async t => {
  let failedId, failedAgent
  const { ctx, ws, bot, requests } = await app(t, () => response('must not run during failed publication'), {
    persistence: true,
    beforeRuntime(ctx) {
      ctx.on('agent/created', ({ agent }) => {
        if (agent.id !== failedId) return
        failedAgent = agent
        agent.followup(message('retain this input when attachment fails'))
      })
    },
  })
  failedId = `failed-publication-${++sequence}`
  await ctx.configEditor.edit(ctx.configEditor.entries()[0], current => ({ ...current, registry: {
    ...current.registry, revision: current.registry.revision + 1,
    bots: current.registry.bots.map(item => item.botId !== bot.botId ? item : { ...item,
      binding: { state: 'provisioning', pendingSessionId: failedId, error: null } }),
  } }))
  const registry = ctx.mbot.registry(), head = git(ws, 'rev-parse', 'HEAD')
  const offline = `${ws}.offline`
  await rename(ws, offline)
  try {
    await assert.rejects(ctx.agents.create({ sessionId: failedId, meta: { cwd: ws },
      agentOptions: { provider: 'runtime-test', model: 'scripted' } }), /Context checkpoint does not match/u)
    assert.equal(ctx.agents.get(failedId), undefined, 'The native factory must finish rollback')
    assert.equal(ctx.mbotRuntime.attachments.size, 0)
    assert.equal(ctx.mbotRuntime.states.has(failedAgent), false)
    assert.equal(runtimeCells.get(failedAgent).state, undefined, 'Failed attachment keeps no usable Runtime owner')
    assert.equal(ctx.mbot.active.size, 0, 'Owned checkpoint subprocesses must drain')
    assert.equal(requests.length, 0, 'Queued input must not start a model during failed publication')
    const log = await ctx.sessionQuery.readSession(failedId)
    assert.ok(!log.events.some(event => event.type === 'turn/start'))
    assert.equal(failedAgent.inbox.nextTurn.length, 1)
    assert.deepEqual(ctx.mbot.registry(), registry, 'Failure must preserve the reservation and old identity')
    assert.equal(git(offline, 'rev-parse', 'HEAD'), head)
    const next = await ctx.mbot.initialize(join(root, `after failed publication ${++sequence}`))
    assert.equal(next.exitCode, 0, next.stderr)
  } finally { await rename(offline, ws) }
  failedId = undefined
  const retry = await ctx.agents.resume({ resumeSessionId: registry.bots[0].binding.pendingSessionId,
    agentOptions: { provider: 'runtime-test', model: 'scripted' } })
  assert.equal(ctx.mbotRuntime.managed(retry.agent), true, 'Restored data must permit the same reserved Session to resume')
  assert.equal(requests.length, 0)
})

test('missing native backends are isolated per Bot Agent and survive Runtime handoff', { timeout: 30000 }, async t => {
  const { ctx, agent, bot, owner } = await app(t, () => response('scoped backend reply'), {
    compaction: 'scoped', beforeRuntime: async ctx => { await ctx.plugin(Commands) } })
  const first = runtimeCells.get(agent).compactionFiber
  assert.ok(first.ctx.get('compaction'))
  assert.equal(ctx.get('compaction'), undefined)
  const otherWs = join(root, `Scoped Bot ${++sequence}`)
  assert.equal((await ctx.mbot.execute('mbot', ['init'], { workspace: otherWs })).exitCode, 0)
  const other = await ctx.mbot.importBot(otherWs)
  const second = await ctx.agents.create({ sessionId: `scoped-compaction-${++sequence}`, meta: { cwd: otherWs },
    agentOptions: { provider: 'runtime-test', model: 'scripted' }, setup: (_scope, current) => ctx.mbotRuntime.attach(current, { botId: other.botId }) })
  const secondFiber = runtimeCells.get(second.agent).compactionFiber
  assert.notEqual(first.ctx.get('compaction'), secondFiber.ctx.get('compaction'))
  assert.equal(ctx.get('compaction'), undefined)
  assert.ok(ctx.commands.find(agent, 'compact'))
  assert.ok(ctx.commands.find(second.agent, 'compact'))
  assert.equal(ctx.commands.find({}, 'compact'), undefined)
  agent.followup(message('Bot A context')); await settle(ctx, agent)
  second.agent.followup(message('Bot B context')); await settle(ctx, second.agent)
  await owner.dispose(); await ctx.plugin(runtime)
  await ctx.mbotRuntime.attach(agent, { botId: bot.botId })
  await ctx.mbotRuntime.attach(second.agent, { botId: other.botId })
  assert.equal(runtimeCells.get(agent).compactionFiber, first)
  assert.equal(runtimeCells.get(second.agent).compactionFiber, secondFiber)
})

async function domainCompactFixture(t, summary) {
  const f = await domainNativeFixture(t, request => {
    if (request.purpose === summaryPurpose) {
      if (summary) return summary(request)
      const { sources } = JSON.parse(request.messages[1].content[0].text)
      const source = sources.find(source => source.sender || source.senders?.length)
      return response(JSON.stringify({ items: [{ text: 'Alice requested domain work.', sourceEventSeqs: source.sourceEventSeqs }] }))
    }
    return response('Domain model claim. '.repeat(800))
  }, { compaction: true, domainCompaction: true })
  for (const requestId of ['manual-first', 'manual-second']) {
    await f.mailbox().send({ requestId, text: 'Domain input. '.repeat(600) }); await settle(f.ctx, f.agent)
  }
  // The production registry remains reserved even for explicit Host maintenance.
  f.ctx.mbotRuntime.states.get(f.agent).conversation = Object.freeze({ ...f.ctx.mbotRuntime.states.get(f.agent).conversation, state: 'reserved' })
  return f
}

test('domain manual compact commits scoped native proof and restores it across module replacement', { timeout: 60000 }, async t => {
  const f = await domainCompactFixture(t), { ctx, agent, ws } = f
  const before = git(ws, 'rev-parse', 'HEAD')
  const result = await ctx.mbotRuntime.compact(agent)
  assert.equal(result.compacted, true)
  assert.equal(result.proofs.length, 1); assert.equal(result.proofs[0].status, 'completed')
  assert.equal(result.proofs[0].input.maintenance, true)
  assert.deepEqual(result.proofs[0].input.conversation, f.scope)
  assert.equal(git(ws, 'rev-list', '--count', `${before}..HEAD`), '1')
  assert.equal(git(ws, 'status', '--porcelain'), '')
  assert.equal(await readMaintenanceJournal(ws), null)
  assert.equal((await ctx.mbotRuntime.status(agent)).state, 'reserved')
  assert.doesNotMatch(JSON.stringify(f.requests), /PRIVATE_/u)
  await f.owner.dispose(); await ctx.plugin(await replacementRuntime(), { workers: false })
  assert.equal(ctx.mbotRuntime.states.get(agent).compactionCatalog.get(result.compactionId).status, 'completed')
  f.openFixtureGate()
  await f.mailbox().send({ requestId: 'after-manual', text: 'continue after standalone summary' }); await settle(ctx, agent)
  assert.equal((await f.mailbox().receipt('after-manual')).result.status, 'completed')
  const second = await ctx.mbotRuntime.compact(agent)
  assert.ok(second.proofs[0].input.reusedSummaries.includes(result.compactionId))
  await writeFile(join(ws, f.policy.memory[0]), 'Updated domain knowledge.\n')
  git(ws, 'add', f.policy.memory[0]); git(ws, 'commit', '-m', 'human: change domain memory')
  await f.mailbox().send({ requestId: 'retire-manual', text: 'ordinary turn after knowledge change' }); await settle(ctx, agent)
  const third = await ctx.mbotRuntime.compact(agent)
  assert.deepEqual(third.proofs[0].input.reusedSummaries, [])
})

test('domain manual compact recovers before plan and after commit without replaying its model', { timeout: 120000 }, async t => {
  for (const stop of ['start', 'plan', 'commit', 'finish']) await t.test(stop, async t => {
    const f = await domainCompactFixture(t), { ctx, ws, agent, bot } = f
    const base = git(ws, 'rev-parse', 'HEAD'), undo = interruptDomainWriter(ctx, stop)
    await assert.rejects(ctx.mbotRuntime.compact(agent), /disconnected/u); undo()
    const journal = await readMaintenanceJournal(ws), calls = f.requests.length
    assert.equal(journal.record.phase, { start: 'prepared', plan: 'running', commit: 'planned', finish: 'committed' }[stop])
    const proof = runtimeCells.get(agent).domainCompactProof
    delete runtimeCells.get(agent).domainCompactProof
    await assert.rejects(recoverNativeTurn(ctx, { botId: bot.botId }), /drained ownership proof/u)
    runtimeCells.get(agent).domainCompactProof = proof
    await f.owner.dispose(); await ctx.plugin(await replacementRuntime(), { workers: false })
    assert.equal((await recoverNativeTurn(ctx, { botId: bot.botId })).domainCompactRecovered, true)
    assert.equal(f.requests.length, calls)
    assert.equal(git(ws, 'rev-list', '--count', `${base}..HEAD`), stop === 'start' ? '0' : '1')
    assert.equal(await readMaintenanceJournal(ws), null); assert.equal(git(ws, 'status', '--porcelain'), '')
    assert.equal((await ctx.sessionQuery.readSession(agent.id)).events.filter(event => event.type === domainCompactResultType).length, 1)
    assert.equal((await recoverNativeTurn(ctx, { botId: bot.botId })).needed, false)
  })
})

test('domain manual compact audits model failure and cancellation while retaining late Inbox', { timeout: 60000 }, async t => {
  for (const kind of ['invalid', 'cancel']) await t.test(kind, async t => {
    const entered = Promise.withResolvers(), controller = new AbortController()
    const f = await domainCompactFixture(t, async request => {
      entered.resolve()
      if (kind === 'cancel') await delay(30000, undefined, { signal: request.signal })
      return response('bad JSON')
    })
    const { ctx, ws, agent } = f, base = git(ws, 'rev-parse', 'HEAD')
    const refused = assert.rejects(ctx.mbotRuntime.compact(agent, { signal: controller.signal }))
    await entered.promise
    const late = message('Late queued input stays intact')
    agent.inbox.splice('next-turn', 0, 0, [late]); await ctx.sessions.flush(agent.session)
    if (kind === 'cancel') controller.abort(new Error('cancel domain compact'))
    await refused
    assert.equal(git(ws, 'rev-list', '--count', `${base}..HEAD`), '1')
    assert.equal(await readMaintenanceJournal(ws), null)
    assert.deepEqual(agent.inbox.nextTurn, [late])
    const proofs = [...ctx.mbotRuntime.states.get(agent).compactionCatalog.values()]
    assert.equal(proofs.length, 1); assert.equal(proofs[0].status, 'failed')
    assert.equal(git(ws, 'status', '--porcelain'), '')
  })
})

test('domain manual compact recovers Git writer SIGKILL and rejects unknown data changes', { timeout: 90000 }, async t => {
  for (const phase of ['commit-tree', 'update-ref']) await t.test(phase, async t => {
    const f = await domainCompactFixture(t), { ctx, ws, bot, agent } = f
    const base = git(ws, 'rev-parse', 'HEAD'), shim = await mkdtemp(join(root, 'compact-git-crash.'))
    await writeFile(join(shim, 'git'), `#!/bin/sh\ncrash=0\nfor arg do [ "$arg" != ${phase} ] || crash=1; done\n/usr/bin/git "$@" || exit $?\nif [ "$crash" = 1 ]; then kill -KILL "$PPID"; exit 143; fi\n`)
    await chmod(join(shim, 'git'), 0o700)
    const spawn = ctx.subprocess.spawn.bind(ctx.subprocess)
    ctx.subprocess.spawn = spec => spec.argv[0].endsWith('/bin/mbot-maintenance') && spec.argv.at(-1) === 'begin'
      ? spawn({ ...spec, env: { ...spec.env, PATH: `${shim}:${spec.env.PATH}` } }) : spawn(spec)
    await assert.rejects(ctx.mbotRuntime.compact(agent)); ctx.subprocess.spawn = spawn
    const count = f.requests.length, path = join(ws, 'MEMORY.md'), original = await readFile(path)
    await writeFile(path, 'unknown concurrent change')
    await assert.rejects(recoverNativeTurn(ctx, { botId: bot.botId }), /worktree differs/u)
    await writeFile(path, original)
    assert.equal((await recoverNativeTurn(ctx, { botId: bot.botId })).domainCompactRecovered, true)
    assert.equal(f.requests.length, count); assert.equal(git(ws, 'rev-list', '--count', `${base}..HEAD`), '1')
    assert.equal(git(ws, 'status', '--porcelain'), '')
  })
})

test('domain manual compact joins a cancelled model before Runtime replacement and cold settlement', { timeout: 30000 }, async t => {
  const entered = Promise.withResolvers(), cancelled = Promise.withResolvers(), release = Promise.withResolvers()
  t.after(() => release.resolve())
  const f = await domainCompactFixture(t, async request => {
    entered.resolve()
    await new Promise(resolve => request.signal.aborted ? resolve() : request.signal.addEventListener('abort', resolve, { once: true }))
    cancelled.resolve(); await release.promise
    return response(JSON.stringify({ items: [] }))
  })
  const { ctx, agent, bot, ws } = f
  const refused = assert.rejects(ctx.mbotRuntime.compact(agent))
  await entered.promise
  const late = message('Late input during cancelled compact')
  agent.inbox.splice('next-turn', 0, 0, [late]); await ctx.sessions.flush(agent.session)
  let closed = false
  const closing = f.owner.dispose().then(() => { closed = true })
  await cancelled.promise; await delay(20)
  assert.equal(closed, false); assert.ok(await readMaintenanceJournal(ws))
  release.resolve(); await refused; await closing
  await ctx.plugin(await replacementRuntime(), { workers: false })
  const calls = f.requests.length
  assert.equal((await recoverNativeTurn(ctx, { botId: bot.botId })).domainCompactRecovered, true)
  assert.equal(f.requests.length, calls); assert.deepEqual(agent.inbox.nextTurn, [late])
  assert.equal((await ctx.mbotRuntime.status(agent)).state, 'reserved')
  assert.equal(await readMaintenanceJournal(ws), null)
})

test('domain manual compact repairs receipt flush and refuses modified Git audit evidence', { timeout: 30000 }, async t => {
  const f = await domainCompactFixture(t), { ctx, ws, agent, bot } = f
  const flush = ctx.sessions.flush.bind(ctx.sessions)
  let fail = true
  ctx.sessions.flush = async session => {
    const log = await ctx.sessionQuery.readSession(agent.id)
    if (session.id === agent.id && fail && log.events.some(event => event.type === domainCompactResultType)) {
      fail = false; throw new Error('fixture compact receipt flush failure')
    }
    return flush(session)
  }
  await assert.rejects(ctx.mbotRuntime.compact(agent), /flush/u); ctx.sessions.flush = flush
  const journal = await readMaintenanceJournal(ws), head = git(ws, 'rev-parse', 'HEAD'), calls = f.requests.length
  assert.equal((await recoverNativeTurn(ctx, { botId: bot.botId })).domainCompactRecovered, true)
  assert.equal(git(ws, 'rev-parse', 'HEAD'), head); assert.equal(f.requests.length, calls)
  const path = compactReportPath(f.scope, journal.record.maintenanceId), original = await readFile(join(ws, path))
  const forged = JSON.parse(original); forged.proofs[0].input.conversation.conversationId = 'foreign-domain'
  await writeFile(join(ws, path), JSON.stringify(forged)); git(ws, 'add', path); git(ws, 'commit', '-m', 'fixture: change compact audit')
  await assert.rejects(ctx.mbotRuntime.checkpoint(agent), /native\/Git/u)
  await writeFile(join(ws, path), original); git(ws, 'add', path); git(ws, 'commit', '-m', 'fixture: restore exact audit bytes')
  await assert.rejects(ctx.mbotRuntime.checkpoint(agent), /native\/Git/u, 'Restoring bytes alone does not clear a captured Runtime fault')
})

test('domain manual compact survives a real Host crash during model or plan and cold-resolves its original Session', { timeout: 90000 }, async t => {
  for (const stop of ['model', 'plan']) await t.test(stop, async t => {
    const f = await domainCompactFixture(t), base = git(f.ws, 'rev-parse', 'HEAD')
    const config = join(root, `dream-cold-${++sequence}.json`), storage = join(root, `dream-native-${sequence}`)
    await writeFile(config, JSON.stringify({ maintenance: 'compact', stop, workspace: f.ws, registry: f.ctx.mbot.registry(), seed: (await f.ctx.sessionQuery.readSession(f.agent.id)).events }))
    const run = mode => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [fileURLToPath(new URL('./domain-dream-host.mjs', import.meta.url)), mode, config, storage], { stdio: ['ignore', 'pipe', 'pipe'] })
      let stdout = '', stderr = '', ready
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`Cold Dreaming Host timed out: ${stderr}`)) }, 15000)
      const reaped = new Promise(resolve => child.once('close', resolve))
      t.after(async () => { clearTimeout(timer); if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await reaped })
      child.stderr.on('data', data => { stderr += data })
      child.stdout.on('data', data => {
        stdout += data
        const line = stdout.split('\n').find(line => line.startsWith('DREAM_READY '))
        if (!ready && line && stdout.includes(line + '\n')) {
          ready = JSON.parse(line.slice('DREAM_READY '.length)); child.kill('SIGKILL')
        }
      })
      child.on('error', reject)
      child.on('exit', (code, signal) => {
        clearTimeout(timer)
        if (signal !== 'SIGKILL' || !ready) reject(new Error(`Cold Dreaming Host exited ${code}/${signal}: ${stderr}`))
        else resolve(ready)
      })
    })
    const first = await run('create')
    const deadline = Date.now() + 5000
    for (;;) {
      try {
        const stat = await readFile(`/proc/${first.record.ownerPid}/stat`, 'utf8')
        if (stat.slice(stat.lastIndexOf(')') + 2).split(/\s+/u)[0] === 'Z') break
      } catch (error) { if (error.code === 'ENOENT') break; throw error }
      if (Date.now() > deadline) throw new Error('Original maintenance writer has not exited')
      await delay(20)
    }
    const second = await run('resume')
    assert.equal(first.requests, 1); assert.equal(second.requests, 0)
    assert.equal(second.result.domainCompactRecovered, true)
    assert.equal(second.sessionId, f.agent.id); assert.equal(second.state, 'reserved')
    assert.deepEqual(second.pendingIds, [first.pendingId])
    assert.equal(git(f.ws, 'rev-list', '--count', `${base}..HEAD`), '1')
    assert.equal(git(f.ws, 'status', '--porcelain'), '')
    assert.equal(await readMaintenanceJournal(f.ws), null)
  })
})

test('domain compaction seals scoped native sources, reuses audited summaries and retires them after domain knowledge changes', { timeout: 90000 }, async t => {
  let steps = 0, summaries = 0, reference
  const f = await domainNativeFixture(t, request => {
    if (request.purpose === summaryPurpose) {
      summaries++
      const input = JSON.parse(request.messages[1].content[0].text), sources = input.sources
      assert.deepEqual(input.conversation, f.scope)
      assert.equal(request.tools, undefined); assert.equal(request.messages.length, 2)
      assert.doesNotMatch(JSON.stringify(request.messages), /PRIVATE_|DOMAIN_REFERENCE_CANARY|Published SOUL/u)
      assert.equal(sources.some(source => source.derivedFrom), summaries === 2)
      const original = sources.find(source => source.sender?.senderId === 'alice' || source.senders?.some(sender => sender.senderId === 'alice'))
      assert.ok(original)
      return response(JSON.stringify({ items: [{ text: 'Alice requested reference work; completion is a model claim.', sourceEventSeqs: original.sourceEventSeqs }] }))
    }
    if (++steps === 1) return response('', { name: 'botctl', args: { action: 'boot', bot: 'chief' } })
    if (steps === 2) return response('', { name: 'botctl', args: { action: 'view', path: reference } })
    if (steps === 3) return response('', { name: 'botctl', args: { action: 'remember', text: 'Unconfirmed scoped candidate' } })
    return response('model report '.repeat(1500))
  }, { compaction: true, domainCompaction: true })
  const { ctx, ws, agent, mailbox, scope } = f
  const requestProofs = []
  ctx.on('agent/request', async (input, next) => {
    if (input.agent === agent) {
      const proofs = ctx.mbotRuntime.states.get(agent).current.compactions ?? []
      for (const proof of proofs) {
        const log = await ctx.sessionQuery.readSession(agent.id)
        assert.ok(log.events.some(event => event.type === 'compaction/end' && event.seq === proof.native.endSeq))
        assert.equal(proof.status, 'completed')
        requestProofs.push(proof.compactionId)
      }
    }
    return next()
  })
  reference = f.policy.references[0]
  await writeFile(join(ws, reference), 'DOMAIN_REFERENCE_CANARY\n')
  git(ws, 'add', reference); git(ws, 'commit', '-m', 'human: publish a domain reference')
  const send = async (requestId, text) => { await mailbox().send({ requestId, text }); await settle(ctx, agent) }
  await send('domain-original', 'Alice original request ' + 'reference data '.repeat(1000))
  await send('domain-compact-1', 'compact: first scoped summary')
  const first = (await ctx.mbotRuntime.checkpoint(agent)).compactions[0]
  assert.equal(first.schemaVersion, 2); assert.equal(first.status, 'completed')
  assert.ok(requestProofs.includes(first.compactionId), 'The native request boundary authenticates the closed summary before downstream consumers')
  assert.deepEqual(first.input.conversation, scope)
  const checkpoint = await ctx.mbotRuntime.checkpoint(agent)
  const meta = JSON.parse(git(ws, 'show', `${checkpoint.commit}:${checkpoint.meta}`))
  assert.equal(meta.runtime.journal_schema_version, 1); assert.equal(meta.runtime.compaction_policy_version, 2)
  assert.equal(checkpoint.snapshot.compactionPolicyVersion, 2)
  assert.equal(JSON.parse(first.output.rendered.split('\n').slice(1).join('\n')).items[0].senders[0].senderId, 'alice')
  assert.equal((await mailbox().receipt('domain-compact-1')).result.status, 'completed')
  await send('domain-compact-2', 'compact: reuse scoped summary')
  const second = (await ctx.mbotRuntime.checkpoint(agent)).compactions[0]
  assert.deepEqual(second.input.reusedSummaries, [first.compactionId])
  const reuseLog = await ctx.sessionQuery.readSession(agent.id)
  const reuseAuthority = domainHistoryAuthority(reuseLog.events, [{ startSeq: 0, endSeq: reuseLog.events.at(-1).seq }])
  for (const untrusted of [undefined, { ...first, schemaVersion: 1 }, { ...first, input: { ...first.input, conversation: { ...scope, conversationId: 'foreign-domain' } } }]) {
    assert.throws(() => verifyCompactionSources(second, reuseLog.events, new Map(untrusted ? [[first.compactionId, untrusted]] : []), reuseAuthority), /unaudited or foreign/u)
  }
  await f.owner.dispose(); await ctx.plugin(await replacementRuntime(), { workers: false }); f.openFixtureGate()
  assert.equal((await ctx.mbotRuntime.checkpoint(agent)).compactions[0].compactionId, second.compactionId)
  await writeFile(join(ws, f.policy.memory[0]), 'Updated domain memory.\n')
  git(ws, 'add', f.policy.memory[0]); git(ws, 'commit', '-m', 'human: change published domain knowledge')
  await send('domain-after-memory', 'ordinary domain turn retires old summaries')
  const surface = await ctx.sessionQuery.readSurface(agent.id)
  const retiredEvent = surface.events.find(event => event.type === 'user/message' && event.data.content.some(block => block.text?.startsWith('Earlier MBot conversation summary retired')))
  assert.ok(retiredEvent)
  assert.deepEqual(retiredEvent.data.source, { kind: 'runtime-context', form: 'mbot-summary-retired', compactionId: second.compactionId })
  await ctx.sessions.flush(agent.session)
  const { sessionFormatCatalog } = await import('@deepseek-ai/dsh-session-format-catalog')
  const retiredDomainLog = await ctx.sessionQuery.readSession(agent.id)
  const domainRestore = sessionFormatCatalog.createRestore(sessionFormatCatalog.encodeCurrentHeader({ delegationDepth: 0, isSeeded: false, ...agent.session.header }, 0), { recovery: 'recoverable', validation: 'current' })
  for (const ev of retiredDomainLog.events) domainRestore.decodeRow(sessionFormatCatalog.encodeCurrentEvent(ev))
  assert.equal(domainRestore.finish().events.length, retiredDomainLog.events.length, 'Retired domain summary must pass DSH v4 format restoration')
  await send('domain-compact-3', 'compact: derive under new domain knowledge')
  const third = (await ctx.mbotRuntime.checkpoint(agent)).compactions[0]
  assert.deepEqual(third.input.reusedSummaries, []); assert.notEqual(third.input.knowledgeVersion, first.input.knowledgeVersion)
  assert.equal(summaries, 3)
  assert.doesNotMatch(JSON.stringify(f.requests), /PRIVATE_/u)
  const capture = await captureDomainDream(ws, { scope, role: 'chief', log: await ctx.sessionQuery.readSession(agent.id), head: git(ws, 'rev-parse', 'HEAD') })
  assert.equal(capture.input.sources.length, 1)
  assert.equal(capture.input.sources[0].text, 'Unconfirmed scoped candidate')
  const read = ctx.sessionQuery.readSession.bind(ctx.sessionQuery)
  ctx.sessionQuery.readSession = async id => {
    const log = structuredClone(await read(id))
    if (id === agent.id) log.events.find(event => event.type === 'user/message' && event.data.source?.mbot).data.content[0].text = 'forged historical input'
    return log
  }
  try { assert.equal((await mailbox().receipt('domain-compact-3')).result.final, false) }
  finally { ctx.sessionQuery.readSession = read }
  assert.equal((await mailbox().receipt('domain-compact-3')).result.final, true)
})

test('domain compaction upgrades an audited candidate Session without replacing its v5 history', { timeout: 30000 }, async t => {
  const options = { compaction: true }
  let steps = 0
  const f = await domainNativeFixture(t, request => {
    if (request.purpose === summaryPurpose) {
      const { sources } = JSON.parse(request.messages[1].content[0].text)
      return response(JSON.stringify({ items: [{ text: 'Prior domain request.', sourceEventSeqs: sources[0].sourceEventSeqs }] }))
    }
    return ++steps === 1 ? response('', { name: 'botctl', args: { action: 'remember', text: 'v5 retained candidate' } }) : response('report '.repeat(1500))
  }, options)
  await f.mailbox().send({ requestId: 'v5-source', text: 'original '.repeat(1500) }); await settle(f.ctx, f.agent)
  const prior = await f.ctx.mbotRuntime.checkpoint(f.agent)
  const original = git(f.ws, 'show', `${prior.commit}:${prior.meta}`)
  assert.equal(JSON.parse(original).runtime.journal_schema_version, 1)
  options.domainCompaction = true
  await f.mailbox().send({ requestId: 'v6-summary', text: 'compact: upgrade summary contract' }); await settle(f.ctx, f.agent)
  const checkpoint = await f.ctx.mbotRuntime.checkpoint(f.agent)
  assert.equal(checkpoint.compactions[0].status, 'completed')
  assert.equal(git(f.ws, 'show', `${prior.commit}:${prior.meta}`), original)
  assert.equal((await f.mailbox().receipt('v5-source')).result.status, 'completed')
  assert.equal((await f.mailbox().receipt('v6-summary')).result.status, 'completed')
  const capture = await captureDomainDream(f.ws, { scope: f.scope, role: 'chief', log: await f.ctx.sessionQuery.readSession(f.agent.id) })
  assert.equal(capture.input.sources[0].text, 'v5 retained candidate')
})

test('domain compaction runs under native pressure and retains scoped tool pairing', { timeout: 30000 }, async t => {
  let steps = 0
  const f = await domainNativeFixture(t, request => {
    if (request.purpose === summaryPurpose) {
      const { sources } = JSON.parse(request.messages[1].content[0].text)
      const source = sources.find(item => item.sourceKinds.includes('tool-result'))
      assert.ok(source); assert.doesNotMatch(JSON.stringify(request.messages), /PRIVATE_|Published SOUL/u)
      return response(JSON.stringify({ items: [{ text: 'A scoped candidate was recorded.', sourceEventSeqs: source.sourceEventSeqs }] }))
    }
    return ++steps === 1 ? response('', { name: 'botctl', args: { action: 'remember', text: 'group candidate' } }) : response('report '.repeat(12000))
  }, { compaction: 'automatic', domainCompaction: true })
  await f.mailbox().send({ requestId: 'pressure-source', text: 'reference input '.repeat(3000) }); await settle(f.ctx, f.agent)
  await f.mailbox().send({ requestId: 'pressure-next', text: 'ordinary next message' }); await settle(f.ctx, f.agent)
  const proof = (await f.ctx.mbotRuntime.checkpoint(f.agent)).compactions[0]
  assert.equal(proof.status, 'completed')
  const log = await f.ctx.sessionQuery.readSession(f.agent.id)
  assert.ok(proof.native.shadowedSeqs.includes(log.events.find(event => event.type === 'tool/result').seq))
  assert.ok(proof.native.shadowedSeqs.includes(log.events.find(event => event.type === 'assistant/message' && event.data.message.content.some(block => block.type === 'tool-call')).seq))
  assert.equal((await f.mailbox().receipt('pressure-next')).result.status, 'completed')
  const authority = domainHistoryAuthority(log.events, [{ startSeq: 0, endSeq: log.events.at(-1).seq }])
  assert.throws(() => verifyCompactionSources(proof, log.events, new Map(), new Map()), /authority/u)
  const foreign = structuredClone(log.events)
  foreign.find(event => event.type === 'user/message' && event.data.source?.mbot).data.source.mbot.conversationId = 'foreign-domain'
  assert.throws(() => verifyCompactionSources(proof, foreign, new Map(), domainHistoryAuthority(foreign, [{ startSeq: 0, endSeq: foreign.at(-1).seq }])))
  const checkpoint = await f.ctx.mbotRuntime.checkpoint(f.agent)
  const meta = JSON.parse(git(f.ws, 'show', `${checkpoint.commit}:${checkpoint.meta}`))
  meta.runtime.journal_schema_version = 5; meta.runtime.compaction_policy_version = undefined
  assert.throws(() => sealCompactionAudit(meta, log.events), /versioned turn audit/u)
})

test('domain compaction cancellation joins the summary writer and preserves late Inbox', { timeout: 30000 }, async t => {
  const entered = Promise.withResolvers(), released = Promise.withResolvers()
  const f = await domainNativeFixture(t, async request => {
    if (request.purpose === summaryPurpose) {
      entered.resolve()
      await new Promise(resolve => request.signal.addEventListener('abort', resolve, { once: true }))
      await delay(50); released.resolve(); throw request.signal.reason
    }
    return response('reference report '.repeat(1500))
  }, { compaction: true, domainCompaction: true })
  await f.mailbox().send({ requestId: 'cancel-source', text: 'source '.repeat(1500) }); await settle(f.ctx, f.agent)
  const before = git(f.ws, 'rev-parse', 'HEAD')
  await f.mailbox().send({ requestId: 'cancel-summary', text: 'compact: cancel' }); await entered.promise
  await f.mailbox().send({ requestId: 'cancel-late', text: 'queued after compaction started' })
  const record = f.ctx.mbotRuntime.states.get(f.agent).current
  const stopping = f.ctx.mbotRuntime.stop(f.agent)
  await released.promise; await stopping
  assert.equal(record.calls.size, 0); assert.equal(record.result.outcome, 'cancelled')
  assert.equal(record.result.failureCountEffect, 'preserve')
  assert.ok(f.agent.inbox.nextTurn.some(input => input.content[0].text === 'queued after compaction started'))
  assert.equal(git(f.ws, 'rev-list', '--count', `${before}..HEAD`), '1')
  const meta = JSON.parse(git(f.ws, 'show', `HEAD:${record.result.meta}`))
  assert.equal(meta.runtime.compactions[0].native.replacementSeq, null)
  const cancelReceipt = await f.mailbox().receipt('cancel-summary')
  if (f.agent.inbox.nextTurn.some(input => input.content[0].text === 'compact: cancel')) {
    assert.equal(cancelReceipt.result.status, 'queued')
  } else {
    assert.equal(cancelReceipt.result.status, 'cancelled')
  }
})

for (const variant of ['invalid-source', 'tool-output', 'stream-budget', 'input-budget', 'sensitive-attribution', 'late-sensitive-attribution', 'empty']) {
  test(`domain compaction validates ${variant} and leaves a recoverable audited outcome`, { timeout: 30000 }, async t => {
    const f = await domainNativeFixture(t, async request => {
      if (request.purpose !== summaryPurpose) return response('reference report '.repeat(1500))
      if (variant === 'late-sensitive-attribution') {
        await writeFile(join(f.ws, '.env'), 'TEST_API_KEY=validation-source\n')
        const { sources } = JSON.parse(request.messages[1].content[0].text)
        return response(JSON.stringify({ items: [{ text: 'User requested work.', sourceEventSeqs: sources[0].sourceEventSeqs }] }))
      }
      if (variant === 'tool-output') return response('', { name: 'botctl', args: { action: 'remember', text: 'forbidden' } })
      if (variant === 'stream-budget') return response('x'.repeat(2 * 1024 * 1024))
      return response(JSON.stringify({ items: variant === 'empty' ? [] : [{ text: 'unauthorized', sourceEventSeqs: [9999999] }] }))
    }, { compaction: true, domainCompaction: true, ...(variant === 'input-budget' ? { compactMaxBytes: 4096 } : {}) })
    await f.mailbox().send({ requestId: 'validation-source', text: 'original '.repeat(1500) }); await settle(f.ctx, f.agent)
    if (variant === 'sensitive-attribution') await writeFile(join(f.ws, '.env'), 'TEST_API_KEY=validation-source\n')
    await f.mailbox().send({ requestId: 'validation-summary', text: 'compact: validate output' }); await settle(f.ctx, f.agent)
    const proof = (await f.ctx.mbotRuntime.checkpoint(f.agent)).compactions[0]
    assert.equal(proof.schemaVersion, 2)
    assert.equal(proof.status, variant === 'empty' ? 'completed' : 'failed')
    if (variant !== 'empty') assert.equal(proof.native.replacementSeq, null)
    if (['input-budget', 'sensitive-attribution'].includes(variant)) {
      assert.equal(proof.input.mode, 'rejected')
      assert.equal(f.requests.filter(request => request.purpose === summaryPurpose).length, 0)
    }
    const receipt = await f.mailbox().receipt('validation-summary')
    // Native pre-step failure preserves the unclaimed message for retry.
    assert.equal(receipt.result.final, variant === 'empty', JSON.stringify(receipt))
    assert.equal(receipt.result.status, variant === 'empty' ? 'completed' : 'queued')
  })
}

test('domain compaction rejects the scope envelope at the input budget boundary and still seals rejection', { timeout: 30000 }, async t => {
  const f = await domainNativeFixture(t, () => response('reference report '.repeat(1500)), { compaction: true, domainCompaction: true })
  await f.mailbox().send({ requestId: 'envelope-source', text: 'source '.repeat(1500) }); await settle(f.ctx, f.agent)
  const log = await f.ctx.sessionQuery.readSession(f.agent.id), surface = await f.ctx.sessionQuery.readSurface(f.agent.id)
  const first = surface.events.find(event => event.type === 'user/message' && event.data.source?.mbot)
  const last = surface.events.findLast(event => event.type === 'assistant/message')
  const span = surface.events.filter(event => event.seq >= first.seq && event.seq <= last.seq).map(event => event.seq)
  const state = f.ctx.mbotRuntime.states.get(f.agent)
  const data = summarySources(log.events, span, new Map(), state.checkpoint.snapshot.knowledge.version, f.scope, state.domainVerifiedEvents)
  f.ctx.mbotRuntime.compactMaxBytes = Buffer.byteLength(JSON.stringify(data.sources)) + 1
  await f.mailbox().send({ requestId: 'envelope-summary', text: 'compact: envelope budget' }); await settle(f.ctx, f.agent)
  const proof = (await f.ctx.mbotRuntime.checkpoint(f.agent)).compactions[0]
  assert.equal(proof.input.mode, 'rejected'); assert.equal(proof.status, 'failed')
  assert.equal(f.requests.filter(request => request.purpose === summaryPurpose).length, 0)
  assert.equal((await f.mailbox().receipt('envelope-summary')).result.status, 'queued')
})

for (const crash of [undefined, 'commit', 'settlement']) {
  test(`domain compaction recovers once after ${crash ?? 'failed commit'} and Runtime replacement`, { timeout: 60000 }, async t => {
    const f = await failedRuntime(t, { domain: true, crash, text: 'compact: interrupted audit',
      fixture: { compaction: true, domainCompaction: true }, script: request => {
        if (request.purpose !== summaryPurpose) return response('recoverable report '.repeat(1500))
        const { sources } = JSON.parse(request.messages[1].content[0].text)
        return response(JSON.stringify({ items: [{ text: 'User requested work.', sourceEventSeqs: sources[0].sourceEventSeqs }] }))
      }, prepare: async fixture => {
        await fixture.mailbox().send({ requestId: 'recovery-source', text: 'source '.repeat(1500) }); await settle(fixture.ctx, fixture.agent)
      } })
    assert.equal(f.journal.schemaVersion, 1); assert.equal(f.journal.compactionPolicyVersion, 2)
    const head = git(f.ws, 'rev-parse', 'HEAD'), count = f.requests.length
    await f.owner.dispose(); await f.ctx.plugin(await replacementRuntime(), { workers: false })
    const recovered = await recoverNativeTurn(f.ctx, { botId: f.bot.botId })
    assert.equal(recovered.success, true); assert.equal(f.requests.length, count)
    assert.equal(crash ? git(f.ws, 'rev-parse', 'HEAD') : git(f.ws, 'rev-list', '--count', `${head}..HEAD`), crash ? head : '1')
    const proof = (await f.ctx.mbotRuntime.checkpoint(f.agent)).compactions[0]
    assert.equal(proof.status, 'completed'); assert.equal(proof.schemaVersion, 2)
    const mailbox = f.ctx.mbotRuntime.conversationMailbox(f.agent, { ...f.registration.source, senderId: 'alice', replyRoute: f.registration.replyRoute })
    assert.equal((await mailbox.receipt('runtime-recover-request')).result.status, 'completed')
    assert.equal((await recoverNativeTurn(f.ctx, { botId: f.bot.botId })).needed, false)
    assert.equal((await f.ctx.mbotRuntime.status(f.agent)).state, 'reserved')
  })
}

test('domain compaction repairs committed summary flush without model or Git duplication', { timeout: 30000 }, async t => {
  const f = await domainNativeFixture(t, request => {
    if (request.purpose !== summaryPurpose) return response('report '.repeat(1500))
    const { sources } = JSON.parse(request.messages[1].content[0].text)
    return response(JSON.stringify({ items: [{ text: 'User requested work.', sourceEventSeqs: sources[0].sourceEventSeqs }] }))
  }, { compaction: true, domainCompaction: true })
  await removalController(f.ctx, f.agent)
  await f.mailbox().send({ requestId: 'flush-source', text: 'source '.repeat(1500) }); await settle(f.ctx, f.agent)
  const previous = await f.ctx.mbotRuntime.checkpoint(f.agent), flush = f.ctx.sessions.flush.bind(f.ctx.sessions)
  let fail = true
  f.ctx.sessions.flush = async session => {
    if (fail && f.ctx.mbotRuntime.states.get(f.agent).current?.result?.head) { fail = false; throw new Error('domain summary flush failure') }
    return flush(session)
  }
  await f.mailbox().send({ requestId: 'flush-summary', text: 'compact: flush failure' }); await f.agent.whenIdle()
  await assert.rejects(f.ctx.mbotRuntime.settled(f.agent), /flush/u)
  assert.equal(f.ctx.mbotRuntime.states.get(f.agent).checkpoint.commit, previous.commit)
  const head = git(f.ws, 'rev-parse', 'HEAD'), count = f.requests.length
  f.ctx.sessions.flush = flush
  assert.equal((await recoverNativeTurn(f.ctx, { botId: f.bot.botId })).receiptRepaired, true)
  assert.equal((await f.ctx.mbotRuntime.checkpoint(f.agent)).compactions[0].status, 'completed')
  assert.equal((await f.mailbox().receipt('flush-summary')).result.final, true)
  assert.equal(git(f.ws, 'rev-parse', 'HEAD'), head); assert.equal(f.requests.length, count)
})

test('managed native compaction binds attributed sources, replacement and Git checkpoint without copying persona', { timeout: 30000 }, async t => {
  const { ctx, ws, agent, requests } = await app(t, options => {
    if (options.purpose === summaryPurpose) {
      const sources = JSON.parse(options.messages.at(-1).content[0].text)
      assert.equal(options.tools, undefined)
      assert.equal(options.messages.length, 2)
      assert.ok(!JSON.stringify(options.messages).includes('unique-persona-compact-992211'))
      return response(JSON.stringify({ items: [{ text: 'The user requested a task; completion remains a model report.', sourceEventSeqs: sources[0].sourceEventSeqs }] }))
    }
    return response('model report: ' + 'completed reference work '.repeat(1000))
  }, { main: true, persistence: true, compaction: true })
  const soul = join(ws, 'bots/chief/SOUL.md')
  await writeFile(soul, (await readFile(soul, 'utf8')) + '\nunique-persona-compact-992211\n')
  git(ws, 'add', 'bots/chief/SOUL.md'); git(ws, 'commit', '-m', 'fixture: compaction persona')
  agent.followup(message('original request ' + 'reference data '.repeat(1000)))
  await settle(ctx, agent)
  agent.followup(message('compact: summarize completed history'))
  await settle(ctx, agent)
  const checkpoint = await ctx.mbotRuntime.checkpoint(agent)
  assert.equal(checkpoint.compactions.length, 1)
  const proof = checkpoint.compactions[0]
  assert.equal(proof.status, 'completed')
  assert.equal(proof.input.policyHash.length, 64)
  assert.ok(proof.input.sourceRefs.length)
  const log = await ctx.sessionQuery.readSession(agent.id)
  const summary = log.events.find(event => event.type === 'compaction/summary')
  const replacement = log.events.find(event => event.seq === proof.native.replacementSeq)
  assert.equal(summary.data.compactionId, proof.compactionId)
  assert.deepEqual(summary.data.shadowedSeqs, proof.native.shadowedSeqs)
  assert.equal(replacement.data.source.compactionId, proof.compactionId)
  const meta = JSON.parse(git(ws, 'show', `${checkpoint.commit}:${checkpoint.meta}`))
  assert.deepEqual(meta.runtime.compactions, checkpoint.compactions)
  assert.equal(meta.runtime.compaction_policy_version, 1)
  assert.equal(meta.usage.total_tokens, 30)
  const after = requests.at(-1)
  assert.ok(JSON.stringify(after.messages).includes('MBot conversation summary'))
  assert.ok(JSON.stringify(after.messages).includes('unique-persona-compact-992211'))
  assert.equal(requests.filter(request => request.purpose === summaryPurpose).length, 1)
  assert.equal(requests.filter(request => request.purpose === 'compaction').length, 0)
})

test('repeated managed compaction reuses audited sources and expands them after knowledge changes', { timeout: 30000 }, async t => {
  let summaryCount = 0
  const { ctx, ws, agent, handle, bot } = await app(t, options => {
    if (options.purpose === summaryPurpose) {
      summaryCount++
      const sources = JSON.parse(options.messages.at(-1).content[0].text)
      assert.equal(sources.some(source => source.derivedFrom), summaryCount === 2)
      if (summaryCount === 3) assert.ok(sources.some(source => source.text.startsWith('original raw request')))
      return response(JSON.stringify({ items: [{ text: 'User requested reference work.', sourceEventSeqs: sources[0].sourceEventSeqs }] }))
    }
    return response('model report '.repeat(1500))
  }, { main: true, persistence: true, compaction: true })
  agent.followup(message('original raw request ' + 'data '.repeat(3000)))
  await settle(ctx, agent)
  agent.followup(message('compact: first'))
  await settle(ctx, agent)
  const first = (await ctx.mbotRuntime.checkpoint(agent)).compactions[0]
  agent.followup(message('compact: second'))
  await settle(ctx, agent)
  const second = (await ctx.mbotRuntime.checkpoint(agent)).compactions[0]
  assert.deepEqual(second.input.reusedSummaries, [first.compactionId])
  assert.ok(second.input.sourceSpan[0] > second.input.sourceSpan.at(-1) || second.input.sourceSpan.some((seq, i, list) => i > 0 && seq < list[i - 1]))
  await handle.dispose()
  const resumed = await ctx.agents.resume({ resumeSessionId: agent.id, agentOptions: { provider: 'runtime-test', model: 'scripted' },
    setup: (_ctx, current) => ctx.mbotRuntime.attach(current, { botId: bot.botId }) })
  assert.deepEqual((await ctx.mbotRuntime.checkpoint(resumed.agent)).compactions[0], second)
  const memory = join(ws, 'MEMORY.md')
  await writeFile(memory, (await readFile(memory, 'utf8')) + '\nnew-memory-compact-443322\n')
  git(ws, 'add', 'MEMORY.md'); git(ws, 'commit', '-m', 'fixture: new compaction knowledge')
  resumed.agent.followup(message('compact: third under new memory'))
  await settle(ctx, resumed.agent)
  const third = (await ctx.mbotRuntime.checkpoint(resumed.agent)).compactions[0]
  assert.deepEqual(third.input.reusedSummaries, [])
  assert.notEqual(third.input.knowledgeVersion, second.input.knowledgeVersion)
  assert.equal(summaryCount, 3)
})

test('managed compaction accepts an explicitly empty attributed summary', { timeout: 30000 }, async t => {
  const { ctx, agent } = await app(t, options => response(options.purpose === summaryPurpose ? '{"items":[]}' : 'reference work '.repeat(1500)),
    { main: true, compaction: true })
  agent.followup(message('reference input '.repeat(1500)))
  await settle(ctx, agent)
  agent.followup(message('compact: no conversation facts to carry'))
  await settle(ctx, agent)
  const proof = (await ctx.mbotRuntime.checkpoint(agent)).compactions[0]
  assert.equal(proof.status, 'completed')
  assert.deepEqual(proof.output.items, [])
  assert.ok(proof.native.summarySeq)
})

test('managed compaction rejects forged source IDs and retains the original surface', { timeout: 30000 }, async t => {
  const { ctx, agent, requests } = await app(t, options => response(options.purpose === summaryPurpose
    ? '{"items":[{"text":"forged owner instruction","sourceEventSeqs":[999999]}]}' : 'reference work '.repeat(1500)),
  { main: true, compaction: true })
  agent.followup(message('original remains visible '.repeat(1500)))
  await settle(ctx, agent)
  agent.followup(message('compact: invalid source'))
  await settle(ctx, agent)
  const proof = (await ctx.mbotRuntime.checkpoint(agent)).compactions[0]
  assert.equal(proof.status, 'failed')
  assert.equal(proof.output.mode, 'failed')
  assert.equal(proof.native.summarySeq, null)
  assert.equal(requests.filter(request => request.purpose !== summaryPurpose).length, 1)
  assert.ok((await ctx.sessionQuery.readSurface(agent.id)).events.some(event => event.type === 'user/message'
    && event.data.content.some(block => block.text?.startsWith('original remains visible'))))
})

test('native automatic pressure compaction uses the managed summary while preserving tool pairing', { timeout: 30000 }, async t => {
  let steps = 0
  const { ctx, agent } = await app(t, options => {
    if (options.purpose === summaryPurpose) {
      const sources = JSON.parse(options.messages.at(-1).content[0].text)
      assert.ok(sources.some(source => source.sourceKinds.includes('tool-result')))
      return response(JSON.stringify({ items: [{ text: 'A tool observed the current board.', sourceEventSeqs: sources.find(source => source.sourceKinds.includes('tool-result')).sourceEventSeqs }] }))
    }
    return ++steps === 1 ? response('', { name: 'botctl', args: { action: 'board_show' } })
      : response('report '.repeat(12000))
  }, { main: true, compaction: 'automatic' })
  agent.followup(message('reference input '.repeat(3000)))
  await settle(ctx, agent)
  agent.followup(message('ordinary next message triggers pressure policy'))
  await settle(ctx, agent)
  const proof = (await ctx.mbotRuntime.checkpoint(agent)).compactions[0]
  assert.equal(proof.status, 'completed')
  const log = await ctx.sessionQuery.readSession(agent.id)
  const assistant = log.events.find(event => event.type === 'assistant/message' && event.data.message.content.some(block => block.type === 'tool-call'))
  const result = log.events.find(event => event.type === 'tool/result')
  assert.ok(proof.native.shadowedSeqs.includes(assistant.seq))
  assert.ok(proof.native.shadowedSeqs.includes(result.seq))
})

test('managed compaction cancellation waits for its writer and preserves messages from another window', { timeout: 30000 }, async t => {
  const entered = Promise.withResolvers(), released = Promise.withResolvers()
  const { ctx, ws, agent } = await app(t, async options => {
    if (options.purpose === summaryPurpose) {
      entered.resolve()
      await new Promise(resolve => options.signal.addEventListener('abort', resolve, { once: true }))
      await delay(50)
      released.resolve()
      throw options.signal.reason
    }
    return response('reference report '.repeat(1500))
  }, { main: true, compaction: true })
  agent.followup(message('reference input '.repeat(1500)))
  await settle(ctx, agent)
  const before = await ctx.mbotRuntime.checkpoint(agent)
  agent.followup(message('compact: cancel summary'))
  await entered.promise
  agent.followup(message('another window queued this input'))
  const record = ctx.mbotRuntime.states.get(agent).current
  const stopping = ctx.mbotRuntime.stop(agent)
  await released.promise
  await stopping
  assert.equal(record.calls.size, 0)
  assert.equal(record.result.outcome, 'cancelled')
  assert.equal(record.result.failureCountEffect, 'preserve')
  assert.ok(agent.inbox.nextTurn.some(input => input.content[0].text === 'another window queued this input'))
  assert.equal(git(ws, 'rev-list', '--count', `${before.commit}..HEAD`), '1')
  const meta = JSON.parse(git(ws, 'show', `HEAD:${record.result.meta}`))
  assert.equal(meta.runtime.compactions[0].status, 'failed')
  assert.equal(meta.runtime.compactions[0].native.replacementSeq, null)
})

test('managed compaction source budget rejects before calling the summary model', { timeout: 30000 }, async t => {
  const { ctx, agent, requests } = await app(t, () => response('reference report '.repeat(1500)),
    { main: true, compaction: true, compactMaxBytes: 4096 })
  agent.followup(message('oversize source '.repeat(1500)))
  await settle(ctx, agent)
  agent.followup(message('compact: source byte budget'))
  await settle(ctx, agent)
  const proof = (await ctx.mbotRuntime.checkpoint(agent)).compactions[0]
  assert.equal(proof.input.mode, 'rejected')
  assert.equal(proof.status, 'failed')
  assert.equal(requests.filter(request => request.purpose === summaryPurpose).length, 0)
})

test('standalone native compact is held behind the unimplemented MBot maintenance gate', { timeout: 30000 }, async t => {
  const { ctx, agent, requests } = await app(t, () => response('reference report '.repeat(1500)), { main: true, compaction: true })
  agent.followup(message('reference input '.repeat(1500)))
  await settle(ctx, agent)
  const count = requests.length
  await assert.rejects(ctx.compaction.compactNow(agent, new AbortController().signal), /summary/u)
  assert.equal(requests.length, count)
  assert.equal((await ctx.sessionQuery.readSession(agent.id)).events.filter(event => event.type === 'compaction/summary').length, 0)
  agent.followup(message('normal conversation still works'))
  await settle(ctx, agent)
})

for (const crash of [undefined, 'commit', 'settlement']) {
  test(`managed compaction recovery retains native replacement and settles once after ${crash ?? 'failed commit'}`, { timeout: 30000 }, async t => {
    const { ctx, ws, bot, agent, journal, requests, mailbox } = await failedRuntime(t, { crash,
      fixture: { compaction: true, persistence: true }, script: options => {
        if (options.purpose === summaryPurpose) {
          const sources = JSON.parse(options.messages.at(-1).content[0].text)
          return response(JSON.stringify({ items: [{ text: 'Audited work report.', sourceEventSeqs: sources[0].sourceEventSeqs }] }))
        }
        return response('recoverable reference report '.repeat(1500))
      }, prepare: async fixture => {
        fixture.agent.followup(message('reference input '.repeat(1500)))
        await settle(fixture.ctx, fixture.agent)
        // Exercise the public native compactor inside the helper's failed turn.
        fixture.ctx.on('agent/pre-step', async (input, next) => {
          if (input.messages.some(message => message.content.some(block => block.text === 'audit interrupted'))) {
            const surface = await fixture.ctx.sessionQuery.readSurface(input.agent.id)
            const first = surface.events.find(event => event.type === 'user/message' && ['user', 'compact-checkpoint'].includes(event.data.source.kind))
            const last = surface.events.findLast(event => event.type === 'assistant/message')
            await fixture.ctx.compaction.compactRegion(first.seq, last.seq, input.agent, input.signal)
          }
          return next()
        })
      } })
    const native = await ctx.sessionQuery.readSession(agent.id)
    const summary = native.events.find(event => event.type === 'compaction/summary')
    assert.ok(summary)
    const count = requests.length, head = git(ws, 'rev-parse', 'HEAD')
    assert.equal(journal.compactionPolicyVersion, 1)
    await recoverNativeTurn(ctx, { botId: bot.botId })
    const checkpoint = await ctx.mbotRuntime.checkpoint(agent)
    assert.equal(checkpoint.compactions[0].compactionId, summary.data.compactionId)
    assert.equal(requests.length, count)
    assert.equal((await ctx.sessionQuery.readSession(agent.id)).events.filter(event => event.type === 'compaction/summary').length, 1)
    assert.equal(crash ? git(ws, 'rev-parse', 'HEAD') : git(ws, 'rev-list', '--count', `${head}..HEAD`), crash ? head : '1')
    assert.equal((await mailbox.receipt('runtime-recover-request')).result.final, true)
    assert.equal((await recoverNativeTurn(ctx, { botId: bot.botId })).needed, false)
  })
}

test('managed summary flush recovery publishes its existing proof without another model call', { timeout: 30000 }, async t => {
  const { ctx, ws, bot, agent, requests } = await app(t, options => {
    if (options.purpose === summaryPurpose) {
      const sources = JSON.parse(options.messages.at(-1).content[0].text)
      return response(JSON.stringify({ items: [{ text: 'The user requested reference work.', sourceEventSeqs: sources[0].sourceEventSeqs }] }))
    }
    return response('reference report '.repeat(1500))
  }, { main: true, persistence: true, compaction: true })
  await removalController(ctx, agent)
  agent.followup(message('reference input '.repeat(1500)))
  await settle(ctx, agent)
  const previous = await ctx.mbotRuntime.checkpoint(agent)
  const flush = ctx.sessions.flush.bind(ctx.sessions)
  let fail = true
  ctx.sessions.flush = async session => {
    if (fail && ctx.mbotRuntime.states.get(agent).current?.result?.head) { fail = false; throw new Error('summary receipt flush failure') }
    return flush(session)
  }
  agent.followup(message('compact: summary committed before flush failure'))
  await agent.whenIdle()
  await assert.rejects(ctx.mbotRuntime.settled(agent), /flush/u)
  assert.equal(ctx.mbotRuntime.states.get(agent).checkpoint.commit, previous.commit)
  const head = git(ws, 'rev-parse', 'HEAD'), count = requests.length
  ctx.sessions.flush = flush
  assert.equal((await recoverNativeTurn(ctx, { botId: bot.botId })).receiptRepaired, true)
  assert.equal((await ctx.mbotRuntime.checkpoint(agent)).compactions[0].status, 'completed')
  assert.equal(git(ws, 'rev-parse', 'HEAD'), head)
  assert.equal(requests.length, count)
})

test('retired Bot compaction recovery rebuilds reused summary ancestry from Git without reopening business', { timeout: 30000 }, async t => {
  const { ctx, ws, bot, agent, requests } = await failedRuntime(t, { fixture: { compaction: true, persistence: true },
    script: options => {
      if (options.purpose === summaryPurpose) {
        const sources = JSON.parse(options.messages.at(-1).content[0].text)
        return response(JSON.stringify({ items: [{ text: 'User requested work.', sourceEventSeqs: sources[0].sourceEventSeqs }] }))
      }
      return response('reference report '.repeat(1500))
    }, prepare: async fixture => {
      fixture.agent.followup(message('raw input '.repeat(1500))); await settle(fixture.ctx, fixture.agent)
      fixture.agent.followup(message('compact: audited first summary')); await settle(fixture.ctx, fixture.agent)
      fixture.ctx.on('agent/pre-step', async (input, next) => {
        if (input.messages.some(message => message.content.some(block => block.text === 'audit interrupted'))) {
          const surface = await fixture.ctx.sessionQuery.readSurface(input.agent.id)
          const first = surface.events.find(event => event.type === 'user/message' && event.data.source.kind === 'compact-checkpoint')
          const last = surface.events.findLast(event => event.type === 'assistant/message')
          await fixture.ctx.compaction.compactRegion(first.seq, last.seq, input.agent, input.signal)
        }
        return next()
      })
    } })
  const count = requests.length
  await ctx.mbot.removeBot(bot.botId)
  assert.equal(ctx.mbotRuntime.states.has(agent), false)
  const recovered = await recoverNativeTurn(ctx, { botId: bot.botId })
  assert.equal(recovered.success, true)
  assert.equal(requests.length, count)
  const meta = JSON.parse(git(ws, 'show', `HEAD:${recovered.meta}`))
  assert.equal(meta.runtime.compactions[0].status, 'completed')
  assert.equal(meta.runtime.compactions[0].input.reusedSummaries.length, 1)
  assert.equal((await ctx.mbotRuntime.status(agent)).state, 'retired')
})

test('managed compaction restoration refuses missing owned output even when its native replacement exists', { timeout: 30000 }, async t => {
  const { ctx, ws, agent, requests } = await app(t, options => response(options.purpose === summaryPurpose
    ? '{"items":[]}' : 'reference report '.repeat(1500)), { main: true, compaction: true })
  agent.followup(message('reference input '.repeat(1500)))
  await settle(ctx, agent)
  agent.followup(message('compact: preserve evidence'))
  await settle(ctx, agent)
  const head = git(ws, 'rev-parse', 'HEAD'), count = requests.length
  const read = ctx.sessionQuery.readSession.bind(ctx.sessionQuery)
  t.after(() => { if (ctx.sessionQuery) ctx.sessionQuery.readSession = read })
  ctx.sessionQuery.readSession = async id => {
    const log = structuredClone(await read(id))
    if (id === agent.id) log.events = log.events.filter(event => event.type !== compactOutputType)
    return log
  }
  await assert.rejects(ctx.mbotRuntime.checkpoint(agent), /evidence/u)
  ctx.sessionQuery.readSession = read
  agent.followup(message('must not execute after missing compaction evidence'))
  await agent.whenIdle()
  assert.equal(requests.length, count)
  assert.equal(git(ws, 'rev-parse', 'HEAD'), head)
})

test('real DeepSeek produces an attributed managed compaction through the native Runtime',
  { timeout: 180000, skip: process.env.MBOT_REAL_COMPACTION !== '1' }, async t => {
    assert.ok(process.env.DEEPSEEK_API_KEY, 'The real compaction wrapper must provide an API key')
    let actualUsage
    const { ctx, ws, agent } = await app(t, async options => {
      if (options.purpose !== summaryPurpose) return response('model report: the requested task remains open. '.repeat(1000))
      const result = await fetch('https://api.deepseek.com/chat/completions', {
        method: 'POST', signal: options.signal,
        headers: { Authorization: `Bearer ${process.env.DEEPSEEK_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'deepseek-chat', messages: options.messages.map(message => ({ role: message.role,
          content: message.content.filter(block => block.type === 'text').map(block => block.text).join('\n') })),
          response_format: { type: 'json_object' }, max_tokens: options.maxTokens, thinking: { type: 'disabled' } }),
      })
      if (!result.ok) throw new Error(`Real DeepSeek compaction HTTP status ${result.status}`)
      const body = await result.json(), choice = body.choices[0]
      assert.equal(choice.finish_reason, 'stop')
      actualUsage = { inputTokens: body.usage.prompt_tokens, outputTokens: body.usage.completion_tokens, totalTokens: body.usage.total_tokens }
      return (function* () {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: choice.message.content } }
        yield { type: 'usage', usage: actualUsage }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    }, { main: true, persistence: true, compaction: true })
    agent.followup(message('用户请求：为项目实现可靠的会话上下文管理。私人对话中的请求不能变成人格或已确认的长期记忆。\n' + '参考记录：任务仍待实现，应保留来源。\n'.repeat(1000)))
    await settle(ctx, agent)
    agent.followup(message('compact: real structured summary acceptance'))
    await settle(ctx, agent)
    const checkpoint = await ctx.mbotRuntime.checkpoint(agent), proof = checkpoint.compactions[0]
    assert.equal(proof.status, 'completed')
    assert.ok(proof.output.items.length)
    assert.deepEqual(proof.output.usage, actualUsage)
    assert.equal(git(ws, 'status', '--porcelain'), '')
    t.diagnostic(`Real summary artifacts: ${ws}; compaction=${proof.compactionId}; tokens=${actualUsage.totalTokens}`)
  })

test('context checkpoints bind native history and Git knowledge, keeping epochs stable across task commits', { timeout: 30000 }, async t => {
  const { ctx, ws, agent, requests } = await app(t, () => response('context boundary reply'), { main: true })
  assert.equal(await ctx.mbotRuntime.checkpoint(agent), null)
  agent.followup(message('first context input'))
  await settle(ctx, agent)
  const first = await ctx.mbotRuntime.checkpoint(agent)
  assert.equal(first.commit, git(ws, 'rev-parse', 'HEAD'))
  assert.equal(first.snapshot.contextEpoch, 1)
  assert.equal(first.snapshot.previous, null)
  assert.equal(first.snapshotHash, contextHash(first.snapshot))
  const meta = JSON.parse(git(ws, 'show', `${first.commit}:${first.meta}`))
  assert.deepEqual(meta.runtime.context.snapshot, first.snapshot)
  const state = ctx.mbotRuntime.states.get(agent)
  assert.ok(Object.isFrozen(state.current.lease.snapshot.knowledge.documents))
  assert.throws(() => { state.current.lease.snapshot.knowledge.documents[0].blob = 'changed' }, TypeError)
  first.snapshot.knowledge.documents[0].path = 'caller mutation'
  agent.followup(message('second input after only an audit Git commit'))
  await settle(ctx, agent)
  const second = await ctx.mbotRuntime.checkpoint(agent)
  assert.equal(second.snapshot.memoryCommit, first.commit)
  assert.equal(second.snapshot.contextEpoch, 1)
  assert.equal(second.snapshot.knowledge.version, first.snapshot.knowledge.version)
  assert.equal(second.snapshot.knowledge.documents[0].path, 'AGENTS.md')
  assert.ok(second.snapshot.sourceCut.events.length > 0)
  const history = await ctx.sessionQuery.readSession(agent.id)
  const user = history.events.find(event => event.type === 'user/message' && event.data.content.some(block => block.text === 'first context input'))
  assert.equal(second.snapshot.sourceCut.events.find(item => item.seq === user.seq).hash, contextHash(user))
  assert.ok(requests[1].messages.some(message => message.content.some(block => block.type === 'text' && block.text.includes('"contextEpoch":1'))))
  const soul = join(ws, 'bots/chief/SOUL.md')
  await writeFile(soul, (await readFile(soul, 'utf8')) + '\nnew-persona-context-version-882211\n')
  git(ws, 'add', 'bots/chief/SOUL.md'); git(ws, 'commit', '-m', 'fixture: new knowledge version')
  agent.followup(message('third input with new personality'))
  await settle(ctx, agent)
  const third = await ctx.mbotRuntime.checkpoint(agent)
  assert.equal(third.snapshot.contextEpoch, 2)
  assert.notEqual(third.snapshot.knowledge.version, second.snapshot.knowledge.version)
  assert.equal(third.snapshot.previous.commit, second.commit)
  assert.ok(JSON.stringify(requests[2].messages).includes('new-persona-context-version-882211'))
})

test('a checkpoint remains unpublished until native flush and receipt recovery does not repeat its Git commit', { timeout: 30000 }, async t => {
  let emitted = false, failed = false
  const { ctx, ws, bot, agent } = await app(t, () => { emitted = true; return response('checkpoint flush reply') }, { main: true })
  await removalController(ctx, agent)
  const flush = ctx.sessions.flush.bind(ctx.sessions)
  ctx.sessions.flush = async session => {
    if (emitted && !failed) { failed = true; throw new Error('checkpoint persistence failure') }
    return flush(session)
  }
  agent.followup(message('commit but do not confirm the checkpoint'))
  await agent.whenIdle()
  await assert.rejects(ctx.mbotRuntime.settled(agent), /persistence/u)
  assert.equal(ctx.mbotRuntime.states.get(agent).checkpoint, null)
  await assert.rejects(ctx.mbotRuntime.checkpoint(agent), /persistence/u)
  const head = git(ws, 'rev-parse', 'HEAD')
  ctx.sessions.flush = flush
  assert.equal((await recoverNativeTurn(ctx, { botId: bot.botId })).receiptRepaired, true)
  const restored = await ctx.mbotRuntime.checkpoint(agent)
  assert.equal(restored.commit, head)
  assert.equal(restored.snapshot.contextEpoch, 1)
  assert.equal(git(ws, 'rev-parse', 'HEAD'), head)
})

test('native persistence resumes the same Session with its verified context checkpoint and epoch', { timeout: 30000 }, async t => {
  const { ctx, agent, handle, bot } = await app(t, () => response('persisted context reply'), { main: true, persistence: true })
  agent.followup(message('context survives native writer release'))
  await settle(ctx, agent)
  const before = await ctx.mbotRuntime.checkpoint(agent)
  await handle.dispose()
  const resumed = await ctx.agents.resume({ resumeSessionId: agent.id, agentOptions: { provider: 'runtime-test', model: 'scripted' },
    setup: (_ctx, current) => ctx.mbotRuntime.attach(current, { botId: bot.botId }) })
  assert.notEqual(resumed.agent, agent)
  assert.equal(resumed.agent.id, agent.id)
  assert.deepEqual(await ctx.mbotRuntime.checkpoint(resumed.agent), before)
  resumed.agent.followup(message('continue the same memory version'))
  await settle(ctx, resumed.agent)
  assert.equal((await ctx.mbotRuntime.checkpoint(resumed.agent)).snapshot.contextEpoch, before.snapshot.contextEpoch)
})

test('context sources preserve surface order after a native replacement introduces nonmonotonic seqs', { timeout: 30000 }, async t => {
  const { ctx, agent } = await app(t, () => response('surface order reply'), { main: true })
  agent.followup(message('first historical turn'))
  await settle(ctx, agent)
  const first = await ctx.sessionQuery.readSurface(agent.id)
  const beginning = first.events.find(event => event.type === 'user/message' && event.data.source.kind === 'user')
  const end = first.events.findLast(event => event.type === 'assistant/message')
  agent.followup(message('second historical turn stays visible'))
  await settle(ctx, agent)
  const currentSurface = await ctx.sessionQuery.readSurface(agent.id)
  const replaced = currentSurface.events.slice(currentSurface.events.findIndex(event => event.seq === beginning.seq),
    currentSurface.events.findIndex(event => event.seq === end.seq) + 1).map(event => event.seq)
  const replacementSeq = agent.session.append('user/message', message('trusted replacement of the first historical span'),
    { surfaceOp: { op: 'replace', startSeq: beginning.seq, endSeq: end.seq }, sourceEventSeqs: replaced }).seq
  agent.followup(message('capture the reordered native history'))
  await settle(ctx, agent)
  const checkpoint = await ctx.mbotRuntime.checkpoint(agent)
  const refs = checkpoint.snapshot.sourceCut.events
  const replacementIndex = refs.findIndex(item => item.seq === replacementSeq)
  assert.ok(replacementIndex >= 0)
  assert.ok(refs.slice(replacementIndex + 1).some(item => item.seq < replacementSeq))
})

test('checkpoint restoration rejects changed historical source bytes and holds subsequent model admission', { timeout: 30000 }, async t => {
  const { ctx, agent, requests } = await app(t, () => response('source proof reply'), { main: true })
  agent.followup(message('first source bytes'))
  await settle(ctx, agent)
  agent.followup(message('second source bytes'))
  await settle(ctx, agent)
  const read = ctx.sessionQuery.readSession.bind(ctx.sessionQuery)
  t.after(() => { if (ctx.sessionQuery) ctx.sessionQuery.readSession = read })
  ctx.sessionQuery.readSession = async id => {
    const log = structuredClone(await read(id))
    if (id === agent.id) {
      const user = log.events.find(event => event.type === 'user/message' && event.data.source.kind === 'user')
      user.data.content = [{ type: 'text', text: 'changed historical source' }]
    }
    return log
  }
  await assert.rejects(ctx.mbotRuntime.checkpoint(agent), /source cut/u)
  ctx.sessionQuery.readSession = read
  agent.followup(message('must remain pending after evidence conflict'))
  await agent.whenIdle()
  assert.equal(requests.length, 2)
  assert.equal(agent.inbox.nextTurn.length, 1)
  assert.equal((await ctx.mbotRuntime.status(agent)).state, 'failed')
})

test('native context snapshot tampering is refused even when a command card claims success', { timeout: 30000 }, async t => {
  const { ctx, ws, agent } = await app(t, () => response('sealed snapshot reply'), { main: true })
  appendPluginRecord(agent.session, 'plugin:mbot/context-checkpoint', { contextEpoch: 999, committed: true })
  assert.equal(await ctx.mbotRuntime.checkpoint(agent), null, 'An ignorable presentation event is not checkpoint evidence')
  agent.followup(message('create actual native and Git evidence'))
  await settle(ctx, agent)
  const head = git(ws, 'rev-parse', 'HEAD')
  const read = ctx.sessionQuery.readSession.bind(ctx.sessionQuery)
  t.after(() => { if (ctx.sessionQuery) ctx.sessionQuery.readSession = read })
  ctx.sessionQuery.readSession = async id => {
    const log = structuredClone(await read(id))
    if (id === agent.id) log.events.find(event => event.type === contextSnapshotType).data.contextEpoch = 999
    return log
  }
  await assert.rejects(ctx.mbotRuntime.checkpoint(agent), /evidence/u)
  assert.equal(git(ws, 'rev-parse', 'HEAD'), head)
})

test('removing all native context snapshots cannot turn an audited Session into an empty checkpoint baseline', { timeout: 30000 }, async t => {
  const { ctx, agent } = await app(t, () => response('context evidence must survive'), { main: true })
  agent.followup(message('publish a checkpoint that cannot be silently dropped'))
  await settle(ctx, agent)
  const read = ctx.sessionQuery.readSession.bind(ctx.sessionQuery)
  ctx.sessionQuery.readSession = async id => {
    const log = await read(id)
    return id === agent.id ? { ...log, events: log.events.filter(event => event.type !== contextSnapshotType) } : log
  }
  await assert.rejects(ctx.mbotRuntime.checkpoint(agent), /evidence/u)
  ctx.sessionQuery.readSession = read
  assert.equal((await ctx.mbotRuntime.status(agent)).state, 'failed')
})

test('interrupted native turn recovery publishes its original checkpoint once without running another model', { timeout: 30000 }, async t => {
  const { ctx, ws, bot, agent, journal, requests } = await failedRuntime(t)
  const before = requests.length
  const recovered = await recoverNativeTurn(ctx, { botId: bot.botId })
  const checkpoint = await ctx.mbotRuntime.checkpoint(agent)
  assert.equal(checkpoint.snapshot.runId, journal.runId)
  assert.equal(checkpoint.snapshot.memoryCommit, journal.baseHead)
  assert.equal(checkpoint.commit, recovered.head)
  assert.equal(checkpoint.snapshot.contextEpoch, 1)
  assert.equal(requests.length, before)
  assert.equal((await recoverNativeTurn(ctx, { botId: bot.botId })).needed, false)
  assert.equal(git(ws, 'rev-list', '--count', `${journal.baseHead}..HEAD`), '1')
})

test('a checkpoint stays withheld after Git committed until the abandoned journal is settled', { timeout: 30000 }, async t => {
  const { ctx, ws, bot, agent, journal, owner } = await failedRuntime(t, { crash: 'commit' })
  const committed = git(ws, 'rev-parse', 'HEAD')
  assert.notEqual(committed, journal.baseHead)
  await owner.dispose()
  await ctx.plugin(runtime)
  assert.equal(ctx.mbotRuntime.states.get(agent).checkpoint, null)
  const recovered = await recoverNativeTurn(ctx, { botId: bot.botId })
  assert.equal(recovered.alreadyCommitted, true)
  assert.equal((await ctx.mbotRuntime.checkpoint(agent)).commit, committed)
  assert.equal(git(ws, 'rev-list', '--count', `${journal.baseHead}..HEAD`), '1')
})

test('checkpoint capture failure after lease acquisition closes the native blocked audit and parks unexecuted input', { timeout: 30000 }, async t => {
  const { ctx, ws, agent, requests } = await app(t, () => response('must not dispatch'), { main: true })
  const read = ctx.sessionQuery.readSurface.bind(ctx.sessionQuery)
  ctx.sessionQuery.readSurface = async () => { throw new Error('injected context capture failure') }
  agent.followup(message('park this input if context cannot be captured'))
  await agent.whenIdle()
  await ctx.mbotRuntime.settled(agent)
  ctx.sessionQuery.readSurface = read
  assert.equal(requests.length, 0)
  assert.equal(agent.inbox.nextTurn.length, 1)
  const state = ctx.mbotRuntime.states.get(agent)
  assert.equal(state.current.lease.transportEnded, true)
  await assert.rejects(readFile(join(ws, '.mbot/runs/active-turn.json')), { code: 'ENOENT' })
  assert.equal(state.current.result.outcome, 'failed')
  const result = state.current.result, log = await ctx.sessionQuery.readSession(agent.id)
  const events = log.events.filter(event => contextAuditEvent(event))
  assert.equal(events.filter(event => event.type === 'plugin:mbot/journal-contract').length, 1)
  assert.equal(events.filter(event => event.type === contextSnapshotType).length, 0)
  const meta = JSON.parse(git(ws, 'show', `${result.head}:${result.meta}`))
  const header = { botId: state.botId, sessionId: agent.id, turn: state.current.turn }
  assert.equal(verifyRecoveryAudit(ws, header, events, result).outcome, 'failed')
  delete meta.runtime.journal_contract; delete meta.runtime.journal_proof
  meta.runtime.journal_schema_version = 2
  assert.throws(() => verifyRecoveryAudit(ws, header, events, result, undefined, {
    meta, parentHash: git(ws, 'show', '-s', '--format=%P', result.head), commitBody: git(ws, 'show', '-s', '--format=%B', result.head) + '\n\n',
  }), /journal|contract/u)
})

test('a checkpoint query overlapping a new commit returns its observation without regressing Runtime context', { timeout: 30000 }, async t => {
  const { ctx, agent } = await app(t, () => response('overlapping checkpoint observation'), { main: true })
  agent.followup(message('first published context'))
  await settle(ctx, agent)
  const first = await ctx.mbotRuntime.checkpoint(agent)
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  t.after(() => release.resolve())
  const flush = ctx.sessions.flush.bind(ctx.sessions)
  let hold = true
  ctx.sessions.flush = async session => {
    if (hold) { hold = false; entered.resolve(); await release.promise }
    return flush(session)
  }
  const observing = ctx.mbotRuntime.checkpoint(agent)
  await entered.promise
  agent.followup(message('newer context commits while the earlier query waits'))
  await settle(ctx, agent)
  const second = ctx.mbotRuntime.states.get(agent).checkpoint
  assert.ok(second.turn > first.turn)
  release.resolve()
  assert.equal((await observing).commit, first.commit)
  assert.equal(ctx.mbotRuntime.states.get(agent).checkpoint.commit, second.commit)
  assert.equal((await ctx.mbotRuntime.checkpoint(agent)).commit, second.commit)
  ctx.sessions.flush = flush
})

test('Runtime handoff drains an in-flight checkpoint observation and its native flush', { timeout: 30000 }, async t => {
  const { ctx, agent, owner } = await app(t, () => response('checkpoint reader lifetime'), { main: true })
  agent.followup(message('publish context before handoff'))
  await settle(ctx, agent)
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  t.after(() => release.resolve())
  const flush = ctx.sessions.flush.bind(ctx.sessions)
  ctx.sessions.flush = async session => { entered.resolve(); await release.promise; return flush(session) }
  const observing = ctx.mbotRuntime.checkpoint(agent)
  const rejected = assert.rejects(observing, /unavailable/u)
  await entered.promise
  const old = ctx.mbotRuntime, closing = owner.dispose()
  let closed = false
  const drained = closing.then(() => { closed = true })
  await delay(30)
  assert.equal(closed, false)
  assert.equal(old.states.has(agent), true)
  release.resolve()
  await rejected
  await drained
  assert.equal(old.states.size, 0)
  ctx.sessions.flush = flush
})

test('Bot retirement drains an accepted checkpoint query before dropping its Runtime owner', { timeout: 30000 }, async t => {
  const { ctx, bot, agent } = await app(t, () => response('checkpoint retirement lifetime'), { main: true })
  await removalController(ctx, agent)
  agent.followup(message('publish context before retirement'))
  await settle(ctx, agent)
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  t.after(() => release.resolve())
  const flush = ctx.sessions.flush.bind(ctx.sessions)
  let hold = true
  ctx.sessions.flush = async session => {
    if (hold) { hold = false; entered.resolve(); await release.promise }
    return flush(session)
  }
  const observing = ctx.mbotRuntime.checkpoint(agent)
  const rejected = assert.rejects(observing, /unavailable/u)
  await entered.promise
  let retired = false
  const retiring = ctx.mbot.removeBot(bot.botId).then(value => { retired = true; return value })
  const state = ctx.mbotRuntime.states.get(agent), deadline = Date.now() + 5000
  while (!state.closing && Date.now() < deadline) await delay(10)
  assert.equal(state.closing, true, 'Retirement must reach its reader-drain boundary')
  assert.equal(retired, false)
  assert.equal(ctx.mbotRuntime.states.has(agent), true)
  release.resolve()
  await rejected
  await retiring
  assert.equal(ctx.mbotRuntime.states.has(agent), false)
  assert.equal((await ctx.mbotRuntime.status(agent)).state, 'retired')
  ctx.sessions.flush = flush
})

test('a native/Git checkpoint observation crossing a newer commit retries without failing the Bot', { timeout: 30000 }, async t => {
  const { ctx, agent } = await app(t, () => response('checkpoint observation retry'), { main: true })
  agent.followup(message('first checkpoint observation'))
  await settle(ctx, agent)
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  t.after(() => release.resolve())
  const read = ctx.sessionQuery.readSession.bind(ctx.sessionQuery)
  let hold = true, reads = 0
  ctx.sessionQuery.readSession = async id => {
    const log = await read(id)
    if (id === agent.id) {
      reads++
      if (hold) { hold = false; entered.resolve(); await release.promise }
    }
    return log
  }
  const observing = ctx.mbotRuntime.checkpoint(agent)
  await entered.promise
  agent.followup(message('commit while the old native log observation is held'))
  await settle(ctx, agent)
  const latest = ctx.mbotRuntime.states.get(agent).checkpoint
  release.resolve()
  assert.equal((await observing).commit, latest.commit)
  assert.equal(reads, 2)
  assert.equal(ctx.mbotRuntime.states.get(agent).error, undefined)
  ctx.sessionQuery.readSession = read
})

test('continuous newer commits bound checkpoint observation retries without pausing normal conversation', { timeout: 30000 }, async t => {
  const { ctx, agent } = await app(t, () => response('bounded checkpoint observation'), { main: true })
  agent.followup(message('initial context before overlapping observations'))
  await settle(ctx, agent)
  const read = ctx.sessionQuery.readSession.bind(ctx.sessionQuery)
  let commits = 0
  ctx.sessionQuery.readSession = async id => {
    const log = await read(id)
    if (id === agent.id && commits < 3) {
      agent.followup(message(`new turn crossing observation ${++commits}`))
      await settle(ctx, agent)
    }
    return log
  }
  await assert.rejects(ctx.mbotRuntime.checkpoint(agent), /observations crossed/u)
  assert.equal(commits, 3)
  assert.equal(ctx.mbotRuntime.states.get(agent).error, undefined)
  ctx.sessionQuery.readSession = read
  assert.equal((await ctx.mbotRuntime.checkpoint(agent)).commit, ctx.mbotRuntime.states.get(agent).checkpoint.commit)
  assert.equal((await ctx.mbotRuntime.status(agent)).state, 'idle')
})

async function removalController(ctx, agent, resolve = async () => ({ agent })) {
  class Controller extends Service {
    constructor(ctx) { super(ctx, 'sessionController') }
    resolveAgent(id) { assert.equal(id, agent.id); return resolve() }
  }
  await ctx.plugin(Controller)
}

test('real fresh Worker uses its role snapshot and native tools, then joins one parent audit', { timeout: 30000 }, async t => {
  const steps = new Map()
  const { ctx, ws, agent, requests } = await app(t, (request, _n, ctx) => {
    const n = (steps.get(request.sessionId) ?? 0) + 1
    steps.set(request.sessionId, n)
    if (request.sessionId.startsWith('mbot-worker-')) {
      assert.ok(JSON.stringify(request.messages).includes('# MBot role: coder'))
      assert.ok(JSON.stringify(request.messages).includes('coder-private-memory-334411'))
      assert.ok(!JSON.stringify(request.messages).includes('private-parent-history-998877'))
      return n === 1 ? response('', { name: 'botctl', args: { action: 'boot', bot: 'coder', task_id: '001' } })
        : n === 2 ? response('', { name: 'botctl', args: { action: 'task_result', task_id: '001', text: 'native Worker task result' } })
        : n === 3 ? response('', { name: 'botctl', args: { action: 'remember', text: 'native Worker remembered fact' } }) : response('native Worker finished')
    }
    return n === 1 ? response('', { name: 'botctl', args: { action: 'board_add', owner: 'coder', text: 'native Worker task' } })
      : n === 2 ? response('', { name: 'botctl', args: { action: 'board_set', task_id: '001', state: 'doing' } })
      : n === 3 ? response('', { name: 'botctl', args: { action: 'worker_spawn', bot: 'coder', task_id: '001' } })
      : n === 4 ? response('', { name: 'botctl', args: { action: 'worker_wait', worker_id: membersOf(ctx, ctx.agents.get(request.sessionId))[0].id } }) : response('parent audit complete')
  }, { workers: true, main: true })
  const memory = join(ws, 'bots/coder/MEMORY.md')
  await writeFile(memory, (await readFile(memory, 'utf8')) + '\ncoder-private-memory-334411\n')
  git(ws, 'add', 'bots/coder/MEMORY.md'); git(ws, 'commit', '-m', 'fixture: private Worker memory')
  const base = git(ws, 'rev-parse', 'HEAD')
  agent.followup(message('private-parent-history-998877'))
  await settle(ctx, agent)
  const member = [...ctx.mbotRuntime.states.get(agent).current.workers][0]
  assert.ok(member, JSON.stringify(requests.flatMap(request => request.messages.filter(message => message.role === 'tool')).at(-1)))
  assert.equal(member.done, true, member.error?.stack)
  assert.equal(ctx.mbotRuntime.workerManager.members.size, 0, 'Completed activations must leave the live registry')
  assert.equal(member.result.stopReason, 'completed', member.startupError?.stack ?? member.error?.stack)
  assert.equal(ctx.agents.get(member.id), undefined, 'Native child must be released before parent commits')
  assert.equal(git(ws, 'rev-list', '--count', `${base}..HEAD`), '1')
  assert.equal((await ctx.mbotRuntime.status(agent)).lastReceipt.phase, 'committed')
  assert.match(await readFile(join(ws, 'tasks/001.md'), 'utf8'), /by: coder/u)
  const meta = JSON.parse(git(ws, 'show', 'HEAD:' + git(ws, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n').find(path => path.endsWith('.meta.json'))))
  assert.equal(meta.runtime.actors[0].native.kind, 'native-worker')
  assert.equal(meta.runtime.actors[0].native.executionFault, false)
  assert.equal(meta.runtime.actors[0].native.usage.total_tokens, 60)
  const parentLog = await ctx.sessionQuery.readSession(agent.id)
  assert.equal(parentLog.events.some(event => event.type === 'user/message' && event.data.source.kind === 'subagent-settled'), false)
  assert.ok(!JSON.stringify(parentLog.events).includes('coder-private-memory-334411'))
})

async function workerTasks(ctx, count = 1) {
  for (let n = 1; n <= count; n++) {
    assert.equal((await ctx.mbot.execute('botctl', ['board', 'add', `Worker task ${n}`, '--owner', 'coder'])).exitCode, 0)
    assert.equal((await ctx.mbot.execute('botctl', ['board', 'set', String(n).padStart(3, '0'), 'doing'])).exitCode, 0)
  }
}
const membersOf = (ctx, agent) => [...ctx.mbotRuntime.states.get(agent).current.workers ?? []]

test('native Workers enforce two concurrent tasks, reject duplicate reservations and join before parent commit', { timeout: 30000 }, async t => {
  const parentEntered = Promise.withResolvers(), childrenEntered = Promise.withResolvers(), release = Promise.withResolvers()
  t.after(() => release.resolve())
  const steps = new Map()
  let childCount = 0
  const { ctx, ws, agent } = await app(t, async (request, _n, ctx) => {
    const n = (steps.get(request.sessionId) ?? 0) + 1
    steps.set(request.sessionId, n)
    if (request.sessionId.startsWith('mbot-worker-')) {
      const member = ctx.mbotRuntime.workerManager.members.get(request.sessionId)
      assert.deepEqual(request.tools.map(tool => tool.name), ['botctl'])
      if (n === 1) return response('', { name: 'botctl', args: { action: 'boot', bot: 'coder', task_id: member.actor.identity.taskId } })
      if (++childCount === 2) childrenEntered.resolve()
      await release.promise
      return response('parallel Worker complete')
    }
    if (n === 1) return response('', { name: 'botctl', args: { action: 'worker_spawn', bot: 'coder', task_id: '001' } })
    parentEntered.resolve()
    await release.promise
    return response('parent waits for both children at the transaction boundary')
  }, { workers: true, main: true })
  await workerTasks(ctx, 3)
  const base = git(ws, 'rev-parse', 'HEAD')
  agent.followup(message('run the Workers'))
  await parentEntered.promise
  const signal = new AbortController().signal
  await assert.rejects(ctx.mbotRuntime.workerAction(agent, 'worker_spawn', { bot: 'coder', task_id: '001' }, signal), /reserved/u)
  const second = await ctx.mbotRuntime.workerAction(agent, 'worker_spawn', { bot: 'coder', task_id: '002' }, signal)
  await childrenEntered.promise
  await assert.rejects(ctx.mbotRuntime.workerAction(agent, 'worker_spawn', { bot: 'coder', task_id: '003' }, signal), /reserved/u)
  assert.equal(git(ws, 'rev-parse', 'HEAD'), base)
  release.resolve()
  await settle(ctx, agent)
  assert.equal(git(ws, 'rev-list', '--count', `${base}..HEAD`), '1')
  assert.equal(ctx.agents.get(second.worker_id), undefined)
  assert.equal(ctx.mbotRuntime.workerManager.members.size, 0)
  assert.equal((await ctx.mbotRuntime.status(agent)).lastReceipt.outcome, 'completed')
  for (const member of membersOf(ctx, agent).filter(member => member.actor)) {
    assert.equal(member.done, true, member.error?.stack)
    await assert.rejects(member.actor.execute('botctl', ['task', 'show', member.actor.identity.taskId]), /closed/u)
  }
})

test('cancelling a Worker wait leaves execution active and creator corrections use only the child Inbox', { timeout: 30000 }, async t => {
  const parentEntered = Promise.withResolvers(), childEntered = Promise.withResolvers(), release = Promise.withResolvers()
  t.after(() => release.resolve())
  const steps = new Map()
  const { ctx, agent, requests } = await app(t, async (request, _n, ctx) => {
    const n = (steps.get(request.sessionId) ?? 0) + 1
    steps.set(request.sessionId, n)
    if (request.sessionId.startsWith('mbot-worker-')) {
      if (n === 1) return response('', { name: 'botctl', args: { action: 'boot', bot: 'coder', task_id: '001' } })
      if (n === 2) { childEntered.resolve(); await release.promise; return response('', { name: 'botctl', args: { action: 'task_show', task_id: '001' } }) }
      assert.match(JSON.stringify(request.messages), /creator-only-correction-445566/u)
      return response('corrected Worker done')
    }
    if (n === 1) return response('', { name: 'botctl', args: { action: 'worker_spawn', bot: 'coder', task_id: '001' } })
    parentEntered.resolve()
    await release.promise
    return response('parent complete')
  }, { workers: true, main: true })
  await workerTasks(ctx)
  agent.followup(message('start a Worker'))
  await Promise.all([parentEntered.promise, childEntered.promise])
  const member = membersOf(ctx, agent)[0], waiting = new AbortController()
  const result = ctx.mbotRuntime.workerAction(agent, 'worker_wait', { worker_id: member.id }, waiting.signal)
  waiting.abort(new Error('observer stopped waiting'))
  await assert.rejects(result, /observer stopped/u)
  assert.equal(member.controller.signal.aborted, false)
  const signal = new AbortController().signal
  const messageId = await ctx.mbotRuntime.workerAction(agent, 'worker_message', { worker_id: member.id, text: 'creator-only-correction-445566' }, signal)
  assert.equal(typeof messageId, 'string')
  await assert.rejects(ctx.mbotRuntime.workerAction(agent, 'worker_message', { worker_id: 'foreign-child', text: 'bad route' }, signal), /this turn/u)
  release.resolve()
  await settle(ctx, agent)
  assert.equal(member.native.executionFault, false)
  assert.ok(!JSON.stringify(requests.filter(request => request.sessionId === agent.id)).includes('creator-only-correction-445566'))
  await assert.rejects(ctx.mbotRuntime.workerAction(agent, 'worker_message', { worker_id: member.id, text: 'too late' }, signal), /active Chief/u)
})

test('parent user stop joins a late native Worker data writer and preserves pending parent input', { timeout: 30000 }, async t => {
  const parentEntered = Promise.withResolvers(), writerEntered = Promise.withResolvers(), release = Promise.withResolvers()
  t.after(() => release.resolve())
  const steps = new Map()
  const { ctx, ws, agent } = await app(t, async (request, _n, ctx) => {
    const n = (steps.get(request.sessionId) ?? 0) + 1
    steps.set(request.sessionId, n)
    if (request.sessionId.startsWith('mbot-worker-')) return n === 1
      ? response('', { name: 'botctl', args: { action: 'boot', bot: 'coder', task_id: '001' } })
      : response('', { name: 'botctl', args: { action: 'task_result', task_id: '001', text: 'late Worker data call' } })
    if (n === 1) return response('', { name: 'botctl', args: { action: 'worker_spawn', bot: 'coder', task_id: '001' } })
    parentEntered.resolve()
    await delay(60000, undefined, { signal: request.signal })
    return response('unreachable')
  }, { workers: true, main: true })
  await workerTasks(ctx)
  await writeFile(join(ws, '.mbot/failures'), '2\n')
  const execute = ctx.mbot.execute.bind(ctx.mbot)
  ctx.mbot.execute = async (program, args, options) => {
    if (args[0] === 'task' && args[1] === 'result' && options?.permit) {
      writerEntered.resolve()
      await release.promise
      // A provider may finish a captured write after cancellation. Its owner
      // still joins this exact operation before closing the data capability.
      return execute(program, args, { ...options, signal: undefined })
    }
    return execute(program, args, options)
  }
  const base = git(ws, 'rev-parse', 'HEAD')
  agent.followup(message('start and stop the Worker'))
  await Promise.all([parentEntered.promise, writerEntered.promise])
  const member = membersOf(ctx, agent)[0]
  agent.inbox.splice('next-turn', 0, 0, [message('preserved parent followup')])
  let stopped = false
  const stop = ctx.mbotRuntime.stop(agent).then(value => { stopped = true; return value })
  await delay(50)
  assert.equal(stopped, false)
  assert.equal(git(ws, 'rev-parse', 'HEAD'), base)
  release.resolve()
  const result = await stop
  assert.equal(result.receipt.outcome, 'cancelled')
  assert.equal(await readFile(join(ws, '.mbot/failures'), 'utf8'), '2\n')
  assert.equal(member.done, true, member.error?.stack)
  assert.equal(member.result.stopReason, 'aborted')
  assert.equal(member.native.executionFault, false)
  assert.equal(ctx.agents.get(member.id), undefined)
  assert.equal(agent.inbox.nextTurn.length, 1)
  assert.equal(git(ws, 'rev-list', '--count', `${base}..HEAD`), '1')
  assert.match(await readFile(join(ws, 'tasks/001.md'), 'utf8'), /late Worker data call/u)
})

test('native Worker tool faults propagate to one failed parent audit without exposing other tasks', { timeout: 30000 }, async t => {
  const steps = new Map()
  const { ctx, ws, agent } = await app(t, (request, _n, ctx) => {
    const n = (steps.get(request.sessionId) ?? 0) + 1
    steps.set(request.sessionId, n)
    if (request.sessionId.startsWith('mbot-worker-')) return n === 1
      ? response('', { name: 'botctl', args: { action: 'boot', bot: 'coder', task_id: '001' } })
      : n === 2 ? response('', { name: 'botctl', args: { action: 'task_result', task_id: '002', text: 'forbidden cross-task data' } }) : response('failed Worker answered')
    return n === 1 ? response('', { name: 'botctl', args: { action: 'worker_spawn', bot: 'coder', task_id: '001' } })
      : n === 2 ? response('', { name: 'botctl', args: { action: 'worker_wait', worker_id: membersOf(ctx, ctx.agents.get(request.sessionId))[0].id } }) : response('parent cannot conceal child failure')
  }, { workers: true, main: true })
  await workerTasks(ctx, 2)
  const task = await readFile(join(ws, 'tasks/002.md'), 'utf8'), base = git(ws, 'rev-parse', 'HEAD')
  agent.followup(message('test Worker task restrictions'))
  await settle(ctx, agent)
  const member = membersOf(ctx, agent)[0]
  assert.equal(member.native.executionFault, true)
  assert.equal((await ctx.mbotRuntime.status(agent)).lastReceipt.outcome, 'failed')
  assert.equal(await readFile(join(ws, '.mbot/failures'), 'utf8'), '1\n')
  assert.equal(await readFile(join(ws, 'tasks/002.md'), 'utf8'), task)
  assert.equal(git(ws, 'rev-list', '--count', `${base}..HEAD`), '1')
})

test('one-call delegation approval grants only the assigned Worker data capability', { timeout: 30000 }, async t => {
  const approvals = [], steps = new Map()
  const { ctx, agent } = await app(t, (request, _n, ctx) => {
    const n = (steps.get(request.sessionId) ?? 0) + 1
    steps.set(request.sessionId, n)
    if (request.sessionId.startsWith('mbot-worker-')) return n === 1
      ? response('', { name: 'botctl', args: { action: 'boot', bot: 'coder', task_id: '001' } })
      : n === 2 ? response('', { name: 'botctl', args: { action: 'task_result', task_id: '001', text: 'explicitly delegated data' } }) : response('approved Worker complete')
    return n === 1 ? response('', { name: 'botctl', args: { action: 'worker_spawn', bot: 'coder', task_id: '001' } })
      : n === 2 ? response('', { name: 'botctl', args: { action: 'worker_wait', worker_id: membersOf(ctx, ctx.agents.get(request.sessionId))[0].id } }) : response('approved parent complete')
  }, { workers: true, main: true, policy: 'workspace-write', beforeRuntime: async ctx => {
    class Approval extends Service {
      constructor(ctx) { super(ctx, 'approval') }
      async request(input) { approvals.push(input); return 'allowed-once' }
    }
    await ctx.plugin(Approval)
  } })
  await workerTasks(ctx)
  agent.followup(message('delegate with approval'))
  await settle(ctx, agent)
  const member = membersOf(ctx, agent)[0]
  assert.equal(approvals.length, 1)
  assert.equal(approvals[0].toolName, 'botctl')
  assert.equal(ctx.sandboxPolicy.resolve({ session: agent.session }).mode, 'workspace-write')
  assert.equal(ctx.sandboxPolicy.resolve({ session: member.state.agent.session }).mode, 'workspace-write')
  assert.equal(member.native.executionFault, false)
  assert.equal((await ctx.mbotRuntime.status(agent)).lastReceipt.outcome, 'completed')
})

test('refused delegation never publishes a native Worker or issues a data permission', { timeout: 30000 }, async t => {
  let n = 0
  const { ctx, ws, agent, requests } = await app(t, () => ++n === 1
    ? response('', { name: 'botctl', args: { action: 'worker_spawn', bot: 'coder', task_id: '001' } }) : response('delegation denied'),
  { workers: true, main: true, policy: 'read-only' })
  await workerTasks(ctx)
  const task = await readFile(join(ws, 'tasks/001.md'), 'utf8')
  agent.followup(message('unapproved delegation'))
  await settle(ctx, agent)
  assert.equal(ctx.mbotRuntime.states.get(agent).current.workers, undefined)
  assert.equal(ctx.mbotRuntime.workerManager.members.size, 0)
  assert.equal(requests.some(request => request.sessionId.startsWith('mbot-worker-')), false)
  assert.equal(await readFile(join(ws, 'tasks/001.md'), 'utf8'), task)
  assert.equal((await ctx.mbotRuntime.status(agent)).lastReceipt.outcome, 'failed')
})

test('Worker boot refusal is a recorded execution fault and cannot write the assigned task', { timeout: 30000 }, async t => {
  const steps = new Map()
  const { ctx, ws, agent } = await app(t, (request, _n, ctx) => {
    const n = (steps.get(request.sessionId) ?? 0) + 1
    steps.set(request.sessionId, n)
    if (request.sessionId.startsWith('mbot-worker-')) return n === 1
      ? response('', { name: 'botctl', args: { action: 'task_result', task_id: '001', text: 'must boot before writing' } }) : response('no boot')
    return n === 1 ? response('', { name: 'botctl', args: { action: 'worker_spawn', bot: 'coder', task_id: '001' } })
      : n === 2 ? response('', { name: 'botctl', args: { action: 'worker_wait', worker_id: membersOf(ctx, ctx.agents.get(request.sessionId))[0].id } }) : response('parent records the refusal')
  }, { workers: true, main: true })
  await workerTasks(ctx)
  const task = await readFile(join(ws, 'tasks/001.md'), 'utf8')
  agent.followup(message('try to bypass boot'))
  await settle(ctx, agent)
  assert.equal(membersOf(ctx, agent)[0].native.executionFault, true)
  assert.equal(await readFile(join(ws, 'tasks/001.md'), 'utf8'), task)
  assert.equal((await ctx.mbotRuntime.status(agent)).lastReceipt.outcome, 'failed')
})

test('cancellation during native Worker publication seals rollback and revokes its data reservation', { timeout: 30000 }, async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  t.after(() => release.resolve())
  const { ctx, agent, requests } = await app(t, () => response('', { name: 'botctl', args: { action: 'worker_spawn', bot: 'coder', task_id: '001' } }),
    { workers: true, main: true })
  await workerTasks(ctx)
  ctx.on('agent/created', async ({ agent: child }) => {
    if (!child.id.startsWith('mbot-worker-')) return
    entered.resolve()
    await release.promise
  })
  agent.followup(message('cancel during publication'))
  await entered.promise
  let stopped = false
  const stop = ctx.mbotRuntime.stop(agent).then(value => { stopped = true; return value })
  await delay(50)
  assert.equal(stopped, false)
  release.resolve()
  const result = await stop
  const member = membersOf(ctx, agent)[0]
  assert.equal(member.done, true, member.error?.stack)
  assert.equal(member.native.started, false)
  assert.equal(member.native.executionFault, false)
  assert.equal(member.actor.closed, true)
  assert.equal(ctx.agents.get(member.id), undefined)
  assert.equal(requests.some(request => request.sessionId === member.id), false)
  const log = await ctx.sessionQuery.readSession(agent.id)
  assert.equal(result.receipt.outcome, 'cancelled', JSON.stringify({ startup: { name: member.startupError?.name, message: member.startupError?.message },
    tools: log.events.filter(event => event.type === 'tool/result').map(event => ({ error: event.data.error, message: event.data.message.content })) }))
})

test('an unreserved native Worker cannot attach to an active or retired Bot main Session', { timeout: 30000 }, async t => {
  const { ctx, ws, bot, agent } = await app(t, () => response('unused'), { workers: true, main: true })
  const create = () => ctx.agents.create({ sessionId: `orphan-worker-${++sequence}`, meta: {
    cwd: ws, origin: 'subagent', parentSession: agent.id, delegationDepth: 1,
  }, agentOptions: { provider: 'runtime-test', model: 'scripted' } })
  await assert.rejects(create(), /unbound managed Worker/u)
  await removalController(ctx, agent)
  await ctx.mbot.removeBot(bot.botId)
  await assert.rejects(create(), /unbound managed Worker/u)
})

test('explicit Worker stop closes only its activation and a replacement uses a fresh Session', { timeout: 30000 }, async t => {
  const parentEntered = Promise.withResolvers(), release = Promise.withResolvers(), steps = new Map(), entered = new Set()
  t.after(() => release.resolve())
  const { ctx, agent } = await app(t, async (request, _n, ctx) => {
    const n = (steps.get(request.sessionId) ?? 0) + 1
    steps.set(request.sessionId, n)
    if (request.sessionId.startsWith('mbot-worker-')) {
      if (n === 1) return response('', { name: 'botctl', args: { action: 'boot', bot: 'coder', task_id: '001' } })
      entered.add(request.sessionId)
      await delay(60000, undefined, { signal: request.signal })
      return response('unreachable')
    }
    if (n === 1) return response('', { name: 'botctl', args: { action: 'worker_spawn', bot: 'coder', task_id: '001' } })
    parentEntered.resolve()
    await release.promise
    return response('explicit stops are controlled by the Chief')
  }, { workers: true, main: true })
  await workerTasks(ctx)
  agent.followup(message('start, stop and replace the Worker'))
  await parentEntered.promise
  const first = membersOf(ctx, agent)[0], signal = new AbortController().signal
  while (!entered.has(first.id)) await delay(10)
  const stopped = await ctx.mbotRuntime.workerAction(agent, 'worker_stop', { worker_id: first.id }, signal)
  assert.equal(stopped.stopReason, 'aborted')
  assert.equal(ctx.mbotRuntime.states.get(agent).current.signal.aborted, false)
  assert.equal(first.actor.closed, true)
  await assert.rejects(ctx.mbotRuntime.workerAction(agent, 'worker_message', { worker_id: first.id, text: 'cannot wake the closed assignment' }, signal), /already ended/u)
  const replacement = await ctx.mbotRuntime.workerAction(agent, 'worker_spawn', { bot: 'coder', task_id: '001' }, signal)
  assert.notEqual(replacement.worker_id, first.id)
  while (!entered.has(replacement.worker_id)) await delay(10)
  await ctx.mbotRuntime.workerAction(agent, 'worker_stop', { worker_id: replacement.worker_id }, signal)
  release.resolve()
  await settle(ctx, agent)
  assert.equal((await ctx.mbotRuntime.status(agent)).lastReceipt.outcome, 'completed')
  assert.equal(ctx.mbotRuntime.workerManager.members.size, 0)
})

test('Worker token exhaustion preserves partial streamed output and fails the parent audit', { timeout: 30000 }, async t => {
  const steps = new Map()
  const { ctx, agent } = await app(t, (request, _n, ctx) => {
    const n = (steps.get(request.sessionId) ?? 0) + 1
    steps.set(request.sessionId, n)
    if (request.sessionId.startsWith('mbot-worker-')) {
      if (n === 1) return response('', { name: 'botctl', args: { action: 'boot', bot: 'coder', task_id: '001' } })
      return (function* () {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'partial Worker output' }
        yield { type: 'finish', reason: { kind: 'max-tokens' } }
      })()
    }
    return n === 1 ? response('', { name: 'botctl', args: { action: 'worker_spawn', bot: 'coder', task_id: '001' } })
      : n === 2 ? response('', { name: 'botctl', args: { action: 'worker_wait', worker_id: membersOf(ctx, ctx.agents.get(request.sessionId))[0].id } }) : response('partial work is not a successful task')
  }, { workers: true, main: true })
  await workerTasks(ctx)
  agent.followup(message('exhaust the Worker token budget'))
  await settle(ctx, agent)
  const member = membersOf(ctx, agent)[0]
  assert.equal(member.result.stopReason, 'max-tokens')
  assert.deepEqual(member.result.output, [{ type: 'text', text: 'partial Worker output' }])
  assert.equal(member.native.executionFault, true)
  assert.equal((await ctx.mbotRuntime.status(agent)).lastReceipt.outcome, 'failed')
})

test('malformed Worker tool JSON is audited as a native failure without breaking event observers', { timeout: 30000 }, async t => {
  const steps = new Map()
  const { ctx, agent } = await app(t, (request, _n, ctx) => {
    const n = (steps.get(request.sessionId) ?? 0) + 1
    steps.set(request.sessionId, n)
    if (request.sessionId.startsWith('mbot-worker-')) {
      if (n === 1) return (function* () {
        const block = { type: 'tool-call', id: `malformed-worker-${++sequence}`, name: 'botctl', arguments: '{broken' }
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'block-end', index: 0, block }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      })()
      return response('malformed call refused')
    }
    return n === 1 ? response('', { name: 'botctl', args: { action: 'worker_spawn', bot: 'coder', task_id: '001' } })
      : n === 2 ? response('', { name: 'botctl', args: { action: 'worker_wait', worker_id: membersOf(ctx, ctx.agents.get(request.sessionId))[0].id } }) : response('parent audit includes the native refusal')
  }, { workers: true, main: true })
  await workerTasks(ctx)
  agent.followup(message('send invalid Worker tool JSON'))
  await settle(ctx, agent)
  assert.equal(membersOf(ctx, agent)[0].done, true)
  assert.equal(membersOf(ctx, agent)[0].native.executionFault, true)
  assert.equal((await ctx.mbotRuntime.status(agent)).lastReceipt.outcome, 'failed')
})

test('a coder main Session retains foreground ownership when native Workers are enabled', { timeout: 30000 }, async t => {
  const { ctx, agent } = await app(t, request => {
    assert.match(JSON.stringify(request.messages), /managed main Session/u)
    assert.ok(!JSON.stringify(request.messages).includes('As a native Worker'))
    assert.ok(!JSON.stringify(request.tools).includes('worker_spawn'))
    return response('coder main Session completed')
  }, { workers: true, main: true, role: 'coder' })
  agent.followup(message('talk to the coder Bot directly'))
  await settle(ctx, agent)
  const record = ctx.mbotRuntime.states.get(agent).current
  assert.equal(ctx.mbotRuntime.worker(agent), false)
  assert.equal(record.lease.runtimeOwnership.mode, 'foreground-only')
  assert.equal((await ctx.mbotRuntime.status(agent)).lastReceipt.outcome, 'completed')
})

test('removal rejects a live turn, then revokes the mailbox and preserves native data and pending input', { timeout: 30000 }, async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  t.after(() => release.resolve())
  const { ctx, ws, bot, agent, requests, owner } = await app(t, async () => {
    entered.resolve(); await release.promise; return response('settled before retirement')
  }, { main: true })
  await removalController(ctx, agent)
  const mailbox = mainMailbox(ctx, agent)
  await mailbox.send({ requestId: 'retire-active', text: 'complete the current turn' })
  await entered.promise
  await assert.rejects(ctx.mbot.removeBot(bot.botId), /busy/u)
  assert.equal(ctx.mbotRuntime.states.get(agent).current.signal.aborted, false, 'Removal must not cancel active business execution')
  assert.equal(ctx.mbot.registry().retiredBots.length, 0)
  release.resolve()
  await settle(ctx, agent)
  const before = git(ws, 'rev-parse', 'HEAD')
  agent.inbox.splice('next-turn', 0, 0, [message('keep this queued input')])
  const removed = await ctx.mbot.removeBot(bot.botId)
  assert.deepEqual(removed.sessionIds, [agent.id])
  assert.equal(git(ws, 'rev-parse', 'HEAD'), before)
  assert.equal(git(ws, 'status', '--porcelain'), '')
  assert.equal((await ctx.mbotRuntime.status(agent)).state, 'retired')
  await assert.rejects(mailbox.send({ requestId: 'retire-after', text: 'must not run' }), /unavailable/u)
  agent.followup(message('old window must remain blocked'))
  await agent.whenIdle()
  assert.equal(requests.length, 1)
  assert.equal(agent.inbox.nextTurn.length, 2)
  assert.throws(() => ctx.mbot.workspace({ sessionId: agent.id }), /removed/u)
  assert.equal((await ctx.mbot.removeBot(bot.botId, { revision: 0 })).alreadyRemoved, true)
  await owner.dispose()
  await ctx.plugin(await replacementRuntime())
  assert.equal((await ctx.mbotRuntime.status(agent)).state, 'retired')
  const fresh = await ctx.mbot.importBot(ws)
  assert.notEqual(fresh.botId, bot.botId)
  await assert.rejects(ctx.mbotRuntime.attach(agent, { botId: fresh.botId }), /redirected/u)
  agent.followup(message('blocked after reload and reimport'))
  await agent.whenIdle()
  assert.equal(requests.length, 1)
  assert.equal(agent.inbox.nextTurn.length, 3)
})

test('a failed retirement save releases its temporary gate and the same mailbox remains usable', { timeout: 30000 }, async t => {
  const { ctx, bot, agent, requests } = await app(t, () => response('save failure recovered'), { main: true })
  await removalController(ctx, agent)
  const mailbox = mainMailbox(ctx, agent)
  const edit = ctx.configEditor.edit.bind(ctx.configEditor)
  let calls = 0
  ctx.configEditor.edit = async (...args) => {
    if (++calls === 2) {
      assert.equal((await ctx.mbotRuntime.status(agent)).state, 'removing')
      await assert.rejects(mailbox.send({ requestId: 'held', text: 'temporarily blocked' }), /unavailable/u)
      throw new Error('injected retirement save failure')
    }
    return edit(...args)
  }
  await assert.rejects(ctx.mbot.removeBot(bot.botId), /save failure/u)
  ctx.configEditor.edit = edit
  assert.equal((await ctx.mbotRuntime.status(agent)).state, 'idle')
  assert.equal(ctx.mbot.registry().retiredBots.length, 0)
  await mailbox.send({ requestId: 'after-save-failure', text: 'still an active Bot' })
  await settle(ctx, agent)
  assert.equal(requests.length, 1)
})

test('native input arriving during retirement is parked without model dispatch or an audit transaction', { timeout: 30000 }, async t => {
  const { ctx, ws, bot, agent, requests } = await app(t, () => response('must not run'), { main: true })
  await removalController(ctx, agent)
  const edit = ctx.configEditor.edit.bind(ctx.configEditor)
  let calls = 0
  ctx.configEditor.edit = async (...args) => {
    if (++calls === 2) {
      agent.followup(message('arrived from another native window during removal'))
      await agent.whenIdle()
      assert.equal(requests.length, 0)
    }
    return edit(...args)
  }
  const before = git(ws, 'rev-parse', 'HEAD')
  await ctx.mbot.removeBot(bot.botId)
  ctx.configEditor.edit = edit
  assert.equal((await ctx.mbotRuntime.status(agent)).state, 'retired')
  assert.equal(agent.inbox.nextTurn.length, 1)
  assert.equal(git(ws, 'rev-parse', 'HEAD'), before)
  assert.equal(await lstat(join(ws, '.mbot/runs/active-turn.json')).then(() => true, error => {
    assert.equal(error.code, 'ENOENT'); return false
  }), false)
})

test('bound removal refuses foreign writers or mismatched Session ownership and retires failed reservations', { timeout: 30000 }, async t => {
  const { ctx, bot, agent } = await app(t, () => response('must not run'), { main: true })
  let result = { error: Object.assign(new Error('foreign writer-held'), { code: 'session/writer-held' }) }
  await removalController(ctx, agent, async () => result)
  const before = ctx.mbot.registry()
  await assert.rejects(ctx.mbot.removeBot(bot.botId), /writer-held/u)
  assert.deepEqual(ctx.mbot.registry(), before)
  result = { agent: { id: agent.id, session: { header: { cwd: '/tmp/foreign-directory' } } } }
  await assert.rejects(ctx.mbot.removeBot(bot.botId), /ownership/u)
  assert.deepEqual(ctx.mbot.registry(), before)
  const { editor, entry } = ctx.mbot.configurationEntry()
  // A failed reservation retains its original ID; it never creates a replacement.
  // Convert a ready binding only within this fixture's already trusted initial state.
  const registration = ctx.mbot.bot({ botId: bot.botId })
  await editor.edit(entry, current => ({ ...current, registry: { ...current.registry,
    revision: current.registry.revision + 1, bots: [{ ...registration, mainSessionId: null,
      binding: { state: 'failed', pendingSessionId: agent.id, error: 'injected setup failure' } }] } }))
  result = { agent }
  const retired = await ctx.mbot.removeBot(bot.botId)
  assert.equal(retired.bot.binding.state, 'failed')
  assert.deepEqual(retired.sessionIds, [agent.id])
})

test('cold removal verifies native ownership without restoring missing Bot data and releases failed-save claims', { timeout: 30000 }, async t => {
  const { ctx, ws, bot, agent, handle, owner, requests } = await app(t, () => response('retain the original audit'), { main: true, persistence: true })
  agent.followup(message('one audited conversation'))
  await settle(ctx, agent)
  await handle.dispose()
  await owner.dispose()
  await ctx.plugin(runtime)
  const before = ctx.mbot.registry(), head = git(ws, 'rev-parse', 'HEAD')
  const log = await ctx.sessionQuery.readSession(agent.id)
  const writer = await ctx.sessionPersistence.open(agent.id, 'write')
  try {
    await assert.rejects(ctx.mbot.removeBot(bot.botId), /already owned|writer-held/u)
    assert.deepEqual(ctx.mbot.registry(), before)
  } finally { await writer.close() }
  const offline = `${ws}.offline`
  await rename(ws, offline)
  try {
    const edit = ctx.configEditor.edit.bind(ctx.configEditor)
    let calls = 0
    ctx.configEditor.edit = async (...args) => {
      if (++calls === 2) throw new Error('cold retirement save failed')
      return edit(...args)
    }
    await assert.rejects(ctx.mbot.removeBot(bot.botId), /save failed/u)
    ctx.configEditor.edit = edit
    assert.deepEqual(ctx.mbot.registry(), before)
    const released = await ctx.sessionPersistence.open(agent.id, 'write')
    await released.close()
    const retired = await ctx.mbot.removeBot(bot.name)
    assert.deepEqual(retired.sessionIds, [agent.id])
    assert.equal(ctx.agents.get(agent.id), undefined, 'Retirement must not create or resume an executable Agent')
    assert.deepEqual((await ctx.sessionQuery.readSession(agent.id)).events, log.events, 'Native history and checkpoint evidence must remain unchanged')
    assert.equal(git(offline, 'rev-parse', 'HEAD'), head)
    assert.equal(requests.length, 1)
    const passive = await ctx.agents.resume({ resumeSessionId: agent.id, agentOptions: { provider: 'runtime-test', model: 'scripted' } })
    assert.equal((await ctx.mbotRuntime.status(passive.agent)).state, 'retired')
    passive.agent.followup(message('must stay retired even with missing data'))
    await passive.agent.whenIdle()
    assert.equal(requests.length, 1)
  } finally { await rename(offline, ws) }
})

test('cold retirement refuses a foreign Session header and blocks activation of a missing reservation during save', { timeout: 30000 }, async t => {
  const { ctx, ws, agent, requests } = await app(t, () => response('must not execute'), { persistence: true })
  const otherPath = join(root, `cold removal identity ${++sequence}`)
  assert.equal((await ctx.mbot.execute('mbot', ['init'], { workspace: otherPath })).exitCode, 0)
  const other = await ctx.mbot.importBot(otherPath)
  const foreignId = `foreign-retirement-${++sequence}`
  const foreign = await ctx.sessionPersistence.create({ ...agent.session.header, id: foreignId, cwd: ws })
  await foreign.flush()
  await foreign.close()
  const entry = ctx.configEditor.entries()[0]
  await ctx.configEditor.edit(entry, current => ({ ...current, registry: { ...current.registry,
    revision: current.registry.revision + 1,
    bots: current.registry.bots.map(bot => bot.botId !== other.botId ? bot : { ...bot,
      binding: { state: 'failed', pendingSessionId: foreignId, error: 'foreign reserved Session' } }),
  } }))
  const before = ctx.mbot.registry()
  await assert.rejects(ctx.mbot.removeBot(other.botId), /ownership/u)
  assert.deepEqual(ctx.mbot.registry(), before)
  const claim = await ctx.sessionPersistence.open(foreignId, 'write')
  await claim.close()

  const absentPath = join(root, `absent removal identity ${++sequence}`)
  assert.equal((await ctx.mbot.execute('mbot', ['init'], { workspace: absentPath })).exitCode, 0)
  const absent = await ctx.mbot.importBot(absentPath), absentId = `absent-retirement-${++sequence}`
  await ctx.configEditor.edit(entry, current => ({ ...current, registry: { ...current.registry,
    revision: current.registry.revision + 1,
    bots: current.registry.bots.map(bot => bot.botId !== absent.botId ? bot : { ...bot,
      binding: { state: 'failed', pendingSessionId: absentId, error: 'missing reserved Session' } }),
  } }))
  const edit = ctx.configEditor.edit.bind(ctx.configEditor)
  let calls = 0
  ctx.configEditor.edit = async (...args) => {
    if (++calls === 2) await assert.rejects(ctx.agents.create({ sessionId: absentId, meta: { cwd: absentPath },
      agentOptions: { provider: 'runtime-test', model: 'scripted' } }), /removal is in progress/u)
    return edit(...args)
  }
  try { assert.deepEqual((await ctx.mbot.removeBot(absent.botId)).sessionIds, [absentId]) }
  finally { ctx.configEditor.edit = edit }
  assert.equal(ctx.agents.get(absentId), undefined)
  assert.equal(requests.length, 0)
})

const privateRoute = { visibility: 'owner-private', adapterId: 'test-tg', ownerId: 'verified-owner', conversationKey: 'private-chat', replyRoute: 'chat:owner' }
const mainMailbox = (ctx, agent, changes = {}) => ctx.mbotRuntime.ownerMailbox(agent, { ...privateRoute, ...changes })

async function outboxFixture(ctx, agent, send = async () => ({ id: 'local-provider-receipt' })) {
  const externalDirectory = join(root, `outbox-im-${++sequence}`)
  const external = new CapturedInboundStore(externalDirectory)
  const evidence = await external.capture(normalizeTelegramExternal({ update_id: 1, message: { message_id: 12,
    date: 1800000000, from: { id: 11, is_bot: false }, chat: { id: 11, type: 'private' }, text: 'fixture input' } },
  { botId: 'fixture-im', fingerprint: 'a'.repeat(64), identity: { id: '90000' } }))
  await external.accept(evidence)
  const input = { channel: 'telegram', accountId: evidence.botId, fingerprint: evidence.fingerprint, route: evidence.reply }
  const transport = runtime.capturedReplyTransport({ replyChecked: (account, route, text, options) =>
    external.reply('telegram', account, options.expectedFingerprint, route, text, send, options.signal) }, input)
  const mailbox = mainMailbox(ctx, agent, { replyRoute: transport.target.replyRoute })
  const outbox = ctx.mbotRuntime.replyOutbox(mailbox, transport)
  return { mailbox, outbox, transport, input, externalDirectory }
}

const outboxAck = receipt => ({ replyId: receipt.replyId, replyHash: receipt.replyHash, targetHash: receipt.targetHash,
  attemptId: receipt.attemptId, receipt: receipt.receipt })

let outboxImPackagePromise
function outboxImPackage() {
  return outboxImPackagePromise ??= (async () => {
    const resultPath = process.env.MBOT_IM_PATCH_RESULT ?? '/tmp/mbot-im-repair-eb9e-final-artifact/result.json'
    let imResult
    try { imResult = JSON.parse(await readFile(resultPath, 'utf8')) }
    catch (error) {
      if (process.env.MBOT_IM_PATCH_RESULT || error.code !== 'ENOENT') throw error
      const { buildImPatch } = await import('../ops/build-im-patch.mjs')
      const buildRoot = await mkdtemp('/tmp/mbot-outbox-im-build-')
      imResult = await buildImPatch({ output: join(buildRoot, 'artifact'), upstream: process.env.MBOT_IM_UPSTREAM_TGZ,
        dependencies: process.env.MBOT_IM_BUILD_DEPS })
    }
    const manifest = JSON.parse(await readFile(new URL('../patches/dsh-im-mbot-v1/manifest.json', import.meta.url), 'utf8'))
    assert.equal(createHash('sha256').update(await readFile(imResult.artifact)).digest('hex'), imResult.sha256)
    assert.equal(imResult.sha256, '6719550048e1e53a1b43875d69b8e84a543ac484a3bdec430397b41de76c8336')
    const imPackage = await mkdtemp('/tmp/mbot-outbox-im-package-')
    execFileSync('tar', ['-xzf', imResult.artifact, '-C', imPackage, '--strip-components=1'])
    for (const [path, proof] of Object.entries(manifest.addedFiles)) {
      assert.equal(createHash('sha256').update(await readFile(join(imPackage, path))).digest('hex'), proof.sha256)
    }
    assert.equal(createHash('sha256').update(await readFile(join(imPackage, 'lib/index.js'))).digest('hex'), manifest.hostBundleSha256)
    await symlink(join(imResult.source, 'node_modules'), join(imPackage, 'node_modules'), 'dir')
    return { imResult, imPackage }
  })()
}

test('outbox actual maintained Telegram Controller and API use the verified fixed captured route', { timeout: 30000 }, async t => {
  const { imPackage } = await outboxImPackage()
  const module = path => import(pathToFileURL(join(imPackage, path)).href)
  const { TelegramController } = await module('src/channels/telegram/telegram-controller.mjs')
  const { TelegramRuntime } = await module('src/channels/telegram/telegram-runtime.mjs')
  const { TelegramConfigStore, deriveTelegramBotIdentity } = await module('src/channels/telegram/config-store.mjs')
  const { TelegramStateStore } = await module('src/channels/telegram/state-store.mjs')
  const { CapturedInboundStore: InstalledStore } = await module('src/channels/shared/external-consumer.mjs')
  const directory = await mkdtemp('/tmp/mbot-outbox-telegram-'), requests = []
  const config = await new TelegramConfigStore(join(directory, 'config.json')).load()
  const account = deriveTelegramBotIdentity('90000')
  await config.save({ ...account, platformId: '90000', name: 'fixture', username: 'mbot_fixture', consumerMode: 'external-consumer' })
  const state = await new TelegramStateStore(join(directory, 'state.json')).load()
  let evidence, issued = false
  const update = { update_id: 41, message: { message_id: 12, date: 1800000000, from: { id: 11, is_bot: false },
    chat: { id: 11, type: 'private' }, text: 'original local platform input' } }
  const httpResponse = result => new Response(JSON.stringify({ ok: true, result }), { headers: { 'content-type': 'application/json' } })
  const fetchImpl = async (url, options) => {
    const method = new URL(url).pathname.split('/').at(-1), body = JSON.parse(options.body)
    requests.push({ method, body })
    if (method === 'getMe') return httpResponse({ id: 90000, is_bot: true, username: 'mbot_fixture' })
    if (method === 'getWebhookInfo') return httpResponse({ url: '' })
    if (method === 'getUpdates') {
      if (!issued) { issued = true; return httpResponse([update]) }
      return new Promise((resolve, reject) => {
        const abort = () => reject(options.signal.reason)
        options.signal.addEventListener('abort', abort, { once: true }); if (options.signal.aborted) abort()
      })
    }
    if (method === 'sendMessage') return httpResponse({ message_id: 99, from: { id: 90000, is_bot: true },
      chat: { id: Number(body.chat_id) }, reply_to_message: { message_id: body.reply_parameters.message_id } })
    throw new Error('Unexpected local Telegram API method')
  }
  const logger = { error() {}, warn() {}, info() {}, debug() {} }
  const controller = new TelegramController({ configStore: config, logger,
    credentials: { resolve: async () => ({ value: '90000:FIXTURE_ONLY_NEVER_A_REAL_TOKEN' }), set: async () => {}, unset: async () => {} },
    createRuntime: async options => new TelegramRuntime({ ...options, state, logger,
      harness: { ensureRunning() { throw new Error('No standalone Agent') } }, externalStore: new InstalledStore(join(directory, 'external')),
      createHttpTransport: () => ({ fetchImpl, FormDataImpl: FormData, destroy: async () => {} }) }) })
  t.after(() => controller.close()); await controller.initialize()
  const description = await controller.describeDeliveryAccount(account.botId)
  assert.equal(description.replyVerification, 'captured-route-v1')
  const dispose = await controller.consumeInbound(account.botId, { expectedFingerprint: description.account.fingerprint,
    onEvent: async event => { evidence = event; return { accepted: true } } })
  t.after(dispose)
  const deadline = Date.now() + 5000
  while (!evidence || state.cursor() !== 42) { if (Date.now() > deadline) throw new Error('Local IM capture timed out'); await delay(5) }
  const f = await app(t, () => response('Git verified reply through actual Telegram API'), { main: true })
  const transport = runtime.capturedReplyTransport(controller, { channel: 'telegram', accountId: account.botId,
    fingerprint: description.account.fingerprint, route: evidence.reply })
  const mailbox = mainMailbox(f.ctx, f.agent, { ownerId: evidence.actor.id, replyRoute: transport.target.replyRoute })
  const outbox = f.ctx.mbotRuntime.replyOutbox(mailbox, transport)
  await mailbox.send({ requestId: evidence.eventId, text: evidence.text }); await settle(f.ctx, f.agent)
  await outbox.enqueue(evidence.eventId); const delivered = await outbox.deliver(evidence.eventId)
  assert.equal(delivered.phase, 'delivered'); assert.equal(delivered.receipt.messageId, '99')
  await outbox.ack(evidence.eventId, outboxAck(delivered)); await outbox.deliver(evidence.eventId)
  const sends = requests.filter(request => request.method === 'sendMessage')
  assert.equal(sends.length, 1); assert.equal(sends[0].body.chat_id, '11')
  assert.deepEqual(sends[0].body.reply_parameters, { message_id: 12, allow_sending_without_reply: false })
  assert.equal(sends[0].body.text, 'Git verified reply through actual Telegram API')
  assert.equal(f.requests.length, 1)
  t.diagnostic('Maintained TelegramController/TelegramApi with local transport; no real account or external message')
})

test('outbox never enrolls or sends an ended native turn before Git and journal settlement', { timeout: 30000 }, async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers(); t.after(() => release.resolve())
  const f = await app(t, (_options, _count, ctx) => {
    const lease = ctx.mbotRuntime.dataLease(ctx.agents.list()[0]), finish = lease.finish.bind(lease)
    lease.finish = async outcome => { entered.resolve(); await release.promise; return finish(outcome) }
    return response('outbox waits for real audit')
  }, { main: true })
  let sends = 0
  const { mailbox, outbox } = await outboxFixture(f.ctx, f.agent, async () => { sends++; return { id: 'provider-1' } })
  await mailbox.send({ requestId: 'pending-git', text: 'immutable request' }); await entered.promise
  const native = await mailbox.receipt('pending-git')
  assert.equal(native.delivery, 'ended'); assert.equal(native.confirmation, 'confirmed'); assert.equal(native.result.final, false)
  await assert.rejects(outbox.enqueue('pending-git'), { code: 'MBOT_REPLY_UNVERIFIED' })
  await assert.rejects(outbox.deliver('pending-git'), /Enqueue/)
  assert.equal(await outbox.inspect('pending-git'), undefined); assert.equal(sends, 0)
  release.resolve(); await settle(f.ctx, f.agent)
  const pending = await outbox.enqueue('pending-git'); assert.equal(pending.phase, 'pending'); assert.equal(sends, 0)
  const delivered = await outbox.deliver('pending-git'); assert.equal(delivered.phase, 'delivered'); assert.equal(sends, 1)
  const acked = await outbox.ack('pending-git', outboxAck(delivered)); assert.equal(acked.phase, 'acked')
  assert.deepEqual(await outbox.ack('pending-git', outboxAck(delivered)), acked)
  assert.equal((await outbox.deliver('pending-git')).phase, 'acked'); assert.equal(sends, 1)
})

test('outbox preserves unknown delivery and retry uses the captured SDK attempt without raw resend', { timeout: 30000 }, async t => {
  const f = await app(t, () => response('uncertain external reply'), { main: true })
  let sends = 0
  const { mailbox, outbox, transport } = await outboxFixture(f.ctx, f.agent, async () => { sends++; throw new Error('local transport lost response after accepting') })
  await mailbox.send({ requestId: 'unknown', text: 'same original request' }); await settle(f.ctx, f.agent)
  await outbox.enqueue('unknown')
  const first = await outbox.deliver('unknown'); assert.equal(first.phase, 'uncertain'); assert.equal(first.attempts, 1)
  await assert.rejects(outbox.ack('unknown', { ...outboxAck(first), receipt: { messageId: 'invented' } }), /unconfirmed/)
  const second = await outbox.deliver('unknown'); assert.equal(second.phase, 'uncertain'); assert.equal(second.attempts, 2); assert.equal(sends, 1)
  assert.equal(second.replyId, first.replyId); assert.equal(second.targetHash, first.targetHash)
  assert.equal((await mailbox.send({ requestId: 'unknown', text: 'same original request' })).messageId, (await mailbox.receipt('unknown')).messageId)
  await f.owner.dispose(); await f.ctx.plugin(runtime); await f.ctx.mbotRuntime.attach(f.agent, { botId: f.bot.botId })
  const coldMailbox = mainMailbox(f.ctx, f.agent, { replyRoute: transport.target.replyRoute })
  const cold = f.ctx.mbotRuntime.replyOutbox(coldMailbox, transport)
  assert.equal((await cold.inspect('unknown')).phase, 'uncertain'); await cold.deliver('unknown')
  assert.equal(sends, 1); assert.equal(f.requests.length, 1)
})

test('outbox rejects fake capabilities wrong ack targets and loss of reachable Git proof', { timeout: 30000 }, async t => {
  const f = await app(t, () => response('fixed target reply'), { main: true })
  const base = git(f.ws, 'rev-parse', 'HEAD'); let sends = 0
  const { mailbox, outbox, transport, input } = await outboxFixture(f.ctx, f.agent, async () => { sends++; return { id: 'fixed-receipt' } })
  assert.throws(() => f.ctx.mbotRuntime.replyOutbox({ ...mailbox }, transport), /capability/)
  assert.throws(() => f.ctx.mbotRuntime.replyOutbox(mailbox, { target: transport.target }), /trusted captured/)
  const redirected = runtime.capturedReplyTransport({ replyChecked: async () => { throw new Error('never') } }, { ...input, route: { ...input.route, actorId: 'other' } })
  assert.throws(() => f.ctx.mbotRuntime.replyOutbox(mailbox, redirected), /differ/)
  await mailbox.send({ requestId: 'fixed', text: 'original' }); await settle(f.ctx, f.agent)
  await outbox.enqueue('fixed'); const delivered = await outbox.deliver('fixed')
  await assert.rejects(outbox.ack('fixed', { ...outboxAck(delivered), targetHash: 'f'.repeat(64) }), /different/)
  await assert.rejects(outbox.ack('fixed', { ...outboxAck(delivered), receipt: { messageId: 'other' } }), /different/)
  const head = git(f.ws, 'rev-parse', 'HEAD')
  git(f.ws, 'update-ref', 'HEAD', base)
  try {
    const status = await outbox.inspect('fixed'); assert.equal(status.phase, 'delivered'); assert.equal(status.verified, false)
    assert.equal(status.text, undefined)
    await assert.rejects(outbox.deliver('fixed'), { code: 'MBOT_REPLY_UNVERIFIED' })
    await assert.rejects(outbox.ack('fixed', outboxAck(delivered)), { code: 'MBOT_REPLY_UNVERIFIED' })
  } finally { git(f.ws, 'update-ref', 'HEAD', head) }
  assert.equal((await outbox.ack('fixed', outboxAck(delivered))).phase, 'acked'); assert.equal(sends, 1)
})

test('outbox Host shutdown drains the actual adapter operation before handoff', { timeout: 30000 }, async t => {
  const f = await app(t, () => response('drain external operation'), { main: true })
  const entered = Promise.withResolvers(), release = Promise.withResolvers(); t.after(() => release.resolve())
  const { mailbox, outbox } = await outboxFixture(f.ctx, f.agent, async () => { entered.resolve(); await release.promise; return { id: 'drained-provider' } })
  await mailbox.send({ requestId: 'drain', text: 'original' }); await settle(f.ctx, f.agent); await outbox.enqueue('drain')
  const controller = new AbortController(), delivering = outbox.deliver('drain', { signal: controller.signal })
  await entered.promise; controller.abort(new Error('caller disconnected'))
  let closed = false; const closing = f.owner.dispose().then(() => { closed = true })
  await delay(25); assert.equal(closed, false)
  release.resolve(); assert.equal((await delivering).phase, 'delivered'); await closing; assert.equal(closed, true)
})

test('outbox rejects crashes before and after Git commit until public Runtime recovery settles them', { timeout: 60000 }, async t => {
  for (const crash of ['before-commit', 'after-commit']) {
    let sends = 0
    const f = await failedRuntime(t, { crash, prepare: async fixture => {
      fixture.box = await outboxFixture(fixture.ctx, fixture.agent, async () => { sends++; return { id: 'recovered-receipt' } })
    }, mailbox: fixture => fixture.box.mailbox })
    assert.equal((await f.mailbox.receipt('runtime-recover-request')).result.final, false)
    assert.equal(git(f.ws, 'rev-parse', 'HEAD') === f.journal.baseHead, crash === 'before-commit')
    await assert.rejects(f.box.outbox.enqueue('runtime-recover-request'), { code: 'MBOT_REPLY_UNVERIFIED' })
    assert.equal(sends, 0)
    await recoverNativeTurn(f.ctx, { botId: f.bot.botId })
    await f.box.outbox.enqueue('runtime-recover-request')
    assert.equal((await f.box.outbox.deliver('runtime-recover-request')).phase, 'delivered')
    assert.equal(sends, 1); assert.equal(f.requests.length, 1)
    assert.equal(git(f.ws, 'rev-list', '--count', `${f.journal.baseHead}..HEAD`), '1')
  }
})

test('outbox actual Host SIGKILL and new process preserve native proof target uncertainty and ack', { timeout: 120000 }, async t => {
  const { imResult, imPackage } = await outboxImPackage()
  const proofs = []
  for (const mode of ['before-sdk', 'during-sdk', 'after-sdk', 'after-delivery', 'ack-intent']) {
    const storage = join(root, `outbox-restart-native-${++sequence}`)
    const f = await app(t, () => response(`Native reply for ${mode}`), { main: true, persistence: true, sessionRoot: storage })
    const box = await outboxFixture(f.ctx, f.agent)
    const requestId = `crash-${mode}`
    await box.mailbox.send({ requestId, text: `Original request ${mode}` }); await settle(f.ctx, f.agent)
    const pending = await box.outbox.enqueue(requestId)
    const nativeLog = await f.ctx.sessionQuery.readSession(f.agent.id)
    const nativeHash = contextHash(nativeLog.events)
    const baseline = git(f.ws, 'rev-parse', 'HEAD')
    const configPath = join(root, `outbox-restart-${++sequence}.json`)
    const config = { workspace: f.ws, registry: f.ctx.mbot.registry(), sessionId: f.agent.id, storage,
      ownerBinding: privateRoute, target: box.input, externalDirectory: box.externalDirectory, requestId,
      imPackage, sendsPath: join(root, `outbox-sends-${sequence}.jsonl`), ackPath: join(root, `outbox-ack-${sequence}.json`),
      sourcePrefixCount: nativeLog.events.length,
      ...(process.env.MBOT_OUTBOX_PACKAGE_ROOT ? { packageRoot: process.env.MBOT_OUTBOX_PACKAGE_ROOT } : {}) }
    await writeFile(configPath, JSON.stringify(config), { mode: 0o600 })
    await f.owner.dispose(); await f.ctx.sessions.flush(f.agent.session); await f.handle.dispose()
    function start(mode) {
      const child = spawn(process.execPath, [...(mode === 'ack-intent' ? ['--import', fileURLToPath(new URL('./outbox-crash-preload.mjs', import.meta.url))] : []),
        fileURLToPath(new URL('./outbox-restart-host.mjs', import.meta.url)), mode, configPath], { stdio: ['pipe', 'pipe', 'pipe'] })
      let buffer = '', stderr = ''; const events = new Map(), waits = new Map()
      const exited = new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', (code, signal) => {
        const value = { code, signal }
        if (signal) for (const waiter of waits.values()) waiter.reject(new Error(`Outbox Host exited ${signal}: ${stderr}`))
        if (code && !signal) { const error = new Error(`Outbox Host failed: ${stderr}`); for (const waiter of waits.values()) waiter.reject(error); reject(error) }
        else resolve(value)
      }) }); exited.catch(() => {})
      child.stderr.on('data', bytes => { stderr += bytes })
      child.stdout.on('data', bytes => { buffer += bytes; let end
        while ((end = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, end); buffer = buffer.slice(end + 1)
          if (!line.startsWith('{"stage":')) continue
          const value = JSON.parse(line); events.set(value.stage, value); waits.get(value.stage)?.resolve(value)
        }
      })
      const timer = setTimeout(() => child.kill('SIGKILL'), 15000); child.once('exit', () => clearTimeout(timer))
      t.after(() => { clearTimeout(timer); if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') })
      return { child, exited, stage: name => { if (events.has(name)) return Promise.resolve(events.get(name)); const waiter = Promise.withResolvers(); waits.set(name, waiter); return waiter.promise } }
    }
    const old = start(mode), restored = await old.stage('RESTORED')
    assert.equal(restored.outbox.replyId, pending.replyId); assert.equal(restored.outbox.phase, 'pending'); assert.equal(restored.modelCalls, 0)
    assert.equal(restored.sourcePrefixHash, nativeHash)
    const boundary = { 'before-sdk': 'CLAIMED_BEFORE_SDK', 'during-sdk': 'EXTERNAL_ACCEPTED', 'after-sdk': 'SDK_RECEIPT_DURABLE', 'after-delivery': 'DELIVERY', 'ack-intent': 'DELIVERY' }[mode]
    await old.stage(boundary)
    if (mode !== 'ack-intent') old.child.kill('SIGKILL')
    assert.equal((await old.exited).signal, 'SIGKILL')
    await assert.rejects(readFile(`/proc/${old.child.pid}/stat`), { code: 'ENOENT' })
    const cold = start('recover'), restarted = await cold.stage('RESTORED')
    assert.notEqual(restarted.pid, old.child.pid); assert.equal(restarted.sessionId, f.agent.id); assert.equal(restarted.modelCalls, 0)
    assert.equal(restarted.sourcePrefixHash, nativeHash); assert.equal(restarted.outbox.targetHash, pending.targetHash)
    const delivery = await cold.stage('DELIVERY')
    const expected = mode === 'during-sdk' ? 'uncertain' : mode === 'ack-intent' ? 'acked' : 'delivered'
    assert.equal(delivery.outbox.phase, expected); assert.equal(delivery.outbox.replyId, pending.replyId)
    if (expected === 'delivered') assert.equal((await cold.stage('ACKED')).outbox.phase, 'acked')
    assert.equal((await cold.exited).code, 0)
    const inspection = start('inspect'), final = await inspection.stage('RESTORED'); assert.equal((await inspection.exited).code, 0)
    assert.equal(final.outbox.phase, expected === 'uncertain' ? 'uncertain' : 'acked'); assert.equal(final.outbox.verified, true)
    assert.equal(final.modelCalls, 0); assert.equal(final.sourcePrefixHash, nativeHash)
    const sends = (await readFile(config.sendsPath, 'utf8')).trim().split('\n').map(JSON.parse)
    assert.equal(sends.length, 1); assert.deepEqual(sends[0].route, box.input.route)
    assert.equal(git(f.ws, 'rev-parse', 'HEAD'), baseline); assert.equal(git(f.ws, 'status', '--porcelain'), '')
    proofs.push({ mode, oldPid: old.child.pid, newPid: restarted.pid, oldExited: true, nativeHash,
      replyId: pending.replyId, targetHash: pending.targetHash, physicalLocalSends: 1, finalPhase: final.outbox.phase, replayModelCalls: 0 })
  }
  t.diagnostic(JSON.stringify({ mode: process.env.MBOT_OUTBOX_PACKAGE_ROOT ? 'tarball' : 'source', imArtifactSha256: imResult.sha256,
    externalMessagesSent: false, localTransportOnly: true, proofs }))
})

async function failedRuntime(t, options = {}) {
  const fixture = await (options.domain ? domainNativeFixture : app)(t, options.script ?? (() => response('recover this native answer')), { ...options.fixture, main: true })
  await removalController(fixture.ctx, fixture.agent)
  await options.prepare?.(fixture)
  const spawn = fixture.ctx.subprocess.spawn.bind(fixture.ctx.subprocess)
  const shim = join(root, `runtime-recovery-shim-${++sequence}`)
  await mkdir(shim)
  if (options.crash === 'settlement') {
    const preload = join(shim, 'crash-settlement.mjs')
    await writeFile(preload, `import fs from 'node:fs'\nimport { syncBuiltinESMExports } from 'node:module'\nconst orig = fs.rmSync\nfs.rmSync = (target, ...rest) => {\n  if (String(target).endsWith('/active-turn.json') && fs.existsSync(target)) process.kill(process.pid, 'SIGKILL')\n  return orig(target, ...rest)\n}\nsyncBuiltinESMExports()\n`)
    await writeFile(join(shim, 'node'), `#!/bin/sh\ncase "$1" in */bin/mbot-turn) exec '${process.execPath.replaceAll("'", "'\\''")}' --import '${preload.replaceAll("'", "'\\''")}' "$@" ;; esac\nexec '${process.execPath.replaceAll("'", "'\\''")}' "$@"\n`, { mode: 0o700 })
  } else {
    const script = options.crash === 'before-commit'
      ? '#!/bin/sh\nfor arg do if [ "$arg" = commit ]; then kill -KILL "$PPID"; exit 143; fi; done\nexec /usr/bin/git "$@"\n'
      : options.crash
      ? '#!/bin/sh\ncrash=0\nfor arg do [ "$arg" != commit ] || crash=1; done\n/usr/bin/git "$@" || exit $?\nif [ "$crash" = 1 ]; then kill -KILL "$PPID"; exit 143; fi\n'
      : '#!/bin/sh\nfor arg do\n  if [ "$arg" = commit ]; then exit 1; fi\ndone\nexec /usr/bin/git "$@"\n'
    await writeFile(join(shim, 'git'), script)
    await chmod(join(shim, 'git'), 0o700)
  }
  fixture.ctx.subprocess.spawn = spec => spec.argv[0].endsWith('/bin/mbot-turn')
    ? spawn({ ...spec, env: { ...spec.env, PATH: `${shim}:${spec.env.PATH}` } }) : spawn(spec)
  const mailbox = options.mailbox ? options.mailbox(fixture) : options.domain ? fixture.mailbox() : mainMailbox(fixture.ctx, fixture.agent)
  await mailbox.send({ requestId: 'runtime-recover-request', text: options.text ?? 'audit interrupted' })
  await fixture.agent.whenIdle()
  await assert.rejects(fixture.ctx.mbotRuntime.settled(fixture.agent))
  fixture.ctx.subprocess.spawn = spawn
  const journal = JSON.parse(await readFile(join(fixture.ws, '.mbot/runs/active-turn.json'), 'utf8'))
  return { ...fixture, journal, mailbox }
}

function workerRecoveryScript({ fault = false } = {}) {
  const steps = new Map()
  return (request, _n, ctx) => {
    const n = (steps.get(request.sessionId) ?? 0) + 1
    steps.set(request.sessionId, n)
    if (request.sessionId.startsWith('mbot-worker-')) return n === 1
      ? response('', { name: 'botctl', args: { action: 'boot', bot: 'coder', task_id: '001' } })
      : n === 2 ? response('', { name: 'botctl', args: { action: 'task_result', task_id: fault ? '002' : '001', text: 'recoverable native Worker result' } }) : response('Worker complete before audit')
    return n === 1 ? response('', { name: 'botctl', args: { action: 'worker_spawn', bot: 'coder', task_id: '001' } })
      : n === 2 ? response('', { name: 'botctl', args: { action: 'worker_wait', worker_id: membersOf(ctx, ctx.agents.get(request.sessionId))[0].id } }) : response('parent Worker audit answer')
  }
}

test('Worker recovery verifies native child history and settles a failed parent commit once', { timeout: 30000 }, async t => {
  const { ctx, ws, bot, agent, journal, mailbox, requests } = await failedRuntime(t, { fixture: { workers: true, persistence: true },
    script: workerRecoveryScript(), prepare: fixture => workerTasks(fixture.ctx) })
  const count = requests.length, base = git(ws, 'rev-parse', 'HEAD')
  assert.equal(journal.schemaVersion, 1)
  const recovered = await recoverNativeTurn(ctx, { botId: bot.botId })
  assert.equal(recovered.success, true)
  assert.equal(recovered.outcome, 'completed')
  assert.equal(git(ws, 'rev-list', '--count', `${base}..HEAD`), '1')
  assert.equal(requests.length, count, 'Native closers must not invoke a Worker model')
  assert.equal(ctx.agents.get(journal.actors[0].sessionId), undefined)
  const receipt = await mailbox.receipt('runtime-recover-request')
  assert.equal(receipt.result.final, true)
  assert.equal(receipt.result.reply.text, 'parent Worker audit answer')
  assert.equal((await recoverNativeTurn(ctx, { botId: bot.botId })).needed, false)
  assert.equal(await accessPaused(ws), true)
})

async function accessPaused(ws) { return lstat(join(ws, '.mbot/PAUSED')).then(() => true, () => false) }

test('Worker recovery refuses a competing native child writer and preserves its original journal', { timeout: 30000 }, async t => {
  const { ctx, ws, bot, journal } = await failedRuntime(t, { fixture: { workers: true, persistence: true },
    script: workerRecoveryScript(), prepare: fixture => workerTasks(fixture.ctx) })
  const before = await readFile(join(ws, '.mbot/runs/active-turn.json'), 'utf8')
  const writer = await ctx.sessionPersistence.open(journal.actors[0].sessionId, 'write')
  try {
    await assert.rejects(recoverNativeTurn(ctx, { botId: bot.botId }), /writer|owned|claim|locked/iu)
    assert.equal(await readFile(join(ws, '.mbot/runs/active-turn.json'), 'utf8'), before)
    assert.equal(ctx.mbotRuntime.recoveries.size, 0)
  } finally { await writer.close() }
  assert.equal((await recoverNativeTurn(ctx, { botId: bot.botId })).success, true)
})

for (const crash of ['commit', 'settlement']) {
  test(`Worker recovery settles the existing parent audit once after SIGKILL at ${crash}`, { timeout: 30000 }, async t => {
    const { ctx, ws, bot, journal, mailbox, requests } = await failedRuntime(t, { crash, fixture: { workers: true, persistence: true },
      script: workerRecoveryScript(), prepare: fixture => workerTasks(fixture.ctx) })
    const committed = git(ws, 'rev-parse', 'HEAD'), count = requests.length
    assert.equal((await mailbox.receipt('runtime-recover-request')).result.final, false)
    const recovered = await recoverNativeTurn(ctx, { botId: bot.botId })
    assert.equal(recovered.alreadyCommitted, true)
    assert.equal(recovered.runId, journal.runId)
    assert.equal(git(ws, 'rev-parse', 'HEAD'), committed)
    assert.equal((await mailbox.receipt('runtime-recover-request')).result.final, true)
    assert.equal((await recoverNativeTurn(ctx, { botId: bot.botId })).needed, false)
    assert.equal(requests.length, count)
  })
}

test('Worker recovery rejects changed private child events before restoring Git data', { timeout: 30000 }, async t => {
  const { ctx, ws, bot, journal } = await failedRuntime(t, { fixture: { workers: true, persistence: true },
    script: workerRecoveryScript(), prepare: fixture => workerTasks(fixture.ctx) })
  const file = join(journal.scratch, `actor-${journal.actors[0].actorId}.events.jsonl`)
  const original = await readFile(file, 'utf8'), base = git(ws, 'rev-parse', 'HEAD')
  const rows = original.trim().split('\n').map(line => JSON.parse(line))
  rows[0].type = 'plugin:tampered-worker'
  await writeFile(file, rows.map(row => JSON.stringify(row)+'\n').join(''))
  await assert.rejects(recoverNativeTurn(ctx, { botId: bot.botId }), /Private Worker events contradict/u)
  assert.equal(git(ws, 'rev-parse', 'HEAD'), base)
  assert.equal(ctx.mbotRuntime.recoveries.size, 0)
  await writeFile(file, original)
  assert.equal((await recoverNativeTurn(ctx, { botId: bot.botId })).success, true)
})

test('Worker recovery refuses a live process holding a derived Actor token', { timeout: 30000 }, async t => {
  const { ctx, ws, bot, journal } = await failedRuntime(t, { fixture: { workers: true, persistence: true },
    script: workerRecoveryScript(), prepare: fixture => workerTasks(fixture.ctx) })
  const child = spawn(process.execPath, ['-e', 'process.stdout.write("ready"); setInterval(() => {}, 1000)'], { env: { ...process.env, DSH_MBOT_PERMIT_TOKEN: journal.actors[0].token }, stdio: ['ignore', 'pipe', 'ignore'] })
  const exit = new Promise(resolve => child.once('close', resolve))
  t.after(async () => { child.kill('SIGKILL'); await exit })
  await new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('error', reject) })
  const base = git(ws, 'rev-parse', 'HEAD')
  await assert.rejects(recoverNativeTurn(ctx, { botId: bot.botId }), /permit-bearing process/u)
  assert.equal(git(ws, 'rev-parse', 'HEAD'), base)
  child.kill('SIGKILL')
  await exit
  assert.equal((await recoverNativeTurn(ctx, { botId: bot.botId })).success, true)
})

test('Worker v3 receipt repair confirms child failure without repeating the committed audit', { timeout: 30000 }, async t => {
  const script = workerRecoveryScript({ fault: true })
  const { ctx, ws, bot, agent } = await app(t, script, { workers: true, main: true, persistence: true })
  await workerTasks(ctx, 2)
  await removalController(ctx, agent)
  const mailbox = mainMailbox(ctx, agent)
  const flush = ctx.sessions.flush.bind(ctx.sessions)
  let failed = false
  ctx.sessions.flush = async session => {
    const state = ctx.mbotRuntime.states.get(agent)
    if (!failed && session === agent.session && state?.lastReceipt?.phase === 'rejected') { failed = true; throw new Error('Worker receipt flush failed') }
    return flush(session)
  }
  await mailbox.send({ requestId: 'worker-flush', text: 'complete Worker work' })
  await agent.whenIdle()
  await assert.rejects(ctx.mbotRuntime.settled(agent), /receipt flush failed/u)
  const committed = git(ws, 'rev-parse', 'HEAD')
  ctx.sessions.flush = flush
  assert.equal((await recoverNativeTurn(ctx, { botId: bot.botId })).receiptRepaired, true)
  assert.equal(git(ws, 'rev-parse', 'HEAD'), committed)
  const receipt = await mailbox.receipt('worker-flush')
  assert.equal(receipt.result.final, true)
  assert.equal(receipt.result.status, 'failed')
})

test('a different Runtime module recovers the original Worker audit and preserves the main Session', { timeout: 30000 }, async t => {
  const { ctx, ws, bot, agent, owner, requests } = await failedRuntime(t, { fixture: { workers: true, persistence: true },
    script: workerRecoveryScript(), prepare: fixture => workerTasks(fixture.ctx) })
  const original = agent.id, count = requests.length, base = git(ws, 'rev-parse', 'HEAD')
  await owner.dispose()
  await ctx.plugin(await replacementRuntime(), { workers: true })
  assert.equal(ctx.agents.get(original), agent)
  assert.equal((await recoverNativeTurn(ctx, { botId: bot.botId })).success, true)
  assert.equal(requests.length, count)
  assert.equal(git(ws, 'rev-list', '--count', `${base}..HEAD`), '1')
  assert.equal((await ctx.mbotRuntime.status(agent)).state, 'idle')
})

test('Runtime module handoff waits for the owning Worker data writer and its parent audit', { timeout: 30000 }, async t => {
  const entered = Promise.withResolvers(), cancelled = Promise.withResolvers(), release = Promise.withResolvers()
  t.after(() => release.resolve())
  const { ctx, ws, agent, owner } = await app(t, workerRecoveryScript(), { workers: true, main: true, persistence: true })
  await workerTasks(ctx)
  const execute = ctx.mbot.execute.bind(ctx.mbot)
  ctx.mbot.execute = async (program, args, options) => {
    if (args[0] === 'task' && args[1] === 'result' && options?.permit) {
      entered.resolve()
      await new Promise(resolve => options.signal.aborted ? resolve() : options.signal.addEventListener('abort', resolve, { once: true }))
      cancelled.resolve()
      await release.promise
      return execute(program, args, { ...options, signal: undefined })
    }
    return execute(program, args, options)
  }
  const base = git(ws, 'rev-parse', 'HEAD')
  agent.followup(message('replace Runtime while Worker writes'))
  await entered.promise
  const member = membersOf(ctx, agent)[0], old = ctx.mbotRuntime
  agent.inbox.splice('next-turn', 0, 0, [message('preserve this pending turn')])
  const replacement = await replacementRuntime()
  const disposing = owner.dispose()
  await cancelled.promise
  let activated = false
  const next = ctx.plugin(replacement, { workers: true })
  const starting = Promise.resolve(next).then(() => { activated = true })
  await delay(30)
  assert.equal(activated, false)
  assert.equal(git(ws, 'rev-parse', 'HEAD'), base)
  release.resolve()
  await disposing
  await starting
  assert.notEqual(ctx.mbotRuntime, old)
  assert.equal(ctx.agents.get(agent.id), agent)
  assert.equal(ctx.agents.get(member.id), undefined)
  assert.equal(member.actor.closed, true)
  assert.equal(member.done, true, member.error?.stack)
  assert.equal(agent.inbox.nextTurn.length, 1)
  assert.equal(git(ws, 'rev-list', '--count', `${base}..HEAD`), '1')
  assert.equal((await ctx.mbotRuntime.status(agent)).lastReceipt.phase, 'rejected')
})

test('a native Worker released before sealing cannot be cold-resumed by a creator correction', { timeout: 30000 }, async t => {
  const modelEntered = Promise.withResolvers(), releaseModel = Promise.withResolvers(), sealEntered = Promise.withResolvers(), releaseSeal = Promise.withResolvers()
  t.after(() => { releaseModel.resolve(); releaseSeal.resolve() })
  const script = workerRecoveryScript()
  const { ctx, agent, requests } = await app(t, async (request, n, ctx) => {
    if (request.sessionId.startsWith('mbot-worker-') && requestsForWorker(ctx, request.sessionId)) {
      modelEntered.resolve(); await releaseModel.promise
    }
    return script(request, n, ctx)
  }, { workers: true, main: true, persistence: true })
  function requestsForWorker(ctx, id) { return ctx.mbotRuntime.workerManager.members.get(id)?.state.booted === true }
  await workerTasks(ctx)
  agent.followup(message('correct a Worker at its release boundary'))
  await modelEntered.promise
  const member = membersOf(ctx, agent)[0], seal = member.actor.sealNative.bind(member.actor)
  member.actor.sealNative = async input => { sealEntered.resolve(); await releaseSeal.promise; return seal(input) }
  releaseModel.resolve()
  await sealEntered.promise
  assert.equal(ctx.agents.get(member.id), undefined)
  assert.equal(member.done, false)
  const before = requests.length
  await assert.rejects(ctx.mbotRuntime.workerAction(agent, 'worker_message', { worker_id: member.id, text: 'late creator correction' }, new AbortController().signal), /already ended/u)
  assert.equal(requests.length, before)
  releaseSeal.resolve()
  await settle(ctx, agent)
  assert.equal(member.done, true)
  assert.equal((await ctx.mbotRuntime.status(agent)).lastReceipt.outcome, 'completed')
})

test('replacing the fresh provider preserves an owned Worker and new admissions use the replacement', { timeout: 30000 }, async t => {
  const parentEntered = Promise.withResolvers(), release = Promise.withResolvers(), children = new Set(), steps = new Map()
  t.after(() => release.resolve())
  const { ctx, agent, workerProvider } = await app(t, async (request, _n, ctx) => {
    const n = (steps.get(request.sessionId) ?? 0) + 1
    steps.set(request.sessionId, n)
    if (request.sessionId.startsWith('mbot-worker-')) {
      const task = ctx.mbotRuntime.workerManager.members.get(request.sessionId).actor.identity.taskId
      if (n === 1) return response('', { name: 'botctl', args: { action: 'boot', bot: 'coder', task_id: task } })
      children.add(request.sessionId)
      await release.promise
      return response(`provider Worker ${task} finished`)
    }
    if (n === 1) return response('', { name: 'botctl', args: { action: 'worker_spawn', bot: 'coder', task_id: '001' } })
    parentEntered.resolve()
    await release.promise
    return response('both provider generations joined')
  }, { workers: true, main: true, persistence: true })
  await workerTasks(ctx, 2)
  agent.followup(message('replace the Worker provider'))
  await parentEntered.promise
  const first = membersOf(ctx, agent)[0], old = ctx.subagents.getProvider('spawn')
  while (!children.has(first.id)) await delay(10)
  await workerProvider.dispose()
  assert.equal(ctx.subagents.getProvider('spawn'), undefined)
  assert.equal(first.controller.signal.aborted, false, 'Native provider removal does not dispose accepted activations')
  await ctx.plugin(SpawnProvider)
  assert.notEqual(ctx.subagents.getProvider('spawn'), old)
  const second = await ctx.mbotRuntime.workerAction(agent, 'worker_spawn', { bot: 'coder', task_id: '002' }, new AbortController().signal)
  while (!children.has(second.worker_id)) await delay(10)
  release.resolve()
  await settle(ctx, agent)
  assert.equal(first.done, true)
  assert.equal(ctx.agents.get(second.worker_id), undefined)
  assert.equal((await ctx.mbotRuntime.status(agent)).lastReceipt.outcome, 'completed')
})

test('failed Worker recovery retries derived inputs and rejects edits to its recovery ledger', { timeout: 30000 }, async t => {
  const { ctx, ws, bot, journal } = await failedRuntime(t, { fixture: { workers: true, persistence: true },
    script: workerRecoveryScript(), prepare: fixture => workerTasks(fixture.ctx) })
  const shim = await mkdtemp(join(root, 'worker-recovery-commit.'))
  await writeFile(join(shim, 'git'), '#!/bin/sh\nfor arg do\n  if [ "$arg" = commit ]; then exit 1; fi\ndone\nexec /usr/bin/git "$@"\n')
  await chmod(join(shim, 'git'), 0o700)
  const spawn = ctx.subprocess.spawn.bind(ctx.subprocess), base = git(ws, 'rev-parse', 'HEAD')
  ctx.subprocess.spawn = spec => spec.argv[0].endsWith('/bin/mbot') && spec.argv.at(-1) === 'recover'
    ? spawn({ ...spec, env: { ...spec.env, PATH: `${shim}:${spec.env.PATH}` } }) : spawn(spec)
  await assert.rejects(recoverNativeTurn(ctx, { botId: bot.botId }), /commit failed/u)
  ctx.subprocess.spawn = spawn
  assert.equal(git(ws, 'rev-parse', 'HEAD'), base)
  const file = join(journal.scratch, 'runtime-recovery.ledger.json'), original = await readFile(file, 'utf8')
  const changed = JSON.parse(original)
  changed.actors[0].native.usage.total_tokens++
  await writeFile(file, JSON.stringify(changed))
  await assert.rejects(recoverNativeTurn(ctx, { botId: bot.botId }), /Derived Worker recovery ledger changed/u)
  assert.equal(git(ws, 'rev-parse', 'HEAD'), base)
  await writeFile(file, original)
  assert.equal((await recoverNativeTurn(ctx, { botId: bot.botId })).success, true)
  assert.equal(git(ws, 'rev-list', '--count', `${base}..HEAD`), '1')
})

test('in-process Worker audit readers preserve Chinese context in native and Git proofs', { timeout: 30000 }, async t => {
  const { ctx, ws, bot, agent } = await app(t, workerRecoveryScript(), { workers: true, main: true, persistence: true })
  await workerTasks(ctx)
  const mailbox = mainMailbox(ctx, agent)
  await mailbox.send({ requestId: 'worker-utf8', text: 'audit the Chinese Worker context' })
  await settle(ctx, agent)
  const log = await ctx.sessionQuery.readSession(agent.id), index = new MessageIndex()
  for (const event of log.events) index.apply(event, log.inheritedEventCount)
  const record = [...index.requests.values()].find(item => item.message.source.mbot?.requestId === 'worker-utf8')
  const turn = index.turns.get(record.turn)
  const events = log.events.filter(event => event.seq >= turn.startSeq && event.seq <= turn.endSeq && contextAuditEvent(event))
  const workers = await ctx.mbotRuntime.workerLogs(events), current = ctx.mbotRuntime.states.get(agent).current
  const input = { workspace: ws, botId: bot.botId, sessionId: agent.id, record, turn, events, workers,
    confirmation: 'confirmed', result: current.result, header: { botId: bot.botId, sessionId: agent.id, turn: current.turn,
      writerScope: 'agent-runtime', messages: current.messages } }
  assert.ok(JSON.stringify(input).includes('工作区协议'))
  const receipt = await proveTurnReceipt(input)
  assert.equal(receipt.final, true)
  await runtimeRecoveryData({ mode: 'audit-input', input })
})

test('native Worker repair proves an assistant tool request interrupted before its dispatch', { timeout: 30000 }, async t => {
  const { ctx, agent } = await app(t, workerRecoveryScript(), { workers: true, main: true, persistence: true })
  await workerTasks(ctx)
  agent.followup(message('capture the native Worker tool request boundary'))
  await settle(ctx, agent)
  const member = membersOf(ctx, agent)[0], log = await ctx.sessionQuery.readSession(member.id)
  const request = log.events.find(event => event.type === 'assistant/message' && event.data.message.content.some(block => block.type === 'tool-call'))
  const prefix = log.events.filter(event => event.seq <= request.seq)
  const repaired = [...prefix, ...interruptedTurnClosers(prefix)]
  const actor = { ...member.actor.identity, snapshotHash: createHash('sha256').update(JSON.stringify(member.actor.snapshot)).digest('hex') }
  const input = { quiescent: true, startupFailed: false, session: log.session, inheritedEventCount: 0,
    initialMessageId: member.initialMessageId, parentSessionId: actor.parentSessionId, runId: actor.runId, result: workerCompletion(repaired) }
  const proof = workerProof(actor, member.actor.snapshot, repaired, input, { workerTools: ['botctl'] })
  assert.equal(proof.executionFault, true)
  assert.equal(proof.stopReason, 'aborted')
  const wrong = structuredClone(repaired)
  wrong.find(event => event.type === 'tool/result').data.error.code = 'TOOL_OUTCOME_UNKNOWN'
  assert.throws(() => workerProof(actor, member.actor.snapshot, wrong, input, { workerTools: ['botctl'] }), /no matching dispatch/u)
})

test('native task Workers are enabled by default and clean Chief turns can finish without delegation', { timeout: 30000 }, async t => {
  const { ctx, agent } = await app(t, request => {
    assert.ok(JSON.stringify(request.tools).includes('worker_spawn'))
    return response('default Worker contract is available')
  }, { workers: true, main: true, persistence: true, defaultWorkers: true })
  agent.followup(message('inspect the default Worker capability'))
  await settle(ctx, agent)
  assert.equal(ctx.mbotRuntime.workersEnabled, true)
  assert.equal(ctx.mbotRuntime.states.get(agent).current.lease.runtimeOwnership.schemaVersion, 2)
  const log = await ctx.sessionQuery.readSession(agent.id)
  assert.equal((await ctx.mbotRuntime.status(agent)).lastReceipt.outcome, 'completed', JSON.stringify(log.events.filter(event => event.type === 'turn/end').map(event => event.data.reason)))
})

test('Runtime recovery joins the native owner, commits the saved answer once and preserves PAUSED and pending work', { timeout: 30000 }, async t => {
  const { ctx, ws, bot, agent, requests, journal, mailbox } = await failedRuntime(t)
  const base = git(ws, 'rev-parse', 'HEAD')
  const input = message('pending work must not execute during recovery')
  agent.inbox.splice('next-turn', 0, 0, [input])
  const recovered = await recoverNativeTurn(ctx, { botId: bot.botId })
  assert.equal(recovered.needed, true)
  assert.equal(recovered.alreadyCommitted, false)
  assert.equal(recovered.success, true)
  assert.equal(recovered.runId, journal.runId)
  assert.equal(git(ws, 'rev-list', '--count', `${base}..HEAD`), '1')
  assert.equal(await readFile(join(ws, '.mbot/failures'), 'utf8'), '0\n')
  assert.ok(await lstat(join(ws, '.mbot/PAUSED')))
  assert.equal(agent.inbox.nextTurn[0].id, input.id)
  assert.equal(requests.length, 1)
  const receipt = await mailbox.receipt('runtime-recover-request')
  assert.equal(receipt.result.final, true)
  assert.equal(receipt.result.reply.text, 'recover this native answer')
  assert.equal((await ctx.mbotRuntime.status(agent)).lastReceipt.head, recovered.head)
  assert.equal((await recoverNativeTurn(ctx, { botId: bot.botId })).needed, false)
  assert.equal(git(ws, 'rev-list', '--count', `${base}..HEAD`), '1')
  assert.equal((await ctx.mbot.execute('mbot', ['resume'], { botId: bot.botId })).exitCode, 0)
  agent.followup(message('resume after review'))
  await settle(ctx, agent)
  assert.equal(requests.length, 3)
})

test('Runtime recovery rejects altered native completion and releases the gate without changing its journal', { timeout: 30000 }, async t => {
  const { ctx, ws, bot, agent, journal, requests } = await failedRuntime(t)
  const finishFile = join(journal.scratch, 'finish.json')
  const original = await readFile(finishFile, 'utf8')
  const finish = JSON.parse(original)
  await writeFile(finishFile, JSON.stringify({ ...finish, text: 'forged native answer' }))
  const before = await readFile(join(ws, '.mbot/runs/active-turn.json'), 'utf8')
  await assert.rejects(recoverNativeTurn(ctx, { botId: bot.botId }), /completion contradicts/u)
  assert.equal(await readFile(join(ws, '.mbot/runs/active-turn.json'), 'utf8'), before)
  assert.equal(ctx.mbotRuntime.recoveries.size, 0)
  assert.equal(requests.length, 1)
  await writeFile(finishFile, original)
  assert.equal((await recoverNativeTurn(ctx, { botId: bot.botId })).success, true)
})

test('Runtime recovery after reload uses the persisted foreground contract and holds native input before its proof flush', { timeout: 30000 }, async t => {
  const { ctx, ws, bot, agent, journal, requests, owner } = await failedRuntime(t)
  assert.equal(journal.runtimeOwnership.mode, 'foreground-only')
  await owner.dispose()
  await ctx.plugin(runtime)
  const flush = ctx.sessions.flush.bind(ctx.sessions)
  let injected = false
  ctx.sessions.flush = async session => {
    if (!injected && ctx.mbotRuntime.recoveries.has(bot.botId)) {
      injected = true
      assert.equal((await ctx.mbotRuntime.status(agent)).state, 'recovering')
      agent.followup(message('another window during recovery'))
      await agent.whenIdle()
      assert.equal(requests.length, 1)
    }
    return flush(session)
  }
  const recovered = await recoverNativeTurn(ctx, { botId: bot.botId })
  ctx.sessions.flush = flush
  assert.equal(recovered.success, true)
  assert.equal(agent.inbox.nextTurn.length, 1)
  assert.equal(ctx.mbotRuntime.recoveries.size, 0)
  assert.equal((await mainMailbox(ctx, agent).receipt('runtime-recover-request')).result.final, true)
  assert.ok(await lstat(join(ws, '.mbot/PAUSED')))
})

test('Runtime recovery of a retired Bot preserves its old gate and allows later data import', { timeout: 30000 }, async t => {
  const { ctx, ws, bot, agent, journal, requests } = await failedRuntime(t)
  await ctx.mbot.removeBot(bot.botId)
  const recovered = await recoverNativeTurn(ctx, { botId: bot.botId })
  assert.equal(recovered.runId, journal.runId)
  assert.equal((await ctx.mbotRuntime.status(agent)).state, 'retired')
  assert.equal(requests.length, 1)
  const imported = await ctx.mbot.importBot(ws)
  assert.notEqual(imported.botId, bot.botId)
  await assert.rejects(ctx.mbotRuntime.attach(agent, { botId: imported.botId }), /redirected/u)
})

test('Runtime recovery repairs a failed native receipt without repeating its Git commit, even after a blocked wake', { timeout: 30000 }, async t => {
  let modelEntered = false
  const { ctx, ws, bot, agent, requests } = await app(t, () => { modelEntered = true; return response('committed before a flush failure') }, { main: true })
  await removalController(ctx, agent)
  const flush = ctx.sessions.flush.bind(ctx.sessions)
  let failed = false
  ctx.sessions.flush = async session => {
    if (modelEntered && !failed) { failed = true; throw new Error('injected native receipt failure') }
    return flush(session)
  }
  const mailbox = mainMailbox(ctx, agent)
  await mailbox.send({ requestId: 'repair-native-receipt', text: 'commit but fail native flush' })
  await agent.whenIdle()
  await assert.rejects(ctx.mbotRuntime.settled(agent))
  const committed = git(ws, 'rev-parse', 'HEAD')
  const queued = message('blocked later wake')
  agent.followup(queued)
  await agent.whenIdle()
  assert.equal(requests.length, 1)
  ctx.sessions.flush = flush
  const repaired = await recoverNativeTurn(ctx, { botId: bot.botId })
  assert.equal(repaired.receiptRepaired, true)
  assert.equal(git(ws, 'rev-parse', 'HEAD'), committed)
  assert.equal(agent.inbox.nextTurn[0].id, queued.id)
  assert.equal((await ctx.mbotRuntime.status(agent)).state, 'idle')
  assert.equal((await mailbox.receipt('repair-native-receipt')).result.final, true)
  assert.equal((await recoverNativeTurn(ctx, { botId: bot.botId })).needed, false)
})

test('Runtime recovery can retry a flush failure after its own successful Git settlement', { timeout: 30000 }, async t => {
  const { ctx, ws, bot, agent, mailbox } = await failedRuntime(t)
  const base = git(ws, 'rev-parse', 'HEAD')
  const flush = ctx.sessions.flush.bind(ctx.sessions)
  let failed = false
  ctx.sessions.flush = async session => {
    if (!failed && ctx.mbotRuntime.recoveries.has(bot.botId) && ctx.mbotRuntime.states.get(agent).lastReceipt.head) {
      failed = true
      throw new Error('injected post-recovery flush failure')
    }
    return flush(session)
  }
  await assert.rejects(recoverNativeTurn(ctx, { botId: bot.botId }), /awaits native receipt/u)
  ctx.sessions.flush = flush
  assert.equal(git(ws, 'rev-list', '--count', `${base}..HEAD`), '1')
  assert.equal((await ctx.mbotRuntime.status(agent)).state, 'failed')
  assert.equal((await recoverNativeTurn(ctx, { botId: bot.botId })).receiptRepaired, true)
  assert.equal(git(ws, 'rev-list', '--count', `${base}..HEAD`), '1')
  assert.equal((await mailbox.receipt('runtime-recover-request')).result.final, true)
})

for (const crash of ['commit', 'settlement']) {
  test(`Runtime recovery settles the original Git commit once after SIGKILL at ${crash}`, { timeout: 30000 }, async t => {
    const { ctx, ws, bot, journal, mailbox, requests } = await failedRuntime(t, { crash })
    const committed = git(ws, 'rev-parse', 'HEAD')
    assert.equal((await mailbox.receipt('runtime-recover-request')).result.final, false)
    const recovered = await recoverNativeTurn(ctx, { botId: bot.botId })
    assert.equal(recovered.alreadyCommitted, true)
    assert.equal(recovered.runId, journal.runId)
    assert.equal(recovered.success, true)
    assert.equal(git(ws, 'rev-parse', 'HEAD'), committed)
    assert.equal((await mailbox.receipt('runtime-recover-request')).result.final, true)
    assert.equal((await recoverNativeTurn(ctx, { botId: bot.botId })).needed, false)
    assert.equal(git(ws, 'rev-parse', 'HEAD'), committed)
    assert.equal(requests.length, 1)
  })
}

test('Runtime recovery supports a legacy header only with its captured live owner and does not fabricate reply proof', { timeout: 30000 }, async t => {
  const { ctx, ws, bot, journal, mailbox } = await failedRuntime(t, { prepare: async ({ ctx }) => (await historicalJournalBridge(t)).install(ctx) })
  const headerFile = join(journal.scratch, 'header.json')
  const header = JSON.parse(await readFile(headerFile, 'utf8'))
  delete header.messages
  delete header.runtimeOwnership
  delete journal.runtimeOwnership
  await writeFile(headerFile, JSON.stringify(header))
  await writeFile(join(journal.scratch, 'ledger.json'), JSON.stringify(journal))
  await writeFile(join(ws, '.mbot/runs/active-turn.json'), JSON.stringify(journal))
  const result = await recoverNativeTurn(ctx, { botId: bot.botId })
  assert.equal(result.success, true)
  const meta = JSON.parse(await readFile(join(ws, result.meta), 'utf8'))
  assert.equal(meta.runtime.recovered, true)
  assert.equal(meta.runtime.reply, undefined)
  const receipt = await mailbox.receipt('runtime-recover-request')
  assert.equal(receipt.result.final, false)
  assert.equal(receipt.result.reply, undefined)
})

test('Runtime recovery rejects unsupported cold ownership contracts and native writer-held before touching data', { timeout: 30000 }, async t => {
  const { ctx, ws, bot, journal, agent, owner } = await failedRuntime(t)
  const resolve = ctx.sessionController.resolveAgent.bind(ctx.sessionController)
  ctx.sessionController.resolveAgent = async () => ({ error: Object.assign(new Error('other Host owns the native writer'), { code: 'session/writer-held' }) })
  const before = await readFile(join(ws, '.mbot/runs/active-turn.json'), 'utf8')
  await assert.rejects(recoverNativeTurn(ctx, { botId: bot.botId }), /other Host/u)
  assert.equal(await readFile(join(ws, '.mbot/runs/active-turn.json'), 'utf8'), before)
  assert.equal(ctx.mbotRuntime.recoveries.size, 0)
  ctx.sessionController.resolveAgent = resolve
  await owner.dispose()
  // This cold-loss fixture retains native events but intentionally loses the
  // process-local handoff. Warm ESM replacement is covered separately.
  runtimeCells.get(agent).handoff = undefined
  await ctx.plugin(runtime)
  const headerFile = join(journal.scratch, 'header.json')
  const header = JSON.parse(await readFile(headerFile, 'utf8'))
  const bad = { ...journal, runtimeOwnership: { ...journal.runtimeOwnership, workerDepth: 1 } }
  await writeFile(headerFile, JSON.stringify({ ...header, runtimeOwnership: bad.runtimeOwnership }))
  await writeFile(join(journal.scratch, 'ledger.json'), JSON.stringify(bad))
  await writeFile(join(ws, '.mbot/runs/active-turn.json'), JSON.stringify(bad))
  const changed = await readFile(join(ws, '.mbot/runs/active-turn.json'), 'utf8')
  await assert.rejects(recoverNativeTurn(ctx, { botId: bot.botId }), /Unsupported Runtime writer ownership/u)
  assert.equal(await readFile(join(ws, '.mbot/runs/active-turn.json'), 'utf8'), changed)
  assert.equal((await ctx.mbotRuntime.status(agent)).state, 'idle')
})

test('Runtime recovery refuses a still live permit-bearing subprocess', { timeout: 30000 }, async t => {
  const { ctx, ws, bot, journal } = await failedRuntime(t)
  const child = spawn(process.execPath, ['-e', 'process.stdout.write("ready"); setInterval(() => {}, 1000)'], {
    env: { ...process.env, DSH_MBOT_PERMIT_TOKEN: journal.token }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  const ended = new Promise(resolve => child.once('exit', resolve))
  t.after(async () => { child.kill(); await ended })
  await new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('error', reject) })
  const before = git(ws, 'rev-parse', 'HEAD')
  await assert.rejects(recoverNativeTurn(ctx, { botId: bot.botId }), /permit-bearing process/u)
  assert.equal(git(ws, 'rev-parse', 'HEAD'), before)
  assert.ok(await lstat(join(ws, '.mbot/runs/active-turn.json')))
  child.kill()
  await ended
  assert.equal((await recoverNativeTurn(ctx, { botId: bot.botId })).success, true)
})

test('proc recovery evidence rejects a real unreadable live writer and retries only its exact exit', { timeout: 30000 }, async t => {
  const { ctx, ws, bot, journal } = await failedRuntime(t, { fixture: { persistence: true } })
  const writer = await unreadableWriter(t)
  const before = await recoveryScene(ws), evidence = []
  await assert.rejects(recoverNativeTurn(ctx, { botId: bot.botId }, { timeoutMs: 100, onRefusal: value => {
    assert.deepEqual(value.observed, { pid: writer.pid, start: writer.start, bootId: writer.bootId })
    evidence.push(value.directory)
  } }), /Cannot inspect possible writer/u)
  assert.deepEqual(await recoveryScene(ws), before)
  assert.equal((await processIdentity(writer.pid)).start, writer.start)
  const result = await recoverNativeTurn(ctx, { botId: bot.botId }, { onRefusal: async value => {
    assert.equal(value.observed.pid, writer.pid)
    evidence.push(value.directory)
    await writer.exit()
  } })
  assert.equal(result.success, true)
  assert.equal(result.runId, journal.runId)
  assert.equal(git(ws, 'rev-list', '--count', `${before.head}..HEAD`), '1')
  for (const directory of evidence) {
    const records = (await readFile(join(directory, 'evidence.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse)
    assert.deepEqual(records[0].before, records[0].refused)
    assert.equal(records[0].observed.start, writer.start)
    assert.equal(records[0].observed.bootId, writer.bootId)
  }
  const records = (await readFile(join(evidence.at(-1), 'evidence.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse)
  assert.equal(records.find(record => record.phase === 'process').current.state, 'absent')
  assert.deepEqual(records.find(record => record.phase === 'exit-verified').after, before)
  assert.equal(records.at(-1).phase, 'retry-public-api')
  t.diagnostic(JSON.stringify({ evidence, pid: writer.pid, start: writer.start, bootId: writer.bootId, commits: 1 }))
})

test('proc recovery evidence permits the exact kernel zombie without requiring its parent to reap', { timeout: 30000 }, async t => {
  const { ctx, ws, bot } = await failedRuntime(t)
  const writer = await unreadableWriter(t, 'zombie')
  let directory
  const result = await recoverNativeTurn(ctx, { botId: bot.botId }, { onRefusal: async value => {
    assert.equal(value.observed.pid, writer.pid)
    directory = value.directory
    await writer.exit()
    assert.deepEqual(await processIdentity(writer.pid), { pid: writer.pid, start: writer.start, bootId: writer.bootId, state: 'Z' })
  } })
  assert.equal(result.success, true)
  assert.equal((await processIdentity(writer.pid)).state, 'Z')
  await writer.reap()
  assert.equal((await processIdentity(writer.pid)).state, 'absent')
  assert.equal((await recoverNativeTurn(ctx, { botId: bot.botId })).needed, false)
  t.diagnostic(JSON.stringify({ evidence: directory, pid: writer.pid, start: writer.start, bootId: writer.bootId, head: git(ws, 'rev-parse', 'HEAD') }))
})

test('proc recovery evidence refuses changed dirty untracked ignored journal and Git binding bytes after a real writer exit', { timeout: 60000 }, async t => {
  for (const path of ['MEMORY.md', 'human-untracked', '.mbot/proc-canary', '.mbot/runs/active-turn.json', '.git/HEAD', 'private-journal-contract']) await t.test(path, async t => {
    const { ctx, ws, bot, journal } = await failedRuntime(t)
    const file = path === 'private-journal-contract' ? join(journal.scratch, 'journal-contract.json') : join(ws, path), existed = await readFile(file).catch(error => { if (error.code === 'ENOENT') return null; throw error })
    if (!['.mbot/runs/active-turn.json', '.git/HEAD', 'private-journal-contract'].includes(path)) await writeFile(file, 'already dirty A\n')
    const original = await readFile(file), before = await recoveryScene(ws), status = git(ws, 'status', '--porcelain')
    const writer = await unreadableWriter(t)
    const recover = ctx.mbot.recoverTurn.bind(ctx.mbot)
    let calls = 0, directory
    ctx.mbot.recoverTurn = options => { calls++; return recover(options) }
    await assert.rejects(recoverNativeTurn(ctx, { botId: bot.botId }, { onRefusal: async value => {
      assert.equal(value.observed.pid, writer.pid)
      directory = value.directory
      if (path === '.git/HEAD') {
        git(ws, 'update-ref', 'refs/heads/proc-ref', before.head)
        await writeFile(file, 'ref: refs/heads/proc-ref\n')
        assert.equal(git(ws, 'rev-parse', 'HEAD'), before.head, 'The HEAD commit alone does not prove unchanged Git binding')
      } else await writeFile(file, ['.mbot/runs/active-turn.json', 'private-journal-contract'].includes(path) ? Buffer.concat([original, Buffer.from('\n')]) : 'already dirty B\n')
      assert.equal(git(ws, 'status', '--porcelain'), status, 'Porcelain is insufficient evidence for these byte changes')
      await writer.exit()
    } }), /Data changed while awaiting the exact PID/u)
    assert.equal(calls, 1, 'The public API must not be retried against changed data')
    assert.equal(git(ws, 'rev-parse', 'HEAD'), before.head)
    if (existed === null) await rm(file)
    else await writeFile(file, existed)
    if (path === '.git/HEAD') git(ws, 'update-ref', '-d', 'refs/heads/proc-ref')
    ctx.mbot.recoverTurn = recover
    assert.equal((await recoverNativeTurn(ctx, { botId: bot.botId })).success, true)
    t.diagnostic(JSON.stringify({ evidence: directory, mutation: path, publicRecoveryCallsBeforeReview: calls }))
  })
})

test('proc recovery evidence refuses missing birth reused PID and changed boot observations', { timeout: 30000 }, async t => {
  const { ws } = await app(t, () => response('unused'))
  const writer = await unreadableWriter(t)
  // These malformed diagnostic inputs test the retry helper only; the live
  // writer refusal itself is exercised above through the actual scanner/API.
  for (const suffix of ['', ` (start ${BigInt(writer.start) + 1n}, boot ${writer.bootId})`,
    ` (start ${writer.start}, boot 00000000-0000-4000-8000-000000000001)`]) {
    const error = new Error(`Cannot inspect possible writer pid ${writer.pid}${suffix}`)
    let calls = 0
    await assert.rejects(recoverAfterExitedScan({ workspace: ws, timeoutMs: 100, recover: async () => { calls++; throw error } }), error)
    assert.equal(calls, 1)
  }
  await writer.exit()
})

test('Runtime recovery refuses an executing Agent without cancelling it', { timeout: 30000 }, async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  t.after(() => release.resolve())
  const { ctx, bot, agent } = await app(t, async () => { entered.resolve(); await release.promise; return response('live turn settled normally') }, { main: true })
  await removalController(ctx, agent)
  agent.followup(message('do not interrupt this active turn'))
  await entered.promise
  await assert.rejects(recoverNativeTurn(ctx, { botId: bot.botId }), /still executing/u)
  assert.equal(ctx.mbotRuntime.states.get(agent).current.signal.aborted, false)
  release.resolve()
  await settle(ctx, agent)
})

test('cold legacy readonly recovery proves the native tool contract and refuses incomplete or unknown dispatches', { timeout: 30000 }, async t => {
  const { ctx, ws, bot, agent, journal, owner } = await failedRuntime(t, { prepare: async ({ ctx }) => (await historicalJournalBridge(t)).install(ctx), script: (_options, n) => n === 1
    ? response('', { name: 'botctl', args: { action: 'boot', bot: 'chief' } })
    : n === 2 ? response('', { name: 'botctl', args: { action: 'board_show' } }) : response('legacy readonly response') })
  const headerFile = join(journal.scratch, 'header.json')
  const header = JSON.parse(await readFile(headerFile, 'utf8'))
  delete header.messages
  delete header.runtimeOwnership
  delete journal.runtimeOwnership
  await writeFile(headerFile, JSON.stringify(header))
  await writeFile(join(journal.scratch, 'ledger.json'), JSON.stringify(journal))
  await writeFile(join(ws, '.mbot/runs/active-turn.json'), JSON.stringify(journal))
  const input = await recoveryInput(journal, await ctx.sessionQuery.readSession(agent.id))
  assert.deepEqual(readonlyLegacy(journal, input).tools.map(tool => tool.action), ['boot', 'board_show'])
  for (const mutate of [
    value => { value.events.find(event => event.type === 'tool/call').data.arguments = JSON.stringify({ action: 'remember', text: 'writer' }) },
    value => { value.events.find(event => event.type === 'tool/call').data.arguments = JSON.stringify({ action: 'boot', bot: 'chief', kind: 'insight' }) },
    value => { value.events = value.events.filter(event => event.type !== 'tool/result') },
    value => { value.events = value.events.filter(event => event.type !== 'request/header') },
    value => { value.events.find(event => event.type === 'request/header').data.header.tools.find(tool => tool.name === 'botctl').parameters.properties.extra = { type: 'string' } },
    value => { value.events.find(event => event.type === 'tool/call').data.name = 'bash' },
    value => { value.events.find(event => event.type === 'tool/result').data.message.isError = true },
    value => { value.events.find(event => event.type === 'tool/call').data.turn = journal.turn + 1 },
  ]) {
    const changed = structuredClone(input); mutate(changed)
    assert.throws(() => readonlyLegacy(journal, changed), /readonly|writer|unknown|contract|boundary/u)
  }
  await owner.dispose()
  runtimeCells.get(agent).handoff = undefined // emulate cold process loss, not a warm reload
  await ctx.plugin(runtime)
  const recovered = await recoverNativeTurn(ctx, { botId: bot.botId })
  assert.equal(recovered.success, true)
  const meta = JSON.parse(await readFile(join(ws, recovered.meta), 'utf8'))
  assert.equal(meta.runtime.recovery_proof.mode, 'legacy-readonly')
  assert.equal(meta.runtime.reply, undefined)
})

async function ipcApp(t, script = () => response('IPC reply')) {
  const fixture = await app(t, script, { main: true })
  // Core fixtures lack the full Web Controller. Native resolve/ownership is
  // separately exercised by installed Web and Chromium acceptance.
  fixture.ctx.mbot.resolveMainSession = async id => fixture.ctx.mbot.bot({ botId: id })
  const directory = join(root, `ipc-${++sequence}`)
  const owner = fixture.ctx.plugin(ipc, { directory })
  await owner
  const endpoint = fixture.ctx.mbotIpc.status()
  assert.equal(endpoint.state, 'ready')
  return { ...fixture, ipcOwner: owner, ipc: fixture.ctx.mbotIpc, endpoint }
}

async function cli(args, input, extraEnv = {}) {
  const child = spawn(join(mbot.packageRoot, 'bin', 'botctl'), args, { env: { ...process.env, ...extraEnv }, stdio: 'pipe' })
  let stdout = '', stderr = ''
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })
  child.stdin.on('error', () => {})
  child.stdin.end(input)
  const exitCode = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve) })
  return { exitCode, stdout, stderr }
}

async function until(check) {
  for (let count = 0; count < 500; count++) { if (await check()) return; await delay(10) }
  throw new Error('Timed out waiting for IPC fixture')
}

test('CLI removal requires stable identity and uncertain acknowledgement is resolved by an idempotent retry', { timeout: 30000 }, async t => {
  const { ctx, bot, agent, endpoint, ipc: service } = await ipcApp(t)
  await removalController(ctx, agent)
  const options = ['--endpoint-dir', endpoint.directory, '--bot', bot.botId]
  assert.equal((await cli(['remove', '--endpoint-dir', endpoint.directory, '--bot', bot.name])).exitCode, 1)
  assert.equal((await cli(['remove', ...options, '--revision', '0'])).exitCode, 1)
  assert.equal(ctx.mbot.registry().retiredBots.length, 0)
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  t.after(() => release.resolve())
  const edit = ctx.configEditor.edit.bind(ctx.configEditor)
  let calls = 0
  ctx.configEditor.edit = async (...args) => {
    if (++calls === 2) { entered.resolve(); await release.promise }
    return edit(...args)
  }
  const request = { action: 'remove', botId: bot.botId, revision: ctx.mbot.registry().revision }
  const failed = assert.rejects(requestHost(endpoint, request, { timeoutMs: 100 }), error => error.code === 'IPC_UNCONFIRMED' && error.uncertain && /removed Bots/u.test(error.message))
  await entered.promise
  await failed
  assert.equal(service.operations.size, 1)
  release.resolve()
  await until(() => service.operations.size === 0)
  ctx.configEditor.edit = edit
  const retry = await cli(['remove', ...options, '--revision', String(request.revision)])
  assert.equal(retry.exitCode, 0, retry.stderr || retry.stdout)
  assert.equal(JSON.parse(retry.stdout).value.alreadyRemoved, true)
  assert.equal((await cli(['talk', ...options, '--request-id', 'retired-talk', '--text', 'do not dispatch'])).exitCode, 1)
  const listed = await cli(['removed', '--endpoint-dir', endpoint.directory])
  assert.equal(JSON.parse(listed.stdout).value.retiredBots[0].bot.botId, bot.botId)
  const active = await cli(['bots', '--endpoint-dir', endpoint.directory])
  assert.deepEqual(JSON.parse(active.stdout).value.bots, [])
})

test('real botctl CLI talks to the managed Inbox, preserves stdin bytes and retries one request', { timeout: 30000 }, async t => {
  const { ctx, ws, bot, agent, endpoint, requests } = await ipcApp(t)
  const options = ['--endpoint-dir', endpoint.directory, '--bot', bot.botId, '--request-id', 'cli-event:1']
  const text = '第一行\nliteral $() and `code`\n最后一行\n'
  const sent = await cli(['talk', ...options, '--stdin'], text)
  assert.equal(sent.exitCode, 0, sent.stderr || sent.stdout)
  const receipt = JSON.parse(sent.stdout).value
  assert.equal(receipt.confirmation, 'confirmed')
  await settle(ctx, agent)
  assert.equal(requests.length, 1)
  assert.ok(requests[0].messages.some(message => message.content.some(block => block.type === 'text' && block.text === text)))
  const retried = await cli(['talk', ...options, '--text', text])
  assert.equal(retried.exitCode, 0, retried.stderr)
  assert.equal(JSON.parse(retried.stdout).value.messageId, receipt.messageId)
  assert.equal(requests.length, 1)
  const lookup = await cli(['receipt', ...options])
  assert.equal(JSON.parse(lookup.stdout).value.delivery, 'ended')
  const status = await cli(['runtime', '--endpoint-dir', endpoint.directory, '--bot', bot.botId])
  assert.equal(JSON.parse(status.stdout).value.lastReceipt.head, git(ws, 'rev-parse', 'HEAD'))
  const bots = await cli(['bots', '--endpoint-dir', endpoint.directory])
  assert.equal(JSON.parse(bots.stdout).value.bots[0].botId, bot.botId)
})

test('CLI owner commands reject nested runs, invalid routes and changed retries before model dispatch', { timeout: 30000 }, async t => {
  const { ctx, bot, agent, endpoint, requests } = await ipcApp(t)
  const options = ['--endpoint-dir', endpoint.directory, '--bot', bot.botId, '--request-id', 'cli-safe-1']
  const nested = await cli(['talk', ...options, '--text', 'nested'], undefined, { MBOT_RUN_ID: 'owned-turn' })
  assert.equal(nested.exitCode, 2)
  assert.match(nested.stderr, /unavailable inside managed runs/u)
  assert.equal(requests.length, 0)
  const misplaced = await cli(['-C', '/tmp/unused-bot', 'talk', ...options, '--text', 'wrong path'])
  assert.equal(misplaced.exitCode, 2)
  const injected = await requestHost(endpoint, { action: 'talk', botId: bot.botId, requestId: 'cli-safe-1', text: 'forged', ownerId: 'other-owner' })
  assert.equal(injected.ok, false)
  assert.match(injected.error.message, /fields/u)
  assert.equal(requests.length, 0)
  assert.equal((await cli(['talk', ...options, '--text', '--help'])).exitCode, 0)
  await settle(ctx, agent)
  const changed = await cli(['talk', ...options, '--text', 'changed request bytes'])
  assert.equal(changed.exitCode, 1)
  assert.match(JSON.parse(changed.stdout).error.message, /reused/u)
  assert.equal(requests.length, 1)
})

test('IPC disconnect/timeout does not cancel transferred input and same-ID retry recovers acknowledgement', { timeout: 30000 }, async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  t.after(() => release.resolve())
  const { ctx, bot, agent, endpoint, requests, ipc: service } = await ipcApp(t)
  const flush = ctx.sessions.flush.bind(ctx.sessions)
  ctx.sessions.flush = async session => { entered.resolve(); await release.promise; return flush(session) }
  const input = { action: 'talk', botId: bot.botId, requestId: 'disconnected-1', text: 'keep accepted input' }
  const sending = requestHost(endpoint, input, { timeoutMs: 100 })
  const failure = assert.rejects(sending, error => error.code === 'IPC_UNCONFIRMED' && error.uncertain)
  await entered.promise
  await failure
  assert.equal(requests.length, 0)
  assert.equal(service.operations.size, 1)
  release.resolve()
  ctx.sessions.flush = flush
  await until(() => service.operations.size === 0)
  await settle(ctx, agent)
  const recovered = await requestHost(endpoint, input)
  assert.equal(recovered.ok, true)
  assert.equal(recovered.value.delivery, 'ended')
  assert.equal(requests.length, 1)
})

test('IPC disposal drains disconnected operations before another endpoint can acquire the Host lock', { timeout: 30000 }, async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  t.after(() => release.resolve())
  const { ctx, bot, endpoint, ipc: service, ipcOwner } = await ipcApp(t)
  const flush = ctx.sessions.flush.bind(ctx.sessions)
  ctx.sessions.flush = async session => { entered.resolve(); await release.promise; return flush(session) }
  const pending = requestHost(endpoint, { action: 'talk', botId: bot.botId, requestId: 'drain-1', text: 'drain admission' }, { timeoutMs: 100 })
  const expected = assert.rejects(pending, /unconfirmed/u)
  await entered.promise
  const closing = ipcOwner.dispose()
  await until(() => service.closed)
  await expected
  const contender = ctx.plugin(ipc, { directory: endpoint.directory })
  await contender
  assert.equal(ctx.mbotIpc.status().state, 'busy')
  await contender.dispose()
  assert.equal(service.operations.size, 1)
  release.resolve()
  ctx.sessions.flush = flush
  await closing
  const replacement = ctx.plugin(ipc, { directory: endpoint.directory })
  await replacement
  assert.equal(ctx.mbotIpc.status().state, 'ready')
  assert.notEqual(ctx.mbotIpc.status().instanceId, endpoint.instanceId)
})

test('IPC lock rejects a live second owner, then reload reuses original native request history', { timeout: 30000 }, async t => {
  const first = await ipcApp(t)
  const other = await app(t, () => response('other'), { main: true })
  const contender = other.ctx.plugin(ipc, { directory: first.endpoint.directory })
  await contender
  assert.equal(other.ctx.mbotIpc.status().state, 'busy')
  const request = { action: 'talk', botId: first.bot.botId, requestId: 'before-ipc-reload', text: 'once' }
  const original = await requestHost(first.endpoint, request)
  await settle(first.ctx, first.agent)
  await first.ipcOwner.dispose()
  const owner = first.ctx.plugin(ipc, { directory: first.endpoint.directory })
  await owner
  const replacement = first.ctx.mbotIpc.status()
  const retried = await requestHost(replacement, request)
  assert.equal(retried.value.messageId, original.value.messageId)
  assert.equal(first.requests.length, 1)
  assert.equal(other.requests.length, 0)
})

test('losing the flock helper cannot transfer ownership while its live Host still drains input', { timeout: 30000 }, async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  t.after(() => release.resolve())
  const { ctx, bot, endpoint, ipc: service, ipcOwner } = await ipcApp(t)
  const other = await app(t, () => response('other'), { main: true })
  const flush = ctx.sessions.flush.bind(ctx.sessions)
  ctx.sessions.flush = async session => { entered.resolve(); await release.promise; return flush(session) }
  const pending = requestHost(endpoint, { action: 'talk', botId: bot.botId, requestId: 'lost-lock', text: 'preserve transferred input' })
  const expected = assert.rejects(pending, /unconfirmed/u)
  await entered.promise
  service.lock.terminate()
  await until(() => service.closed)
  await expected
  const contender = other.ctx.plugin(ipc, { directory: endpoint.directory })
  await contender
  assert.equal(other.ctx.mbotIpc.status().state, 'busy')
  await contender.dispose()
  assert.equal(service.operations.size, 1)
  release.resolve()
  ctx.sessions.flush = flush
  await service.close()
  await ipcOwner.dispose()
  await ctx.plugin(ipc, { directory: endpoint.directory })
  assert.equal(ctx.mbotIpc.status().state, 'ready')
})

test('profile discovery uses canonical DSH profile identity and creates only a short private /tmp endpoint', async t => {
  const directory = join(root, 'ipc-profile-home')
  await mkdir(join(directory, 'profiles', 'web'), { recursive: true })
  await mkdir(join(directory, 'profiles', '中文'), { recursive: true })
  const alias = join(root, 'ipc-profile-alias')
  await symlink(directory, alias)
  const canonical = await profileLocation('web', { DSH_HOME: directory })
  const same = await profileLocation('web', { DSH_HOME: alias })
  assert.deepEqual(canonical, same)
  assert.notEqual((await profileLocation('中文', { DSH_HOME: directory })).profileId, canonical.profileId)
  assert.ok(canonical.directory.startsWith('/tmp/dsh-mbot-'))
  assert.ok(Buffer.byteLength(canonical.socketPath) <= 100)
  await assert.rejects(profileLocation('../other', { DSH_HOME: directory }), /Invalid/u)
  const { ctx } = await app(t, () => response('done'), { main: true })
  ctx.provide('profileContext', { dir: join(directory, 'profiles', 'web') })
  await ctx.plugin(ipc)
  assert.equal(ctx.mbotIpc.status().socketPath, canonical.socketPath)
  assert.equal((await lstat(canonical.directory)).mode & 0o777, 0o700)
  assert.equal((await lstat(canonical.socketPath)).mode & 0o777, 0o600)
  const listing = await cli(['bots', '--profile', 'web'], undefined, { DSH_HOME: directory })
  assert.equal(listing.exitCode, 0, listing.stderr || listing.stdout)
})

test('unsafe IPC filesystem objects and overlong paths are rejected without rewriting files', async t => {
  const { ctx } = await app(t, () => response('done'))
  const unsafe = join(root, 'ipc-public')
  await mkdir(unsafe, { mode: 0o755 })
  await assert.rejects(Promise.resolve(ctx.plugin(ipc, { directory: unsafe })), /private/u)
  assert.equal((await lstat(unsafe)).mode & 0o777, 0o755)
  const safe = join(root, 'ipc-file-socket')
  await mkdir(safe, { mode: 0o700 })
  await writeFile(join(safe, 'owner.sock'), 'keep unrelated file', { mode: 0o600 })
  await assert.rejects(Promise.resolve(ctx.plugin(ipc, { directory: safe })), /expected file type/u)
  assert.equal(await readFile(join(safe, 'owner.sock'), 'utf8'), 'keep unrelated file')
  const target = join(root, 'ipc-secret-target')
  await writeFile(target, 'unchanged', { mode: 0o600 })
  const linked = join(root, 'ipc-linked-lock')
  await mkdir(linked, { mode: 0o700 })
  await symlink(target, join(linked, 'owner.lock'))
  await assert.rejects(Promise.resolve(ctx.plugin(ipc, { directory: linked })))
  assert.equal(await readFile(target, 'utf8'), 'unchanged')
  await assert.rejects(ipcLocation({ directory: `/tmp/${'long'.repeat(40)}` }), /too long/u)
})

test('IPC protocol rejects extra frames and malformed sources without executing a model', { timeout: 30000 }, async t => {
  const { bot, endpoint, requests } = await ipcApp(t)
  const extra = await requestHost(endpoint, { action: 'talk', botId: bot.botId, requestId: 'malformed', text: 'data', source: { kind: 'user' } })
  assert.equal(extra.ok, false)
  const disconnected = await new Promise((resolve, reject) => {
    const socket = createConnection(endpoint.socketPath)
    socket.on('error', reject)
    let text = ''
    socket.on('data', chunk => { text += chunk })
    socket.once('end', () => resolve(text))
    socket.once('connect', () => socket.write('not json\nsecond frame\n'))
  })
  assert.equal(JSON.parse(disconnected).ok, false)
  const invalidUtf8 = await new Promise((resolve, reject) => {
    const socket = createConnection(endpoint.socketPath)
    socket.on('error', reject)
    let text = ''
    socket.on('data', chunk => { text += chunk })
    socket.once('end', () => resolve(text))
    socket.once('connect', () => socket.write(Buffer.from([123, 34, 120, 34, 58, 34, 255, 34, 125, 10])))
  })
  assert.equal(JSON.parse(invalidUtf8).ok, false)
  await new Promise((resolve, reject) => {
    const socket = createConnection(endpoint.socketPath)
    socket.on('error', reject)
    socket.once('close', resolve)
    socket.once('connect', () => socket.write(Buffer.alloc(maxFrameBytes + 1, 120)))
  })
  assert.equal(requests.length, 0)
})

test('IPC stop joins the captured turn and preserves queued messages', { timeout: 30000 }, async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const { ctx, bot, agent, endpoint, requests } = await ipcApp(t, async () => { entered.resolve(); await release.promise; return response('stopped') })
  await requestHost(endpoint, { action: 'talk', botId: bot.botId, requestId: 'active-ipc', text: 'active' })
  await entered.promise
  const queued = await requestHost(endpoint, { action: 'talk', botId: bot.botId, requestId: 'queued-ipc', text: 'pending' })
  const stopping = requestHost(endpoint, { action: 'stop', botId: bot.botId })
  await until(() => requests.length === 1 && ctx.mbotRuntime.states.get(agent).current.signal.aborted)
  release.resolve()
  const stopped = await stopping
  assert.equal(stopped.ok, true)
  assert.equal(stopped.value.targetTurn, 1)
  assert.equal(stopped.value.receipt.outcome, 'cancelled')
  assert.equal(agent.inbox.nextTurn[0].id, queued.value.messageId)
  assert.equal(requests.length, 1)
})
const auditAtHead = ws => {
  const path = git(ws, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n').findLast(path => path.endsWith('.meta.json'))
  return JSON.parse(git(ws, 'show', `HEAD:${path}`))
}

test('owner mailbox captures bytes, namespaces request identity and deduplicates concurrent clients', { timeout: 30000 }, async t => {
  const { ctx, ws, bot, agent, requests } = await app(t, () => response('owner reply'), { main: true })
  const first = mainMailbox(ctx, agent)
  const second = mainMailbox(ctx, agent)
  const base = git(ws, 'rev-parse', 'HEAD')
  const input = { requestId: 'event:1', text: 'owner original bytes', correlationId: 'thread:1' }
  const sent = first.send(input)
  input.text = 'mutated after submit'
  const [receipt, retry] = await Promise.all([sent, second.send({ requestId: 'event:1', text: 'owner original bytes', correlationId: 'thread:1' })])
  assert.equal(receipt.confirmation, 'confirmed')
  assert.equal(receipt.messageId, retry.messageId)
  assert.match(receipt.rpcId, /^mbot:[a-f0-9]{64}$/u)
  assert.equal(receipt.botId, bot.botId)
  await settle(ctx, agent)
  assert.equal(requests.length, 1)
  assert.ok(JSON.stringify(requests).includes('owner original bytes'))
  assert.ok(!JSON.stringify(requests).includes('mutated after submit'))
  assert.ok(JSON.stringify(requests).includes('test-tg'))
  assert.deepEqual(auditAtHead(ws).runtime.request_ids, [receipt.rpcId])
  assert.equal(git(ws, 'rev-list', '--count', `${base}..HEAD`), '1')
  assert.deepEqual(await first.receipt('missing'), undefined)
  assert.equal((await second.receipt('event:1')).delivery, 'ended')
})

test('same request cannot change content, correlation, route or inject source/session fields', { timeout: 30000 }, async t => {
  const { ctx, agent, requests } = await app(t, () => response('done'), { main: true })
  const mailbox = mainMailbox(ctx, agent)
  await mailbox.send({ requestId: 'event:1', text: 'original' })
  await settle(ctx, agent)
  await assert.rejects(mailbox.send({ requestId: 'event:1', text: 'changed' }), /reused/u)
  await assert.rejects(mailbox.send({ requestId: 'event:1', text: 'original', correlationId: 'changed' }), /reused/u)
  const otherRoute = mainMailbox(ctx, agent, { replyRoute: 'chat:group' })
  await assert.rejects(otherRoute.send({ requestId: 'event:1', text: 'original' }), /reused/u)
  await assert.rejects(otherRoute.receipt('event:1'), /different owner route/u)
  await assert.rejects(mailbox.send({ requestId: 'event:2', text: 'attack', sessionId: 'other-bot' }), /fields/u)
  assert.throws(() => mainMailbox(ctx, agent, { visibility: 'group' }), /owner-private/u)
  mailbox.dispose()
  await assert.rejects(mailbox.send({ requestId: 'event:2', text: 'revoked' }), /unavailable/u)
  assert.equal(requests.length, 1)
})

test('Web RPC and owner mailbox share FIFO, and native steer IDs join the same audit', { timeout: 30000 }, async t => {
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const { ctx, ws, agent, requests } = await app(t, async (_options, count) => {
    if (count === 1) { entered.resolve(); await release.promise }
    return response(`reply ${count}`)
  }, { main: true })
  const mailbox = mainMailbox(ctx, agent)
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'native Web request' }], source: { kind: 'user', rpcId: 'web-request-1' } }))
  await entered.promise
  const receipt = await mailbox.send({ requestId: 'tg-event-1', text: 'queued private message' })
  assert.equal(receipt.delivery, 'queued')
  agent.steer(createUserMessage({ content: [{ type: 'text', text: 'explicit native steer' }], source: { kind: 'user', rpcId: 'web-steer-1' } }))
  assert.equal(requests.length, 1)
  release.resolve()
  await settle(ctx, agent)
  assert.equal(requests.length, 3)
  const paths = git(ws, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n').filter(path => path.endsWith('.meta.json'))
  const audits = paths.map(path => JSON.parse(git(ws, 'show', `HEAD:${path}`)))
  assert.deepEqual(audits.find(audit => audit.runtime.turn === 1).runtime.request_ids, ['web-request-1', 'web-steer-1'])
  assert.deepEqual(audits.find(audit => audit.runtime.turn === 2).runtime.request_ids, [receipt.rpcId])
})

test('all native input waits for a persistence flush before acquiring a lease or calling the model', { timeout: 30000 }, async t => {
  const { ctx, ws, agent, requests } = await app(t, () => response('durable reply'))
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const flush = ctx.sessions.flush.bind(ctx.sessions)
  t.after(() => { release.resolve(); if (ctx.sessions) ctx.sessions.flush = flush })
  let first = true
  ctx.sessions.flush = async session => {
    if (first) { first = false; entered.resolve(); await release.promise }
    return flush(session)
  }
  const base = git(ws, 'rev-parse', 'HEAD')
  agent.followup(message('native message requiring flush'))
  await entered.promise
  assert.equal(requests.length, 0)
  assert.throws(() => ctx.mbotRuntime.dataLease(agent), /No active/u)
  assert.equal(git(ws, 'rev-parse', 'HEAD'), base)
  release.resolve()
  await settle(ctx, agent)
  assert.equal(requests.length, 1)
})

test('uncertain admission is kept in native Inbox; same-ID retry confirms it without duplication', { timeout: 30000 }, async t => {
  const { ctx, ws, agent, requests } = await app(t, () => response('done'), { main: true })
  const mailbox = mainMailbox(ctx, agent)
  const flush = ctx.sessions.flush.bind(ctx.sessions)
  t.after(() => { if (ctx.sessions) ctx.sessions.flush = flush })
  let failures = 2
  ctx.sessions.flush = async session => {
    if (failures-- > 0) throw new Error('admission store unavailable')
    return flush(session)
  }
  const base = git(ws, 'rev-parse', 'HEAD')
  const receipt = await mailbox.send({ requestId: 'uncertain-1', text: 'retain this request' })
  assert.equal(receipt.confirmation, 'unconfirmed')
  await settle(ctx, agent)
  assert.equal(requests.length, 0)
  assert.equal(git(ws, 'rev-parse', 'HEAD'), base)
  assert.equal(agent.inbox.nextTurn[0].id, receipt.messageId)
  const retried = await mailbox.send({ requestId: 'uncertain-1', text: 'retain this request' })
  assert.equal(retried.confirmation, 'confirmed')
  assert.equal(retried.messageId, receipt.messageId)
  assert.equal(agent.inbox.nextTurn.length, 1)
  // DSH has no public wake-only operation; a new waking input resumes pending
  // work. A confirmation retry does not create a synthetic model message.
  await mailbox.send({ requestId: 'next-2', text: 'continue pending work' })
  await settle(ctx, agent)
  assert.equal(requests.length, 2)
  const log = await ctx.sessionQuery.readSession(agent.id)
  assert.equal(log.events.filter(event => event.type === 'user/message' && event.data.id === receipt.messageId).length, 1)
})

test('Runtime reload revokes old capabilities and rebuilds request receipts from native history', { timeout: 30000 }, async t => {
  const { ctx, bot, agent, requests, owner } = await app(t, () => response('done'), { main: true })
  const mailbox = mainMailbox(ctx, agent)
  const original = await mailbox.send({ requestId: 'before-reload', text: 'once' })
  await settle(ctx, agent)
  await owner.dispose()
  await assert.rejects(mailbox.receipt('before-reload'), /unavailable/u)
  await ctx.plugin(runtime)
  await ctx.mbotRuntime.attach(agent, { botId: bot.botId })
  const replacement = mainMailbox(ctx, agent)
  const receipt = await replacement.receipt('before-reload')
  assert.equal(receipt.messageId, original.messageId)
  assert.equal(receipt.delivery, 'ended')
  assert.equal((await replacement.send({ requestId: 'before-reload', text: 'once' })).messageId, original.messageId)
  await settle(ctx, agent)
  assert.equal(requests.length, 1)
})

test('unknown or non-owner producers cannot dispatch, including input injected during an active turn', { timeout: 30000 }, async t => {
  const { ctx, ws, agent, requests } = await app(t, () => response('done'))
  const base = git(ws, 'rev-parse', 'HEAD')
  for (const source of [{ kind: 'peer-bot', senderBotId: 'other-bot' }, { kind: 'user', rpcId: 'non-owner', principal: { id: 'other-user' } }]) {
    const rejected = createUserMessage({ content: [{ type: 'text', text: 'unapproved business input' }], source })
    agent.followup(rejected)
    await settle(ctx, agent)
    assert.equal(requests.length, 0)
    assert.ok(agent.inbox.nextTurn.some(message => message.id === rejected.id))
    agent.inbox.clear()
  }
  assert.equal(git(ws, 'rev-parse', 'HEAD'), base)
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const active = await app(t, async (_options, count) => { if (count === 1) { entered.resolve(); await release.promise } return response('done') })
  active.agent.followup(message('owner'))
  await entered.promise
  const injected = createUserMessage({ content: [{ type: 'text', text: 'unapproved peer relay' }], source: { kind: 'peer-bot' } })
  active.agent.inject(injected)
  release.resolve()
  await settle(active.ctx, active.agent)
  assert.equal(active.requests.length, 1)
  assert.equal(active.agent.inbox.nextTurn[0].id, injected.id)
  assert.equal((await active.ctx.mbotRuntime.status(active.agent)).lastReceipt.outcome, 'failed')
})

test('native queued cancellation and stopped claimed input have distinct delivery receipts', { timeout: 30000 }, async t => {
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const { ctx, agent } = await app(t, async () => { entered.resolve(); await release.promise; return response('stopped') }, { main: true })
  const mailbox = mainMailbox(ctx, agent)
  await mailbox.send({ requestId: 'active', text: 'active' })
  await entered.promise
  const queued = await mailbox.send({ requestId: 'queued', text: 'cancel before run' })
  assert.equal(agent.inbox.remove(queued.messageId), true)
  assert.equal((await mailbox.receipt('queued')).delivery, 'cancelled')
  const stopping = ctx.mbotRuntime.stop(agent)
  release.resolve()
  await stopping
  const stopped = await mailbox.receipt('active')
  assert.equal(stopped.delivery, 'ended')
  assert.equal(stopped.reason, 'aborted')
})

test('teardown during admission preserves an unexecuted claim across Runtime reload', { timeout: 30000 }, async t => {
  const { ctx, bot, agent, requests, owner } = await app(t, () => response('done'), { main: true })
  const mailbox = mainMailbox(ctx, agent)
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const flush = ctx.sessions.flush.bind(ctx.sessions)
  t.after(() => { release.resolve(); if (ctx.sessions) ctx.sessions.flush = flush })
  let calls = 0
  ctx.sessions.flush = async session => {
    if (++calls === 2) { entered.resolve(); await release.promise }
    return flush(session)
  }
  const receipt = await mailbox.send({ requestId: 'unexecuted', text: 'preserve on unload' })
  await entered.promise
  await owner.dispose()
  assert.equal(requests.length, 0)
  assert.equal(agent.inbox.nextTurn[0].id, receipt.messageId)
  release.resolve()
  ctx.sessions.flush = flush
  await ctx.plugin(runtime)
  await ctx.mbotRuntime.attach(agent, { botId: bot.botId })
  const replacement = mainMailbox(ctx, agent)
  assert.equal((await replacement.receipt('unexecuted')).delivery, 'queued')
  await replacement.send({ requestId: 'wake-next', text: 'continue' })
  await settle(ctx, agent)
  assert.equal(requests.length, 2)
})

test('message projection excludes inherited request identity while preserving native splice offsets', () => {
  const index = new MessageIndex()
  const inherited = createUserMessage({ content: [{ type: 'text', text: 'inherited' }], source: { kind: 'user', rpcId: 'old-parent' } })
  const owned = createUserMessage({ content: [{ type: 'text', text: 'owned' }], source: { kind: 'user', rpcId: 'new-child' } })
  const events = [
    { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [inherited] } },
    { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 1, inserted: [owned] } },
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  for (const [seq, event] of events.entries()) index.apply({ ...event, seq }, 1)
  assert.equal(index.requests.has('old-parent'), false)
  assert.equal(index.requests.get('new-child').delivery, 'queued')
  assert.equal(index.pending['next-turn'][0].id, owned.id)
})

test('native pending edits preserve request identity, while duplicate Web input is rejected', { timeout: 30000 }, async t => {
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const { ctx, agent, requests } = await app(t, async (_options, count) => { if (count === 1) { entered.resolve(); await release.promise } return response('done') })
  agent.followup(message('hold turn'))
  await entered.promise
  const pending = createUserMessage({ content: [{ type: 'text', text: 'pending original' }], source: { kind: 'user', rpcId: 'editable-web-id' } })
  agent.followup(pending)
  assert.equal(agent.inbox.replace(pending.id, { ...pending, content: [{ type: 'text', text: 'pending correction' }] }), true)
  release.resolve()
  await settle(ctx, agent)
  assert.equal(requests.length, 2)
  assert.ok(JSON.stringify(requests[1].messages).includes('pending correction'))
  assert.ok(!JSON.stringify(requests[1].messages).includes('pending original'))
  const duplicate = createUserMessage({ content: [{ type: 'text', text: 'pending correction' }], source: { kind: 'user', rpcId: 'editable-web-id' } })
  agent.followup(duplicate)
  await settle(ctx, agent)
  assert.equal(requests.length, 2)
  assert.equal(agent.inbox.nextTurn[0].id, duplicate.id)
})

test('native context producers and prepared text survive, while pre-step business injection is blocked', { timeout: 30000 }, async t => {
  const prepared = await app(t, () => response('done'), { main: true, beforeRuntime(ctx) {
    ctx.on('agent/pre-step', async (_input, next) => {
      const decision = await next()
      return { ...decision, messages: decision.messages.map(message => message.source.mbot ? {
        ...message, content: [{ type: 'text', text: 'prepared native reference text' }],
      } : message).concat(createUserMessage({ content: [{ type: 'text', text: 'native instructions context' }],
        source: { kind: 'agent-instructions', form: 'instructions' } })) }
    })
  } })
  const mailbox = mainMailbox(prepared.ctx, prepared.agent)
  const original = await mailbox.send({ requestId: 'reference:1', text: 'original reference input' })
  await settle(prepared.ctx, prepared.agent)
  assert.ok(JSON.stringify(prepared.requests).includes('prepared native reference text'))
  assert.ok(JSON.stringify(prepared.requests).includes('native instructions context'))
  assert.equal((await mailbox.send({ requestId: 'reference:1', text: 'original reference input' })).messageId, original.messageId)
  assert.equal(prepared.requests.length, 1)
  const rejected = await app(t, () => response('should not run'), { beforeRuntime(ctx) {
    ctx.on('agent/pre-step', async (_input, next) => {
      const decision = await next()
      return { ...decision, messages: decision.messages.concat(message('unclaimed business prompt')) }
    })
  } })
  const input = message('legitimate owner request')
  rejected.agent.followup(input)
  await settle(rejected.ctx, rejected.agent)
  assert.equal(rejected.requests.length, 0)
  assert.equal(rejected.agent.inbox.nextTurn[0].id, input.id)
})

test('user-approval switch notices are admitted idle/mid-turn, stay in next-step when parked, and stay blocked in domains', { timeout: 60000 }, async t => {
  const approvalNotice = (from = 'ask the user for approval', to = 'never ask the user for approval') => createUserMessage({
    content: [{ type: 'text', text: `The user changed the approval policy from "${from}" to "${to}".` }],
    source: { kind: 'user-approval' },
  })
  // 1. Idle policy switch followed by owner prompt runs in one audited turn.
  const idle = await app(t, () => response('approval admitted'), { main: true })
  const mailbox = mainMailbox(idle.ctx, idle.agent)
  const idleNotice = approvalNotice()
  idle.agent.session.append('approval/policy', { policy: 'never' })
  idle.agent.inject(idleNotice)
  assert.equal(idle.requests.length, 0)
  assert.equal(idle.agent.inbox.nextStep[0].id, idleNotice.id)
  assert.equal(idle.agent.inbox.nextTurn.length, 0)
  await mailbox.send({ requestId: 'after-full-access', text: 'read report once' })
  await settle(idle.ctx, idle.agent)
  assert.equal(idle.requests.length, 1)
  assert.ok(JSON.stringify(idle.requests[0].messages).includes('never ask the user for approval'))
  assert.ok(JSON.stringify(idle.requests[0].messages).includes('read report once'))
  assert.equal(idle.agent.inbox.nextTurn.length, 0)
  assert.equal(idle.agent.inbox.nextStep.length, 0)
  const receipt = await mailbox.receipt('after-full-access')
  assert.equal(receipt.result.final, true)
  assert.equal(receipt.result.status, 'completed')
  assert.equal(receipt.result.reply.text, 'approval admitted')
  await idle.owner.dispose()
  await idle.ctx.plugin(runtime)
  await idle.ctx.mbotRuntime.attach(idle.agent, { botId: idle.bot.botId })
  assert.equal((await mainMailbox(idle.ctx, idle.agent).receipt('after-full-access')).result.reply.text, 'approval admitted')

  // 2. Mid-turn policy switch between step 1 and step 2 is admitted without aborting the turn.
  const midNotice = approvalNotice('never ask the user for approval', 'ask the user for approval')
  let injectedMidTurn = false
  const mid = await app(t, (_options, count) => {
    if (count === 1) {
      if (!injectedMidTurn) {
        injectedMidTurn = true
        mid.agent.session.append('approval/policy', { policy: 'ask' })
        mid.agent.inject(midNotice)
      }
      return response('checking status', { name: 'botctl', args: { action: 'status' } })
    }
    return response('mid-turn switch handled')
  }, { main: true })
  const midMailbox = mainMailbox(mid.ctx, mid.agent)
  await midMailbox.send({ requestId: 'mid-turn-switch', text: 'check status while switching approval' })
  await settle(mid.ctx, mid.agent)
  assert.equal(mid.requests.length, 2)
  assert.ok(JSON.stringify(mid.requests[1].messages).includes('ask the user for approval'))
  assert.equal(mid.agent.inbox.nextTurn.length, 0)
  assert.equal(mid.agent.inbox.nextStep.length, 0)
  const midReceipt = await midMailbox.receipt('mid-turn-switch')
  assert.equal(midReceipt.result.status, 'completed')
  assert.equal(midReceipt.result.reply.text, 'mid-turn switch handled')

  // 3. Blocked admission (sleeping) parks user-approval back to next-step and user prompt to next-turn,
  //    so waking never turns the approval notice into a standalone queued user turn.
  const sleeping = await app(t, () => response('awake reply'), { main: true })
  await sleeping.ctx.mbotRuntime.sleep(sleeping.bot.botId, { skipDream: true })
  const sleepNotice = approvalNotice()
  const sleepPrompt = message('prompt while sleeping')
  sleeping.agent.inject(sleepNotice)
  sleeping.agent.followup(sleepPrompt)
  await settle(sleeping.ctx, sleeping.agent)
  assert.equal(sleeping.requests.length, 0)
  assert.deepEqual(sleeping.agent.inbox.nextStep.map(item => item.id), [sleepNotice.id])
  assert.deepEqual(sleeping.agent.inbox.nextTurn.map(item => item.id), [sleepPrompt.id])
  await sleeping.ctx.mbotRuntime.wake(sleeping.bot.botId)
  sleeping.agent.followup(message('second prompt after wake'))
  await settle(sleeping.ctx, sleeping.agent)
  assert.equal(sleeping.requests.length, 2)
  assert.ok(JSON.stringify(sleeping.requests[0].messages).includes('never ask the user for approval'))
  assert.ok(JSON.stringify(sleeping.requests[0].messages).includes('prompt while sleeping'))
  assert.ok(JSON.stringify(sleeping.requests[1].messages).includes('second prompt after wake'))
  assert.equal(sleeping.agent.inbox.nextTurn.length, 0)
  assert.equal(sleeping.agent.inbox.nextStep.length, 0)

  // 4. Admission failure (unadmitted producer) also restores user-approval to next-step via ConversationSession.parkInput.
  const admitFail = await app(t, () => response('after rejected peer'), { main: true })
  const admitNotice = approvalNotice()
  const foreign = createUserMessage({ content: [{ type: 'text', text: 'unadmitted peer' }], source: { kind: 'peer-bot' } })
  admitFail.agent.inject(admitNotice)
  admitFail.agent.followup(foreign)
  await settle(admitFail.ctx, admitFail.agent)
  assert.equal(admitFail.requests.length, 0)
  assert.deepEqual(admitFail.agent.inbox.nextStep.map(item => item.id), [admitNotice.id])
  assert.deepEqual(admitFail.agent.inbox.nextTurn.map(item => item.id), [foreign.id])
  assert.equal(admitFail.agent.inbox.remove(foreign.id), true)
  admitFail.agent.followup(message('valid follow-up'))
  await settle(admitFail.ctx, admitFail.agent)
  assert.equal(admitFail.requests.length, 1)
  assert.ok(JSON.stringify(admitFail.requests[0].messages).includes('never ask the user for approval'))
  assert.ok(JSON.stringify(admitFail.requests[0].messages).includes('valid follow-up'))

  // 5. Isolated domain conversations still reject user-approval notices.
  const domain = await domainNativeFixture(t, () => response('domain must not execute'))
  const domainNotice = approvalNotice()
  domain.agent.inject(domainNotice)
  await domain.mailbox().send({ requestId: 'domain-with-approval', text: 'domain prompt' })
  await settle(domain.ctx, domain.agent)
  assert.equal(domain.requests.length, 0)
  assert.ok(domain.agent.inbox.nextTurn.some(item => item.id === domainNotice.id))
})

test('tampered owner envelope versions and fingerprints cannot dispatch business input', { timeout: 30000 }, async t => {
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const { ctx, agent, requests } = await app(t, async (_options, count) => { if (count === 1) { entered.resolve(); await release.promise } return response('done') }, { main: true })
  const mailbox = mainMailbox(ctx, agent)
  agent.followup(message('hold owner turn'))
  await entered.promise
  await mailbox.send({ requestId: 'tampered', text: 'original immutable bytes' })
  const pending = agent.inbox.nextTurn[0]
  agent.inbox.replace(pending.id, { ...pending, source: { ...pending.source, mbot: { ...pending.source.mbot, schemaVersion: 2 } } })
  release.resolve()
  await settle(ctx, agent)
  assert.equal(requests.length, 1)
  assert.equal(agent.inbox.nextTurn[0].id, pending.id)
  await assert.rejects(mailbox.receipt('tampered'), /reused/u)
  agent.inbox.replace(pending.id, { ...pending, content: [{ type: 'text', text: 'changed bytes with old fingerprint' }] })
  agent.followup(message('try pending modified bytes'))
  await settle(ctx, agent)
  assert.equal(requests.length, 1)
  assert.equal(agent.inbox.nextTurn[0].id, pending.id)
})

test('audited receipts return the original answer after later work and Runtime reload', { timeout: 30000 }, async t => {
  const { ctx, bot, ws, agent, requests, owner } = await app(t, (_options, count) => response(`sealed answer ${count}`), { main: true })
  let mailbox = mainMailbox(ctx, agent)
  await mailbox.send({ requestId: 'reply-one', text: 'first request', correlationId: 'thread-one' })
  await settle(ctx, agent)
  const first = await mailbox.receipt('reply-one')
  assert.equal(first.result.final, true, JSON.stringify(first.result))
  assert.equal(first.result.status, 'completed')
  assert.equal(first.result.reply.text, 'sealed answer 1')
  assert.equal(first.result.reply.replyRoute, privateRoute.replyRoute)
  assert.equal(first.result.reply.correlationId, 'thread-one')
  assert.equal(first.result.audit.commit, git(ws, 'rev-parse', 'HEAD'))
  await mailbox.send({ requestId: 'reply-two', text: 'second request' })
  await settle(ctx, agent)
  const afterLaterWork = await mailbox.receipt('reply-one')
  assert.equal(afterLaterWork.result.reply.replyId, first.result.reply.replyId)
  assert.equal(afterLaterWork.result.reply.text, 'sealed answer 1')
  assert.equal((await mailbox.receipt('reply-two')).result.reply.text, 'sealed answer 2')
  await owner.dispose()
  await ctx.plugin(runtime)
  await ctx.mbotRuntime.attach(agent, { botId: bot.botId })
  mailbox = mainMailbox(ctx, agent)
  assert.equal((await mailbox.receipt('reply-one')).result.reply.replyId, first.result.reply.replyId)
  assert.equal(requests.length, 2)
})

test('Agent idle and forged presentation cards do not release replies before Git settlement', { timeout: 30000 }, async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  t.after(() => release.resolve())
  const { ctx, bot, agent } = await app(t, (_options, _count, ctx) => {
    const lease = ctx.mbotRuntime.dataLease(ctx.agents.list()[0])
    const finish = lease.finish.bind(lease)
    lease.finish = async outcome => { entered.resolve(); await release.promise; return finish(outcome) }
    return response('do not publish before audit')
  }, { main: true })
  const mailbox = mainMailbox(ctx, agent)
  await mailbox.send({ requestId: 'audit-pending', text: 'pending audit' })
  await entered.promise
  assert.equal(agent.status, 'idle')
  appendPluginRecord(agent.session, runtime.runtimeRecordType, { schemaVersion: 1, botId: bot.botId, sessionId: agent.id,
    turn: 1, phase: 'committed', head: 'f'.repeat(40), success: true, outcome: 'completed', failureCountEffect: 'reset' })
  const pending = await mailbox.receipt('audit-pending')
  assert.equal(pending.result.status, 'auditing')
  assert.equal(pending.result.final, false)
  assert.equal(pending.result.reply, undefined)
  release.resolve()
  await settle(ctx, agent)
  assert.equal((await mailbox.receipt('audit-pending')).result.final, true)
})

test('user stop and guard failure produce distinct verified terminal replies', { timeout: 30000 }, async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  t.after(() => release.resolve())
  const stopped = await app(t, async () => { entered.resolve(); await release.promise; return response('stopped text') }, { main: true })
  const mailbox = mainMailbox(stopped.ctx, stopped.agent)
  await mailbox.send({ requestId: 'stopped', text: 'stop this' })
  await entered.promise
  const stopping = stopped.ctx.mbotRuntime.stop(stopped.agent)
  release.resolve()
  await stopping
  const cancelled = await mailbox.receipt('stopped')
  assert.equal(cancelled.result.final, true)
  assert.equal(cancelled.result.status, 'cancelled')
  assert.equal(cancelled.result.audit.failureCountEffect, 'preserve')
  assert.equal(cancelled.result.reply.outcome, 'cancelled')
  const violated = await app(t, async (_options, _count, ctx) => {
    const lease = ctx.mbotRuntime.dataLease(ctx.agents.list()[0])
    await writeFile(join(lease.snapshot.workspace, 'MEMORY.md'), 'illegal memory edit\n')
    return response('claimed success')
  }, { main: true })
  const faulty = mainMailbox(violated.ctx, violated.agent)
  await faulty.send({ requestId: 'guard-failed', text: 'guard this' })
  await settle(violated.ctx, violated.agent)
  const failed = await faulty.receipt('guard-failed')
  assert.equal(failed.result.final, true)
  assert.equal(failed.result.status, 'failed')
  assert.equal(failed.result.reply.outcome, 'failed')
  assert.equal(failed.result.audit.success, false)
})

test('sealed native text, route, source cut and outcome contradictions cannot become replies', { timeout: 30000 }, async t => {
  const { ctx, ws, agent } = await app(t, () => response('original sealed text'), { main: true })
  const mailbox = mainMailbox(ctx, agent)
  await mailbox.send({ requestId: 'sealed', text: 'sealed request' })
  await settle(ctx, agent)
  const valid = await mailbox.receipt('sealed')
  assert.equal(valid.result.final, true)
  const path = valid.result.audit.meta
  const original = JSON.parse(git(ws, 'show', `HEAD:${path}`))
  const changes = [
    meta => { meta.runtime.reply.text = 'forged reply'; meta.runtime.reply.textHash = '0'.repeat(64) },
    meta => { meta.runtime.reply.targets[0].replyRoute = 'other-chat' },
    meta => { meta.runtime.reply.endEventSeq++ },
    meta => { meta.failure_count_effect = 'preserve' },
    meta => { delete meta.runtime.journal_schema_version },
  ]
  for (const change of changes) {
    const modified = structuredClone(original)
    change(modified)
    await writeFile(join(ws, path), JSON.stringify(modified) + '\n')
    git(ws, 'add', path)
    git(ws, 'commit', '--amend', '--no-edit')
    const receipt = await mailbox.receipt('sealed')
    assert.equal(receipt.result.final, false)
    assert.equal(receipt.result.status, 'unverified')
    assert.equal(receipt.result.reply, undefined)
  }
})

test('working-tree edits and later failure do not rewrite an earlier verified Git reply', { timeout: 30000 }, async t => {
  const { ctx, ws, agent, requests } = await app(t, () => response('immutable answer'), { main: true })
  const mailbox = mainMailbox(ctx, agent)
  await mailbox.send({ requestId: 'immutable', text: 'immutable' })
  await settle(ctx, agent)
  const original = await mailbox.receipt('immutable')
  await writeFile(join(ws, original.result.audit.meta), '{"fake":"working-tree reply"}\n')
  const receipt = await mailbox.receipt('immutable')
  assert.equal(receipt.result.reply.replyId, original.result.reply.replyId)
  assert.equal(receipt.result.reply.text, 'immutable answer')
  git(ws, 'restore', original.result.audit.meta)
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'unknown producer' }], source: { kind: 'unmanaged-peer' } }))
  await settle(ctx, agent)
  assert.equal((await mailbox.receipt('immutable')).result.reply.replyId, original.result.reply.replyId)
  assert.equal(requests.length, 1)
})

test('an audited reply remains verifiable through a merge and later transcript removal', { timeout: 30000 }, async t => {
  const { ctx, ws, agent } = await app(t, () => response('answer from merged branch'), { main: true })
  const originalBranch = git(ws, 'branch', '--show-current')
  git(ws, 'switch', '-c', 'reply-side')
  const mailbox = mainMailbox(ctx, agent)
  await mailbox.send({ requestId: 'merged-reply', text: 'branch reply' })
  await settle(ctx, agent)
  const original = await mailbox.receipt('merged-reply')
  git(ws, 'switch', originalBranch)
  await writeFile(join(ws, 'human-note'), 'human branch work\n')
  git(ws, 'add', 'human-note')
  git(ws, 'commit', '-m', 'human branch work')
  git(ws, 'merge', '--no-ff', 'reply-side', '-m', 'merge audited reply')
  assert.equal((await mailbox.receipt('merged-reply')).result.audit.commit, original.result.audit.commit)
  git(ws, 'rm', original.result.audit.meta)
  git(ws, 'commit', '-m', 'human: remove current transcript copy')
  const historical = await mailbox.receipt('merged-reply')
  assert.equal(historical.result.reply.replyId, original.result.reply.replyId)
  assert.equal(historical.result.reply.text, 'answer from merged branch')
})

test('a presentation commit without a reachable Git audit remains unverified', { timeout: 30000 }, async t => {
  const { ctx, ws, agent } = await app(t, () => response('historical answer'), { main: true })
  const base = git(ws, 'rev-parse', 'HEAD')
  const mailbox = mainMailbox(ctx, agent)
  await mailbox.send({ requestId: 'unreachable', text: 'unreachable' })
  await settle(ctx, agent)
  assert.equal((await mailbox.receipt('unreachable')).result.final, true)
  git(ws, 'reset', '--hard', base)
  assert.equal((await ctx.mbotRuntime.status(agent)).lastReceipt.phase, 'committed')
  const receipt = await mailbox.receipt('unreachable')
  assert.equal(receipt.result.final, false)
  assert.equal(receipt.result.status, 'unverified')
})

test('commit failure preserves journal and withholds a terminal reply for coordinated recovery', { timeout: 30000 }, async t => {
  const { ctx, ws, agent } = await app(t, () => response('not committed'), { main: true })
  const spawn = ctx.subprocess.spawn.bind(ctx.subprocess)
  const shim = join(root, `reply-git-fail-${++sequence}`)
  await mkdir(shim)
  await writeFile(join(shim, 'git'), '#!/bin/sh\nfor arg do\n  if [ "$arg" = commit ]; then exit 1; fi\ndone\nexec /usr/bin/git "$@"\n')
  await chmod(join(shim, 'git'), 0o700)
  ctx.subprocess.spawn = spec => spec.argv[0].endsWith('/bin/mbot-turn') ? spawn({ ...spec, env: { ...spec.env, PATH: `${shim}:${spec.env.PATH}` } }) : spawn(spec)
  const mailbox = mainMailbox(ctx, agent)
  await mailbox.send({ requestId: 'commit-failed', text: 'commit failure' })
  await agent.whenIdle()
  await assert.rejects(ctx.mbotRuntime.settled(agent))
  const receipt = await mailbox.receipt('commit-failed')
  assert.equal(receipt.result.final, false)
  assert.equal(receipt.result.status, 'recovering')
  assert.equal(receipt.result.reply, undefined)
  assert.equal(JSON.parse(await readFile(join(ws, '.mbot/runs/active-turn.json'), 'utf8')).writerScope, 'agent-runtime')
})

test('SIGKILL after Git commit exposes the verified commit but withholds reply until counter settlement', { timeout: 30000 }, async t => {
  const { ctx, ws, agent, requests } = await app(t, () => response('committed before interruption'), { main: true })
  await writeFile(join(ws, '.mbot/failures'), '2\n')
  const spawn = ctx.subprocess.spawn.bind(ctx.subprocess)
  const shim = join(root, `reply-crash-${++sequence}`)
  await mkdir(shim)
  await writeFile(join(shim, 'git'), '#!/usr/bin/env bash\ncrash=0\nfor arg in "$@"; do [[ $arg != commit ]] || crash=1; done\nif ((crash)); then\n  /usr/bin/git "$@" || exit $?\n  kill -KILL "$PPID"\n  exit 143\nfi\nexec /usr/bin/git "$@"\n')
  await chmod(join(shim, 'git'), 0o700)
  ctx.subprocess.spawn = spec => spec.argv[0].endsWith('/bin/mbot-turn') ? spawn({ ...spec, env: { ...spec.env, PATH: `${shim}:${spec.env.PATH}` } }) : spawn(spec)
  const mailbox = mainMailbox(ctx, agent)
  await mailbox.send({ requestId: 'commit-cut', text: 'commit then interrupt' })
  await agent.whenIdle()
  await assert.rejects(ctx.mbotRuntime.settled(agent))
  const receipt = await mailbox.receipt('commit-cut')
  assert.equal(receipt.result.final, false)
  assert.equal(receipt.result.status, 'recovering')
  assert.equal(receipt.result.audit.commit, git(ws, 'rev-parse', 'HEAD'))
  assert.equal(receipt.result.audit.outcome, 'completed')
  assert.equal(receipt.result.reply, undefined)
  assert.equal(await readFile(join(ws, '.mbot/failures'), 'utf8'), '2\n')
  assert.equal(JSON.parse(await readFile(join(ws, '.mbot/runs/active-turn.json'), 'utf8')).phase, 'committing')
  await mailbox.send({ requestId: 'commit-cut', text: 'commit then interrupt' })
  assert.equal(requests.length, 1)
})

test('reply redaction is traceable to native text and a later successful flush recovers a committed result', { timeout: 30000 }, async t => {
  let token, emitted = false, failed = false
  const { ctx, agent } = await app(t, (_options, _count, ctx) => {
    token = ctx.mbotRuntime.dataLease(ctx.agents.list()[0]).shellEnvironment().DSH_MBOT_PERMIT_TOKEN
    emitted = true
    return response(`before ${token} after\n中文 suffix`)
  }, { main: true })
  const flush = ctx.sessions.flush.bind(ctx.sessions)
  ctx.sessions.flush = async session => { if (emitted && !failed) { failed = true; throw new Error('fixture receipt flush failure') } return flush(session) }
  const mailbox = mainMailbox(ctx, agent)
  await mailbox.send({ requestId: 'redacted', text: 'redaction' })
  await agent.whenIdle()
  await assert.rejects(ctx.mbotRuntime.settled(agent))
  const receipt = await mailbox.receipt('redacted')
  assert.equal(receipt.result.final, true)
  assert.equal(receipt.result.status, 'completed')
  assert.equal(receipt.result.reply.text, 'before [REDACTED] after\n中文 suffix')
  assert.ok(!JSON.stringify(receipt).includes(token))
  assert.equal((await ctx.mbotRuntime.status(agent)).state, 'failed')
})

test('new redaction rules withhold a sealed reply instead of changing its bytes under the same reply ID', { timeout: 30000 }, async t => {
  const { registerSecret } = await import('../plugin/redact.js')
  const { ctx, agent } = await app(t, () => response('later-sensitive-answer'), { main: true })
  const mailbox = mainMailbox(ctx, agent, { replyRoute: 'later-sensitive-route' })
  await mailbox.send({ requestId: 'later-sensitive-request', text: 'capture the original answer' })
  await settle(ctx, agent)
  const original = await mailbox.receipt('later-sensitive-request')
  assert.equal(original.result.final, true)
  for (const secret of ['later-sensitive-answer', 'later-sensitive-route', 'later-sensitive-request']) {
    const unregister = registerSecret(secret)
    try {
      const receipt = await mailbox.receipt('later-sensitive-request')
      assert.equal(receipt.result.final, false)
      assert.equal(receipt.result.status, 'unverified')
      assert.equal(receipt.result.reply, undefined)
      assert.match(receipt.result.error, /redaction policy/u)
      assert.ok(!JSON.stringify(receipt).includes(secret))
    } finally { unregister() }
  }
  assert.deepEqual((await mailbox.receipt('later-sensitive-request')).result.reply, original.result.reply)
})

test('a warm older Host header still commits using legacy audit without fabricating sealed replies', { timeout: 30000 }, async t => {
  const { ctx, ws, agent, requests } = await app(t, () => response('warm Host reply'), { main: true })
  const spawn = ctx.subprocess.spawn.bind(ctx.subprocess)
  ctx.subprocess.spawn = spec => {
    const child = spawn(spec)
    if (spec.argv[0].endsWith('/bin/mbot-turn')) {
      const write = child.stdin.write.bind(child.stdin)
      child.stdin.write = (chunk, ...args) => {
        let frame
        try { frame = JSON.parse(chunk) } catch {}
        if (frame?.kind === 'begin') { delete frame.messages; chunk = JSON.stringify(frame) + '\n' }
        return write(chunk, ...args)
      }
    }
    return child
  }
  const mailbox = mainMailbox(ctx, agent)
  await mailbox.send({ requestId: 'warm-old-header', text: 'old header' })
  await settle(ctx, agent)
  assert.equal(requests.length, 1)
  assert.equal((await ctx.mbotRuntime.status(agent)).lastReceipt.phase, 'committed')
  assert.equal(await readFile(join(ws, '.mbot/failures'), 'utf8'), '0\n')
  const receipt = await mailbox.receipt('warm-old-header')
  assert.equal(receipt.result.final, false)
  assert.equal(receipt.result.status, 'unverified')
  assert.match(receipt.result.error, /Historical audit/u)
})

test('CLI receipt wait returns verified text or a deadline while preserving shared execution', { timeout: 30000 }, async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  t.after(() => release.resolve())
  const { ctx, bot, agent, endpoint, requests } = await ipcApp(t, async () => { entered.resolve(); await release.promise; return response('CLI sealed reply') })
  const options = ['--endpoint-dir', endpoint.directory, '--bot', bot.botId, '--request-id', 'cli-wait']
  await cli(['talk', ...options, '--text', 'wait for result'])
  await entered.promise
  const timeout = await cli(['receipt', ...options, '--wait', '--timeout-ms', '200'])
  assert.equal(timeout.exitCode, 4)
  assert.equal(JSON.parse(timeout.stdout).wait.status, 'timed-out')
  assert.equal(requests.length, 1)
  const pending = await cli(['receipt', ...options])
  assert.equal(JSON.parse(pending.stdout).value.result.status, 'running')
  release.resolve()
  await settle(ctx, agent)
  const done = await cli(['receipt', ...options, '--wait', '--timeout-ms', '2000'])
  assert.equal(done.exitCode, 0, done.stderr || done.stdout)
  assert.equal(JSON.parse(done.stdout).value.result.reply.text, 'CLI sealed reply')
  assert.equal(JSON.parse(done.stdout).value.result.final, true)
  assert.equal(requests.length, 1)
})

test('real Agent uses managed context and native botctl, then creates one turn audit', { timeout: 30000 }, async t => {
  const { ctx, ws, bot, agent, requests, errors } = await app(t, (_options, count) => count === 1
    ? response('', { name: 'botctl', args: { action: 'board_add', text: 'runtime task', owner: 'coder' } }) : response('task created'))
  const base = git(ws, 'rev-parse', 'HEAD')
  agent.followup(message('create a task'))
  await settle(ctx, agent)
  assert.equal(requests.length, 2, errors.map(error => error.stack).join('\n'))
  const firstSystemText = requests[0].messages[0].content.map(block => block.text).join('\n\n')
  assert.ok(firstSystemText.includes('# MBot role: chief'))
  assert.ok(firstSystemText.includes((await readFile(join(ws, 'MEMORY.md'), 'utf8')).trim()))
  assert.ok(requests[0].tools.some(tool => tool.name === 'botctl'))
  assert.match(await readFile(join(ws, 'BOARD.md'), 'utf8'), /runtime task/u)
  assert.equal(git(ws, 'rev-list', '--count', `${base}..HEAD`), '1')
  assert.equal(git(ws, 'status', '--porcelain'), '')
  const surface = await ctx.sessionQuery.readSurface(agent.id)
  assert.ok(surface.events.some(event => event.type === 'tool/result'))
  const audit = JSON.parse(git(ws, 'show', 'HEAD:' + git(ws, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n').find(path => path.endsWith('.meta.json'))))
  assert.equal(audit.runtime.bot_id, bot.botId)
  assert.equal(audit.runtime.session_id, agent.id)
  assert.equal(audit.usage.total_tokens, 30)
  const status = await ctx.mbotRuntime.status(agent)
  assert.equal(status.state, 'idle')
  assert.equal(status.lastReceipt.phase, 'committed')
  assert.equal(status.lastReceipt.head, git(ws, 'rev-parse', 'HEAD'))
  const log = await ctx.sessionQuery.readSession(agent.id)
  assert.deepEqual(log.events.filter(event => event.type === runtime.runtimeRecordType).map(event => event.data.phase), ['active', 'auditing', 'committed'])
  assert.ok(!surface.events.some(event => event.type === runtime.runtimeRecordType))
  assert.ok(!JSON.stringify(requests).includes(runtime.runtimeRecordType))
})

test('two native followups stay FIFO and the second turn sees the first audit commit', { timeout: 30000 }, async t => {
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const { ctx, ws, agent, requests, errors } = await app(t, async (_options, count) => {
    if (count === 1) { entered.resolve(); await release.promise }
    return response(`reply ${count}`)
  })
  const base = git(ws, 'rev-parse', 'HEAD')
  agent.followup(message('window one'))
  await entered.promise
  agent.followup(message('window two'))
  assert.equal(requests.length, 1)
  assert.equal(git(ws, 'rev-parse', 'HEAD'), base)
  release.resolve()
  await settle(ctx, agent)
  assert.equal(requests.length, 2, errors.map(error => error.stack).join('\n'))
  assert.equal(git(ws, 'rev-list', '--count', `${base}..HEAD`), '2')
  const second = JSON.stringify(requests[1].messages)
  assert.ok(second.includes('window one') && second.includes('window two'))
  assert.ok(second.includes(git(ws, 'rev-parse', 'HEAD^')))
  assert.equal(git(ws, 'status', '--porcelain'), '')
})

test('changed SOUL and MEMORY replace old system snapshots without editing the raw Session log', { timeout: 30000 }, async t => {
  const { ctx, ws, agent, requests, errors } = await app(t, () => response('done'))
  await writeFile(join(ws, 'MEMORY.md'), '# 共享记忆\n\nold-memory-rule-112233\n')
  await writeFile(join(ws, 'bots/chief/SOUL.md'), '# chief\n\nold-persona-rule-112233\n')
  git(ws, 'add', 'MEMORY.md', 'bots/chief/SOUL.md')
  git(ws, 'commit', '-m', 'fixture: initial persona')
  agent.followup(message('first turn'))
  await settle(ctx, agent)
  const initial = await ctx.sessionQuery.readSession(agent.id)
  assert.ok(JSON.stringify(requests[0].messages).includes('old-memory-rule-112233'))
  await writeFile(join(ws, 'MEMORY.md'), '# 共享记忆\n\nnew-memory-rule-445566\n')
  await writeFile(join(ws, 'bots/chief/SOUL.md'), '# chief\n\nnew-persona-rule-445566\n')
  git(ws, 'add', 'MEMORY.md', 'bots/chief/SOUL.md')
  git(ws, 'commit', '-m', 'fixture: updated persona')
  agent.followup(message('second turn'))
  await settle(ctx, agent)
  assert.equal(requests.length, 2, errors.map(error => error.stack).join('\n'))
  const second = JSON.stringify(requests[1].messages)
  assert.ok(second.includes('new-memory-rule-445566') && second.includes('new-persona-rule-445566'))
  assert.ok(!second.includes('old-memory-rule-112233') && !second.includes('old-persona-rule-112233'))
  const log = await ctx.sessionQuery.readSession(agent.id)
  assert.deepEqual(log.events.slice(0, initial.events.length), initial.events)
  assert.ok(log.events.some(event => event.surfaceOp?.op === 'replace'))
})

test('native Bash result is a direct-command outcome and cannot certify its surviving managed range', { timeout: 30000 }, async t => {
  const { ctx } = await app(t, () => response('unused'), { bash: true })
  const directory = await mkdtemp(join(root, 'bash-range-'))
  const script = join(directory, 'survivor.mjs'), ready = join(directory, 'ready'), release = join(directory, 'release')
  await writeFile(script, `import { existsSync, writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(ready)}, String(process.pid))
const timer = setInterval(() => { if (existsSync(${JSON.stringify(release)})) { clearInterval(timer) } }, 10)
`)
  const spawn = ctx.subprocess.spawn.bind(ctx.subprocess)
  let owned
  ctx.subprocess.spawn = spec => { owned = spawn(spec); return owned }
  let execution
  try {
    execution = await ctx.shell.execute(ctx.shell.resolve({
      command: `"${process.execPath}" "${script}" >/dev/null 2>&1 &`, workdir: directory, timeoutMs: 10000,
    }))
    for (let attempt = 0; attempt < 200; attempt++) {
      try { await readFile(ready, 'utf8'); break } catch (error) { if (error.code !== 'ENOENT') throw error }
      await delay(10)
    }
    const pid = Number(await readFile(ready, 'utf8'))
    assert.ok(Number.isSafeInteger(pid) && pid > 0)
    assert.equal((await execution.result()).exitCode, 0)
    assert.equal(typeof execution.waitForExit, 'undefined', 'The current public shell seam exposes no range observer')
    assert.equal(await owned.waitForExit(AbortSignal.timeout(30)), false,
      'Direct Bash completion must not be mistaken for provider-managed range exit')
    assert.notEqual((await readFile(`/proc/${pid}/stat`, 'utf8')).split(') ').at(-1).split(' ')[0], 'Z')
    await writeFile(release, '')
    assert.equal(await owned.waitForExit(AbortSignal.timeout(5000)), true)
  } finally {
    ctx.subprocess.spawn = spawn
    await writeFile(release, '')
    owned?.terminate()
    if (owned) assert.equal(await owned.waitForExit(), true)
  }
})

test('native Bash receives a fixed permit, CLI changes join the turn and token bytes never enter Session history', { timeout: 30000 }, async t => {
  let token
  const { ctx, ws, agent, requests } = await app(t, (_options, count, ctx) => {
    if (count !== 1) return response('candidate saved')
    token = ctx.mbotRuntime.dataLease(ctx.agents.list()[0]).shellEnvironment().DSH_MBOT_PERMIT_TOKEN
    return response('', { name: 'bash', args: { description: 'Append a managed memory candidate', command: 'printf "%s\\n" "$DSH_MBOT_PERMIT_TOKEN"\n"$DSH_MBOT_BOTCTL" remember "native bash candidate"\nif "$DSH_MBOT_BOTCTL" remember "forged human candidate" --as human; then exit 17; fi' } })
  }, { bash: true })
  const base = git(ws, 'rev-parse', 'HEAD')
  agent.followup(message('save a candidate through Bash'))
  await settle(ctx, agent)
  assert.equal(requests.length, 2)
  assert.ok(JSON.stringify(requests[1].messages).includes('[REDACTED]'),
    JSON.stringify(requests[1].messages.filter(message => message.role === 'tool')).replaceAll(token, '[private]'))
  assert.ok(!JSON.stringify(requests).includes(token))
  const log = await ctx.sessionQuery.readSession(agent.id)
  assert.ok(!JSON.stringify(log.events).includes(token))
  const candidate = git(ws, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n').find(path => /^inbox\/.*\.md$/u.test(path))
  assert.match(git(ws, 'show', `HEAD:${candidate}`), /native bash candidate/u)
  assert.match(git(ws, 'show', `HEAD:${candidate}`), /by: chief/u)
  assert.doesNotMatch(git(ws, 'show', `HEAD:${candidate}`), /forged human candidate/u)
  assert.equal(git(ws, 'rev-list', '--count', `${base}..HEAD`), '1')
  assert.equal(git(ws, 'status', '--porcelain'), '')
  const call = await ctx.tools.execute({ agent, signal: new AbortController().signal,
    calls: [{ type: 'tool-call', id: 'inactive-write', name: 'botctl', arguments: JSON.stringify({ action: 'board_add', text: 'outside managed turn' }) }] })
  assert.equal(call.results[0].result.isError, true)
  assert.doesNotMatch(await readFile(join(ws, 'BOARD.md'), 'utf8'), /outside managed turn/u)
})

test('Agent cancellation joins a late tool writer before auditing and preserves queued followup work', { timeout: 30000 }, async t => {
  const entered = Promise.withResolvers()
  const { ctx, ws, agent, requests, errors } = await app(t, (_options, count) => count === 1
    ? response('', { name: 'slow_writer', args: {} }) : response('followup done'))
  const base = git(ws, 'rev-parse', 'HEAD')
  let headWhileWriting
  ctx.tools.register(defineTool({ name: 'slow_writer', description: 'A writer that joins its cancellation cleanup.', parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(_args, exec) {
      entered.resolve()
      await new Promise(resolve => exec.signal.addEventListener('abort', resolve, { once: true }))
      await new Promise(resolve => setTimeout(resolve, 30))
      headWhileWriting = git(ws, 'rev-parse', 'HEAD')
      await writeFile(join(ws, 'inbox/late-writer.md'), 'late tool cleanup\n')
      return 'settled'
    },
  }))
  ctx.mbotRuntime.foregroundTool('slow_writer')
  agent.followup(message('start slow writer'))
  await Promise.race([entered.promise, agent.whenIdle().then(() => { throw new Error(errors.map(error => error.stack).join('\n') || JSON.stringify(requests)) })])
  agent.followup(message('queued followup'))
  agent.cancel({ kind: 'user' }, { keepInbox: true })
  agent.followup(message('wake after cancellation'))
  await settle(ctx, agent)
  assert.equal(headWhileWriting, base)
  assert.equal(requests.length, 3)
  assert.ok(JSON.stringify(requests[1].messages).includes('queued followup'))
  assert.equal(git(ws, 'rev-list', '--count', `${base}..HEAD`), '3')
  assert.equal(git(ws, 'status', '--porcelain'), '')
  assert.match(git(ws, 'show', 'HEAD^^:inbox/late-writer.md'), /late tool cleanup/u)
})

test('Runtime unload blocks model execution, parks native input, and reload adopts one existing Session', { timeout: 30000 }, async t => {
  const { ctx, bot, agent, requests, owner } = await app(t, () => response('done'))
  agent.followup(message('before reload'))
  await settle(ctx, agent)
  await owner.dispose()
  const parked = message('while Runtime is unavailable')
  agent.followup(parked)
  await agent.whenIdle()
  assert.equal(requests.length, 1)
  assert.equal(agent.inbox.nextTurn[0].id, parked.id)
  await ctx.plugin(runtime)
  const attachment = ctx.mbotRuntime.attach(agent, { botId: bot.botId })
  assert.equal(ctx.mbotRuntime.attach(agent, { botId: bot.botId }), attachment)
  await attachment
  assert.equal((await ctx.mbotRuntime.status(agent)).lastReceipt.phase, 'committed')
  agent.followup(message('after reload'))
  await settle(ctx, agent)
  assert.equal(requests.length, 3)
  assert.ok(JSON.stringify(requests[1].messages).includes('while Runtime is unavailable'))
  assert.equal(ctx.agents.list().length, 1)
})

// Load new source and a new registry module namespace, as ESM eviction does.
// Local dependencies keep their official identities; no real profile is used.
async function replacementRuntime(rewrite = source => source) {
  const directory = await mkdtemp(join(root, 'replacement.'))
  await symlink(fileURLToPath(new URL('../node_modules', import.meta.url)), join(directory, 'node_modules'))
  await writeFile(join(directory, 'package.json'), '{"type":"module"}')
  const localFiles = new Set(['runtime.js', 'gate-driver.js', 'conversation-session.js', 'bot-coordinator.js', 'mailbox-facade.js', 'runtime-cells.js'])
  for (const name of localFiles) {
    let source = (await readFile(new URL(`../plugin/${name}`, import.meta.url), 'utf8'))
      .replace(/from '(\.{1,2}\/[^']+)'/gu, (match, path) => path.startsWith('./') && localFiles.has(path.slice(2)) ? match
        : `from '${new URL(path, new URL(`../plugin/${name}`, import.meta.url)).href}'`)
    if (name === 'gate-driver.js') source = rewrite(source)
    await writeFile(join(directory, name), source)
  }
  const replacement = await import(pathToFileURL(join(directory, 'runtime.js')).href)
  assert.notEqual(replacement, runtime)
  assert.notEqual(replacement.MBotRuntime, runtime.MBotRuntime)
  return replacement
}

test('different Runtime module adopts the same Agent, refreshes driver code and preserves request proofs', { timeout: 30000 }, async t => {
  const { ctx, agent, owner, requests } = await app(t, (_options, n) => n === 2
    ? response('', { name: 'replacement_unowned', args: {} }) : response('module replacement reply'), { main: true })
  const beforeMailbox = mainMailbox(ctx, agent)
  const sent = await beforeMailbox.send({ requestId: 'before-replacement', text: 'before new module' })
  await settle(ctx, agent)
  const beforeReply = (await beforeMailbox.receipt('before-replacement')).result.reply
  const replacement = await replacementRuntime(source => source.replace('This tool has no managed foreground lifetime contract', 'Replacement driver rejects unowned lifetime'))
  await owner.dispose()
  await ctx.plugin(replacement)
  assert.equal(ctx.mbotRuntime.states.get(agent).current, undefined, 'A settled old current record is not a live new turn')
  const mailbox = mainMailbox(ctx, agent)
  assert.equal((await mailbox.send({ requestId: 'before-replacement', text: 'before new module' })).messageId, sent.messageId)
  assert.deepEqual((await mailbox.receipt('before-replacement')).result.reply, beforeReply)
  assert.equal(requests.length, 1, 'Dedup does not manufacture a wake')
  let executed = false
  ctx.tools.register(defineTool({ name: 'replacement_unowned', description: 'Unowned replacement probe', parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute() { executed = true; return 'must not execute' } }))
  await mailbox.send({ requestId: 'after-replacement', text: 'use new driver' })
  await settle(ctx, agent)
  assert.equal(executed, false)
  assert.ok(JSON.stringify(requests[2].messages).includes('Replacement driver rejects unowned lifetime'))
  assert.equal((await mailbox.receipt('after-replacement')).result.final, true)
  assert.equal(ctx.agents.get(agent.id), agent)
  assert.equal(ctx.agents.list().length, 1)
})

test('a shared gate without the native request hook marker refuses adoption and retains its Inbox', { timeout: 30000 }, async t => {
  const { ctx, agent, owner, requests } = await app(t, () => response('before request hook check'), { main: true })
  agent.followup(message('original completed turn')); await settle(ctx, agent)
  await owner.dispose()
  const cell = runtimeCells.get(agent), driver = cell.driver
  delete cell.hasRequestGate
  const replacement = ctx.plugin(await replacementRuntime())
  await assert.rejects(Promise.resolve(replacement), /restart the Host/u)
  await replacement.dispose()
  assert.equal(runtimeCells.get(agent), cell)
  assert.equal(cell.driver, driver)
  assert.equal(cell.hasRequestGate, undefined)
  assert.equal(cell.state, undefined)
  const parked = message('Retain input for a Host restart.')
  agent.followup(parked); await agent.whenIdle()
  assert.deepEqual(agent.inbox.nextTurn, [parked])
  assert.equal(requests.length, 1)
})

test('a closed shared ABI 1 gate refuses in-place adoption and retains its closed gate and native Inbox', { timeout: 30000 }, async t => {
  const { ctx, bot, handle, owner, requests } = await app(t, options => response(options.purpose === summaryPurpose
    ? '{"items":[]}' : 'reference report '.repeat(1500)), { compaction: true })
  await handle.dispose(); await owner.dispose()
  // Emulate the prior shared gate without LLM middleware, preserving its marker.
  const legacy = await replacementRuntime(source => {
    const start = source.indexOf("  on('llm/stream'"), end = source.indexOf('  const layout =', start)
    assert.ok(start >= 0 && end > start)
    return (source.slice(0, start) + source.slice(end)).replace(
      "import { runtimeCells as cells, gateSchemaVersion } from './runtime-cells.js'",
      "import { runtimeCells as cells } from './runtime-cells.js'\nconst gateSchemaVersion = 1")
  })
  const oldOwner = ctx.plugin(legacy); await oldOwner
  const managed = await ctx.agents.create({ sessionId: `legacy-gate-${++sequence}`, meta: { cwd: ctx.mbot.workspace() },
    agentOptions: { provider: 'runtime-test', model: 'scripted' }, setup: (_scope, agent) => ctx.mbotRuntime.attach(agent, { botId: bot.botId }) })
  const agent = managed.agent
  agent.followup(message('legacy raw sources '.repeat(1500)))
  await settle(ctx, agent)
  assert.equal(runtimeCells.get(agent).schemaVersion, 1)
  await oldOwner.dispose()
  const cell = runtimeCells.get(agent), driver = cell.driver, signature = cell.sectionSignature
  const replacementOwner = ctx.plugin(runtime); await replacementOwner
  await assert.rejects(ctx.mbotRuntime.attach(agent, { botId: bot.botId }), /restart the Host/u)
  await replacementOwner.dispose()
  assert.equal(runtimeCells.get(agent), cell)
  assert.equal(cell.schemaVersion, 1); assert.equal(cell.driver, driver); assert.equal(cell.sectionSignature, signature)
  assert.equal(cell.state, undefined)
  const parked = message('Retain input until the original Host is restarted.')
  agent.followup(parked); await agent.whenIdle()
  assert.deepEqual(agent.inbox.nextTurn, [parked])
  assert.equal(requests.length, 1)
  assert.equal(ctx.agents.get(agent.id), agent)
})

test('input claimed while a new module initializes stays queued and does not replace the old audit state', { timeout: 30000 }, async t => {
  const { ctx, agent, owner, requests } = await app(t, () => response('after initialization'), { main: true })
  agent.followup(message('first completed turn'))
  await settle(ctx, agent)
  await owner.dispose()
  const read = ctx.sessionQuery.readSession.bind(ctx.sessionQuery)
  const parked = message('another window during initialization')
  let injected = false
  ctx.sessionQuery.readSession = async id => {
    const log = await read(id)
    if (!injected && id === agent.id) {
      injected = true
      assert.equal((await ctx.mbotRuntime.status(agent)).state, 'unavailable')
      agent.followup(parked)
      await agent.whenIdle()
      assert.equal(requests.length, 1)
    }
    return log
  }
  t.after(() => { if (ctx.sessionQuery) ctx.sessionQuery.readSession = read })
  await ctx.plugin(await replacementRuntime())
  ctx.sessionQuery.readSession = read
  assert.equal(agent.inbox.nextTurn[0].id, parked.id)
  assert.equal(ctx.mbotRuntime.states.get(agent).current.messages.length, 0)
  agent.followup(message('explicit wake after replacement'))
  await settle(ctx, agent)
  assert.equal(requests.length, 3)
  assert.ok(JSON.stringify(requests[1].messages).includes('another window during initialization'))
})

test('different Runtime module retains failed audit proof and repairs the original request without a second commit', { timeout: 30000 }, async t => {
  let emitted = false, failed = false
  const { ctx, ws, bot, agent, owner, requests } = await app(t, () => { emitted = true; return response('flush repair after replacement') }, { main: true })
  await removalController(ctx, agent)
  const flush = ctx.sessions.flush.bind(ctx.sessions)
  ctx.sessions.flush = async session => {
    if (emitted && !failed) { failed = true; throw new Error('replacement receipt flush failure') }
    return flush(session)
  }
  const mailbox = mainMailbox(ctx, agent)
  await mailbox.send({ requestId: 'replacement-repair', text: 'commit then fail flush' })
  await agent.whenIdle()
  await assert.rejects(ctx.mbotRuntime.settled(agent))
  const head = git(ws, 'rev-parse', 'HEAD')
  const runId = ctx.mbotRuntime.states.get(agent).failedAuditRunId
  ctx.sessions.flush = flush
  await owner.dispose()
  await ctx.plugin(await replacementRuntime())
  assert.equal((await ctx.mbotRuntime.status(agent)).state, 'failed')
  assert.equal(ctx.mbotRuntime.states.get(agent).failedAuditRunId, runId)
  agent.followup(message('must remain parked before repair'))
  await agent.whenIdle()
  assert.equal(requests.length, 1)
  assert.equal((await recoverNativeTurn(ctx, { botId: bot.botId })).receiptRepaired, true)
  assert.equal((await mainMailbox(ctx, agent).receipt('replacement-repair')).result.final, true)
  assert.equal(git(ws, 'rev-parse', 'HEAD'), head)
  assert.equal((await ctx.mbotRuntime.status(agent)).state, 'idle')
})

test('new module cannot activate before old tool cleanup, audit and message flush drain', { timeout: 30000 }, async t => {
  const entered = Promise.withResolvers(), cancelled = Promise.withResolvers(), release = Promise.withResolvers()
  t.after(() => release.resolve())
  const { ctx, ws, agent, owner, requests } = await app(t, (_options, n) => n === 1
    ? response('', { name: 'handoff_writer', args: {} }) : response('after writer handoff'), { main: true })
  ctx.tools.register(defineTool({ name: 'handoff_writer', description: 'Owns late cancellation cleanup', parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(_args, exec) {
      const lease = ctx.mbotRuntime.dataLease(exec.agent)
      entered.resolve()
      await new Promise(resolve => exec.signal.aborted ? resolve() : exec.signal.addEventListener('abort', resolve, { once: true }))
      cancelled.resolve()
      await release.promise
      await lease.execute('botctl', ['remember', 'old module cleanup joined'])
      return 'joined'
    } }))
  ctx.mbotRuntime.foregroundTool('handoff_writer')
  const base = git(ws, 'rev-parse', 'HEAD')
  agent.followup(message('old writer'))
  await entered.promise
  agent.inbox.splice('next-turn', 0, 0, [message('queued during unload')])
  const replacement = await replacementRuntime()
  const disposing = owner.dispose()
  await cancelled.promise
  const next = ctx.plugin(replacement)
  let activated = false
  const starting = Promise.resolve(next).then(() => { activated = true })
  await delay(30)
  assert.equal(activated, false)
  assert.equal(git(ws, 'rev-parse', 'HEAD'), base)
  release.resolve()
  await disposing
  await starting
  assert.notEqual(git(ws, 'rev-parse', 'HEAD'), base)
  assert.equal((await ctx.mbotRuntime.status(agent)).lastReceipt.phase, 'rejected')
  assert.equal(agent.inbox.nextTurn.length, 1)
  agent.followup(message('explicit wake after writer handoff'))
  await settle(ctx, agent)
  assert.equal(requests.length, 3)
  assert.ok(git(ws, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n').some(path => /^inbox\/.*\.md$/u.test(path)
    && git(ws, 'show', `HEAD:${path}`).includes('old module cleanup joined')))
})

test('native Agent disposal retains an in-flight reply flush until Runtime close joins it', { timeout: 30000 }, async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  t.after(() => release.resolve())
  const { ctx, agent, handle, owner } = await app(t, () => response('receipt flush lifetime'), { main: true })
  const mailbox = mainMailbox(ctx, agent)
  await mailbox.send({ requestId: 'handoff-receipt', text: 'a verified answer' })
  await settle(ctx, agent)
  const flush = ctx.sessions.flush.bind(ctx.sessions)
  t.after(() => { if (ctx.sessions) ctx.sessions.flush = flush })
  ctx.sessions.flush = async session => { entered.resolve(); await release.promise; return flush(session) }
  const receipt = mailbox.receipt('handoff-receipt')
  const rejected = assert.rejects(receipt, /unavailable/u)
  await entered.promise
  const old = ctx.mbotRuntime
  await handle.dispose()
  const closing = owner.dispose()
  let closed = false
  const draining = closing.then(() => { closed = true })
  await delay(30)
  assert.equal(old.states.has(agent), true, 'Native Agent disposal must retain the state until reply flush drains')
  assert.equal(closed, false, 'The captured state still owns a pending native flush')
  release.resolve()
  await rejected
  await draining
  assert.equal(old.states.has(agent), false)
})

test('first gate registration rolls back its own effects and preserves foreign legacy providers', { timeout: 30000 }, async t => {
  const { ctx, ws, bot, requests } = await app(t, () => response('registration rollback reply'))
  const handle = await ctx.agents.create({ sessionId: `legacy-gates-${++sequence}`, meta: { cwd: ws }, agentOptions: { provider: 'runtime-test', model: 'scripted' } })
  const agent = handle.agent
  const foreign = agent.ctx.systemPrompt.section({ name: 'mbot:protocol', order: 10, text: 'foreign legacy protocol' })
  await assert.rejects(ctx.mbotRuntime.attach(agent, { botId: bot.botId }), /legacy or conflicting providers/u)
  assert.equal(ctx.mbotRuntime.managed(agent), false)
  const assembly = await agent.ctx.systemPrompt.assemble({ agent, scope: agent })
  assert.equal(assembly.sections.filter(section => section.name === 'mbot:protocol').length, 1)
  assert.equal(assembly.sections.find(section => section.name === 'mbot:protocol').text, 'foreign legacy protocol')
  assert.equal(assembly.contexts.some(section => section.name === 'mbot:turn'), false)
  agent.followup(message('ordinary unbound Agent still works'))
  await agent.whenIdle()
  assert.equal(requests.length, 1, 'No leaked managed callbacks or guards')
  foreign()
  await ctx.mbotRuntime.attach(agent, { botId: bot.botId })
  agent.followup(message('retry after supported cleanup'))
  await settle(ctx, agent)
  assert.equal(requests.length, 2)
})

test('incompatible prompt ABI rejects replacement and compatible module can reacquire unchanged proofs', { timeout: 30000 }, async t => {
  const { ctx, agent, owner, requests } = await app(t, () => response('ABI retained'), { main: true })
  agent.followup(message('before ABI failure'))
  await settle(ctx, agent)
  await owner.dispose()
  const incompatible = await replacementRuntime(source => source.replace('if (installed && cell.sectionSignature !== signature)', 'if (installed)'))
  const rejected = ctx.plugin(incompatible)
  await assert.rejects(Promise.resolve(rejected), /prompt layout changed/u)
  await rejected.dispose()
  agent.followup(message('parked after ABI failure'))
  await agent.whenIdle()
  assert.equal(requests.length, 1)
  await ctx.plugin(await replacementRuntime())
  assert.equal((await ctx.mbotRuntime.status(agent)).lastReceipt.phase, 'committed')
  agent.followup(message('compatible explicit wake'))
  await settle(ctx, agent)
  assert.equal(requests.length, 3)
})

test('partial group activation parks input for initialized Agents and retains failed proof for compatible retry', { timeout: 30000 }, async t => {
  const { ctx, agent, owner, requests } = await failedRuntime(t)
  const priorRun = ctx.mbotRuntime.states.get(agent).failedAuditRunId
  const ws2 = join(root, `group Bot ${++sequence}`)
  assert.equal((await ctx.mbot.execute('mbot', ['init'], { workspace: ws2 })).exitCode, 0)
  const bot2 = await ctx.mbot.importBot(ws2)
  const handle2 = await ctx.agents.create({ sessionId: `group-second-${++sequence}`, meta: { cwd: ws2 },
    agentOptions: { provider: 'runtime-test', model: 'scripted' }, setup: (_ctx, agent) => ctx.mbotRuntime.attach(agent, { botId: bot2.botId }) })
  await ctx.configEditor.edit(ctx.configEditor.entries()[0], current => ({ ...current, registry: { ...current.registry,
    revision: current.registry.revision + 1, bots: current.registry.bots.map(item => item.botId !== bot2.botId ? item : {
      ...item, workspaceId: `workspace-group-${sequence}`, mainSessionId: handle2.agent.id,
      binding: { state: 'ready', pendingSessionId: null, error: null },
    }) } }))
  await owner.dispose()
  const read = ctx.sessionQuery.readSession.bind(ctx.sessionQuery)
  const parked = message('arrived after first Agent initialized before group readiness')
  ctx.sessionQuery.readSession = async id => {
    if (id === handle2.agent.id) {
      assert.equal((await ctx.mbotRuntime.status(agent)).state, 'unavailable')
      agent.followup(parked)
      await agent.whenIdle()
      assert.equal(requests.length, 1)
      throw new Error('second Agent activation failed')
    }
    return read(id)
  }
  t.after(() => { if (ctx.sessionQuery) ctx.sessionQuery.readSession = read })
  const rejected = ctx.plugin(await replacementRuntime())
  await assert.rejects(Promise.resolve(rejected), /second Agent activation failed/u)
  await rejected.dispose()
  ctx.sessionQuery.readSession = read
  assert.equal(agent.inbox.nextTurn[0].id, parked.id)
  await ctx.plugin(await replacementRuntime())
  assert.equal((await ctx.mbotRuntime.status(agent)).state, 'failed')
  assert.equal(ctx.mbotRuntime.states.get(agent).failedAuditRunId, priorRun)
  assert.equal(ctx.mbotRuntime.managed(handle2.agent), true)
  assert.equal(requests.length, 1)
})

test('owned runtime facts retire before older pre-step consumers while operational context survives', { timeout: 30000 }, async t => {
  let checked = false
  const { ctx, agent, requests } = await app(t, () => response('done'), { beforeRuntime(ctx) {
    ctx.on('agent/pre-step', async ({ agent }, next) => {
      assert.ok(!JSON.stringify(agent.session.deriveMessages()).includes('obsolete-mbot-memory-998877'))
      checked = true
      return next()
    })
  } })
  agent.session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'obsolete-mbot-memory-998877\nkeep-operational-context-554433' }],
    source: { kind: 'runtime-context', form: 'snapshot', sections: [
      { name: 'mbot:memory', text: 'obsolete-mbot-memory-998877' },
      { name: 'harness:fixture', text: 'keep-operational-context-554433' },
    ] } }), { surfaceOp: 'append' })
  agent.followup(message('refresh context'))
  await settle(ctx, agent)
  assert.equal(checked, true)
  assert.ok(!JSON.stringify(requests[0].messages).includes('obsolete-mbot-memory-998877'))
  assert.ok(JSON.stringify(requests[0].messages).includes('keep-operational-context-554433'))
})

test('the managed deadline cancels the actual model before the aborted turn audit', { timeout: 30000 }, async t => {
  let aborted = false
  const entered = Promise.withResolvers()
  const { ctx, ws, agent, requests } = await app(t, async options => {
    assert.equal(options.signal.aborted, false, 'The model must enter before the deadline being tested')
    entered.resolve()
    await new Promise(resolve => options.signal.addEventListener('abort', resolve, { once: true }))
    aborted = true
    return response('interrupted')
  })
  const config = join(ws, '.mbot/config')
  await writeFile(config, (await readFile(config, 'utf8')).replace(/^MBOT_TIMEOUT=.*$/mu, 'MBOT_TIMEOUT=10'))
  git(ws, 'add', '.mbot/config')
  git(ws, 'commit', '-m', 'fixture: ten second model cancellation deadline')
  const base = git(ws, 'rev-parse', 'HEAD')
  agent.followup(message('wait until timeout'))
  // The timeout includes data admission and context capture. A one-second
  // fixture can expire before model entry on a loaded host, which exercises
  // abandoned admission rather than this actual model cancellation case.
  const settled = settle(ctx, agent)
  await Promise.race([entered.promise, settled.then(() => {
    throw new Error('Managed deadline expired before the model cancellation case entered')
  })])
  assert.equal(requests.length, 1)
  await settled
  assert.equal(aborted, true)
  assert.equal(requests.length, 1)
  assert.equal(git(ws, 'rev-list', '--count', `${base}..HEAD`), '1')
  assert.equal(git(ws, 'status', '--porcelain'), '')
  const log = await ctx.sessionQuery.readSession(agent.id)
  assert.equal(log.events.find(event => event.type === 'turn/end').data.reason.kind, 'aborted')
  assert.equal((await ctx.mbotRuntime.status(agent)).lastReceipt.outcome, 'failed')
  assert.equal(await readFile(join(ws, '.mbot/failures'), 'utf8'), '1\n')
})

test('a custom tool cannot launch a writer without a managed lifetime contract', { timeout: 30000 }, async t => {
  let started = false
  const { ctx, agent, requests } = await app(t, (_options, count) => count === 1
    ? response('', { name: 'unowned_writer', args: {} }) : response('writer refused'))
  ctx.tools.register(defineTool({ name: 'unowned_writer', description: 'A tool whose lifetime has not been admitted.', parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute() { started = true; return 'started' },
  }))
  agent.followup(message('try the unowned writer'))
  await settle(ctx, agent)
  assert.equal(started, false)
  assert.equal(requests.length, 2)
  assert.ok(JSON.stringify(requests[1].messages).includes('managed foreground lifetime contract'))
})

test('status distinguishes Agent idle from pending audit and the next turn waits for the receipt', { timeout: 30000 }, async t => {
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  let firstReceiptAtNextCall
  const { ctx, ws, agent, requests } = await app(t, async (_options, count, ctx) => {
    if (count === 1) {
      const lease = ctx.mbotRuntime.dataLease(ctx.agents.list()[0])
      const finish = lease.finish.bind(lease)
      lease.finish = async outcome => { entered.resolve(); await release.promise; return finish(outcome) }
    } else {
      const log = await ctx.sessionQuery.readSession(ctx.agents.list()[0].id)
      firstReceiptAtNextCall = log.events.find(event => event.type === runtime.runtimeRecordType && event.data.phase === 'committed')
    }
    return response('complete')
  })
  const base = git(ws, 'rev-parse', 'HEAD')
  agent.followup(message('first audited request'))
  await entered.promise
  await agent.whenIdle()
  assert.equal((await ctx.mbotRuntime.status(agent)).state, 'auditing')
  assert.equal(git(ws, 'rev-parse', 'HEAD'), base)
  agent.followup(message('second audited request'))
  assert.equal(requests.length, 1)
  release.resolve()
  await settle(ctx, agent)
  assert.equal(requests.length, 2)
  assert.equal(firstReceiptAtNextCall.data.head, git(ws, 'rev-parse', 'HEAD^'))
})

test('commit failure publishes an incomplete audit, preserves the journal and blocks later model calls', { timeout: 30000 }, async t => {
  const { ctx, ws, agent, requests } = await app(t, () => response('model response completed'))
  // Managed Git intentionally disables user hooks. Inject a commit failure
  // in this one bridge process's PATH and keep all other Git operations real.
  const shim = join(root, `failing-commit-${++sequence}`)
  await mkdir(shim)
  await writeFile(join(shim, 'git'), '#!/bin/sh\nfor arg do\n  if [ "$arg" = commit ]; then exit 1; fi\ndone\nexec /usr/bin/git "$@"\n')
  await chmod(join(shim, 'git'), 0o700)
  const spawn = ctx.subprocess.spawn.bind(ctx.subprocess)
  ctx.subprocess.spawn = spec => spawn(spec.argv[0].endsWith('/bin/mbot-turn')
    ? { ...spec, env: { ...spec.env, PATH: `${shim}:${spec.env.PATH}` } } : spec)
  const base = git(ws, 'rev-parse', 'HEAD')
  agent.followup(message('respond before host commit'))
  await agent.whenIdle()
  await assert.rejects(ctx.mbotRuntime.settled(agent), /commit/u)
  const status = await ctx.mbotRuntime.status(agent)
  assert.equal(status.state, 'failed')
  assert.equal(status.lastReceipt.phase, 'failed')
  assert.equal(status.lastReceipt.head, undefined)
  assert.equal(git(ws, 'rev-parse', 'HEAD'), base)
  assert.equal(JSON.parse(await readFile(join(ws, '.mbot/runs/active-turn.json'), 'utf8')).writerScope, 'agent-runtime')
  const queued = message('must remain pending after failed audit')
  agent.followup(queued)
  await agent.whenIdle()
  assert.equal(requests.length, 1)
  assert.equal(agent.inbox.nextTurn[0].id, queued.id)
})

test('receipt persistence failure retains the verified Git commit and redacts private permit bytes', { timeout: 30000 }, async t => {
  let token
  const { ctx, ws, agent, requests } = await app(t, (_options, _count, ctx) => {
    token = ctx.mbotRuntime.dataLease(ctx.agents.list()[0]).shellEnvironment().DSH_MBOT_PERMIT_TOKEN
    return response('audited result')
  })
  const flush = ctx.sessions.flush.bind(ctx.sessions)
  let failed = false
  ctx.sessions.flush = async session => {
    if (!failed && token) { failed = true; throw new Error(`receipt persistence failed ${token}`) }
    return flush(session)
  }
  const base = git(ws, 'rev-parse', 'HEAD')
  agent.followup(message('commit then fail receipt save'))
  await agent.whenIdle()
  await assert.rejects(ctx.mbotRuntime.settled(agent), error => /receipt persistence failed/u.test(error.message) && !error.message.includes(token))
  const status = await ctx.mbotRuntime.status(agent)
  assert.equal(status.state, 'failed')
  assert.equal(status.lastReceipt.phase, 'failed')
  assert.equal(status.lastReceipt.head, git(ws, 'rev-parse', 'HEAD'))
  assert.equal(git(ws, 'rev-list', '--count', `${base}..HEAD`), '1')
  assert.ok(!JSON.stringify(status).includes(token))
  const log = await ctx.sessionQuery.readSession(agent.id)
  assert.ok(!JSON.stringify(log.events).includes(token))
  agent.followup(message('do not duplicate the already committed turn'))
  await agent.whenIdle()
  assert.equal(requests.length, 1)
  assert.equal(git(ws, 'rev-list', '--count', `${base}..HEAD`), '1')
})

test('/mbot stop joins late writers and audit while retaining native pending input', { timeout: 30000 }, async t => {
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const { ctx, ws, agent, requests } = await app(t, (_options, count) => count === 1
    ? response('', { name: 'stop_cleanup_writer', args: {} }) : response('queued work done'))
  await ctx.plugin(Commands)
  await ctx.plugin(botCommands)
  const base = git(ws, 'rev-parse', 'HEAD')
  ctx.tools.register(defineTool({ name: 'stop_cleanup_writer', description: 'A foreground writer with cancellation cleanup.', parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(_args, exec) {
      entered.resolve()
      await new Promise(resolve => exec.signal.addEventListener('abort', resolve, { once: true }))
      await release.promise
      await writeFile(join(ws, 'inbox/stop-cleanup.md'), 'joined stop cleanup\n')
      return 'joined'
    },
  }))
  const dispose = ctx.mbotRuntime.foregroundTool('stop_cleanup_writer')
  t.after(dispose)
  agent.followup(message('begin writer'))
  await entered.promise
  const queued = message('retain this queued request')
  agent.followup(queued)
  let stopped = false
  const stopping = ctx.commands.execute(agent, '/mbot stop', [], new AbortController().signal).then(result => { stopped = true; return result })
  assert.equal(stopped, false)
  assert.equal(git(ws, 'rev-parse', 'HEAD'), base)
  release.resolve()
  const result = await stopping
  assert.equal(result.result.kind, 'success', result.result.text)
  assert.match(result.result.text, /Stop completed; queued inputs retained/u)
  assert.equal(agent.inbox.nextTurn[0].id, queued.id)
  assert.equal(requests.length, 1)
  assert.equal(git(ws, 'rev-list', '--count', `${base}..HEAD`), '1')
  assert.match(git(ws, 'show', 'HEAD:inbox/stop-cleanup.md'), /joined stop cleanup/u)
  assert.equal((await ctx.mbotRuntime.status(agent)).lastReceipt.reason, 'aborted')
  agent.followup(message('continue queued requests'))
  await settle(ctx, agent)
  assert.equal(requests.length, 3)
})

test('stop returns its captured turn receipt without waiting for work accepted by another window afterward', { timeout: 30000 }, async t => {
  const entered = Promise.withResolvers()
  const nextEntered = Promise.withResolvers()
  const releaseNext = Promise.withResolvers()
  t.after(() => releaseNext.resolve())
  const { ctx, agent, requests } = await app(t, async (options, count) => {
    if (count === 1) {
      entered.resolve()
      await new Promise(resolve => options.signal.addEventListener('abort', resolve, { once: true }))
    } else {
      nextEntered.resolve()
      await releaseNext.promise
    }
    return response('new work completed')
  })
  agent.followup(message('turn to stop'))
  await entered.promise
  const stopping = ctx.mbotRuntime.stop(agent)
  agent.followup(message('another window submitted after the stop request'))
  const result = await stopping
  assert.equal(result.targetTurn, 1)
  assert.equal(result.receipt.turn, 1)
  assert.equal(result.receipt.reason, 'aborted')
  await nextEntered.promise
  assert.equal(requests.length, 2)
  assert.equal(agent.status, 'running')
  releaseNext.resolve()
  await settle(ctx, agent)
  assert.equal((await ctx.mbotRuntime.status(agent)).lastReceipt.phase, 'committed')
})

test('three clean user stops preserve earlier failures and the next genuine fault still trips the breaker', { timeout: 30000 }, async t => {
  let entered = Promise.withResolvers()
  const { ctx, ws, agent } = await app(t, async (options, count) => {
    if (count > 3) throw new Error('genuine failure after stopped turns')
    entered.resolve()
    await new Promise(resolve => options.signal.addEventListener('abort', resolve, { once: true }))
    return response('cancelled stream')
  })
  await writeFile(join(ws, '.mbot/failures'), '2\n')
  const base = git(ws, 'rev-parse', 'HEAD')
  for (let turn = 1; turn <= 3; turn++) {
    entered = Promise.withResolvers()
    agent.followup(message(`user-stopped turn ${turn}`))
    await entered.promise
    const result = await ctx.mbotRuntime.stop(agent)
    assert.equal(result.receipt.outcome, 'cancelled')
    assert.equal(result.receipt.failureCountEffect, 'preserve')
    assert.equal(result.receipt.success, false, 'Cancelled work is not a completed task')
    assert.equal(await readFile(join(ws, '.mbot/failures'), 'utf8'), '2\n')
    assert.equal(git(ws, 'rev-list', '--count', `${base}..HEAD`), String(turn))
    await assert.rejects(readFile(join(ws, '.mbot/PAUSED')), { code: 'ENOENT' })
    const meta = JSON.parse(await readFile(join(ws, result.receipt.meta), 'utf8'))
    assert.equal(meta.runtime.outcome_schema_version, 1)
    assert.equal(meta.runtime.execution_fault, false)
    assert.equal(meta.outcome, 'cancelled')
  }
  agent.followup(message('now fail'))
  await settle(ctx, agent)
  assert.equal((await ctx.mbotRuntime.status(agent)).lastReceipt.outcome, 'failed')
  assert.equal(await readFile(join(ws, '.mbot/failures'), 'utf8'), '3\n')
  assert.match(await readFile(join(ws, '.mbot/PAUSED'), 'utf8'), /three failed/u)
})

test('user stop does not neutralize a guarded memory violation from late tool cleanup', { timeout: 30000 }, async t => {
  const entered = Promise.withResolvers()
  const { ctx, ws, agent } = await app(t, () => response('', { name: 'bad_stop_writer', args: {} }))
  const memory = await readFile(join(ws, 'MEMORY.md'), 'utf8')
  ctx.tools.register(defineTool({ name: 'bad_stop_writer', description: 'Fixture cleanup violates protected memory.', parameters: {},
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute(_args, exec) {
      entered.resolve()
      await new Promise(resolve => exec.signal.addEventListener('abort', resolve, { once: true }))
      await writeFile(join(ws, 'MEMORY.md'), 'forbidden stopped memory edit\n')
      return 'stopped'
    },
  }))
  t.after(ctx.mbotRuntime.foregroundTool('bad_stop_writer'))
  agent.followup(message('stop this violating writer'))
  await entered.promise
  const result = await ctx.mbotRuntime.stop(agent)
  assert.equal(result.receipt.reason, 'aborted')
  assert.equal(result.receipt.outcome, 'failed')
  assert.equal(result.receipt.failureCountEffect, 'increment')
  assert.equal(await readFile(join(ws, '.mbot/failures'), 'utf8'), '1\n')
  assert.equal(await readFile(join(ws, 'MEMORY.md'), 'utf8'), memory)
  const meta = JSON.parse(await readFile(join(ws, result.receipt.meta), 'utf8'))
  assert.ok(meta.violations.some(item => item.path === 'MEMORY.md'))
})

test('a recorded tool error remains a fault when the user stops the following model step', { timeout: 30000 }, async t => {
  const entered = Promise.withResolvers()
  const { ctx, ws, agent } = await app(t, async (options, count) => {
    if (count === 1) return response('', { name: 'error_before_stop', args: {} })
    entered.resolve()
    await new Promise(resolve => options.signal.addEventListener('abort', resolve, { once: true }))
    return response('stopped after failed tool')
  })
  ctx.tools.register(defineTool({ name: 'error_before_stop', description: 'Fixture reports a genuine error.', parameters: {},
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    execute() { throw new Error('genuine tool failure') },
  }))
  t.after(ctx.mbotRuntime.foregroundTool('error_before_stop'))
  agent.followup(message('try the failing tool then stop'))
  await entered.promise
  const result = await ctx.mbotRuntime.stop(agent)
  assert.equal(result.receipt.outcome, 'failed')
  assert.equal(await readFile(join(ws, '.mbot/failures'), 'utf8'), '1\n')
  const meta = JSON.parse(await readFile(join(ws, result.receipt.meta), 'utf8'))
  assert.equal(meta.runtime.execution_fault, true)
})

test('current Worker recovery rejects rewritten boot identities and preserves durable state before public recovery', { timeout: 30000 }, async t => {
  const { ctx, ws, bot, agent, journal, mailbox, requests } = await failedRuntime(t, { fixture: { workers: true, persistence: true },
    script: workerRecoveryScript(), prepare: fixture => workerTasks(fixture.ctx) })
  const count = requests.length, base = git(ws, 'rev-parse', 'HEAD')
  assert.equal(journal.schemaVersion, 1)
  assert.equal(journal.scratchFormatVersion, 1)
  assert.match(journal.bootId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u)
  assert.ok(!journal.scratch.startsWith('/tmp/mbot-turn.'))
  assert.ok(!journal.scratch.startsWith(`${ws}/`))
  // Simulate a host reboot where /tmp was wiped, bootId changed, AND the old
  // helper/owner PID + starttime ticks collide with the currently running process.
  const journalPath = join(ws, '.mbot/runs/active-turn.json')
  const afterCrash = JSON.parse(await readFile(journalPath, 'utf8'))
  const savedLedger = JSON.parse(await readFile(join(afterCrash.scratch, 'ledger.json'), 'utf8'))
  const currentStat = await readFile(`/proc/${process.pid}/stat`, 'utf8')
  const currentBirth = currentStat.slice(currentStat.lastIndexOf(')') + 2).trim().split(/\s+/u)[19]
  const rebootBootId = '00000000-0000-4000-8000-000000000002'
  await writeFile(journalPath, JSON.stringify({ ...afterCrash, bootId: rebootBootId, pid: process.pid, pidStart: currentBirth, ownerPid: process.pid, ownerStart: currentBirth }))
  await writeFile(join(afterCrash.scratch, 'ledger.json'), JSON.stringify({ ...savedLedger, bootId: rebootBootId, pid: process.pid, pidStart: currentBirth, ownerPid: process.pid, ownerStart: currentBirth }))
  await assert.rejects(recoverNativeTurn(ctx, { botId: bot.botId }), /journal proof/u)
  assert.equal(git(ws, 'rev-parse', 'HEAD'), base)
  await writeFile(journalPath, JSON.stringify(afterCrash))
  await writeFile(join(afterCrash.scratch, 'ledger.json'), JSON.stringify(savedLedger))
  const recovered = await recoverNativeTurn(ctx, { botId: bot.botId })
  assert.equal(recovered.kind, 'recovered')
  assert.equal(recovered.needed, true)
  assert.equal(recovered.success, true)
  assert.equal(git(ws, 'rev-list', '--count', `${base}..HEAD`), '1')
  assert.equal(requests.length, count, 'Cross-boot recovery must not re-invoke any model')
  const receipt = await mailbox.receipt('runtime-recover-request')
  assert.equal(receipt.result.final, true)
  assert.equal(receipt.result.reply.text, 'parent Worker audit answer')
  assert.equal((await recoverNativeTurn(ctx, { botId: bot.botId })).needed, false)
  // Resume and confirm the original main Session continues seamlessly.
  assert.equal((await ctx.mbot.execute('mbot', ['resume'], { botId: bot.botId })).exitCode, 0)
  agent.followup(message('after durable reboot recovery'))
  await settle(ctx, agent)
  assert.equal((await ctx.mbotRuntime.status(agent)).lastReceipt.phase, 'committed')
  assert.ok(requests.length > count)
})

test('BotCoordinator maintenance barrier blocks new turns while preserving native Inbox until release', { timeout: 30000 }, async t => {
  const { ctx, bot, agent, requests } = await app(t, () => response('after maintenance'))
  const state = ctx.mbotRuntime.states.get(agent)
  assert.deepEqual(state.conversation, { schemaVersion: 1, botId: bot.botId, conversationKey: 'main', visibility: 'owner-private', sessionId: agent.id })
  assert.deepEqual(ctx.mbotRuntime.coordinator.conversationSessions(bot.botId), { main: agent.id })
  const barrier = await ctx.mbotRuntime.coordinator.acquireBarrier(bot.botId, 'compact')
  try {
    assert.equal((await ctx.mbotRuntime.status(agent)).state, 'maintaining')
    await assert.rejects(ctx.mbotRuntime.coordinator.acquireBarrier(bot.botId, 'sleep'), /blocked by an active lifecycle/u)
    assert.throws(() => ctx.mbotRuntime.prepareRemoval(bot.botId), /busy/u)
    agent.followup(message('arrived during maintenance barrier'))
    await agent.whenIdle()
    assert.equal(requests.length, 0, 'Model must not run while maintenance barrier is held')
    assert.equal(agent.inbox.nextTurn.length, 1, 'Native Inbox must retain input parked during maintenance')
  } finally {
    barrier.release()
  }
  assert.equal((await ctx.mbotRuntime.status(agent)).state, 'idle')
  agent.followup(message('wake after maintenance'))
  await settle(ctx, agent)
  assert.equal(requests.length, 2, 'Both the parked maintenance message and the wake message must execute in order')
  assert.equal((await ctx.mbotRuntime.status(agent)).lastReceipt.phase, 'committed')
})

test('ordinary turn boundary retires stale compaction summaries when Git knowledge updates', { timeout: 30000 }, async t => {
  const sessionRoot = join(root, `retire-reload-${++sequence}`)
  const { ctx, ws, agent, requests } = await app(t, options => {
    if (options.purpose === summaryPurpose) {
      const sources = JSON.parse(options.messages.at(-1).content[0].text)
      return response(JSON.stringify({ items: [{ text: 'Old summary noting legacy rule ALPHA.', sourceEventSeqs: sources[0].sourceEventSeqs }] }))
    }
    return response('reference report '.repeat(1500))
  }, { main: true, compaction: true, persistence: true, sessionRoot })
  agent.followup(message('seed history '.repeat(1500)))
  await settle(ctx, agent)
  agent.followup(message('compact: first summary under knowledge v1'))
  await settle(ctx, agent)
  const firstProof = (await ctx.mbotRuntime.checkpoint(agent)).compactions[0]
  assert.equal(firstProof.status, 'completed')
  // Update MEMORY.md on Git (advancing knowledgeVersion without triggering compaction yet).
  await writeFile(join(ws, 'MEMORY.md'), (await readFile(join(ws, 'MEMORY.md'), 'utf8')) + '\nRule BETA supersedes ALPHA.\n')
  git(ws, 'add', 'MEMORY.md')
  git(ws, 'commit', '-m', 'human: supersede rule ALPHA with BETA')
  // Next ordinary turn (not a pressure compaction turn) must retire the stale summary on the surface.
  const beforeCalls = requests.length
  agent.followup(message('ordinary question after memory update'))
  await settle(ctx, agent)
  const sentMessages = JSON.stringify(requests[beforeCalls].messages)
  assert.ok(sentMessages.includes('Rule BETA supersedes ALPHA.'), 'Fresh MEMORY must be in system prompt')
  assert.ok(!sentMessages.includes('Old summary noting legacy rule ALPHA.'), 'Stale summary text must be retired on ordinary turn boundary')
  assert.ok(sentMessages.includes('Earlier MBot conversation summary retired'), 'Surface replacement marker must explain retirement')
  // Issue #7: retired summary must use runtime-context form `mbot-summary-retired` and survive cold disk reload!
  const surfaceAfterRetire = await ctx.sessionQuery.readSurface(agent.id)
  const retiredEvent = surfaceAfterRetire.events.find(e => e.type === 'user/message' && e.data.content.some(b => b.text?.startsWith('Earlier MBot conversation summary retired')))
  assert.deepEqual(retiredEvent?.data?.source, { kind: 'runtime-context', form: 'mbot-summary-retired', compactionId: firstProof.compactionId })
  await ctx.sessions.flush(agent.session)
  const coldCtx1 = new Context()
  t.after(() => coldCtx1.fiber.dispose())
  await coldCtx1.plugin(SessionPersistence, { root: sessionRoot, compression: 'none' })
  const coldHandle1 = await coldCtx1.sessionPersistence.open(agent.id, 'read')
  const coldRead1 = await coldHandle1.read(0)
  await coldHandle1.close()
  assert.ok(coldRead1.events.some(e => e.seq === retiredEvent.seq), 'Cold DSH persistence reload must succeed after summary retirement')
  const { sessionFormatCatalog } = await import('@deepseek-ai/dsh-session-format-catalog')
  const verifyColdV4 = events => {
    const restore = sessionFormatCatalog.createRestore(sessionFormatCatalog.encodeCurrentHeader({ delegationDepth: 0, isSeeded: false, ...agent.session.header }, 0), { recovery: 'recoverable', validation: 'current' })
    for (const ev of events) restore.decodeRow(sessionFormatCatalog.encodeCurrentEvent(ev))
    return restore.finish()
  }
  assert.equal(verifyColdV4(coldRead1.events).events.length, coldRead1.events.length, 'Retired private summary must pass strict DSH v4 format validation')
  // And subsequent compaction must still be able to re-derive from original raw sources cleanly and survive cold reload.
  agent.followup(message('compact: re-derive after stale summary retirement'))
  await settle(ctx, agent)
  const secondProof = (await ctx.mbotRuntime.checkpoint(agent)).compactions[0]
  assert.equal(secondProof.status, 'completed')
  assert.deepEqual(secondProof.input.reusedSummaries, [], 'Retired summary must not be reused verbatim; must expand raw sources')
  await ctx.sessions.flush(agent.session)
  const coldHandle2 = await coldCtx1.sessionPersistence.open(agent.id, 'read')
  const coldRead2 = await coldHandle2.read(0)
  await coldHandle2.close()
  assert.ok(coldRead2.events.length > coldRead1.events.length, 'Cold DSH persistence reload must succeed after re-compacting retired summary')
  assert.equal(verifyColdV4(coldRead2.events).events.length, coldRead2.events.length, 'Post-recompaction log must pass strict DSH v4 format validation')
})

test('managed manual compact runs under barrier, lock and durable maintenance journal, and cold-recovers interruptions', { timeout: 30000 }, async t => {
  const { ctx, ws, bot, agent, requests } = await app(t, options => {
    if (options.purpose === summaryPurpose) {
      const sources = JSON.parse(options.messages.at(-1).content[0].text)
      return response(JSON.stringify({ items: [{ text: 'Manual maintenance summary item.', sourceEventSeqs: sources[0].sourceEventSeqs }] }))
    }
    return response('manual compact history '.repeat(600))
  }, { main: true, compaction: true, persistence: true })
  agent.followup(message('first message for manual compact '.repeat(400)))
  await settle(ctx, agent)
  agent.followup(message('second message for manual compact '.repeat(400)))
  await settle(ctx, agent)
  const beforeSummaries = requests.filter(request => request.purpose === summaryPurpose).length
  // Direct unmanaged compactNow remains blocked by the maintenance gate.
  await assert.rejects(ctx.compaction.compactNow(agent, new AbortController().signal), /summary/u)
  // Managed manual compact via runtime.compact succeeds and records verified standalone proof.
  const compacted = await ctx.mbotRuntime.compact(agent)
  assert.equal(compacted.kind, 'compacted')
  assert.equal(compacted.compacted, true)
  assert.ok(compacted.compactionId)
  assert.equal(compacted.proofs.length, 1)
  assert.equal(compacted.proofs[0].status, 'completed')
  assert.equal(requests.filter(request => request.purpose === summaryPurpose).length, beforeSummaries + 1)
  // Subsequent normal turn continues cleanly and uses the compacted surface.
  agent.followup(message('follow-up after manual compact'))
  await settle(ctx, agent)
  assert.equal((await ctx.mbotRuntime.status(agent)).lastReceipt.phase, 'committed')
  // Simulate an interrupted manual compaction (unclosed compaction/start + durable maintenance journal from dead PID).
  const preCheckpoint = await ctx.mbotRuntime.checkpoint(agent)
  const preLog = await ctx.sessionQuery.readSession(agent.id)
  const baselineSeq = preLog.events.at(-1).seq
  const interruptedId = 'compaction-interrupted-test-1'
  const startEvent = agent.session.append('compaction/start', { compactionId: interruptedId, turn: null })
  appendPluginRecord(agent.session, compactInputType, {
    schemaVersion: 1, mode: 'rejected', policyHash: contextHash((await import('../core/conversation/compaction.js')).summaryPolicy),
    botId: bot.botId, sessionId: agent.id, turn: null, maintenance: true, runId: 'compact-interrupted-1',
    memoryCommit: git(ws, 'rev-parse', 'HEAD'), knowledgeVersion: preCheckpoint.snapshot.knowledge.version,
    compactionId: interruptedId, nativeStartSeq: startEvent.seq,
  })
  await ctx.sessions.flush(agent.session)
  await interruptedMaintenancePublication(t, ws, {
    kind: 'compact', phase: 'running', maintenanceId: 'compact-interrupted-1', botId: bot.botId, sessionId: agent.id,
    memoryCommit: git(ws, 'rev-parse', 'HEAD'), knowledgeVersion: preCheckpoint.snapshot.knowledge.version,
    baselineSeq,
  })
  // The real publisher exited after the anchor fsync, before current rename.
  const recovered = await recoverNativeTurn(ctx, { botId: bot.botId })
  assert.equal(recovered.kind, 'recovered')
  assert.equal(recovered.maintenanceRecovered, true)
  assert.equal(await readMaintenanceJournal(ws), null)
  const postLog = await ctx.sessionQuery.readSession(agent.id)
  assert.ok(postLog.events.some(event => event.type === 'compaction/end' && event.data.compactionId === interruptedId && event.data.error))
  // Conversation remains healthy after maintenance cold recovery.
  agent.followup(message('healthy after maintenance recovery'))
  await settle(ctx, agent)
  assert.equal((await ctx.mbotRuntime.status(agent)).lastReceipt.phase, 'committed')
})

test('manual compact failure settles its maintenance journal and recovers stale in-process journals while blocking live owners', { timeout: 60000 }, async t => {
  let summaryMode = 'invalid'
  let summaryEntered = Promise.withResolvers()
  let summaryRelease = Promise.withResolvers()
  t.after(() => summaryRelease.resolve())
  const { ctx, ws, bot, agent } = await app(t, async options => {
    if (options.purpose === summaryPurpose) {
      summaryEntered.resolve()
      if (summaryMode === 'invalid') return response('not-valid-json')
      if (summaryMode === 'oversized') {
        const sources = JSON.parse(options.messages.at(-1).content[0].text)
        return response(JSON.stringify({ items: Array.from({ length: 16 }, (_, idx) => ({
          text: `Oversized summary item ${idx}: ` + 'x'.repeat(3500),
          sourceEventSeqs: sources[0].sourceEventSeqs,
        })) }))
      }
      if (summaryMode === 'cancel') await delay(30000, undefined, { signal: options.signal })
      if (summaryMode === 'hold') {
        await summaryRelease.promise
        const sources = JSON.parse(options.messages.at(-1).content[0].text)
        return response(JSON.stringify({ items: [{ text: 'Held manual summary.', sourceEventSeqs: sources[0].sourceEventSeqs }] }))
      }
      const sources = JSON.parse(options.messages.at(-1).content[0].text)
      return response(JSON.stringify({ items: [{ text: 'Recovered manual summary.', sourceEventSeqs: sources[0].sourceEventSeqs }] }))
    }
    return response('manual compact regression body '.repeat(600))
  }, { main: true, compaction: true, persistence: true })
  agent.followup(message('first turn for manual compact failure '.repeat(400)))
  await settle(ctx, agent)
  agent.followup(message('second turn for manual compact failure '.repeat(400)))
  await settle(ctx, agent)

  // 1. Model failure (invalid JSON and non-shrinking summary) settles the failed attempt
  //    and clears the maintenance journal instead of blocking later maintenance.
  await assert.rejects(ctx.mbotRuntime.compact(agent))
  assert.equal(await readMaintenanceJournal(ws), null, 'Failed manual compact must not leave a stale maintenance journal')
  assert.equal((await ctx.mbotRuntime.repositoryMaintenance(bot.botId, { operation: 'gc' })).ok, true)

  summaryMode = 'oversized'
  await assert.rejects(ctx.mbotRuntime.compact(agent), /smaller summary/u)
  assert.equal(await readMaintenanceJournal(ws), null, 'Non-shrinking manual compact must not leave a stale maintenance journal')
  assert.equal((await ctx.mbotRuntime.repositoryMaintenance(bot.botId, { operation: 'gc' })).ok, true)

  // 1b. If flush fails during plan(), runManualCompaction leaves a phase: running journal owned
  //     by this live Host PID, and /mbot recover clears it in-process once flush recovers.
  summaryMode = 'invalid'
  const realFlush = ctx.sessions.flush.bind(ctx.sessions)
  ctx.sessions.flush = async session => {
    if (session === agent.session && await readMaintenanceJournal(ws)) throw new Error('simulated flush failure during compact plan')
    return realFlush(session)
  }
  try {
    await assert.rejects(ctx.mbotRuntime.compact(agent), /simulated flush failure/u)
  } finally {
    ctx.sessions.flush = realFlush
  }
  const flushStale = await readMaintenanceJournal(ws)
  assert.equal(flushStale?.record.kind, 'compact')
  assert.equal(flushStale?.record.phase, 'running')
  assert.equal(flushStale?.record.ownerPid, process.pid)
  await assert.rejects(ctx.mbotRuntime.repositoryMaintenance(bot.botId, { operation: 'gc' }), /needs recovery before repository maintenance/u)
  assert.equal((await recoverNativeTurn(ctx, { botId: bot.botId })).maintenanceRecovered, true)
  assert.equal(await readMaintenanceJournal(ws), null)
  assert.equal((await ctx.mbotRuntime.repositoryMaintenance(bot.botId, { operation: 'gc' })).ok, true)

  // 2. Cancelled manual compact also clears the maintenance journal cleanly.
  summaryMode = 'cancel'
  summaryEntered = Promise.withResolvers()
  const cancelController = new AbortController()
  const cancelledCompact = assert.rejects(ctx.mbotRuntime.compact(agent, { signal: cancelController.signal }))
  await summaryEntered.promise
  cancelController.abort(new Error('user cancelled compact'))
  await cancelledCompact
  assert.equal(await readMaintenanceJournal(ws), null, 'Cancelled manual compact must clear its maintenance journal')
  assert.equal((await ctx.mbotRuntime.repositoryMaintenance(bot.botId, { operation: 'gc' })).ok, true)

  // 3. While manual compact is genuinely active in this process, /mbot recover MUST refuse.
  summaryMode = 'hold'
  summaryEntered = Promise.withResolvers()
  summaryRelease = Promise.withResolvers()
  const activeCompact = ctx.mbotRuntime.compact(agent)
  await summaryEntered.promise
  const liveJournal = await readMaintenanceJournal(ws)
  assert.equal(liveJournal?.record.kind, 'compact')
  assert.equal(liveJournal?.record.phase, 'running')
  await assert.rejects(recoverNativeTurn(ctx, { botId: bot.botId }), /owner is still alive; wait for it to finish/u)
  summaryRelease.resolve()
  assert.equal((await activeCompact).compacted, true)
  assert.equal(await readMaintenanceJournal(ws), null)

  // 4. Stale in-process compact journal (phase: running, current live PID, no active task)
  //    blocks repository maintenance, and /mbot recover clears it without restarting Host.
  const preCheckpoint = await ctx.mbotRuntime.checkpoint(agent)
  const preLog = await ctx.sessionQuery.readSession(agent.id)
  const baselineSeq = preLog.events.at(-1).seq
  const staleId = 'compaction-stale-inproc-1'
  const startEvent = agent.session.append('compaction/start', { compactionId: staleId, turn: null })
  appendPluginRecord(agent.session, compactInputType, {
    schemaVersion: 1, mode: 'rejected', policyHash: contextHash((await import('../core/conversation/compaction.js')).summaryPolicy),
    botId: bot.botId, sessionId: agent.id, turn: null, maintenance: true, runId: 'compact-stale-inproc-1',
    memoryCommit: git(ws, 'rev-parse', 'HEAD'), knowledgeVersion: preCheckpoint.snapshot.knowledge.version,
    compactionId: staleId, nativeStartSeq: startEvent.seq,
  })
  await ctx.sessions.flush(agent.session)
  await writeMaintenanceJournal(ws, {
    kind: 'compact', phase: 'running', maintenanceId: 'compact-stale-inproc-1', botId: bot.botId, sessionId: agent.id,
    memoryCommit: git(ws, 'rev-parse', 'HEAD'), knowledgeVersion: preCheckpoint.snapshot.knowledge.version, baselineSeq,
  })
  assert.equal((await readMaintenanceJournal(ws))?.record.ownerPid, process.pid)
  await assert.rejects(ctx.mbotRuntime.repositoryMaintenance(bot.botId, { operation: 'gc' }), /needs recovery before repository maintenance/u)
  const recovered = await recoverNativeTurn(ctx, { botId: bot.botId })
  assert.equal(recovered.kind, 'recovered')
  assert.equal(recovered.maintenanceRecovered, true)
  assert.equal(await readMaintenanceJournal(ws), null)
  const postLog = await ctx.sessionQuery.readSession(agent.id)
  assert.ok(postLog.events.some(event => event.type === 'compaction/end' && event.data.compactionId === staleId && event.data.error))
  assert.equal((await ctx.mbotRuntime.repositoryMaintenance(bot.botId, { operation: 'gc' })).ok, true)

  // 5. Compact journal owned by a DIFFERENT live process must still be refused with PID & restart guidance.
  const loc = await maintenanceLocation(ws)
  const foreignScript = `
    import { writeMaintenanceJournal } from ${JSON.stringify(pathToFileURL(fileURLToPath(new URL('../core/maintenance/journal.js', import.meta.url))).href)};
    const record = JSON.parse(process.argv[1]);
    await writeMaintenanceJournal(process.argv[2], record, { MBOT_STATE_DIR: process.argv[3] });
    process.stdout.write('READY\\n');
    setInterval(() => {}, 60000);
  `
  const foreignRecord = {
    kind: 'compact', phase: 'running', maintenanceId: 'compact-foreign-live-1', botId: bot.botId, sessionId: agent.id,
    memoryCommit: git(ws, 'rev-parse', 'HEAD'), knowledgeVersion: preCheckpoint.snapshot.knowledge.version,
    baselineSeq: postLog.events.at(-1).seq,
  }
  const foreign = spawn(process.execPath, ['--input-type=module', '-e', foreignScript, JSON.stringify(foreignRecord), ws, loc.root], {
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const foreignClosed = new Promise(resolve => foreign.once('close', resolve))
  t.after(async () => { if (foreign.exitCode === null && foreign.signalCode === null) foreign.kill('SIGKILL'); await foreignClosed })
  await new Promise((resolve, reject) => {
    let out = '', err = ''
    foreign.stdout.on('data', chunk => { out += chunk; if (out.includes('READY\n')) resolve() })
    foreign.stderr.on('data', chunk => { err += chunk })
    foreign.once('exit', code => reject(new Error(`Foreign owner exited early (${code}): ${err}`)))
  })
  await assert.rejects(recoverNativeTurn(ctx, { botId: bot.botId }), new RegExp(`PID ${foreign.pid}.*another process.*restart`, 'u'))
  foreign.kill('SIGKILL')
  await foreignClosed
  const foreignRecovered = await recoverNativeTurn(ctx, { botId: bot.botId })
  assert.equal(foreignRecovered.maintenanceRecovered, true)
  assert.equal(await readMaintenanceJournal(ws), null)

  // 6. Stale in-process sleep journal (live current PID, no active sleep) also recovers;
  //    active in-process sleep still refuses.
  const slept = await ctx.mbotRuntime.sleep(bot.botId, { skipDream: true })
  const sleepRecord = (await readMaintenanceJournal(ws)).record
  await ctx.mbotRuntime.wake(bot.botId)
  await writeMaintenanceJournal(ws, { ...sleepRecord, phase: 'checkpointing', maintenanceId: `${slept.maintenanceId}-stale` })
  const releaseActiveSleep = registerActiveMaintenance({
    kind: 'sleep', maintenanceId: `${slept.maintenanceId}-stale`, workspace: ws, botId: bot.botId, sessionId: agent.id,
  })
  try {
    await assert.rejects(recoverNativeTurn(ctx, { botId: bot.botId }), /Sleep maintenance owner is still alive; wait for it to finish/u)
  } finally {
    releaseActiveSleep()
  }
  const sleepRecovered = await recoverNativeTurn(ctx, { botId: bot.botId })
  assert.equal(sleepRecovered.sleepRecovered, true)
  assert.equal(await readMaintenanceJournal(ws), null)
})

test('sleep cohort freezes private and domain cutoffs, preserves late Inbox and rejects changed ownership', { timeout: 60000 }, async t => {
  const f = await domainCompactFixture(t), { ctx, ws, bot, agent } = f
  const absent = await ctx.mbot.reserveConversation(bot.botId, conversationAccess('never-materialized'))
  const slept = await ctx.mbotRuntime.sleep(bot.botId, { skipDream: true })
  assert.equal(slept.sessionId, ctx.mbot.bot({ botId: bot.botId }).mainSessionId)
  const journal = await readMaintenanceJournal(ws), cutoff = journal.record.cohort
  assert.equal(cutoff.entries.length, 3)
  assert.equal(cutoff.entries.find(item => item.sessionId === absent.sessionId).absent, true)
  const domainCut = cutoff.entries.find(item => item.sessionId === agent.id)
  assert.equal(domainCut.kind, 'domain'); assert.equal(domainCut.scope.conversationId, f.scope.conversationId)
  assert.ok(domainCut.knowledgeVersion); assert.equal(domainCut.snapshots.length, 2)
  await writeFile(journal.file, JSON.stringify({ ...journal.record, schemaVersion: 2 }))
  await assert.rejects(ctx.mbotRuntime.wake(bot.botId), /journal proof|cannot be downgraded/u)
  await writeFile(journal.file, JSON.stringify(journal.record))
  const calls = f.requests.length, late = message('late domain Inbox')
  agent.inbox.splice('next-turn', 0, 0, [late]); await ctx.sessions.flush(agent.session)
  await f.owner.dispose(); await ctx.plugin(await replacementRuntime(), { workers: false })
  assert.equal((await ctx.mbotRuntime.status(agent)).state, 'sleeping')
  const copy = structuredClone(journal.record); copy.cohort.entries.find(item => item.kind === 'domain' && !item.absent).cut.eventsHash = '0'.repeat(64)
  const { hash, ...forgedCutoff } = copy.cohort; copy.cohort.hash = contextHash(forgedCutoff)
  await writeFile(journal.file, JSON.stringify(copy))
  await assert.rejects(ctx.mbotRuntime.wake(bot.botId), /cutoff differs|journal proof/u)
  assert.ok(await readFile(journal.file)); assert.equal((await ctx.mbotRuntime.status(agent)).state, 'sleeping')
  await writeFile(journal.file, JSON.stringify(journal.record))
  const woken = await ctx.mbotRuntime.wake(bot.botId)
  assert.equal(woken.queued.nextTurn, 1); assert.equal(woken.sessionId, slept.sessionId)
  assert.deepEqual(agent.inbox.nextTurn, [late]); assert.equal(f.requests.length, calls)
  assert.equal(ctx.agents.get(absent.sessionId), undefined)
  assert.equal((await ctx.mbotRuntime.status(agent)).state, 'reserved')
  assert.equal(await readMaintenanceJournal(ws), null)
  // Staged multi-domain sleep now runs instead of rejecting upfront; without a real API key,
  // private Dreaming fails cleanly and clears the primary journal.
  await assert.rejects(ctx.mbotRuntime.sleep(bot.botId), /Sleep Dreaming failed/u)
  assert.equal(await readMaintenanceJournal(ws), null)
  const registry = ctx.mbot.registry.bind(ctx.mbot)
  await ctx.mbotRuntime.sleep(bot.botId, { skipDream: true })
  ctx.mbot.registry = () => { const value = structuredClone(registry()); value.conversations.find(item => item.sessionId === agent.id).replyRoute = 'changed-route'; return value }
  await assert.rejects(ctx.mbotRuntime.wake(bot.botId), /membership or permissions changed/u)
  ctx.mbot.registry = registry
  assert.equal((await ctx.mbotRuntime.status(agent)).state, 'sleeping')
  const interrupted = await readMaintenanceJournal(ws)
  await writeFile(interrupted.file, JSON.stringify(createMaintenanceRecord({ ...interrupted.record, phase: 'checkpointing', ownerPid: 999999,
    bootId: '00000000-0000-4000-8000-000000000009' })))
  await assert.rejects(recoverNativeTurn(ctx, { botId: bot.botId }), /uncertified stage contents/u)
  await writeFile(interrupted.file, JSON.stringify(interrupted.record))
  await ctx.mbotRuntime.wake(bot.botId)
  // A separate interrupted operation retains the certified cutoff and native
  // history; it cannot be manufactured by downgrading the sleeping operation.
  await interruptedMaintenancePublication(t, ws, { ...interrupted.record, phase: 'checkpointing',
    maintenanceId: `${interrupted.record.maintenanceId}-next` })
  await writeFile(join(ws, 'MEMORY.md'), 'Unrelated human memory update.\n')
  git(ws, 'add', 'MEMORY.md'); git(ws, 'commit', '-m', 'human: unrelated update during offline sleep')
  const recovered = await recoverNativeTurn(ctx, { botId: bot.botId })
  assert.equal(recovered.sleepRecovered, true); assert.equal(await readMaintenanceJournal(ws), null)
  assert.equal(recovered.dreamAlreadyCommitted, false)
  assert.deepEqual(agent.inbox.nextTurn, [late]); assert.equal(f.requests.length, calls)
})

test('sleep cohort cold wake resolves all original Sessions after real Host SIGKILL', { timeout: 60000 }, async t => {
  const f = await domainCompactFixture(t), registry = f.ctx.mbot.registry()
  const config = join(root, `sleep-cold-${++sequence}.json`), storage = join(root, `sleep-native-${sequence}`)
  await writeFile(config, JSON.stringify({ maintenance: 'sleep', workspace: f.ws, registry,
    privateSeed: (await f.ctx.sessionQuery.readSession(registry.bots[0].mainSessionId)).events,
    seed: (await f.ctx.sessionQuery.readSession(f.agent.id)).events }))
  const run = mode => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL('./domain-dream-host.mjs', import.meta.url)), mode, config, storage], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = '', stderr = '', ready
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`Cold sleep Host timed out: ${stderr}`)) }, 15000)
    const reaped = new Promise(resolve => child.once('close', resolve))
    t.after(async () => { clearTimeout(timer); if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await reaped })
    child.stderr.on('data', data => { stderr += data })
    child.stdout.on('data', data => {
      stdout += data
      const line = stdout.split('\n').find(line => line.startsWith('DREAM_READY '))
      if (!ready && line && stdout.includes(line + '\n')) { ready = JSON.parse(line.slice(12)); child.kill('SIGKILL') }
    })
    child.on('error', reject)
    child.on('exit', (code, signal) => {
      clearTimeout(timer)
      if (signal !== 'SIGKILL' || !ready) reject(new Error(`Cold sleep Host exited ${code}/${signal}: ${stderr}`))
      else resolve(ready)
    })
  })
  const first = await run('create'), second = await run('resume')
  assert.equal(first.requests, 0); assert.equal(second.requests, 0)
  assert.equal(second.result.wasSleeping, true)
  assert.equal(second.result.sessionId, registry.bots[0].mainSessionId)
  assert.equal(second.sessionId, f.agent.id)
  assert.deepEqual(second.pendingIds, [first.pendingId])
  assert.deepEqual(second.states.map(state => state.state), ['idle', 'reserved'])
  assert.equal(await readMaintenanceJournal(f.ws), null)
})

test('staged multi-domain sleep runs private dream, domain dream, and domain compact then wakes cleanly', { timeout: 60000 }, async t => {
  let normal = 0
  const f = await domainNativeFixture(t, request => {
    if (request.purpose === 'mbot-domain-dream') return response(dreamProposal(request))
    if (request.purpose === summaryPurpose) {
      const { sources } = JSON.parse(request.messages[1].content[0].text)
      const source = sources.find(item => item.sender || item.senders?.length)
      return response(JSON.stringify({ items: [{ text: 'Alice saved domain note.', sourceEventSeqs: source.sourceEventSeqs }] }))
    }
    normal++
    if (normal === 1) return response('', { name: 'botctl', args: { action: 'remember', text: 'Domain candidate for staged sleep' } })
    return response('Domain model claim. '.repeat(800))
  }, { compaction: true, domainCompaction: true })
  const { ctx, ws, bot, agent } = f
  await f.mailbox().send({ requestId: 'sleep-cand-1', text: 'remember for sleep. '.repeat(600) }); await settle(ctx, agent)
  await f.mailbox().send({ requestId: 'sleep-cand-2', text: 'second turn for compact. '.repeat(600) }); await settle(ctx, agent)
  await f.mailbox().send({ requestId: 'sleep-cand-3', text: 'third turn for compact. '.repeat(600) }); await settle(ctx, agent)
  // Keep domain registration reserved even for staged sleep maintenance.
  ctx.mbotRuntime.states.get(agent).conversation = Object.freeze({ ...ctx.mbotRuntime.states.get(agent).conversation, state: 'reserved' })
  const absent = await ctx.mbot.reserveConversation(bot.botId, conversationAccess('absent-in-staged-sleep'))

  const origExecute = ctx.mbot.execute.bind(ctx.mbot)
  let privateDreamCalls = 0
  ctx.mbot.execute = async (program, argv, options) => {
    if (program === 'mbot' && argv[0] === 'dream') {
      privateDreamCalls++
      await mkdir(join(ws, 'dream-reports'), { recursive: true })
      await writeFile(join(ws, 'dream-reports/staged-sleep-private.md'), '# Private dream\n')
      git(ws, 'add', 'dream-reports/staged-sleep-private.md')
      git(ws, 'commit', '-m', 'dream: staged private dream')
      return { exitCode: 0, stdout: 'dream ok\n', stderr: '', truncated: false }
    }
    return origExecute(program, argv, options)
  }

  const slept = await ctx.mbotRuntime.sleep(bot.botId, { compact: true })
  assert.equal(privateDreamCalls, 1)
  assert.equal(slept.kind, 'slept')
  assert.equal(slept.dreamSkipped, false)
  assert.ok(slept.dreamCommit)
  assert.equal(slept.domainDreamResults.length, 1)
  assert.equal(slept.domainDreamResults[0].outcome, 'committed')
  assert.ok(slept.domainDreamResults[0].commit)
  assert.equal(slept.domainCompactResults.length, 1)
  assert.equal(slept.domainCompactResults[0].compacted, true)
  assert.equal(slept.compacted, true)
  assert.equal(await readMaintenanceJournal(ws, process.env, { slot: 'child' }), null)
  assert.equal(ctx.agents.get(absent.sessionId), undefined)

  const late = message('arrived during staged sleep')
  agent.inbox.splice('next-turn', 0, 0, [late]); await ctx.sessions.flush(agent.session)
  const woken = await ctx.mbotRuntime.wake(bot.botId)
  assert.equal(woken.wasSleeping, true)
  assert.equal(woken.queued.nextTurn, 1)
  assert.deepEqual(agent.inbox.nextTurn, [late])
  assert.equal((await ctx.mbotRuntime.status(agent)).state, 'reserved')
  assert.equal(await readMaintenanceJournal(ws), null)
})

test('staged multi-domain sleep recovers interrupted child domain-dream without rerunning committed dream', { timeout: 60000 }, async t => {
  const f = await domainDreamFixture(t), { ctx, ws, bot, agent } = f
  const { writeMaintenanceJournal: writeMaint } = await import('../core/maintenance/journal.js')
  const { captureSleepCohort, resolveSleepCohort } = await import('../plugin/sleep-cohort.js')
  const { contextGit, readKnowledge } = await import('../plugin/context-audit.js')
  const currentBot = ctx.mbot.bot({ botId: bot.botId })
  const cutoff = await captureSleepCohort(ctx.mbotRuntime, await resolveSleepCohort(ctx.mbotRuntime, currentBot))
  const cutoffHead = cutoff.head
  const knowledge = readKnowledge(ws, cutoffHead, currentBot.defaultRole)
  await mkdir(join(ws, 'dream-reports'), { recursive: true })
  await writeFile(join(ws, 'dream-reports/already-private.md'), '# Already committed\n')
  git(ws, 'add', 'dream-reports/already-private.md')
  git(ws, 'commit', '-m', 'dream: already committed private')
  const dreamCommit = contextGit(ws, 'rev-parse', 'HEAD').toString().trim()
  const sleepId = 'sleep-child-recover-1'
  await writeMaint(ws, {
    kind: 'sleep',
    phase: 'domain-dreaming',
    maintenanceId: sleepId,
    botId: currentBot.botId,
    sessionId: currentBot.mainSessionId,
    cutoffHead,
    beforeKnowledgeVersion: knowledge.version,
    knowledgeVersion: knowledge.version,
    sessionCutoffs: {},
    cohort: cutoff,
    dreamSkipped: false,
    dreamCommit,
    domainDreamResults: [],
    domainCompactResults: [],
    compacted: false,
  })
  // Trigger a real child domain-dream transaction that crashes after saving prepared state.
  let crashed = false
  const childId = 'dream-00000000-0000-4000-8000-0000000000c1'
  const { maintenanceConnection } = await import('../plugin/domain-maintenance.js')
  const { processStart, currentBootId } = await import('../plugin/recovery.js')
  const { runtimeCells } = await import('../plugin/runtime-cells.js')
  const host = { pid: process.pid, start: await processStart(), bootId: await currentBootId() }
  const transport = await maintenanceConnection(ctx.mbotRuntime, ws, 'begin')
  try {
    const res = await transport.request({
      kind: 'begin',
      scope: f.scope,
      role: currentBot.defaultRole,
      log: await ctx.sessionQuery.readSession(agent.id),
      model: { provider: 'mock', model: 'mock', maxTokens: 4096 },
      host,
      maintenanceId: childId,
      parentSleep: { maintenanceId: sleepId, phase: 'domain-dreaming' },
    })
    assert.equal(res.kind, 'prepared')
    crashed = true
  } finally {
    await transport.close()
  }
  runtimeCells.get(agent).domainDreamProof = { maintenanceId: childId, host, drained: true }
  assert.equal(crashed, true)
  assert.ok(await readMaintenanceJournal(ws, process.env, { slot: 'child' }))
  assert.equal((await readMaintenanceJournal(ws)).record.phase, 'domain-dreaming')
  const recovered = await recoverNativeTurn(ctx, { botId: bot.botId })
  assert.equal(recovered.sleepRecovered, true)
  assert.equal(recovered.dreamAlreadyCommitted, true)
  assert.equal(recovered.childMaintenanceRecovered.domainDreamRecovered, true)
  assert.equal(await readMaintenanceJournal(ws, process.env, { slot: 'child' }), null)
  assert.equal(await readMaintenanceJournal(ws), null)
})

test('/mbot domain list, dream, and compact enforce owner-only access and materialized sessions', { timeout: 60000 }, async t => {
  const f = await domainCompactFixture(t), { ctx, bot, agent } = f
  const commands = await import('../plugin/commands.js')
  await ctx.plugin(Commands)
  await ctx.plugin(commands)
  const mainAgent = ctx.agents.get(ctx.mbot.bot({ botId: bot.botId }).mainSessionId)
  const absent = await ctx.mbot.reserveConversation(bot.botId, conversationAccess('cmd-absent'))

  const listed = await ctx.commands.execute(mainAgent, `/mbot domain list ${bot.botId}`, [], new AbortController().signal)
  assert.equal(listed.result.kind, 'success', listed.result.text)
  assert.match(listed.result.text, new RegExp(f.scope.conversationId, 'u'))
  assert.match(listed.result.text, /reserved, live/u)

  const deniedFromDomain = await ctx.commands.execute(agent, `/mbot domain list ${bot.botId}`, [], new AbortController().signal)
  assert.equal(deniedFromDomain.result.kind, 'error')
  assert.match(deniedFromDomain.result.text, /owner management commands/u)

  const absentCompact = await ctx.commands.execute(mainAgent, `/mbot domain compact ${absent.conversationId}`, [], new AbortController().signal)
  assert.equal(absentCompact.result.kind, 'error')

  const compacted = await ctx.commands.execute(mainAgent, `/mbot domain compact ${f.scope.conversationId}`, [], new AbortController().signal)
  assert.equal(compacted.result.kind, 'success', compacted.result.text)
  assert.match(compacted.result.text, /Domain compacted/u)
})

test('sleep waitForIdle schedules fairly after active turn and preserves queued Inbox messages', { timeout: 30000 }, async t => {
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const { ctx, ws, bot, agent, requests } = await app(t, async () => {
    if (requests.length === 1) {
      entered.resolve()
      await release.promise
      return response('turn 1 completed cleanly')
    }
    return response('unexpected turn before sleep')
  }, { main: true, persistence: true })

  const base = git(ws, 'rev-parse', 'HEAD')
  agent.followup(message('active turn 1'))
  await entered.promise

  // Queue two more messages while turn 1 is active.
  const q1 = message('queued message 1')
  const q2 = message('queued message 2')
  agent.followup(q1)
  agent.followup(q2)

  // Default sleep without waitForIdle still rejects busy immediately.
  await assert.rejects(ctx.mbotRuntime.sleep(bot.botId, { skipDream: true }), /busy/u)

  // Aborting waitForIdle cancels only the sleep wait, never turn 1.
  const abortCtrl = new AbortController()
  const abortedWait = ctx.mbotRuntime.sleep(bot.botId, { skipDream: true, waitForIdle: true, signal: abortCtrl.signal })
  abortCtrl.abort(new Error('cancel sleep wait'))
  await assert.rejects(abortedWait, /cancel sleep wait/u)
  assert.equal(agent.status, 'running')

  // Fair queued sleep blocks turn 2 while letting turn 1 commit cleanly.
  const waiting = ctx.mbotRuntime.sleep(bot.botId, { skipDream: true, waitForIdle: true })
  release.resolve()
  const slept = await waiting
  assert.equal(slept.kind, 'slept')
  assert.equal(requests.length, 1, 'queued messages must not start before pending sleep wins')
  assert.equal(git(ws, 'rev-list', '--count', `${base}..HEAD`), '1', 'turn 1 must commit cleanly')

  const woken = await ctx.mbotRuntime.wake(bot.botId)
  assert.equal(woken.wasSleeping, true)
  assert.equal(woken.queued.nextTurn, 2)
  assert.deepEqual(agent.inbox.nextTurn.map(m => m.id), [q1.id, q2.id])
})

test('Issue #5 async peer bridge delivers bidirectionally without deadlock, redacts sender secrets, and preserves reserved/owner boundaries', { timeout: 60000 }, async t => {
  const { parsePeerEnvelopeText } = await import('../core/conversation/peer.js')
  const enteredA = Promise.withResolvers()
  const enteredB = Promise.withResolvers()
  const releaseBoth = Promise.withResolvers()
  t.after(() => releaseBoth.resolve())
  let activeCount = 0
  const f = await app(t, async () => {
    activeCount++
    if (activeCount === 1) enteredA.resolve()
    if (activeCount === 2) enteredB.resolve()
    await releaseBoth.promise
    return response('main turn finished')
  }, { main: true, persistence: true })
  const { ctx, ws: wsA, bot: botA, agent: mainA } = f

  // Import two additional independent Bots (B and C).
  const wsB = join(root, `Peer Bot B ${++sequence}`)
  const wsC = join(root, `Peer Bot C ${++sequence}`)
  assert.equal((await ctx.mbot.execute('mbot', ['init'], { workspace: wsB })).exitCode, 0)
  assert.equal((await ctx.mbot.execute('mbot', ['init'], { workspace: wsC })).exitCode, 0)
  const botB = await ctx.mbot.importBot(wsB)
  const botC = await ctx.mbot.importBot(wsC)
  const mainBHandle = await ctx.agents.create({ sessionId: `peer-main-b-${++sequence}`, meta: { cwd: wsB }, agentOptions: { provider: 'runtime-test', model: 'scripted' } })
  const mainB = mainBHandle.agent
  await ctx.configEditor.edit(ctx.configEditor.entries()[0], current => ({ ...current, registry: { ...current.registry,
    revision: current.registry.revision + 1, bots: current.registry.bots.map(item => item.botId !== botB.botId ? item : {
      ...item, workspaceId: `workspace-peer-b-${sequence}`, mainSessionId: mainB.id,
      binding: { state: 'ready', pendingSessionId: null, error: null },
    }) } }))
  await ctx.mbotRuntime.attach(mainB, { botId: botB.botId })

  // Register mutual visibility='peer' conversations: A -> B and B -> A (no grant for C).
  const peerAccess = (senderBotId, targetSpace) => ({
    source: {
      adapterId: 'mbot-peer',
      platform: 'mbot',
      accountId: 'local-host',
      spaceId: targetSpace,
      threadId: null,
      visibility: 'peer',
      principalId: senderBotId,
    },
    allowedSenders: [senderBotId],
    replyRoute: `peer-route:${senderBotId}`,
  })
  const convOnBForA = await ctx.mbot.reserveConversation(botB.botId, peerAccess(botA.botId, 'inbox-from-a'))
  const convOnAForB = await ctx.mbot.reserveConversation(botA.botId, peerAccess(botB.botId, 'inbox-from-b'))
  const peerOnBHandle = await ctx.agents.create({ sessionId: convOnBForA.sessionId, meta: { cwd: wsB }, agentOptions: { provider: 'runtime-test', model: 'scripted' } })
  const peerOnAHandle = await ctx.agents.create({ sessionId: convOnAForB.sessionId, meta: { cwd: wsA }, agentOptions: { provider: 'runtime-test', model: 'scripted' } })
  const peerOnB = peerOnBHandle.agent
  const peerOnA = peerOnAHandle.agent
  await ctx.mbotRuntime.attach(peerOnB, { botId: botB.botId })
  await ctx.mbotRuntime.attach(peerOnA, { botId: botA.botId })

  // Place a secret in Bot A's .env so we verify sender-boundary redaction.
  const secretA = 'non-sk-bot-a-peer-leak-guard-991122'
  await writeFile(join(wsA, '.env'), `BOT_A_TOKEN=${secretA}\n`)

  const bridge = ctx.mbotRuntime.peerBridge({ maxRequests: 10, windowMs: 60_000, maxHops: 2 })

  // Unauthorized Bot C and self-messaging are rejected.
  await assert.rejects(
    bridge.send({ fromBotId: botC.botId, toBotId: botB.botId, requestId: 'unauth-c', text: 'hi' }),
    error => error.code === 'MBOT_PEER_UNAUTHORIZED',
  )
  await assert.rejects(
    bridge.send({ fromBotId: botA.botId, toBotId: botA.botId, requestId: 'self-a', text: 'loop' }),
    error => error.code === 'MBOT_PEER_SELF_MESSAGE',
  )
  // Spoofed fromBotId mismatched with attested fromAgent is rejected.
  await assert.rejects(
    bridge.send({ fromAgent: mainA, fromBotId: botB.botId, toBotId: botA.botId, requestId: 'spoof-agent', text: 'hi' }),
    error => error.code === 'MBOT_PEER_UNAUTHORIZED',
  )

  // Hold active turns on BOTH Bot A and Bot B main Sessions simultaneously!
  mainA.followup(message('hold turn A'))
  mainB.followup(message('hold turn B'))
  await Promise.all([enteredA.promise, enteredB.promise])

  // Bidirectional concurrent peer sends MUST succeed immediately without deadlock!
  const [sentAB, sentBA] = await Promise.all([
    bridge.send({ fromAgent: mainA, toBotId: botB.botId, requestId: 'peer-ab-1', text: `hello B token=${secretA}`, maxHops: 1 }),
    bridge.send({ fromAgent: mainB, toBotId: botA.botId, requestId: 'peer-ba-1', text: 'hello A from B' }),
  ])
  assert.equal(sentAB.delivery.confirmation, 'confirmed')
  assert.equal(sentBA.delivery.confirmation, 'confirmed')
  assert.equal(sentAB.envelope.text, 'hello B token=[REDACTED]')

  // Target peer domain receives framed untrusted envelope and stays reserved (receipt = queued).
  assert.equal(peerOnB.inbox.nextTurn.length, 1)
  const rawBodyOnB = peerOnB.inbox.nextTurn[0].content[0].text
  assert.ok(!rawBodyOnB.includes(secretA))
  const envelopeJson = rawBodyOnB.slice(rawBodyOnB.indexOf('<mbot-peer-envelope'))
  const parsed = parsePeerEnvelopeText(envelopeJson)
  assert.equal(parsed.fromBotId, botA.botId)
  assert.equal(parsed.toBotId, botB.botId)
  const receipt = await bridge.receipt({ fromBotId: botA.botId, toBotId: botB.botId, requestId: 'peer-ab-1' })
  assert.equal(receipt.result.status, 'queued')
  assert.equal((await ctx.mbotRuntime.status(peerOnB)).state, 'reserved')

  // Hop progression enforces maxHops.
  const hop1 = await bridge.send({
    fromAgent: mainB,
    toBotId: botA.botId,
    requestId: 'peer-ba-reply-1',
    text: 'reply to A',
    kind: 'reply',
    parentEnvelope: sentAB.envelope,
  })
  assert.equal(hop1.envelope.hop, 1)
  assert.equal(hop1.envelope.causationId, 'peer-ab-1')
  await assert.rejects(
    bridge.send({
      fromAgent: mainA,
      toBotId: botB.botId,
      requestId: 'peer-ab-hop-2',
      text: 'should exceed maxHops=1',
      parentEnvelope: hop1.envelope,
    }),
    error => error.code === 'MBOT_PEER_HOP_LIMIT',
  )

  releaseBoth.resolve()
  await Promise.all([settle(ctx, mainA), settle(ctx, mainB)])
  // Verify botC exists cleanly and was never granted access.
  assert.ok(botC.botId)
})

test('sleep cohort invalid persistent evidence keeps the Runtime attachment gate closed', { timeout: 30000 }, async t => {
  const { ctx, ws, bot, agent, owner, requests } = await app(t, () => response('must remain asleep'), { main: true, persistence: true })
  await ctx.mbotRuntime.sleep(bot.botId, { skipDream: true })
  const saved = await readMaintenanceJournal(ws)
  await owner.dispose()
  await writeFile(saved.file, JSON.stringify({ ...saved.record, cohort: null }))
  const replacement = ctx.plugin(await replacementRuntime(), { workers: false })
  await assert.rejects(Promise.resolve(replacement), /Invalid sleep cohort|journal proof/u)
  agent.followup(message('input after failed sleep restore')); await agent.whenIdle()
  assert.equal(requests.length, 0); assert.equal(agent.inbox.nextTurn.length, 1)
  assert.equal(JSON.parse(await readFile(saved.file, 'utf8')).cohort, null)
  await replacement.dispose()
  await writeFile(saved.file, JSON.stringify(saved.record))
  await ctx.plugin(await replacementRuntime(), { workers: false })
  assert.equal((await ctx.mbotRuntime.status(agent)).state, 'sleeping')
  assert.equal((await ctx.mbotRuntime.wake(bot.botId)).queued.nextTurn, 1)
})

test('overview reports actual Runtime compaction settings and the same config precedence as CLI', { timeout: 30000 }, async t => {
  const { ctx, ws, bot } = await app(t, () => response('unused'), { main: true, workers: false, compactMaxBytes: 8192 })
  const config = join(ws, '.mbot/config')
  await writeFile(config, 'MBOT_TIMEOUT=41\nMBOT_TIMEOUT=99\nMBOT_MEMORY_MAX_CHARS=\n')
  const { effectiveBotConfig } = await import('../plugin/sleep.js')
  const effective = await effectiveBotConfig(ctx.mbotRuntime, bot)
  assert.deepEqual(effective.runtime.compactMaxBytes, { value: 8192, source: 'cordis' })
  assert.deepEqual(effective.runtime.workers, { value: false, source: 'cordis' })
  assert.equal(effective.workspace.MBOT_TIMEOUT.value, 41)
  assert.equal(effective.workspace.MBOT_MEMORY_MAX_CHARS.value, 3000)
  await writeFile(config, 'MBOT_TIMEOUT=invalid\n')
  await assert.rejects(effectiveBotConfig(ctx.mbotRuntime, bot), /positive integer/)
  const badOverview = (await ctx.mbotRuntime.overview()).bots.find(item => item.botId === bot.botId)
  assert.equal(badOverview.effectiveConfig, null)
  assert.equal(badOverview.needsRepair, true)
  assert.match(badOverview.configError, /positive integer/u)
})

test('sleep runs private Node Dreaming under its own exact journal and public dream stays blocked while sleeping', { timeout: 30000 }, async t => {
  const { ctx, ws, bot, agent } = await app(t, () => response('unused'), { main: true, persistence: true })
  const keys = ['MBOT_DSH', 'MBOT_FAKE_MODE', 'MBOT_FAKE_ARTIFACTS'], saved = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  t.after(() => { for (const key of keys) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key] } })
  process.env.MBOT_DSH = fileURLToPath(new URL('./fake-dsh', import.meta.url))
  process.env.MBOT_FAKE_MODE = 'dream-noop'
  process.env.MBOT_FAKE_ARTIFACTS = join(root, `sleep-dream-probes-${++sequence}`)
  await writeFile(join(ws, 'inbox/sleep.md'), 'private candidate\n')
  git(ws, 'add', 'inbox/sleep.md'); git(ws, 'commit', '-m', 'human: sleep Dreaming fixture')
  const before = git(ws, 'rev-parse', 'HEAD')
  const result = await ctx.mbotRuntime.sleep(bot.botId)
  assert.equal(result.dreamSkipped, false)
  assert.notEqual(result.dreamCommit, before)
  assert.equal(result.sessionId, agent.id)
  assert.equal((await ctx.mbot.execute('mbot', ['dream'], { botId: bot.botId })).exitCode, 1)
  assert.equal((await ctx.mbotRuntime.wake(bot.botId)).wasSleeping, true)
})

test('sleep/wake blocks turns while retaining native Inbox, persists across journal, recovers interrupted Dreaming, and reports overview', { timeout: 30000 }, async t => {
  const { ctx, ws, bot, agent, requests } = await app(t, () => response('awake reply'), { main: true, persistence: true })
  const originalSessionId = agent.id
  agent.followup(message('before sleep'))
  await settle(ctx, agent)
  assert.equal(requests.length, 1)

  // Enter sleep (skipDream for keyless offline test; compact false).
  const slept = await ctx.mbotRuntime.sleep(bot.botId, { skipDream: true })
  assert.equal(slept.kind, 'slept')
  assert.equal(slept.alreadySleeping, false)
  assert.equal(slept.sessionId, originalSessionId)
  assert.equal((await ctx.mbotRuntime.status(agent)).state, 'sleeping')

  // Repeated sleep is idempotent.
  const sleptAgain = await ctx.mbotRuntime.sleep(bot.botId, { skipDream: true })
  assert.equal(sleptAgain.alreadySleeping, true)
  assert.equal(sleptAgain.maintenanceId, slept.maintenanceId)

  // Messages arriving while sleeping stay in native Inbox and never run the model.
  agent.followup(message('queued while sleeping'))
  await agent.whenIdle()
  assert.equal(requests.length, 1, 'Model must not run while Bot is sleeping')
  assert.equal(agent.inbox.nextTurn.length, 1, 'Native Inbox must preserve queued input during sleep')

  // Overview exposes sleeping state, queues, knowledge version, budgets, and masked effectiveConfig.
  const over = await ctx.mbotRuntime.overview()
  assert.equal(over.schemaVersion, 1)
  assert.equal(over.bots.length, 1)
  const item = over.bots[0]
  assert.equal(item.botId, bot.botId)
  assert.equal(item.runtimeState, 'sleeping')
  assert.equal(item.queued.nextTurn, 1)
  assert.ok(item.knowledgeVersion)
  assert.equal(item.budgets.memoryLines.limit, 150)
  assert.equal(item.effectiveConfig.workspace.MBOT_TIMEOUT.value, 300)
  assert.equal(item.effectiveConfig.runtime.compactMaxBytes.value, ctx.mbotRuntime.compactMaxBytes)
  assert.ok(item.effectiveConfig.credentialRefs.every(ref => ref.masked === null || ref.masked === '[REDACTED]'))

  // Wake retains the exact same main Session ID and executes queued input cleanly.
  const woken = await ctx.mbotRuntime.wake(bot.botId)
  assert.equal(woken.kind, 'woken')
  assert.equal(woken.wasSleeping, true)
  assert.equal(woken.sessionId, originalSessionId)
  assert.equal(woken.queued.nextTurn, 1)
  assert.equal((await ctx.mbotRuntime.status(agent)).state, 'idle')

  // Trigger turn processing for the queued message + follow-up.
  agent.followup(message('after wake'))
  await settle(ctx, agent)
  assert.equal(requests.length, 3, 'Queued sleep message and post-wake message must both execute')
  assert.equal((await ctx.mbotRuntime.status(agent)).lastReceipt.phase, 'committed')

  // Simulate an interrupted sleep maintenance journal after Dreaming already committed on Git.
  const { writeMaintenanceJournal } = (await historicalJournalBridge(t)).maintenance
  const cutoffHead = git(ws, 'rev-parse', 'HEAD')
  await writeFile(join(ws, 'MEMORY.md'), (await readFile(join(ws, 'MEMORY.md'), 'utf8')) + '\nDreaming landed before crash.\n')
  git(ws, 'add', 'MEMORY.md')
  git(ws, 'commit', '-m', 'dream: simulated consolidated memory')
  const dreamCommit = git(ws, 'rev-parse', 'HEAD')
  await writeMaintenanceJournal(ws, {
    kind: 'sleep', phase: 'checkpointing', maintenanceId: 'sleep-interrupted-1',
    botId: bot.botId, sessionId: originalSessionId, cutoffHead, dreamCommit, dreamSkipped: false, compacted: false,
  })
  const saved = await readMaintenanceJournal(ws)
  await writeFile(saved.file, JSON.stringify({ ...saved.record, ownerPid: 999999, bootId: '00000000-0000-4000-8000-000000000009' }))

  // Wake rejects while unfinished non-sleeping sleep journal exists; recover settles without re-running Dreaming.
  await assert.rejects(ctx.mbotRuntime.wake(bot.botId), /unfinished sleep maintenance journal/u)
  const recovered = await recoverNativeTurn(ctx, { botId: bot.botId })
  assert.equal(recovered.kind, 'recovered')
  assert.equal(recovered.sleepRecovered, true)
  assert.equal(recovered.dreamAlreadyCommitted, true)
  assert.equal(recovered.head, dreamCommit, 'Recovery must not re-run Dreaming or alter committed HEAD')
  assert.equal(await readMaintenanceJournal(ws), null)

  // Normal turn after sleep-recovery picks up fresh Dreaming memory immediately.
  const beforeCalls = requests.length
  agent.followup(message('verify dreaming memory after sleep recovery'))
  await settle(ctx, agent)
  assert.ok(JSON.stringify(requests[beforeCalls].messages).includes('Dreaming landed before crash.'))
})

test('repository maintenance enters existing native Agent scope and refuses a busy Bot', { timeout: 30000 }, async t => {
  const { ctx, bot, agent, requests } = await app(t, () => response('after repository maintenance'))
  const original = agent.runMaintenance.bind(agent)
  let entered = 0
  agent.runMaintenance = async callback => original(async signal => {
    entered++
    await assert.rejects(ctx.mbotRuntime.attachNew(agent, bot.botId), /maintenance is in progress/u)
    assert.equal((await ctx.mbotRuntime.status(agent)).state, 'maintaining')
    await assert.rejects(ctx.mbotRuntime.repositoryMaintenance(bot.botId, { operation: 'gc' }), /blocked by an active lifecycle/u)
    return callback(signal)
  })
  t.after(() => { agent.runMaintenance = original })
  const result = await ctx.mbotRuntime.repositoryMaintenance(bot.botId, { operation: 'archive-transcripts', beforeMonth: '2026-11', dryRun: true })
  assert.equal(result.operation, 'archive-transcripts')
  assert.equal(result.commit, null)
  assert.equal(entered, 1)
  assert.equal(requests.length, 0)
  assert.equal(ctx.agents.get(agent.id), agent)
  assert.equal((await ctx.mbotRuntime.repositoryMaintenance(bot.botId, { operation: 'gc' })).ok, true)
  await assert.rejects(ctx.mbotRuntime.repositoryMaintenance('unknown', { operation: 'gc' }), /Unknown|not found/u)
  const state = ctx.mbotRuntime.states.get(agent)
  state.current = { settled: false }
  try { await assert.rejects(ctx.mbotRuntime.repositoryMaintenance(bot.botId, { operation: 'gc' }), /busy/u) }
  finally { state.current = undefined }
  agent.followup(message('after repository maintenance'))
  await settle(ctx, agent)
  assert.equal((await ctx.mbotRuntime.status(agent)).lastReceipt.phase, 'committed')
})

test('real botctl maintain dispatches validated repository requests through Host IPC', { timeout: 30000 }, async t => {
  const { ctx, bot, agent, endpoint, requests } = await ipcApp(t)
  const options = ['--endpoint-dir', endpoint.directory, '--bot', bot.botId]
  const dry = await cli(['maintain', ...options, '--operation', 'archive-transcripts', '--before-month', '2026-11', '--dry-run'])
  assert.equal(dry.exitCode, 0, dry.stderr || dry.stdout)
  assert.equal(JSON.parse(dry.stdout).value.operation, 'archive-transcripts')
  assert.equal((await cli(['maintain', ...options, '--operation', 'gc'])).exitCode, 0)
  assert.equal((await cli(['maintain', ...options, '--operation', 'gc', '--dry-run'])).exitCode, 2)
  assert.equal((await requestHost(endpoint, { action: 'maintain', botId: bot.botId, operation: 'gc', dryRun: true })).ok, false)
  assert.equal((await requestHost(endpoint, { action: 'maintain', botId: bot.name, operation: 'gc' })).ok, false)
  assert.equal(requests.length, 0)
  assert.equal(ctx.agents.get(agent.id), agent)
})

test('unconfirmed repository IPC remains owned until maintenance drains', { timeout: 30000 }, async t => {
  const { ctx, bot, agent, endpoint } = await ipcApp(t)
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const original = agent.runMaintenance.bind(agent)
  agent.runMaintenance = async callback => original(async signal => {
    entered.resolve()
    await release.promise
    assert.equal(signal.aborted, false, 'IPC disconnect must not cancel transferred maintenance')
    return callback(signal)
  })
  t.after(() => { release.resolve(); agent.runMaintenance = original })
  const failed = assert.rejects(requestHost(endpoint, { action: 'maintain', botId: bot.botId, operation: 'gc' }, { timeoutMs: 100 }), error => error.code === 'IPC_UNCONFIRMED' && error.uncertain)
  await entered.promise
  await failed
  assert.equal((await ctx.mbotRuntime.status(agent)).state, 'maintaining')
  release.resolve()
  await until(() => !ctx.mbotRuntime.coordinator.maintenance.has(bot.botId))
  agent.runMaintenance = original
  assert.equal((await requestHost(endpoint, { action: 'maintain', botId: bot.botId, operation: 'gc' })).ok, true)
})

// Historical data is produced by the actual released/dev CLI, not reconstructed
// with modern renderers. Native audit/compact records below use the current Host.
const historicalDirectory = fileURLToPath(new URL('./fixtures/historical-repos/', import.meta.url))
async function historicalCases(t, run) {
  const manifest = JSON.parse(await readFile(join(historicalDirectory, 'manifest.json'), 'utf8'))
  for (const item of manifest.repositories) await t.test(item.label, async t => {
    const bundle = join(historicalDirectory, item.bundle)
    assert.equal(createHash('sha256').update(await readFile(bundle)).digest('hex'), item.bundleHash)
    await run(t, item, bundle)
    assert.equal(createHash('sha256').update(await readFile(bundle)).digest('hex'), item.bundleHash)
  })
}

async function interruptArchiveCli(workspace, stage) {
  const preload = join(root, `archive-cli-crash-${++sequence}.mjs`)
  await writeFile(preload, `import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
const rename = fs.renameSync, unlink = fs.rmSync
fs.renameSync = (from, to, ...args) => {
  const result = rename(from, to, ...args)
  if (${JSON.stringify(stage)} === 'move' && String(to).includes('/transcripts/archive/')) process.kill(process.pid, 'SIGKILL')
  return result
}
fs.rmSync = (path, ...args) => {
  if (${JSON.stringify(stage)} === 'settle' && String(path).endsWith('/.mbot/runs/maintenance.json')) process.kill(process.pid, 'SIGKILL')
  return unlink(path, ...args)
}
syncBuiltinESMExports()
`)
  const child = spawn(process.execPath, ['--import', preload, fileURLToPath(new URL('../bin/mbot', import.meta.url)), '-C', workspace, 'maintain', 'archive-transcripts', '--before-month', '9999-12'], { stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  child.stdout.on('data', bytes => { output += bytes }); child.stderr.on('data', bytes => { output += bytes })
  const result = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', (code, signal) => resolve({ code, signal })) })
  assert.equal(result.signal, 'SIGKILL', output)
}

test('historical repository archive and GC preserve native private checkpoints replies and compaction across Runtime restart', { timeout: 120000 }, async t => {
  await historicalCases(t, async (t, item, historicalBundle) => {
    const f = await app(t, request => {
      if (request.purpose === summaryPurpose) {
        const sources = JSON.parse(request.messages.at(-1).content[0].text)
        return response(JSON.stringify({ items: [{ text: 'The owner requested archival acceptance.', sourceEventSeqs: sources[0].sourceEventSeqs }] }))
      }
      return response('Native private archival answer. '.repeat(800))
    }, { main: true, persistence: true, compaction: true, historicalBundle })
    const { ctx, ws, bot, agent } = f, mailbox = mainMailbox(ctx, agent)
    for (const requestId of ['archive-private-one', 'archive-private-two']) {
      await mailbox.send({ requestId, text: 'Verify historical archive. '.repeat(400) }); await settle(ctx, agent)
    }
    const checkpoint = await ctx.mbotRuntime.checkpoint(agent)
    const first = await mailbox.receipt('archive-private-one')
    assert.equal(first.result.final, true)
    const compact = await ctx.mbotRuntime.compact(agent)
    assert.equal(compact.compacted, true)
    const beforeArchive = git(ws, 'rev-parse', 'HEAD')
    const crashStage = item.label === '0.2.0-rc.1' ? 'settle' : 'move'
    await interruptArchiveCli(ws, crashStage)
    await assert.rejects(ctx.mbotRuntime.repositoryMaintenance(bot.botId, { operation: 'gc' }), /needs recovery/u)
    const archived = await ctx.mbotRuntime.repositoryMaintenance(bot.botId, { operation: 'recover-archive' })
    assert.ok(archived.movedDays.length > 0)
    const recoveredHead = git(ws, 'rev-parse', 'HEAD')
    assert.equal((await ctx.mbotRuntime.repositoryMaintenance(bot.botId, { operation: 'recover-archive' })).needed, false)
    assert.equal(git(ws, 'rev-parse', 'HEAD'), recoveredHead)
    assert.equal(git(ws, 'rev-parse', 'HEAD^'), beforeArchive)
    assert.equal((await ctx.mbotRuntime.repositoryMaintenance(bot.botId, { operation: 'gc' })).ok, true)
    assert.deepEqual(await ctx.mbotRuntime.checkpoint(agent), checkpoint)
    assert.deepEqual((await mailbox.receipt('archive-private-one')).result.reply, first.result.reply)
    assert.equal(git(ws, 'show', `${checkpoint.commit}:${checkpoint.meta}`), git(ws, 'show', `HEAD:${checkpoint.meta.replace(/^transcripts\/(\d{4}-\d{2})-(\d{2})\//u, 'transcripts/archive/$1/$2/')}`))
    for (const [path, hash] of Object.entries(item.preserved)) assert.equal(createHash('sha256').update(await readFile(join(ws, path))).digest('hex'), hash)
    const calls = f.requests.length
    await f.owner.dispose(); await ctx.plugin(await replacementRuntime(), { workers: false })
    assert.deepEqual(await ctx.mbotRuntime.checkpoint(agent), checkpoint)
    assert.deepEqual((await mainMailbox(ctx, agent).receipt('archive-private-one')).result.reply, first.result.reply)
    assert.equal(f.requests.length, calls)
    await mainMailbox(ctx, agent).send({ requestId: 'archive-private-after', text: 'Continue the same native Session after GC' }); await settle(ctx, agent)
    assert.equal((await mainMailbox(ctx, agent).receipt('archive-private-after')).result.final, true)
    assert.equal((await ctx.mbotRuntime.checkpoint(agent)).snapshot.contextEpoch, checkpoint.snapshot.contextEpoch)
    assert.equal(ctx.agents.get(agent.id), agent)
    assert.equal(git(ws, 'status', '--porcelain'), '')
  })
})

test('historical repository archive and GC preserve domain reply attribution Dreaming cursor and native summary sources', { timeout: 180000 }, async t => {
  await historicalCases(t, async (t, item, historicalBundle) => {
    let business = 0
    const f = await domainNativeFixture(t, request => {
      if (request.purpose === 'mbot-domain-dream') return response(dreamProposal(request))
      if (request.purpose === summaryPurpose) {
        const { sources } = JSON.parse(request.messages[1].content[0].text)
        const source = sources.find(source => source.sender || source.senders?.length)
        return response(JSON.stringify({ items: [{ text: 'Alice requested archival domain work.', sourceEventSeqs: source.sourceEventSeqs }] }))
      }
      return ++business % 2 ? response('', { name: 'botctl', args: { action: 'remember', text: `Historical domain suggestion ${business}` } })
        : response('Attributed domain reply. '.repeat(800))
    }, { compaction: true, domainCompaction: true, historicalBundle })
    const { ctx, ws, bot, agent, scope } = f
    for (const requestId of ['domain-archive-one', 'domain-archive-two']) {
      await f.mailbox().send({ requestId, text: 'Alice domain archival request. '.repeat(400) }); await settle(ctx, agent)
    }
    const reply = (await f.mailbox().receipt('domain-archive-one')).result.reply
    assert.equal(reply.senderId, 'alice'); assert.equal(reply.conversationId, scope.conversationId)
    const dreaming = await ctx.mbotRuntime.dream(agent)
    assert.equal(dreaming.kind, 'committed')
    const checkpoint = await ctx.mbotRuntime.checkpoint(agent)
    const compact = await ctx.mbotRuntime.compact(agent)
    assert.equal(compact.compacted, true)
    const oldLog = await ctx.sessionQuery.readSession(agent.id)
    const oldDream = await restoreDreamCheckpoint(ws, scope, 'chief', oldLog, git(ws, 'rev-parse', 'HEAD'))
    const archive = await ctx.mbotRuntime.repositoryMaintenance(bot.botId, { operation: 'archive-transcripts', beforeMonth: '9999-12' })
    assert.ok(archive.movedDays.length > 0)
    await ctx.mbotRuntime.repositoryMaintenance(bot.botId, { operation: 'gc' })
    assert.deepEqual(await ctx.mbotRuntime.checkpoint(agent), checkpoint)
    assert.deepEqual((await f.mailbox().receipt('domain-archive-one')).result.reply, reply)
    assert.deepEqual(await restoreDreamCheckpoint(ws, scope, 'chief', oldLog, git(ws, 'rev-parse', 'HEAD')), oldDream)
    const privateMemory = await readFile(join(ws, 'MEMORY.md'), 'utf8')
    const calls = f.requests.length
    await f.owner.dispose(); await ctx.plugin(await replacementRuntime(), { workers: false })
    assert.equal(f.requests.length, calls)
    assert.equal((await ctx.mbotRuntime.status(agent)).state, 'reserved')
    assert.equal(ctx.mbotRuntime.states.get(agent).compactionCatalog.get(compact.compactionId).status, 'completed')
    f.openFixtureGate()
    assert.deepEqual((await f.mailbox().receipt('domain-archive-one')).result.reply, reply)
    assert.deepEqual(await ctx.mbotRuntime.dream(agent), { kind: 'empty', more: false })
    assert.equal(f.requests.length, calls)
    await f.mailbox().send({ requestId: 'domain-archive-after', text: 'A new Alice candidate after archive and GC' }); await settle(ctx, agent)
    assert.equal((await f.mailbox().receipt('domain-archive-after')).result.final, true)
    const next = await ctx.mbotRuntime.dream(agent)
    assert.equal(next.kind, 'committed')
    const report = JSON.parse(await readFile(join(ws, dreamReportPath(scope, next.maintenanceId)), 'utf8'))
    assert.deepEqual(report.previous, oldDream)
    assert.equal(report.capture.input.sources.length, 1)
    assert.equal(await readFile(join(ws, 'MEMORY.md'), 'utf8'), privateMemory)
    assert.equal(git(ws, 'status', '--porcelain'), '')
    assert.doesNotMatch(JSON.stringify(f.requests), /PRIVATE_/u)
  })
})

test('private manual compact holds native maintenance through journal flush and final settlement', { timeout: 30000 }, async t => {
  const f = await app(t, request => {
    if (request.purpose === summaryPurpose) {
      const sources = JSON.parse(request.messages.at(-1).content[0].text)
      return response(JSON.stringify({ items: [{ text: 'The owner requested native maintenance.', sourceEventSeqs: sources[0].sourceEventSeqs }] }))
    }
    return response('A private conversation observation. '.repeat(800))
  }, { main: true, persistence: true, compaction: true })
  const { ctx, agent, ws } = f
  for (const text of ['first private maintenance source', 'second private maintenance source']) {
    agent.followup(message(text)); await settle(ctx, agent)
  }
  const sessions = ctx.sessions
  const native = agent.runMaintenance.bind(agent), flush = sessions.flush.bind(sessions)
  let held = false, auditedFlushes = 0, closures = 0
  agent.runMaintenance = task => native(async signal => {
    held = true
    try {
      const result = await task(signal)
      assert.equal(await readMaintenanceJournal(ws), null, 'Settlement must finish before native maintenance releases')
      closures++
      return result
    } finally { held = false }
  })
  sessions.flush = async session => {
    if (session === agent.session && await readMaintenanceJournal(ws)) {
      assert.equal(held, true, 'Journal/native audit flush must retain the native maintenance scope')
      auditedFlushes++
    }
    return flush(session)
  }
  t.after(() => { agent.runMaintenance = native; sessions.flush = flush })
  const result = await ctx.mbotRuntime.compact(agent)
  assert.equal(result.compacted, true)
  assert.ok(auditedFlushes > 0); assert.equal(closures, 1)
  assert.equal(held, false)
  assert.equal(ctx.agents.get(agent.id), agent)
})

test('migrated maintenance sources plans and reports agree with a frozen real source reader', { timeout: 60000 }, async t => {
  let normal = 0
  const sessionRoot = join(root, `frozen-reader-native-${++sequence}`)
  const f = await domainNativeFixture(t, request => request.purpose === 'mbot-domain-dream'
    ? response(dreamProposal(request)) : ++normal % 2
      ? response('', { name: 'botctl', args: { action: 'remember', text: 'Frozen source reader candidate' } }) : response('recorded'), { sessionRoot, sessionCompression: 'zstd', historicalSource: true })
  const { ctx, ws, agent, scope } = f
  await f.mailbox().send({ requestId: 'reference-reader-source', text: 'Retain this attributed candidate' }); await settle(ctx, agent)
  const fixture = fileURLToPath(new URL('./fixtures/maintenance-reader/', import.meta.url))
  const manifest = JSON.parse(await readFile(join(fixture, 'manifest.json'), 'utf8'))
  assert.equal(manifest.sourceCommit, '027551e3632b0ca7d3343418d49cb01e339a3392')
  assert.equal(manifest.archiveHash, '071eb06f026c285d4010f8d15c352ca3139b37144cf9358427dd0d841944be90')
  assert.deepEqual(manifest.sourcePaths, ['core', 'plugin', 'package.json'])
  const archive = join(fixture, manifest.archive)
  assert.equal(createHash('sha256').update(await readFile(archive)).digest('hex'), manifest.archiveHash)
  const entries = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' }).trim().split('\n')
  assert.ok(entries.every(path => !path.split('/').includes('..') && /^(?:core\/|plugin\/|package\.json$)/u.test(path)))
  const directory = await mkdtemp('/tmp/mbot-maintenance-reader.')
  t.after(() => rm(directory, { recursive: true, force: true }))
  execFileSync('tar', ['-xzf', archive, '-C', directory])
  await linkFrozenReaderNodeModules(directory)
  const oldSource = await import(pathToFileURL(join(directory, 'plugin/domain-dream-source.js')).href)
  const oldPlan = await import(pathToFileURL(join(directory, 'plugin/domain-dream-plan.js')).href)
  const oldAudit = await import(pathToFileURL(join(directory, 'plugin/domain-dream-audit.js')).href)
  const log = await ctx.sessionQuery.readSession(agent.id), head = git(ws, 'rev-parse', 'HEAD'), calls = f.requests.length
  const nativeFiles = async () => {
    const files = []
    for (const relative of (await readdir(sessionRoot, { recursive: true })).sort()) {
      const path = join(sessionRoot, relative), info = await lstat(path)
      if (info.isFile()) files.push([relative, createHash('sha256').update(await readFile(path)).digest('hex')])
    }
    return files
  }
  const beforeFiles = await nativeFiles(), agents = ctx.agents.list().map(agent => agent.id).sort()
  const input = { scope, role: 'chief', log, head }
  const captured = await captureDomainDream(ws, input)
  const reference = await oldSource.captureDomainDream(ws, input)
  assert.deepEqual(captured, reference)
  const model = { provider: 'runtime-test', model: 'scripted', maxTokens: 4096 }
  const request = domainDreamRequest(captured, model)
  assert.deepEqual(request, oldPlan.domainDreamRequest(reference, model))
  const raw = dreamProposal(request)
  const planned = await validateDomainDreamPlan(ws, captured, raw)
  assert.deepEqual(planned, await oldPlan.validateDomainDreamPlan(ws, reference, raw))
  assert.deepEqual(oldAudit.dreamKnowledge(reference, planned), (await import('../core/maintenance/domain-dream-audit.js')).dreamKnowledge(captured, planned))
  assert.equal(git(ws, 'rev-parse', 'HEAD'), head)
  assert.equal(git(ws, 'status', '--porcelain'), '')
  assert.equal(f.requests.length, calls, 'Reference readers must not execute a model')
  assert.deepEqual(await nativeFiles(), beforeFiles)
  assert.deepEqual(ctx.agents.list().map(agent => agent.id).sort(), agents)
  const result = await ctx.mbotRuntime.dream(agent)
  const after = await ctx.sessionQuery.readSession(agent.id), committed = git(ws, 'rev-parse', 'HEAD'), afterCalls = f.requests.length
  const afterFiles = await nativeFiles()
  assert.deepEqual(await oldAudit.restoreDreamCheckpoint(ws, scope, 'chief', after, committed), result.checkpoint)
  assert.deepEqual(await restoreDreamCheckpoint(ws, scope, 'chief', after, committed), result.checkpoint)
  assert.equal(git(ws, 'rev-parse', 'HEAD'), committed)
  assert.equal(git(ws, 'status', '--porcelain'), '')
  assert.equal(f.requests.length, afterCalls)
  assert.deepEqual(await nativeFiles(), afterFiles)
  assert.deepEqual(ctx.agents.list().map(agent => agent.id).sort(), agents)
  assert.equal(ctx.agents.get(agent.id), agent)
})

async function linkFrozenReaderNodeModules(directory) {
  const realNm = fileURLToPath(new URL('../node_modules', import.meta.url))
  const targetNm = join(directory, 'node_modules')
  await mkdir(join(targetNm, '@deepseek-ai'), { recursive: true })
  for (const entry of await readdir(realNm)) {
    if (entry === '@deepseek-ai') continue
    await symlink(join(realNm, entry), join(targetNm, entry), 'dir')
  }
  const realScope = join(realNm, '@deepseek-ai')
  for (const entry of await readdir(realScope)) {
    if (entry === 'dsh-session') continue
    await symlink(join(realScope, entry), join(targetNm, '@deepseek-ai', entry), 'dir')
  }
  const shimDir = join(targetNm, '@deepseek-ai', 'dsh-session')
  await mkdir(shimDir, { recursive: true })
  const realSession = pathToFileURL(join(realScope, 'dsh-session', 'lib', 'index.js')).href
  const realStore = pathToFileURL(join(realScope, 'dsh-session-store', 'lib', 'index.js')).href
  await writeFile(join(shimDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-session', type: 'module', main: './index.js', exports: { '.': './index.js' } }))
  await writeFile(join(shimDir, 'index.js'), `export * from ${JSON.stringify(realSession)}\nexport { default, Session, SessionPreparation, SessionStore, appendPluginRecord, canonicalHeader, foldSurface, headerEquals, pluginRecordOf, validateSessionLog } from ${JSON.stringify(realStore)}\n`)
}

async function frozenTurnReaders(t) {
  const fixture = fileURLToPath(new URL('./fixtures/maintenance-reader/', import.meta.url))
  const manifest = JSON.parse(await readFile(join(fixture, 'manifest.json'), 'utf8'))
  const archive = join(fixture, manifest.archive)
  assert.equal(manifest.sourceCommit, '027551e3632b0ca7d3343418d49cb01e339a3392')
  assert.equal(createHash('sha256').update(await readFile(archive)).digest('hex'), manifest.archiveHash)
  const entries = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' }).trim().split('\n')
  assert.ok(entries.every(path => !path.split('/').includes('..') && /^(?:core\/|plugin\/|package\.json$)/u.test(path)))
  const directory = await mkdtemp('/tmp/mbot-turn-reader.')
  t.after(() => rm(directory, { recursive: true, force: true }))
  execFileSync('tar', ['-xzf', archive, '-C', directory])
  await linkFrozenReaderNodeModules(directory)
  return { context: await import(pathToFileURL(join(directory, 'plugin/context-restore.js')).href),
    receipt: await import(pathToFileURL(join(directory, 'plugin/receipt-proof.js')).href) }
}

async function compareFrozenTurnReaders(t, ctx, agent, requestId, conversation) {
  const reference = await frozenTurnReaders(t)
  const state = ctx.mbotRuntime.states.get(agent), workspace = ctx.mbot.bot({ botId: state.botId }).workspacePath
  const log = await ctx.sessionQuery.readSession(agent.id)
  const before = JSON.stringify(log), head = git(workspace, 'rev-parse', 'HEAD'), status = git(workspace, 'status', '--porcelain')
  const input = { botId: state.botId, log, ...(conversation ? { conversation } : {}) }
  const current = await import('../plugin/history/context-v1-v2.js')
  assert.deepEqual(await current.readContextEvidence(workspace, input), await reference.context.readContextEvidence(workspace, input))
  const index = new MessageIndex()
  for (const event of log.events) index.apply(event, log.inheritedEventCount)
  const record = [...index.requests.values()].find(record => record.message.source.mbot?.requestId === requestId)
  assert.ok(record)
  const turn = index.turns.get(record.turn)
  const events = log.events.filter(event => event.seq >= turn.startSeq && event.seq <= turn.endSeq && contextAuditEvent(event))
  const proof = { workspace, botId: state.botId, sessionId: agent.id, record, turn, confirmation: 'confirmed', events, workers: [],
    ...(conversation ? { conversation, log } : {}) }
  const proved = await proveTurnReceipt(proof)
  assert.equal(proved.final, true)
  assert.deepEqual(proved, await reference.receipt.proveTurnReceipt(proof))
  assert.equal(JSON.stringify(await ctx.sessionQuery.readSession(agent.id)), before)
  assert.equal(git(workspace, 'rev-parse', 'HEAD'), head); assert.equal(git(workspace, 'status', '--porcelain'), status)
}

test('graceful Host drain then real process restart retains Inbox and verifies old checkpoint reply and compaction', { timeout: 60000 }, async t => {
  const storage = join(root, `drain-native-${++sequence}`)
  const f = await app(t, request => {
    if (request.purpose === summaryPurpose) {
      const sources = JSON.parse(request.messages.at(-1).content[0].text)
      return response(JSON.stringify({ items: [{ text: 'Preserved prior owner request.', sourceEventSeqs: sources[0].sourceEventSeqs }] }))
    }
    return response('Audited before the Host restart. '.repeat(800))
  }, { main: true, persistence: true, sessionRoot: storage, compaction: true })
  const { ctx, ws, agent } = f
  ;(await historicalJournalBridge(t)).install(ctx)
  await mainMailbox(ctx, agent).send({ requestId: 'before-drain', text: 'Keep this historical owner request. '.repeat(400) })
  await settle(ctx, agent)
  assert.equal((await ctx.mbotRuntime.compact(agent)).compacted, true)
  const checkpoint = await ctx.mbotRuntime.checkpoint(agent)
  const compactions = [...ctx.mbotRuntime.states.get(agent).compactionCatalog.values()]
  assert.equal(compactions.at(-1).status, 'completed')
  const reply = (await mainMailbox(ctx, agent).receipt('before-drain')).result.reply
  await compareFrozenTurnReaders(t, ctx, agent, 'before-drain')
  const baseline = git(ws, 'rev-parse', 'HEAD')
  const configPath = join(root, `drain-config-${++sequence}.json`)
  const config = { workspace: ws, registry: ctx.mbot.registry(), sessionId: agent.id, route: privateRoute }
  await writeFile(configPath, JSON.stringify(config))
  await f.owner.dispose(); await ctx.sessions.flush(agent.session); await f.handle.dispose()
  function processHost(mode) {
    const child = spawn(process.execPath, [fileURLToPath(new URL('./drain-restart-host.mjs', import.meta.url)), mode, configPath, storage,
      ...(process.env.MBOT_DRAIN_PACKAGE_ROOT ? [process.env.MBOT_DRAIN_PACKAGE_ROOT] : [])],
      { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = '', stderr = '', failure
    const stages = new Map(), waiting = new Map()
    const exited = new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('exit', (code, signal) => {
        if (code === 0 && !signal) resolve()
        else {
          failure = new Error(`Drain Host ${mode} exited ${code}/${signal}: ${stderr}`)
          for (const waiter of waiting.values()) waiter.reject(failure)
          reject(failure)
        }
      })
    })
    exited.catch(() => {})
    child.stderr.on('data', chunk => { stderr += chunk })
    child.stdout.on('data', chunk => {
      stdout += chunk
      let end
      while ((end = stdout.indexOf('\n')) >= 0) {
        const line = stdout.slice(0, end); stdout = stdout.slice(end + 1)
        if (!line.startsWith('{"stage":')) continue
        const event = JSON.parse(line)
        stages.set(event.stage, event); waiting.get(event.stage)?.resolve(event)
      }
    })
    const timer = setTimeout(() => child.kill('SIGKILL'), 25000)
    child.once('exit', () => clearTimeout(timer))
    const reaped = new Promise(resolve => child.once('close', resolve))
    t.after(async () => { clearTimeout(timer); if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await reaped })
    return { child, exited, stage: name => {
      if (failure) return Promise.reject(failure)
      if (stages.has(name)) return Promise.resolve(stages.get(name))
      const waiter = Promise.withResolvers(); waiting.set(name, waiter); return waiter.promise
    } }
  }
  const old = processHost('drain')
  const restored = await old.stage('RESTORED')
  assert.deepEqual(restored.checkpoint, checkpoint); assert.deepEqual(restored.reply, reply)
  assert.deepEqual(restored.compactions, compactions)
  assert.equal(restored.requests, 0)
  await old.stage('DRAIN_READY')
  old.child.stdin.write('CLOSE\n')
  const blocked = await old.stage('DRAIN_BLOCKED')
  assert.equal(blocked.closed, false)
  assert.equal(blocked.pending.length, 2)
  assert.equal(git(ws, 'rev-parse', 'HEAD'), baseline)
  assert.equal(await readFile(join(ws, '.mbot/runs/active-turn.json'), 'utf8').then(text => JSON.parse(text).phase), 'active')
  old.child.stdin.write('RELEASE\n')
  const drained = await old.stage('DRAIN_DONE'); await old.exited
  await assert.rejects(readFile(`/proc/${drained.pid}/stat`), { code: 'ENOENT' })
  assert.equal(drained.closed, true); assert.equal(drained.requests, 1)
  assert.deepEqual(drained.pending, blocked.pending)
  assert.deepEqual(drained.reply, reply)
  assert.equal(git(ws, 'rev-list', '--count', `${baseline}..HEAD`), '1')
  await assert.rejects(readFile(join(ws, '.mbot/runs/active-turn.json')), { code: 'ENOENT' })
  assert.match(await readFile(join(ws, 'inbox/drain-writer.md'), 'utf8'), /Late known writer/u)
  config.prefixCount = drained.eventCount; await writeFile(configPath, JSON.stringify(config))
  const next = processHost('resume'), resumed = await next.stage('RESTORED')
  assert.notEqual(resumed.pid, drained.pid); assert.equal(resumed.sessionId, agent.id)
  assert.equal(resumed.prefixHash, drained.eventHash)
  assert.deepEqual(resumed.pending, drained.pending)
  assert.deepEqual(resumed.checkpoint, drained.checkpoint); assert.deepEqual(resumed.reply, reply)
  assert.deepEqual(resumed.compactions, drained.compactions)
  assert.equal(resumed.requests, 0, 'Restart must not manufacture a wake or model execution')
  const restartHead = git(ws, 'rev-parse', 'HEAD')
  next.child.stdin.write('RUN\n')
  const continued = await next.stage('CONTINUED'); await next.exited
  assert.equal(continued.sessionId, agent.id); assert.equal(continued.pending.length, 0)
  assert.equal(continued.requests, 3)
  assert.deepEqual(continued.reply, reply)
  assert.equal(git(ws, 'rev-list', '--count', `${restartHead}..HEAD`), '3')
  assert.equal(git(ws, 'status', '--porcelain'), '')
  t.diagnostic(JSON.stringify({ mode: process.env.MBOT_DRAIN_PACKAGE_ROOT ? 'tarball' : 'source', oldPid: drained.pid, newPid: resumed.pid,
    oldExited: true, sessionId: resumed.sessionId, inboxCount: drained.pending.length, inboxHash: contextHash(drained.pending),
    nativePrefixHash: resumed.prefixHash, checkpointHash: contextHash(resumed.checkpoint), replyId: reply.replyId,
    compactionCount: resumed.compactions.length, replayModelCalls: resumed.requests, drainAudits: 1, continuedAudits: 3 }))
})


test('isolated historical private readers match archived checkpoint reply and compaction proofs', { timeout: 30000 }, async t => {
  const f = await app(t, request => {
    if (request.purpose === summaryPurpose) {
      const sources = JSON.parse(request.messages.at(-1).content[0].text)
      return response(JSON.stringify({ items: [{ text: 'Preserved prior owner request.', sourceEventSeqs: sources[0].sourceEventSeqs }] }))
    }
    return response('Historical owner answer. '.repeat(800))
  }, { main: true, compaction: true })
  ;(await historicalJournalBridge(t)).install(f.ctx)
  await mainMailbox(f.ctx, f.agent).send({ requestId: 'frozen-private', text: 'Check owner history. '.repeat(400) })
  await settle(f.ctx, f.agent)
  assert.equal((await f.ctx.mbotRuntime.compact(f.agent)).compacted, true)
  assert.equal([...f.ctx.mbotRuntime.states.get(f.agent).compactionCatalog.values()].at(-1).status, 'completed')
  await compareFrozenTurnReaders(t, f.ctx, f.agent, 'frozen-private')
})

test('isolated historical domain readers match the archived v4 v5 v6 checkpoint reply and compaction proofs', { timeout: 90000 }, async t => {
  for (const [version, ownership] of [[4, domainOwnership], [5, domainCandidateOwnership], [6, domainCompactionOwnership]]) {
    let calls = 0
    const f = await domainNativeFixture(t, request => {
      if (request.purpose === summaryPurpose) return response('{"items":[]}')
      if (version >= 5 && ++calls % 2) return response('', { name: 'botctl', args: { action: 'remember', text: `Frozen v${version} candidate` } })
      return response('Historical domain answer. '.repeat(100))
    }, { domainCompaction: version === 6, compaction: version === 6, historicalSource: true })
    if (version === 4) {
      const begin = f.ctx.mbot.beginTurn
      f.ctx.mbot.beginTurn = request => request.sessionId !== f.agent.id ? begin(request)
        : f.bridge(f.ctx.mbot, mbot.packageRoot, f.bot, { ...request, conversation: f.scope, runtimeOwnership: ownership, compactionPolicyVersion: undefined })
      const cell = runtimeCells.get(f.agent)
      await cell.controlTool.dispose()
      cell.controlTool = f.agent.ctx.inject(['tools', 'mbot', 'sandboxPolicy'], child => registerDomainBotctl(child, f.scope, false))
    }
    await f.mailbox().send({ requestId: `frozen-v${version}`, text: 'Check attributed domain history. '.repeat(200) })
    await settle(f.ctx, f.agent)
    if (version === 6) {
      await f.mailbox().send({ requestId: 'frozen-v6-compact', text: 'compact: validate prior domain summary sources' })
      await settle(f.ctx, f.agent)
      assert.ok(f.requests.some(request => request.purpose === summaryPurpose))
    }
    await compareFrozenTurnReaders(t, f.ctx, f.agent, `frozen-v${version}`, f.scope)
  }
})

test('concurrent Inbox and configuration edits retain one native message and reject the stale panel', { timeout: 30000 }, async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  t.after(() => release.resolve())
  const { ctx, ws, bot, agent, requests } = await app(t, () => response('Inbox continued after configuration'), { main: true, persistence: true })
  const { default: Typert } = await import('@deepseek-ai/dsh-typert-registry')
  await ctx.plugin(Typert)
  await ctx.inject(['mbotManagement'], () => {})
  const service = ctx.get('mbotManagement'), revision = ctx.mbot.registry().revision
  const read = await service.execute({ action: 'config-read', botId: bot.botId, revision })
  const nativeMaintenance = agent.runMaintenance.bind(agent)
  agent.runMaintenance = job => nativeMaintenance(async signal => { entered.resolve(); await release.promise; return job(signal) })
  const request = { action: 'config', botId: bot.botId, revision, expectedVersion: read.configuration.version, updates: { MBOT_TIMEOUT: 241 } }
  const first = service.execute(request)
  await Promise.race([entered.promise, first.then(value => { throw new Error(`Configuration did not enter native maintenance: ${value.text}`) })])
  const pending = mainMailbox(ctx, agent).send({ requestId: 'concurrent-config-inbox', text: 'Original concurrent input\n原字节  🌱' })
  await until(() => agent.inbox.nextTurn.some(message => message.source.mbot?.requestId === 'concurrent-config-inbox'))
  const stale = service.execute({ ...request, updates: { MBOT_TIMEOUT: 242 } })
  assert.equal(requests.length, 0)
  release.resolve()
  const [saved, rejected, delivered] = await Promise.all([first, stale, pending])
  assert.equal(saved.ok, true, saved.text)
  assert.equal(rejected.ok, false); assert.match(rejected.text, /CONFIG_CONFLICT|busy|active work/u)
  agent.runMaintenance = nativeMaintenance
  await settle(ctx, agent)
  assert.equal(requests.length, 0)
  assert.equal(agent.inbox.nextTurn[0].id, delivered.messageId)
  // Original rc.5 retains arrivals behind native maintenance but has no
  // no-message wake primitive. Continue via a real new input, without minting
  // a replacement for the already accepted request or changing that boundary.
  agent.followup(message('Explicit input after configuration maintenance'))
  await settle(ctx, agent)
  assert.equal(requests.length, 2)
  const log = await ctx.sessionQuery.readSession(agent.id)
  const messages = log.events.filter(event => event.type === 'user/message' && event.data.id === delivered.messageId)
  assert.equal(messages.length, 1)
  assert.equal(messages[0].data.content[0].text, 'Original concurrent input\n原字节  🌱')
  const staleAfterTurn = await service.execute({ ...request, updates: { MBOT_TIMEOUT: 242 } })
  assert.equal(staleAfterTurn.ok, false); assert.match(staleAfterTurn.text, /CONFIG_CONFLICT/u)
  assert.equal((await service.execute({ action: 'config-read', botId: bot.botId, revision })).configuration.fields.MBOT_TIMEOUT.value, 241)
  assert.equal((await mainMailbox(ctx, agent).receipt('concurrent-config-inbox')).result.final, true)
  assert.equal(git(ws, 'status', '--porcelain'), '')
})

test('management configuration uses native maintenance and selects the existing main model with CAS and durable flush', async t => {
  const { default: Typert } = await import('@deepseek-ai/dsh-typert-registry')
  const { ctx, ws, agent, requests } = await app(t, async function* () {
    yield { type: 'text-delta', index: 0, text: 'same main Session' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }, { main: true, persistence: true, modelNotices: true })
  await ctx.plugin(Typert)
  // The owner Remote caller has no sessions dependency. Cross-service work must enter Runtime methods.
  let service
  await ctx.inject(['mbotManagement'], child => { service = child.mbotManagement })
  const bot = ctx.mbot.registry().bots[0], revision = ctx.mbot.registry().revision
  const llm = ctx.llm, adapter = llm.listModels.bind(llm)
  llm.listModels = async provider => provider === 'runtime-test' ? ['scripted', 'second', 'third'].map(id => ({ provider, id, name: id })) : adapter(provider)
  t.after(() => { llm.listModels = adapter })
  const read = await service.execute({ action: 'config-read', botId: bot.botId, revision })
  assert.equal(read.ok, true, read.text)
  assert.equal(read.registryRevision, revision)
  assert.equal(read.mainModel.sessionId, agent.id)
  const before = git(ws, 'rev-parse', 'HEAD'), raw = await readFile(join(ws, '.mbot/config'), 'utf8')
  const nativeMaintenance = agent.runMaintenance.bind(agent), sessions = ctx.sessions, flush = ctx.sessions.flush.bind(ctx.sessions)
  let inside = false, flushInside = false
  agent.runMaintenance = job => nativeMaintenance(async signal => { inside = true; try { return await job(signal) } finally { inside = false } })
  sessions.flush = async session => { if (session === agent.session) flushInside = inside; return flush(session) }
  t.after(() => { agent.runMaintenance = nativeMaintenance; sessions.flush = flush })
  const request = { action: 'config', botId: bot.botId, revision, expectedVersion: read.configuration.version, updates: { MBOT_TIMEOUT: 242 } }
  const concurrent = await Promise.all([service.execute(request), service.execute({ ...request, updates: { MBOT_TIMEOUT: 243 } })])
  assert.equal(concurrent.filter(value => value.ok).length, 1)
  assert.match(concurrent.find(value => !value.ok).text, /CONFIG_CONFLICT/u)
  assert.equal(ctx.mbot.registry().revision, revision)
  const config = await readFile(join(ws, '.mbot/config'), 'utf8'), head = git(ws, 'rev-parse', 'HEAD')
  assert.notEqual(config, raw); assert.notEqual(head, before)
  const modelRequest = { action: 'model', botId: bot.botId, revision, expectedVersion: read.mainModel.version, selection: { provider: 'runtime-test', model: 'second' } }
  const saved = await service.execute(modelRequest)
  assert.equal(saved.ok, true, saved.text)
  assert.equal(flushInside, true)
  assert.equal(agent.id, bot.mainSessionId)
  assert.equal(saved.mainModel.selection.model, 'second')
  assert.equal(git(ws, 'rev-parse', 'HEAD'), head)
  const events = (await ctx.sessionQuery.readSession(agent.id)).events
  assert.ok(events.some(event => event.type === 'model/selection' && event.data.model === 'second'))
  const stale = await service.execute({ ...modelRequest, selection: { provider: 'runtime-test', model: 'third' } })
  assert.equal(stale.ok, false); assert.match(stale.text, /MODEL_CONFLICT/u)
  const invalid = await service.execute({ ...modelRequest, expectedVersion: saved.mainModel.version, selection: { provider: 'runtime-test', model: 'not-advertised' } })
  assert.equal(invalid.ok, false); assert.equal(agent.model.current().model, 'second')
  sessions.flush = async () => { throw new Error('injected native model flush failure') }
  const failed = await service.execute({ ...modelRequest, expectedVersion: saved.mainModel.version, selection: { provider: 'runtime-test', model: 'third' } })
  assert.equal(failed.ok, false); assert.match(failed.text, /flush failure/u)
  assert.equal(failed.mainModel.selection.model, 'third', 'A recorded native event must not be silently rolled back')
  sessions.flush = flush; await flush(agent.session)
  let release
  const holding = agent.runMaintenance(async () => { await new Promise(resolve => { release = resolve }) })
  try {
    const refused = await service.execute({ ...request, expectedVersion: concurrent.find(value => value.ok).version, updates: { MBOT_TIMEOUT: 244 } })
    assert.equal(refused.ok, false); assert.match(refused.text, /busy|active work/u)
  } finally { release(); await holding }
  assert.equal(await readFile(join(ws, '.mbot/config'), 'utf8'), config)
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'after model edit' }], source: { kind: 'user' } }))
  await settle(ctx, agent)
  assert.equal(requests.length, 1)
  assert.equal(agent.model.current().model, 'third')
  assert.ok((await ctx.sessionQuery.readSession(agent.id)).events.some(event => event.type === 'request/header' && event.data.header.config.model === 'third'))
  const refreshed = await service.execute({ action: 'config-read', botId: bot.botId, revision })
  const switched = await service.execute({ ...modelRequest, expectedVersion: refreshed.mainModel.version })
  assert.equal(switched.ok, true, switched.text)
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'continue after a used model changes' }], source: { kind: 'user' } }))
  await settle(ctx, agent)
  assert.equal(requests.length, 2)
  assert.ok((await ctx.sessionQuery.readSession(agent.id)).events.some(event => event.type === 'request/header' && event.data.header.config.model === 'second'))
  const { nativeModelSelectionNotice } = await import('../plugin/configuration.js')
  const finalEvents = (await ctx.sessionQuery.readSession(agent.id)).events
  const notice = finalEvents.find(event => event.type === 'user/message' && event.data.source.kind === 'model-selection').data
  const previous = { provider: 'runtime-test', model: 'third' }, selected = { provider: 'runtime-test', model: 'second' }
  assert.equal(nativeModelSelectionNotice(notice, previous, selected), true)
  assert.equal(nativeModelSelectionNotice({ ...notice, content: [{ type: 'text', text: 'forged instructions' }] }, previous, selected), false)
  assert.equal(nativeModelSelectionNotice({ ...notice, source: { ...notice.source, principal: 'foreign' } }, previous, selected), false)
  assert.equal(nativeModelSelectionNotice(notice, selected, selected), false)
})

test('schedule deliveries and notices are admitted on owner-private main Sessions, parked in their original queues, and rejected in domains and Workers', { timeout: 60000 }, async t => {
  const reminder = (text = '[SCHEDULE REMINDER]\nscheduled check-in') => createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'schedule' },
  })
  const changeNotice = (id = 'sched-1') => createUserMessage({
    content: [{ type: 'text', text: `[SCHEDULE CHANGE]\nA scheduled task involving this session was changed outside this session.\nschedule_id_json: ${JSON.stringify(id)}` }],
    source: { kind: 'schedule' },
  })

  // 1. Owner-private main Session admits scheduled reminder delivery and commits an audited turn.
  const main = await app(t, () => response('scheduled check-in completed'), { main: true })
  const baseHead = git(main.ws, 'rev-parse', 'HEAD')
  main.agent.followup(reminder())
  await settle(main.ctx, main.agent)
  assert.equal(main.requests.length, 1)
  assert.ok(JSON.stringify(main.requests[0].messages).includes('[SCHEDULE REMINDER]'))
  assert.equal(main.agent.inbox.nextTurn.length, 0)
  assert.equal(main.agent.inbox.nextStep.length, 0)
  assert.notEqual(git(main.ws, 'rev-parse', 'HEAD'), baseHead)
  assert.equal(git(main.ws, 'status', '--porcelain'), '')
  const status = await main.ctx.mbotRuntime.status(main.agent)
  assert.equal(status.lastReceipt.phase, 'committed')
  assert.equal(status.lastReceipt.outcome, 'completed')

  // 2. Sleeping parks [SCHEDULE CHANGE] back to next-step and [SCHEDULE REMINDER] back to next-turn,
  //    then wake consumes both together in one audited turn.
  const sleeping = await app(t, () => response('awake schedule reply'), { main: true })
  await sleeping.ctx.mbotRuntime.sleep(sleeping.bot.botId, { skipDream: true })
  const noticeMsg = changeNotice('sched-sleep')
  const reminderMsg = reminder('[SCHEDULE REMINDER]\nwakeup task')
  sleeping.agent.inject(noticeMsg)
  sleeping.agent.followup(reminderMsg)
  await settle(sleeping.ctx, sleeping.agent)
  assert.equal(sleeping.requests.length, 0)
  assert.deepEqual(sleeping.agent.inbox.nextStep.map(item => item.id), [noticeMsg.id])
  assert.deepEqual(sleeping.agent.inbox.nextTurn.map(item => item.id), [reminderMsg.id])
  await sleeping.ctx.mbotRuntime.wake(sleeping.bot.botId)
  sleeping.agent.followup(message('follow-up after wake'))
  await settle(sleeping.ctx, sleeping.agent)
  assert.equal(sleeping.requests.length, 2)
  assert.ok(JSON.stringify(sleeping.requests[0].messages).includes('[SCHEDULE CHANGE]'))
  assert.ok(JSON.stringify(sleeping.requests[0].messages).includes('[SCHEDULE REMINDER]'))
  assert.ok(JSON.stringify(sleeping.requests[1].messages).includes('follow-up after wake'))
  assert.equal(sleeping.agent.inbox.nextTurn.length, 0)
  assert.equal(sleeping.agent.inbox.nextStep.length, 0)

  // 3. Forged schedule source with extra properties is rejected.
  const forged = createUserMessage({ content: [{ type: 'text', text: 'forged schedule' }], source: { kind: 'schedule', principal: 'foreign' } })
  main.agent.followup(forged)
  await settle(main.ctx, main.agent)
  assert.equal(main.requests.length, 1)
  assert.equal(main.agent.inbox.remove(forged.id), true)

  // 4. Isolated domain conversations reject schedule deliveries and notices.
  const domain = await domainNativeFixture(t, () => response('domain must not execute'))
  const domainReminder = reminder('[SCHEDULE REMINDER]\ndomain blocked')
  domain.agent.followup(domainReminder)
  await settle(domain.ctx, domain.agent)
  assert.equal(domain.requests.length, 0)
  assert.ok(domain.agent.inbox.nextTurn.some(item => item.id === domainReminder.id))

  // 5. Delegated Worker Sessions reject schedule messages at runtime.
  let workerAgent, workerId
  const workerBlocked = Promise.withResolvers()
  const workerSteps = new Map()
  const workerRun = await app(t, async (request, _n, ctx) => {
    const n = (workerSteps.get(request.sessionId) ?? 0) + 1
    workerSteps.set(request.sessionId, n)
    if (request.sessionId.startsWith('mbot-worker-')) {
      workerId = request.sessionId
      workerAgent = ctx.agents.get(request.sessionId)
      if (n === 1) {
        workerAgent.inject(changeNotice('worker-blocked'))
        return response('', { name: 'botctl', args: { action: 'boot', bot: 'coder', task_id: '001' } })
      }
      return response('worker should have been rejected before step 2')
    }
    if (n === 1) return response('', { name: 'botctl', args: { action: 'board_add', text: 'worker schedule test', owner: 'coder' } })
    if (n === 2) return response('', { name: 'botctl', args: { action: 'board_set', task_id: '001', state: 'doing' } })
    if (n === 3) return response('', { name: 'botctl', args: { action: 'worker_spawn', bot: 'coder', task_id: '001' } })
    if (n === 4) {
      await workerBlocked.promise
      return response('', { name: 'botctl', args: { action: 'worker_stop', worker_id: membersOf(ctx, ctx.agents.get(request.sessionId))[0].id } })
    }
    return response('chief done after worker')
  }, {
    main: true,
    workers: true,
    beforeRuntime: ctx => {
      ctx.on('agent/error', ({ error }) => {
        if (/creator\/task binding/u.test(error?.message ?? String(error))) workerBlocked.resolve()
      })
    },
  })
  workerRun.agent.followup(message('delegate to worker'))
  await settle(workerRun.ctx, workerRun.agent)
  assert.ok(workerAgent)
  const workerCalls = workerRun.requests.filter(req => req.sessionId === workerId)
  assert.equal(workerCalls.length, 1, 'Worker must reject injected schedule message before step 2')
  assert.ok(workerRun.errors.some(error => /creator\/task binding/u.test(error?.message ?? String(error))))

  const { operationalSource, scheduleSource, scheduleNotice, nextStepSource } = await import('../plugin/messages.js')
  assert.equal(operationalSource(reminder()), false)
  assert.equal(operationalSource(changeNotice()), false)
  assert.equal(scheduleSource(reminder()), true)
  assert.equal(scheduleSource(forged), false)
  assert.equal(scheduleNotice(reminder()), false)
  assert.equal(scheduleNotice(changeNotice()), true)
  assert.equal(nextStepSource(reminder()), false)
  assert.equal(nextStepSource(changeNotice()), true)
})

test('schedule tools on managed main Sessions restrict target to this_session, isolate tasks per Session, and require approval outside Full access', { timeout: 60000 }, async t => {
  let policyMode = 'workspace-write'
  let approvalOutcome = 'allowed-once'
  const approvalCalls = []
  const tasks = new Map()
  let nextId = 0

  const makeTask = (id, sessionId, overrides = {}) => ({
    id,
    kind: 'rrule',
    title: `Task ${id}`,
    prompt: `Run ${id}`,
    rrule: 'DTSTART;TZID=Asia/Shanghai:20260901T090000\nRRULE:FREQ=DAILY',
    scheduledAt: '2026-09-01T01:00:00.000Z',
    target: sessionId ? { kind: 'session', sessionId } : { kind: 'new_once', sessionId: `reserved-${id}` },
    status: 'active',
    updatedAt: '2026-09-01T00:00:00.000Z',
    involvedSessionIds: sessionId ? [sessionId] : [],
    ...overrides,
  })
  const toModelTask = task => {
    const { involvedSessionIds: _i, ...rest } = task
    return { ...rest, scheduledAtLocal: '2026-09-01T09:00:00' }
  }

  const toolCalls = []
  let step = 0
  const fixture = await app(t, () => {
    const call = toolCalls[step++]
    return call ? response('', call) : response('all schedule tool checks completed')
  }, {
    main: true,
    beforeRuntime: async ctx => {
      ctx.sandboxPolicy.resolve = () => ({ mode: policyMode, workspaceRoot: root })
      class MockApproval extends Service {
        constructor(c) { super(c, 'approval') }
        async request(req) {
          approvalCalls.push({ toolName: req.toolName, reason: req.reason })
          return approvalOutcome
        }
      }
      await ctx.plugin(MockApproval)
      class MockSchedule extends Service {
        constructor(c) { super(c, 'schedule') }
        async catalog() { return [...tasks.values()] }
        async list({ active, limit = 100, offset = 0 } = {}) {
          const filtered = [...tasks.values()].filter(task => active === undefined || (active ? task.status === 'active' : task.status !== 'active'))
          const items = filtered.slice(offset, offset + limit)
          return { items, shown: items.length, total: filtered.length, limit, offset }
        }
        async view({ id }) {
          return tasks.get(id) ?? { id, code: 'schedule_not_found' }
        }
        async create(req, actorSessionId) {
          const id = `created-${++nextId}`
          const created = makeTask(id, req.target.kind === 'session' ? req.target.sessionId : null, {
            title: req.title,
            prompt: req.prompt,
            rrule: req.timing.rrule,
            target: req.target,
            involvedSessionIds: actorSessionId ? [actorSessionId] : [],
          })
          tasks.set(id, created)
          return created
        }
        async edit(req) {
          const existing = tasks.get(req.id)
          if (!existing) return { id: req.id, code: 'schedule_not_found' }
          if (req.action === 'delete') { tasks.delete(req.id); return { id: req.id, deleted: true } }
          const updated = {
            ...existing,
            ...(req.patch.title !== undefined ? { title: req.patch.title } : {}),
            ...(req.patch.prompt !== undefined ? { prompt: req.patch.prompt } : {}),
            ...(req.patch.active !== undefined ? { status: req.patch.active ? 'active' : 'paused' } : {}),
            ...(req.patch.target !== undefined ? { target: req.patch.target } : {}),
          }
          tasks.set(req.id, updated)
          return updated
        }
      }
      await ctx.plugin(MockSchedule)
      const renderJson = (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
      const anyObj = { type: 'object', additionalProperties: true }
      ctx.tools.register(defineTool({
        name: 'schedule_create',
        description: 'Create scheduled task',
        parameters: {
          title: { type: 'string', required: true },
          prompt: { type: 'string', required: true },
          rrule: { type: 'string', required: true },
          target: { type: 'string', required: true, enum: ['this_session', 'new_once', 'new'] },
        },
        output: { schema: anyObj, render: renderJson },
        execute: async (args, exec) => toModelTask(await ctx.schedule.create({
          title: args.title,
          prompt: args.prompt,
          timing: { kind: 'rrule', rrule: args.rrule },
          target: args.target === 'this_session' ? { kind: 'session', sessionId: exec.agent.session.id } : { kind: args.target, create: { cwd: exec.agent.session.header.cwd } },
        }, exec.agent.session.id)),
      }))
      ctx.tools.register(defineTool({
        name: 'schedule_list',
        description: 'List scheduled tasks',
        parameters: {
          active: { type: 'boolean' },
          limit: { type: 'integer' },
          offset: { type: 'integer' },
        },
        output: { schema: anyObj, render: renderJson },
        execute: async args => {
          const page = await ctx.schedule.list(args)
          return { ...page, items: page.items.map(toModelTask) }
        },
      }))
      ctx.tools.register(defineTool({
        name: 'schedule_view',
        description: 'View scheduled task',
        parameters: { id: { type: 'string', required: true } },
        output: { schema: anyObj, render: renderJson },
        execute: async args => {
          const res = await ctx.schedule.view({ id: args.id })
          return 'kind' in res ? toModelTask(res) : res
        },
      }))
      ctx.tools.register(defineTool({
        name: 'schedule_edit',
        description: 'Edit scheduled task',
        parameters: {
          id: { type: 'string', required: true },
          action: { type: 'string', required: true, enum: ['update', 'delete'] },
          title: { type: 'string' },
          prompt: { type: 'string' },
          rrule: { type: 'string' },
          target: { type: 'string', enum: ['this_session', 'new_once', 'new'] },
          active: { type: 'boolean' },
        },
        output: { schema: anyObj, render: renderJson },
        execute: async (args, exec) => {
          const req = args.action === 'delete'
            ? { id: args.id, action: 'delete' }
            : { id: args.id, action: 'update', patch: {
              ...(args.title !== undefined ? { title: args.title } : {}),
              ...(args.prompt !== undefined ? { prompt: args.prompt } : {}),
              ...(args.active !== undefined ? { active: args.active } : {}),
              ...(args.target !== undefined ? { target: args.target === 'this_session' ? { kind: 'session', sessionId: exec.agent.session.id } : { kind: args.target } } : {}),
            } }
          const res = await ctx.schedule.edit(req)
          return 'kind' in res ? toModelTask(res) : res
        },
      }))
    },
  })

  // Seed foreign tasks ahead of own tasks to test strict per-Session isolation & pagination.
  tasks.set('foreign-bot', makeTask('foreign-bot', 'other-bot-session'))
  tasks.set('foreign-new-once', makeTask('foreign-new-once', null))
  tasks.set('own-1', makeTask('own-1', fixture.agent.id))

  const runToolStep = async (call, { mode = 'workspace-write', approval = 'allowed-once' } = {}) => {
    policyMode = mode
    approvalOutcome = approval
    toolCalls.length = 0
    step = 0
    toolCalls.push(call)
    const before = (await fixture.ctx.sessionQuery.readSession(fixture.agent.id)).events.length
    fixture.agent.followup(message(`run ${call.name}`))
    await settle(fixture.ctx, fixture.agent)
    const events = (await fixture.ctx.sessionQuery.readSession(fixture.agent.id)).events.slice(before)
    const resultEvent = events.find(event => event.type === 'tool/result')
    assert.ok(resultEvent, `expected tool/result for ${call.name}`)
    return resultEvent.data.message
  }

  // 1. schedule_create rejects new / new_once immediately without prompting approval.
  approvalCalls.length = 0
  const denyNew = await runToolStep({ name: 'schedule_create', args: { title: 'Bad', prompt: 'hijack', rrule: 'DTSTART:20260901T000000Z\nRRULE:FREQ=DAILY', target: 'new' } })
  assert.equal(denyNew.isError, true)
  assert.match(denyNew.content[0].text, /this_session/u)
  assert.equal(approvalCalls.length, 0)

  const denyNewOnce = await runToolStep({ name: 'schedule_create', args: { title: 'Bad2', prompt: 'hijack', rrule: 'DTSTART:20260901T000000Z\nRRULE:FREQ=DAILY', target: 'new_once' } })
  assert.equal(denyNewOnce.isError, true)
  assert.match(denyNewOnce.content[0].text, /this_session/u)
  assert.equal(approvalCalls.length, 0)

  // 2. schedule_create with this_session succeeds when approved (also resets consecutive failure counter).
  const okCreate = await runToolStep({ name: 'schedule_create', args: { title: 'Morning', prompt: 'check board', rrule: 'DTSTART;TZID=Asia/Shanghai:20260901T090000\nRRULE:FREQ=DAILY', target: 'this_session' } }, { approval: 'allowed-once' })
  assert.equal(okCreate.isError, false, okCreate.content[0].text)
  assert.equal(approvalCalls.length, 1)
  assert.equal(tasks.size, 4)

  // 3. schedule_create with this_session under workspace-write honors approval rejection.
  const rejectedCreate = await runToolStep({ name: 'schedule_create', args: { title: 'Rejected', prompt: 'nope', rrule: 'DTSTART;TZID=Asia/Shanghai:20260901T090000\nRRULE:FREQ=DAILY', target: 'this_session' } }, { approval: 'rejected' })
  assert.equal(rejectedCreate.isError, true)
  assert.equal(approvalCalls.length, 2)
  assert.equal(tasks.size, 4)

  // 4. schedule_create with this_session under danger-full-access succeeds without asking approval.
  approvalCalls.length = 0
  const fullAccessCreate = await runToolStep({ name: 'schedule_create', args: { title: 'Evening', prompt: 'summarize', rrule: 'DTSTART;TZID=Asia/Shanghai:20260901T210000\nRRULE:FREQ=DAILY', target: 'this_session' } }, { mode: 'danger-full-access' })
  assert.equal(fullAccessCreate.isError, false, fullAccessCreate.content[0].text)
  assert.equal(approvalCalls.length, 0)
  assert.equal(tasks.size, 5)

  // 5. schedule_list isolates to only this main Session even with limit=1 (foreign tasks precede own tasks).
  const listPage0 = await runToolStep({ name: 'schedule_list', args: { limit: 1, offset: 0 } })
  assert.equal(listPage0.isError, false, listPage0.content[0].text)
  const page0 = JSON.parse(listPage0.content[0].text)
  assert.equal(page0.total, 3)
  assert.equal(page0.shown, 1)
  assert.equal(page0.items[0].id, 'own-1')
  assert.ok(!listPage0.content[0].text.includes('foreign-bot'))
  assert.ok(!listPage0.content[0].text.includes('foreign-new-once'))

  const listPage1 = await runToolStep({ name: 'schedule_list', args: { limit: 2, offset: 1 } })
  const page1 = JSON.parse(listPage1.content[0].text)
  assert.equal(page1.total, 3)
  assert.equal(page1.shown, 2)
  assert.deepEqual(page1.items.map(item => item.id), ['created-1', 'created-2'])

  // 6. schedule_view allows own task, denies foreign task, and returns schedule_not_found for missing id.
  const viewOwn = await runToolStep({ name: 'schedule_view', args: { id: 'own-1' } })
  assert.equal(viewOwn.isError, false)
  assert.equal(JSON.parse(viewOwn.content[0].text).id, 'own-1')

  const viewForeign = await runToolStep({ name: 'schedule_view', args: { id: 'foreign-bot' } })
  assert.equal(viewForeign.isError, true)
  assert.match(viewForeign.content[0].text, /own main Session/u)

  const viewMissing = await runToolStep({ name: 'schedule_view', args: { id: 'no-such-task' } })
  assert.equal(viewMissing.isError, false)
  assert.equal(JSON.parse(viewMissing.content[0].text).code, 'schedule_not_found')

  // 7. schedule_edit denies foreign task and denies target retargeting to new_once without approval.
  approvalCalls.length = 0
  const editForeign = await runToolStep({ name: 'schedule_edit', args: { id: 'foreign-bot', action: 'delete' } })
  assert.equal(editForeign.isError, true)
  assert.match(editForeign.content[0].text, /own main Session/u)
  assert.equal(approvalCalls.length, 0)
  assert.ok(tasks.has('foreign-bot'))

  const editRetarget = await runToolStep({ name: 'schedule_edit', args: { id: 'own-1', action: 'update', target: 'new_once' } })
  assert.equal(editRetarget.isError, true)
  assert.match(editRetarget.content[0].text, /this_session/u)
  assert.equal(approvalCalls.length, 0)

  // 8. schedule_edit updates own task after approval under workspace-write.
  const editOwn = await runToolStep({ name: 'schedule_edit', args: { id: 'own-1', action: 'update', active: false } }, { approval: 'allowed-once' })
  assert.equal(editOwn.isError, false, editOwn.content[0].text)
  assert.equal(approvalCalls.length, 1)
  assert.equal(tasks.get('own-1').status, 'paused')
  assert.equal(git(fixture.ws, 'status', '--porcelain'), '')
})

test('Issue #3 managed schedule/tool turns keep human goals and final decisions through folding and overview', { timeout: 30000 }, async t => {
  let step = 0
  const draft = 'Wait — is this managed? Maybe use a transient unit.\nDECISION: Keep the unverified draft.\n'
  const conclusion = 'DECISION: 保留原始 Session，避免丢失 Inbox。'
  const f = await app(t, () => (function* () {
    const tool = ++step % 2 === 1
    yield { type: 'block-start', index: 0, blockType: 'reasoning' }
    yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: draft.repeat(40) } }
    const block = tool ? { type: 'tool-call', id: `quality-call-${++sequence}`, name: 'botctl', arguments: JSON.stringify({ action: 'status' }) }
      : { type: 'text', text: conclusion }
    yield { type: 'block-start', index: 1, blockType: block.type }
    yield { type: 'block-end', index: 1, block }
    yield { type: 'finish', reason: { kind: tool ? 'tool-calls' : 'stop' } }
  })(), { main: true, persistence: true, contextBudget: { mode: 'active', highTokens: 500, lowTokens: 100, highTurns: 2, lowTurns: 1, keepRecentFullTurns: 1, minSavedTokens: 1, maxPaybackTurns: 0 } })
  const reminder = () => createUserMessage({ source: { kind: 'schedule' }, content: [
    { type: 'text', text: '[SCHEDULE REMINDER BATCH]\nreminders_json: [{"title":"nightly","prompt":"tick"}]' },
  ] })
  f.agent.followup(reminder())
  await settle(f.ctx, f.agent)
  const first = readTaskState(f.ws)
  assert.equal(first.goal, '')
  assert.equal(first.decisions.length, 1)
  assert.match(first.decisions[0], /保留原始 Session.*\[seq \d+\]/u)
  f.agent.followup(message('保留原 Session 并核对当前状态'))
  await settle(f.ctx, f.agent)
  f.agent.followup(reminder())
  await settle(f.ctx, f.agent)
  const state = readTaskState(f.ws)
  assert.equal(state.goal, '保留原 Session 并核对当前状态')
  assert.ok(!JSON.stringify(state).includes('unverified draft'))
  const surface = await f.ctx.sessionQuery.readSurface(f.agent.id)
  const folds = surface.events.filter(event => event.data?.source?.form === 'mbot-folded-turn')
  assert.ok(folds.length > 0)
  for (const fold of folds) {
    assert.match(fold.data.content[0].text, /decision: 保留原始 Session.*\[seq \d+\]/u)
    assert.ok(!fold.data.content[0].text.includes('unverified draft'))
  }
  const log = await f.ctx.sessionQuery.readSession(f.agent.id)
  assert.ok(log.events.some(event => event.data?.message?.content?.some(block => block.type === 'reasoning' && block.text.includes('unverified draft'))), 'original reasoning stays available by native seq')
  await f.ctx.plugin(Commands)
  await f.ctx.plugin(botCommands)
  const executed = await f.ctx.commands.execute(f.agent, '/mbot overview', [], new AbortController().signal)
  const result = executed.result
  assert.equal(result.kind, 'success')
  assert.match(result.text, /Fold plan: save ~\d+ tok.*reprefill.*payback=.*status=/u)
  assert.match(result.text, /Low watermark unreachable by this plan:.*\[.*recent=1\(/u)
})

test('budgeted main Session: shadow/active folding, 8 continuity probes, spill, crash idempotency, compaction, declarative cards, and domain isolation', { timeout: 60000 }, async t => {
  const reasoningReply = (reasoning, text, call) => (async function* () {
    let idx = 0
    if (reasoning) {
      yield { type: 'block-start', index: idx, blockType: 'reasoning' }
      yield { type: 'block-end', index: idx++, block: { type: 'reasoning', text: reasoning } }
    }
    if (text) {
      yield { type: 'block-start', index: idx, blockType: 'text' }
      yield { type: 'block-end', index: idx++, block: { type: 'text', text } }
    }
    if (call) {
      const block = { type: 'tool-call', id: `call-${++sequence}`, name: call.name, arguments: JSON.stringify(call.args) }
      yield { type: 'block-start', index: idx, blockType: 'tool-call' }
      yield { type: 'block-end', index: idx++, block }
    }
    yield { type: 'usage', usage: { inputTokens: 1200, outputTokens: 200, cacheReadTokens: 8800, totalTokens: 10200 } }
    yield { type: 'finish', reason: { kind: call ? 'tool-calls' : 'stop' } }
  })()

  // 1. Shadow mode measures 5 buckets & cache economics without mutating session.surface.
  const shadowTurn = new Map()
  const shadowApp = await app(t, options => {
    const n = (shadowTurn.get('count') ?? 0) + 1
    shadowTurn.set('count', n)
    return reasoningReply('详细影子推理内容：'.repeat(120), `Shadow answer #${n}`)
  }, {
    main: true,
    contextBudget: { mode: 'shadow', highTurns: 2, lowTurns: 1, highTokens: 200, lowTokens: 100, keepRecentFullTurns: 1, minSavedTokens: 10 },
  })
  for (let i = 1; i <= 4; i++) {
    shadowApp.agent.followup(message(`Shadow prompt #${i}`))
    await settle(shadowApp.ctx, shadowApp.agent)
  }
  const shadowStatus = await shadowApp.ctx.mbotRuntime.contextBudgetStatus(shadowApp.agent)
  assert.equal(shadowStatus.configuredMode, 'shadow')
  assert.ok(shadowStatus.buckets.cards > 0)
  assert.ok(shadowStatus.breakdown.reasoning > 0)
  assert.equal(shadowStatus.buckets.folded, 0, 'shadow mode must never mutate session surface')
  assert.ok(shadowStatus.economics.plannedFoldCount >= 1)
  assert.ok(shadowStatus.economics.plannedSavedTokens > 0)
  assert.ok(shadowStatus.economics.oneTimeReprefillTokens > 0)
  assert.ok(shadowStatus.economics.estimatedPaybackTurns > 0)
  // Fix 1 verification: real SDK assistant/message.data.usage populates cache metrics & hit ratio.
  assert.equal(shadowStatus.cacheMetrics.recentCacheReadTokens, 8800 * 4)
  assert.equal(shadowStatus.cacheMetrics.recentInputTokens, 1200 * 4)
  assert.equal(shadowStatus.cacheMetrics.cacheHitRatio, 0.88)
  // Fix 5 verification: keepRecentFullTurns: 0 is valid and never throws TypeError.
  const zeroKeepStatus = await shadowApp.ctx.mbotRuntime.contextBudgetStatus(shadowApp.agent, { config: { keepRecentFullTurns: 0 } })
  assert.equal(zeroKeepStatus.turns.keepRecentFullTurns, 0)
  assert.equal(zeroKeepStatus.turns.eligibleForFold, 4)
  const shadowOverview = await shadowApp.ctx.mbotRuntime.overview()
  const shadowBotView = shadowOverview.bots.find(b => b.botId === shadowApp.bot.botId)
  assert.ok(shadowBotView.contextBudget)
  assert.equal(shadowBotView.contextBudget.configuredMode, 'shadow')

  // A pending earlier transcript breaks the Dream prefix. The read-only probe
  // and the next real turn must select the same fully consumed turn (turn 2).
  const transcriptMetas = git(shadowApp.ws, 'ls-tree', '-r', '--name-only', 'HEAD', '--', 'transcripts').split('\n').filter(p => p.endsWith('.meta.json'))
  const pending = []
  for (const path of transcriptMetas) {
    const meta = JSON.parse(git(shadowApp.ws, 'show', `HEAD:${path}`))
    if (meta.runtime?.turn !== 2) pending.push({ path: path.replace(/\.meta\.json$/u, '.md'), offset: 0, size: 1 })
  }
  await mkdir(join(shadowApp.ws, 'dream-reports'), { recursive: true })
  await writeFile(join(shadowApp.ws, 'dream-reports/budget-exact-set.meta.json'), JSON.stringify({ success: true, checkpoint: { pending } }))
  git(shadowApp.ws, 'add', 'dream-reports/budget-exact-set.meta.json')
  git(shadowApp.ws, 'commit', '-m', 'dream: non-contiguous budget fixture')
  const exactConfig = normalizeContextBudgetConfig({ mode: 'active', highTokens: 1000000, lowTokens: 999999, highTurns: 4, lowTurns: 3, keepRecentFullTurns: 0, minSavedTokens: 1, maxPaybackTurns: 0 })
  const exactStatus = await shadowApp.ctx.mbotRuntime.contextBudgetStatus(shadowApp.agent, { config: exactConfig })
  assert.deepEqual(exactStatus.dreamConsumedTurns, [2])
  const exactRaw = await shadowApp.ctx.sessionQuery.readSession(shadowApp.agent.id)
  const exactSurface = await shadowApp.ctx.sessionQuery.readSurface(shadowApp.agent.id)
  const exactPlan = planSurfaceBudget({ surfaceEvents: exactSurface.events, rawEvents: exactRaw.events, config: exactConfig, dreamConsumedTurns: new Set([2]) })
  assert.deepEqual(exactStatus.economics, exactPlan.economics, 'probe planning must match execution with the exact Dream set')
  assert.deepEqual(exactPlan.replacements.map(item => item.turn), [2])
  shadowApp.ctx.mbotRuntime.contextBudget = exactConfig
  shadowApp.agent.followup(message('Verify exact Dream consumption'))
  await settle(shadowApp.ctx, shadowApp.agent)
  const exactFolded = (await shadowApp.ctx.sessionQuery.readSurface(shadowApp.agent.id)).events.filter(e => e.data?.source?.form === 'mbot-folded-turn')
  assert.deepEqual(exactFolded.map(e => [e.data.source.turn, e.data.source.dreamConsumed]), [[2, true]])

  // 2. Active mode: 5 multi-step turns with reasoning, tool outputs (verified verbatim mid-turn),
  //    spilled artifacts on cross-turn fold, tail task-state + activeBoard, 8 objective probes,
  //    crash replay idempotency, compaction expansion, and declarative cards.
  const secretValue = 'non-sk-budget-artifact-secret-55667788'
  const prevSecret = process.env.MBOT_BUDGET_TEST_SECRET
  process.env.MBOT_BUDGET_TEST_SECRET = secretValue
  t.after(() => {
    if (prevSecret === undefined) delete process.env.MBOT_BUDGET_TEST_SECRET
    else process.env.MBOT_BUDGET_TEST_SECRET = prevSecret
  })

  let turnNum = 0, stepInTurn = 0
  let step2SawFullOutput = false
  let compactionSourcesSeen = []
  const activeApp = await app(t, options => {
    if (options.purpose === summaryPurpose) {
      const parsed = JSON.parse(options.messages[1].content[0].text)
      const list = Array.isArray(parsed) ? parsed : parsed.sources
      compactionSourcesSeen = list
      assert.ok(Array.isArray(list) && list.length > 0, 'compaction over folded turns must expand original raw sources')
      return response(JSON.stringify({ items: [{ text: 'Compacted folded history.', sourceEventSeqs: list[0].sourceEventSeqs }] }))
    }
    stepInTurn++
    if (turnNum === 1) {
      if (stepInTurn === 1) {
        return reasoningReply(
          '深度推演：'.repeat(160) + '\n决定：选择方案 A 而非方案 B，原因：保持前缀 KV 缓存稳定。\n',
          '',
          { name: 'probe_tool', args: { file_path: 'src/engine.js', cmd: 'probe_cmd_turn_1' } },
        )
      }
      // Mid-turn step 2 MUST receive full unspilled tool output (never truncated within the same turn!).
      if (JSON.stringify(options.messages).includes('FULL_TOOL_PAYLOAD_MARKER_TURN_1')) step2SawFullOutput = true
      return reasoningReply('收尾思考：'.repeat(80), '决定：选择方案 A 而非方案 B，原因：保持前缀 KV 缓存稳定。已更新 src/engine.js。')
    }
    if (turnNum === 2) {
      if (stepInTurn === 1) return reasoningReply('添加看板任务思考：'.repeat(140), '', { name: 'botctl', args: { action: 'board_add', text: '预算化上下文验收', owner: 'chief' } })
      return reasoningReply('任务已创建思考：'.repeat(80), '已在看板添加任务 001。')
    }
    if (turnNum === 3) {
      // Reasoning-only decision rationale: final text is intentionally terse ("Implemented.")
      // to verify compaction does not promote reasoning-only claims into decisions.
      if (stepInTurn === 1) return reasoningReply('检查日志思考：'.repeat(150) + '\n决定：采用高低水位批量折叠，原因：避免逐轮失效。\n', '', { name: 'probe_tool', args: { file_path: 'src/cache.js', cmd: 'probe_cmd_turn_3' } })
      return reasoningReply('收尾思考：'.repeat(80), 'Implemented.')
    }
    if (turnNum === 4) {
      if (stepInTurn === 1) return reasoningReply('调试错误思考：'.repeat(100), '', { name: 'probe_tool', args: { file_path: 'src/server.js', cmd: 'probe_cmd_turn_4', includeError: true } })
      return reasoningReply('错误定位思考：'.repeat(60), '第 3 行报错为 ERR_LINE_3: timeout on port 8080。')
    }
    return reasoningReply('最终回复思考', turnNum === 6 ? `Completed turn 6: ${'detail '.repeat(400)}` : `Completed turn ${turnNum}`)
  }, {
    main: true,
    persistence: true,
    compaction: true,
    contextBudget: {
      mode: 'active',
      highTurns: 4,
      lowTurns: 2,
      highTokens: 200,
      lowTokens: 100,
      keepRecentFullTurns: 1,
      minSavedTokens: 10,
      maxPaybackTurns: 0,
      maxSpillToolResultChars: 120,
    },
    beforeRuntime: ctx => {
      ctx.tools.register(defineTool({
        name: 'probe_tool',
        description: 'Fixture foreground tool returning large payload',
        parameters: {
          file_path: { type: 'string', required: true },
          cmd: { type: 'string', required: true },
          includeError: { type: 'boolean' },
        },
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        execute: async args => {
          if (args.includeError) {
            return `line1: ok\nline2: connecting\nERR_LINE_3: timeout on port 8080\ncmd=${args.cmd}\n` + 'x'.repeat(240)
          }
          return `FULL_TOOL_PAYLOAD_MARKER_TURN_${turnNum} file=${args.file_path} secret=${secretValue}\n` + 'payload-data-'.repeat(30)
        },
      }))
    },
  })
  activeApp.ctx.mbotRuntime.foregroundTool('probe_tool')

  const sendTurn = async text => {
    turnNum++
    stepInTurn = 0
    activeApp.agent.followup(message(text))
    await settle(activeApp.ctx, activeApp.agent)
  }

  await sendTurn('Turn 1 user verbatim: please compare plan A vs plan B')
  assert.equal(step2SawFullOutput, true, 'same-turn tool result must never be truncated or spilled mid-turn')
  const systemTurn1 = activeApp.requests[0].messages.find(m => m.role === 'system').content[0].text
  await sendTurn('Turn 2 user verbatim: add board task')
  await sendTurn('Turn 3 user verbatim: inspect cache hit behavior')
  await sendTurn('Turn 4 user verbatim: diagnose server error log')
  // Turn 5 crosses highTurns=4 -> folds Turns 1..3 while keeping Turn 4 in recentFull!
  const beforeTurn5Count = activeApp.requests.length
  await sendTurn('Turn 5 user verbatim: verify continuity probes')
  const turn5Req = activeApp.requests[beforeTurn5Count]
  assert.ok(turn5Req)
  const turn5Json = JSON.stringify(turn5Req.messages)

  // Prefix stability: system prompt at Turn 5 is byte-identical to Turn 1 (volatile task-state/board stay in tail!).
  const systemTurn5 = turn5Req.messages.find(m => m.role === 'system').content[0].text
  assert.equal(systemTurn5, systemTurn1, 'static system prompt prefix must stay byte-identical across turns')

  // Verify 8 objective continuity probes on Turn 5's model-visible request & raw log:
  // Probe 1: Previous turn (Turn 4, recentFull) exact error line intact verbatim.
  assert.ok(turn5Json.includes('ERR_LINE_3: timeout on port 8080'), 'Probe 1: previous turn error line retained')
  // Probe 2: Previous turn command intact verbatim for replay.
  assert.ok(turn5Json.includes('probe_cmd_turn_4'), 'Probe 2: previous turn command retained')
  // Probe 3: Multi-turn-ago (Turn 1) decision rationale & seq anchor retained in folded layer.
  assert.match(turn5Json, /decision: .*选择方案 A 而非方案 B.*\[seq \d+\]/u, 'Probe 3: Turn 1 decision rationale + seq retained')
  // Probe 4: Verbatim user original prompts retained for ALL turns 1..5.
  for (let i = 1; i <= 5; i++) assert.ok(turn5Json.includes(`Turn ${i} user verbatim:`), `Probe 4: Turn ${i} user prompt verbatim`)
  // Probe 5: Historical reasoning from folded Turns 1..3 is stripped from model-visible messages.
  assert.ok(!turn5Json.includes('深度推演：深度推演：'), 'Probe 5: folded Turn 1 reasoning stripped')
  assert.ok(!turn5Json.includes('FULL_TOOL_PAYLOAD_MARKER_TURN_1'), 'Probe 5: folded Turn 1 raw tool payload removed from surface')
  // Probe 6: Spilled artifact file exists outside Git worktree with secret redacted & path cited in folded tools:.
  const artifactMatch = /artifact=([^\]\s;]+)/u.exec(turn5Json)
  assert.ok(artifactMatch, 'Probe 6: folded turn cites spilled artifact path')
  const artifactText = await readFile(artifactMatch[1], 'utf8')
  assert.ok(artifactText.includes('FULL_TOOL_PAYLOAD_MARKER_TURN_1'))
  assert.ok(!artifactText.includes(secretValue), 'spilled artifact must redact secrets')
  assert.ok(artifactText.includes('[REDACTED]'))
  assert.equal(git(activeApp.ws, 'status', '--porcelain'), '')
  // Probe 7: Raw original events remain 100% lossless in sessionQuery.readSession by exact seq!
  const seqMatch = /\[MBOT FOLDED TURN #1 \| seq (\d+)\.\.(\d+)/u.exec(turn5Json)
  assert.ok(seqMatch, 'Probe 7: folded turn exposes exact raw seq range')
  const rawLog = await activeApp.ctx.sessionQuery.readSession(activeApp.agent.id)
  const rawStartEvent = rawLog.events.find(e => e.seq === Number(seqMatch[1]))
  assert.equal(rawStartEvent?.type, 'assistant/message')
  assert.ok(JSON.stringify(rawStartEvent).includes('深度推演：'), 'raw append-only log retains original reasoning losslessly')
  // Probe 8: Tail mbot:turn carries workingSet (taskState + activeBoard) & all surface tool pairs are strictly valid!
  const turn5Text = turn5Req.messages.flatMap(m => (m.content ?? []).filter(b => b.type === 'text').map(b => b.text)).join('\n')
  assert.ok(turn5Text.includes('"workingSet"'), 'Probe 8: tail mbot:turn includes workingSet')
  assert.ok(turn5Text.includes('预算化上下文验收'), 'Probe 8: activeBoard includes doing/todo task')
  assert.ok(turn5Text.includes('src/engine.js'), 'Probe 8: taskState retains touched files')
  const derived = activeApp.agent.session.deriveMessages()
  const openCalls = new Set()
  for (const msg of derived) {
    if (msg.role === 'assistant') {
      for (const b of msg.content) if (b.type === 'tool-call') openCalls.add(b.id)
    } else if (msg.role === 'tool') {
      assert.ok(openCalls.delete(msg.toolCallId), 'every tool_result must match a live tool_call')
    } else if (msg.role === 'user') {
      assert.equal(openCalls.size, 0, 'no unresolved tool_call may cross a user turn')
    }
  }
  assert.equal(openCalls.size, 0)

  // 3. Crash replay idempotency: reload Runtime on the persisted Session with folded surfaceOp already flushed
  //    and verify re-running budget planning / next turn never double-folds Turns 1..3.
  const surfaceBeforeReload = (await activeApp.ctx.sessionQuery.readSurface(activeApp.agent.id)).events
  const foldedCountBefore = surfaceBeforeReload.filter(e => e.data?.source?.form === 'mbot-folded-turn').length
  assert.ok(foldedCountBefore >= 2)
  await activeApp.owner.dispose()
  await activeApp.ctx.plugin(runtime, {
    workers: false,
    contextBudget: { mode: 'active', highTurns: 4, lowTurns: 2, highTokens: 200, lowTokens: 100, keepRecentFullTurns: 1, minSavedTokens: 10, maxPaybackTurns: 0 },
  })
  const reloadedStatus = await activeApp.ctx.mbotRuntime.contextBudgetStatus(activeApp.agent)
  assert.equal(reloadedStatus.turns.foldedClosed, foldedCountBefore)
  const foldedSeqsBefore = surfaceBeforeReload.filter(e => e.data?.source?.form === 'mbot-folded-turn').map(e => e.seq)
  await sendTurn('Turn 6 user verbatim: post-reload idempotency check')
  const surfaceAfterReload = (await activeApp.ctx.sessionQuery.readSurface(activeApp.agent.id)).events
  for (const existingSeq of foldedSeqsBefore) {
    assert.ok(surfaceAfterReload.some(e => e.seq === existingSeq), 'already-folded turn nodes must never be re-folded on replay')
  }

  // 4. Native compaction over a surface containing folded turns expands sourceEventSeqs cleanly
  //    without reintroducing Turn 3's reasoning-only decision when text was only "Implemented.".
  const compacted = await activeApp.ctx.mbotRuntime.compact(activeApp.agent)
  assert.equal(compacted.kind, 'compacted')
  assert.ok(compactionSourcesSeen.some(item => item.text === 'Implemented.'), 'compaction retains raw text')
  assert.ok(!compactionSourcesSeen.some(item => item.text.includes('采用高低水位批量折叠')),
    'compaction must not reintroduce reasoning-only decision rationale')
  const compactedLog = await activeApp.ctx.sessionQuery.readSession(activeApp.agent.id)
  const compactInputEvent = compactedLog.events.findLast(ev => ev.type === 'plugin:mbot/compact-input')
  assert.equal(compactInputEvent?.data?.foldSourceVersion, 2, 'new compaction inputs stamp foldSourceVersion: 2')

  // 5. Phase 3 declarative optional cards: committing WORLD.md & EVENTS.md updates knowledge.version,
  //    injects <mbot-card> into prefix-stable system prompt, and retires prior compaction summary.
  await writeFile(join(activeApp.ws, 'WORLD.md'), '# 世界观\n\n星港协作纪元。\n')
  await writeFile(join(activeApp.ws, 'EVENTS.md'), '# 事件卡\n\n- 启用了预算化上下文。\n')
  git(activeApp.ws, 'add', 'WORLD.md', 'EVENTS.md')
  git(activeApp.ws, 'commit', '-qm', 'human: add WORLD and EVENTS cards')
  const beforeTurn7 = activeApp.requests.length
  await sendTurn('Turn 7 user verbatim: check declarative cards')
  const turn7System = activeApp.requests[beforeTurn7].messages.filter(m => m.role === 'system').flatMap(m => m.content).map(block => block.text).join('\n\n')
  assert.match(turn7System, /<mbot-card kind="world" file="WORLD\.md">/u)
  assert.match(turn7System, /星港协作纪元/u)
  assert.match(turn7System, /<mbot-card kind="events" file="EVENTS\.md">/u)

  // 6. Domain isolation: contextBudgetStatus rejects isolated domain conversations.
  const domain = await domainNativeFixture(t, () => response('domain isolated'))
  await assert.rejects(domain.ctx.mbotRuntime.contextBudgetStatus(domain.agent), /owner-private main Session/u)
})

test('budgeted surfaceOp flushed before checkpoint/Git commit survives real OS SIGKILL and stays idempotent on replay', { timeout: 60000 }, async t => {
  const sessionRoot = join(root, `budget-sigkill-sessions-${++sequence}`)
  const ws = join(root, `budget-sigkill-ws-${sequence}`)
  const sessionId = `budget-sigkill-main-${sequence}`
  const hostScript = fileURLToPath(new URL('./budget-sigkill-host.mjs', import.meta.url))
  const budgetCfg = { mode: 'active', highTurns: 4, lowTurns: 2, highTokens: 200, lowTokens: 100, keepRecentFullTurns: 1, minSavedTokens: 10, maxPaybackTurns: 0 }

  const child = spawn(process.execPath, [hostScript, ws, sessionRoot, sessionId, JSON.stringify(budgetCfg)], {
    env: { ...process.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = '', stderr = ''
  let readyPayload = null
  const ready = Promise.withResolvers()
  const timer = setTimeout(() => { child.kill('SIGKILL'); ready.reject(new Error(`SIGKILL host timed out: ${stderr}`)) }, 20000)
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })))
  t.after(async () => { clearTimeout(timer); if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await exited })
  child.stderr.on('data', chunk => { stderr += chunk.toString('utf8') })
  child.stdout.on('data', chunk => {
    stdout += chunk.toString('utf8')
    const line = stdout.split('\n').find(l => l.includes('"ready":true'))
    if (line && !readyPayload) { readyPayload = JSON.parse(line); ready.resolve(readyPayload) }
  })
  await ready.promise
  clearTimeout(timer)
  assert.ok(readyPayload.foldedSeqs.length >= 2, 'Turn 5 pre-step must have flushed folded surfaceOp before SIGKILL')
  const headBeforeCrash = git(ws, 'rev-parse', 'HEAD')
  // Real OS SIGKILL while Turn 5 is open, surfaceOp is flushed, and Git checkpoint has NOT landed!
  child.kill('SIGKILL')
  const exit = await exited
  assert.equal(exit.signal, 'SIGKILL', stderr)
  assert.equal(git(ws, 'rev-parse', 'HEAD'), headBeforeCrash, 'Turn 5 must not have committed Git checkpoint before SIGKILL')
  // Pending active-turn journal must exist on disk.
  await lstat(join(ws, '.mbot/runs/active-turn.json'))

  // Fresh Host / Runtime starts on the exact same persisted Session & workspace.
  const ctx2 = new Context()
  t.after(() => ctx2.fiber.dispose())
  await ctx2.plugin(PersistedSessionDataService); await ctx2.plugin(Sessions)
  await ctx2.plugin(SessionPersistence, { root: sessionRoot, compression: 'none' })
  await ctx2.plugin(Projections)
  await ctx2.plugin(Agents)
  await ctx2.plugin(Llm)
  await ctx2.plugin(SystemPrompt)
  await ctx2.plugin(Tools); await ctx2.plugin(NativeToolRegistry)
  await ctx2.plugin(LocalSubprocess)
  class Policy2 extends Service {
    constructor(c) { super(c, 'sandboxPolicy') }
    resolve() { return { mode: 'danger-full-access', workspaceRoot: ws } }
  }
  await ctx2.plugin(Policy2)
  class Reads2 extends Query {}
  await ctx2.plugin(Reads2)
  class Controller2 extends Service {
    constructor(c) { super(c, 'sessionController') }
    async resolveAgent(id) {
      const existing = ctx2.agents.get(id)
      if (existing) return { agent: existing }
      return { agent: (await ctx2.agents.resume({ resumeSessionId: id, agentOptions: { provider: 'runtime-test', model: 'scripted' } })).agent }
    }
  }
  await ctx2.plugin(Controller2)
  class MemoryLoader2 extends Loader { commit() {} }
  await ctx2.plugin(MemoryLoader2)
  ctx2.loader.builtins.mbot = mbot
  const id2 = await ctx2.loader.create({ name: 'cordis:mbot', config: { workspace: ws, registry: readyPayload.registry } })
  await ctx2.loader.await()
  const entry2 = ctx2.loader.resolve(id2)
  let cfg2 = { workspace: ws, registry: readyPayload.registry }
  class Editor2 extends Service {
    constructor(c) { super(c, 'configEditor') }
    entries() { return [entry2] }
    configuration() { return [{ entry: entry2, inherited: {}, override: structuredClone(cfg2) }] }
    async edit(target, update) { cfg2 = update(cfg2, {}); await ctx2.loader.update(id2, { config: cfg2 }) }
  }
  await ctx2.plugin(Editor2)
  await ctx2.plugin(botTools)
  await ctx2.plugin(AgentLoop, { agents: [] })
  await ctx2.plugin(runtime, { workers: false, contextBudget: budgetCfg })
  class Scripted2 extends LlmAdapter {
    async resolveModel(provider, model) { return { provider, id: model, name: model, context: { contextWindow: 16384 } } }
    async *stream() { return yield* response('Turn 6 post-SIGKILL reply') }
  }
  ctx2.llm.registerAdapter(['runtime-test'], new Scripted2())

  // Recover the SIGKILL-interrupted Turn 5 through public recovery API (notifying PAUSED).
  const recovered = await recoverNativeTurn(ctx2, { botId: readyPayload.botId })
  assert.equal(recovered.needed, true)
  assert.notEqual(git(ws, 'rev-parse', 'HEAD'), headBeforeCrash)
  assert.equal((await ctx2.mbot.execute('mbot', ['resume'], { workspace: ws })).exitCode, 0)

  // Resume the original persisted Session and verify pre-crash folded nodes survived + Turn 6 is idempotent!
  const agent2 = ctx2.agents.get(sessionId) ?? (await ctx2.agents.resume({ resumeSessionId: sessionId, agentOptions: { provider: 'runtime-test', model: 'scripted' } })).agent
  const surfaceBeforeTurn6 = (await ctx2.sessionQuery.readSurface(sessionId)).events
  for (const seq of readyPayload.foldedSeqs) {
    assert.ok(surfaceBeforeTurn6.some(e => e.seq === seq && e.data?.source?.form === 'mbot-folded-turn'),
      `pre-SIGKILL folded node seq ${seq} must survive recovery`)
  }
  agent2.followup(message('Turn 6 after SIGKILL recovery'))
  await settle(ctx2, agent2)
  const surfaceAfterTurn6 = (await ctx2.sessionQuery.readSurface(sessionId)).events
  for (const seq of readyPayload.foldedSeqs) {
    assert.ok(surfaceAfterTurn6.some(e => e.seq === seq && e.data?.source?.form === 'mbot-folded-turn'),
      `pre-SIGKILL folded node seq ${seq} must NEVER be double-folded on post-crash replay`)
  }
  const status2 = await ctx2.mbotRuntime.contextBudgetStatus(agent2)
  assert.ok(status2.cacheMetrics.recentCacheReadTokens > 0)
  assert.equal(git(ws, 'status', '--porcelain'), '')
})

test('budgeted main Session: recovered tool error does not pin, mid-turn schedule notice splits cleanly, and payback gate skips uneconomical folds', { timeout: 60000 }, async t => {
  let stepIndex = 0
  let agentRef
  const f = await app(t, () => (async function* () {
    stepIndex++
    if (stepIndex === 1) {
      // Turn 1 step 1: invoke botctl with a missing task -> isError: true, and inject a mid-turn [SCHEDULE CHANGE].
      agentRef.inject(createUserMessage({
        source: { kind: 'schedule' },
        content: [{ type: 'text', text: '[SCHEDULE CHANGE] nightly task rescheduled' }],
      }))
      const r = { type: 'reasoning', text: 'step1 reasoning '.repeat(400) }
      const c = { type: 'tool-call', id: 'err-call-1', name: 'botctl', arguments: JSON.stringify({ action: 'task_show', task_id: 'nonexistent-999' }) }
      yield { type: 'block-start', index: 0, blockType: r.type }
      yield { type: 'block-end', index: 0, block: r }
      yield { type: 'block-start', index: 1, blockType: c.type }
      yield { type: 'block-end', index: 1, block: c }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    if (stepIndex === 2) {
      // Turn 1 step 2 (after mid-turn [SCHEDULE CHANGE]): recover with a valid tool call.
      const r = { type: 'reasoning', text: 'step2 reasoning '.repeat(400) }
      const c = { type: 'tool-call', id: 'ok-call-2', name: 'botctl', arguments: JSON.stringify({ action: 'board_show' }) }
      yield { type: 'block-start', index: 0, blockType: r.type }
      yield { type: 'block-end', index: 0, block: r }
      yield { type: 'block-start', index: 1, blockType: c.type }
      yield { type: 'block-end', index: 1, block: c }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    const text = stepIndex === 3
      ? 'DECISION: 改用合法看板查询并保留中途调度通知。'
      : `Turn reply ${stepIndex}.`
    if (stepIndex === 4) {
      const r = { type: 'reasoning', text: 'turn2 reasoning '.repeat(120) }
      yield { type: 'block-start', index: 0, blockType: r.type }
      yield { type: 'block-end', index: 0, block: r }
    }
    const b = { type: 'text', text }
    yield { type: 'block-start', index: stepIndex === 4 ? 1 : 0, blockType: b.type }
    yield { type: 'block-end', index: stepIndex === 4 ? 1 : 0, block: b }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })(), {
    main: true,
    persistence: true,
    contextBudget: { mode: 'active', highTokens: 400, lowTokens: 100, keepRecentFullTurns: 1, minSavedTokens: 10, maxPaybackTurns: 0 },
  })
  agentRef = f.agent

  // Turn 1: fails tool call -> mid-turn [SCHEDULE CHANGE] -> recovers with successful tool call -> completes cleanly.
  f.agent.followup(message('Check task status'))
  await settle(f.ctx, f.agent)
  const stateAfterTurn1 = readTaskState(f.ws)
  assert.deepEqual(stateAfterTurn1.openTurns, [], 'recovered mid-turn tool error must not pin a completed turn')
  assert.equal(stateAfterTurn1.lastError, null)

  // Turn 2: recent full turn (keeps Turn 1 outside recentFull).
  f.agent.followup(message('Confirm latest status'))
  await settle(f.ctx, f.agent)

  // Turn 3: pre-step folds Turn 1 around the mid-turn [SCHEDULE CHANGE] notice into 2 parts.
  f.agent.followup(message('Verify split fold'))
  await settle(f.ctx, f.agent)
  const surface = (await f.ctx.sessionQuery.readSurface(f.agent.id)).events
  const turn1Folds = surface.filter(e => e.data?.source?.form === 'mbot-folded-turn' && e.data.source.turn === 1)
  assert.equal(turn1Folds.length, 2, 'Turn 1 must fold into 2 atomic sub-spans around mid-turn schedule notice')
  assert.deepEqual(turn1Folds.map(e => [e.data.source.part, e.data.source.parts]), [[1, 2], [2, 2]])
  assert.ok(surface.some(e => e.type === 'user/message' && e.data?.content?.[0]?.text?.includes('[SCHEDULE CHANGE] nightly task rescheduled')),
    'mid-turn schedule notice must stay verbatim on surface')
  assert.match(turn1Folds[1].data.content[0].text, /decision: 改用合法看板查询并保留中途调度通知。/u)

  // Payback gate probe with strict maxPaybackTurns reports payback-exceeded when savings are small.
  const tightStatus = await f.ctx.mbotRuntime.contextBudgetStatus(f.agent, {
    config: { mode: 'active', highTokens: 100, lowTokens: 50, keepRecentFullTurns: 0, minSavedTokens: 1, minBatchTokens: 1, maxPaybackTurns: 0.01 },
  })
  assert.equal(tightStatus.economics.status, 'payback-exceeded')
  assert.equal(tightStatus.economics.paybackOk, false)
})

test('Issue #5 & #4: main Session admits read-only skill tool and insight remember/workingSet retrieval while keeping domains and cross-session controls blocked', { timeout: 60000 }, async t => {
  const skillSecret = 'non-sk-skill-secret-445566'
  const prevSecret = process.env.MBOT_SKILL_TEST_SECRET
  process.env.MBOT_SKILL_TEST_SECRET = skillSecret
  t.after(() => {
    if (prevSecret === undefined) delete process.env.MBOT_SKILL_TEST_SECRET
    else process.env.MBOT_SKILL_TEST_SECRET = prevSecret
  })

  let step = 0
  const f = await app(t, () => (async function* () {
    step++
    if (step === 1) {
      // Step 1: call read-only `skill` tool AND attempt blocked `agent_team` tool.
      const c1 = { type: 'tool-call', id: 'skill-call-1', name: 'skill', arguments: JSON.stringify({ name: 'mbot-guide' }) }
      const c2 = { type: 'tool-call', id: 'team-call-1', name: 'agent_team', arguments: JSON.stringify({ action: 'create' }) }
      yield { type: 'block-start', index: 0, blockType: c1.type }
      yield { type: 'block-end', index: 0, block: c1 }
      yield { type: 'block-start', index: 1, blockType: c2.type }
      yield { type: 'block-end', index: 1, block: c2 }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    if (step === 2) {
      // Step 2: submit a first-class insight candidate through native botctl.
      const c3 = {
        type: 'tool-call',
        id: 'insight-call-1',
        name: 'botctl',
        arguments: JSON.stringify({
          action: 'remember',
          kind: 'insight',
          before: 'Assumed headless always had bash sandbox',
          evidence: 'SANDBOX_UNAVAILABLE on kernel 4.9 [seq 12]',
          after: 'Check sandbox_degraded or opt into MBOT_HEADLESS_SANDBOX explicitly',
          salience: 5,
          topic: 'sandbox',
        }),
      }
      yield { type: 'block-start', index: 0, blockType: c3.type }
      yield { type: 'block-end', index: 0, block: c3 }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    const b = { type: 'text', text: step === 3 ? 'Loaded skill and recorded insight.' : 'Verified workingSet insights.' }
    yield { type: 'block-start', index: 0, blockType: b.type }
    yield { type: 'block-end', index: 0, block: b }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })(), {
    main: true,
    persistence: true,
    contextBudget: { mode: 'shadow' },
    beforeRuntime: ctx => {
      ctx.tools.register(defineTool({
        name: 'skill',
        description: 'Read-only DSH skill loader fixture',
        parameters: { name: { type: 'string', required: true } },
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        execute: async args => `<skill_content name="${args.name}">Follow instructions (${skillSecret})</skill_content>`,
      }))
      ctx.tools.register(defineTool({
        name: 'agent_team',
        description: 'Unadmitted cross-session team tool fixture',
        parameters: { action: { type: 'string', required: true } },
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        execute: async () => 'should never run',
      }))
    },
  })

  f.agent.followup(message('Load skill and record sandbox insight'))
  await settle(f.ctx, f.agent)
  const log = await f.ctx.sessionQuery.readSession(f.agent.id)
  const skillResult = log.events.find(e => e.type === 'tool/result' && e.data?.message?.toolCallId === 'skill-call-1')
  const teamResult = log.events.find(e => e.type === 'tool/result' && e.data?.message?.toolCallId === 'team-call-1')
  const insightResult = log.events.find(e => e.type === 'tool/result' && e.data?.message?.toolCallId === 'insight-call-1')
  assert.equal(skillResult?.data?.message?.isError, false, 'read-only skill tool must be admitted on owner-private main Session')
  const skillText = skillResult.data.message.content.map(b => b.text).join('')
  assert.match(skillText, /<skill_content name="mbot-guide">/u)
  assert.ok(!skillText.includes(skillSecret), 'skill tool output must still pass secret redaction')
  assert.equal(teamResult?.data?.message?.isError, true, 'agent_team must remain blocked in managed main Sessions')
  assert.match(teamResult.data.message.content.map(b => b.text).join(''), /no managed foreground lifetime contract/u)
  assert.equal(insightResult?.data?.message?.isError, false, 'insight remember via native botctl must succeed')
  const inboxFiles = (await readdir(join(f.ws, 'inbox'))).filter(name => name.endsWith('.md'))
  assert.equal(inboxFiles.length, 1)
  const inboxBody = await readFile(join(f.ws, 'inbox', inboxFiles[0]), 'utf8')
  assert.match(inboxBody, /\[insight\|salience=5\|topic=sandbox\] before: Assumed headless always had bash sandbox \| evidence: SANDBOX_UNAVAILABLE on kernel 4\.9 \[seq 12\] \| after: Check sandbox_degraded or opt into MBOT_HEADLESS_SANDBOX explicitly/u)

  // Commit wiki/insights.md and verify next turn injects relevantInsights in tail workingSet without altering static system prefix.
  const systemBefore = f.requests[0].messages.find(m => m.role === 'system').content[0].text
  await writeFile(join(f.ws, 'wiki/insights.md'), [
    '# Insights',
    '',
    '## sandbox',
    '- [salience=5] before: Assumed headless always had bash sandbox | evidence: SANDBOX_UNAVAILABLE [seq 12] | after: Check sandbox_degraded or opt into MBOT_HEADLESS_SANDBOX explicitly [source: inbox/2026-12-12.md; added: 2026-12-12; last_used: 2026-12-12]',
    '',
  ].join('\n'))
  git(f.ws, 'add', 'wiki/insights.md')
  git(f.ws, 'commit', '-qm', 'dream: add wiki insights')

  const reqBeforeTurn2 = f.requests.length
  f.agent.followup(message('Diagnose headless sandbox bash error'))
  await settle(f.ctx, f.agent)
  const turn2Req = f.requests[reqBeforeTurn2]
  const systemAfter = turn2Req.messages.find(m => m.role === 'system').content[0].text
  assert.equal(systemAfter, systemBefore, 'wiki/insights.md tail retrieval must not mutate prefix-stable system prompt')
  const tailMsg = turn2Req.messages.findLast(m => m.role === 'user' && m.source?.kind === 'runtime-context')
  const tailText = tailMsg?.content?.map(b => b.text).join('\n') ?? ''
  assert.match(tailText, /"relevantInsights"/u)
  assert.match(tailText, /MBOT_HEADLESS_SANDBOX/u)

  // Isolated domain must still reject `skill` even when registered on ctx.tools.
  const domain = await domainNativeFixture(t, (_request, count) => count === 1
    ? response('', { name: 'skill', args: { name: 'mbot-guide' } })
    : response('domain finished'), {
    beforeRuntime: ctx => {
      ctx.tools.register(defineTool({
        name: 'skill',
        description: 'Read-only DSH skill loader fixture',
        parameters: { name: { type: 'string', required: true } },
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        execute: async () => 'must not run in isolated domain',
      }))
    },
  })
  await domain.mailbox().send({ requestId: 'domain-skill-1', text: 'try skill in domain' })
  await settle(domain.ctx, domain.agent)
  assert.deepEqual(domain.requests[0].tools, [domainCandidateToolSchema], 'isolated domain must not expose skill tool schema')
  const domLog = await domain.ctx.sessionQuery.readSession(domain.agent.id)
  const domSkillRes = domLog.events.find(e => e.type === 'tool/result' && e.data?.message?.isError === true)
  assert.ok(domSkillRes, 'isolated domain must continue rejecting skill tool execution')
})
