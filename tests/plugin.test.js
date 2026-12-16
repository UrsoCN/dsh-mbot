import { historicalJournalBridge } from './historical-journal-bridge.mjs'
import { recoverAfterExitedScan } from './recovery-proc.mjs'
import { createHash } from 'node:crypto'
import { HostWriteProxy } from '../core/transaction/write-proxy.js'
import { proveTurnReceipt, pendingReceipt } from '../plugin/receipt-proof.js'
import { AuxiliaryResponse } from '../plugin/dsh-adapter/llm.js'
import { resolveNativeAgent, provisionNativeMain, readColdSessionHeader, statNativeSession } from '../plugin/dsh-adapter/sessions.js'
import { registerConversationBotctl } from '../plugin/conversation-tools.js'
import { writeFileSync } from 'node:fs'
import { selectDreamInputs } from '../core/maintenance/dream-inputs.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, access, writeFile, mkdir, symlink, rename, chmod } from 'node:fs/promises'
import { join } from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import { Context, Service } from '@deepseek-ai/cordis'
import LocalSubprocess from '@deepseek-ai/dsh-subprocess-local'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import Commands from '@deepseek-ai/dsh-commands'
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import { Session, appendPluginRecord, foldSurface } from '@deepseek-ai/dsh-session-store'
import { ArraySessionData, SessionDataService } from '@deepseek-ai/dsh-session-data'
import SessionProjection from '@deepseek-ai/dsh-session-projection'
import { createUserMessage, createAssistantMessage, createToolResultMessage } from '@deepseek-ai/dsh-llm'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import * as plugin from '../plugin/index.js'
import * as tools from '../plugin/tools.js'
import * as commands from '../plugin/commands.js'
import { redact } from '../plugin/redact.js'
import { setTimeout as delay } from 'node:timers/promises'
import { BotRegistry } from '../plugin/instances.js'
import { conversationKey, conversationSource, conversationAccess, reserveConversationRecord, validateConversation } from '../plugin/conversations.js'
import { conversationViewPath, conversationViewPolicy, readConversationView, conversationViewDocument, conversationViewLimits, conversationViewScope, readDomainView } from '../plugin/conversation-view.js'
import { openTurn } from '../plugin/turn.js'
import { readDomainTransaction, executeDomainData } from '../core/transaction/domain.js'
import { contextHash, contextSnapshotType, contextReferences, verifyContextCut, validateContextSnapshot } from '../plugin/context-state.js'
import { candidatePath, parseCandidates, candidateText, candidateLimits, readCandidateFile, verifyCandidateAudit } from '../plugin/domain-candidates.js'
import { domainOwnership, domainCandidateOwnership } from '../plugin/domain-contract.js'
import { captureDomainDream } from '../plugin/dsh-adapter/maintenance-evidence.js'
import { validateDomainDreamPlan, domainDreamRequest } from '../core/maintenance/domain-dream-plan.js'
import { sealContextAudit } from '../plugin/context-audit.js'
import { recoveryInput, journalDigest, validateRecoveryProof } from '../plugin/recovery-proof.js'
import { verifyRecoveryAudit } from '../plugin/recovery-audit.js'
import { conversationMessageBinding, conversationMessage, validateConversationMessage } from '../plugin/conversation-messages.js'
import { validateDomainMessage } from '../core/conversation/message.js'
import { MessageIndex } from '../plugin/messages.js'
import { processStart, currentBootId } from '../plugin/recovery.js'

const root = await mkdtemp('/tmp/mbot-plugin-tests.')
process.env.XDG_CONFIG_HOME = join(root, 'config')
process.env.DSH_HOME = join(root, 'dsh')
process.env.GIT_AUTHOR_NAME = process.env.GIT_COMMITTER_NAME = 'mbot plugin tests'
process.env.GIT_AUTHOR_EMAIL = process.env.GIT_COMMITTER_EMAIL = 'mbot-tests@example.invalid'
delete process.env.MBOT_RUN_ID
delete process.env.MBOT_WS
let seq = 0

async function app(t) {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(LocalSubprocess)
  let mode = 'danger-full-access'
  class Policy extends Service {
    constructor(ctx) { super(ctx, 'sandboxPolicy') }
    resolve() { return { mode, workspaceRoot: root } }
  }
  await ctx.plugin(Policy)
  await ctx.plugin(SessionDataService)
  await ctx.plugin(SessionProjection)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(Tools)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(Commands)
  const ws = join(root, `workspace ${++seq}`)
  const owner = ctx.plugin(plugin, { workspace: ws })
  await owner
  await ctx.plugin(tools)
  await ctx.plugin(commands)
  const result = await ctx.mbot.execute('mbot', ['init'])
  assert.equal(result.exitCode, 0, result.stderr)
  return { ctx, ws, owner, mode: value => { mode = value } }
}

function createSession(id, events = [], header) {
  const sessionHeader = header ?? { version: SESSION_FORMAT_VERSION, id, createdAt: Date.now(), cwd: process.cwd(), isSeeded: false }
  return Session.fromData(new ArraySessionData({ header: sessionHeader, inheritedEventCount: 0, events }, undefined), { mode: 'create' })
}
function git(ws, ...args) { return execFileSync('git', ['-C', ws, ...args], { encoding: 'utf8' }).trim() }
async function call(ctx, args, extra = {}) {
  const batch = await ctx.tools.execute({ calls: [{ type: 'tool-call', id: `mbot-test-${++seq}`, name: 'botctl', arguments: JSON.stringify(args) }],
    signal: new AbortController().signal, ...extra })
  return batch.results[0].result
}
function text(result) { return result.content.filter(block => block.type === 'text').map(block => block.text).join('\n') }

test('auxiliary stream preserves native deltas and requires an explicit text-only stop', async () => {
  const signal = new AbortController().signal
  const request = Object.freeze({ purpose: 'mbot-compaction', signal })
  const usage = { inputTokens: 3, outputTokens: 2 }
  const response = new AuxiliaryResponse('budget')
  await response.consume({ llm: { async *stream(actual) {
    assert.equal(actual, request)
    yield { type: 'text-delta', index: 0, text: '中' }
    yield { type: 'text-delta', index: 0, text: '文' }
    yield { type: 'reasoning-delta', index: 1, text: 'reason' }
    yield { type: 'usage', usage }
    yield { type: 'finish', reason: { kind: 'stop' } }
  } } }, request)
  assert.deepEqual(response.blocks(), [{ type: 'text', text: '中文' }, { type: 'reasoning', text: 'reason' }])
  assert.deepEqual(response.usage, usage)
  assert.equal(response.isCompleteText(), true)
  for (const terminal of [undefined, { type: 'finish', reason: { kind: 'error', failure: { message: 'backend failed' } } }]) {
    const failed = new AuxiliaryResponse('budget')
    await failed.consume({ llm: { async *stream() {
      yield { type: 'text-delta', index: 0, text: 'partial' }
      if (terminal) yield terminal
    } } }, request)
    assert.equal(failed.isCompleteText(), false)
    assert.deepEqual(failed.blocks(), [{ type: 'text', text: 'partial' }])
  }
})

test('auxiliary stream budgets all native chunk bytes and retains partial audit on cancellation', async () => {
  const first = { type: 'text-delta', index: 0, text: '中文' }
  const response = new AuxiliaryResponse('exact stream budget', Buffer.byteLength(JSON.stringify(first)))
  await assert.rejects(response.consume({ llm: { async *stream() {
    yield first
    yield { type: 'finish', reason: { kind: 'stop' } }
  } } }, { signal: new AbortController().signal }), /exact stream budget/u)
  assert.deepEqual(response.blocks(), [{ type: 'text', text: '中文' }])
  assert.equal(response.sawFinish, false)
  const controller = new AbortController(), failure = new Error('cancel owned stream')
  const cancelled = new AuxiliaryResponse('budget')
  await assert.rejects(cancelled.consume({ llm: { async *stream() {
    yield first
    controller.abort(failure)
    yield { type: 'finish', reason: { kind: 'stop' } }
  } } }, { signal: controller.signal }), error => error === failure)
  assert.deepEqual(cancelled.blocks(), [{ type: 'text', text: '中文' }])
  assert.equal(cancelled.isCompleteText(), false)
})

test('native adapter resolves existing entities and creates only on exact main not-found', async () => {
  const agent = { id: 'reserved-main' }
  const missing = Object.assign(new Error('missing'), { code: 'session/not-found' })
  const unreadable = Object.assign(new Error('unreadable'), { code: 'session/unreadable' })
  let result = { error: missing }, creates = 0
  const controller = {
    async resolveAgent() { return result },
    async create(input) { creates++; result = { agent }; return input },
  }
  const ctx = { get: name => name === 'sessionController' ? controller : undefined }
  await assert.rejects(resolveNativeAgent(ctx, agent.id), error => error === missing)
  assert.equal(creates, 0)
  assert.deepEqual(await provisionNativeMain(ctx, { workspaceId: 'workspace', sessionId: agent.id }), { agent, newlyCreated: true })
  assert.deepEqual(await provisionNativeMain(ctx, { workspaceId: 'workspace', sessionId: agent.id }), { agent, newlyCreated: false })
  assert.equal(creates, 1)
  result = { error: unreadable }
  await assert.rejects(provisionNativeMain(ctx, { workspaceId: 'workspace', sessionId: agent.id }), error => error === unreadable)
  assert.equal(creates, 1)
})

test('native cold adapter closes its read handle and stat never opens or resolves an entity', async () => {
  const header = { id: 'cold', cwd: '/isolated' }, calls = []
  const persistence = {
    async open(id, access) { calls.push(['open', id, access]); return { header, async close() { calls.push(['close']) } } },
    async stat(id, options) { calls.push(['stat', id, options]); return undefined },
  }
  const ctx = { get: name => name === 'sessionPersistence' ? persistence : undefined }
  const observed = await readColdSessionHeader(ctx, 'cold')
  assert.deepEqual(observed, header)
  assert.notEqual(observed, header)
  assert.deepEqual(calls, [['open', 'cold', 'read'], ['close']])
  calls.length = 0
  const options = { signal: new AbortController().signal }
  assert.deepEqual(await statNativeSession(ctx, 'cold', options), { available: true, snapshot: undefined })
  assert.deepEqual(calls, [['stat', 'cold', options]])
  assert.deepEqual(await statNativeSession({ get: () => undefined }, 'cold'), { available: false, snapshot: undefined })
  const failure = new Error('close failed')
  persistence.open = async () => ({ header, async close() { throw failure } })
  await assert.rejects(readColdSessionHeader(ctx, 'cold'), error => error === failure)
})

test('native tool pipeline builds a task, enforces blocked reason and leaves memory unchanged', async t => {
  const { ctx, ws } = await app(t)
  const memory = await readFile(join(ws, 'MEMORY.md'), 'utf8')
  const created = await call(ctx, { action: 'board_add', text: 'native tool task', owner: 'coder' })
  assert.equal(created.isError, false)
  assert.match(text(created), /001/u)
  assert.match(git(ws, 'log', '-1', '--format=%s'), /^human: board add 001/u)
  assert.equal((await call(ctx, { action: 'board_set', task_id: '001', state: 'blocked' })).isError, true)
  assert.equal((await call(ctx, { action: 'board_set', task_id: '001', state: 'blocked', reason: 'external dependency' })).isError, false)
  assert.equal((await call(ctx, { action: 'task_result', task_id: '001', text: 'line one\n## literal section\nline three', as: 'coder' })).isError, false)
  assert.equal((await call(ctx, { action: 'remember', text: 'native candidate', as: 'chief', task_id: '001' })).isError, false)
  assert.equal(await readFile(join(ws, 'MEMORY.md'), 'utf8'), memory)
  assert.equal((await call(ctx, { action: 'lint' })).isError, false)
  assert.equal(git(ws, 'status', '--porcelain'), '')
  assert.equal(git(ws, 'check-ignore', '.env', '.mbot/runs/sample.jsonl'), '.env\n.mbot/runs/sample.jsonl')
})

test('host tool permission refusal happens before any mutation, even for agentless calls', async t => {
  const { ctx, ws, mode } = await app(t)
  const head = git(ws, 'rev-parse', 'HEAD')
  for (const value of ['read-only', 'workspace-write']) {
    mode(value)
    const result = await call(ctx, { action: 'board_add', text: 'must be denied' })
    assert.equal(result.isError, true)
    assert.match(text(result), /approval|escalat/iu)
    assert.equal(git(ws, 'rev-parse', 'HEAD'), head)
  }
})

test('one-call approval authorizes a host operation without changing the session mode', async t => {
  const { ctx, ws, mode } = await app(t)
  mode('workspace-write')
  const requests = []
  class Approval extends Service {
    constructor(ctx) { super(ctx, 'approval') }
    async request(request) { requests.push(request); return 'allowed-once' }
  }
  await ctx.plugin(Approval)
  const definition = ctx.tools.get('botctl')
  const agent = { session: {} }
  await definition.execute({ action: 'board_add', text: 'approved operation' }, { agent, callId: 'approval-call', signal: new AbortController().signal })
  assert.equal(requests.length, 1)
  assert.equal(requests[0].toolName, 'botctl')
  assert.equal(ctx.sandboxPolicy.resolve().mode, 'workspace-write')
  assert.match(await readFile(join(ws, 'BOARD.md'), 'utf8'), /approved operation/u)
})

test('pending delegation approval preserves the captured role and task arguments', async t => {
  const { ctx, mode } = await app(t)
  mode('workspace-write')
  const entered = Promise.withResolvers()
  const approval = Promise.withResolvers()
  const calls = []
  class Approval extends Service {
    constructor(ctx) { super(ctx, 'approval') }
    request() { entered.resolve(); return approval.promise }
  }
  class Runtime extends Service {
    constructor(ctx) { super(ctx, 'mbotRuntime') }
    async workerAction(agent, action, args, signal) {
      calls.push({ agent, action, args, signal })
      return { workerId: 'captured-worker' }
    }
  }
  await ctx.plugin(Approval)
  await ctx.plugin(Runtime)
  const args = { action: 'worker_spawn', bot: 'coder', task_id: '001' }
  const agent = { session: {} }
  const signal = new AbortController().signal
  const definition = registerConversationBotctl({ mbot: ctx.mbot, sandboxPolicy: ctx.sandboxPolicy,
    get: name => ctx.get(name), tools: { register: definition => definition } }, { workers: true })
  const operation = definition.execute(args, { agent, signal, callId: 'capture-delegation' })
  await entered.promise
  Object.assign(args, { action: 'worker_stop', bot: 'reviewer', task_id: '002', worker_id: 'other' })
  approval.resolve('allowed-once')
  assert.equal(await operation, JSON.stringify({ workerId: 'captured-worker' }))
  assert.deepEqual(calls, [{ agent, action: 'worker_spawn', args: { action: 'worker_spawn', bot: 'coder', task_id: '001' }, signal }])
  assert.equal(ctx.sandboxPolicy.resolve().mode, 'workspace-write')
})

