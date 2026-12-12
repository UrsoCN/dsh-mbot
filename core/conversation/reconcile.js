import { parseManagedSummaryMessage, retiredSummaryForm } from './compaction.js'

// Deterministic model-surface reconciliation for private, Worker and domain
// conversations. Host supplies the verified native cut and original knowledge;
// only the Host appends the resulting native replacement operations.
export function planContextReplacements({ events, rendered, snapshot, turnText }) {
  const replacements = []
  const replace = (event, type, text, source) => replacements.push({ seq: event.seq, type, text, ...(source ? { source } : {}) })
  for (const [index, event] of events.filter(event => event.type === 'system/message').entries()) {
    const text = index === 0 ? rendered : ''
    if (event.data.message.content.map(block => block.type === 'text' ? block.text : '').join('') !== text) replace(event, 'system/message', text)
  }
  for (const event of events) {
    if (event.type !== 'user/message' || event.data.source.kind !== 'runtime-context' || event.data.source.form !== 'snapshot') continue
    const sections = event.data.source.sections
    const kept = sections.filter(section => snapshot.conversation
      ? section.name === 'mbot:turn' && section.text === turnText
      : !section.name.startsWith('mbot:') || section.text === turnText)
    if (kept.length === sections.length) continue
    replace(event, 'user/message', kept.length ? `<system-reminder>\n${kept.map(section => section.text).join('\n\n')}\n</system-reminder>`
      : 'Earlier MBot context retired; current context is provided by the managed runtime.', { kind: 'runtime-context', form: 'snapshot', sections: kept })
  }
  const version = snapshot.knowledge?.version
  if (version) for (const event of events) {
    const parsed = parseManagedSummaryMessage(event)
    if (!parsed || parsed.knowledgeVersion === version || parsed.retired === true) continue
    const payload = { schemaVersion: parsed.schemaVersion, visibility: parsed.visibility ?? 'owner-private',
      ...(parsed.conversation ? { conversation: parsed.conversation } : {}), botId: parsed.botId, sessionId: parsed.sessionId,
      knowledgeVersion: version, retired: true, supersededKnowledgeVersion: parsed.knowledgeVersion,
      supersededCompactionId: event.data.source.compactionId, items: [] }
    // Never reuse `compact-checkpoint` outside a compaction/start..end bracket:
    // DSH v4 format restoration rejects out-of-bracket compact-checkpoint replacements.
    replace(event, 'user/message', 'Earlier MBot conversation summary retired because persona/memory knowledge updated; current SOUL and MEMORY apply. Re-derive from raw history on next compaction.\n'
      + JSON.stringify(payload), { kind: 'runtime-context', form: retiredSummaryForm, compactionId: event.data.source.compactionId })
  }
  return replacements
}
