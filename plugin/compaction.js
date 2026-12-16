import { isDeepStrictEqual } from 'node:util'
import { runMaintenanceLifecycle, recoverMaintenanceLifecycle } from '../core/maintenance/lifecycle.js'
import { AuxiliaryResponse } from './dsh-adapter/llm.js'
import { resolveNativeAgent } from './dsh-adapter/sessions.js'
import { validateProfileSnapshot } from '../core/conversation/profile.js'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import { isAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import { withRepoLock } from '../core/repo/lock.js'
import { COMPACTION_FOLD_SOURCE_VERSION, compactInputType, compactOutputType, summaryPurpose, summarySources, summaryRequest,
  validateSummaryItems, renderSummary, sealCompactionAudit, verifyCompactionSources, summaryPolicyFor } from '../core/conversation/compaction.js'
import { validateDomainRequest, turnContext } from './dsh-adapter/prompt.js'
import { contextHash, freezeContext } from './context-state.js'
import { redactionSpans } from './reply-proof.js'
import { redact } from './redact.js'
import { readConversationKnowledge } from '../core/conversation/knowledge.js'
import { gitSync } from '../core/repo/index.js'
import { readMaintenanceJournal, writeMaintenanceJournal, clearMaintenanceJournal, isMaintenanceOwnerLive,
  registerActiveMaintenance, isMaintenanceOwnerCurrentProcess, isMaintenanceActiveInProcess } from '../core/maintenance/journal.js'
import { readJournal } from './recovery-proof.js'
import { restoreContext } from './context-checkpoint.js'
import { ensureNativeCompaction } from './compaction-backend.js'
import { runtimeCells as cells } from './runtime-cells.js'

function nativeRegion(agent, surface, options) {
  const final = options.messages.at(-1)
  if (isAgentLoopRequest(options) || final?.role !== 'user' || final.source !== undefined || final.content.length !== 1
    || !['You are performing a CONTEXT CHECKPOINT COMPACTION.', 'You are now acting as a compaction engine for this AI coding assistant.'].some(prefix => final.content[0].text?.startsWith(prefix))) throw new Error('Unsupported native compaction request contract')
  let messages = options.messages.slice(0, -1)
  const derived = surface.events.map(event => agent.session.deriveEventMessage(event))
  if (derived[0]?.role === 'system') {
    if (contextHash(messages[0]) !== contextHash(derived[0])) throw new Error('Native compaction system prefix changed')
    messages = messages.slice(1)
  }
  const matches = []
  for (let start = derived[0]?.role === 'system' ? 1 : 0; start < derived.length; start++) {
    let cursor = 0
    for (let end = start; end < derived.length; end++) {
      if (derived[end]) {
        if (cursor >= messages.length || contextHash(derived[end]) !== contextHash(messages[cursor])) break
        cursor++
      }
      if (cursor === messages.length && messages.length) matches.push(surface.events.slice(start, end + 1).map(event => event.seq))
    }
  }
  if (!matches.length || matches.length > 256) throw new Error('Native compaction range is missing or ambiguous')
  const positions = new Map(surface.events.map((event, index) => [event.seq, index]))
  const visible = span => span.filter(seq => derived[positions.get(seq)] !== null)
  const concrete = visible(matches[0])
  if (matches.some(span => contextHash(visible(span)) !== contextHash(concrete))) throw new Error('Native compaction range is ambiguous')
  const begin = positions.get(concrete[0]), end = positions.get(concrete.at(-1))
  return { sourceSpan: surface.events.slice(begin, end + 1).map(event => event.seq), candidateSpans: matches }
}

export async function verifyManagedCompactions(state, record, { open = false } = {}) {
  if (!record.compactionSeen) return []
  validateProfileSnapshot(state.profile, record.lease.snapshot)
  const log = await state.runtime.ctx.sessionQuery.readSession(state.agent.id)
  const starts = log.events.filter(event => event.type === 'compaction/start' && event.data.turn === record.turn)
  // Use an exact native turn slice; compaction records carry IDs, not all carry turn.
  const start = log.events.find(event => event.type === 'turn/start' && event.data.turn === record.turn)
  const end = log.events.find(event => event.type === 'turn/end' && event.data.turn === record.turn)
  const slice = log.events.filter(event => event.seq >= start.seq && (!end || event.seq <= end.seq))
  const pending = starts.filter(event => !slice.some(item => item.type === 'compaction/end' && item.data.compactionId === event.data.compactionId))
  const selected = open ? slice.filter(event => !pending.some(start => event.data?.compactionId === start.data.compactionId)) : slice
  const meta = { run_id: record.lease.identity.runId, base_head: record.lease.snapshot.head,
    runtime: { bot_id: state.botId, session_id: state.agent.id, turn: record.turn, context: record.context,
      ...(state.domainScope ? { conversation: state.domainScope, journal_contract: record.lease.journalContract, journal_schema_version: record.lease.journalContract ? 1 : 6, compaction_policy_version: record.lease.compactionPolicyVersion } : {}) } }
  const proofs = sealCompactionAudit(meta, selected) ?? []
  const trusted = new Map(state.compactionCatalog)
  const authorized = domainAuthority(state, log.events, record)
  for (const proof of proofs) { verifyCompactionSources(proof, log.events, trusted, authorized); trusted.set(proof.compactionId, proof) }
  record.compactions = proofs
  return proofs
}

function domainAuthority(state, events, record) {
  if (!state.domainScope) return
  return new Map([...state.domainVerifiedEvents ?? [], ...events.filter(event => record?.domainEvents?.has(event.seq))
    .map(event => [event.seq, contextHash(event)])])
}

export async function* managedCompaction(state, cell, options, next) {
  if (options.purpose === summaryPurpose) {
    if (!cell.compactionRequests?.has(options)) throw new Error('MBot auxiliary compaction request has no managed owner')
    yield* next(); return
  }
  if (options.purpose !== 'compaction') {
    if (isAgentLoopRequest(options) && state.current?.lease) await verifyManagedCompactions(state, state.current)
    if (state.domainScope) validateDomainRequest(options, state, turnContext(state.current))
    yield* next(); return
  }
  if (state.worker) throw new Error('Worker compaction needs its own managed lifetime contract')
  if (state.domainScope && (cell.activeMaintenanceCompaction
    ? cell.activeMaintenanceCompaction.schemaVersion !== 2 : state.current?.lease?.compactionPolicyVersion !== 2)) {
    throw new Error('Domain compaction requires its versioned active turn contract')
  }
  const maintenance = cell.activeMaintenanceCompaction
  const record = state.current
  if (maintenance) {
    if (record && !record.ended) throw new Error('Maintenance compaction cannot overlap an active business turn')
    if (!options.signal) throw new Error('Maintenance compaction requires a cancellation signal')
    yield* runManagedCompactionBody(state, cell, options, {
      standalone: true,
      turn: null,
      runId: maintenance.maintenanceId,
      memoryCommit: maintenance.memoryCommit,
      knowledgeVersion: maintenance.knowledgeVersion,
      redactText: text => redact(text, maintenance.workspace),
    })
    return
  }
  if (!record || record.ended || !options.signal) throw new Error('Standalone compact requires the MBot maintenance lifecycle')
  await state.admit(options.signal)
  const done = Promise.withResolvers()
  record.calls.add(done.promise)
  try {
    yield* runManagedCompactionBody(state, cell, options, {
      standalone: false,
      turn: record.turn,
      runId: record.lease.identity.runId,
      memoryCommit: record.lease.snapshot.head,
      knowledgeVersion: record.lease.snapshot.knowledge.version,
      record,
      redactText: text => record.lease.redactResult(text),
    })
  } finally { record.calls.delete(done.promise); done.resolve() }
}

async function* runManagedCompactionBody(state, cell, options, scope) {
  let input, output, assembler
  const log = await state.runtime.ctx.sessionQuery.readSession(state.agent.id)
  const start = log.events.findLast(event => event.type === 'compaction/start' && event.data.turn === scope.turn)
  if (!start || log.events.some(event => event.type === 'compaction/end' && event.data.compactionId === start.data.compactionId)) throw new Error('Native compaction is not active in this turn')
  input = { schemaVersion: state.domainScope ? 2 : 1, mode: 'rejected',
    ...(state.domainScope ? { conversation: state.domainScope } : {}), botId: state.botId, sessionId: state.agent.id,
    turn: scope.turn, ...(scope.standalone ? { maintenance: true } : {}), runId: scope.runId, memoryCommit: scope.memoryCommit,
    knowledgeVersion: scope.knowledgeVersion, compactionId: start.data.compactionId, nativeStartSeq: start.seq,
    foldSourceVersion: COMPACTION_FOLD_SOURCE_VERSION }
  input.policyHash = contextHash(summaryPolicyFor(input))
  try {
    const surface = await state.runtime.ctx.sessionQuery.readSurface(state.agent.id)
    const region = nativeRegion(state.agent, surface, options)
    const prior = scope.standalone ? [] : await verifyManagedCompactions(state, scope.record, { open: true })
    const trusted = new Map([...state.compactionCatalog, ...prior.map(proof => [proof.compactionId, proof])])
    const data = summarySources(log.events, region.sourceSpan, trusted, input.knowledgeVersion, state.domainScope, domainAuthority(state, log.events, scope.record))
    if (state.domainScope) {
      // Attribution is an exact identity, not editable summary prose. Refuse
      // credential-shaped identities rather than publish them in rendered output
      // or silently change their meaning through redaction.
      const identities = JSON.stringify({ conversation: state.domainScope,
        senders: data.sources.map(source => source.sender ?? source.senders ?? null) })
      if (await scope.redactText(identities) !== identities) throw new Error('Domain compaction attribution contains sensitive data')
    }
    const sourceText = JSON.stringify(data.sources), clean = await scope.redactText(sourceText)
    if (Buffer.byteLength(clean, 'utf8') > state.runtime.compactMaxBytes) throw new Error('Compaction sources exceed the configured byte budget')
    const accepted = { ...input, mode: 'accepted', throughSeq: log.events.at(-1).seq, ...region, sourceRefs: data.refs, reusedSummaries: data.reused,
      redactions: redactionSpans(sourceText, clean), options: { provider: options.provider, model: options.model,
        ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }) } }
    const request = summaryRequest(accepted, clean)
    if (Buffer.byteLength(request.messages[1].content[0].text) > state.runtime.compactMaxBytes) throw new Error('Compaction sources exceed the configured byte budget')
    input = { ...accepted, requestHash: contextHash(request) }
    appendPluginRecord(state.agent.session, compactInputType, input)
    assembler = new AuxiliaryResponse('Compaction response exceeds its stream budget')
    cell.compactionRequests ??= new WeakSet()
    const inner = Object.freeze({ ...request, messages: freezeContext(request.messages), signal: options.signal })
    cell.compactionRequests.add(inner)
    try {
      await assembler.consume(state.agent.ctx, inner)
    } finally { cell.compactionRequests.delete(inner) }
    options.signal.throwIfAborted()
    const blocks = assembler.blocks()
    output = { schemaVersion: input.schemaVersion, mode: 'failed', compactionId: input.compactionId, rawOutputHash: contextHash(blocks),
      ...(assembler.usage ? { usage: assembler.usage } : {}) }
    if (!assembler.isCompleteText(blocks)) throw new Error('Compaction model did not complete a text-only summary')
    const raw = JSON.parse(blocks.filter(block => block.type === 'text').map(block => block.text).join(''))
    if (!raw || Object.keys(raw).some(key => key !== 'items')) throw new Error('Invalid structured compaction response')
    const validated = validateSummaryItems(raw.items, data.sources)
    const items = scope.standalone
      ? await Promise.all(validated.map(async item => ({ ...item, text: await scope.redactText(item.text) })))
      : await scope.record.lease.redactResult(validated)
    const rendered = renderSummary(input, items, log.events)
    if (state.domainScope && await scope.redactText(rendered) !== rendered) throw new Error('Domain compaction attribution contains sensitive data')
    output = { ...output, mode: 'completed', items, rendered }
    appendPluginRecord(state.agent.session, compactOutputType, output)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: rendered } }
    if (assembler.usage) yield { type: 'usage', usage: assembler.usage }
    yield { type: 'finish', reason: { kind: 'stop' } }
  } catch (error) {
    if (input.mode === 'rejected') appendPluginRecord(state.agent.session, compactInputType, input)
    else if (output?.mode !== 'completed') appendPluginRecord(state.agent.session, compactOutputType, output ?? {
      schemaVersion: input.schemaVersion, mode: 'failed', compactionId: input.compactionId, rawOutputHash: contextHash(assembler?.blocks() ?? []),
      ...(assembler?.usage ? { usage: assembler.usage } : {}) })
    if (options.signal.aborted) throw options.signal.reason
    throw new Error(await scope.redactText(error.message ?? String(error)))
  }
}

