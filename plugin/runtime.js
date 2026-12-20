import { repositoryRequest, runRepositoryControl } from '../core/maintenance/control.js'
import { acquireRecoveryWorkerWriter, readColdSessionHeader, resolveNativeAgent } from './dsh-adapter/sessions.js'
import { readAgentInboxCounts, restoreAgentClaims, maintainedHostPrimitives, pauseNativeAgents } from './dsh-adapter/agents.js'
import z from '@deepseek-ai/schemastery'
import { registerBotctl } from './tools.js'
import { WorkerManager, WorkerSession } from './workers.js'
import { Service } from '@deepseek-ai/cordis'
import * as nativeBash from '@deepseek-ai/dsh-tool-bash'
import { workerRecoveryPrefix } from './worker-recovery-proof.js'
import { redact } from './redact.js'
import { recoverRuntime, repairNativeReceipt } from './runtime-recovery.js'
import { runtimeCells as cells } from './runtime-cells.js'
import { restoreContext } from './context-checkpoint.js'
import { ensureNativeCompaction } from './compaction-backend.js'
import { foregroundTools, installGates, createGateCell } from './gate-driver.js'
import { ConversationSession, runtimeRecordType, validReceipt } from './conversation-session.js'
import { nextStepSource } from './messages.js'
import { BotCoordinator } from './bot-coordinator.js'
import { createOwnerMailbox, createConversationMailbox } from './mailbox-facade.js'
import { createReplyOutbox } from './outbox.js'
import { createPeerBridge } from './peer.js'
export { capturedReplyTarget, capturedReplyTransport } from './outbox-transport.js'
import { registerDomainBotctl } from './domain-tools.js'
import { runManualCompaction, recoverMaintenanceCompaction } from './compaction.js'
import { sleepBot, wakeBot, recoverSleepMaintenance, botOverview } from './sleep.js'
import { readMaintenanceJournal } from '../core/maintenance/journal.js'
import { runDomainDream, recoverDomainDream } from './domain-dream.js'
import { runDomainCompact, recoverDomainCompact } from './domain-compact.js'
import { botSessionIds, conversationForSession } from './conversations.js'
import { selectMainModel } from './configuration.js'
import { normalizeContextBudgetConfig, planSurfaceBudget } from '../core/conversation/surface-budget.js'
import { readDreamConsumedBeforeSeq, readDreamConsumedTurns, readTaskState } from '../core/conversation/task-state.js'

export const name = 'mbot-runtime'
export const inject = ['mbot', 'agents', 'sessions', 'sessionQuery', 'tools', 'systemPrompt', 'subprocess', 'llm']
const ContextBudgetConfig = z.object({
  mode: z.union(['off', 'shadow', 'active']).default('off').description('Budgeted main Session surface mode: off, shadow (measure only), or active.'),
  highTokens: z.number().step(1).min(100).max(4000000).default(120000).description('High surface token watermark to trigger batch folding.'),
  lowTokens: z.number().step(1).min(50).max(4000000).default(80000).description('Target low surface token watermark after batch folding.'),
  highTurns: z.number().step(1).min(1).max(10000).default(36).description('High unfolded closed-turn watermark to trigger batch folding.'),
  lowTurns: z.number().step(1).min(0).max(10000).default(20).description('Target low unfolded closed-turn watermark after batch folding.'),
  keepRecentFullTurns: z.number().step(1).min(0).max(100).default(2).description('Number of recent closed turns kept full without folding.'),
  minSavedTokens: z.number().step(1).min(0).max(4000000).default(4000).description('Minimum tokens saved required to apply a batch fold.'),
  minBatchTokens: z.number().step(1).min(0).max(4000000).description('Optional minimum tokens saved before folding a floor-limited session; omit to default to highTokens - lowTokens.'),
  missHitRatio: z.number().step(1).min(1).max(1000).default(50).description('Cache miss/hit cost ratio for payback estimation.'),
  maxPaybackTurns: z.number().min(0).max(1000).default(8).description('Maximum estimated cache payback turns allowed to apply a fold in active mode (0 disables).'),
  maxSpillToolResultChars: z.number().step(1).min(0).max(4000000).default(0).description('Optional cross-turn threshold to spill oversized historical tool results to private artifacts (0 disables).'),
})
export const Config = z.object({ workers: z.boolean().default(true).description('Allow Chief Sessions to delegate task data operations to fresh Workers.'),
  compactMaxBytes: z.number().step(1).min(4096).max(4194304).default(262144).description('Maximum UTF-8 source bytes in a managed compaction request.'),
  contextBudget: ContextBudgetConfig.default(undefined).description('Optional opt-in budgeted surface policy for owner-private main Sessions.') })
