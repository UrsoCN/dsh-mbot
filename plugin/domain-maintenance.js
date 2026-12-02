import { validateConversationProfile } from '../core/conversation/profile.js'
// Shared trusted Host maintenance ownership and locked helper transport.
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { conversationForSession } from './conversations.js'
import { conversationViewScope } from './conversation-view.js'
import { runtimeCells } from './runtime-cells.js'
import { redact } from './redact.js'
const packageRoot = fileURLToPath(new URL('../', import.meta.url))

export async function maintenanceConnection(runtime, workspace, mode) {
  const child = runtime.ctx.subprocess.spawn({ argv: [join(packageRoot, 'bin/mbot-maintenance'), '-C', workspace, mode],
    cwd: packageRoot, graceMs: 5000,
    env: { DSH_HOME: process.env.DSH_HOME, XDG_STATE_HOME: process.env.XDG_STATE_HOME, MBOT_STATE_DIR: process.env.MBOT_STATE_DIR,
      PATH: `${join(packageRoot, 'bin')}:${process.env.PATH ?? '/usr/bin:/bin'}` },
    stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: 8000 } } })
  runtime.ctx.mbot.active.add(child)
  child.stdin.on('error', () => {})
  const lines = createInterface({ input: child.stdout }), frames = lines[Symbol.asyncIterator]()
  return {
    child,
    async request(frame) {
      const data = JSON.stringify(frame) + '\n'
      if (Buffer.byteLength(data) > 32 * 1024 * 1024) throw new Error('Maintenance protocol input budget exceeded')
      let timer
      const wait = (async () => {
        await new Promise((resolve, reject) => child.stdin.write(data, error => error ? reject(error) : resolve()))
        return frames.next()
      })()
      let item
      try {
        item = await Promise.race([wait, new Promise((_, reject) => {
          timer = setTimeout(() => { child.terminate(); reject(new Error('Maintenance writer deadline exceeded; recover its journal')) }, 60000)
        })])
      } finally { clearTimeout(timer) }
      if (item.done) throw new Error(await redact(child.collected.stderr.readFrom(0).text || 'Domain maintenance writer disconnected; recover its journal', workspace))
      const reply = JSON.parse(item.value)
      if (!reply.ok) throw new Error(reply.error)
      return reply.result
    },
    async close() {
      child.stdin.end(); child.terminate(); await child.waitForExit(); lines.close(); runtime.ctx.mbot.active.delete(child)
    },
  }
}

export function domainMaintenanceOwner(runtime, agent) {
  const state = runtime.states.get(agent), registration = conversationForSession(runtime.ctx.mbot.registry(), agent.id)
  if (!state || !state.domainScope || !registration || state.closing || state.initializing || state.retiring
    || runtime.closed || !runtime.ready || state.botId !== registration.botId
    || !isDeepStrictEqual(state.domainScope, conversationViewScope(registration))) throw new Error('Domain maintenance requires the current registered domain owner')
  validateConversationProfile(state.profile)
  if (state.profile.kind !== 'domain' || !isDeepStrictEqual(state.profile.scope, state.domainScope)) throw new Error('Domain maintenance conversation profile changed')
  const bot = runtime.ctx.mbot.bot({ botId: state.botId })
  if (!bot || bot.workspacePath !== agent.session.header.cwd) throw new Error('Domain maintenance Bot workspace changed')
  if (bot.defaultRole !== state.profile.role) throw new Error('Domain maintenance role changed')
  return { state, bot, scope: state.profile.scope, cell: runtimeCells.get(agent) }
}