test('schema and argument errors cannot execute shell input or host run/dream actions', async t => {
  const { ctx, ws } = await app(t)
  const head = git(ws, 'rev-parse', 'HEAD')
  for (const request of [{ action: 'run', text: 'forbidden' }, { action: 'board_add' },
    { action: 'board_set', task_id: '001', state: 'oops' }, { action: 'remember', text: '--help' }]) {
    assert.equal((await call(ctx, request)).isError, true)
  }
  assert.equal(git(ws, 'rev-parse', 'HEAD'), head)
  const marker = join(root, 'shell-injection')
  const literal = `$(touch ${marker}) backticks \`false\``
  assert.equal((await call(ctx, { action: 'board_add', text: literal })).isError, false)
  assert.match(await readFile(join(ws, 'BOARD.md'), 'utf8'), /\$\(touch /u)
  await assert.rejects(access(marker))
})

test('managed runs cannot use native tools or human controls to bypass the Bash guard', async t => {
  const { ctx, ws } = await app(t)
  process.env.MBOT_RUN_ID = 'inside-managed-run'
  try {
    assert.equal((await call(ctx, { action: 'board_add', text: 'forbidden' })).isError, true)
    const command = ctx.commands.find({}, 'mbot')
    assert.equal((await command.handler({ rawInput: 'dream', signal: new AbortController().signal })).kind, 'error')
    assert.equal(git(ws, 'log', '-1', '--format=%s'), 'human: init')
  } finally { delete process.env.MBOT_RUN_ID }
})

test('slash commands execute without a model and treat request text literally', async t => {
  const { ctx } = await app(t)
  const command = ctx.commands.find({}, 'mbot')
  assert.equal(command.recordInput, false)
  const status = await command.handler({ rawInput: 'status', signal: new AbortController().signal })
  assert.equal(status.kind, 'success')
  assert.match(status.text, /Workspace: /u)
  assert.equal((await command.handler({ rawInput: 'unknown', signal: new AbortController().signal })).kind, 'error')
  assert.deepEqual(commands.commandArgs('run say hello; $(touch /tmp/should-not-execute)'), { program: 'mbot', argv: ['run', 'chief', 'say hello; $(touch /tmp/should-not-execute)'] })
  assert.deepEqual(commands.commandArgs('init /tmp/path with spaces'), { program: 'mbot', argv: ['init', '/tmp/path with spaces'] })
  assert.deepEqual(commands.commandArgs('recover'), { program: 'host', argv: ['recover'] })
})

test('commands.execute persists native lifecycle events without model-visible content', async t => {
  const { ctx } = await app(t)
  const session = createSession('mbot-command-lifecycle')
  const agent = { session }
  const signal = new AbortController().signal
  for (const line of ['/mbot status', '/mbot unknown', '/mbot help']) {
    const execution = await ctx.commands.execute(agent, line, [], signal)
    assert.ok(execution.result.text)
    const [run, done] = session.snapshotEvents().slice(-2)
    assert.equal(run.type, 'command/run')
    assert.equal(done.type, 'command/done')
    assert.equal(run.data.commandId, done.data.commandId)
    assert.equal(done.data.text, execution.result.text)
    assert.equal(run.data.args, undefined)
  }
  assert.ok(session.snapshotEvents().every(event => event.type.startsWith('command/')))
  assert.equal(session.surface.nodes.length, 0)
})

test('command lifecycle exposes running work and settles cancellation as a visible error', async t => {
  const { ctx } = await app(t)
  const session = createSession('mbot-cancel-command')
  const controller = new AbortController()
  const entered = Promise.withResolvers()
  ctx.mbot.execute = (_program, _args, { signal }) => new Promise((_resolve, reject) => {
    entered.resolve()
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
  const execution = ctx.commands.execute({ session }, '/mbot status', [], controller.signal)
  await entered.promise
  assert.equal(session.snapshotEvents().at(-1).type, 'command/run')
  controller.abort(new Error('cancelled'))
  await assert.rejects(execution, /cancelled/u)
  const settled = session.snapshotEvents().at(-1)
  assert.equal(settled.type, 'command/done')
  assert.equal(settled.data.kind, 'error')
  assert.match(settled.data.text, /cancelled/iu)
})

async function configEditor(ctx, owner, initial) {
  await owner.dispose()
  class MemoryLoader extends Loader { commit() {} }
  await ctx.plugin(MemoryLoader)
  ctx.loader.builtins['mbot-selection'] = plugin
  const id = await ctx.loader.create({ name: 'cordis:mbot-selection', config: { workspace: initial } })
  await ctx.loader.await()
  let raw = { workspace: initial }
  let fail = false
  const entry = ctx.loader.resolve(id)
  class Editor extends Service {
    constructor(ctx) { super(ctx, 'configEditor') }
    entries() { return [entry] }
    configuration() { return [{ entry, inherited: {}, override: structuredClone(raw) }] }
    async edit(target, change) {
      assert.equal(target.fiber.uid, entry.fiber.uid)
      const next = change(raw, {})
      if (fail) throw new Error('disk write failed')
      entry.fiber.resolveConfig(next)
      await ctx.loader.update(id, { config: next })
      raw = next
    }
  }
  await ctx.plugin(Editor)
  return { raw: () => structuredClone(raw), fail: () => { fail = true }, edit: change => ctx.configEditor.edit(entry, change),
    update: async path => { raw = { ...raw, workspace: path, ...(raw.registry ? { registry: { ...raw.registry, revision: raw.registry.revision + 1, selectedBotId: null } } : {}) }; await ctx.loader.update(id, { config: raw }) } }
}

test('init selects a canonical Unicode directory and failed init keeps the previous selection', async t => {
  const { ctx, ws, owner } = await app(t)
  const editor = await configEditor(ctx, owner, ws)
  const directory = join(root, '文档', 'bot with spaces')
  const agent = { session: createSession('mbot-init-command') }
  const signal = new AbortController().signal
  const result = await ctx.commands.execute(agent, `/mbot init ${directory}/../bot with spaces`, [], signal)
  assert.equal(result.result.kind, 'success', result.result.text)
  assert.match(result.result.text, /Next: \/mbot status/u)
  assert.equal(editor.raw().workspace, directory)
  assert.equal(editor.raw().registry.bots.length, 1)
  assert.equal(editor.raw().registry.bots[0].workspacePath, directory)
  assert.equal(editor.raw().registry.selectedBotId, editor.raw().registry.bots[0].botId)
  assert.equal(ctx.mbot.workspace(), directory)
  const status = await ctx.commands.execute(agent, '/mbot status', [], signal)
  assert.ok(status.result.text.includes(`Workspace: ${directory}`))
  assert.equal((await ctx.mbot.initialize(directory)).exitCode, 1)
  assert.equal(ctx.mbot.workspace(), directory)
  assert.equal(git(directory, 'status', '--porcelain'), '')
})

test('selection persistence failure retains the old config and reports the initialized repository', async t => {
  const { ctx, ws, owner } = await app(t)
  const editor = await configEditor(ctx, owner, ws)
  editor.fail()
  const directory = join(root, 'unsaved init')
  const result = await ctx.mbot.initialize(directory)
  assert.equal(result.exitCode, 1)
  assert.match(result.stdout, /Initialized/u)
  assert.match(result.stderr, /selection was not saved: disk write failed/u)
  assert.equal(ctx.mbot.workspace(), ws)
  assert.equal(git(directory, 'log', '-1', '--format=%s'), 'human: init')
})

test('parallel init is serialized and does not overwrite a concurrent configuration edit', async t => {
  const { ctx, ws, owner } = await app(t)
  const editor = await configEditor(ctx, owner, ws)
  const paths = [join(root, 'queued A'), join(root, 'queued B')]
  const results = await Promise.all(paths.map(path => ctx.mbot.initialize(path)))
  assert.ok(results.every(result => result.exitCode === 0))
  assert.equal(ctx.mbot.workspace(), paths[1])
  const original = ctx.mbot.execute.bind(ctx.mbot)
  ctx.mbot.execute = async (...args) => {
    const result = await original(...args)
    await editor.update(ws)
    return result
  }
  const changed = await ctx.mbot.initialize(join(root, 'selection conflict'))
  assert.equal(changed.exitCode, 1)
  assert.match(changed.stderr, /newer selection retained/u)
  assert.equal(ctx.mbot.workspace(), ws)
})

test('import preserves an existing dirty repository and deduplicates canonical directory aliases', async t => {
  const { ctx, ws, owner } = await app(t)
  const editor = await configEditor(ctx, owner, ws)
  await writeFile(join(ws, 'user-notes.txt'), 'keep this untracked file\n')
  const head = git(ws, 'rev-parse', 'HEAD')
  const status = git(ws, 'status', '--porcelain')
  const memory = await readFile(join(ws, 'MEMORY.md'))
  const bot = await ctx.mbot.importBot(ws, { name: '源', defaultRole: 'coder' })
  assert.equal(bot.defaultRole, 'coder')
  assert.equal(bot.workspaceId, null)
  assert.equal(bot.mainSessionId, null)
  assert.equal(ctx.mbot.registry().selectedBotId, null)
  const revision = ctx.mbot.registry().revision
  const alias = join(root, `import-alias-${++seq}`)
  await symlink(ws, alias)
  assert.equal((await ctx.mbot.importBot(alias)).botId, bot.botId)
  assert.equal(ctx.mbot.registry().revision, revision)
  assert.equal(editor.raw().registry.bots.length, 1)
  assert.equal(git(ws, 'rev-parse', 'HEAD'), head)
  assert.equal(git(ws, 'status', '--porcelain'), status)
  assert.deepEqual(await readFile(join(ws, 'MEMORY.md')), memory)
  const imported = await ctx.commands.execute({ session: createSession('headless-import') }, `/mbot import ${alias}`, [], new AbortController().signal)
  assert.equal(imported.result.kind, 'success')
  assert.match(imported.result.text, /Native main Session is unavailable/u)
  assert.equal(ctx.mbot.registry().revision, revision)
  await assert.rejects(ctx.mbot.importBot(alias, { name: 'different' }), /already registered/u)
  const snapshot = ctx.mbot.registry()
  snapshot.bots[0].name = 'external mutation'
  assert.equal(ctx.mbot.registry().bots[0].name, '源')
})

const groupSource = () => ({ adapterId: 'fixture', platform: 'qq', accountId: 'bot-account', spaceId: 'group-a',
  threadId: null, visibility: 'group', principalId: null })

test('conversation identities separate domains and require explicit source and access fields', () => {
  const source = groupSource()
  const key = conversationKey(source)
  assert.equal(conversationKey(Object.fromEntries(Object.entries(source).reverse())), key)
  assert.equal(conversationSource({ ...source, spaceId: '😀'.repeat(1024) }).spaceId, '😀'.repeat(1024))
  assert.throws(() => conversationSource({ ...source, spaceId: '😀'.repeat(1025) }))
  for (const field of ['adapterId', 'platform', 'accountId', 'spaceId', 'threadId']) {
    assert.notEqual(conversationKey({ ...source, [field]: 'other' }), key)
  }
  for (const visibility of ['user-private', 'peer']) {
    assert.notEqual(conversationKey({ ...source, visibility, principalId: 'alice' }), key)
    assert.notEqual(conversationKey({ ...source, visibility, principalId: 'alice' }),
      conversationKey({ ...source, visibility, principalId: 'bob' }))
  }
  for (const invalid of [
    { ...source, extra: 'ignored?' }, { ...source, sessionId: 'private-main' }, { ...source, visibility: 'owner-private' },
    { ...source, principalId: 'alice' }, { ...source, visibility: 'user-private' },
    { ...source, threadId: undefined }, { ...source, principalId: undefined },
    ...['', ' alice', 'alice ', 'a\nb', 'a\0b', 'x'.repeat(1025)].map(accountId => ({ ...source, accountId })),
    Object.fromEntries(Object.entries(source).filter(([key]) => key !== 'threadId')),
  ]) assert.throws(() => conversationSource(invalid))
  const access = { source, allowedSenders: ['bob', 'alice'], replyRoute: 'group-a-route' }
  assert.deepEqual(conversationAccess(access).allowedSenders, ['alice', 'bob'])
  for (const invalid of [
    { ...access, allowedSenders: [] }, { ...access, allowedSenders: ['alice', 'alice'] },
    { ...access, allowedSenders: [' alice'] }, { ...access, replyRoute: '' }, { ...access, extra: true },
    { ...access, source: { ...source, visibility: 'peer', principalId: 'alice' } },
  ]) assert.throws(() => conversationAccess(invalid))
  const record = reserveConversationRecord('bot-00000000-0000-0000-0000-000000000001', access)
  for (const invalid of [
    { ...record, extra: true }, { ...record, conversationKey: 'domain:' + '0'.repeat(64) },
    { ...record, state: 'ready' }, { ...record, createdAt: '2026-11-28' },
    { ...record, source: { ...source, threadId: undefined } },
  ]) assert.throws(() => validateConversation(invalid))
})

test('concurrent conversation reservations are persistent, immutable and bound to their own Bot', async t => {
  const { ctx, ws, owner } = await app(t)
  const editor = await configEditor(ctx, owner, ws)
  const a = await ctx.mbot.importBot(ws, { name: 'Conversation A' })
  const access = { source: groupSource(), allowedSenders: ['bob', 'alice'], replyRoute: 'group-route' }
  const original = structuredClone(access), before = ctx.mbot.registry()
  const head = git(ws, 'rev-parse', 'HEAD')
  const first = ctx.mbot.reserveConversation(a.botId, access)
  access.source.spaceId = 'mutated-after-call'; access.allowedSenders.push('mallory'); access.replyRoute = 'redirect'
  const [one, two] = await Promise.all([first, ctx.mbot.reserveConversation(a.botId, original)])
  assert.deepEqual(one, two)
  assert.equal(one.state, 'reserved')
  assert.equal(ctx.mbot.registry().revision, before.revision + 1)
  assert.equal(editor.raw().registry.conversations.length, 1)
  assert.equal(git(ws, 'rev-parse', 'HEAD'), head)
  assert.equal(ctx.mbot.leases.size, 0)
  one.source.spaceId = 'returned-mutation'; one.allowedSenders.push('mallory')
  assert.deepEqual(ctx.mbot.conversation(a.botId, original.source), two)
  assert.deepEqual(ctx.mbot.authorizeConversation(a.botId, { ...original.source, senderId: 'alice', replyRoute: 'group-route' }), two)
  for (const change of [{ senderId: 'mallory' }, { replyRoute: 'redirect' }, { accountId: 'other' }, { extra: true }]) {
    assert.throws(() => ctx.mbot.authorizeConversation(a.botId, { ...original.source, senderId: 'alice', replyRoute: 'group-route', ...change }))
  }
  await assert.rejects(ctx.mbot.reserveConversation(a.botId, { ...original, replyRoute: 'redirect' }), /permission or reply route/u)
  await assert.rejects(ctx.mbot.reserveConversation(a.botId, { ...original, allowedSenders: ['alice'] }), /permission or reply route/u)
  await assert.rejects(ctx.mbot.reserveConversation(a.botId, original, { revision: before.revision }), /registry changed/u)
  const bPath = join(root, `conversation-B-${++seq}`)
  assert.equal((await ctx.mbot.initialize(bPath)).exitCode, 0)
  const b = ctx.mbot.bot(), other = await ctx.mbot.reserveConversation(b.botId, original)
  assert.notEqual(other.sessionId, two.sessionId)
  assert.notEqual(other.conversationId, two.conversationId)
  assert.equal(ctx.mbot.workspace({ sessionId: two.sessionId }), ws)
  assert.equal(ctx.mbot.workspace({ sessionId: other.sessionId }), bPath)
  const persisted = editor.raw()
  assert.deepEqual(BotRegistry(JSON.parse(JSON.stringify(persisted.registry))), ctx.mbot.registry())
  const registry = ctx.mbot.registry()
  for (const mutate of [
    r => ({ ...r, conversations: [] }),
    r => ({ ...r, schemaVersion: 2, conversations: undefined }),
    r => ({ ...r, conversations: r.conversations.map(c => ({ ...c, replyRoute: 'redirect' })) }),
    r => ({ ...r, conversations: r.conversations.map(c => ({ ...c, extra: true })) }),
    r => ({ ...r, conversations: r.conversations.map(c => ({ ...c, source: { ...c.source, threadId: undefined } })) }),
    r => ({ ...r, conversations: [...r.conversations, r.conversations[0]] }),
    r => ({ ...r, bots: r.bots.map(c => ({ ...c, workspaceId: 'workspace', mainSessionId: two.sessionId })) }),
  ]) {
    await assert.rejects(editor.edit(current => ({ ...current, registry: mutate(current.registry) })))
    assert.deepEqual(ctx.mbot.registry(), registry)
  }
  editor.fail()
  await assert.rejects(ctx.mbot.reserveConversation(a.botId, { ...original, source: { ...original.source, threadId: 'new-thread' } }), /disk write failed/u)
  assert.deepEqual(ctx.mbot.registry(), registry)
})

test('reserved conversation cannot invoke data tools or owner commands without a Runtime', async t => {
  const { ctx, ws, owner } = await app(t)
  await configEditor(ctx, owner, ws)
  const bot = await ctx.mbot.importBot(ws)
  const conversation = await ctx.mbot.reserveConversation(bot.botId, { source: groupSource(), allowedSenders: ['alice'], replyRoute: 'route' })
  const agent = { id: conversation.sessionId, session: createSession(conversation.sessionId) }
  const signal = new AbortController().signal, head = git(ws, 'rev-parse', 'HEAD')
  await assert.rejects(ctx.mbot.beginTurn({ botId: bot.botId, sessionId: agent.id, turn: 1, request: 'must not start' }), /visibility filtering/u)
  await assert.rejects(ctx.mbot.execute('botctl', ['boot', 'chief'], { sessionId: agent.id }), /no data tool/u)
  await assert.rejects(ctx.tools.get('botctl').execute({ action: 'boot' }, { agent, callId: 'reserved', signal }), /no data tool/u)
  for (const command of ['/mbot status', '/mbot select ' + bot.botId, '/mbot remove ' + bot.botId]) {
    const result = await ctx.commands.execute(agent, command, [], signal)
    assert.equal(result.result.kind, 'error')
    assert.match(result.result.text, /owner management/u)
  }
  await assert.rejects(ctx.mbot.removeBot(bot.botId), /requires MBot Runtime/u)
  assert.equal(git(ws, 'rev-parse', 'HEAD'), head)
  assert.equal(ctx.mbot.leases.size, 0)
})

async function publishConversationView(ws, record, role = 'chief') {
  const own = `memory/conversations/${record.conversationId}`
  const policy = { schemaVersion: 1, botId: record.botId, conversationId: record.conversationId,
    conversationKey: record.conversationKey, role, protocol: 'memory/shared/AGENTS.md', soul: `memory/shared/${role}.md`,
    memory: ['memory/shared/MEMORY.md', `${own}/MEMORY.md`], references: [`${own}/wiki/topic.md`] }
  for (const [path, text] of [
    [policy.protocol, 'Use only the declared domain documents.'], [policy.soul, 'Public role description.'],
    [policy.memory[0], 'Explicitly shared fact.'], [policy.memory[1], `Domain-only fact ${record.conversationId}.`],
    [policy.references[0], 'A selected reference; private links are not permissions.'],
    [conversationViewPath(record), JSON.stringify(policy)],
  ]) {
    await mkdir(join(ws, path.slice(0, path.lastIndexOf('/'))), { recursive: true })
    await writeFile(join(ws, path), text)
  }
  git(ws, 'add', 'memory')
  git(ws, 'commit', '-m', 'human: publish conversation knowledge')
  return policy
}

test('Host retains subprocess ownership when range exit is not positively confirmed', async t => {
  const { ctx, ws, owner } = await app(t)
  const service = ctx.mbot, proxy = service.writeProxy
  const socketPath = await service.ensureWriteProxy(), directory = service.proxyDir
  const provider = ctx.subprocess, spawn = provider.spawn.bind(provider)
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  let handle, confirm = false
  provider.spawn = spec => {
    handle = spawn(spec)
    const wait = handle.waitForExit.bind(handle)
    // Observe the real fixture range, but simulate a provider refusing to certify it.
    handle.waitForExit = async signal => {
      if (!await wait(signal) || !confirm) return false
      entered.resolve()
      await release.promise
      return true
    }
    return handle
  }
  try {
    const before = git(ws, 'rev-parse', 'HEAD')
    await assert.rejects(ctx.mbot.execute('mbot', ['status'], { workspace: ws, forceSubprocess: true }), /range exit is unconfirmed/u)
    assert.equal(ctx.mbot.active.has(handle), true)
    assert.equal(git(ws, 'rev-parse', 'HEAD'), before)
    assert.equal(git(ws, 'status', '--porcelain'), '')
    confirm = true
    const disposing = owner.dispose()
    await entered.promise
    assert.equal(proxy.closed, true)
    await access(socketPath)
    const competitor = new HostWriteProxy()
    try { await assert.rejects(competitor.listen(directory), { code: 'EADDRINUSE' }) }
    finally { await competitor.close() }
    release.resolve()
    await disposing
    assert.equal(service.active.size, 0)
    await assert.rejects(access(socketPath), { code: 'ENOENT' })
  } finally { confirm = true; release.resolve(); provider.spawn = spawn }
})

test('conversation views read only explicitly published Git documents and inspect without text or activation', async t => {
  const { ctx, ws, owner } = await app(t)
  await configEditor(ctx, owner, ws)
  const bot = await ctx.mbot.importBot(ws)
  const record = await ctx.mbot.reserveConversation(bot.botId, { source: groupSource(), allowedSenders: ['alice'], replyRoute: 'route' })
  await assert.rejects(ctx.mbot.inspectConversationView(bot.botId, record.source), /incomplete/u)
  for (const path of ['AGENTS.md', 'MEMORY.md', 'bots/chief/SOUL.md', 'bots/chief/MEMORY.md', 'BOARD.md']) {
    await writeFile(join(ws, path), `PRIVATE CANARY ${path}\n`)
  }
  git(ws, 'add', 'AGENTS.md', 'MEMORY.md', 'bots', 'BOARD.md')
  git(ws, 'commit', '-m', 'human: private knowledge')
  const policy = await publishConversationView(ws, record)
  const head = git(ws, 'rev-parse', 'HEAD'), view = readConversationView(ws, head, record, 'chief')
  assert.ok(!JSON.stringify(view).includes('PRIVATE CANARY'))
  assert.equal(view.knowledge.schemaVersion, 2)
  assert.equal(view.knowledge.scope.conversationId, record.conversationId)
  assert.equal(view.documents.length, 5)
  assert.equal(conversationViewDocument(view, policy.memory[0]), 'Explicitly shared fact.')
  for (const path of ['MEMORY.md', 'BOARD.md', 'tasks/001.md', 'wiki/index.md', 'memory/shared/unlisted.md', '../MEMORY.md']) {
    assert.throws(() => conversationViewDocument(view, path), /outside/u)
  }
  assert.throws(() => { view.documents[0].text = 'changed' }, TypeError)
  const forged = structuredClone(view)
  forged.documents[2].text = 'tampered'
  assert.throws(() => conversationViewDocument(forged, policy.memory[0]), /contradicts/u)
  await writeFile(join(ws, policy.memory[0]), 'UNCOMMITTED private draft')
  assert.equal(conversationViewDocument(readConversationView(ws, undefined, record, 'chief'), policy.memory[0]), 'Explicitly shared fact.')
  const dirty = git(ws, 'status', '--porcelain')
  const inspected = await ctx.mbot.inspectConversationView(bot.botId, record.source)
  assert.deepEqual(inspected.knowledge, view.knowledge)
  assert.equal(inspected.head, head)
  assert.ok(!JSON.stringify(inspected).includes('Explicitly shared fact'))
  assert.ok(inspected.documents.every(file => !Object.hasOwn(file, 'text') && file.bytes > 0))
  inspected.knowledge.scope.botId = 'mutated response'
  assert.equal((await ctx.mbot.inspectConversationView(bot.botId, record.source)).knowledge.scope.botId, bot.botId)
  await assert.rejects(ctx.mbot.inspectConversationView(bot.botId, record.source, { signal: AbortSignal.abort() }))
  assert.equal(git(ws, 'status', '--porcelain'), dirty)
  assert.equal(git(ws, 'rev-parse', 'HEAD'), head)
  assert.equal(ctx.mbot.leases.size, 0)
  assert.equal(ctx.mbot.active.size, 0)
  assert.equal(ctx.mbot.conversation(bot.botId, record.source).state, 'reserved')
  const published = view.knowledge.documents.find(item => item.path === policy.memory[0]).blob
  const privateBlob = git(ws, 'rev-parse', `${head}:MEMORY.md`)
  git(ws, 'replace', published, privateBlob)
  assert.equal(conversationViewDocument(readConversationView(ws, head, record, 'chief'), policy.memory[0]), 'Explicitly shared fact.')
  git(ws, 'replace', '-d', published)
  const unicode = { ...record, allowedSenders: Array.from({ length: 256 }, (_, i) => '😀'.repeat(1020) + i) }
  const request = JSON.stringify({ registration: unicode, role: 'chief', commit: head })
  assert.ok(Buffer.byteLength(request) > 512 * 1024)
  const helper = JSON.parse(execFileSync(process.execPath, [new URL('../bin/conversation-view.mjs', import.meta.url).pathname, ws],
    { input: request, encoding: 'utf8', maxBuffer: 256 * 1024 }))
  assert.equal(helper.knowledge.scope.accessHash, readConversationView(ws, head, unicode, 'chief').knowledge.scope.accessHash)
})

test('conversation policies reject implicit, foreign and ambiguous document permissions', async t => {
  const { ctx, ws, owner } = await app(t)
  await configEditor(ctx, owner, ws)
  const bot = await ctx.mbot.importBot(ws)
  const record = await ctx.mbot.reserveConversation(bot.botId, { source: groupSource(), allowedSenders: ['alice'], replyRoute: 'route' })
  const other = await ctx.mbot.reserveConversation(bot.botId, { source: { ...groupSource(), spaceId: 'another-group' }, allowedSenders: ['alice'], replyRoute: 'other' })
  const policy = await publishConversationView(ws, record)
  for (const path of ['MEMORY.md', 'AGENTS.md', '/tmp/data.md', 'memory/shared/../MEMORY.md', 'memory/shared//data.md',
    'memory/shared/.env.md', 'memory/shared/dir\\file.md', 'memory/shared/line\nbreak.md', 'memory/shared/data.json',
    `memory/conversations/${other.conversationId}/MEMORY.md`, 'memory/sharedness/README.md']) {
    assert.throws(() => conversationViewPolicy({ ...policy, memory: [path] }, record, 'chief'), /document/u)
  }
  for (const change of [{ extra: true }, { schemaVersion: 2 }, { botId: other.conversationId }, { role: 'coder' },
    { conversationId: other.conversationId }, { conversationKey: other.conversationKey }, { memory: null },
    { references: Array(65).fill('memory/shared/file.md') }, { memory: [policy.protocol] }]) {
    assert.throws(() => conversationViewPolicy({ ...policy, ...change }, record, 'chief'))
  }
  for (const role of ['human', '../chief', 'chief\n', '']) assert.throws(() => conversationViewPolicy(policy, record, role))
  for (const commit of ['HEAD', '--help', 'HEAD:MEMORY.md', 'x'.repeat(40)]) assert.throws(() => readConversationView(ws, commit, record, 'chief'), /exact Git commit/u)
  assert.throws(() => readConversationView(ws, git(ws, 'rev-parse', 'HEAD^{tree}'), record, 'chief'), /commit object/u)
  const literal = 'memory/shared/reference[1]*?.md'
  await writeFile(join(ws, literal), 'Literal pathspec and Unicode 中文 😀.')
  await writeFile(join(ws, 'memory/shared/reference1x.md'), 'DO NOT EXPAND GLOBS')
  const exact = { ...policy, references: [literal] }
  await writeFile(join(ws, conversationViewPath(record)), JSON.stringify(exact))
  git(ws, 'add', 'memory')
  git(ws, 'commit', '-m', 'human: literal document selection')
  const view = readConversationView(ws, undefined, record, 'chief')
  assert.equal(conversationViewDocument(view, literal), 'Literal pathspec and Unicode 中文 😀.')
  assert.ok(!JSON.stringify(view).includes('DO NOT EXPAND GLOBS'))
})

test('domain knowledge hashes bind visible content and permissions without tracking unrelated Git changes', async t => {
  const { ctx, ws, owner } = await app(t)
  await configEditor(ctx, owner, ws)
  const bot = await ctx.mbot.importBot(ws)
  const records = []
  for (const visibility of ['group', 'user-private', 'peer']) {
    records.push(await ctx.mbot.reserveConversation(bot.botId, { source: { ...groupSource(), visibility,
      principalId: visibility === 'group' ? null : 'alice' }, allowedSenders: ['alice'], replyRoute: 'route' }))
  }
  const policies = []
  for (const record of records) policies.push(await publishConversationView(ws, record))
  const views = records.map(record => readConversationView(ws, undefined, record, 'chief'))
  for (const [index, view] of views.entries()) {
    assert.equal(view.knowledge.scope.visibility, records[index].source.visibility)
    for (const [other, record] of records.entries()) if (other !== index) assert.ok(!JSON.stringify(view).includes(record.conversationId))
  }
  assert.equal(new Set(views.map(view => view.knowledge.version)).size, 3)
  await writeFile(join(ws, 'MEMORY.md'), 'Private change has no domain visibility.')
  await writeFile(join(ws, policies[1].memory[1]), 'Private-domain change does not reach group.')
  git(ws, 'add', 'MEMORY.md', 'memory')
  git(ws, 'commit', '-m', 'human: update unrelated knowledge')
  assert.equal(readConversationView(ws, undefined, records[0], 'chief').knowledge.version, views[0].knowledge.version)
  assert.notEqual(readConversationView(ws, undefined, records[1], 'chief').knowledge.version, views[1].knowledge.version)
  const permissionChanged = { ...records[0], allowedSenders: ['alice', 'bob'] }
  assert.notEqual(readConversationView(ws, undefined, permissionChanged, 'chief').knowledge.version, views[0].knowledge.version)
  await writeFile(join(ws, policies[0].memory[0]), 'New shared fact.')
  git(ws, 'add', 'memory')
  git(ws, 'commit', '-m', 'human: publish shared update')
  assert.notEqual(readConversationView(ws, undefined, records[0], 'chief').knowledge.version, views[0].knowledge.version)
  assert.deepEqual(readConversationView(ws, views[0].head, records[0], 'chief'), views[0])
  assert.equal((await ctx.mbot.inspectConversationView(bot.botId, records[0].source, { commit: views[0].head })).knowledge.version, views[0].knowledge.version)
})

test('conversation Git reader rejects symlinks, missing files, malformed text and oversized knowledge', async t => {
  const { ctx, ws, owner } = await app(t)
  await configEditor(ctx, owner, ws)
  const bot = await ctx.mbot.importBot(ws)
  const record = await ctx.mbot.reserveConversation(bot.botId, { source: groupSource(), allowedSenders: ['alice'], replyRoute: 'route' })
  const policy = await publishConversationView(ws, record), path = policy.memory[0]
  const save = () => { git(ws, 'add', 'memory'); git(ws, 'commit', '-m', 'human: malformed publication fixture') }
  await rm(join(ws, path))
  await symlink('../../MEMORY.md', join(ws, path))
  save()
  assert.throws(() => readConversationView(ws, undefined, record, 'chief'), /regular Git blobs/u)
  await rm(join(ws, path))
  save()
  assert.throws(() => readConversationView(ws, undefined, record, 'chief'), /incomplete/u)
  for (const [bytes, expected] of [[Buffer.from([0xff]), /UTF-8/u], [Buffer.from('a\0b'), /NUL/u],
    [Buffer.alloc(conversationViewLimits.documentBytes + 1, 'a'), /byte limit/u]]) {
    await writeFile(join(ws, path), bytes); save()
    assert.throws(() => readConversationView(ws, undefined, record, 'chief'), expected)
  }
  for (const path of [policy.protocol, policy.soul, ...policy.memory, ...policy.references]) {
    await writeFile(join(ws, path), 'a'.repeat(conversationViewLimits.documentBytes))
  }
  save()
  assert.throws(() => readConversationView(ws, undefined, record, 'chief'), /total byte limit/u)
  await writeFile(join(ws, conversationViewPath(record)), '{ invalid policy')
  save()
  assert.throws(() => readConversationView(ws, undefined, record, 'chief'), /valid JSON/u)
  await writeFile(join(ws, conversationViewPath(record)), ' '.repeat(conversationViewLimits.policyBytes + 1))
  save()
  assert.throws(() => readConversationView(ws, undefined, record, 'chief'), /byte limit/u)
})

async function domainTurn(t, { failures, prepare, mailbox = false, ownership = domainOwnership } = {}) {
  const fixture = await app(t), { ctx, ws, owner } = fixture
  await configEditor(ctx, owner, ws)
  const bot = await ctx.mbot.importBot(ws)
  const record = await ctx.mbot.reserveConversation(bot.botId, { source: groupSource(), allowedSenders: ['alice'], replyRoute: 'route' })
  const policy = await publishConversationView(ws, record)
  if (failures !== undefined) await writeFile(join(ws, '.mbot/failures'), `${failures}\n`)
  await prepare?.({ ctx, ws, bot, record, policy })
  const scope = conversationViewScope(record)
  const binding = conversationMessageBinding(record, { ...record.source, senderId: 'alice', replyRoute: record.replyRoute })
  const user = mailbox ? conversationMessage(binding, { requestId: 'domain-event-1', text: 'test-only domain transaction input', correlationId: 'correlation-1' })
    : createUserMessage({ content: [{ type: 'text', text: 'test-only domain transaction input' }], source: { kind: 'user' } })
  const session = createSession(record.sessionId, [], { version: SESSION_FORMAT_VERSION, id: record.sessionId, createdAt: Date.now(), cwd: ws, isSeeded: false })
  session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [user] })
  const start = session.append('turn/start', { turn: 1 })
  const options = { botId: bot.botId, sessionId: record.sessionId, turn: 1, request: 'isolated transaction fixture',
    conversation: scope, messages: [user], writerScope: 'agent-runtime', runtimeOwnership: ownership,
    onExpiry: async () => {}, onCancel: async () => {} }
  // Production service rejects reserved activation. Exercise the internal bridge contract directly.
  const lease = await openTurn(ctx.mbot, plugin.packageRoot, bot, options)
  const snapshot = { schemaVersion: 2, journalContract: lease.journalContract, journalProof: lease.journalProof, ...(ownership.candidateVersion ? { candidateVersion: ownership.candidateVersion } : {}), kind: 'turn-input', visibility: scope.visibility, botId: bot.botId,
    sessionId: record.sessionId, conversationId: record.conversationId, turn: 1, runId: lease.identity.runId,
    role: 'chief', memoryCommit: lease.snapshot.head, knowledge: lease.snapshot.knowledge, contextEpoch: 1, previous: null,
    sourceCut: { throughSeq: session.seq - 1, events: contextReferences([]) }, input: [{ messageId: user.id, hash: contextHash(user) }] }
  const snapshotSeq = appendPluginRecord(session, contextSnapshotType, snapshot)
  for (const event of session.snapshotEvents().filter(event => event.seq >= start.seq)) await lease.record(event)
  const log = () => JSON.parse(JSON.stringify({ session: session.header, inheritedEventCount: 0, events: session.snapshotEvents() }))
  const end = async (reason = { kind: 'completed' }) => {
    const event = session.append('turn/end', { turn: 1, reason })
    await lease.record(event)
    return { reason, text: '' }
  }
  return { ...fixture, bot, record, policy, scope, binding, user, options, lease, snapshot, snapshotSeq, session, log, end }
}

async function recordDomainCandidate(f, text, callId = 'domain-candidate-call', dispatch = true) {
  const args = JSON.stringify({ action: 'remember', text })
  const request = f.session.append('assistant/message', { turn: 1, step: 1,
    message: createAssistantMessage({ content: [{ type: 'tool-call', id: callId, name: 'botctl', arguments: args }], source: { provider: 'fixture', model: 'fixture' } }) }, { surfaceOp: 'append' })
  await f.lease.record(request)
  const call = dispatch ? f.session.append('tool/call', { turn: 1, step: 1, callId, name: 'botctl', arguments: args }) : null
  if (call) await f.lease.record(call)
  const result = await f.lease.execute('botctl', ['remember', text, '--call', callId])
  if (dispatch) await f.lease.record(f.session.append('tool/result', { turn: 1, step: 1, message: createToolResultMessage({ callId, isError: result.exitCode !== 0, content: [{ type: 'text', text: result.stdout || result.stderr }] }) }, { surfaceOp: 'append', sourceEventSeqs: [call.seq] }))
  return result
}

test('domain Dreaming excludes failed and cancelled candidates even when their audited files remain', async t => {
  for (const outcome of ['failed', 'cancelled', 'completed']) await t.test(outcome, async t => {
    const f = await domainTurn(t, { ownership: domainCandidateOwnership })
    assert.equal((await recordDomainCandidate(f, 'retained candidate')).exitCode, 0)
    if (outcome === 'failed') await writeFile(join(f.ws, 'MEMORY.md'), 'forbidden write')
    const result = await f.lease.finish(await f.end(outcome === 'cancelled' ? { kind: 'aborted', reason: { kind: 'user' } } : { kind: 'completed' }))
    assert.equal(result.outcome, outcome)
    assert.equal(parseCandidates(await readFile(join(f.ws, candidatePath(f.scope, f.lease.identity.runId)))).length, 1)
    const capture = await captureDomainDream(f.ws, { scope: f.scope, role: 'chief', log: f.log() })
    assert.equal(capture.input.sources.length, outcome === 'completed' ? 1 : 0)
    assert.equal(capture.more, false)
    assert.equal(git(f.ws, 'status', '--porcelain'), '')
  })
})

test('domain Dreaming redacts source bodies, holds shared and sensitive files readonly and audits deletions', async t => {
  const secret = 'domain-dream-secret-135791357913579'
  const f = await domainTurn(t, { ownership: domainCandidateOwnership })
  await recordDomainCandidate(f, `candidate ${secret}`)
  const result = await f.lease.finish(await f.end())
  // New credentials must redact older candidate bodies on subsequent capture.
  await writeFile(join(f.ws, '.env'), `TEST_SECRET=${secret}\n`)
  const directory = `memory/conversations/${f.scope.conversationId}`
  const memory = `${directory}/MEMORY.md`, sensitive = `${directory}/sensitive.md`
  await writeFile(join(f.ws, memory), 'Keep this fact.\nRemove this obsolete claim.\nKeep this too.\n')
  await writeFile(join(f.ws, sensitive), `Sensitive ${secret}\n`)
  const policy = { ...f.policy, memory: [...f.policy.memory, sensitive] }
  await writeFile(join(f.ws, directory, 'VIEW.json'), JSON.stringify(policy))
  git(f.ws, 'add', 'memory'); git(f.ws, 'commit', '-m', 'human: publish explicit editable domain memory')
  const capture = await captureDomainDream(f.ws, { scope: f.scope, role: 'chief', log: f.log() })
  const request = domainDreamRequest(capture, { provider: 'test', model: 'test' })
  assert.ok(!JSON.stringify(request).includes(secret))
  assert.match(capture.input.sources[0].text, /\[REDACTED\]/u)
  assert.equal(capture.input.sources[0].origin.commit, result.head)
  const documents = new Map(capture.input.documents.map(item => [item.path, item]))
  assert.equal(documents.get(f.policy.memory[0]).writable, false) // explicitly shared memory
  assert.equal(documents.get(sensitive).writable, false)
  const sourceId = capture.input.sources[0].id
  const proposal = { decisions: [{ sourceId, action: 'merge', reason: 'Reconcile the attributed obsolete claim' }],
    changes: [{ path: memory, baseHash: documents.get(memory).textHash,
      edits: [{ startLine: 2, deleteCount: 1, lines: [], sourceIds: [sourceId], reason: 'Candidate explains why the second claim is obsolete' }] }],
    report: 'Removed only the second line with its candidate provenance.' }
  const plan = await validateDomainDreamPlan(f.ws, capture, JSON.stringify(proposal))
  assert.equal(plan.writes[0].text, 'Keep this fact.\nKeep this too.\n')
  assert.equal(plan.proposal.changes[0].edits[0].deleteCount, 1)
  for (const path of [f.policy.memory[0], sensitive]) {
    const changed = structuredClone(proposal)
    changed.changes[0].path = path; changed.changes[0].baseHash = documents.get(path).textHash
    await assert.rejects(validateDomainDreamPlan(f.ws, capture, JSON.stringify(changed)), /outside/u)
  }
  const echoed = structuredClone(proposal); echoed.report = secret
  await assert.rejects(validateDomainDreamPlan(f.ws, capture, JSON.stringify(echoed)), /sensitive/u)
  // Read-only masks cannot create space in the actual memory budget.
  const rawMemory = (await Promise.all(policy.memory.map(path => readFile(join(f.ws, path), 'utf8')))).join('\n\n')
  const budgeted = await captureDomainDream(f.ws, { scope: f.scope, role: 'chief', log: f.log(),
    limits: { memoryChars: [...rawMemory].length + 1 } })
  const tooLarge = structuredClone(proposal)
  tooLarge.changes[0].edits = [{ startLine: 4, deleteCount: 0, lines: ['A new fact exceeds the merged allowance.'], sourceIds: [sourceId], reason: 'budget test' }]
  await assert.rejects(validateDomainDreamPlan(f.ws, budgeted, JSON.stringify(tooLarge)), /budget/u)
  // A Git replacement cannot substitute a private blob into original provenance.
  const path = candidatePath(f.scope, f.lease.identity.runId)
  const candidateBlob = git(f.ws, 'rev-parse', `${result.head}:${path}`), otherBlob = git(f.ws, 'rev-parse', 'HEAD:MEMORY.md')
  git(f.ws, 'replace', candidateBlob, otherBlob)
  assert.deepEqual(await captureDomainDream(f.ws, { scope: f.scope, role: 'chief', log: f.log() }), capture)
  git(f.ws, 'replace', '-d', candidateBlob)
  assert.equal(git(f.ws, 'status', '--porcelain'), '')
})

test('domain candidates bind native provenance and redaction, deduplicate retries and reject audit downgrade', async t => {
  const secret = 'domain-candidate-secret-445566778899'
  const f = await domainTurn(t, { ownership: domainCandidateOwnership, prepare: ({ ws }) => writeFile(join(ws, '.env'), `TEST_SECRET=${secret}\n`) })
  const text = `中文😀\nCandidate ${secret}.`
  const first = await recordDomainCandidate(f, text)
  assert.equal(first.exitCode, 0, first.stderr)
  const retry = await f.lease.execute('botctl', ['remember', text, '--call', 'domain-candidate-call'])
  assert.equal(retry.exitCode, 0, retry.stderr)
  assert.equal(retry.stdout, first.stdout)
  const conflict = await f.lease.execute('botctl', ['remember', 'changed', '--call', 'domain-candidate-call'])
  assert.notEqual(conflict.exitCode, 0)
  const path = candidatePath(f.scope, f.lease.identity.runId)
  const bytes = await readFile(join(f.ws, path)), rows = parseCandidates(bytes)
  assert.equal(rows.length, 1)
  assert.ok(!bytes.toString().includes(secret))
  assert.match(rows[0].text, /\[REDACTED\]/u)
  const result = await f.lease.finish(await f.end())
  const meta = verifyRecoveryAudit(f.ws, f.options, f.log().events, result)
  assert.equal(result.outcome, 'completed')
  assert.equal(meta.runtime.candidates.count, 1)
  assert.deepEqual(meta.runtime.candidates.callIds, ['domain-candidate-call'])
  assert.equal(meta.runtime.candidates.bytes, bytes.length)
  assert.equal(git(f.ws, 'status', '--porcelain'), '')
  for (const changed of [{ ...meta.runtime, candidates: { ...meta.runtime.candidates, count: 2 } },
    { ...meta.runtime, journal_schema_version: 4 }]) {
    assert.throws(() => verifyCandidateAudit(f.ws, result.head, { ...meta, runtime: changed }, f.log().events))
  }
  const omitted = structuredClone(meta)
  omitted.runtime.journal_schema_version = 4
  delete omitted.runtime.candidates
  assert.throws(() => sealContextAudit(omitted, f.log().events, f.ws), /original domain audit|cannot be downgraded/u)
  const native = structuredClone(f.log().events)
  native.find(event => event.type === 'tool/call').data.arguments = JSON.stringify({ action: 'remember', text: 'forged' })
  assert.throws(() => verifyCandidateAudit(f.ws, result.head, meta, native), /native tool dispatch|successful native receipt/u)
  await writeFile(join(f.ws, path), 'current worktree is not historical proof\n')
  verifyCandidateAudit(f.ws, result.head, meta, f.log().events)
  await writeFile(join(f.ws, path), bytes)
})

test('domain candidate guard rolls back forged content, foreign paths, missing dispatch and unsafe files', async t => {
  for (const variant of ['text', 'scope', 'dispatch', 'foreign-file', 'mode', 'symlink', 'missing', 'missing-row']) await t.test(variant, async t => {
    const f = await domainTurn(t, { ownership: domainCandidateOwnership })
    const text = 'a domain suggestion'
    assert.equal((await recordDomainCandidate(f, text, 'candidate-call', variant !== 'dispatch')).exitCode, 0)
    const path = candidatePath(f.scope, f.lease.identity.runId)
    const rows = parseCandidates(await readFile(join(f.ws, path)))
    if (variant === 'text') rows[0].text = 'forged suggestion'
    if (variant === 'scope') rows[0].scope.accessHash = '0'.repeat(64)
    if (['text', 'scope'].includes(variant)) await writeFile(join(f.ws, path), rows.map(row => JSON.stringify(row) + '\n').join(''))
    if (variant === 'foreign-file') {
      await mkdir(join(f.ws, 'memory/shared'), { recursive: true })
      await writeFile(join(f.ws, 'memory/shared/forbidden.md'), 'cross-domain write')
    }
    if (variant === 'missing') await rm(join(f.ws, path))
    if (variant === 'missing-row') {
      assert.equal((await recordDomainCandidate(f, 'second acknowledged candidate', 'second-call')).exitCode, 0)
      await writeFile(join(f.ws, path), rows.map(row => JSON.stringify(row) + '\n').join(''))
    }
    if (variant === 'mode') await chmod(join(f.ws, path), 0o755)
    if (variant === 'symlink') { await rm(join(f.ws, path)); await symlink(join(f.ws, 'MEMORY.md'), join(f.ws, path)) }
    const result = await f.lease.finish(await f.end())
    assert.equal(result.outcome, 'failed')
    const meta = verifyRecoveryAudit(f.ws, f.options, f.log().events, result)
    assert.equal(meta.runtime.candidates.count, variant === 'foreign-file' ? 1 : 0)
    assert.equal(git(f.ws, 'status', '--porcelain'), '')
    await assert.rejects(access(join(f.ws, 'memory/shared/forbidden.md')))
  })
})

test('domain candidate budgets and serialization reject invalid inputs without mutating the file', async t => {
  assert.equal(candidateText('😀'.repeat(4096)).length, 8192)
  for (const text of ['', '  ', '\0', '😀'.repeat(4097)]) assert.throws(() => candidateText(text))
  for (const bytes of [Buffer.from('{}'), Buffer.from('{ "x":1 }\n'), Buffer.from([0xff, 10]),
    Buffer.from('{}\n'.repeat(candidateLimits.count + 1)), Buffer.alloc(candidateLimits.fileBytes + 1)]) assert.throws(() => parseCandidates(bytes))
  const f = await domainTurn(t, { ownership: domainCandidateOwnership })
  assert.equal((await recordDomainCandidate(f, 'within budget')).exitCode, 0)
  const path = candidatePath(f.scope, f.lease.identity.runId), before = await readFile(join(f.ws, path))
  for (const text of ['', '😀'.repeat(4097)]) assert.notEqual((await f.lease.execute('botctl', ['remember', text, '--call', 'invalid-call'])).exitCode, 0)
  await assert.rejects(readCandidateFile(f.ws, '../MEMORY.md'), /Unsafe/u)
  assert.deepEqual(await readFile(join(f.ws, path)), before)
  assert.equal((await f.lease.finish(await f.end())).outcome, 'completed')
})

test('domain candidate recovery rejects readonly proofs and preserves cancellation and the original file', async t => {
  const f = await domainTurn(t, { ownership: domainCandidateOwnership, failures: 2 })
  assert.equal((await recordDomainCandidate(f, 'candidate before cancellation')).exitCode, 0)
  await f.end({ kind: 'aborted', reason: { kind: 'user' } })
  f.lease.child.terminate()
  await f.lease.child.waitForExit()
  const journal = JSON.parse(await readFile(join(f.ws, '.mbot/runs/active-turn.json'), 'utf8'))
  const input = await recoveryInput(journal, f.log())
  const directory = await mkdtemp('/tmp/mbot-runtime-recovery.')
  t.after(() => rm(directory, { recursive: true, force: true }))
  const proof = join(directory, 'proof.json'), ownerStart = await processStart()
  const evidence = { schemaVersion: 1, kind: 'runtime-quiescent', mode: 'recorded-domain-readonly-v1', journalContract: journal.journalContract, authority: 'recorded-writers',
    ownerPid: process.pid, ownerStart, bootId: await currentBootId(), journalHash: journalDigest(journal), log: f.log(), input }
  await writeFile(proof, JSON.stringify(evidence), { mode: 0o600 })
  await assert.rejects(validateRecoveryProof(proof, journal), /writer contract|journal lifecycle|historical proof mode/u)
  evidence.mode = 'current-lifecycle-v1'
  await writeFile(proof, JSON.stringify(evidence), { mode: 0o600 })
  const before = git(f.ws, 'rev-parse', 'HEAD')
  const output = await f.ctx.mbot.execute('mbot', ['recover'], { workspace: f.ws, recoveryOwner: { pid: process.pid, start: ownerStart, runtimeProof: proof } })
  assert.equal(output.exitCode, 0, output.stderr)
  const result = JSON.parse(output.stdout)
  assert.equal(result.outcome, 'cancelled')
  assert.equal(result.failureCountEffect, 'preserve')
  assert.equal(await readFile(join(f.ws, '.mbot/failures'), 'utf8'), '2\n')
  const meta = verifyRecoveryAudit(f.ws, f.options, f.log().events, result)
  assert.equal(meta.runtime.candidates.count, 1)
  assert.equal(git(f.ws, 'rev-list', '--count', `${before}..HEAD`), '1')
  assert.equal(git(f.ws, 'status', '--porcelain'), '')
  await access(join(f.ws, '.mbot/PAUSED'))
})

test('private Dreaming excludes domain candidate transcripts from new and pending inputs', async t => {
  const f = await domainTurn(t, { ownership: domainCandidateOwnership })
  assert.equal((await recordDomainCandidate(f, 'DOMAIN_DREAM_CANARY')).exitCode, 0)
  const result = await f.lease.finish(await f.end())
  const path = candidatePath(f.scope, f.lease.identity.runId)
  await writeFile(join(f.ws, 'inbox/private.md'), 'PRIVATE_DREAM_CANDIDATE\n')
  git(f.ws, 'add', 'inbox/private.md'); git(f.ws, 'commit', '-m', 'human: private candidate')
  const scratch = await mkdtemp(join(root, 'dream-filter-'))
  const select = () => {
    const selected = selectDreamInputs(f.ws, git(f.ws, 'rev-parse', 'HEAD'), 64000)
    writeFileSync(join(scratch, 'checkpoint.json'), JSON.stringify(selected.checkpoint))
    writeFileSync(join(scratch, 'prompt'), selected.prompt)
    return selected.prompt
  }
  assert.match(select(), /PRIVATE_DREAM_CANDIDATE/u)
  assert.doesNotMatch(await readFile(join(scratch, 'prompt'), 'utf8'), /DOMAIN_DREAM_CANARY/u)
  const pending = { path: result.transcript, blob: git(f.ws, 'rev-parse', `${result.head}:${result.transcript}`), offset: 0,
    size: Buffer.byteLength(git(f.ws, 'show', `${result.head}:${result.transcript}`)) + 1 }
  await mkdir(join(f.ws, 'dream-reports'), { recursive: true })
  await writeFile(join(f.ws, 'dream-reports/filter.meta.json'), JSON.stringify({ checkpoint: { pending: [pending] } }))
  git(f.ws, 'add', 'dream-reports'); git(f.ws, 'commit', '-m', 'dream: filter fixture')
  assert.equal(select(), '')
  const checkpoint = JSON.parse(await readFile(join(scratch, 'checkpoint.json'), 'utf8'))
  assert.deepEqual(checkpoint.pending, [])
  assert.deepEqual(checkpoint.processed, [])
  const meta = JSON.parse(await readFile(join(f.ws, result.meta), 'utf8'))
  delete meta.runtime.conversation; delete meta.runtime.context; delete meta.runtime.candidates
  meta.runtime.journal_schema_version = 2
  await writeFile(join(f.ws, result.meta), JSON.stringify(meta))
  git(f.ws, 'add', result.meta); git(f.ws, 'commit', '-m', 'human: cannot relabel original domain audit')
  assert.equal(select(), '')
  await access(join(f.ws, path))
})

test('domain envelopes bind sender, route and content and cannot impersonate private or foreign input', () => {
  const record = reserveConversationRecord('bot-00000000-0000-0000-0000-000000000001', { source: groupSource(), allowedSenders: ['alice', 'bob'], replyRoute: 'route' })
  const binding = conversationMessageBinding(record, { ...record.source, senderId: 'alice', replyRoute: 'route' })
  const input = { requestId: '请求:1', text: '原始输入😀\n', correlationId: '相关:1' }
  const msg = conversationMessage(binding, input)
  validateConversationMessage(msg, record)
  const retry = conversationMessage(binding, input)
  assert.equal(retry.source.rpcId, msg.source.rpcId)
  assert.equal(retry.source.mbot.fingerprint, msg.source.mbot.fingerprint)
  assert.notEqual(retry.id, msg.id)
  const changed = conversationMessage(binding, { ...input, text: 'changed' })
  assert.equal(changed.source.rpcId, msg.source.rpcId)
  assert.notEqual(changed.source.mbot.fingerprint, msg.source.mbot.fingerprint)
  const otherSender = conversationMessageBinding(record, { ...record.source, senderId: 'bob', replyRoute: 'route' })
  assert.notEqual(conversationMessage(otherSender, input).source.rpcId, msg.source.rpcId)
  for (const source of [{ ...msg.source, kind: 'retry' }, { ...msg.source, principal: 'owner' },
    { ...msg.source, mbot: { ...msg.source.mbot, schemaVersion: 1 } },
    ...['senderId', 'replyRoute', 'conversationId', 'sessionId', 'accessHash', 'fingerprint'].map(key => ({ ...msg.source, mbot: { ...msg.source.mbot, [key]: 'changed' } }))]) {
    assert.throws(() => validateConversationMessage({ ...msg, source }, record))
  }
  assert.throws(() => validateDomainMessage({ ...msg, content: [{ type: 'text', text: 'forged' }] }, conversationViewScope(record)))
  for (const change of [{ senderId: 'mallory' }, { replyRoute: 'foreign-route' }, { spaceId: 'foreign-group' }, { visibility: 'owner-private' }]) {
    assert.throws(() => conversationMessageBinding(record, { ...record.source, senderId: 'alice', replyRoute: 'route', ...change }))
  }
  for (const invalid of [{ ...input, sessionId: 'private' }, { ...input, text: '' }, { ...input, requestId: 'bad\n' }, { ...input, text: 'a'.repeat(262145) }]) {
    assert.throws(() => conversationMessage(binding, invalid))
  }
})

test('domain reply queries bind v4 audit to its registered route and withhold unconfirmed or changed proofs', async t => {
  const f = await domainTurn(t, { mailbox: true }), { ws, bot, scope, session, lease, user } = f
  const journal = await readFile(join(ws, '.mbot/runs/active-turn.json'), 'utf8')
  for (const event of [session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] }),
    session.append('user/message', { ...user, content: [{ type: 'text', text: 'native prepared representation' }] }, { surfaceOp: 'append' }),
    session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [conversationMessage(f.binding, { requestId: 'later', text: 'not executed yet' })] }),
    session.append('assistant/message', { turn: 1, step: 1,
      message: createAssistantMessage({ content: [{ type: 'text', text: 'domain audited answer' }], source: { provider: 'fixture', model: 'fixture' } }) }, { surfaceOp: 'append' })]) await lease.record(event)
  await f.end()
  const index = new MessageIndex()
  for (const event of f.log().events) index.apply(event)
  const record = index.requests.get(user.source.rpcId), turn = index.turns.get(1)
  const input = { workspace: ws, botId: bot.botId, sessionId: scope.sessionId, record, turn, confirmation: 'confirmed',
    events: f.log().events, workers: [], conversation: scope }
  const prove = async (value = input) => {
    try { return await proveTurnReceipt(value) }
    catch { return pendingReceipt('unverified', 'Audit proof could not be validated') }
  }
  assert.equal((await prove()).final, false)
  const result = await lease.finish({ reason: { kind: 'completed' }, text: 'domain audited answer' })
  assert.equal(result.success, true)
  const receipt = await prove()
  assert.equal(receipt.final, true)
  assert.equal(receipt.reply.schemaVersion, 2)
  assert.equal(receipt.reply.senderId, 'alice')
  assert.equal(receipt.reply.conversationId, scope.conversationId)
  assert.equal(receipt.reply.text, 'domain audited answer')
  assert.equal((await prove()).reply.replyId, receipt.reply.replyId)
  await writeFile(join(ws, '.mbot/runs/active-turn.json'), journal)
  assert.equal((await prove()).final, false)
  await rm(join(ws, '.mbot/runs/active-turn.json'))
  assert.equal((await prove({ ...input, confirmation: 'unconfirmed' })).final, false)
  assert.equal((await prove({ ...input, conversation: undefined })).final, false)
  assert.equal((await prove({ ...input, conversation: { ...scope, accessHash: '0'.repeat(64) } })).final, false)
  const changed = structuredClone(input)
  changed.record.message.source.mbot.replyRoute = 'foreign'
  assert.equal((await prove(changed)).final, false)
  const meta = JSON.parse(git(ws, 'show', `${result.head}:${result.meta}`))
  assert.equal(meta.runtime.reply.targets.length, 1)
  assert.equal(meta.runtime.reply.targets[0].senderId, 'alice')
  assert.deepEqual(verifyRecoveryAudit(ws, f.options, f.log().events, result), meta)
})