export { runtimeRecordType }

/** Agent-scoped transaction owner. Native DSH remains the conversation driver. */
export class MBotRuntime extends Service {
  static inject = inject
  static Config = Config

  constructor(ctx, config = {}) {
    super(ctx, 'mbotRuntime')
    this.configSources = Object.freeze({ workers: config.workers === undefined ? 'default' : 'cordis',
      compactMaxBytes: config.compactMaxBytes === undefined ? 'default' : 'cordis',
      contextBudget: config.contextBudget === undefined ? 'default' : 'cordis' })
    this.workersEnabled = config.workers !== false
    this.compactMaxBytes = config.compactMaxBytes ?? 262144
    this.contextBudget = normalizeContextBudgetConfig(config.contextBudget)
    this.states = new Map()
    this.foreground = new Set(foregroundTools)
    this.foregroundOwners = new Map()
    this.attachments = new Map()
    this.recoveries = new Map()
    this.removals = new Set()
    this.coordinator = new BotCoordinator(this)
    this.closed = false
    this.ready = false
    ctx.inject(['subagents'], child => {
      const manager = new WorkerManager(this, child)
      this.workerManager = manager
      child.effect(() => async () => { await manager.close(); if (this.workerManager === manager) this.workerManager = undefined })
    })
    ctx.on('agent/created', async ({ agent }) => {
      const member = this.workerManager?.members.get(agent.id)
      if (member) { await this.attachWorker(agent, member); return }
      if (agent.session.header.origin === 'subagent') {
        const registry = ctx.mbot.registry()
        const parent = agent.session.header.parentSession
        if (registry.bots.some(bot => botSessionIds(registry, bot).includes(parent))
          || registry.retiredBots.some(entry => entry.sessionIds.includes(parent))
          || this.managed(ctx.agents.get(parent))) throw new Error('Old or unbound managed Worker cannot resume its data assignment')
      }
      const retired = ctx.mbot.registry().retiredBots.find(entry => entry.sessionIds.includes(agent.id))
      if (retired) { await this.attachRetired(agent, retired); return }
      const registry = ctx.mbot.registry()
      const bot = registry.bots.find(bot => botSessionIds(registry, bot).includes(agent.id))
      if (bot) await this.attach(agent, { botId: bot.botId })
    })
    ctx.on('agent/disposed', ({ agent }) => {
      const state = this.states.get(agent)
      void state?.close().then(() => {
        if (this.states.get(agent) === state) {
          this.states.delete(agent)
          this.coordinator.unregisterConversation(state.botId, agent.id)
        }
      }).catch(error => { state.error ??= error })
    })
    ctx.inject(['shellEnv'], child => {
      child.shellEnv.register({ name: 'mbot-turn', variables: {
        DSH_MBOT_WS: { description: 'Managed Bot data directory.' },
        DSH_MBOT_RUN_ID: { description: 'Managed Bot turn identity.' },
        DSH_MBOT_PERMIT_TOKEN: { description: 'Private data transaction permission; never include in output.' },
        DSH_MBOT_BOTCTL: { description: 'Bundled botctl executable for managed shell calls.' },
        DSH_MBOT_PROXY_SOCK: { description: 'Host write-proxy Unix socket for managed shell calls.' },
        DSH_MBOT_HOST_GEN: { description: 'Host generation identity bound to the active write proxy.' },
      }, resolve: exec => this.states.get(exec.agent)?.current?.lease?.shellEnvironment() ?? {} })
    })
    ctx.effect(() => () => this.close())
  }

