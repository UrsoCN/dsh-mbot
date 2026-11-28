// Resolve native participants and verify the fixed Bot-wide sleep source cut.
import { isDeepStrictEqual } from 'node:util'
import { SessionPersistenceNotFoundError } from '@deepseek-ai/dsh-session-persistence'
import { conversationViewScope } from './conversation-view.js'
import { contextHash, freezeContext } from './context-hash.js'
import { contextGit, readKnowledge } from './context-audit.js'
import { readContextEvidence } from './context-restore.js'
import { verifyNativeContextCuts } from './native-context.js'
import { captureDomainCompact } from './domain-compact-audit.js'
import { nativeCut } from './domain-dream-source.js'

function identity(runtime, bot, previous) {
  const registry = runtime.ctx.mbot.registry()
  const domains = (registry.conversations ?? []).filter(item => item.botId === bot.botId)
    .map(conversationViewScope).sort((a, b) => a.sessionId.localeCompare(b.sessionId))
  if (bot.binding && bot.binding.state !== 'ready') throw new Error('Repair the Bot binding before sleep/wake')
  const privateStates = runtime.coordinator.statesForBot(bot.botId).filter(state => !state.worker && !state.domainScope)
  const privateSessionId = bot.mainSessionId ?? previous?.privateSessionId ?? privateStates[0]?.agent.id ?? null
  if (privateStates.some(state => state.agent.id !== privateSessionId)) throw new Error('Sleep found an unbound private Session; settle its ownership first')
  if (privateSessionId && domains.some(scope => scope.sessionId === privateSessionId)) throw new Error('Sleep cannot use a domain as the private main Session')
  if (privateSessionId && registry.bots.some(other => other.botId !== bot.botId && other.mainSessionId === privateSessionId)) throw new Error('Sleep private Session belongs to another Bot')
  return { botId: bot.botId, workspace: bot.workspacePath, role: bot.defaultRole,
    mainSessionId: bot.mainSessionId ?? null, privateSessionId, domains }
}

/** Resolve existing native entities only. A reservation with no entity stays absent. */
export async function resolveSleepCohort(runtime, bot, saved) {
  const expected = identity(runtime, bot, saved?.identity)
  if (saved && !isDeepStrictEqual(saved.identity, expected)) throw new Error('Sleep conversation membership or permissions changed')
  const members = [
    ...(expected.privateSessionId ? [{ sessionId: expected.privateSessionId, kind: 'private' }] : []),
    ...expected.domains.map(scope => ({ sessionId: scope.sessionId, kind: 'domain', scope })),
  ]
  if (runtime.coordinator.statesForBot(bot.botId).some(state => !state.worker && !members.some(member => member.sessionId === state.agent.id))) throw new Error('Sleep found a managed Session outside the registered cohort')
  const entries = []
  for (const member of members) {
    let agent = runtime.ctx.agents.get(member.sessionId)
    const prior = saved?.entries.find(entry => entry.sessionId === member.sessionId)
    if (!agent) {
      const persistence = runtime.ctx.get('sessionPersistence')
      if (!persistence) throw new Error('Sleep needs native persistence to inspect cold conversation ownership')
      let handle
      try { handle = await persistence.open(member.sessionId, 'read') }
      catch (error) {
        if (!(error instanceof SessionPersistenceNotFoundError) || error.sessionId !== member.sessionId
          || member.kind !== 'domain' || prior && !prior.absent) throw error
        entries.push({ ...member, absent: true }); continue
      }
      try {
        if (handle.header.id !== member.sessionId || handle.header.cwd !== bot.workspacePath || handle.header.origin === 'subagent') throw new Error('Sleep native conversation identity changed')
      } finally { await handle.close() }
      if (prior?.absent) throw new Error('A reserved Session materialized after the sleep cutoff')
      const controller = runtime.ctx.get('sessionController')
      if (!controller) throw new Error('Sleep needs native Session Controller to resolve an existing conversation')
      const resolved = await controller.resolveAgent(member.sessionId)
      if ('error' in resolved) throw resolved.error
      agent = resolved.agent
    }
    if (prior?.absent) throw new Error('A reserved Session materialized after the sleep cutoff')
    await runtime.attach(agent, { botId: bot.botId })
    const state = runtime.states.get(agent)
    if (!state || state.worker || state.botId !== bot.botId || agent.id !== member.sessionId
      || agent.session.header.cwd !== bot.workspacePath || !isDeepStrictEqual(state.domainScope, member.scope)) throw new Error('Sleep conversation has no matching Runtime owner')
    entries.push({ ...member, agent, state })
  }
  if (!isDeepStrictEqual(identity(runtime, runtime.ctx.mbot.bot({ botId: bot.botId }), expected), expected)) throw new Error('Sleep membership changed during native resolution')
  return { identity: expected, entries }
}