async function withBotDataLock(_runtime, workspace, signal, operation) {
  return withRepoLock(workspace, { kind: 'data', nonBlocking: true, signal,
    busyMessage: 'Bot data lock is busy; settle active writers before manual compact' }, operation)
}

function standaloneCompactionSlice(slice) {
  const excluded = new Set(slice
    .filter(event => event.type === 'compaction/start' && event.data.turn === null)
    .filter(start => {
      const id = start.data.compactionId
      const hasInput = slice.some(event => event.type === compactInputType && event.data.compactionId === id)
      const hasOutput = slice.some(event => event.type === compactOutputType && event.data.compactionId === id)
      const hasSummary = slice.some(event => event.type === 'compaction/summary' && event.data.compactionId === id)
      const end = slice.find(event => event.type === 'compaction/end' && event.data.compactionId === id)
      return !hasInput && !hasOutput && !hasSummary && Boolean(end?.data.error)
    })
    .map(start => start.data.compactionId))
  if (!excluded.size) return slice
  return slice.filter(event => !((event.type === 'compaction/start' || event.type === 'compaction/end') && excluded.has(event.data.compactionId)))
}

async function assertRecoverableCompactOwner(runtime, bot, record, { liveCell, checkCoordinator = true } = {}) {
  if (!await isMaintenanceOwnerLive(record)) return
  if (!await isMaintenanceOwnerCurrentProcess(record)) {
    throw new Error(`Manual compaction owner (PID ${record.ownerPid}) is still alive in another process; wait for it to finish or restart that process before running /mbot recover`)
  }
  if (isMaintenanceActiveInProcess(record) || (checkCoordinator && runtime.coordinator.maintenance.has(bot.botId)) || liveCell?.activeMaintenanceCompaction) {
    throw new Error('Manual compaction owner is still alive; wait for it to finish')
  }
}