  close() {
    if (this.shutdown) return this.shutdown
    this.closed = true
    for (const controller of this.repositoryControllers ?? []) controller.abort(new Error('MBot Runtime disposed during repository maintenance'))
    for (const controller of this.domainDreamControllers ?? []) controller.abort(new Error('MBot Runtime disposed during domain maintenance'))
    for (const controller of this.domainCompactControllers ?? []) controller.abort(new Error('MBot Runtime disposed during domain maintenance'))
    const states = [...this.states.values()]
    const completion = Promise.withResolvers()
    this.shutdown = completion.promise
    for (const state of states) {
      const cell = cells.get(state.agent)
      if (cell?.state === state) cell.quiescence = this.shutdown
    }
    void (async () => {
      await this.coordinator.drainAll()
      await Promise.allSettled([...this.recoveries.values()].map(item => item.promise))
      await Promise.allSettled([...this.attachments.values()].map(item => item.promise))
      // External sends are real Host work. Shutdown cannot turn a cancelled
      // observer into evidence that an accepted adapter call has drained.
      await Promise.allSettled([...(this.outboxOperations ?? [])])
      // A rejected writer drain cannot become a successful handoff.
      const draining = new Set([...states, ...this.states.values()])
      for (const state of draining) {
        const cell = cells.get(state.agent)
        if (cell?.state === state) cell.quiescence = this.shutdown
      }
      await Promise.all([...draining].map(state => state.close()))
      for (const state of draining) {
        const cell = cells.get(state.agent)
        if (cell?.state !== state) continue
        if (this.ready || !cell.handoff) cell.handoff = { botId: state.botId, lastReceipt: state.lastReceipt,
          error: state.error, failedAuditRunId: state.failedAuditRunId, failedAuditRecord: state.failedAuditRecord }
        cell.state = undefined
      }
      this.states.clear()
    })().then(completion.resolve, completion.reject)
    return this.shutdown
  }

  async [Service.init]() {
    try {
      for (const agent of this.ctx.agents.list()) {
        const prior = cells.get(agent)
        if (prior?.state && this.states.get(agent) !== prior.state && !prior.state.runtime.closed) throw new Error('Managed Session already has a Runtime owner')
        if (prior?.quiescence) await prior.quiescence
        const retired = this.ctx.mbot.registry().retiredBots.find(entry => entry.sessionIds.includes(agent.id))
        if (retired) {
          if (agent.status !== 'idle') {
            agent.cancel({ kind: 'hook', reason: 'Retiring removed MBot Session' }, { keepInbox: true })
            await agent.whenIdle()
          }
          await this.attachRetired(agent, retired)
          continue
        }
        const registry = this.ctx.mbot.registry()
        const bot = registry.bots.find(bot => botSessionIds(registry, bot).includes(agent.id))
        if (!bot) continue
        if (agent.status !== 'idle') {
          agent.cancel({ kind: 'hook', reason: 'Preparing managed MBot Session' }, { keepInbox: true })
          await agent.whenIdle()
        }
        await this.attach(agent, { botId: bot.botId })
      }
      if (this.closed) throw new Error('MBot Runtime closed during initialization')
      this.ready = true
      for (const agent of this.states.keys()) { const cell = cells.get(agent); if (cell?.state && this.states.get(agent) === cell.state) cell.handoff = undefined }
    } catch (error) {
      await this.close()
      throw error
    }
  }

  attach(agent, { botId }) {
    if (this.attachments.has(agent)) {
      const existing = this.attachments.get(agent)
      return existing.botId === botId ? existing.promise : Promise.reject(new Error('Managed Session cannot be redirected to another Bot'))
    }
    const pending = this.attachNew(agent, botId)
    this.attachments.set(agent, { botId, promise: pending })
    void pending.finally(() => this.attachments.delete(agent)).catch(() => {})
    return pending
  }

