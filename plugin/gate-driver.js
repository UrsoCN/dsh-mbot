import { archiveJournalPath } from '../core/maintenance/archive.js'
import { parkAgentMessages } from './dsh-adapter/agents.js'
// Agent-owned gate driver. Code/ABI upgrades require drain + Host restart.
// Gates outlive Runtime module reloads via the shared Agent-keyed cell registry.
import { botSections, reconcileContext, turnContext, domainPresentation, maskForeignDomainContexts, validateDomainStep, validateDomainSurface } from './dsh-adapter/prompt.js'
import { operationalSource, nextStepSource } from './messages.js'
import { nativeModelSelectionNotice } from './configuration.js'
import { managedCompaction, verifyManagedCompactions } from './compaction.js'
import { runtimeCells as cells, gateSchemaVersion } from './runtime-cells.js'
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { domainMaintenanceOwner } from './domain-maintenance.js'

const scheduleTools = new Set(['schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit'])

// Explicit foreground tool categories for owner-private main Sessions.
// Isolated domains keep their strict botctl schema; Workers keep scoped botctl;
// owner/cross-session controls (e.g. botctl talk, agent teams) are never admitted.
export const readonlyDshTools = Object.freeze([
  'skill', 'session_search', 'session_event_search', 'session_trace', 'session_event_trace', 'session_event_read',
])
export const localWorkspaceTools = Object.freeze([
  'bash', 'read', 'read_image', 'write', 'edit', 'apply_patch', 'glob', 'grep',
  'web_search', 'web_fetch', 'ask_user_question',
])
export const scopedControlTools = Object.freeze([
  'botctl', 'schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit',
])
export const foregroundTools = Object.freeze([
  ...scopedControlTools,
  ...localWorkspaceTools,
  ...readonlyDshTools,
])

function ownsScheduleTask(task, sessionId) {
  return Boolean(task && typeof task === 'object'
    && task.target?.kind === 'session' && task.target?.sessionId === sessionId)
}

function scheduleToolDenial(state, agent, exec) {
  if (state.worker || state.domainScope) return 'Scheduled task tools are only available on an owner-private main Session'
  const bot = state.runtime.ctx.mbot.bot({ botId: state.botId })
  if (!bot || agent.id !== bot.mainSessionId) return 'Scheduled task tools are only available on a managed Bot main Session'
  if (exec.name === 'schedule_create' && exec.arguments?.target !== 'this_session') {
    return 'Managed Bots can only create scheduled tasks targeting this_session'
  }
  if (exec.name === 'schedule_edit' && exec.arguments?.target !== undefined && exec.arguments?.target !== 'this_session') {
    return 'Managed Bots can only target this_session for scheduled tasks'
  }
  return undefined
}