test('domain v4 bridge pins filtered context and tools, seals Git audit, and restores a domain checkpoint', async t => {
  const f = await domainTurn(t), { ctx, ws, bot, record, policy, scope, lease, snapshot, snapshotSeq, log, end } = f
  const base = git(ws, 'rev-parse', 'HEAD')
  assert.equal(lease.snapshot.board, '')
  assert.deepEqual(lease.snapshot.conversation, scope)
  assert.ok(!JSON.stringify(lease.snapshot).includes('# 全局记忆'))
  const journal = JSON.parse(await readFile(join(ws, '.mbot/runs/active-turn.json'), 'utf8'))
  assert.equal(journal.schemaVersion, 1)
  assert.deepEqual(journal.conversation, scope)
  const boot = await lease.execute('botctl', ['boot', 'chief'])
  assert.equal(boot.exitCode, 0, boot.stderr)
  assert.ok(boot.stdout.includes('Explicitly shared fact'))
  assert.ok(!boot.stdout.includes('A selected reference'))
  const view = await lease.execute('botctl', ['view', policy.references[0]])
  assert.equal(view.exitCode, 0, view.stderr)
  assert.ok(view.stdout.includes('A selected reference'))
  // Host and in-process core expose the same fixed cut.
  const captured = readDomainTransaction(journal.scratch, ws, { active: true })
  for (const [args, expected] of [[['boot', 'chief'], boot.stdout], [['view', policy.references[0]], view.stdout]]) {
    assert.equal(JSON.stringify(await executeDomainData(ws, captured.journal, captured.snapshot, args)) + '\n', expected)
  }
  assert.throws(() => readDomainTransaction(journal.scratch, `${ws}-foreign`), /identity changed|journal proof/u)
  for (const args of [['view', 'MEMORY.md'], ['boot', 'coder'], ['boot', 'chief', '--task', '001']]) {
    assert.equal((await lease.execute('botctl', args)).exitCode, 1)
  }
  await assert.rejects(lease.execute('botctl', ['board', 'show']), /domain data scope/u)
  await assert.rejects(lease.execute('mbot', ['status']), /domain data scope/u)
  await assert.rejects(lease.delegate({ role: 'coder', taskId: '001', sessionId: 'forbidden-worker' }), /no delegated Worker/u)
  // Raw Bash capability holders meet the same scope in the data CLI.
  const { DSH_MBOT_PERMIT_TOKEN: token, DSH_MBOT_RUN_ID: runId } = lease.shellEnvironment()
  for (const [program, args] of [['botctl', ['board', 'show']], ['botctl', ['remember', 'must not append']], ['mbot', ['status']]]) {
    const output = await ctx.mbot.execute(program, args, { workspace: ws, permit: { runId, token } })
    assert.equal(output.exitCode, 1)
    assert.match(output.stderr, /domain/u)
  }
  const outcome = await end()
  verifyContextCut(snapshot, log().events, foldSurface(log().events.filter(event => event.seq <= snapshot.sourceCut.throughSeq)).nodes)
  assert.deepEqual((await recoveryInput(journal, log())).finish, outcome)
  const result = await lease.finish(outcome)
  assert.equal(result.success, true)
  assert.equal(git(ws, 'rev-list', '--count', `${base}..HEAD`), '1')
  assert.equal(git(ws, 'status', '--porcelain'), '')
  const meta = JSON.parse(git(ws, 'show', `${result.head}:${result.meta}`))
  assert.equal(meta.runtime.journal_schema_version, 1)
  assert.deepEqual(meta.runtime.conversation, scope)
  assert.deepEqual(meta.runtime.context.snapshot, snapshot)
  assert.deepEqual(sealContextAudit(meta, log().events, ws), meta.runtime.context)
  const restored = JSON.parse(execFileSync(process.execPath, [join(plugin.packageRoot, 'bin/context-checkpoint.mjs'), '--restore', ws],
    { input: JSON.stringify({ botId: bot.botId, conversation: scope, log: log() }), encoding: 'utf8' }))
  assert.equal(restored.checkpoint.commit, result.head)
  assert.equal(restored.checkpoint.snapshotSeq, snapshotSeq)
  assert.throws(() => sealContextAudit({ ...meta, runtime: { ...meta.runtime, conversation: undefined } }, log().events, ws), /domain/u)
  assert.throws(() => validateContextSnapshot({ ...snapshot, schemaVersion: 1 }, snapshotSeq), /snapshot/u)
  assert.throws(() => validateContextSnapshot({ ...snapshot, conversationId: 'foreign-domain' }, snapshotSeq), /scope/u)
  await assert.rejects(ctx.mbot.beginTurn(f.options), /admission path/u)
  assert.equal(ctx.mbot.conversation(bot.botId, record.source).state, 'reserved')
})