  async attachNew(agent, botId) {
    if (this.closed) throw new Error('MBot Runtime is disposed')
    if (this.removals.has(botId)) throw new Error('Bot removal is in progress; its Session cannot activate')
    if (this.coordinator.maintenance.has(botId)) throw new Error('Bot maintenance is in progress; its Session cannot attach')
    if (this.ctx.mbot.registry().retiredBots.some(entry => entry.sessionIds.includes(agent.id)) || cells.get(agent)?.retired) throw new Error('Removed Bot Session cannot be redirected to another Bot')
    if (this.states.has(agent)) {
      if (this.states.get(agent).botId !== botId) throw new Error('Managed Session cannot be redirected to another Bot')
      return
    }
    const bot = this.ctx.mbot.bot({ botId })
    const conversation = conversationForSession(this.ctx.mbot.registry(), agent.id)
    if (conversation && conversation.botId !== botId) throw new Error('Conversation Session cannot be redirected to another Bot')
    if (!bot || agent.session.header.cwd !== bot.workspacePath) throw new Error('Managed Session must belong to the Bot data directory')
    if (agent.session.header.origin === 'subagent') throw new Error('Managed Worker routing is not yet connected')
    let cell = cells.get(agent)
    if (cell?.state && !cell.state.runtime.closed) throw new Error('Managed Session already has a Runtime owner')
    if (cell?.quiescence) await cell.quiescence
    if (agent.status !== 'idle') throw new Error('Attach MBot Runtime before Agent work starts')
    if (this.closed) throw new Error('MBot Runtime closed while waiting for prior writers')
    if (this.coordinator.maintenance.has(botId)) throw new Error('Bot maintenance is in progress; its Session cannot attach')
    if (!cell) {
      cell = createGateCell()
      cells.set(agent, cell)
    } else if (cell.state && !cell.state.runtime.closed) throw new Error('Managed Session already has a Runtime owner')
    if (cell.handoff && cell.handoff.botId !== botId) throw new Error('Managed Session handoff cannot redirect its Bot identity')
    const driver = installGates(agent, cell)
    const state = new ConversationSession(this, agent, botId, conversation ?? { conversationKey: 'main', visibility: 'owner-private' })
    cell.state = state
    this.states.set(agent, state)
    this.coordinator.registerConversation(botId, state.conversation.conversationKey, agent.id)
    try {
      if (!maintainedHostPrimitives(agent) && agent.session.snapshotEvents().some(event => event.type === 'mbot/host-control')) {
        throw new Error('Session requires its maintained Host primitive contract; preserve history and restore the matching Host')
      }
      if (conversation && maintainedHostPrimitives(agent)) agent.disableAgentInstructions()
      await state.initialize()
      // Restore persisted sleeping state across Host restart / Runtime reload.
      const maint = await readMaintenanceJournal(bot.workspacePath)
      if (maint?.record.kind === 'sleep') await pauseNativeAgents(this, [agent])
      if (maint?.record.kind === 'sleep' && maint.record.phase === 'sleeping') {
        this.coordinator.setSleeping(botId, maint.record)
      }
      if (cell.handoff) for (const key of ['lastReceipt', 'error', 'failedAuditRunId', 'failedAuditRecord']) state[key] = cell.handoff[key]
      if (!conversation && !cell.bashInstalled && this.ctx.tools.get('bash', agent)) {
        // The official foreground-only composition kills and joins commands
        // at timeout; a returned job receipt is not writer-quiescence proof.
        for (const name of ['shell', 'shellEnv', 'workingDirectory']) {
          if (!agent.ctx.get(name)) throw new Error(`Managed Bash requires ${name}`)
        }
        cell.bashFiber = await agent.ctx.plugin(nativeBash, { enableRunInBackground: false, promoteOnTimeout: false })
        cell.bashInstalled = true
      }
      await ensureNativeCompaction(agent, cell)
      if (!cell.compactCommandGate && agent.ctx.get('commands')) {
        // Route native `/compact` on managed main Sessions through MBot's
        // audited maintenance barrier/lock/journal lifecycle instead of raw compactNow.
        cell.compactCommandGate = agent.ctx.inject(['commands'], child => {
          child.commands.register({
            name: 'compact',
            description: 'Compact older conversation history through the MBot maintenance lifecycle.',
            handler: async invocation => {
              if (invocation.rawInput.trim().length > 0) return { kind: 'error', text: 'Usage: /compact (no arguments)' }
              try {
                if (conversationForSession(this.ctx.mbot.registry(), agent.id)) throw new Error('Reserved conversation commands require public domain maintenance admission')
                const res = await this.compact(agent, { signal: invocation.signal, sourceCommandId: invocation.commandId })
                if (!res.compacted) return { kind: 'success', text: 'No compactable history yet.' }
                return { kind: 'success', text: `Compacted ${res.shadowedCount} history items (~${res.shadowedTokenCount} tokens).`, sourceEventSeq: res.summarySeq }
              } catch (error) {
                return { kind: 'error', text: await redact(invocation.signal?.aborted ? 'Compaction cancelled.' : error.message ?? String(error), bot.workspacePath) }
              }
            },
          })
        })
      }
      if (this.closed) throw new Error('MBot Runtime disposed during attachment')
      const workerControls = state.profile.toolMode === 'owner-full' && this.workersEnabled && this.workerManager && this.ctx.mbot.bot({ botId: state.botId }).defaultRole === 'chief'
      if (state.profile.toolMode === 'domain-scoped') {
        // Refresh owned handlers after the previous Runtime has drained. The
        // restriction itself survives reload with the Agent-owned gate.
        await cell.controlTool?.dispose()
        cell.controlTool = agent.ctx.inject(['tools', 'mbot', 'sandboxPolicy'], child => registerDomainBotctl(child, state.domainScope))
        // Scope-local botctl stays visible; an empty inherited allowlist also
        // works in minimal Hosts without the global/private botctl plugin.
        cell.domainToolRestriction ??= agent.ctx.tools.restrict({ allow: [] })
      } else {
        if (workerControls && !cell.controlTool) cell.controlTool = agent.ctx.inject(['tools', 'mbot', 'sandboxPolicy'], child => registerBotctl(child, { workers: true }))
        if (!workerControls && cell.controlTool) { await cell.controlTool.dispose(); cell.controlTool = undefined }
      }
      cell.driver = driver
      state.initializing = false
      if (this.ready) cell.handoff = undefined
    } catch (error) {
      // Keep the gates closed while any event/message operations from this
      // failed attachment finish; a failed drain remains a failed handoff.
      await state.abortAttachment()
      this.states.delete(agent)
      this.coordinator.unregisterConversation(botId, agent.id)
      if (cell.state === state) cell.state = undefined
      throw error
    }
  }