function formatScheduleLocalIso(task) {
  let timeZone = 'UTC'
  if (task.kind === 'rrule' && typeof task.rrule === 'string') {
    const match = /^DTSTART;TZID=([^:\r\n;]+):/mu.exec(task.rrule)
    if (match?.[1]) timeZone = match[1]
  } else if (typeof task.timeZone === 'string' && task.timeZone) {
    timeZone = task.timeZone
  }
  try {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    }).formatToParts(new Date(task.scheduledAt)).map(part => [part.type, part.value]))
    return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`
  } catch {
    return String(task.scheduledAt ?? '').replace(/\.\d+Z$/u, '').replace(/Z$/u, '')
  }
}

function projectScheduleTask(task, existing) {
  if (existing) return existing
  const { involvedSessionIds: _involved, createdAt: _created, executionActive: _execution, deliveryFloorEndsAt: _floor, lastDelivery, ...record } = task
  return {
    ...record,
    scheduledAtLocal: formatScheduleLocalIso(task),
    ...(lastDelivery === undefined ? {} : {
      lastDelivery: {
        scheduledAt: lastDelivery.scheduledAt,
        deliveredAt: lastDelivery.deliveredAt,
        targetSessionId: lastDelivery.targetSessionId,
      },
    }),
  }
}

async function scopeScheduleListResult(state, agent, args, value) {
  const existingById = new Map(value.items.filter(item => ownsScheduleTask(item, agent.id)).map(item => [item.id, item]))
  const schedule = state.runtime.ctx.get('schedule')
  const limit = Number.isSafeInteger(value.limit) && value.limit >= 1 ? value.limit : 100
  const offset = Number.isSafeInteger(value.offset) && value.offset >= 0 ? value.offset : 0
  if (schedule && typeof schedule.catalog === 'function') {
    const active = typeof args?.active === 'boolean' ? args.active : undefined
    const all = await schedule.catalog()
    const owned = all.filter(task => ownsScheduleTask(task, agent.id)
      && (active === undefined || (active ? task.status === 'active' : task.status !== 'active')))
    const items = owned.slice(offset, offset + limit).map(task => projectScheduleTask(task, existingById.get(task.id)))
    return { items, shown: items.length, total: owned.length, limit, offset }
  }
  const items = [...existingById.values()]
  return { ...value, items, shown: items.length, total: items.length }
}

export function createGateCell() {
  return { schemaVersion: gateSchemaVersion }
}

export function requireState(cell, { allowMaintenance = false } = {}) {
  if (cell.retired) throw new Error('This Bot was removed; its old managed Session is retired')
  if (!cell.state || cell.state.closing || cell.state.runtime.closed) throw new Error('MBot Runtime is unavailable for this managed Session')
  if (!cell.state.runtime.ready || cell.state.initializing) throw new Error('MBot Runtime attachment is initializing; accepted input stays in the native Inbox')
  if (cell.state.retiring) throw new Error('Bot removal is in progress; this managed Session is blocked')
  if (cell.state.conversation?.state === 'reserved') throw new Error('Reserved conversation requires memory and tool visibility filtering before execution')
  if (cell.state.runtime.recoveries.has(cell.state.botId)) throw new Error('Bot recovery is in progress; accepted input stays in the native Inbox')
  let pendingMaintenance = false
  try {
    const workspace = cell.state.agent.session.header.cwd
    for (const path of [join(workspace, '.mbot/runs/maintenance.json'), archiveJournalPath(workspace)]) {
      try { lstatSync(path); pendingMaintenance = true } catch (error) { if (error.code !== 'ENOENT') throw error }
    }
  }
  catch (error) { if (error.code !== 'ENOENT') throw error }
  if (pendingMaintenance) throw new Error('Bot maintenance is active or needs recovery; accepted input stays in the native Inbox')
  if (!allowMaintenance && cell.state.runtime.coordinator?.isSleeping(cell.state.botId)) throw new Error('Bot is sleeping; accepted input stays in the native Inbox until /mbot wake')
  if (!allowMaintenance && cell.state.runtime.coordinator?.isBlocked(cell.state.botId)) throw new Error('Bot maintenance is in progress; accepted input stays in the native Inbox')
  if (cell.state.runtime.ctx.mbot.registry().retiredBots.some(entry => entry.bot.botId === cell.state.botId)) throw new Error('This Bot was removed; its old managed Session is retired')
  return cell.state
}

export function installGates(agent, cell) {
  const ctx = agent.ctx
  if (cell.schemaVersion !== gateSchemaVersion || cell.disposed
    || cell.installed && (!cell.hasLlmGate || !cell.hasRequestGate || cell.driver?.schemaVersion !== gateSchemaVersion)) {
    throw new Error('Managed Agent gate ABI is incompatible or disposed; drain with the original Runtime and restart the Host')
  }
  const installed = cell.installed === true
  const driver = { schemaVersion: gateSchemaVersion }
  const registrations = []
  const on = (name, callback, options) => {
    driver[name] = callback
    if (!installed) registrations.push(() => ctx.on(name, (...args) => cell.driver[name](...args), options))
  }
  const guard = callback => {
    driver.guard = callback
    if (!installed) registrations.push(() => ctx.tools.guard((...args) => cell.driver.guard(...args)))
  }
  on('session/event', (session, event) => {
    if (session !== agent.session) return
    if (!cell.state && event.type === 'turn/start') cell.parked = []
    cell.state?.observe(event)
  })
  on('agent/inbox/claimed', ({ message, turn }) => {
    const state = cell.state
    if (state?.current?.turn === turn) state.current.messages.push(message)
    else (cell.parked ??= []).push(message)
  })
  on('llm/stream', (options, next) => {
    if (options.sessionId !== agent.id) return next()
    const state = cell.state
    if (options.purpose === 'mbot-domain-dream') {
      if (!state?.domainScope || state.runtime.closed || state.closing || !cell.activeDomainDream
        || !cell.domainDreamRequests?.has(options)
        || !['domain-dream', 'sleep'].includes(state.runtime.coordinator.maintenanceState(state.botId))) {
        throw new Error('Domain Dreaming request has no active maintenance owner')
      }
      return next()
    }
    if (options.purpose === 'compaction' || options.purpose === 'mbot-compaction') {
      const allowMaintenance = Boolean(cell.activeMaintenanceCompaction)
      if (state?.domainScope && allowMaintenance) {
        const owned = domainMaintenanceOwner(state.runtime, agent)
        if (cell.activeMaintenanceCompaction.schemaVersion !== 2
          || !isDeepStrictEqual(cell.activeMaintenanceCompaction.conversation, owned.scope)
          || !['domain-compact', 'sleep'].includes(state.runtime.coordinator.maintenanceState(state.botId))) throw new Error('Domain compaction has no maintenance owner')
        return managedCompaction(state, cell, options, next)
      }
      if (state?.domainScope && state.current?.lease?.compactionPolicyVersion !== 2) throw new Error('Domain compaction requires its versioned active turn contract')
      return managedCompaction(requireState(cell, { allowMaintenance }), cell, options, next)
    }
    if (state?.domainScope) requireState(cell)
    return state ? managedCompaction(state, cell, options, next) : next()
  }, { prepend: true })
  const layout = botSections({ role: 'chief', soul: '', protocol: '', memory: '', roleMemory: '' })
  const signature = JSON.stringify(layout.map(({ name, required, interpolate }) => ({ name, required, interpolate })))
  if (installed && cell.sectionSignature !== signature) throw new Error('Managed Agent prompt layout changed; drain with the original Runtime and restart the Host')
  driver.sectionText = order => cell.state?.current?.lease ? botSections(cell.state.current.lease.snapshot, { worker: cell.state.worker === true })[order].text : ''
  driver.turnText = () => turnContext(cell.state?.current)
  if (!installed) {
    for (const [order, section] of layout.entries()) registrations.push(() => ctx.systemPrompt.section({ ...section, order: order * 10, text: () => cell.driver.sectionText(order) }))
    registrations.push(() => ctx.systemPrompt.context({ name: 'mbot:turn', order: 130, required: true, interpolate: false, text: () => cell.driver.turnText() }))
  }
  on('system-prompt/assemble', async (presentation, input, next) => {
    let state
    try { state = requireState(cell) }
    catch (error) {
      const messages = cell.state?.current?.messages ?? cell.parked ?? []
      if (input.signal && !input.signal.aborted && messages.length) {
        parkAgentMessages(agent, messages, { isNextStep: cell.state?.domainScope ? undefined : nextStepSource })
        if (cell.state?.current) cell.state.current.messages = []
        cell.parked = []
      }
      throw error
    }
    if (input.agent !== agent) throw new Error('MBot prompt scope mismatch')
    // Diagnostics never acquire a transaction or retain their cancellation.
    if (!input.signal) return next()
    const record = await state.admit(input.signal)
    try {
      const assembled = await next()
      if (state.domainScope) {
        maskForeignDomainContexts(ctx, cell, assembled)
        return domainPresentation(assembled, record.lease.snapshot, turnContext(record))
      }
      const owned = new Map(botSections(record.lease.snapshot, { worker: state.worker === true }).map(section => [section.name, section]))
      return { ...assembled, sections: assembled.sections.map(section => { const nextSection = owned.get(section.name); return nextSection ? { ...section, ...nextSection } : section }),
        contexts: assembled.contexts.map(context => context.name === 'mbot:turn' ? { ...context, text: turnContext(record) } : context) }
    } catch (error) {
      if (state.domainScope) state.parkInput(record, input.signal)
      throw error
    }
  }, { prepend: true })
  on('agent/pre-step', async (input, next) => {
    const state = requireState(cell)
    const record = await state.admit(input.signal)
    record.step = input.step
    try {
      // Reassembly verifies the final public result (including complete sections)
      // and refreshes the head before native automatic compaction sees history.
      const assembly = await ctx.systemPrompt.assemble({ agent, scope: agent, signal: input.signal, modelSelection: input.modelSelection })
      const ownerMain = !state.worker && !state.domainScope && agent.id === state.runtime.ctx.mbot.bot({ botId: state.botId })?.mainSessionId
      const changed = await reconcileContext(state.runtime.ctx, agent, assembly, record, input.signal, {
        deferSystem: true,
        ...(ownerMain ? {
          budgetConfig: state.runtime.contextBudget,
          workspace: record.lease.snapshot.workspace,
          onBudgetReport: report => { state.lastBudgetReport = report },
        } : {}),
      })
      record.preparedAssembly = assembly
      if (state.domainScope) {
        const surface = await state.runtime.ctx.sessionQuery.readSurface(agent.id)
        // The system head is reconciled and fully validated in the native open
        // step below. Pre-step compaction sources exclude all system events.
        validateDomainSurface({ ...surface, events: surface.events.filter(event => event.type !== 'system/message') }, state, record, turnContext(record))
      }
      const decision = await next()
      if (decision.kind === 'enter') {
        if (state.domainScope) {
          validateDomainStep(decision.messages, record, turnContext(record))
          return changed ? { ...decision, startsRequestSeries: true } : decision
        }
        const claimed = new Map(record.messages.map(message => [message.id, message]))
        let modelNoticeSeen = false
        for (const message of decision.messages) {
          const original = claimed.get(message.id)
          if (operationalSource(message)) continue
          if (!modelNoticeSeen && !state.worker && agent.id === state.runtime.ctx.mbot.bot({ botId: state.botId }).mainSessionId
            && nativeModelSelectionNotice(message, agent.session.requestHeader()?.config, input.modelSelection)) {
            modelNoticeSeen = true
            continue
          }
          if (!original || JSON.stringify(original.source) !== JSON.stringify(message.source)) {
            state.parkInput(record, input.signal)
            throw new Error('Pre-step producer bypassed MBot message admission')
          }
        }
      }
      return changed && decision.kind === 'enter' ? { ...decision, startsRequestSeries: true } : decision
    } catch (error) {
      if (state.domainScope) state.parkInput(record, input.signal)
      throw error
    }
  }, { prepend: true })
  on('agent/request', async (input, next) => {
    const state = requireState(cell), record = state.current
    if (!record?.lease || record.ended || record.turn !== input.turn || record.step !== input.step || !record.preparedAssembly) {
      throw new Error('Native request has no prepared MBot step')
    }
    // Native pre-step compaction has closed before step/start. Authenticate its
    // replacement with the complete native/source audit before surface checks;
    // the LLM gate repeats this verification against the final request cut.
    if (state.domainScope) await verifyManagedCompactions(state, record)
    await reconcileContext(state.runtime.ctx, agent, record.preparedAssembly, record, input.signal)
    if (state.domainScope) validateDomainSurface(await state.runtime.ctx.sessionQuery.readSurface(agent.id), state, record, turnContext(record))
    return next()
  }, { prepend: true })
  on('tools/pre-execute', async (exec, next) => {
    if (!scheduleTools.has(exec.name)) return next()
    let state
    try { state = requireState(cell) }
    catch (error) { return { kind: 'deny', reason: error.message } }
    if (exec.agent !== agent || !state.current?.lease || state.current.ended) {
      return { kind: 'deny', reason: 'No active MBot turn owns this tool call' }
    }
    const denial = scheduleToolDenial(state, agent, exec)
    if (denial) return { kind: 'deny', reason: denial }
    if (exec.name === 'schedule_view' || exec.name === 'schedule_edit') {
      const schedule = state.runtime.ctx.get('schedule')
      if (!schedule || typeof schedule.view !== 'function') {
        return { kind: 'deny', reason: 'Schedule service is unavailable for managed ownership verification' }
      }
      const id = typeof exec.arguments?.id === 'string' ? exec.arguments.id.trim() : ''
      if (!id) {
        if (exec.name === 'schedule_edit') return { kind: 'deny', reason: 'Scheduled task id is required' }
      } else {
        let existing
        try { existing = await schedule.view({ id }) }
        catch { return { kind: 'deny', reason: 'Scheduled task ownership could not be verified' } }
        if (existing && typeof existing === 'object' && 'target' in existing) {
          if (!ownsScheduleTask(existing, agent.id)) {
            return { kind: 'deny', reason: 'Managed Bots can only view or modify scheduled tasks targeting their own main Session' }
          }
        } else if (exec.name === 'schedule_edit') {
          return { kind: 'deny', reason: 'Scheduled task not found in this managed Bot main Session' }
        }
      }
    }
    if (exec.name === 'schedule_create' || exec.name === 'schedule_edit') {
      const mode = state.runtime.ctx.get('sandboxPolicy')?.resolve({ session: agent.session })?.mode
      if (mode !== 'danger-full-access') {
        const action = exec.name === 'schedule_create' ? 'Create'
          : exec.arguments?.action === 'delete' ? 'Delete' : 'Update'
        return {
          kind: 'ask',
          reason: `${action} a scheduled task targeting this managed Bot main Session (${state.botId}).`,
        }
      }
    }
    return next()
  }, { prepend: true })
  guard(exec => {
    try {
      const state = requireState(cell)
      if (exec.agent !== agent || !state.current?.lease || state.current.ended) return 'No active MBot turn owns this tool call'
      if (state.worker) return state.guard(exec)
      if (['spawn_agent', 'send_message'].includes(exec.name)) return 'Use botctl Worker operations bound to this audited turn'
      if (!state.runtime.foreground.has(exec.name)) return 'This tool has no managed foreground lifetime contract'
      if (state.current.lease.runtimeOwnership && !state.current.lease.runtimeOwnership.tools.includes(exec.name)) return 'This tool was not in the captured turn ownership contract'
      if (scheduleTools.has(exec.name)) {
        const denial = scheduleToolDenial(state, agent, exec)
        if (denial) return denial
      }
      if (exec.name === 'bash' && (cell.bashFiber?.state !== 2
        || ctx.tools.get('bash', agent, exec.toolSet) !== ctx.tools.get('bash', agent))) {
        // Cordis const enum FiberState.ACTIVE is 2. Reject a tool admission
        // captured before the official scoped foreground composition was ready.
        return 'Managed Bash admission predates its foreground setup; retry'
      }
    } catch (error) { return error.message }
  })
  on('tools/execute', async (exec, next) => {
    const state = requireState(cell)
    const record = state.current
    if (!record?.lease || record.ended) throw new Error('No active MBot turn owns this tool call')
    const operation = next()
    record.calls.add(operation)
    try { return record.lease.redactResult(await operation) }
    finally { record.calls.delete(operation) }
  })
  on('tools/post-execute', async (exec, result, next) => {
    let decision = await next()
    const state = cell.state
    if (exec.name === 'schedule_list' && state && !state.worker && !state.domainScope
      && !result.isError && decision.kind === 'accept'
      && result.value && typeof result.value === 'object' && Array.isArray(result.value.items)) {
      const scoped = await scopeScheduleListResult(state, agent, exec.arguments, result.value)
      decision = { ...decision, value: scoped }
      delete decision.content
    }
    const lease = state?.current?.lease
    return lease ? lease.redactResult(decision) : decision
  })
  if (!installed) {
    const disposers = []
    cell.driver = driver
    try {
      const ownLayer = ctx.systemPrompt?.layers?.peek?.(agent)
      if (ownLayer && (layout.some(section => ownLayer.sections?.has(section.name)) || ownLayer.contexts?.has('mbot:turn'))) {
        throw new Error('Conflicting scoped system prompt provider already registered')
      }
      for (const register of registrations) disposers.push(register())
      ctx.effect(() => () => { cell.state = undefined; cell.disposed = true })
      cell.sectionSignature = signature
      cell.installed = true
      cell.hasLlmGate = true
      cell.hasRequestGate = true
      cell.schemaVersion = gateSchemaVersion
    } catch (cause) {
      for (const dispose of disposers.reverse()) dispose()
      cell.driver = undefined
      cells.delete(agent)
      throw new Error('Cannot register MBot Agent gates; legacy or conflicting providers require the original Runtime to drain and the Host to restart', { cause })
    }
  }
  return driver
}