/**
 * Run audited manual compaction for a managed main Session under BotCoordinator
 * barrier, Bot data lock, and durable maintenance journal.
 */
export async function runManualCompaction(runtime, agent, cell, options = {}) {
  const state = runtime.states.get(agent)
  if (!state || state.worker || runtime.closed || !runtime.ready || state.closing || state.initializing) {
    throw new Error('Manual compaction requires an active managed main Session')
  }
  const bot = runtime.ctx.mbot.bot({ botId: state.botId })
  if (!bot) throw new Error('Manual compaction requires a registered Bot')
  const signal = options.signal ?? new AbortController().signal
  signal.throwIfAborted()
  const compactor = await ensureNativeCompaction(agent, cell)
  if (!compactor) throw new Error('No native compaction backend is available for this Session')
  const barrier = await runtime.coordinator.acquireBarrier(bot.botId, 'compact', { signal })
  let releaseActive
  try {
    return await withBotDataLock(runtime, bot.workspacePath, signal, async () => {
      const turnJournal = await readJournal(bot.workspacePath)
      if (turnJournal) throw new Error('Managed turn journal is pending; run /mbot recover before manual compact')
      const existing = await readMaintenanceJournal(bot.workspacePath)
      if (existing) throw new Error('Existing compact maintenance requires /mbot recover before new admission')
      const memoryCommit = gitSync(bot.workspacePath, ['rev-parse', 'HEAD']).trim()
      if (bot.defaultRole !== state.profile.role) throw new Error('Conversation maintenance role changed')
      const knowledge = readConversationKnowledge(bot.workspacePath, memoryCommit, state.profile)
      const maintenanceId = `compact-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`
      releaseActive = registerActiveMaintenance({
        kind: 'compact',
        maintenanceId,
        workspace: bot.workspacePath,
        botId: bot.botId,
        sessionId: agent.id,
      })
      const owner = { session: agent.session, options: agent.options,
        runMaintenance: task => agent.runMaintenance(async nativeSignal => {
          const activeSignal = AbortSignal.any([signal, nativeSignal])
          let baselineSeq, proofs
          return runMaintenanceLifecycle({
            execution: 'native', checkCancellation: () => activeSignal.throwIfAborted(),
            begin: async () => {
              activeSignal.throwIfAborted()
              const beforeLog = await runtime.ctx.sessionQuery.readSession(agent.id)
              baselineSeq = beforeLog.events.at(-1)?.seq ?? -1
              await writeMaintenanceJournal(bot.workspacePath, { kind: 'compact', phase: 'running', maintenanceId,
                botId: bot.botId, sessionId: agent.id, memoryCommit, knowledgeVersion: knowledge.version, baselineSeq })
              return { memoryCommit, knowledgeVersion: knowledge.version }
            },
            start: async () => {},
            execute: async () => {
              cell.activeMaintenanceCompaction = { maintenanceId, workspace: bot.workspacePath, memoryCommit, knowledgeVersion: knowledge.version }
              try { return await task(activeSignal) } finally { cell.activeMaintenanceCompaction = undefined }
            },
            plan: async (_prepared, result) => {
              await runtime.ctx.sessions.flush(agent.session)
              const afterLog = await runtime.ctx.sessionQuery.readSession(agent.id)
              const slice = afterLog.events.filter(event => event.seq > baselineSeq)
              if (slice.some(event => event.type === 'compaction/start' && event.data.turn === null
                && !slice.some(item => item.type === 'compaction/end' && item.data.compactionId === event.data.compactionId))) {
                throw new Error('Manual compaction did not close its native bracket; run /mbot recover')
              }
              const meta = { run_id: maintenanceId, base_head: memoryCommit, runtime: { bot_id: bot.botId, session_id: agent.id, turn: null } }
              proofs = sealCompactionAudit(meta, standaloneCompactionSlice(slice), { standalone: true }) ?? []
              const trusted = new Map(state.compactionCatalog)
              for (const proof of proofs) {
                verifyCompactionSources(proof, afterLog.events, trusted)
                trusted.set(proof.compactionId, proof); state.compactionCatalog.set(proof.compactionId, proof)
              }
              const compactionId = result?.compactionId ?? proofs.findLast(proof => proof.status === 'completed')?.compactionId ?? null
              await writeMaintenanceJournal(bot.workspacePath, { kind: 'compact', phase: 'flushed', maintenanceId,
                botId: bot.botId, sessionId: agent.id, memoryCommit, knowledgeVersion: knowledge.version,
                baselineSeq, compactionId })
            },
            commit: async () => null, publish: async () => {}, refresh: () => restoreContext(state),
            finish: () => clearMaintenanceJournal(bot.workspacePath), abort: async () => null,
            close: async () => { cell.activeMaintenanceCompaction = undefined },
            result: (_prepared, result) => ({ kind: 'compacted', maintenanceId, compacted: result !== null, memoryCommit,
              knowledgeVersion: knowledge.version,
              ...(result ? { compactionId: result.compactionId, shadowedCount: result.shadowedSeqs.length,
                shadowedTokenCount: result.shadowedTokenCount, summarySeq: result.summarySeq } : {}), proofs }),
          })
        }) }
      return await compactor.compactNow(owner, signal, options.sourceCommandId)
    })
  } finally {
    try { barrier.release() } finally { releaseActive?.() }
  }
}