  async attachWorker(agent, member) {
    if (member.done || member.state || !member.actor || agent.session.header.parentSession !== member.parent.agent.id || agent.session.header.origin !== 'subagent'
      || agent.session.header.delegationDepth !== 1 || agent.session.header.isSeeded === true) throw new Error('Worker publication does not match its reserved native identity')
    const cell = createGateCell()
    if (cells.has(agent)) throw new Error('Worker already has a gate owner')
    cells.set(agent, cell)
    const driver = installGates(agent, cell)
    const state = new WorkerSession(this, agent, member)
    cell.state = state
    this.states.set(agent, state)
    member.state = state
    await state.initialize()
    cell.driver = driver
  }

  worker(agent) { return this.states.get(agent)?.worker === true }

  /** Restore only native closers, with no Actor permit or business execution. */
  async acquireRecoveryWorker(journal, actor, signal) {
    if (this.closed || !this.recoveries.has(journal.botId)
      || this.ctx.agents.get(actor.sessionId)) throw new Error('Worker recovery writer is already owned or unavailable')
    return acquireRecoveryWorkerWriter(this.ctx, journal, actor, signal, workerRecoveryPrefix)
  }

  async workerLogs(events) {
    const ids = [...new Set(events.filter(event => event.type === 'subagent/catalog').map(event => event.data.childId))]
    const logs = []
    for (const id of ids) {
      try { logs.push(await this.ctx.sessionQuery.readSession(id)) }
      catch { /* A missing native log remains unverified by the audit reader. */ }
    }
    return logs
  }

  async workerAction(agent, action, args, signal) {
    const state = this.states.get(agent)
    if (!state || state.worker || !state.current?.lease || state.current.ended || state.current.lease.snapshot.role !== 'chief') throw new Error('Only an active Chief turn can control its Workers')
    if (!this.workersEnabled || !this.workerManager) throw new Error('Native Worker execution is not enabled or its provider is unavailable')
    return this.workerManager.action(state, state.current, action, structuredClone(args), signal)
  }

  managed(agent) { return this.states.has(agent) }

  /** Enter through the service method so Cordis retains Runtime dependency scope. */
  async coordinateRecovery(bot, journal, options = {}) {
    if (this.closed || !this.ready) throw new Error('MBot Runtime is not ready for recovery')
    if (journal) return recoverRuntime(this, bot, journal, options)
    const dreamRecovered = await recoverDomainDream(this, bot, options)
    if (dreamRecovered) return dreamRecovered
    const domainCompactRecovered = await recoverDomainCompact(this, bot, options)
    if (domainCompactRecovered) return domainCompactRecovered
    const repaired = await repairNativeReceipt(this, bot, options)
    if (repaired) return repaired
    const compactRecovered = await recoverMaintenanceCompaction(this, bot, options)
    if (compactRecovered) return compactRecovered
    return recoverSleepMaintenance(this, bot, options)
  }

  /** Managed manual compaction through BotCoordinator barrier, lock & maintenance journal. */
  async compact(agent, options = {}) {
    if (conversationForSession(this.ctx.mbot.registry(), agent.id)) return runDomainCompact(this, agent, options)
    const cell = cells.get(agent)
    if (!cell) throw new Error('Session is not managed by the active MBot Runtime')
    return runManualCompaction(this, agent, cell, options)
  }

  /** Owner maintenance only; does not activate an additional conversation. */
  async dream(agent, options = {}) { return runDomainDream(this, agent, options) }

