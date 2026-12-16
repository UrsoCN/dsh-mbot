// Native prompt adapter: source/tool authority and fresh-cut append operations
// stay in Host; every conversation uses the shared core reconciliation planner.
import { isDeepStrictEqual } from 'node:util'
import { createSystemMessage, createUserMessage, isAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import { deriveEventMessage } from '@deepseek-ai/dsh-session'
import { planContextReplacements } from '../../core/conversation/reconcile.js'
import { planSurfaceBudget } from '../../core/conversation/surface-budget.js'
import { readDreamConsumedTurns, readTaskState, spillToolArtifact } from '../../core/conversation/task-state.js'
import { captureSecrets } from '../../core/transaction/render.js'
import { conversationSections as botSections, turnContext, domainSections } from '../../core/conversation/context.js'
export { conversationSections as botSections, turnContext, domainSections } from '../../core/conversation/context.js'
import { validateDomainMessage } from '../../core/conversation/message.js'
import { contextHash } from '../../core/conversation/hash.js'
import { isRetiredSummaryEvent, validateDomainSummary } from '../../core/conversation/compaction.js'
import { domainSchema } from '../domain-tools.js'

export { domainPresentation } from '../../core/conversation/context.js'

export function maskForeignDomainContexts(ctx, cell, assembled) {
  cell.domainContextMasks ??= new Map()
  for (const item of assembled.contexts) {
    if (item.name === 'mbot:turn' || cell.domainContextMasks.has(item.name)) continue
    // Official scoped shadows also cover refreshContext's required providers.
    // A conflicting scope-local provider fails attachment/admission explicitly.
    cell.domainContextMasks.set(item.name, ctx.systemPrompt.context({ name: item.name, order: 0,
      text: '', required: false, interpolate: false }))
  }
}

export function validateDomainAssembly(assembly, snapshot, turnText) {
  const expected = { sections: domainSections(snapshot), contexts: [{ name: 'mbot:turn', text: turnText, interpolate: false }], variables: {} }
  const normalizedSections = Array.isArray(assembly.sections) ? assembly.sections.map(section => {
    if (!section || typeof section !== 'object') return section
    if (!('order' in section)) return section
    if (typeof section.order !== 'number' || !Number.isFinite(section.order)) return section
    const { order: _order, ...rest } = section
    return rest
  }) : assembly.sections
  if (!isDeepStrictEqual({ sections: normalizedSections, contexts: assembly.contexts, variables: assembly.variables }, expected)
    || !isDeepStrictEqual(assembly.tools, [domainSchema(snapshot)])) throw new Error('Domain prompt or tool declarations contain unsupported contributions')
}

/** DSH rc.5 runtime snapshots have two fixed intros; arbitrary producers cannot reuse the source label. */
export function validateDomainStep(messages, record, turnText) {
  const scope = record.lease.snapshot.conversation
  const claimed = new Map(record.messages.map(message => [message.id, message]))
  const seen = new Set()
  let runtimeContext = false
  for (const message of messages) {
    if (seen.has(message.id)) throw new Error('Domain input was duplicated during preparation')
    seen.add(message.id)
    if (message.source?.kind === 'runtime-context') {
      const source = { kind: 'runtime-context', form: 'snapshot', sections: [{ name: 'mbot:turn', text: turnText }] }
      const body = turnText.replace(/<\/system-reminder\s*>/giu, tag => `<\\${tag.slice(1)}`)
      const intros = ['The following information describes your current session:',
        'The following information describes your current session. It replaces earlier versions of this context, including any retained in conversation summaries.']
      if (runtimeContext || message.role !== 'user' || !isDeepStrictEqual(message.source, source)
        || !intros.some(intro => isDeepStrictEqual(message.content, [{ type: 'text', text: `<system-reminder>\n${intro}\n\n${body}\n</system-reminder>` }]))) {
        throw new Error('Runtime context is outside the conversation domain')
      }
      runtimeContext = true
    } else {
      validateDomainMessage(message, scope)
      if (!isDeepStrictEqual(message, claimed.get(message.id))) throw new Error('Domain input changed during native preparation')
    }
  }
}

/** Audit authority is separate from the display surface; old foreign history cannot be adopted. */
export function validateDomainSurface(surface, state, record, turnText) {
  if (surface.session.id !== state.agent.id || surface.session.cwd !== record.lease.snapshot.workspace
    || state.inheritedEventCount !== 0) throw new Error('Domain history has foreign Session ownership')
  for (const event of surface.events) {
    if (event.type === 'system/message') {
      const sections = domainSections(record.lease.snapshot)
      const byName = new Map(sections.map(section => [section.name, section]))
      const joined = sections.map(section => section.text).join('\n\n'), trimmedJoined = sections.map(section => section.text.trim()).filter(Boolean).join('\n\n')
      const blocks = sections.map(section => ({ type: 'text', text: section.text.trim() }))
      const content = event.data.message.content
      const matchesWhole = [ [{ type: 'text', text: joined }], [{ type: 'text', text: trimmedJoined }], [{ type: 'text', text: '' }], blocks ].some(expected => isDeepStrictEqual(content, expected))
      const matchesStructured = (() => {
        const source = event.data.message.source
        if (source?.kind !== 'system-prompt' || !Array.isArray(source.sections) || !source.sections.length || !Array.isArray(content)) return false
        const covered = new Set()
        for (const entry of source.sections) {
          const expected = byName.get(entry?.name)
          if (!expected || entry.state !== 'active' || !Number.isInteger(entry.contentIndex)) return false
          if (covered.has(entry.contentIndex) || !isDeepStrictEqual(content[entry.contentIndex], { type: 'text', text: expected.text.trim() })) return false
          covered.add(entry.contentIndex)
          if (entry.noticeIndex !== undefined) {
            if (!Array.isArray(entry.noticeIndex)) return false
            const noticeText = `The following replaces the earlier instructions from ${entry.name}.`
            for (const idx of entry.noticeIndex) {
              if (!Number.isInteger(idx) || covered.has(idx) || !isDeepStrictEqual(content[idx], { type: 'text', text: noticeText })) return false
              covered.add(idx)
            }
          }
        }
        return covered.size === content.length
      })()
      if (!matchesWhole && !matchesStructured) {
        throw new Error('Domain history contains a foreign system prompt')
      }
      continue
    }
    if (event.type === 'user/message' && (event.data.source?.kind === 'compact-checkpoint' || isRetiredSummaryEvent(event))) {
      const catalog = new Map([...state.compactionCatalog, ...(record.compactions ?? []).map(proof => [proof.compactionId, proof])])
      validateDomainSummary(event, state.domainScope, record.lease.snapshot.knowledge.version, catalog)
      const proof = catalog.get(event.data.source.compactionId)
      if (proof?.native.replacementSeq !== event.seq && state.domainVerifiedEvents?.get(event.seq) !== contextHash(event)
        && !record.domainEvents?.has(event.seq)) throw new Error('Domain summary replacement has no audited authority')
      continue
    }
    if (event.type === 'user/message' && event.data.source?.kind === 'runtime-context') {
      // Reconciliation replaces foreign/old runtime sections using the native
      // surface; any retained current message must have exactly owned bytes.
      const message = event.data
      const retired = { kind: 'runtime-context', form: 'snapshot', sections: [] }
      if (isDeepStrictEqual(message.source, retired) && isDeepStrictEqual(message.content, [{ type: 'text',
        text: 'Earlier MBot context retired; current context is provided by the managed runtime.' }])) continue
      validateDomainStep([message], record, turnText)
      continue
    }
    if (['developer/message', 'compaction/summary'].includes(event.type)) throw new Error('Domain history contains an unsupported context source')
    if (event.type === 'user/message') validateDomainMessage(event.data, state.domainScope)
    if (['user/message', 'assistant/message', 'tool/result'].includes(event.type)) {
      if (state.domainVerifiedEvents?.get(event.seq) === contextHash(event)) continue
      if (!record.domainEvents?.has(event.seq)) throw new Error('Domain history contains an unaudited message')
      if (event.type === 'user/message' && !record.messages.some(message => isDeepStrictEqual(message, event.data))) {
        throw new Error('Domain history changed an accepted message')
      }
    }
  }
}

/** Validate the native request boundary after refreshContext; never rewrite an ordinary Agent request. */
export function validateDomainRequest(options, state, turnText) {
  const record = state.current, session = state.agent.session
  if (!record?.lease || record.ended || !isAgentLoopRequest(options)) throw new Error('Domain model request has no native turn owner')
  const schema = domainSchema(record.lease.snapshot)
  const events = session.snapshotEvents(), surface = session.surface.nodes.map(seq => events[seq])
  validateDomainSurface({ session: session.header, events: surface }, state, record, turnText)
  if (surface.some(event => !isDeepStrictEqual(session.deriveEventMessage(event), deriveEventMessage(event)))
    || !isDeepStrictEqual(options.messages, session.deriveMessages()) || !isDeepStrictEqual(options.tools, [schema])
    || !isDeepStrictEqual(options.toolHistory, { tools: [schema], updates: [] })) {
    throw new Error('Domain model request changed its native messages or tool declarations')
  }
}

/** Retire model-visible owned snapshots (and optional budgeted surface folds) using logged surface operations only. */
export async function reconcileContext(ctx, agent, assembly, record, signal, { deferSystem = false, budgetConfig = null, workspace = '', onBudgetReport } = {}) {
  const { renderPrompt } = await import('@deepseek-ai/dsh-system-prompt')
  const rendered = renderPrompt(assembly)
  const expected = botSections(record.lease.snapshot, { worker: record.worker === true })
  if (record.lease.snapshot.conversation) validateDomainAssembly(assembly, record.lease.snapshot, turnContext(record))
  for (const section of expected) {
    if (!assembly.sections.some(candidate => candidate.name === section.name && candidate.text === section.text)) {
      throw new Error('MBot context was replaced or suppressed by another prompt provider')
    }
  }
  const canBudget = Boolean(
    deferSystem
    && record.step === 1
    && !record.worker
    && !record.lease.snapshot.conversation
    && budgetConfig
    && budgetConfig.mode !== 'off',
  )
  const meter = ctx.get('tokenMeter')
  const estimateMessage = meter && typeof meter.estimateMessage === 'function' ? msg => meter.estimateMessage(msg) : undefined
  for (;;) {
    signal.throwIfAborted()
    const surface = await ctx.sessionQuery.readSurface(agent.id)
    // Inbox notifications can race this asynchronous read. Append against a fresh cut.
    if ((surface.capturedThroughSeq ?? -1) !== agent.session.seq - 1) continue
    const replacements = planContextReplacements({ events: surface.events, rendered, snapshot: record.lease.snapshot,
      turnText: turnContext(record) })
    let budgetReplacements = []
    if (canBudget) {
      const log = await ctx.sessionQuery.readSession(agent.id)
      if ((surface.capturedThroughSeq ?? -1) !== agent.session.seq - 1) continue
      const taskState = workspace ? readTaskState(workspace) : null
      const dreamConsumedTurns = workspace ? readDreamConsumedTurns(workspace, agent.id) : new Set()
      const secrets = workspace ? captureSecrets(workspace, process.env) : []
      const plan = planSurfaceBudget({
        surfaceEvents: surface.events,
        rawEvents: log.events,
        currentTurn: record.turn,
        config: budgetConfig,
        openTurns: taskState?.openTurns ?? [],
        dreamConsumedTurns,
        estimateMessage,
        spillToolResult: workspace
          ? ({ turn, seq, text }) => spillToolArtifact(workspace, { runId: record.lease.identity.runId, turn, seq, text, secrets })
          : undefined,
      })
      onBudgetReport?.({
        recordedAt: new Date().toISOString(),
        turn: record.turn,
        ...plan.analysis,
        economics: plan.economics,
        applied: plan.applied,
        foldedTurns: plan.applied ? [...new Set(plan.replacements.map(item => item.turn))] : [],
      })
      budgetReplacements = plan.replacements
    }
    // pre-step runs before the native step/start bracket. System events require
    // an open step even when they replace older nodes; commit them at agent/request.
    const updates = replacements.filter(item => !deferSystem || item.type !== 'system/message').map(item => [item.type, item.type === 'system/message'
      ? { turn: record.turn, step: record.step, message: createSystemMessage(item.text) }
      : createUserMessage({ content: [{ type: 'text', text: item.text }], source: item.source }),
    { surfaceOp: { op: 'replace', startSeq: item.seq, endSeq: item.seq }, sourceEventSeqs: [item.seq] }])
    for (const item of budgetReplacements) {
      updates.push([
        'user/message',
        createUserMessage({ content: [{ type: 'text', text: item.text }], source: item.source }),
        { surfaceOp: { op: 'replace', startSeq: item.startSeq, endSeq: item.endSeq }, sourceEventSeqs: item.sourceEventSeqs },
      ])
    }
    if (updates.length) agent.session.append(updates)
    return replacements.length > 0 || budgetReplacements.length > 0
  }
}