/**
 * Cold-recover an interrupted standalone compaction maintenance journal:
 * verifies native start/summary/replacement/end brackets, closes an unmatched
 * compaction/start if crashed mid-flight, re-verifies any completed summary
 * against original native sources, flushes, and clears the journal.
 */
export async function recoverMaintenanceCompaction(runtime, bot, options = {}) {
  const existing = await readMaintenanceJournal(bot.workspacePath)
  if (!existing || existing.record.kind !== 'compact') return null
  const record = existing.record
  let agent = runtime.ctx.agents.get(record.sessionId)
  await assertRecoverableCompactOwner(runtime, bot, record, { liveCell: agent ? cells.get(agent) : undefined })
  if (!agent) {
    const controller = runtime.ctx.get('sessionController')
    if (!controller) throw new Error('Compaction maintenance recovery requires native Session Controller')
    agent = await resolveNativeAgent(runtime.ctx, record.sessionId)
  }
  const state = runtime.states.get(agent)
  if (!state) throw new Error('Compaction maintenance recovery requires a managed Session')
  const barrier = await runtime.coordinator.acquireBarrier(bot.botId, 'compact-recover', options)
  try {
    return await withBotDataLock(runtime, bot.workspacePath, options.signal, async () => {
      if (!isDeepStrictEqual((await readMaintenanceJournal(bot.workspacePath))?.record, record)) {
        throw new Error('Compaction maintenance journal changed during recovery')
      }
      await assertRecoverableCompactOwner(runtime, bot, record, { liveCell: cells.get(agent), checkCoordinator: false })
      return agent.runMaintenance(async nativeSignal => {
        const signal = AbortSignal.any([nativeSignal, ...(options.signal ? [options.signal] : [])])
        signal.throwIfAborted()
        return recoverMaintenanceLifecycle({
          recover: async () => {
            await runtime.ctx.sessions.flush(agent.session)
            const log = await runtime.ctx.sessionQuery.readSession(agent.id)
            const slice = log.events.filter(event => event.seq > record.baselineSeq)
            const closures = []
            for (const start of slice.filter(event => event.type === 'compaction/start' && event.data.turn === null)) {
              if (slice.some(event => event.type === 'compaction/end' && event.data.compactionId === start.data.compactionId)) continue
              const hasSummary = slice.some(event => event.type === 'compaction/summary' && event.data.compactionId === start.data.compactionId)
              const hasReplacement = hasSummary && slice.some(event => event.type === 'user/message'
                && event.data.source?.kind === 'compact-checkpoint' && event.data.source.compactionId === start.data.compactionId)
              if (hasSummary && !hasReplacement) throw new Error('Interrupted manual compaction has summary without native replacement; review manually')
              closures.push({ compactionId: start.data.compactionId, turn: null,
                ...(hasReplacement ? {} : { error: { name: 'Error', message: 'Manual compaction interrupted before completion; recovered' } }) })
            }
            if (closures.length) return { kind: 'native-pending', closures }
            const meta = { run_id: record.maintenanceId, base_head: record.memoryCommit, runtime: { bot_id: bot.botId, session_id: agent.id, turn: null } }
            const proofs = sealCompactionAudit(meta, standaloneCompactionSlice(slice), { standalone: true }) ?? []
            const trusted = new Map(state.compactionCatalog)
            for (const proof of proofs) {
              verifyCompactionSources(proof, log.events, trusted)
              trusted.set(proof.compactionId, proof); state.compactionCatalog.set(proof.compactionId, proof)
            }
            return { kind: 'recovered', needed: true, maintenanceRecovered: true, maintenanceId: record.maintenanceId, proofs }
          },
          closeNative: async closures => {
            signal.throwIfAborted()
            for (const closure of closures) agent.session.append('compaction/end', closure)
            await runtime.ctx.sessions.flush(agent.session)
          },
          publish: async () => {}, refresh: () => restoreContext(state), finish: () => clearMaintenanceJournal(bot.workspacePath), close: async () => {},
        })
      })
    })
  } finally {
    barrier.release()
  }
}
