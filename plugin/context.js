import { createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { parseManagedSummaryMessage } from './compaction-data.js'
import { validateDomainAssembly } from './domain-context.js'
import { conversationSections as botSections, turnContext } from '../core/conversation/context.js'
export { conversationSections as botSections, turnContext } from '../core/conversation/context.js'

/** Retire model-visible owned snapshots using logged surface operations only. */
export async function reconcileContext(ctx, agent, assembly, record, signal) {
  const { renderPrompt } = await import('@deepseek-ai/dsh-system-prompt')
  const rendered = renderPrompt(assembly)
  const expected = botSections(record.lease.snapshot, { worker: record.worker === true })
  if (record.lease.snapshot.conversation) validateDomainAssembly(assembly, record.lease.snapshot, turnContext(record))
  for (const section of expected) {
    if (!assembly.sections.some(candidate => candidate.name === section.name && candidate.text === section.text)) {
      throw new Error('MBot context was replaced or suppressed by another prompt provider')
    }
  }
  for (;;) {
    signal.throwIfAborted()
    const surface = await ctx.sessionQuery.readSurface(agent.id)
    // Inbox notifications can race this asynchronous read. Append against a fresh cut.
    if ((surface.capturedThroughSeq ?? -1) !== agent.session.seq - 1) continue
    const updates = []
    const system = surface.events.filter(event => event.type === 'system/message')
    for (const [index, event] of system.entries()) {
      const text = index === 0 ? rendered : ''
      const message = event.data.message
      const previous = message.content.map(block => block.type === 'text' ? block.text : '').join('')
      if (previous === text) continue
      updates.push(['system/message', { turn: record.turn, step: record.step, message: createSystemMessage(text) },
        { surfaceOp: { op: 'replace', startSeq: event.seq, endSeq: event.seq }, sourceEventSeqs: [event.seq] }])
    }
    for (const event of surface.events) {
      if (event.type !== 'user/message' || event.data.source.kind !== 'runtime-context' || event.data.source.form !== 'snapshot') continue
      const sections = event.data.source.sections
      const kept = sections.filter(section => record.lease.snapshot.conversation
        ? section.name === 'mbot:turn' && section.text === turnContext(record)
        : !section.name.startsWith('mbot:') || section.text === turnContext(record))
      if (kept.length === sections.length) continue
      updates.push(['user/message', createUserMessage({
        content: [{ type: 'text', text: kept.length ? `<system-reminder>\n${kept.map(section => section.text).join('\n\n')}\n</system-reminder>` : 'Earlier MBot context retired; current context is provided by the managed runtime.' }],
        source: { kind: 'runtime-context', form: 'snapshot', sections: kept },
      }), { surfaceOp: { op: 'replace', startSeq: event.seq, endSeq: event.seq }, sourceEventSeqs: [event.seq] }])
    }
    // Retire stale managed compaction summaries on ordinary turn boundaries
    // when Git knowledgeVersion has advanced, so outdated rules/facts in an
    // older summary cannot silently override updated SOUL/MEMORY before the
    // next pressure compaction. Raw history stays intact in the append-only log.
    const currentKnowledgeVersion = record.lease.snapshot.knowledge?.version
    if (currentKnowledgeVersion) {
      for (const event of surface.events) {
        const parsed = parseManagedSummaryMessage(event)
        if (!parsed || parsed.knowledgeVersion === currentKnowledgeVersion || parsed.retired === true) continue
        const retiredPayload = {
          schemaVersion: parsed.schemaVersion,
          visibility: parsed.visibility ?? 'owner-private',
          ...(parsed.conversation ? { conversation: parsed.conversation } : {}),
          botId: parsed.botId,
          sessionId: parsed.sessionId,
          knowledgeVersion: currentKnowledgeVersion,
          retired: true,
          supersededKnowledgeVersion: parsed.knowledgeVersion,
          supersededCompactionId: event.data.source.compactionId,
          items: [],
        }
        const notice = 'Earlier MBot conversation summary retired because persona/memory knowledge updated; current SOUL and MEMORY apply. Re-derive from raw history on next compaction.\n'
          + JSON.stringify(retiredPayload)
        updates.push(['user/message', createUserMessage({
          content: [{ type: 'text', text: notice }],
          source: event.data.source,
        }), { surfaceOp: { op: 'replace', startSeq: event.seq, endSeq: event.seq }, sourceEventSeqs: [event.seq] }])
      }
    }
    if (updates.length) agent.session.append(updates)
    return updates.length > 0
  }
}