  /** Read-only list of registered domains for a Bot (owner commands). */
  domainList(botId) {
    const bot = this.ctx.mbot.bot({ botId })
    if (!bot) throw new Error('No Bot selected. Use /mbot list.')
    const registry = this.ctx.mbot.registry()
    const domains = (registry.conversations ?? [])
      .filter(item => item.botId === bot.botId)
      .map(item => ({
        conversationId: item.conversationId,
        sessionId: item.sessionId,
        state: item.state,
        live: Boolean(this.ctx.agents.get(item.sessionId)),
        visibility: item.source.visibility,
        platform: item.source.platform,
        spaceId: item.source.spaceId,
      }))
    return { bot: { botId: bot.botId, name: bot.name, workspacePath: bot.workspacePath }, domains }
  }

  /** Owner maintenance entry for an already-materialized domain (never creates a Session or lifts reserved). */
  async domainMaintain(action, target, options = {}) {
    if (!['dream', 'compact'].includes(action)) throw new Error(`Unsupported domain maintenance action: ${action}`)
    const registry = this.ctx.mbot.registry()
    const conv = (registry.conversations ?? []).find(item => item.conversationId === target || item.sessionId === target)
    if (!conv) throw new Error(`Unknown domain conversation: ${target}`)
    const bot = this.ctx.mbot.bot({ botId: conv.botId })
    if (!bot) throw new Error(`Domain conversation belongs to an inactive or missing Bot: ${conv.botId}`)
    let agent = this.ctx.agents.get(conv.sessionId)
    if (!agent) {
      if (this.ctx.get('sessionPersistence')) await readColdSessionHeader(this.ctx, conv.sessionId)
      if (!this.ctx.get('sessionController')) throw new Error('DSH Session Controller is unavailable')
      agent = await resolveNativeAgent(this.ctx, conv.sessionId)
    }
    await this.attach(agent, { botId: bot.botId })
    const result = action === 'dream' ? await this.dream(agent, options) : await this.compact(agent, options)
    return { conversationId: conv.conversationId, workspacePath: bot.workspacePath, result }
  }

  /** Staged sleep: barrier -> cutoff -> Dreaming -> optional compact -> durable sleeping state. */
  async sleep(botId, options = {}) {
    if (this.closed || !this.ready) throw new Error('MBot Runtime is not ready for sleep')
    return sleepBot(this, botId, options)
  }

  /** Wake a sleeping Bot, retaining its original main Session ID and refreshing context. */
  async wake(botId, options = {}) {
    if (this.closed || !this.ready) throw new Error('MBot Runtime is not ready for wake')
    return wakeBot(this, botId, options)
  }

  /** Read-only overview of all registered Bots for CLI/commands/management panel. */
  async overview() {
    const registry = this.ctx.mbot.registry()
    const bots = await Promise.all(registry.bots.map(bot => botOverview(this, bot)))
    return {
      schemaVersion: 1,
      revision: registry.revision,
      selectedBotId: registry.selectedBotId,
      bots,
      retiredBots: registry.retiredBots,
    }
  }

  /** Read-only 5-bucket surface budget & cache-economics probe (never mutates Session). */
  async contextBudgetStatus(agent, options = {}) {
    const state = this.states.get(agent)
    if (!state || state.worker || state.domainScope) throw new Error('Context budget status is only available on an attached owner-private main Session')
    const bot = this.ctx.mbot.bot({ botId: state.botId })
    const workspace = bot?.workspacePath ?? ''
    const surface = await this.ctx.sessionQuery.readSurface(agent.id)
    const log = await this.ctx.sessionQuery.readSession(agent.id)
    const taskState = workspace ? readTaskState(workspace) : null
    const dreamConsumedTurns = workspace ? readDreamConsumedTurns(workspace, agent.id) : new Set()
    const dreamedBeforeSeq = workspace ? readDreamConsumedBeforeSeq(workspace, log.events, agent.id) : -1
    const meter = this.ctx.get('tokenMeter')
    const estimateMessage = meter && typeof meter.estimateMessage === 'function' ? msg => meter.estimateMessage(msg) : undefined
    const config = options.config ? normalizeContextBudgetConfig({ ...this.contextBudget, ...options.config }) : this.contextBudget
    const plan = planSurfaceBudget({
      surfaceEvents: surface.events,
      rawEvents: log.events,
      currentTurn: state.current && !state.current.ended ? state.current.turn : null,
      config: { ...config, mode: config.mode === 'off' ? 'shadow' : config.mode },
      openTurns: taskState?.openTurns ?? [],
      dreamConsumedTurns,
      estimateMessage,
    })
    return {
      botId: state.botId,
      sessionId: agent.id,
      configuredMode: this.contextBudget.mode,
      ...plan.analysis,
      economics: plan.economics,
      dreamConsumedTurns: [...dreamConsumedTurns].sort((a, b) => a - b),
      dreamedBeforeSeq,
      taskState,
      lastReport: state.lastBudgetReport ?? null,
    }
  }