test('domain v4 guard rolls back private writes and cancellation preserves failure counters', async t => {
  const f = await domainTurn(t), { ws, lease, end } = f
  const files = ['MEMORY.md', 'BOARD.md', f.policy.memory[0]], originals = await Promise.all(files.map(path => readFile(join(ws, path))))
  for (const path of files) await writeFile(join(ws, path), 'FORBIDDEN DOMAIN WRITE\n')
  await writeFile(join(ws, 'inbox/domain-unscoped.md'), 'FORBIDDEN CANDIDATE\n')
  const result = await lease.finish(await end())
  assert.equal(result.outcome, 'failed')
  for (const [index, path] of files.entries()) assert.deepEqual(await readFile(join(ws, path)), originals[index])
  await assert.rejects(access(join(ws, 'inbox/domain-unscoped.md')))
  assert.equal(git(ws, 'status', '--porcelain'), '')
  const next = await domainTurn(t, { failures: 2 })
  const cancelled = await next.lease.finish(await next.end({ kind: 'aborted', reason: { kind: 'user' } }))
  assert.equal(cancelled.outcome, 'cancelled')
  assert.equal(cancelled.failureCountEffect, 'preserve')
  assert.equal(await readFile(join(next.ws, '.mbot/failures'), 'utf8'), '2\n')
  const cancelledMeta = JSON.parse(git(next.ws, 'show', `${cancelled.head}:${cancelled.meta}`))
  const events = next.log().events
  assert.deepEqual(verifyRecoveryAudit(next.ws, next.options, events, cancelled), cancelledMeta)
  const omitted = structuredClone(cancelledMeta)
  delete omitted.runtime.context
  assert.throws(() => verifyRecoveryAudit(next.ws, next.options, events, cancelled, undefined, {
    meta: omitted, parentHash: omitted.base_head, commitBody: git(next.ws, 'show', '-s', '--format=%B', cancelled.head) + '\n\n',
  }), /context.*native\/Git/u)
})

test('interrupted domain v4 data bridge recovers the original snapshot and commits once without model execution', async t => {
  const f = await domainTurn(t), { ctx, ws, lease, end, log, scope } = f
  const finish = await end({ kind: 'aborted', reason: { kind: 'user' } })
  lease.child.terminate()
  await lease.child.waitForExit()
  const journalPath = join(ws, '.mbot/runs/active-turn.json')
  const journal = JSON.parse(await readFile(journalPath, 'utf8'))
  const input = await recoveryInput(journal, log())
  assert.deepEqual(input.finish, finish)
  for (const changes of [{ schemaVersion: 2 }, { conversation: { ...scope, accessHash: '0'.repeat(64) } }, { contextHash: '0'.repeat(64) }]) {
    await assert.rejects(recoveryInput({ ...journal, ...changes }, log()), /snapshot|journal/u)
  }
  const originalContext = await readFile(join(journal.scratch, 'context.json'))
  await writeFile(join(journal.scratch, 'context.json'), '{}\n')
  await assert.rejects(recoveryInput(journal, log()), /snapshot changed/u)
  await writeFile(join(journal.scratch, 'context.json'), originalContext)
  const directory = await mkdtemp('/tmp/mbot-runtime-recovery.')
  t.after(() => rm(directory, { recursive: true, force: true }))
  const ownerStart = await processStart(), proof = join(directory, 'proof.json')
  await writeFile(proof, JSON.stringify({ schemaVersion: 1, kind: 'runtime-quiescent', mode: 'current-lifecycle-v1', journalContract: journal.journalContract, authority: 'recorded-writers',
    ownerPid: process.pid, ownerStart, bootId: await currentBootId(), journalHash: journalDigest(journal), log: log(), input }), { mode: 0o600 })
  const before = git(ws, 'rev-parse', 'HEAD')
  const output = await ctx.mbot.execute('mbot', ['recover'], { workspace: ws, recoveryOwner: { pid: process.pid, start: ownerStart, runtimeProof: proof } })
  assert.equal(output.exitCode, 0, output.stderr)
  const result = JSON.parse(output.stdout)
  assert.equal(result.outcome, 'cancelled')
  assert.equal(git(ws, 'rev-list', '--count', `${before}..HEAD`), '1')
  const meta = JSON.parse(await readFile(join(ws, result.meta), 'utf8'))
  assert.deepEqual(meta.runtime.conversation, scope)
  assert.equal(meta.runtime.journal_schema_version, 1)
  assert.equal(meta.runtime.context.snapshot.schemaVersion, 2)
  assert.equal((await ctx.mbot.execute('mbot', ['recover'], { workspace: ws })).stdout.trim(), '{"kind":"recovered","needed":false}')
  assert.equal(git(ws, 'rev-parse', 'HEAD'), result.head)
  await access(join(ws, '.mbot/PAUSED'))
  assert.equal(git(ws, 'status', '--porcelain'), '')
})

test('domain snapshots redact published bodies, preserve hashes, and reject budget overflow before journal publication', async t => {
  const secret = 'domain-fixture-private-token-445566778899'
  const f = await domainTurn(t, { prepare: async ({ ws, policy }) => {
    await writeFile(join(ws, '.env'), `TEST_SECRET=${secret}\n`)
    await writeFile(join(ws, policy.memory[0]), `Known secret: ${secret}\nBearer abcdefghijklmnopqrst\n`)
    git(ws, 'add', 'memory'); git(ws, 'commit', '-m', 'human: domain redaction fixture')
  } })
  const { ws, lease, policy } = f
  assert.ok(!JSON.stringify(lease.snapshot).includes(secret))
  assert.ok(lease.snapshot.memory.includes('[REDACTED]'))
  const raw = readConversationView(ws, lease.snapshot.head, f.record, 'chief')
  assert.deepEqual(lease.snapshot.knowledge, raw.knowledge)
  const view = await lease.execute('botctl', ['view', policy.memory[0]])
  assert.equal(view.exitCode, 0)
  assert.ok(!view.stdout.includes(secret))
  assert.ok(view.stdout.includes('[REDACTED]'))
  const result = await lease.finish(await f.end())
  assert.equal(result.success, true)
  let overflowWorkspace
  await assert.rejects(domainTurn(t, { prepare: async ({ ws, policy }) => {
    overflowWorkspace = ws
    await writeFile(join(ws, policy.memory[0]), 'x'.repeat(3001))
    git(ws, 'add', 'memory'); git(ws, 'commit', '-m', 'human: oversized domain memory')
  } }), /configured budget/u)
  await assert.rejects(access(join(overflowWorkspace, '.mbot/runs/active-turn.json')))
  assert.equal(git(overflowWorkspace, 'status', '--porcelain'), '')
  await assert.rejects(domainTurn(t, { prepare: async ({ ws, policy }) => {
    overflowWorkspace = ws
    for (const path of policy.memory) await writeFile(join(ws, path), '中'.repeat(1600))
    git(ws, 'add', 'memory'); git(ws, 'commit', '-m', 'human: aggregate domain memory budget')
  } }), /configured budget/u)
  await assert.rejects(access(join(overflowWorkspace, '.mbot/runs/active-turn.json')))
  assert.equal(git(overflowWorkspace, 'status', '--porcelain'), '')
})

test('default names remain unique across directories and import errors leave the registry unchanged', async t => {
  const { ctx, ws, owner } = await app(t)
  await configEditor(ctx, owner, ws)
  const prefix = join(root, `duplicate-names-${++seq}`)
  const paths = [join(prefix, 'A', 'bot demo'), join(prefix, 'B', 'bot demo')]
  for (const path of paths) assert.equal((await ctx.mbot.initialize(path)).exitCode, 0)
  assert.deepEqual(ctx.mbot.registry().bots.map(bot => bot.name), ['bot demo', 'bot demo (2)'])
  const before = ctx.mbot.registry()
  await assert.rejects(ctx.mbot.importBot(ws, { name: 'bot demo' }), /Duplicate Bot name/u)
  await assert.rejects(ctx.mbot.importBot(ws, { defaultRole: 'missing-role' }), /unknown bot/u)
  await assert.rejects(ctx.mbot.importBot(join(prefix, 'missing')), /ENOENT/u)
  await assert.rejects(ctx.mbot.importBot(root), /independent Git repository/u)
  await assert.rejects(ctx.mbot.selectBot('unknown'), /Unknown Bot/u)
  assert.deepEqual(ctx.mbot.registry(), before)
})

test('bound commands and native tools stay on A when another window selects B', async t => {
  const { ctx, ws, owner } = await app(t)
  const editor = await configEditor(ctx, owner, ws)
  const a = await ctx.mbot.importBot(ws, { name: 'A' })
  const other = join(root, `bound-B-${++seq}`)
  assert.equal((await ctx.mbot.initialize(other)).exitCode, 0)
  const b = ctx.mbot.bot()
  await editor.edit(current => ({ ...current, registry: { ...current.registry, revision: current.registry.revision + 1,
    bots: current.registry.bots.map(bot => bot.botId === a.botId ? { ...bot, workspaceId: 'workspace-A', mainSessionId: 'session-A' } : bot) } }))
  assert.equal(ctx.mbot.workspace(), b.workspacePath)
  assert.equal(ctx.mbot.workspace({ sessionId: 'session-A' }), ws)
  const agent = { id: 'session-A', session: createSession('session-A') }
  const signal = new AbortController().signal
  const status = await ctx.commands.execute(agent, '/mbot status', [], signal)
  assert.ok(status.result.text.includes(`Bot: A (${a.botId})`))
  assert.ok(status.result.text.includes(`Workspace: ${ws}`))
  await ctx.tools.get('botctl').execute({ action: 'board_add', text: 'bound A task' }, { agent, signal, callId: 'bound-A-tool' })
  assert.match(await readFile(join(ws, 'BOARD.md'), 'utf8'), /bound A task/u)
  assert.doesNotMatch(await readFile(join(other, 'BOARD.md'), 'utf8'), /bound A task/u)
  const command = await ctx.commands.execute(agent, '/mbot select A', [], signal)
  assert.equal(command.result.kind, 'success')
  await ctx.mbot.selectBot(b.botId)
  assert.equal(ctx.mbot.workspace({ sessionId: 'session-A' }), ws)
})

test('pending native-tool approval retains the captured Bot directory', async t => {
  const { ctx, ws, owner, mode } = await app(t)
  await configEditor(ctx, owner, ws)
  const a = await ctx.mbot.importBot(ws, { name: 'approval A' })
  const other = join(root, `approval-B-${++seq}`)
  assert.equal((await ctx.mbot.initialize(other)).exitCode, 0)
  const b = ctx.mbot.bot()
  await ctx.mbot.selectBot(a.botId)
  mode('workspace-write')
  const entered = Promise.withResolvers()
  const approval = Promise.withResolvers()
  class Approval extends Service {
    constructor(ctx) { super(ctx, 'approval') }
    request() { entered.resolve(); return approval.promise }
  }
  await ctx.plugin(Approval)
  const operation = ctx.tools.get('botctl').execute({ action: 'board_add', text: 'captured A' },
    { agent: { session: {} }, signal: new AbortController().signal, callId: 'captured-A' })
  await entered.promise
  await ctx.mbot.selectBot(b.botId)
  approval.resolve('allowed-once')
  await operation
  assert.match(await readFile(join(ws, 'BOARD.md'), 'utf8'), /captured A/u)
  assert.doesNotMatch(await readFile(join(other, 'BOARD.md'), 'utf8'), /captured A/u)
})

test('registry revisions and invalid persisted references reject without changing effective selection', async t => {
  const { ctx, ws, owner } = await app(t)
  const editor = await configEditor(ctx, owner, ws)
  const bot = await ctx.mbot.importBot(ws, { name: 'revision bot' })
  const stale = ctx.mbot.registry().revision
  await ctx.mbot.selectBot(bot.botId, { revision: stale })
  const before = ctx.mbot.registry()
  await assert.rejects(ctx.mbot.selectBot(bot.botId, { revision: stale }), /registry changed/u)
  for (const change of [
    registry => ({ ...registry, schemaVersion: 4 }),
    registry => ({ ...registry, selectedBotId: 'bot-00000000-0000-0000-0000-000000000000' }),
    registry => ({ ...registry, bots: [...registry.bots, registry.bots[0]] }),
    registry => ({ ...registry, bots: registry.bots.map(bot => ({ ...bot, mainSessionId: 'unbound-session' })) }),
    registry => ({ ...registry, bots: registry.bots.map(bot => ({ ...bot, binding: { state: 'ready', pendingSessionId: null, error: null } })) }),
    registry => ({ ...registry, bots: registry.bots.map(bot => ({ ...bot, binding: { state: 'provisioning', pendingSessionId: null, error: null } })) }),
  ]) {
    await assert.rejects(editor.edit(current => ({ ...current, registry: change(current.registry) })))
    assert.deepEqual(ctx.mbot.registry(), before)
  }
  assert.equal(ctx.mbot.workspace(), ws)
})

test('removal preserves Bot data, clears its selection and permits a fresh import with a new identity', async t => {
  const { ctx, ws, owner } = await app(t)
  const editor = await configEditor(ctx, owner, ws)
  const bot = await ctx.mbot.importBot(ws, { name: 'Remove Alpha' })
  await ctx.mbot.selectBot(bot.botId)
  const head = git(ws, 'rev-parse', 'HEAD')
  const result = await ctx.mbot.removeBot(bot.botId)
  assert.equal(result.alreadyRemoved, false)
  assert.equal(ctx.mbot.registry().schemaVersion, 3)
  assert.equal(ctx.mbot.registry().bots.length, 0)
  assert.equal(ctx.mbot.registry().selectedBotId, null)
  assert.equal(editor.raw().workspace, '')
  assert.equal(git(ws, 'rev-parse', 'HEAD'), head)
  assert.equal(git(ws, 'status', '--porcelain'), '')
  assert.ok(!String(await ctx.mbot.describeBots()).includes(bot.botId))
  assert.ok((await ctx.mbot.describeRemovedBots()).includes(bot.botId))
  assert.throws(() => ctx.mbot.bot({ botId: bot.botId }), /removed/u)
  await assert.rejects(ctx.mbot.execute('mbot', ['status']), /No active Bot/u)
  assert.equal((await ctx.mbot.removeBot(bot.botId)).alreadyRemoved, true)
  const fresh = await ctx.mbot.importBot(ws, { name: bot.name })
  assert.notEqual(fresh.botId, bot.botId)
  assert.equal(ctx.mbot.registry().retiredBots.length, 1)
  assert.equal(git(ws, 'rev-parse', 'HEAD'), head)
  assert.equal((await ctx.mbot.initialize(join(root, 'created after removal'))).exitCode, 0)
})

test('removal keeps another selected Bot and works after the target data directory disappears', async t => {
  const { ctx, ws, owner } = await app(t)
  await configEditor(ctx, owner, ws)
  const a = await ctx.mbot.importBot(ws, { name: 'Missing Alpha' })
  const bPath = join(root, 'kept selected Beta')
  const initialized = await ctx.mbot.initialize(bPath)
  assert.equal(initialized.exitCode, 0)
  const b = ctx.mbot.registry().bots.find(bot => bot.workspacePath === bPath)
  await rm(ws, { recursive: true })
  await ctx.mbot.removeBot(a.botId)
  assert.equal(ctx.mbot.registry().selectedBotId, b.botId)
  assert.equal(ctx.mbot.workspace(), bPath)
  assert.equal(ctx.mbot.registry().bots.length, 1)
})

test('registry migration is explicit and retired references cannot be discarded by config edits', async t => {
  const legacy = { schemaVersion: 1, revision: 4, selectedBotId: null, bots: [] }
  assert.deepEqual(BotRegistry(legacy), { schemaVersion: 3, revision: 4, selectedBotId: null, bots: [], retiredBots: [], conversations: [] })
  assert.deepEqual(BotRegistry({ ...legacy, schemaVersion: 2, retiredBots: [] }), BotRegistry(legacy))
  const { ctx, ws, owner } = await app(t)
  const editor = await configEditor(ctx, owner, ws)
  const bot = await ctx.mbot.importBot(ws)
  const before = ctx.mbot.registry()
  await assert.rejects(editor.edit(current => ({ ...current, registry: { ...current.registry, bots: [] } })), /retain/u)
  await assert.rejects(editor.edit(current => ({ ...current, registry: { ...current.registry,
    bots: current.registry.bots.map(item => ({ ...item, workspacePath: '/tmp/redirected-Bot' })) } })), /immutable/u)
  assert.deepEqual(ctx.mbot.registry(), before)
  await ctx.mbot.removeBot(bot.botId)
  const retired = ctx.mbot.registry()
  for (const registry of [
    { ...retired, retiredBots: [] },
    { schemaVersion: 1, revision: retired.revision, selectedBotId: null, bots: [] },
    { ...retired, retiredBots: retired.retiredBots.map(entry => ({ ...entry, retiredAt: '2026-11-28T00:00:00.000Z' })) },
  ]) {
    await assert.rejects(editor.edit(current => ({ ...current, registry })))
    assert.deepEqual(ctx.mbot.registry(), retired)
  }
})

test('removal checks revision, requires an explicit identity and shows native command feedback', async t => {
  const { ctx, ws, owner } = await app(t)
  await configEditor(ctx, owner, ws)
  const bot = await ctx.mbot.importBot(ws)
  const before = ctx.mbot.registry()
  await assert.rejects(ctx.mbot.removeBot(''), /explicit/u)
  await assert.rejects(ctx.mbot.removeBot(bot.botId, { revision: before.revision - 1 }), /changed/u)
  assert.deepEqual(ctx.mbot.registry(), before)
  const session = createSession('remove-command-feedback')
  const invocation = { session }
  const result = await ctx.commands.execute(invocation, `/mbot remove ${bot.botId}`, [], new AbortController().signal)
  assert.equal(result.result.kind, 'success')
  assert.match(result.result.text, /Data preserved/u)
  assert.equal(session.snapshotEvents().at(-1).type, 'command/done')
  assert.equal(session.surface.nodes.length, 0)
  assert.ok((await ctx.commands.execute(invocation, '/mbot removed', [], new AbortController().signal)).result.text.includes(bot.botId))
  assert.throws(() => commands.commandArgs('remove'), /remove/u)
})