/** Must be called while the Bot barrier is held; all knowledge uses one Git HEAD. */
export async function captureSleepCohort(runtime, resolved, { saved } = {}) {
  const { workspace, botId, role } = resolved.identity
  const head = saved?.head ?? contextGit(workspace, '--no-replace-objects', 'rev-parse', 'HEAD').toString().trim()
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(head)) throw new Error('Sleep cutoff requires an exact Git commit')
  contextGit(workspace, '--no-replace-objects', 'merge-base', '--is-ancestor', head, 'HEAD')
  const entries = []
  if (!isDeepStrictEqual(identity(runtime, runtime.ctx.mbot.bot({ botId }), resolved.identity), resolved.identity)) throw new Error('Sleep membership changed before cutoff')
  for (const member of resolved.entries) {
    const base = { sessionId: member.sessionId, kind: member.kind, ...(member.scope ? { scope: member.scope } : {}) }
    if (member.absent) { entries.push({ ...base, absent: true }); continue }
    await runtime.ctx.sessions.flush(member.agent.session)
    let log = await runtime.ctx.sessionQuery.readSession(member.sessionId)
    if (saved) {
      const prior = saved.entries.find(entry => entry.sessionId === member.sessionId)
      if (!prior || prior.absent || !Number.isSafeInteger(prior.cut?.throughSeq) || prior.cut.throughSeq < -1) throw new Error('Sleep cutoff does not cover its native conversation')
      log = { ...log, events: log.events.slice(0, prior.cut.throughSeq + 1) }
    }
    let cut, knowledge, snapshots
    if (member.scope) {
      const captured = await captureDomainCompact(workspace, { scope: member.scope, role, log, head })
      ;({ cut, knowledge, snapshots } = captured)
    } else {
      cut = nativeCut(log, workspace, { sessionId: member.sessionId })
      knowledge = readKnowledge(workspace, head, role)
      const restored = await readContextEvidence(workspace, { botId, log }, { head, requireSettled: true })
      await verifyNativeContextCuts(log, restored.snapshots)
      snapshots = restored.snapshots
    }
    entries.push({ ...base, cut, knowledgeVersion: knowledge.version, snapshots })
  }
  if (!isDeepStrictEqual(identity(runtime, runtime.ctx.mbot.bot({ botId }), resolved.identity), resolved.identity)
    || resolved.entries.some(member => member.absent && runtime.ctx.agents.get(member.sessionId))) throw new Error('Sleep membership changed during cutoff')
  const data = { schemaVersion: 1, identity: resolved.identity, head, entries }
  const result = freezeContext({ ...data, hash: contextHash(data) })
  if (!saved && contextGit(workspace, '--no-replace-objects', 'rev-parse', 'HEAD').toString().trim() !== head) throw new Error('Git HEAD changed during the sleep cutoff')
  if (saved && !isDeepStrictEqual(saved, result)) throw new Error('Sleep cutoff differs from its native/Git evidence')
  return result
}