  async attachRetired(agent, retired) {
    let cell = cells.get(agent)
    if (cell?.state && this.states.get(agent) !== cell.state && !cell.state.runtime.closed) throw new Error('Managed Session already has a Runtime owner')
    if (cell?.quiescence) await cell.quiescence
    if (this.closed) throw new Error('MBot Runtime closed while adopting a retired Session')
    if (!cell) { cell = createGateCell(); cells.set(agent, cell) }
    const driver = installGates(agent, cell)
    const state = this.states.get(agent)
    const onlyHeldAdmission = state?.retiring && !state.current?.lease && !state.current?.admission
    if (state && !onlyHeldAdmission && (agent.status !== 'idle' || state.current && !state.current.settled)) throw new Error('Bot is busy; wait for its managed turn/audit before removal')
    if (onlyHeldAdmission) {
      restoreAgentClaims(agent, state.current?.messages ?? [], undefined, { isNextStep: state.domainScope ? undefined : nextStepSource })
    }
    if (state) {
      state.closing = true
      await state.contextOperations?.catch(() => {})
    }
    cell.state = undefined
    cell.retired = structuredClone(retired)
    cell.driver = driver
    this.states.delete(agent)
    if (state) this.coordinator.unregisterConversation(state.botId, agent.id)
  }

  /** Reversible pre-save gate. No active turn/tool/audit is cancelled by removal. */
  prepareRemoval(botId) {
    return this.coordinator.prepareRemoval(botId)
  }

  /** Host capability: the caller verifies owner identity and binds the route. */
  ownerMailbox(agent, options) {
    return createOwnerMailbox(this, agent, options)
  }

  /** Trusted adapter attestation; receives into the domain Inbox without activation. */
  conversationMailbox(agent, attestation) {
    return createConversationMailbox(this, agent, attestation)
  }

  /** Trusted adapters consume only the mailbox's reverified immutable reply. */
  replyOutbox(mailbox, transport) {
    return createReplyOutbox(this, mailbox, transport)
  }

  /** Trusted Host async peer bridge over registered `visibility: 'peer'` conversations. */
  peerBridge(options = {}) {
    return createPeerBridge(this, options)
  }

  /** Trusted Host declaration: the tool must join every writer before returning. */
  foregroundTool(name) {
    if (this.closed || typeof name !== 'string' || !name || !this.ctx.tools.get(name) || ['run_code', 'spawn_agent', 'send_message'].includes(name)) throw new Error('Register a known foreground tool; lifecycle tools require managed ownership')
    this.foregroundOwners.set(name, (this.foregroundOwners.get(name) ?? 0) + 1)
    this.foreground.add(name)
    let active = true
    return () => {
      if (!active) return
      active = false
      const count = this.foregroundOwners.get(name) - 1
      if (count) this.foregroundOwners.set(name, count)
      else {
        this.foregroundOwners.delete(name)
        if (!foregroundTools.includes(name)) this.foreground.delete(name)
      }
    }
  }

  dataLease(agent) {
    const state = this.states.get(agent)
    if (!state || state.closing || !state.current?.lease || state.current.ended) throw new Error('No active MBot turn owns this data operation')
    return state.current.lease
  }

  async settled(agent) { await this.states.get(agent)?.pending }

  /** Only the flushed native snapshot sealed by a reachable Git audit is returned. */
  async checkpoint(agent) {
    const state = this.states.get(agent)
    if (!state || state.initializing || state.closing || this.closed || !this.ready) throw new Error('Session is not managed by the active MBot Runtime')
    if (state.worker) throw new Error('Context checkpoints require a managed main Session')
    if (state.retiring || this.recoveries.has(state.botId) || this.coordinator.isBlocked(state.botId)) throw new Error('Context checkpoint query is unavailable during Bot management')
    await state.pending
    if (state.error) throw state.error
    const checkpoint = await restoreContext(state, { update: false })
    return checkpoint ? structuredClone(checkpoint) : null
  }