test('managed turn pins context, lets its tools mutate without requeue, and makes one audited commit', async t => {
  const { ctx, ws, owner } = await app(t)
  await configEditor(ctx, owner, ws)
  const bot = await ctx.mbot.importBot(ws)
  const base = git(ws, 'rev-parse', 'HEAD')
  const lease = await ctx.mbot.beginTurn({ botId: bot.botId, sessionId: 'managed-session', turn: 1, request: 'create a task', requestIds: ['request-one'] })
  await assert.rejects(lease.delegate({ sessionId: 'legacy-delegate', role: 'coder', taskId: '001' }), /no delegated Worker/u)
  assert.equal(lease.snapshot.head, base)
  assert.equal(lease.snapshot.memory, await readFile(join(ws, 'MEMORY.md'), 'utf8'))
  assert.ok(Object.isFrozen(lease.snapshot))
  assert.equal((await lease.execute('botctl', ['board', 'add', 'managed task'])).exitCode, 0)
  assert.equal(git(ws, 'rev-parse', 'HEAD'), base)
  assert.equal((await lease.execute('botctl', ['remember', 'managed candidate', '--as', 'chief'])).exitCode, 0)
  const finish = lease.finish({ reason: { kind: 'completed' }, text: 'task created' })
  assert.equal(lease.finish({ reason: { kind: 'error' }, text: 'duplicate finish' }), finish)
  const result = await finish
  assert.equal(result.success, true)
  assert.equal(git(ws, 'rev-list', '--count', `${base}..HEAD`), '1')
  assert.equal(git(ws, 'status', '--porcelain'), '')
  const meta = JSON.parse(await readFile(join(ws, result.meta), 'utf8'))
  assert.equal(meta.base_head, base)
  assert.equal(meta.runtime.bot_id, bot.botId)
  assert.equal(meta.session_id, 'managed-session')
  assert.deepEqual(meta.runtime.request_ids, ['request-one'])
  await assert.rejects(lease.execute('botctl', ['board', 'add', 'late task']), /closed/u)
  await assert.rejects(access(join(ws, '.mbot/runs/active-turn.json')))
})

async function actorTurn(t, options = {}) {
  const fixture = await app(t)
  const { ctx, ws, owner } = fixture
  await configEditor(ctx, owner, ws)
  const bot = await ctx.mbot.importBot(ws)
  const role = options.role ?? 'coder'
  if (role !== 'coder') {
    await mkdir(join(ws, 'bots', role))
    for (const file of ['SOUL.md', 'MEMORY.md']) await writeFile(join(ws, 'bots', role, file), await readFile(join(ws, 'bots/coder', file)))
    git(ws, 'add', 'bots'); git(ws, 'commit', '-m', 'fixture: custom role identity')
  }
  if (options.timeout) {
    const file = join(ws, '.mbot/config')
    await writeFile(file, (await readFile(file, 'utf8')).replace(/^MBOT_TIMEOUT=.*$/mu, `MBOT_TIMEOUT=${options.timeout}`))
    git(ws, 'add', '.mbot/config'); git(ws, 'commit', '-m', 'fixture: actor deadline')
  }
  const tasks = []
  for (let i = 0; i < 3; i++) {
    const added = await ctx.mbot.execute('botctl', ['board', 'add', `actor task ${i}`, '--owner', role])
    assert.equal(added.exitCode, 0)
    const id = added.stdout.trim()
    assert.equal((await ctx.mbot.execute('botctl', ['board', 'set', id, 'doing'])).exitCode, 0)
    tasks.push(id)
  }
  const base = git(ws, 'rev-parse', 'HEAD')
  let lease, sequence = 0, ended = false
  const cancel = async message => {
    if (ended || !lease) return
    ended = true
    await lease.record({ seq: sequence++, type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted', message } } })
  }
  lease = await ctx.mbot.beginTurn({ botId: bot.botId, sessionId: `actor-parent-${++seq}`, turn: 1, request: 'delegate data work',
    messages: [], writerScope: 'agent-runtime', runtimeOwnership: { schemaVersion: 2, mode: 'foreground-workers', workerDepth: 1,
      maxWorkers: 2, tools: ['botctl'], workerTools: ['botctl'] }, onExpiry: async () => {}, onCancel: cancel })
  await lease.record({ seq: sequence++, type: 'turn/start', data: { turn: 1 } })
  const finish = async (text = 'delegated data finished') => {
    const reason = { kind: 'completed' }
    if (!ended) {
      if (text) await lease.record({ seq: sequence++, type: 'assistant/message', data: { turn: 1, message: {
        role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text }] } } })
      ended = true
      await lease.record({ seq: sequence++, type: 'turn/end', data: { turn: 1, reason } })
    }
    return lease.finish({ reason, text })
  }
  return { ...fixture, bot, tasks, base, lease, finish }
}

test('delegated actors share one commit with fixed role/task snapshots and reject cross-task data operations', async t => {
  const { ctx, ws, tasks, base, lease, finish } = await actorTurn(t)
  const fresh = await lease.execute('botctl', ['board', 'add', 'new task inside parent turn', '--owner', 'coder'])
  assert.equal(fresh.exitCode, 0)
  tasks[0] = fresh.stdout.trim()
  assert.equal((await lease.execute('botctl', ['board', 'set', tasks[0], 'doing'])).exitCode, 0)
  const actor = await lease.delegate({ sessionId: 'actor-coder-one', role: 'coder', taskId: tasks[0] })
  assert.equal(actor.snapshot.head, base)
  assert.equal(actor.snapshot.role, 'coder')
  assert.equal(actor.identity.parentSessionId, lease.identity.sessionId)
  assert.equal(actor.identity.sessionId, 'actor-coder-one')
  assert.ok(Object.isFrozen(actor.snapshot))
  const token = actor.shellEnvironment().DSH_MBOT_PERMIT_TOKEN
  assert.notEqual(token, lease.shellEnvironment().DSH_MBOT_PERMIT_TOKEN)
  const boot = await actor.execute('botctl', ['boot', 'coder', '--task', tasks[0]])
  assert.equal(boot.exitCode, 0, boot.stderr)
  assert.ok(boot.stdout.includes(actor.snapshot.soul))
  assert.ok(boot.stdout.includes(actor.snapshot.task))
  for (const args of [
    ['board', 'add', 'must not add'], ['board', 'set', tasks[0], 'done'], ['boot', 'chief'],
    ['task', 'show', tasks[1]], ['task', 'result', tasks[1]], ['remember', 'wrong author', '--as', 'chief'],
    ['remember', 'wrong candidate task', '--task', tasks[1]],
  ]) assert.equal((await actor.execute('botctl', args, { input: 'unauthorized result' })).exitCode, 1, args.join(' '))
  assert.equal((await actor.execute('botctl', ['task', 'result', tasks[0]], { input: 'scoped coder result' })).exitCode, 0)
  assert.equal((await actor.execute('botctl', ['remember', 'scoped coder candidate'])).exitCode, 0)
  await assert.rejects(actor.execute('mbot', ['dream']), /scoped botctl/u)
  await assert.rejects(lease.finish({ reason: { kind: 'completed' }, text: 'premature' }), /drain and close/u)
  assert.equal(git(ws, 'rev-parse', 'HEAD'), base)
  const closing = actor.close()
  assert.equal(actor.close(), closing)
  await closing
  assert.equal(actor.closed, true)
  assert.throws(() => actor.shellEnvironment(), /closed/u)
  const result = await finish(`finished; private actor token ${token}`)
  assert.equal(result.success, true)
  assert.equal(git(ws, 'rev-list', '--count', `${base}..HEAD`), '1')
  assert.equal(git(ws, 'status', '--porcelain'), '')
  assert.match(await readFile(join(ws, `tasks/${tasks[0]}.md`), 'utf8'), /by: coder/u)
  const candidate = git(ws, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n').find(path => path.startsWith('inbox/') && path.endsWith('.md'))
  assert.match(git(ws, 'show', `HEAD:${candidate}`), new RegExp(`by: coder;.*task: ${tasks[0]}`, 'u'))
  const meta = JSON.parse(await readFile(join(ws, result.meta), 'utf8'))
  assert.equal(meta.runtime.journal_schema_version, 1)
  assert.equal(meta.runtime.actors[0].state, 'revoked')
  assert.equal(meta.runtime.actors[0].role, 'coder')
  assert.ok(!JSON.stringify(meta).includes(token))
  assert.ok(!(await readFile(join(ws, result.transcript), 'utf8')).includes(token))
  const stale = await ctx.mbot.execute('botctl', ['remember', 'late revoked data'], { workspace: ws, permit: { runId: lease.identity.runId, token } })
  assert.equal(stale.exitCode, 1)
})

test('actor control identities survive credential-shaped reference text redaction', async t => {
  const role = 'sk-persona-role'
  const { lease, tasks, finish } = await actorTurn(t, { role })
  const actor = await lease.delegate({ sessionId: 'actor-custom-role', role, taskId: tasks[0] })
  assert.equal(actor.identity.role, role)
  assert.equal(actor.snapshot.role, role)
  await actor.close()
  assert.equal((await finish()).success, true)
})

test('actor reservations are concurrent, capacity bounded and use immutable assignment input', async t => {
  const { lease, tasks, finish } = await actorTurn(t)
  const input = { sessionId: 'actor-capacity-one', role: 'coder', taskId: tasks[0] }
  const first = lease.delegate(input)
  input.role = 'chief'; input.taskId = tasks[2]
  const second = lease.delegate({ sessionId: 'actor-capacity-two', role: 'coder', taskId: tasks[1] })
  const third = assert.rejects(lease.delegate({ sessionId: 'actor-capacity-three', role: 'coder', taskId: tasks[2] }), /capacity/u)
  await assert.rejects(lease.finish({ reason: { kind: 'completed' }, text: 'race pending reservations' }), /drain and close/u)
  const [one, two] = await Promise.all([first, second])
  await third
  assert.equal(one.snapshot.role, 'coder')
  assert.equal(one.snapshot.taskId, tasks[0])
  await one.close()
  await assert.rejects(lease.delegate({ sessionId: 'actor-capacity-one', role: 'coder', taskId: tasks[2] }), /identity/u)
  const three = await lease.delegate({ sessionId: 'actor-capacity-three', role: 'coder', taskId: tasks[2] })
  await Promise.all([two.close(), three.close()])
  assert.equal((await finish()).success, true)
})

test('actor boot stays at its assignment cut and a later owner/state change fences old results', async t => {
  const { ws, tasks, lease, finish } = await actorTurn(t)
  const actor = await lease.delegate({ sessionId: 'actor-cut', role: 'coder', taskId: tasks[0] })
  assert.equal((await lease.execute('botctl', ['task', 'result', tasks[0]], { input: 'new instructions after assignment 774422' })).exitCode, 0)
  const boot = await actor.execute('botctl', ['boot', 'coder', '--task', tasks[0]])
  assert.equal(boot.exitCode, 0)
  assert.doesNotMatch(boot.stdout, /new instructions after assignment 774422/u)
  assert.equal((await lease.execute('botctl', ['board', 'set', tasks[0], 'done'])).exitCode, 0)
  const before = await readFile(join(ws, `tasks/${tasks[0]}.md`), 'utf8')
  const late = await actor.execute('botctl', ['task', 'result', tasks[0]], { input: 'must not rewrite completed assignment' })
  assert.equal(late.exitCode, 1)
  assert.match(late.stderr, /assignment changed/u)
  assert.equal(await readFile(join(ws, `tasks/${tasks[0]}.md`), 'utf8'), before)
  await actor.close()
  assert.equal((await finish()).success, true)
})

test('actor close rejects late proxy CLI calls while draining accepted data before journal revocation', async t => {
  const { ctx, ws, tasks, lease, base, finish } = await actorTurn(t)
  const actor = await lease.delegate({ sessionId: 'actor-late-write', role: 'coder', taskId: tasks[0] })
  const actorEnv = actor.shellEnvironment()
  // Hold .mbot/botctl.lock externally so the in-process actor operation blocks until released.
  const blocker = spawn('flock', [join(ws, '.mbot/botctl.lock'), 'sh', '-c', 'printf ready; cat'], { stdio: 'pipe' })
  t.after(() => blocker.kill('SIGKILL'))
  await new Promise(resolve => blocker.stdout.once('data', resolve))
  const pending = actor.execute('botctl', ['remember', 'joined actor cleanup'])
  for (let attempt = 0; ctx.mbot.writeProxy.pendingRequests === 0 && attempt < 100; attempt++) await delay(10)
  assert.equal(ctx.mbot.writeProxy.pendingRequests, 1)
  const closing = actor.close()
  let closed = false
  void closing.then(() => { closed = true })
  await delay(50)
  assert.equal(closed, false)
  await assert.rejects(lease.finish({ reason: { kind: 'completed' }, text: '' }), /drain and close/u)
  assert.equal(git(ws, 'rev-parse', 'HEAD'), base)
  try {
    const late = await Promise.race([
      runBotctlAsync(actorEnv.DSH_MBOT_BOTCTL, ['remember', 'late actor must be rejected'], { ...process.env, ...actorEnv }),
      delay(2000).then(() => { throw new Error('Late actor CLI waited on the draining write') }),
    ])
    assert.equal(late.status, 1)
    assert.match(late.stderr, /revoked|unknown/u)
    assert.equal(closed, false)
  } finally { blocker.stdin.end() }
  assert.equal((await pending).exitCode, 0)
  await closing
  assert.equal((await finish()).success, true)
})

test('actor permits expire but can still be revoked and the owning timeout settles once', async t => {
  const { ctx, ws, tasks, lease, base } = await actorTurn(t, { timeout: 3 })
  const actor = await lease.delegate({ sessionId: 'actor-expiry', role: 'coder', taskId: tasks[0] })
  const token = actor.shellEnvironment().DSH_MBOT_PERMIT_TOKEN
  const result = await lease.child.done
  assert.equal(result.exitCode, 0)
  assert.equal(actor.closed, true)
  assert.equal(git(ws, 'rev-list', '--count', `${base}..HEAD`), '1')
  assert.equal(await readFile(join(ws, '.mbot/failures'), 'utf8'), '1\n')
  assert.equal((await ctx.mbot.execute('botctl', ['remember', 'expired write'], { workspace: ws, permit: { runId: lease.identity.runId, token } })).exitCode, 1)
})

test('delegated journal downgrade or missing ownership proof cannot enable actor writes or ordinary recovery', async t => {
  const { ctx, ws, tasks, bot, lease } = await actorTurn(t)
  const actor = await lease.delegate({ sessionId: 'actor-proof', role: 'coder', taskId: tasks[0] })
  const journalPath = join(ws, '.mbot/runs/active-turn.json')
  const original = await readFile(journalPath, 'utf8')
  await writeFile(journalPath, JSON.stringify({ ...JSON.parse(original), schemaVersion: 2 }))
  const denied = await actor.execute('botctl', ['remember', 'downgraded journal'])
  assert.equal(denied.exitCode, 1)
  assert.match(denied.stderr, /identity changed|journal proof/u)
  await writeFile(journalPath, original)
  lease.child.terminate()
  await lease.child.waitForExit()
  const abandoned = await readFile(journalPath, 'utf8')
  await assert.rejects(actor.execute('botctl', ['remember', 'dead transport']), /transport ended/u)
  await assert.rejects(recoverDataAfterExitedScan(ctx, { botId: bot.botId }), /active MBot Runtime|native Session|incomplete turn journal/u)
  assert.equal(await readFile(journalPath, 'utf8'), abandoned)
  await assert.rejects(lease.cancel())
})

test('managed turn rejects stale permits and restores forbidden memory and HEAD changes', async t => {
  const { ctx, ws, owner } = await app(t)
  await configEditor(ctx, owner, ws)
  const bot = await ctx.mbot.importBot(ws)
  const base = git(ws, 'rev-parse', 'HEAD')
  const original = await readFile(join(ws, 'MEMORY.md'), 'utf8')
  const lease = await ctx.mbot.beginTurn({ botId: bot.botId, sessionId: 'guard-session', turn: 1, request: 'guard test' })
  const permit = JSON.parse(await readFile(join(ws, '.mbot/runs/active-turn.json'), 'utf8'))
  await writeFile(join(ws, 'MEMORY.md'), 'forbidden memory overwrite\n')
  git(ws, 'add', 'MEMORY.md')
  git(ws, 'commit', '-m', 'illegal Agent commit')
  const pinned = await lease.execute('botctl', ['boot', 'chief'])
  assert.equal(pinned.exitCode, 0)
  assert.ok(pinned.stdout.includes(original))
  assert.doesNotMatch(pinned.stdout, /forbidden memory overwrite/u)
  const result = await lease.finish({ reason: { kind: 'completed' }, text: 'claimed success' })
  assert.equal(result.success, false)
  assert.equal(await readFile(join(ws, 'MEMORY.md'), 'utf8'), original)
  assert.equal(git(ws, 'rev-parse', 'HEAD^'), base)
  assert.equal(git(ws, 'status', '--porcelain'), '')
  const meta = JSON.parse(await readFile(join(ws, result.meta), 'utf8'))
  assert.ok(meta.violations.some(value => value.reason === 'head_moved'))
  assert.ok(meta.violations.some(value => value.path === 'MEMORY.md'))
  const stale = await ctx.mbot.execute('botctl', ['board', 'add', 'late token'], { workspace: ws, permit: { runId: permit.runId, token: permit.token } })
  assert.equal(stale.exitCode, 1)
  assert.match(stale.stderr, /no longer active/u)
})

test('another Host waits for the Bot lease and queued cancellation does not start a turn', async t => {
  const first = await app(t)
  await configEditor(first.ctx, first.owner, first.ws)
  const bot = await first.ctx.mbot.importBot(first.ws)
  const second = await app(t)
  await configEditor(second.ctx, second.owner, second.ws)
  const other = await second.ctx.mbot.importBot(first.ws)
  const lease = await first.ctx.mbot.beginTurn({ botId: bot.botId, sessionId: 'first-writer', turn: 1, request: 'first' })
  const abort = new AbortController()
  const waiting = second.ctx.mbot.beginTurn({ botId: other.botId, sessionId: 'second-writer', turn: 1, request: 'second', signal: abort.signal })
  await new Promise(resolve => setTimeout(resolve, 100))
  abort.abort(new Error('queue cancelled'))
  await assert.rejects(waiting)
  assert.equal((await lease.finish({ reason: { kind: 'completed' }, text: 'first done' })).success, true)
  const next = await second.ctx.mbot.beginTurn({ botId: other.botId, sessionId: 'second-writer', turn: 2, request: 'after lease' })
  assert.equal((await next.finish({ reason: { kind: 'completed' }, text: 'next done' })).success, true)
})

test('managed audit records Session tool/usage events and redacts private credential literals', async t => {
  const { ctx, ws, owner } = await app(t)
  await configEditor(ctx, owner, ws)
  const bot = await ctx.mbot.importBot(ws)
  const secret = 'managed-private-credential-123456'
  await writeFile(join(ws, '.env'), `DEEPSEEK_API_KEY=${secret}\n`)
  const lease = await ctx.mbot.beginTurn({ botId: bot.botId, sessionId: 'audit-session', turn: 1, request: `request ${secret}` })
  await lease.record({ type: 'tool/call', seq: 1, time: Date.now(), data: { turn: 1, step: 1, callId: 'audit-tool', name: 'botctl', arguments: JSON.stringify({ action: 'remember', text: secret }) } })
  await lease.record({ type: 'tool/result', seq: 2, time: Date.now(), data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: secret }] } } })
  await lease.record({ type: 'assistant/message', seq: 3, time: Date.now(), data: { turn: 1, step: 1, usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 8, totalTokens: 15 } } })
  const result = await lease.finish({ reason: { kind: 'completed' }, text: secret })
  const meta = await readFile(join(ws, result.meta), 'utf8')
  const transcript = await readFile(join(ws, result.transcript), 'utf8')
  assert.doesNotMatch(meta + transcript, new RegExp(secret, 'u'))
  assert.match(transcript, /\[REDACTED\]/u)
  assert.match(transcript, /botctl/u)
  assert.equal(JSON.parse(meta).usage.total_tokens, 15)
  assert.ok((await readFile(join(ws, '.mbot/runs', `${result.runId}.session.jsonl`), 'utf8')).includes(secret))
})

test('managed cancellation joins a waiting data tool before auditing and releasing the lease', async t => {
  const { ctx, ws, owner } = await app(t)
  await configEditor(ctx, owner, ws)
  const bot = await ctx.mbot.importBot(ws)
  const lease = await ctx.mbot.beginTurn({ botId: bot.botId, sessionId: 'cancel-session', turn: 1, request: 'cancel work' })
  const blocker = spawn('flock', [join(ws, '.mbot/botctl.lock'), 'sh', '-c', 'printf ready; cat'], { stdio: 'pipe' })
  t.after(() => blocker.kill('SIGKILL'))
  await new Promise(resolve => blocker.stdout.once('data', resolve))
  const pending = assert.rejects(lease.execute('botctl', ['board', 'add', 'must not complete']), /Managed turn cancelled/u)
  await new Promise(resolve => setTimeout(resolve, 100))
  const completion = lease.cancel()
  blocker.stdin.end()
  await pending
  assert.equal((await completion).success, false)
  assert.doesNotMatch(await readFile(join(ws, 'BOARD.md'), 'utf8'), /must not complete/u)
  assert.equal(git(ws, 'status', '--porcelain'), '')
  await assert.rejects(access(join(ws, '.mbot/runs/active-turn.json')))
})

test('dirty admission is rejected, while a disconnected writer preserves recovery evidence and blocks new writes', async t => {
  const { ctx, ws, owner } = await app(t)
  await configEditor(ctx, owner, ws)
  const bot = await ctx.mbot.importBot(ws)
  const options = { botId: bot.botId, sessionId: 'disconnected-session', turn: 1, request: 'disconnection' }
  await writeFile(join(ws, 'uncommitted'), 'human pending data\n')
  await assert.rejects(ctx.mbot.beginTurn(options), /clean before managed turn/u)
  await rm(join(ws, 'uncommitted'))
  const lease = await ctx.mbot.beginTurn(options)
  const base = git(ws, 'rev-parse', 'HEAD')
  lease.child.stdin.end()
  await lease.child.done
  const ledger = JSON.parse(await readFile(join(ws, '.mbot/runs/active-turn.json'), 'utf8'))
  t.after(() => rm(ledger.scratch, { recursive: true, force: true }))
  assert.equal(ledger.phase, 'abandoned')
  assert.equal(git(ws, 'rev-parse', 'HEAD'), base)
  assert.ok(await readFile(join(ws, '.mbot/PAUSED'), 'utf8'))
  await assert.rejects(ctx.mbot.beginTurn({ ...options, turn: 2 }), /needs recovery/u)
  assert.equal((await ctx.mbot.execute('botctl', ['board', 'show'])).exitCode, 0)
  assert.equal((await ctx.mbot.execute('botctl', ['board', 'add', 'unsafe human retry'])).exitCode, 1)
  assert.equal((await ctx.mbot.execute('mbot', ['resume'])).exitCode, 1)
})

test('stalled finalization is bounded and keeps a paused recovery journal', async t => {
  const { ctx, ws, owner } = await app(t)
  await configEditor(ctx, owner, ws)
  const bot = await ctx.mbot.importBot(ws)
  const lease = await ctx.mbot.beginTurn({ botId: bot.botId, sessionId: 'stalled-session', turn: 1, request: 'stalled commit', finalizationTimeoutMs: 100 })
  const blocker = spawn('flock', [join(ws, '.mbot/botctl.lock'), 'sh', '-c', 'printf ready; cat'], { stdio: 'pipe' })
  t.after(() => blocker.kill('SIGKILL'))
  await new Promise(resolve => blocker.stdout.once('data', resolve))
  await assert.rejects(lease.finish({ reason: { kind: 'completed' }, text: 'not committed' }))
  blocker.stdin.end()
  const ledger = JSON.parse(await readFile(join(ws, '.mbot/runs/active-turn.json'), 'utf8'))
  t.after(() => rm(ledger.scratch, { recursive: true, force: true }))
  assert.equal(ledger.phase, 'abandoned')
  assert.ok(await readFile(join(ws, '.mbot/PAUSED'), 'utf8'))
})

