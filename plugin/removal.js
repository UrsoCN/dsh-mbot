import { isDeepStrictEqual } from 'node:util'
import { BotRegistry, emptyRegistry, findBot, revise } from './instances.js'
import { botSessionIds } from './conversations.js'
import { hasUsableRepoLock, withRepoLock } from '../core/repo/lock.js'

/** Registry retirement also works when the data directory has gone missing. */
async function withDataLock(_host, bot, operation) {
  if (!(await hasUsableRepoLock(bot.workspacePath))) return operation()
  return withRepoLock(bot.workspacePath, { kind: 'data', nonBlocking: true,
    busyMessage: 'Bot data writer is busy; wait for its turn before removal' }, operation)
}

export async function removeBot(host, identity, options) {
  const { editor, entry } = host.configurationEntry()
  let bot, existing
  const check = () => { options.signal?.throwIfAborted(); if (host.closed) throw new Error('MBot plugin is disposed') }
  await editor.edit(entry, current => {
    check()
    const registry = BotRegistry(current.registry ?? emptyRegistry)
    existing = registry.retiredBots.find(item => item.bot.botId === identity)
    if (!existing) {
      if (options.revision !== undefined && options.revision !== registry.revision) throw new Error('Bot registry changed; reload before removal')
      bot = structuredClone(findBot(registry, identity))
    }
    return current
  })
  if (existing) return { ...structuredClone(existing), alreadyRemoved: true }
  return withDataLock(host, bot, async () => {
    check()
    if ([...host.leases].some(lease => lease.identity.botId === bot.botId && !lease.transportEnded)) throw new Error('Bot turn is busy; stop and settle it before removal')
    const ids = botSessionIds(host.registry(), bot)
    const runtime = host.ctx.get('mbotRuntime')
    if (ids.length && !runtime) throw new Error('Bound Bot removal requires MBot Runtime')
    check()
    const hold = runtime?.prepareRemoval(bot.botId)
    const retired = { bot: structuredClone(bot), sessionIds: [...new Set([...ids, ...(hold?.sessionIds ?? [])])], retiredAt: new Date().toISOString() }
    try {
      await hold?.verifySessions(options.signal)
      await editor.edit(entry, current => {
        check()
        const registry = BotRegistry(current.registry ?? emptyRegistry)
        if (options.revision !== undefined && options.revision !== registry.revision) throw new Error('Bot registry changed; reload before removal')
        const latest = findBot(registry, bot.botId)
        if (!isDeepStrictEqual(latest, bot)) throw new Error('Bot binding changed; reload before removal')
        const selected = registry.selectedBotId === bot.botId ? null : registry.selectedBotId
        return { ...current, workspace: registry.selectedBotId === bot.botId || current.workspace === bot.workspacePath ? '' : current.workspace,
          registry: revise(registry, { bots: registry.bots.filter(item => item.botId !== bot.botId), retiredBots: [...registry.retiredBots, retired], selectedBotId: selected }) }
      })
      // Durable retirement wins over a caller disconnect after ConfigEditor saved.
      await hold?.commit(retired)
      return { ...structuredClone(retired), alreadyRemoved: false }
    } finally { await hold?.release() }
  })
}