  async status(agent) {
    const state = this.states.get(agent)
    if (!state) {
      const retired = cells.get(agent)?.retired
      if (retired) return { botId: retired.bot.botId, sessionId: agent.id, state: 'retired',
        queued: readAgentInboxCounts(agent), error: 'Bot was removed; old Session will not execute business turns' }
      throw new Error('Session is not managed by the active MBot Runtime')
    }
    const record = state.current
    let lastReceipt = state.lastReceipt
    if (!lastReceipt) {
      const log = await this.ctx.sessionQuery.readSession(agent.id)
      const event = log.events.findLast(event => validReceipt(event) && event.data.botId === state.botId && event.data.sessionId === agent.id)
      if (event) lastReceipt = { ...event.data, seq: event.seq }
    }
    const error = state.error ? record?.lease ? await record.lease.redactResult(state.error.message ?? String(state.error))
      : await redact(state.error.message ?? String(state.error), this.ctx.mbot.bot({ botId: state.botId }).workspacePath) : undefined
    const maintenance = this.coordinator.maintenanceState(state.botId)
    return structuredClone({ botId: state.botId, sessionId: agent.id,
      state: this.closed || !this.ready || state.closing || state.initializing ? 'unavailable' : this.recoveries.has(state.botId) ? 'recovering' : state.retiring ? 'removing' : maintenance === 'sleeping' ? 'sleeping' : maintenance ? 'maintaining' : error ? 'failed'
        : state.conversation.state === 'reserved' ? 'reserved' : record && !record.ended ? record.lease ? 'active' : 'admitting' : record && !record.settled ? 'auditing' : 'idle',
      queued: readAgentInboxCounts(agent),
      ...(lastReceipt ? { lastReceipt } : {}), ...(error ? { error } : {}) })
  }

  /** Enter through the service method so Cordis uses the Runtime's declared dependencies. */
  async selectMainModel(botId, selection, expectedVersion, options = {}) {
    return selectMainModel(this, botId, selection, expectedVersion, options)
  }

  /** Owner repository maintenance holds the fixed Bot and native Agent cohort. */
  async repositoryMaintenance(botId, input, options = {}) {
    const request = repositoryRequest(input)
    return this.configurationMaintenance(botId, (bot, signal) => runRepositoryControl(bot.workspacePath, request, { env: { ...process.env }, signal }), { ...options, kind: `repository-${request.operation}` })
  }

  /** Hold the fixed Bot and all attached native Sessions through configuration writes. */
  async configurationMaintenance(botId, operation, options = {}) {
    const bot = structuredClone(this.ctx.mbot.bot({ botId }))
    if (!bot) throw new Error('Unknown Bot')
    const barrier = await this.coordinator.acquireBarrier(bot.botId, options.kind ?? 'configuration', options)
    const controller = new AbortController()
    ;(this.repositoryControllers ??= new Set()).add(controller)
    const states = barrier.states.filter(state => !state.worker)
    const signal = AbortSignal.any([controller.signal, ...(options.signal ? [options.signal] : [])])
    const enter = async index => {
      signal.throwIfAborted()
      if (this.closed) throw new Error('MBot Runtime is disposed')
      const currentBot = this.ctx.mbot.bot({ botId })
      if (!currentBot || currentBot.workspacePath !== bot.workspacePath || currentBot.mainSessionId !== bot.mainSessionId) throw new Error('Bot binding changed during repository maintenance')
      const state = states[index]
      if (!state) return operation(bot, signal)
      return state.agent.runMaintenance(async nativeSignal => {
        const cancel = () => controller.abort(nativeSignal.reason)
        nativeSignal.addEventListener('abort', cancel, { once: true })
        try { nativeSignal.throwIfAborted(); return await enter(index + 1) }
        finally { nativeSignal.removeEventListener('abort', cancel) }
      })
    }
    try { return await enter(0) }
    finally { this.repositoryControllers.delete(controller); barrier.release() }
  }

  /** Cancel the captured turn; later accepted inputs remain in the native Inbox. */
  async stop(agent, options = {}) {
    options = { ...options }
    options.signal?.throwIfAborted()
    const state = this.states.get(agent)
    if (!state || this.closed || !this.ready || state.closing || state.initializing) throw new Error('Session is not managed by the active MBot Runtime')
    const record = state.current
    if (record && !record.ended) {
      agent.cancel({ kind: 'user' }, { keepInbox: true })
      await record.end.promise
      await record.settlement
    } else await state.pending
    options.signal?.throwIfAborted()
    return { ...await this.status(agent), ...(record ? { targetTurn: record.turn, ...(record.receipt ? { receipt: structuredClone(record.receipt) } : {}) } : {}) }
  }

  async report(error, botId, lease) {
    const bot = this.ctx.mbot.bot({ botId })
    this.ctx.logger.warn(lease ? await lease.redactResult(error.message ?? String(error)) : await redact(error.message ?? String(error), bot?.workspacePath))
  }
}

export async function apply(ctx, config) { await ctx.plugin(MBotRuntime, config) }