test('recovery audits an interrupted turn once and retains PAUSED for explicit resume', async t => {
  const { ctx, ws, owner } = await app(t)
  await configEditor(ctx, owner, ws)
  const bot = await ctx.mbot.importBot(ws)
  const lease = await ctx.mbot.beginTurn({ botId: bot.botId, sessionId: 'recovery-session', turn: 1, request: 'interrupted work' })
  const base = git(ws, 'rev-parse', 'HEAD')
  const memory = await readFile(join(ws, 'MEMORY.md'), 'utf8')
  const config = await readFile(join(ws, '.mbot/config'), 'utf8')
  const record = JSON.parse(await readFile(join(ws, '.mbot/runs/active-turn.json'), 'utf8'))
  t.after(() => rm(record.scratch, { recursive: true, force: true }))
  await assert.rejects(recoverDataAfterExitedScan(ctx, { botId: bot.botId }), /still active/u)
  assert.equal((await lease.execute('botctl', ['board', 'add', 'preserved task'])).exitCode, 0)
  await writeFile(join(ws, 'MEMORY.md'), 'forbidden interrupted memory edit\n')
  process.kill(record.pid, 'SIGKILL')
  await lease.child.done
  assert.equal(JSON.parse(await readFile(join(ws, '.mbot/runs/active-turn.json'), 'utf8')).phase, 'active')
  await writeFile(join(record.scratch, 'finish.json'), '{}')
  await assert.rejects(recoverDataAfterExitedScan(ctx, { botId: bot.botId }), /invalid saved turn completion/u)
  assert.equal(JSON.parse(await readFile(join(ws, '.mbot/runs/active-turn.json'), 'utf8')).phase, 'abandoned')
  const stale = await ctx.mbot.execute('botctl', ['board', 'add', 'late recovery write'],
    { permit: { runId: record.runId, token: record.token } })
  assert.equal(stale.exitCode, 1)
  assert.match(stale.stderr, /stale or invalid/u)
  assert.equal(git(ws, 'rev-parse', 'HEAD'), base)
  await rm(join(record.scratch, 'finish.json'))
  // Recovery uses the saved limits even when the live configuration is corrupt.
  await writeFile(join(ws, '.mbot/config'), 'invalid configuration\n')
  const recovered = await recoverDataAfterExitedScan(ctx, { botId: bot.botId })
  assert.equal(recovered.kind, 'recovered')
  assert.equal(recovered.success, false)
  assert.equal(git(ws, 'rev-list', '--count', `${base}..HEAD`), '1')
  assert.equal(git(ws, 'status', '--porcelain'), '')
  assert.match(await readFile(join(ws, 'BOARD.md'), 'utf8'), /preserved task/u)
  assert.equal(await readFile(join(ws, 'MEMORY.md'), 'utf8'), memory)
  assert.equal(await readFile(join(ws, '.mbot/config'), 'utf8'), config)
  const meta = JSON.parse(await readFile(join(ws, recovered.meta), 'utf8'))
  assert.equal(meta.runtime.recovered, true)
  assert.ok(meta.violations.some(item => item.path === 'MEMORY.md'))
  assert.ok(await readFile(join(ws, '.mbot/PAUSED'), 'utf8'))
  assert.equal(await readFile(join(ws, '.mbot/failures'), 'utf8'), '1\n')
  const head = git(ws, 'rev-parse', 'HEAD')
  assert.equal((await recoverDataAfterExitedScan(ctx, { botId: bot.botId })).needed, false)
  assert.equal(git(ws, 'rev-parse', 'HEAD'), head)
  assert.equal((await ctx.mbot.execute('mbot', ['resume'])).exitCode, 0)
  const next = await ctx.mbot.beginTurn({ botId: bot.botId, sessionId: 'recovery-session', turn: 2, request: 'next turn' })
  assert.equal((await next.finish({ reason: { kind: 'completed' }, text: 'resumed' })).success, true)
})

test('recovery refuses a surviving permit process and succeeds after it settles', async t => {
  const { ctx, ws, owner } = await app(t)
  await configEditor(ctx, owner, ws)
  const bot = await ctx.mbot.importBot(ws)
  const lease = await ctx.mbot.beginTurn({ botId: bot.botId, sessionId: 'writer-session', turn: 1, request: 'writer loss' })
  const record = JSON.parse(await readFile(join(ws, '.mbot/runs/active-turn.json'), 'utf8'))
  t.after(() => rm(record.scratch, { recursive: true, force: true }))
  const writer = spawn(process.execPath, ['-e', 'process.stdout.write("ready"); setInterval(() => {}, 1000)'],
    { env: { ...process.env, MBOT_PERMIT_TOKEN: record.token }, stdio: ['ignore', 'pipe', 'ignore'] })
  const exited = new Promise(resolve => writer.once('exit', resolve))
  t.after(async () => { writer.kill('SIGKILL'); await exited })
  await new Promise(resolve => writer.stdout.once('data', resolve))
  lease.child.stdin.end()
  await lease.child.done
  const head = git(ws, 'rev-parse', 'HEAD')
  await assert.rejects(recoverDataAfterExitedScan(ctx, { botId: bot.botId }), /permit-bearing process/u)
  assert.equal(git(ws, 'rev-parse', 'HEAD'), head)
  assert.ok(await readFile(join(ws, '.mbot/runs/active-turn.json'), 'utf8'))
  writer.kill('SIGTERM')
  await exited
  assert.equal((await recoverDataAfterExitedScan(ctx, bot.botId, ws)).success, false)
})

async function recoverDataAfterExitedScan(ctx, input, workspace) {
  const options = typeof input === 'string' ? { botId: input } : input
  if (!workspace) {
    const registry = ctx.mbot.registry()
    workspace = (registry.retiredBots.find(entry => entry.bot.botId === options.botId)?.bot ?? ctx.mbot.bot(options)).workspacePath
  }
  return recoverAfterExitedScan({ workspace, recover: () => ctx.mbot.recoverTurn(options) })
}

test('recovery preserves evidence when private snapshot, journal or lock identity is invalid', async t => {
  const { ctx, ws, owner } = await app(t)
  await configEditor(ctx, owner, ws)
  const bot = await ctx.mbot.importBot(ws)
  const lease = await ctx.mbot.beginTurn({ botId: bot.botId, sessionId: 'snapshot-session', turn: 1, request: 'snapshot loss' })
  lease.child.stdin.end()
  await lease.child.done
  const journal = join(ws, '.mbot/runs/active-turn.json')
  const text = await readFile(journal, 'utf8')
  const record = JSON.parse(text)
  t.after(() => rm(record.scratch, { recursive: true, force: true }))
  const base = git(ws, 'rev-parse', 'HEAD')
  await writeFile(journal, JSON.stringify({ ...record, turn: record.turn + 1 }))
  await assert.rejects(recoverDataAfterExitedScan(ctx, bot.botId, ws), /does not match|journal proof/u)
  await writeFile(journal, text)
  const saved = join(record.scratch, 'ignored/.mbot')
  const backup = join(record.scratch, 'ignored-mbot-backup')
  const outside = join(root, `outside-snapshot-${++seq}`)
  await mkdir(outside)
  await writeFile(join(outside, 'marker'), 'untouched\n')
  await rename(saved, backup)
  await symlink(outside, saved)
  try { await assert.rejects(recoverDataAfterExitedScan(ctx, bot.botId, ws), /unsafe.*snapshot|unsafe.*ancestor/iu) }
  finally { await rm(saved); await rename(backup, saved) }
  assert.equal(await readFile(join(outside, 'marker'), 'utf8'), 'untouched\n')
  const settings = join(record.scratch, 'settings')
  const limits = await readFile(settings, 'utf8')
  await writeFile(settings, limits.split('\n').slice(1).join('\n'))
  await assert.rejects(recoverDataAfterExitedScan(ctx, bot.botId, ws), /missing saved turn limit/u)
  await writeFile(settings, limits)
  const lock = join(ws, '.mbot/botctl.lock')
  await rename(lock, `${lock}.original`)
  await writeFile(lock, '')
  try { await assert.rejects(recoverDataAfterExitedScan(ctx, bot.botId, ws), /lock identity changed/u) }
  finally { await rm(lock); await rename(`${lock}.original`, lock) }
  assert.equal(git(ws, 'rev-parse', 'HEAD'), base)
  assert.equal(await readFile(journal, 'utf8'), text)
  assert.equal((await recoverDataAfterExitedScan(ctx, bot.botId, ws)).success, false)
})

const recoveryOutcomeCases = ['completed', 'cancelled', 'failed'].flatMap(outcome => ['commit', 'receipt'].map(crashAt => ({ outcome, crashAt })))
recoveryOutcomeCases.push({ outcome: 'legacy', crashAt: 'commit' })
for (const { outcome, crashAt } of recoveryOutcomeCases) {
  test(`recovery settles ${outcome} outcome once after a crash at ${crashAt}`, async t => {
    const { ctx, ws, owner } = await app(t)
    await configEditor(ctx, owner, ws)
    const bot = await ctx.mbot.importBot(ws)
    if (outcome !== 'completed') await writeFile(join(ws, '.mbot/failures'), '2\n')
    const path = process.env.PATH
    const fixture = join(root, `crash-bin-${++seq}`)
    await mkdir(fixture)
    // A fixture-only wrapper kills the bridge owner at the actual durability boundary.
    if (crashAt === 'commit') {
      await writeFile(join(fixture, 'git'), '#!/usr/bin/env bash\ncrash=0\nfor arg in "$@"; do [[ $arg != commit ]] || crash=1; done\n/usr/bin/git "$@" || exit $?\nif ((crash)); then kill -KILL "$PPID"; exit 0; fi\n', { mode: 0o700 })
    } else {
      const preload = join(fixture, 'crash-receipt.mjs')
      await writeFile(preload, `import fs from 'node:fs'\nimport { syncBuiltinESMExports } from 'node:module'\nconst orig = fs.rmSync\nfs.rmSync = (target, ...rest) => {\n  if (String(target).endsWith('/active-turn.json') && fs.existsSync(target)) process.kill(process.pid, 'SIGKILL')\n  return orig(target, ...rest)\n}\nsyncBuiltinESMExports()\n`)
      await writeFile(join(fixture, 'node'), `#!/bin/sh\ncase "$1" in */bin/mbot-turn) exec '${process.execPath.replaceAll("'", "'\\''")}' --import '${preload.replaceAll("'", "'\\''")}' "$@" ;; esac\nexec '${process.execPath.replaceAll("'", "'\\''")}' "$@"\n`, { mode: 0o700 })
    }
    const base = git(ws, 'rev-parse', 'HEAD')
    let lease
    if (outcome === 'legacy') (await historicalJournalBridge(t, 'v1')).install(ctx)
    try {
      process.env.PATH = `${fixture}:${path}`
      lease = await ctx.mbot.beginTurn({ botId: bot.botId, sessionId: `crash-${crashAt}`, turn: 1, request: 'durable outcome' })
    } finally { process.env.PATH = path }
    const record = JSON.parse(await readFile(join(ws, '.mbot/runs/active-turn.json'), 'utf8'))
    t.after(() => rm(record.scratch, { recursive: true, force: true }))
    assert.equal(record.schemaVersion, 1)
    const reason = outcome === 'completed' ? { kind: 'completed' }
      : outcome === 'failed' ? { kind: 'error', error: { message: 'genuine fixture failure' } }
        : { kind: 'aborted', reason: { kind: 'user' } }
    await assert.rejects(lease.finish({ reason, text: 'committed outcome' }))
    let head = git(ws, 'rev-parse', 'HEAD')
    assert.equal(git(ws, 'rev-list', '--count', `${base}..HEAD`), '1')
    assert.equal(JSON.parse(await readFile(join(ws, '.mbot/runs/active-turn.json'), 'utf8')).phase,
      crashAt === 'commit' ? 'committing' : 'committed')
    const intentPath = join(record.scratch, 'commit-intent.json')
    const intent = JSON.parse(await readFile(intentPath, 'utf8'))
    const savedMeta = await readFile(join(ws, intent.meta), 'utf8')
    // Seed a valid historical/invalid-version commit and its matching saved tree;
    // the remaining recovery checks still verify the actual Git commit and log.
    async function amendMeta(data) {
      await writeFile(join(ws, intent.meta), JSON.stringify(data, null, 2) + '\n')
      git(ws, 'add', intent.meta)
      git(ws, 'commit', '--amend', '--no-edit')
      intent.tree = git(ws, 'rev-parse', 'HEAD^{tree}')
      await writeFile(intentPath, JSON.stringify(intent))
      head = git(ws, 'rev-parse', 'HEAD')
    }
    if (outcome === 'legacy') {
      assert.equal(record.schemaVersion, 1)
      assert.equal(record.journalContract, undefined)
    } else if (outcome === 'cancelled' && crashAt === 'commit') {
      await amendMeta({ ...JSON.parse(savedMeta), failure_count_effect: 'reset' })
      await assert.rejects(recoverDataAfterExitedScan(ctx, bot.botId, ws), /invalid managed outcome/u)
      assert.equal(await readFile(join(ws, '.mbot/failures'), 'utf8'), '2\n')
      const missing = JSON.parse(savedMeta)
      delete missing.outcome
      delete missing.failure_count_effect
      delete missing.runtime.outcome_schema_version
      delete missing.runtime.execution_fault
      await amendMeta(missing)
      await assert.rejects(recoverDataAfterExitedScan(ctx, bot.botId, ws), /invalid managed outcome/u)
      assert.equal(await readFile(join(ws, '.mbot/failures'), 'utf8'), '2\n')
      await amendMeta(JSON.parse(savedMeta))
    }
    if (crashAt === 'commit') {
      await writeFile(join(ws, 'human-work'), 'later human commit\n')
      git(ws, 'add', 'human-work')
      git(ws, 'commit', '-m', 'fixture: later human commit')
      const later = git(ws, 'rev-parse', 'HEAD')
      await assert.rejects(recoverDataAfterExitedScan(ctx, bot.botId, ws), /HEAD does not match/u)
      assert.equal(git(ws, 'rev-parse', 'HEAD'), later)
      git(ws, 'reset', '--hard', head)
    }
    const recovered = await recoverDataAfterExitedScan(ctx, bot.botId, ws)
    assert.equal(recovered.alreadyCommitted, true)
    assert.equal(recovered.success, outcome === 'completed')
    assert.equal(recovered.outcome, outcome === 'legacy' ? 'failed' : outcome)
    assert.equal(git(ws, 'rev-parse', 'HEAD'), head)
    const expectedFailures = outcome === 'completed' ? '0\n' : outcome === 'cancelled' ? '2\n' : '3\n'
    assert.equal(await readFile(join(ws, '.mbot/failures'), 'utf8'), expectedFailures)
    assert.ok(await readFile(join(ws, '.mbot/PAUSED'), 'utf8'))
    assert.equal((await recoverDataAfterExitedScan(ctx, bot.botId, ws)).needed, false)
    assert.equal(await readFile(join(ws, '.mbot/failures'), 'utf8'), expectedFailures)
    assert.equal(git(ws, 'status', '--porcelain'), '')
  })
}

test('unfinished v1 journal retains legacy failure semantics when recovered by the new bridge', async t => {
  const { ctx, ws, owner } = await app(t)
  await configEditor(ctx, owner, ws)
  const bot = await ctx.mbot.importBot(ws)
  await writeFile(join(ws, '.mbot/failures'), '2\n')
  const historical = await historicalJournalBridge(t, 'v1'); historical.install(ctx)
  const lease = await ctx.mbot.beginTurn({ botId: bot.botId, sessionId: 'legacy-unfinished', turn: 1, request: 'old turn stop' })
  const journalPath = join(ws, '.mbot/runs/active-turn.json')
  const record = JSON.parse(await readFile(journalPath, 'utf8'))
  t.after(() => rm(record.scratch, { recursive: true, force: true }))
  lease.child.stdin.end()
  await lease.child.done
  await writeFile(join(record.scratch, 'finish.json'), JSON.stringify({ kind: 'finish', token: record.token,
    reason: { kind: 'aborted', reason: { kind: 'user' } }, text: '' }))
  const result = await recoverDataAfterExitedScan(ctx, { botId: bot.botId })
  assert.equal(result.outcome, 'failed')
  assert.equal(result.failureCountEffect, 'increment')
  assert.equal(result.alreadyCommitted, false)
  assert.equal(await readFile(join(ws, '.mbot/failures'), 'utf8'), '3\n')
  assert.equal((await recoverDataAfterExitedScan(ctx, { botId: bot.botId })).needed, false)
  assert.equal(await readFile(join(ws, '.mbot/failures'), 'utf8'), '3\n')
})

test('durable turn state survives outside /tmp, validates cross-boot PID reuse, and rejects tampered state paths', async t => {
  const { ctx, ws, owner } = await app(t)
  await configEditor(ctx, owner, ws)
  const bot = await ctx.mbot.importBot(ws)
  const historical = await historicalJournalBridge(t); historical.install(ctx)
  const lease = await ctx.mbot.beginTurn({ botId: bot.botId, sessionId: 'durable-session', turn: 1, request: 'durable evidence' })
  const journalPath = join(ws, '.mbot/runs/active-turn.json')
  const record = JSON.parse(await readFile(journalPath, 'utf8'))
  t.after(() => rm(record.scratch, { recursive: true, force: true }))
  assert.equal(record.scratchFormatVersion, 1)
  assert.match(record.bootId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u)
  assert.ok(!record.scratch.startsWith('/tmp/mbot-turn.'), 'New turn snapshots must live outside volatile /tmp/mbot-turn.*')
  assert.ok(!record.scratch.startsWith(`${ws}/`), 'Durable state must stay outside the Bot data worktree')
  assert.equal((await lease.execute('botctl', ['board', 'add', 'survives reboot'])).exitCode, 0)
  process.kill(record.pid, 'SIGKILL')
  await lease.child.done
  const base = git(ws, 'rev-parse', 'HEAD')
  // 1. Tampering scratchFormatVersion or moving scratch to another path must fail closed.
  const originalJournal = await readFile(journalPath, 'utf8')
  const originalLedger = await readFile(join(record.scratch, 'ledger.json'), 'utf8')
  const badVersion = { ...JSON.parse(originalJournal), scratchFormatVersion: 2 }
  await writeFile(journalPath, JSON.stringify(badVersion))
  await writeFile(join(record.scratch, 'ledger.json'), JSON.stringify({ ...JSON.parse(originalLedger), scratchFormatVersion: 2 }))
  await assert.rejects(recoverDataAfterExitedScan(ctx, { botId: bot.botId }), /incomplete turn journal|unsafe|journal proof/iu)
  // 2. Replacing scratch directory permissions with group/other bits must be refused.
  await writeFile(journalPath, originalJournal)
  await writeFile(join(record.scratch, 'ledger.json'), originalLedger)
  await chmod(record.scratch, 0o755)
  try { await assert.rejects(recoverDataAfterExitedScan(ctx, { botId: bot.botId }), /unsafe|missing/iu) }
  finally { await chmod(record.scratch, 0o700) }
  // 3. Simulate a host reboot where the previous bootId differs AND the old helper PID
  //    was reused by a live process with matching starttime ticks: recovery must NOT
  //    false-positive on cross-boot PID reuse, while still rejecting a live permit holder.
  const currentStat = await readFile(`/proc/${process.pid}/stat`, 'utf8')
  const currentBirth = currentStat.slice(currentStat.lastIndexOf(')') + 2).trim().split(/\s+/u)[19]
  const rebooted = { ...JSON.parse(originalJournal), bootId: '00000000-0000-4000-8000-000000000001', pid: process.pid, pidStart: currentBirth }
  await writeFile(journalPath, JSON.stringify(rebooted))
  await writeFile(join(record.scratch, 'ledger.json'), JSON.stringify({ ...JSON.parse(originalLedger), bootId: rebooted.bootId, pid: process.pid, pidStart: currentBirth }))
  // Even across a reboot, a live process carrying the permit token must still be refused.
  const permitHolder = spawn(process.execPath, ['-e', 'process.stdout.write("ready"); setInterval(() => {}, 1000)'],
    { env: { ...process.env, MBOT_PERMIT_TOKEN: record.token }, stdio: ['ignore', 'pipe', 'ignore'] })
  const holderExited = new Promise(resolve => permitHolder.once('exit', resolve))
  t.after(async () => { permitHolder.kill('SIGKILL'); await holderExited })
  await new Promise(resolve => permitHolder.stdout.once('data', resolve))
  await assert.rejects(recoverDataAfterExitedScan(ctx, { botId: bot.botId }), /permit-bearing process/u)
  permitHolder.kill('SIGTERM')
  await holderExited
  // Once no permit holder exists, cross-boot recovery succeeds cleanly despite PID reuse.
  const recovered = await recoverDataAfterExitedScan(ctx, { botId: bot.botId })
  assert.equal(recovered.kind, 'recovered')
  assert.equal(recovered.needed, true)
  assert.equal(git(ws, 'rev-list', '--count', `${base}..HEAD`), '1')
  assert.match(await readFile(join(ws, 'BOARD.md'), 'utf8'), /survives reboot/u)
  await assert.rejects(access(record.scratch))
  assert.equal((await recoverDataAfterExitedScan(ctx, { botId: bot.botId })).needed, false)
})

test('legacy /tmp/mbot-turn.* snapshots remain readable for pre-R1 journal recovery without migration', async t => {
  const { ctx, ws, owner } = await app(t)
  await configEditor(ctx, owner, ws)
  const bot = await ctx.mbot.importBot(ws)
  const historical = await historicalJournalBridge(t, 'v1'); historical.install(ctx)
  const lease = await ctx.mbot.beginTurn({ botId: bot.botId, sessionId: 'legacy-tmp-reader', turn: 1, request: 'pre-r1 snapshot' })
  const journalPath = join(ws, '.mbot/runs/active-turn.json')
  const record = JSON.parse(await readFile(journalPath, 'utf8'))
  lease.child.stdin.end()
  await lease.child.done
  // Relocate into a legacy /tmp/mbot-turn.XXXXXX path and strip R1 fields to verify backward reader compatibility.
  const legacyDir = await mkdtemp('/tmp/mbot-turn.')
  t.after(() => rm(legacyDir, { recursive: true, force: true }))
  t.after(() => rm(record.scratch, { recursive: true, force: true }))
  execFileSync('cp', ['-a', `${record.scratch}/.`, legacyDir])
  const legacyRecord = { ...record, scratch: legacyDir }
  delete legacyRecord.scratchFormatVersion
  delete legacyRecord.bootId
  await writeFile(join(legacyDir, 'ledger.json'), JSON.stringify({ ...legacyRecord, phase: 'active' }))
  await writeFile(journalPath, JSON.stringify({ ...legacyRecord, phase: 'abandoned' }))
  await rm(record.scratch, { recursive: true, force: true })
  const recovered = await recoverDataAfterExitedScan(ctx, { botId: bot.botId })
  assert.equal(recovered.kind, 'recovered')
  assert.equal(recovered.needed, true)
  await assert.rejects(access(legacyDir))
})

test('live workspace config is captured per operation and unloading removes tools and commands', async t => {
  const { ctx, ws, owner } = await app(t)
  await owner.dispose()
  class MemoryLoader extends Loader { commit() {} }
  await ctx.plugin(MemoryLoader)
  ctx.loader.builtins['mbot-test'] = plugin
  const id = await ctx.loader.create({ name: 'cordis:mbot-test', config: { workspace: ws } })
  await ctx.loader.await()
  const service = ctx.mbot
  await ctx.loader.update(id, { config: { workspace: join(root, 'another workspace') } })
  // Cordis preserves the service on a volatile update.
  assert.equal(service.closed, false)
  assert.equal(service.workspace(), join(root, 'another workspace'))
  assert.notEqual(ctx.mbot.workspace(), ws)
  const result = await ctx.mbot.execute('mbot', ['init'])
  assert.equal(result.exitCode, 0, result.stderr)
  await ctx.loader.resolve(id).fiber.dispose()
  assert.equal(ctx.get('mbot'), undefined)
  assert.equal(ctx.tools.get('botctl'), undefined)
  assert.equal(ctx.commands.find({}, 'mbot'), undefined)
  await assert.rejects(service.execute('mbot', ['status']), /disposed/u)
})

test('Host disposal cancels and joins a core headless model before releasing its data operation', async t => {
  const { ctx, owner, ws } = await app(t)
  const service = ctx.mbot
  const keys = ['MBOT_DSH', 'MBOT_FAKE_MODE', 'MBOT_FAKE_ARTIFACTS'], saved = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  t.after(() => { for (const key of keys) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key] } })
  process.env.MBOT_DSH = join(plugin.packageRoot, 'tests/fake-dsh')
  process.env.MBOT_FAKE_MODE = 'slow'
  process.env.MBOT_FAKE_ARTIFACTS = join(root, `core-model-close-${++seq}`)
  const running = service.execute('mbot', ['run', 'chief', 'cancel owned model'])
  for (let attempts = 0; ; attempts++) {
    try { await access(join(process.env.MBOT_FAKE_ARTIFACTS, 'started')); break }
    catch (error) { if (attempts > 200) throw error; await delay(10) }
  }
  assert.equal(service.coreOperations.size, 1)
  await owner.dispose()
  const result = await running
  assert.equal(result.exitCode, 1)
  assert.equal(service.coreOperations.size, 0)
  assert.equal(git(ws, 'status', '--porcelain'), '')
  assert.equal(git(ws, 'log', '-1', '--format=%s').startsWith('run(chief):'), true)
})

test('disposal joins outstanding subprocesses and cancellation settles before returning', async t => {
  const { ctx, owner } = await app(t)
  // Exercise the service's owned process set with a controllable provider handle.
  const pending = Promise.withResolvers()
  let terminated = false
  const original = ctx.subprocess.spawn.bind(ctx.subprocess)
  ctx.subprocess.spawn = () => ({ done: pending.promise, terminate() { terminated = true; pending.resolve({ exitCode: 1, signal: 'SIGTERM' }) },
    waitForExit: async () => true, collected: { stdout: { readFrom: () => ({ text: '', lossy: false }) }, stderr: { readFrom: () => ({ text: '', lossy: false }) } } })
  const running = ctx.mbot.execute('mbot', ['status'])
  await owner.dispose()
  assert.equal(terminated, true)
  await running
  ctx.subprocess.spawn = original
})

test('native results redact environment keys and credential-file literals', async t => {
  const { ctx, ws, owner } = await app(t)
  process.env.MBOT_TEST_SECRET = 'native-secret-123456789'
  try {
    await writeFile(join(ws, '.env'), 'DEEPSEEK_API_KEY="credential-file-secret-12345"\n')
    assert.equal((await call(ctx, { action: 'board_add', text: 'native-secret-123456789 credential-file-secret-12345' })).isError, false)
    const result = await call(ctx, { action: 'board_show' })
    assert.doesNotMatch(text(result), /native-secret|credential-file-secret/u)
    assert.match(text(result), /\[REDACTED\]/u)
    await mkdir(join(process.env.XDG_CONFIG_HOME, 'mbot'), { recursive: true })
    const config = join(process.env.XDG_CONFIG_HOME, 'mbot', 'config')
    await writeFile(config, `MBOT_WS="${ws}"\n`)
    await owner.update({ workspace: '' })
    const fallback = await call(ctx, { action: 'board_show' })
    assert.equal(fallback.isError, false)
    assert.doesNotMatch(text(fallback), /credential-file-secret/u)
    await rm(config)
    assert.equal(await redact('https://user:password@example.test Bearer abcdefgh123456'), 'https://[REDACTED]@example.test Bearer [REDACTED]')
    const { registerSecret } = await import('../plugin/redact.js')
    const unregister = registerSecret('dynamic-short-lived-token-9999')
    try {
      assert.equal(await redact('leak dynamic-short-lived-token-9999 https://api.test/x?access_token=abc12345&ok=1'),
        'leak [REDACTED] https://api.test/x?access_token=[REDACTED]&ok=1')
      assert.equal(await redact('-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg==\n-----END PRIVATE KEY-----'), '[REDACTED_PRIVATE_KEY]')
    } finally { unregister() }
  } finally { delete process.env.MBOT_TEST_SECRET }
})

test('abort signals reach the provider, prevent pre-aborted work and join active cancellation', async t => {
  const { ctx, ws } = await app(t)
  const before = git(ws, 'rev-parse', 'HEAD')
  const controller = new AbortController()
  controller.abort(new Error('pre-aborted'))
  await assert.rejects(ctx.mbot.execute('mbot', ['status'], { signal: controller.signal }), /pre-aborted/u)
  assert.equal(git(ws, 'rev-parse', 'HEAD'), before)
  const active = new AbortController()
  let joined = false
  let forwarded = false
  const original = ctx.subprocess.spawn.bind(ctx.subprocess)
  ctx.subprocess.spawn = spec => {
    forwarded = spec.signal === active.signal
    const pending = Promise.withResolvers()
    const child = { done: pending.promise, terminate: () => pending.resolve({ exitCode: 1, signal: 'SIGTERM' }),
      waitForExit: async () => { joined = true; return true } }
    spec.signal.addEventListener('abort', child.terminate, { once: true })
    return child
  }
  const result = ctx.mbot.execute('mbot', ['status'], { signal: active.signal })
  active.abort(new Error('cancelled'))
  await assert.rejects(result, /cancelled/u)
  assert.equal(forwarded, true)
  assert.equal(joined, true)
  ctx.subprocess.spawn = original
})

test('plugin does not initialize repositories on load and rejects invalid configuration before updating', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(LocalSubprocess)
  const workspace = join(root, 'not automatically initialized')
  const owner = ctx.plugin(plugin, { workspace })
  await owner
  await assert.rejects(access(workspace))
  await assert.rejects(Promise.resolve().then(() => owner.update({ workspace: 'relative/path' })))
  assert.equal(ctx.mbot.workspace(), workspace)
})

test.after(async () => { await rm(root, { recursive: true, force: true }) })

test('management owner service serializes revisioned writes and rejects stale or untrusted requests', async t => {
  const { default: Typert } = await import('@deepseek-ai/dsh-typert-registry')
  const { ctx, ws, owner } = await app(t)
  const editor = await configEditor(ctx, owner, ws)
  await ctx.plugin(Typert)
  await ctx.inject(['mbotManagement'], () => {})
  const service = ctx.get('mbotManagement')
  assert.ok(service)
  const snapshot = await service.snapshot()
  assert.equal(snapshot.registry.revision, 0)
  const directory = join(root, 'panel creation')
  const created = await service.execute({ action: 'init', revision: 0, directory })
  assert.equal(created.ok, true, created.text)
  const bot = ctx.mbot.registry().bots[0]
  assert.equal(bot.workspacePath, directory)
  const next = await service.snapshot()
  assert.ok(next.diagnostics[0].issues.some(issue => issue.code === 'native-unavailable'))
  const staleDirectory = join(root, 'panel stale creation')
  const stale = await service.execute({ action: 'init', revision: 0, directory: staleDirectory })
  assert.equal(stale.ok, false)
  assert.match(stale.text, /registry changed/)
  await assert.rejects(access(staleDirectory), { code: 'ENOENT' })
  const foreign = ctx.extend({ invocation: { peer: { principal: { kind: 'foreign' } } } }).get('mbotManagement')
  await assert.rejects(foreign.snapshot(), /Host owner/)
  await assert.rejects(foreign.execute({ action: 'remove', revision: next.registry.revision, botId: bot.botId }), /Host owner/)
  await assert.rejects(service.execute({ action: 'select', revision: next.registry.revision, botId: bot.name }), /Invalid/)
  await assert.rejects(service.execute({ action: 'select', revision: next.registry.revision, botId: bot.botId, workspace: ws }), /Invalid/)
  const selected = await Promise.all([1, 2].map(() => service.execute({ action: 'select', revision: next.registry.revision, botId: bot.botId })))
  assert.equal(selected.filter(item => item.ok).length, 1)
  assert.equal(selected.filter(item => !item.ok).length, 1)
  editor.fail()
  const failed = await service.execute({ action: 'select', revision: ctx.mbot.registry().revision, botId: bot.botId })
  assert.equal(failed.ok, false)
  assert.match(failed.text, /disk write failed/)
  assert.equal(ctx.mbot.registry().selectedBotId, bot.botId)
  // P2 config edit via management service: validates revision, rejects invalid values, commits human config change
  const rev = ctx.mbot.registry().revision
  let expectedVersion = (await service.execute({ action: 'config-read', revision: rev, botId: bot.botId })).configuration.version
  const badRev = await service.execute({ action: 'config', expectedVersion, revision: rev + 99, botId: bot.botId, updates: { MBOT_TIMEOUT: 240 } })
  assert.equal(badRev.ok, false)
  assert.match(badRev.text, /registry changed/u)
  const badVal = await service.execute({ action: 'config', expectedVersion, revision: rev, botId: bot.botId, updates: { MBOT_TIMEOUT: 0 } })
  assert.equal(badVal.ok, false)
  const goodCfg = await service.execute({ action: 'config', expectedVersion, revision: rev, botId: bot.botId, updates: { MBOT_TIMEOUT: 240 } })
  assert.equal(goodCfg.ok, true, goodCfg.text)
  assert.equal(goodCfg.effective.MBOT_TIMEOUT.value, 240)
  const staleConfig = await service.execute({ action: 'config', expectedVersion, revision: rev, botId: bot.botId, updates: { MBOT_TIMEOUT: 200 } })
  assert.equal(staleConfig.ok, false)
  assert.match(staleConfig.text, /CONFIG_CONFLICT/u)
  expectedVersion = goodCfg.version
  assert.match(git(directory, 'log', '-1', '--format=%s'), /^human: update config/u)
  // A clean worktree after SIGKILL still belongs to its unsettled turn.
  const head = git(directory, 'rev-parse', 'HEAD')
  const config = await readFile(join(directory, '.mbot/config'), 'utf8')
  const lease = await ctx.mbot.beginTurn({ botId: bot.botId, sessionId: 'config-crash', turn: 1, request: 'interrupted before writing' })
  const journalPath = join(directory, '.mbot/runs/active-turn.json')
  const journal = await readFile(journalPath, 'utf8'), record = JSON.parse(journal)
  t.after(() => rm(record.scratch, { recursive: true, force: true }))
  process.kill(record.pid, 'SIGKILL')
  await lease.child.done
  assert.equal(git(directory, 'status', '--porcelain'), '')
  const refused = await service.execute({ action: 'config', expectedVersion, revision: rev, botId: bot.botId, updates: { MBOT_TIMEOUT: 180 } })
  assert.equal(refused.ok, false)
  assert.match(refused.text, /needs recovery/u)
  assert.equal(await readFile(journalPath, 'utf8'), journal)
  assert.equal(git(directory, 'rev-parse', 'HEAD'), head)
  assert.equal(await readFile(join(directory, '.mbot/config'), 'utf8'), config)
  assert.equal((await recoverDataAfterExitedScan(ctx, { botId: bot.botId })).kind, 'recovered')
  const afterRecovery = await service.execute({ action: 'config', expectedVersion, revision: rev, botId: bot.botId, updates: { MBOT_TIMEOUT: 180 } })
  assert.equal(afterRecovery.ok, true, afterRecovery.text)
  assert.equal(afterRecovery.effective.MBOT_TIMEOUT.value, 180)
})

test('management config fencing prevents concurrent panel overwrites and redacts saved and effective values', async t => {
  const { default: Typert } = await import('@deepseek-ai/dsh-typert-registry')
  const { ctx, ws, owner } = await app(t)
  await configEditor(ctx, owner, ws)
  await ctx.plugin(Typert)
  await ctx.inject(['mbotManagement'], () => {})
  const service = ctx.get('mbotManagement')
  const bot = await ctx.mbot.importBot(ws)
  const snap = await service.snapshot(), config = snap.configurations.find(item => item.botId === bot.botId)
  const request = { action: 'config', revision: snap.registry.revision, botId: bot.botId, expectedVersion: config.version }
  await assert.rejects(service.execute({ action: 'config', revision: request.revision, botId: bot.botId, updates: { MBOT_TIMEOUT: 180 } }), /Invalid management/)
  const results = await Promise.all([180, 240].map(value => service.execute({ ...request, updates: { MBOT_TIMEOUT: value } })))
  assert.equal(results.filter(item => item.ok).length, 1)
  assert.match(results.find(item => !item.ok).text, /CONFIG_CONFLICT/)
  const saved = results.find(item => item.ok)
  assert.equal(saved.configuration.fields.MBOT_TIMEOUT.stored, '180')
  assert.equal(saved.effective.MBOT_TIMEOUT.value, 180)
  assert.equal(ctx.mbot.registry().revision, request.revision, 'Config fencing does not rely on the registry revision changing')
  const secret = 'mbot-fixture-key-config-983741'
  const previous = process.env.DEEPSEEK_API_KEY
  process.env.DEEPSEEK_API_KEY = secret
  t.after(() => { if (previous === undefined) delete process.env.DEEPSEEK_API_KEY; else process.env.DEEPSEEK_API_KEY = previous })
  const sensitive = await service.execute({ ...request, expectedVersion: saved.configuration.version, updates: { MBOT_GRANTS: `/tmp/${secret}` } })
  assert.equal(sensitive.ok, true, sensitive.text)
  assert.equal(sensitive.configuration.fields.MBOT_GRANTS.masked, true)
  assert.ok(!JSON.stringify(sensitive).includes(secret))
  assert.ok(!JSON.stringify(await service.snapshot()).includes(secret))
  const read = await service.execute({ action: 'config-read', revision: request.revision, botId: bot.botId })
  assert.equal(read.configuration.fields.MBOT_GRANTS.masked, true)
  assert.equal(read.configuration.version, sensitive.configuration.version)
  assert.ok(!JSON.stringify(read).includes(secret))
})

test('management diagnostics observe missing, archived and mismatched native entities without resolving Agents', async t => {
  const { inspectBot } = await import('../plugin/management.js')
  const { ctx, ws } = await app(t)
  const bot = { botId: 'bot-a', workspacePath: ws, workspaceId: 'workspace-a', mainSessionId: 'session-a', binding: { state: 'ready' } }
  let header = { id: bot.mainSessionId, cwd: ws }, archived = [], workspace = { path: ws, sessionIds: [bot.mainSessionId] }
  const services = { workspaceController: {}, sessionController: { resolveAgent() { throw new Error('must not resolve') } },
    workspaceRegistry: { get: () => workspace, get archivedSessionIds() { return archived } }, sessions: {}, mbotRuntime: {},
    sessionPersistence: { stat: async () => header ? { header } : undefined } }
  const host = { ctx: { get: key => services[key] } }
  assert.equal((await inspectBot(host, bot)).status, 'ready')
  header = undefined
  assert.ok((await inspectBot(host, bot)).issues.some(item => item.code === 'session-missing'))
  header = { id: bot.mainSessionId, cwd: '/wrong' }
  archived = [bot.mainSessionId]
  workspace = undefined
  const codes = (await inspectBot(host, bot)).issues.map(item => item.code)
  assert.deepEqual(codes.sort(), ['session-archived', 'session-mismatch', 'workspace-missing'])
  await rename(ws, `${ws}.offline`)
  assert.ok((await inspectBot(host, bot)).issues.some(item => item.code === 'data-missing'))
  const controller = new AbortController(); controller.abort(new Error('cancel diagnostic'))
  await assert.rejects(inspectBot(host, bot, controller.signal), /cancel diagnostic/)
})

test('Issue #8 resolveBinding distinguishes workspace/session errors and recovers stale WorkspaceRegistry membership cache', async () => {
  const { resolveBinding } = await import('../plugin/binding.js')
  const ws = '/tmp/mbot-issue8-ws'
  const bot = { botId: 'bot-issue8', workspacePath: ws, workspaceId: 'ws-1', mainSessionId: 'session-issue8', binding: { state: 'ready' } }
  const makeHost = ({ workspace, otherByPath = null, archived = [], statImpl, resolveImpl, attachCalls = [] }) => {
    const services = {
      workspaceController: {},
      workspaceRegistry: {
        get: id => (workspace && id === bot.workspaceId ? workspace : undefined),
        resolveByPath: async path => (otherByPath && path === ws ? otherByPath : undefined),
        get archivedSessionIds() { return archived },
      },
      sessionController: { resolveAgent: resolveImpl },
      sessions: {},
      sessionPersistence: statImpl ? { stat: statImpl } : undefined,
      mbotRuntime: { attach: async (agent, opts) => { attachCalls.push({ agent, opts }) } },
    }
    return {
      closed: false,
      ctx: { get: key => services[key] },
      bot: () => bot,
      registry: () => ({ revision: 1 }),
    }
  }

  // 1. Missing workspace vs replaced workspaceId vs path mismatch give distinct errors.
  await assert.rejects(resolveBinding(makeHost({ workspace: undefined }), bot.botId), /workspace ws-1 is missing in DSH/u)
  await assert.rejects(resolveBinding(makeHost({ workspace: undefined, otherByPath: { id: 'ws-2', path: ws } }), bot.botId), /workspace ws-1 was replaced by ws-2/u)
  await assert.rejects(resolveBinding(makeHost({ workspace: { id: 'ws-1', path: '/other', sessionIds: [bot.mainSessionId] } }), bot.botId), /points to a different directory/u)

  // 2. Archived session reports archive error even if workspace.sessionIds omitted it.
  await assert.rejects(resolveBinding(makeHost({
    workspace: { id: 'ws-1', path: ws, sessionIds: [] },
    archived: [bot.mainSessionId],
  }), bot.botId), /Main Session is archived/u)

  // 3. Corrupt header frame during stat surfaces real storage error (not "workspace needs /mbot repair").
  await assert.rejects(resolveBinding(makeHost({
    workspace: { id: 'ws-1', path: ws, sessionIds: [] },
    statImpl: async () => { throw new Error('corrupt Zstandard session log: first frame is not exactly one header line') },
  }), bot.botId), /is unreadable \(corrupt Zstandard session log/u)

  // 4. Full-log SessionFormatError during resolveNativeAgent surfaces directly instead of misleading workspace error.
  await assert.rejects(resolveBinding(makeHost({
    workspace: { id: 'ws-1', path: ws, sessionIds: [] },
    statImpl: async () => ({ header: { id: bot.mainSessionId, cwd: ws, origin: 'user' } }),
    resolveImpl: async () => ({ error: new Error('SessionFormatError: compaction checkpoint has no matching compaction/start') }),
  }), bot.botId), /SessionFormatError: compaction checkpoint has no matching compaction\/start/u)

  // 5. Missing session in persistence reports session-missing clearly.
  await assert.rejects(resolveBinding(makeHost({
    workspace: { id: 'ws-1', path: ws, sessionIds: [] },
    statImpl: async () => undefined,
  }), bot.botId), /is missing from DSH storage/u)

  // 6. Stale WorkspaceRegistry startup cache (simulate DSH's 2-call attachSession quirk:
  //    call 1 prunes unindexed record.sessionIds, call 2 re-reads live header and restores membership).
  let attachStep = 0
  const staleWorkspace = {
    id: 'ws-1',
    path: ws,
    get sessionIds() { return attachStep >= 2 ? [bot.mainSessionId] : [] },
    async attachSession(id) { assert.equal(id, bot.mainSessionId); attachStep++ },
  }
  const runtimeAttachCalls = []
  const resolved = await resolveBinding(makeHost({
    workspace: staleWorkspace,
    statImpl: async () => ({ header: { id: bot.mainSessionId, cwd: ws, origin: 'user' } }),
    resolveImpl: async () => ({ agent: { id: bot.mainSessionId, session: { header: { id: bot.mainSessionId, cwd: ws, origin: 'user' } } } }),
    attachCalls: runtimeAttachCalls,
  }), bot.botId)
  assert.equal(resolved.mainSessionId, bot.mainSessionId)
  assert.equal(attachStep, 2, 'resolveBinding must handle DSH 2-call stale-cache attachSession recovery')
  assert.equal(runtimeAttachCalls.length, 1)
})

test('frozen version-generated repositories survive current read conversation Dreaming and interrupted recovery', async t => {
  const fixtures = join(plugin.packageRoot, 'tests/fixtures/historical-repos')
  const manifest = JSON.parse(await readFile(join(fixtures, 'manifest.json'), 'utf8'))
  const hash = bytes => createHash('sha256').update(bytes).digest('hex')
  const model = join(plugin.packageRoot, 'tests/historical-model.mjs')
  assert.equal(hash(await readFile(model)), manifest.modelHash)
  assert.deepEqual(manifest.repositories.map(item => item.label), ['0.1.0', '0.2.0-rc.1', 'dev'])
  for (const item of manifest.repositories) await t.test(item.label, async t => {
    const { ctx, owner } = await app(t)
    const bundle = join(fixtures, item.bundle), bytes = await readFile(bundle)
    assert.equal(hash(bytes), item.bundleHash)
    execFileSync('git', ['bundle', 'verify', bundle], { cwd: plugin.packageRoot, stdio: 'pipe' })
    const ws = join(root, `historical-${item.label}-${++seq}`)
    execFileSync('git', ['clone', bundle, ws], { stdio: 'pipe' })
    assert.equal(git(ws, 'rev-parse', 'HEAD'), item.head)
    assert.deepEqual(git(ws, 'rev-list', '--reverse', 'HEAD').split('\n'), item.commits)
    assert.ok(item.commands.some(call => call.program === 'mbot' && call.args[0] === 'run'))
    assert.ok(item.commands.some(call => call.program === 'mbot' && call.args[0] === 'dream'))
    assert.ok(item.commands.every(call => call.exitCode === 0))
    for (const [path, expected] of Object.entries(item.preserved)) assert.equal(hash(await readFile(join(ws, path))), expected)
    if (item.domain) {
      const view = readDomainView(ws, item.domain.publication, item.domain.scope, item.domain.role)
      assert.equal(view.documents.length, 4)
      assert.ok(view.documents.every(document => document.path.startsWith('memory/')))
      assert.ok(!JSON.stringify(view).includes('Historical user-authored customization'))
      assert.throws(() => readDomainView(ws, item.domain.publication, { ...item.domain.scope,
        botId: 'bot-20000000-0000-4000-8000-000000000001' }, item.domain.role))
    }
    const memory = await readFile(join(ws, 'MEMORY.md'), 'utf8')
    await configEditor(ctx, owner, ws)
    const bot = await ctx.mbot.importBot(ws, { name: `Historical ${item.label}`, defaultRole: 'researcher' })
    const env = { PATH: process.env.PATH, HOME: process.env.HOME, LANG: 'C.UTF-8',
      DSH_HOME: join(root, `historical-dsh-${seq}`), XDG_CONFIG_HOME: join(root, `historical-config-${seq}`),
      XDG_STATE_HOME: join(root, `historical-state-${seq}`), MBOT_DSH: model,
      GIT_AUTHOR_NAME: 'historical upgrade', GIT_COMMITTER_NAME: 'historical upgrade',
      GIT_AUTHOR_EMAIL: 'historical@example.invalid', GIT_COMMITTER_EMAIL: 'historical@example.invalid' }
    const cli = (program, ...args) => execFileSync(join(plugin.packageRoot, 'bin', program), ['-C', ws, ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    assert.match(cli('botctl', 'boot', 'researcher'), /Historical user-authored customization/u)
    cli('botctl', 'lint')
    cli('mbot', 'run', 'chief', 'Current conversation on frozen historical data')
    assert.match(git(ws, 'log', '-1', '--format=%s'), /^run\(chief\):/u)
    const archived = JSON.parse(cli('mbot', 'maintain', 'archive-transcripts', '--before-month', '9999-12'))
    assert.ok(archived.movedDays.length > 0)
    assert.equal(JSON.parse(cli('mbot', 'maintain', 'gc')).ok, true)
    cli('mbot', 'dream')
    assert.match(git(ws, 'log', '-1', '--format=%s'), /^dream:/u)
    assert.ok((await readFile(join(ws, 'MEMORY.md'), 'utf8')).startsWith(memory))
    const base = git(ws, 'rev-parse', 'HEAD')
    const lease = await ctx.mbot.beginTurn({ botId: bot.botId, sessionId: `historical-recovery-${seq}`, turn: 1, request: 'Interrupted historical upgrade' })
    assert.equal((await lease.execute('botctl', ['board', 'add', 'Recovered historical upgrade task', '--owner', 'researcher'])).exitCode, 0)
    lease.child.stdin.end()
    await lease.child.done
    const recovered = await recoverDataAfterExitedScan(ctx, { botId: bot.botId })
    assert.equal(recovered.needed, true)
    assert.equal(git(ws, 'rev-list', '--count', `${base}..HEAD`), '1')
    assert.match(await readFile(join(ws, 'BOARD.md'), 'utf8'), /Recovered historical upgrade task/u)
    assert.equal((await recoverDataAfterExitedScan(ctx, { botId: bot.botId })).needed, false)
    assert.equal(git(ws, 'rev-list', '--count', `${base}..HEAD`), '1')
    await access(join(ws, '.mbot/PAUSED'))
    for (const [path, expected] of Object.entries(item.preserved)) assert.equal(hash(await readFile(join(ws, path))), expected)
    assert.equal(git(ws, 'status', '--porcelain'), '')
    assert.equal(hash(await readFile(bundle)), item.bundleHash)
  })
})

test('0.1 data repo import preserves custom roles/protocols and data-subprocesses recovery works without native Session', async t => {
  const { buildGolden01Repo } = await import('./fixtures/core-compat/golden-repo.js')
  const { ctx, owner } = await app(t)
  const goldenWs = join(root, `golden-01-import-${++seq}`)
  await mkdir(goldenWs, { recursive: true })
  buildGolden01Repo(goldenWs, {
    ...process.env,
    GIT_AUTHOR_NAME: 'golden import', GIT_AUTHOR_EMAIL: 'golden@example.invalid',
    GIT_COMMITTER_NAME: 'golden import', GIT_COMMITTER_EMAIL: 'golden@example.invalid',
  })
  const origAgents = await readFile(join(goldenWs, 'AGENTS.md'), 'utf8')
  const origResearcher = await readFile(join(goldenWs, 'bots/researcher/SOUL.md'), 'utf8')
  await configEditor(ctx, owner, goldenWs)
  const bot = await ctx.mbot.importBot(goldenWs, { name: 'Legacy 0.1 Bot', defaultRole: 'researcher' })
  assert.equal(bot.defaultRole, 'researcher')
  assert.equal(bot.mainSessionId, null)
  assert.equal(await readFile(join(goldenWs, 'AGENTS.md'), 'utf8'), origAgents)
  assert.equal(await readFile(join(goldenWs, 'bots/researcher/SOUL.md'), 'utf8'), origResearcher)
  // Run a data-subprocesses turn and recover it after interruption with zero native Session present.
  const lease = await ctx.mbot.beginTurn({ botId: bot.botId, sessionId: 'missing-native-session', turn: 1, request: 'decoupled recovery' })
  assert.equal((await lease.execute('botctl', ['board', 'add', 'decoupled recovery task', '--owner', 'researcher'])).exitCode, 0)
  lease.child.stdin.end()
  await lease.child.done
  const recovered = await recoverDataAfterExitedScan(ctx, { botId: bot.botId })
  assert.equal(recovered.kind, 'recovered')
  assert.equal(recovered.needed, true)
  assert.match(await readFile(join(goldenWs, 'BOARD.md'), 'utf8'), /decoupled recovery task/u)
  assert.equal(await readFile(join(goldenWs, 'AGENTS.md'), 'utf8'), origAgents)
  assert.equal(await readFile(join(goldenWs, 'bots/researcher/SOUL.md'), 'utf8'), origResearcher)
})

test('init revision fence retains initialized data when another client changes the registry before save', async t => {
  const { ctx, ws, owner } = await app(t)
  const editor = await configEditor(ctx, owner, ws)
  const original = ctx.mbot.execute.bind(ctx.mbot)
  ctx.mbot.execute = async (...args) => {
    const result = await original(...args)
    await editor.edit(current => ({ ...current, registry: { ...ctx.mbot.registry(), revision: 1 } }))
    return result
  }
  const directory = join(root, 'panel concurrent initialization')
  const result = await ctx.mbot.initialize(directory, { revision: 0 })
  assert.equal(result.exitCode, 1)
  assert.match(result.stderr, /registry changed/)
  assert.equal(ctx.mbot.registry().bots.length, 0)
  assert.equal(ctx.mbot.workspace(), ws)
  assert.equal(git(directory, 'log', '-1', '--format=%s'), 'human: init')
})

function runBotctlAsync(botctl, args, env, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(botctl, args, { env, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.once('error', reject)
    child.once('exit', status => resolve({ status, stdout, stderr }))
    if (input !== undefined) child.stdin.end(input)
    else child.stdin.end()
  })
}

test('HostWriteProxy forwards in-turn bin/botctl CLI with idempotent retries, offline locking, and two-Host contention', async t => {
  const first = await app(t)
  await configEditor(first.ctx, first.owner, first.ws)
  const bot = await first.ctx.mbot.importBot(first.ws)
  const second = await app(t)
  await configEditor(second.ctx, second.owner, first.ws)
  const secondBot = await second.ctx.mbot.importBot(first.ws)
  const base = git(first.ws, 'rev-parse', 'HEAD')
  const lease = await first.ctx.mbot.beginTurn({ botId: bot.botId, sessionId: 'proxy-cli-session', turn: 1, request: 'proxy cli writes' })
  const shellEnv = lease.shellEnvironment()
  assert.ok(shellEnv.DSH_MBOT_PROXY_SOCK)
  assert.ok(shellEnv.DSH_MBOT_HOST_GEN)
  const botctl = shellEnv.DSH_MBOT_BOTCTL

  const cleanEnv = { ...process.env }
  for (const key of ['MBOT_WS', 'MBOT_RUN_ID', 'MBOT_PERMIT_TOKEN', 'DSH_MBOT_WS', 'DSH_MBOT_RUN_ID', 'DSH_MBOT_PERMIT_TOKEN', 'DSH_MBOT_PROXY_SOCK', 'DSH_MBOT_HOST_GEN']) {
    delete cleanEnv[key]
  }
  const runCli = (args, extraEnv = {}, input) => runBotctlAsync(botctl, args, { ...cleanEnv, ...extraEnv }, input)

  // 1. Idempotent retry via DSH_MBOT_REQUEST_ID returns exact same task ID without duplicate row.
  const firstAdd = await runCli(['board', 'add', 'proxy cli task', '--owner', 'coder'], { ...shellEnv, DSH_MBOT_REQUEST_ID: 'cli-retry-1' })
  assert.equal(firstAdd.status, 0, firstAdd.stderr)
  assert.equal(firstAdd.stdout, '001\n')
  const retryAdd = await runCli(['board', 'add', 'proxy cli task', '--owner', 'coder'], { ...shellEnv, DSH_MBOT_REQUEST_ID: 'cli-retry-1' })
  assert.equal(retryAdd.status, 0, retryAdd.stderr)
  assert.equal(retryAdd.stdout, '001\n')
  const conflictAdd = await runCli(['board', 'add', 'conflicting title', '--owner', 'coder'], { ...shellEnv, DSH_MBOT_REQUEST_ID: 'cli-retry-1' })
  assert.equal(conflictAdd.status, 1)
  assert.match(conflictAdd.stderr, /Idempotency key reused/u)

  // 2. Stdin task result & remember forward cleanly through proxy.
  const taskRes = await runCli(['task', 'result', '001'], shellEnv, 'proxy cli result\n')
  assert.equal(taskRes.status, 0, taskRes.stderr)
  const remRes = await runCli(['remember', 'proxy cli fact'], shellEnv)
  assert.equal(remRes.status, 0, remRes.stderr)
  assert.match(remRes.stdout, /^Remembered in inbox\//u)

  // 3. Offline human CLI mutation is blocked while read works; second Host waits until first finishes.
  const offlineWrite = await runCli(['-C', first.ws, 'board', 'add', 'offline blocked'])
  assert.equal(offlineWrite.status, 1)
  assert.match(offlineWrite.stderr, /a run is active/u)
  const offlineRead = await runCli(['-C', first.ws, 'board', 'show'])
  assert.equal(offlineRead.status, 0, offlineRead.stderr)
  assert.match(offlineRead.stdout, /proxy cli task/u)

  const abort = new AbortController()
  const waiting = second.ctx.mbot.beginTurn({ botId: secondBot.botId, sessionId: 'second-host-wait', turn: 1, request: 'wait', signal: abort.signal })
  await delay(80)
  abort.abort(new Error('cancel waiting host'))
  await assert.rejects(waiting)

  // 4. Turn commits all proxy CLI writes in a single audited commit.
  const finished = await lease.finish({ reason: { kind: 'completed' }, text: 'proxy cli done' })
  assert.equal(finished.success, true)
  assert.equal(git(first.ws, 'rev-list', '--count', `${base}..HEAD`), '1')
  assert.match(await readFile(join(first.ws, 'tasks/001.md'), 'utf8'), /proxy cli result/u)
  assert.match(git(first.ws, 'show', 'HEAD:BOARD.md'), /001 \| todo \| coder \| proxy cli task/u)
})

test('HostWriteProxy enforces delegated Worker scope, drains on finish revoke, and rejects stale/restarted Hosts', async t => {
  const { ws, tasks, lease, base, finish } = await actorTurn(t)
  const shellEnv = lease.shellEnvironment()
  const botctl = shellEnv.DSH_MBOT_BOTCTL

  // 1. Delegated Worker CLI shares proxy socket with scoped token.
  const actor = await lease.delegate({ sessionId: 'actor-proxy-cli', role: 'coder', taskId: tasks[0] })
  const actorEnv = actor.shellEnvironment()
  assert.equal(actorEnv.DSH_MBOT_PROXY_SOCK, shellEnv.DSH_MBOT_PROXY_SOCK)
  assert.equal(actorEnv.DSH_MBOT_HOST_GEN, shellEnv.DSH_MBOT_HOST_GEN)
  const actorRemember = await runBotctlAsync(botctl, ['remember', 'actor proxy fact'], { ...process.env, ...actorEnv })
  assert.equal(actorRemember.status, 0, actorRemember.stderr)
  const actorForbidden = await runBotctlAsync(botctl, ['board', 'add', 'out of scope'], { ...process.env, ...actorEnv })
  assert.equal(actorForbidden.status, 1)
  assert.match(actorForbidden.stderr, /outside the delegated role\/task scope/u)
  await actor.close()

  // 2. Hold .mbot/botctl.lock to test revoke-immediate-reject + in-flight drain on finish().
  const blocker = spawn('flock', [join(ws, '.mbot/botctl.lock'), 'sh', '-c', 'printf ready; cat'], { stdio: 'pipe' })
  t.after(() => blocker.kill('SIGKILL'))
  await new Promise(resolve => blocker.stdout.once('data', resolve))

  const inFlight = runBotctlAsync(botctl, ['board', 'add', 'drained proxy task', '--owner', 'coder'], { ...process.env, ...shellEnv })
  await delay(100)

  // Start finish() while inFlight is accepted and blocked on botctl.lock -> lease revokes immediately, finish waits for drain.
  let settled = false
  const finishing = finish().then(res => { settled = true; return res })
  await delay(50)
  assert.equal(settled, false)

  // New request using the revoked lease is rejected immediately without waiting on botctl.lock.
  const lateDuringDrain = await runBotctlAsync(botctl, ['board', 'add', 'rejected during drain'], { ...process.env, ...shellEnv, DSH_MBOT_REQUEST_ID: 'late-during-drain' })
  assert.equal(lateDuringDrain.status, 1)
  assert.match(lateDuringDrain.stderr, /revoked|unknown/u)

  // Release botctl.lock -> inFlight completes, drains, and lands in the single commit.
  blocker.stdin.end()
  const inFlightRes = await inFlight
  assert.equal(inFlightRes.status, 0, inFlightRes.stderr)
  assert.match(inFlightRes.stdout, /^004\n$/u)
  const finishRes = await finishing
  assert.equal(finishRes.success, true)
  assert.equal(git(ws, 'rev-list', '--count', `${base}..HEAD`), '1')
  assert.match(await readFile(join(ws, 'BOARD.md'), 'utf8'), /004 \| todo \| coder \| drained proxy task/u)

  // 3. After turn close and after Host restart (new HostWriteProxy generation), stale env cannot write or bypass.
  const afterClose = await runBotctlAsync(botctl, ['board', 'add', 'after close'], { ...process.env, ...shellEnv })
  assert.equal(afterClose.status, 1)

  const restarted = await app(t)
  await configEditor(restarted.ctx, restarted.owner, ws)
  await restarted.ctx.mbot.importBot(ws)
  const newSock = await restarted.ctx.mbot.ensureWriteProxy()
  const staleGenCall = await runBotctlAsync(botctl, ['board', 'add', 'stale host gen'], { ...process.env, ...shellEnv, DSH_MBOT_PROXY_SOCK: newSock })
  assert.equal(staleGenCall.status, 1)
  assert.match(staleGenCall.stderr, /generation mismatch/u)
  assert.equal(git(ws, 'status', '--porcelain'), '')
})

test('unsettled historical journal blocks fresh admission and version edits preserve the original recovery evidence', async t => {
  const { ctx, ws, owner } = await app(t)
  await configEditor(ctx, owner, ws)
  const bot = await ctx.mbot.importBot(ws)
  ;(await historicalJournalBridge(t)).install(ctx)
  const lease = await ctx.mbot.beginTurn({ botId: bot.botId, sessionId: 'frozen-journal', turn: 1, request: 'Keep original journal contract' })
  lease.child.stdin.end(); await lease.child.done
  const path = join(ws, '.mbot/runs/active-turn.json'), bytes = await readFile(path, 'utf8'), journal = JSON.parse(bytes)
  t.after(() => rm(journal.scratch, { recursive: true, force: true }))
  const saved = await readFile(join(journal.scratch, 'ledger.json'), 'utf8')
  const baseline = git(ws, 'rev-parse', 'HEAD'), status = git(ws, 'status', '--porcelain')
  for (const version of [1, 2, 3, 4, 5, 6, 7]) {
    const altered = version === 2 ? bytes : JSON.stringify({ ...journal, schemaVersion: version })
    await writeFile(path, altered)
    await assert.rejects(ctx.mbot.beginTurn({ botId: bot.botId, sessionId: 'new-journal', turn: 2, request: 'Cannot upgrade an unsettled journal' }), /active|recovery|busy/u)
    assert.equal(await readFile(path, 'utf8'), altered)
    assert.equal(await readFile(join(journal.scratch, 'ledger.json'), 'utf8'), saved)
    if (version === 1) {
      await assert.rejects(recoverDataAfterExitedScan(ctx, bot.botId, ws), /does not match|journal proof/u)
      assert.equal(await readFile(path, 'utf8'), altered)
    }
    assert.equal(git(ws, 'rev-parse', 'HEAD'), baseline)
    assert.equal(git(ws, 'status', '--porcelain'), status)
  }
  await writeFile(path, bytes)
  const recovered = await recoverDataAfterExitedScan(ctx, bot.botId, ws)
  assert.equal(recovered.needed, true)
  const head = git(ws, 'rev-parse', 'HEAD')
  assert.equal((await recoverDataAfterExitedScan(ctx, bot.botId, ws)).needed, false)
  assert.equal(git(ws, 'rev-parse', 'HEAD'), head)
})

test('model configuration projects multiple native providers and credential references without resolving secrets', async t => {
  const { modelConfiguration } = await import('../plugin/configuration.js')
  const { default: Llm, LlmAdapter } = await import('@deepseek-ai/dsh-llm')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(Llm)
  class Catalog extends LlmAdapter {
    listModels(provider) { return [{ provider, id: 'first', name: 'First' }, { provider, id: 'second', name: 'Second' }] }
  }
  ctx.llm.registerAdapter(['catalog-a', 'catalog-b'], new Catalog())
  ctx.llm.registerConfigurableProviders([
    { provider: 'catalog-a', displayName: 'A', settingsNs: 'native-a', settingsPath: [] },
    { provider: 'catalog-b', displayName: 'B', settingsNs: 'native-b', settingsPath: ['providers', 'b'], nativeAuth: { env: ['B_FALLBACK_KEY'], oauth: false } },
  ])
  const described = []
  const services = { llm: ctx.llm, settings: { describe(options) {
    assert.deepEqual(options, { redactSecrets: true })
    return [{ ns: 'native-a', value: { apiKeyEnv: 'A_API_KEY', models: { second: { apiKeyEnv: 'A_SECOND_KEY' } }, secret: 'PRIVATE_MODEL_CONFIG_CANARY' } },
      { ns: 'native-b', value: { apiKeyEnv: 'OUTSIDE_SCOPE_KEY', providers: { b: { apiKeyEnv: 'B_API_KEY' } } } }]
  } }, credentials: { async describe(ref) { described.push(ref); return { configured: ref !== 'B_FALLBACK_KEY', source: 'file', writable: true, masked: 'PROVIDER_PREVIEW_NOT_EXPOSED' } },
    resolve() { throw new Error('Must never resolve credentials for the management view') } } }
  const view = await modelConfiguration({ ctx: { get: name => services[name] } })
  assert.equal(view.providers.length, 2)
  assert.deepEqual(described, ['A_API_KEY', 'A_SECOND_KEY', 'B_API_KEY', 'B_FALLBACK_KEY'])
  assert.equal(view.providers[0].models.length, 2)
  assert.equal(view.providers[0].credentialRefs[0].masked, '[REDACTED]')
  assert.ok(!JSON.stringify(view).includes('PRIVATE_MODEL_CONFIG_CANARY'))
  assert.ok(!JSON.stringify(view).includes('PROVIDER_PREVIEW_NOT_EXPOSED'))
  assert.ok(!JSON.stringify(view).includes('OUTSIDE_SCOPE_KEY'))
})

test('Runtime configuration fences the exact Loader instance and inherited values inside ConfigEditor', async () => {
  const { runtimeConfiguration, updateRuntimeConfiguration } = await import('../plugin/configuration.js')
  const entry = { id: 'runtime-entry', options: { id: 'mbot-runtime', name: 'dsh-mbot/runtime', config: { preserve: 'original' } },
    fiber: { uid: 1, state: 2, effectiveConfig: { workers: true, compactMaxBytes: 262144 } } }
  let inherited = {}, writes = 0, verified = 0
  const editor = { configuration: () => [{ entry, inherited }], entries: () => [entry], async edit(target, change) {
    assert.equal(target, entry)
    const next = change(structuredClone(entry.options.config), structuredClone(inherited))
    writes++; entry.options.config = next
    entry.fiber = { uid: entry.fiber.uid + 1, state: 2, effectiveConfig: next }
  } }
  const ctx = { get: name => name === 'configEditor' ? editor : undefined }
  const initial = runtimeConfiguration(ctx)
  const updates = { workers: false, compactMaxBytes: 131072 }
  const saved = await updateRuntimeConfiguration(ctx, updates, initial.version, () => { verified++ })
  assert.equal(verified, 1); assert.equal(writes, 1)
  assert.equal(entry.options.config.preserve, 'original')
  assert.deepEqual({ ...saved, version: undefined }, { version: undefined, ...updates })
  await assert.rejects(updateRuntimeConfiguration(ctx, { workers: true, compactMaxBytes: 196608 }, initial.version, () => {}), /RUNTIME_CONFLICT/u)
  assert.equal(writes, 1)
  inherited = { workers: true }
  await assert.rejects(updateRuntimeConfiguration(ctx, updates, saved.version, () => {}), /RUNTIME_CONFLICT/u)
  assert.equal(writes, 1)
  const refreshed = runtimeConfiguration(ctx)
  entry.fiber.uid++
  await assert.rejects(updateRuntimeConfiguration(ctx, updates, refreshed.version, () => {}), /RUNTIME_CONFLICT/u)
  assert.equal(writes, 1)
  entry.options.name = 'unrelated/runtime'
  assert.equal(runtimeConfiguration(ctx), null)
  await assert.rejects(updateRuntimeConfiguration(ctx, updates, refreshed.version, () => {}), /unavailable/u)
})

test('browser and Host management codecs accept the same CAS requests and reject unfenced writes', async () => {
  const { runInNewContext } = await import('node:vm')
  const { managementRequest } = await import('../plugin/management.js')
  const source = await readFile(new URL('../plugin/client.js', import.meta.url), 'utf8')
  const start = source.indexOf('  function managementRequest('), end = source.indexOf('  const managementDescriptors', start)
  const browser = runInNewContext(source.slice(start, end) + '\nmanagementRequest')
  const base = { revision: 3, botId: 'bot-aabb' }
  const requests = [
    { ...base, action: 'config-read' },
    { ...base, action: 'config', expectedVersion: `config-v1:${'a'.repeat(64)}`, updates: { MBOT_TIMEOUT: 240, MBOT_GRANTS: null } },
    { ...base, action: 'model', expectedVersion: `model-v1:${'b'.repeat(64)}`, selection: { provider: 'native', model: 'first' } },
    { action: 'runtime-read', revision: 3 },
    { action: 'runtime', revision: 3, expectedVersion: `runtime-v1:${'c'.repeat(64)}`, updates: { workers: false, compactMaxBytes: 131072 } },
  ]
  for (const request of requests) assert.equal(JSON.stringify(browser(request)), JSON.stringify(managementRequest(request)))
  for (const request of [{ ...base, action: 'config', updates: { MBOT_TIMEOUT: 240 } },
    { ...requests[1], configVersion: requests[1].expectedVersion },
    { ...requests[1], updates: { UNKNOWN_FIELD: 240 } },
    { ...requests[1], updates: { MBOT_TIMEOUT: true } },
    { ...requests[2], selection: { ...requests[2].selection, apiKey: 'forbidden' } },
    { ...requests[4], botId: 'bot-aabb' },
    { ...requests[4], expectedVersion: requests[1].expectedVersion },
    { ...requests[4], updates: { workers: 'false', compactMaxBytes: 131072 } },
    { ...requests[4], updates: { workers: true, compactMaxBytes: 0 } },
    { ...requests[4], updates: { workers: true, compactMaxBytes: 131072, command: 'forbidden' } },
    { ...requests[1], expectedVersion: 'config-v0:old' }, { ...requests[1], workspace: '/untrusted' }]) {
    assert.throws(() => managementRequest(request), /Invalid/u)
    assert.throws(() => browser(request), /Invalid/u)
  }
})


test('current durable proof cannot become historical by deleting markers or changing versions', async t => {
  const { ctx, ws, owner } = await app(t)
  await configEditor(ctx, owner, ws)
  const bot = await ctx.mbot.importBot(ws)
  const lease = await ctx.mbot.beginTurn({ botId: bot.botId, sessionId: 'current-contract', turn: 1, request: 'Retain the durable input proof' })
  lease.child.stdin.end(); await lease.child.done
  const path = join(ws, '.mbot/runs/active-turn.json'), bytes = await readFile(path, 'utf8'), journal = JSON.parse(bytes)
  t.after(() => rm(journal.scratch, { recursive: true, force: true }))
  const originalLedger = await readFile(join(journal.scratch, 'ledger.json'), 'utf8'), head = git(ws, 'rev-parse', 'HEAD')
  const stripped = { ...journal, schemaVersion: 2 }
  delete stripped.format; delete stripped.journalContract; delete stripped.journalProof
  for (const altered of [{ ...journal, schemaVersion: 3 }, { ...journal, journalProof: undefined }, stripped]) {
    await writeFile(path, JSON.stringify(altered))
    await assert.rejects(recoverDataAfterExitedScan(ctx, bot.botId, ws), /journal|contract|snapshot|proof/u)
    assert.equal(await readFile(path, 'utf8'), JSON.stringify(altered))
    assert.equal(await readFile(join(journal.scratch, 'ledger.json'), 'utf8'), originalLedger)
    assert.equal(git(ws, 'rev-parse', 'HEAD'), head)
  }
  await writeFile(path, bytes)
  assert.equal((await recoverDataAfterExitedScan(ctx, bot.botId, ws)).needed, true)
  const settled = git(ws, 'rev-parse', 'HEAD')
  assert.equal((await recoverDataAfterExitedScan(ctx, bot.botId, ws)).needed, false)
  assert.equal(git(ws, 'rev-parse', 'HEAD'), settled)
})

test('/mbot dream surfaces MISSING_CREDENTIAL diagnostics directly in command error output', async t => {
  const { ctx, ws } = await app(t)
  const mockDsh = join(root, `mock-dsh-missing-cred-${++seq}`)
  const event = JSON.stringify({
    type: 'final',
    sessionId: 's-cmd',
    reason: {
      kind: 'error',
      error: {
        message: 'llm-deepseek: no API key for provider route "deepseek-official"',
        code: 'MISSING_CREDENTIAL',
      },
    },
    text: '',
  })
  await writeFile(mockDsh, `#!/usr/bin/env bash
set -euo pipefail
cat >/dev/null
printf '%s\\n' '${event}'
exit 1
`, { mode: 0o755 })
  const prevDsh = process.env.MBOT_DSH
  process.env.MBOT_DSH = mockDsh
  t.after(() => {
    if (prevDsh === undefined) delete process.env.MBOT_DSH
    else process.env.MBOT_DSH = prevDsh
  })
  const execution = await ctx.commands.execute({ session: createSession('headless-dream-error') }, '/mbot dream', [], new AbortController().signal)
  assert.equal(execution.result.kind, 'error')
  assert.match(execution.result.text, /Error \(MISSING_CREDENTIAL\): llm-deepseek: no API key for provider route "deepseek-official"/u)
  assert.match(execution.result.text, /dream .*: success=0; record=/u)
  assert.equal(git(ws, 'status', '--porcelain'), '')
})
