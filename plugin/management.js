import { statNativeSession } from './dsh-adapter/sessions.js'
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { access, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { nativeBindingAvailable } from './binding.js'
import { redact, redactValue } from './redact.js'
import { readWorkspaceConfiguration, updateWorkspaceConfig } from '../core/maintenance/index.js'
import { mainModelState, modelConfiguration, runtimeConfiguration, updateRuntimeConfiguration } from './configuration.js'
import { workspaceConfigSnapshot, workspaceDefaults } from '../core/workspace/config.js'
import { botSessionIds } from './conversations.js'

/** Wire input is intentionally smaller than the trusted Host service surface. */
export function managementRequest(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid management request')
  const { action, revision } = value
  if (action === 'runtime-read' || action === 'runtime') {
    const keys = action === 'runtime' ? ['action', 'revision', 'expectedVersion', 'updates'] : ['action', 'revision']
    if (!Number.isSafeInteger(revision) || revision < 0 || Object.keys(value).length !== keys.length
      || Object.keys(value).some(key => !keys.includes(key))) throw new Error('Invalid management request')
    if (action === 'runtime' && (typeof value.expectedVersion !== 'string' || !/^runtime-v1:[0-9a-f]{64}$/u.test(value.expectedVersion)
      || !value.updates || typeof value.updates !== 'object' || Array.isArray(value.updates)
      || Object.keys(value.updates).length !== 2 || Object.keys(value.updates).some(key => !['workers', 'compactMaxBytes'].includes(key))
      || typeof value.updates.workers !== 'boolean' || !Number.isSafeInteger(value.updates.compactMaxBytes)
      || value.updates.compactMaxBytes < 4096 || value.updates.compactMaxBytes > 4194304)) throw new Error('Invalid Runtime configuration')
    return { action, revision, ...(action === 'runtime' ? { expectedVersion: value.expectedVersion, updates: { ...value.updates } } : {}) }
  }
  const directoryAction = ['init', 'import'].includes(action)
  const configAction = action === 'config' || action === 'model'
  if (!directoryAction && !configAction && !['select', 'repair', 'remove', 'open', 'config-read'].includes(action)) throw new Error('Unknown management action')
  if (configAction) {
    const keys = Object.keys(value)
    const field = action === 'config' ? 'updates' : 'selection'
    if (keys.length !== 5 || keys.some(key => !['action', 'revision', 'botId', 'expectedVersion', field].includes(key))
      || !Number.isSafeInteger(revision) || revision < 0
      || typeof value.botId !== 'string' || !/^bot-[0-9a-f-]+$/u.test(value.botId)
      || typeof value.expectedVersion !== 'string' || !(action === 'config' ? /^config-v1:[0-9a-f]{64}$/u : /^model-v1:[0-9a-f]{64}$/u).test(value.expectedVersion)
      || !value[field] || typeof value[field] !== 'object' || Array.isArray(value[field])) {
      throw new Error('Invalid management request')
    }
    if (action === 'config' && Object.keys(value.updates).some(key => !Object.hasOwn(workspaceDefaults, key)
      || value.updates[key] !== null && !['string', 'number'].includes(typeof value.updates[key]))) throw new Error('Invalid management request')
    if (action === 'model' && (Object.keys(value.selection).some(key => !['provider', 'model', 'reasoningEffort'].includes(key))
      || ['provider', 'model'].some(key => typeof value.selection[key] !== 'string' || !value.selection[key] || value.selection[key].length > 512 || /[\0\r\n]/u.test(value.selection[key]))
      || value.selection.reasoningEffort !== undefined && (typeof value.selection.reasoningEffort !== 'string' || !value.selection.reasoningEffort || value.selection.reasoningEffort.length > 128 || /[\0\r\n]/u.test(value.selection.reasoningEffort)))) throw new Error('Invalid management request')
    return { action, revision, botId: value.botId, expectedVersion: value.expectedVersion, [field]: { ...value[field] } }
  }
  const field = directoryAction ? 'directory' : 'botId'
  if (Object.keys(value).length !== 3 || Object.keys(value).some(key => !['action', 'revision', field].includes(key)) || !Object.hasOwn(value, field)
    || !Number.isSafeInteger(revision) || revision < 0
    || typeof value[field] !== 'string' || !value[field].trim() || value[field].length > 4096 || /[\0\r\n]/u.test(value[field])
    || !directoryAction && !/^bot-[0-9a-f-]+$/u.test(value[field])) throw new Error('Invalid management request')
  return { action, revision, [field]: value[field] }
}

// Keep wire metadata aligned with the dependency-free browser factory.
export const managementDescriptors = ['snapshot', 'execute'].map(method => ({
  id: `dsh-mbot/management/${method}/2`, service: 'mbotManagement', namespace: 'mbotManagement', method,
  invocation: { kind: 'direct' },
  parameters: method === 'snapshot' ? [] : [{ name: 'request', wire: 'request', source: 'json',
    codec: { mode: 'strict', typeSymbol: 'dsh-mbot#ManagementRequest', create: () => ({ parse: managementRequest }) } }],
  cancellation: { parameter: 'signal' }, result: { mode: 'src-json' },
}))

function ownerOnly(ctx) {
  // Undefined is a trusted in-process service call; every Remote call has a principal.
  if (ctx.invocation && ctx.invocation.peer.principal.kind !== 'owner') throw new Error('MBot management requires the Host owner')
}

/** Only the content fence is derived from raw bytes; browser values are redacted. */
async function presentConfig(bot, snapshot) {
  const fields = {}
  for (const [key, fallback] of Object.entries(workspaceDefaults)) {
    const stored = snapshot.values[key] ?? ''
    const value = snapshot.effective[key].value
    const safeStored = await redact(stored, bot.workspacePath)
    fields[key] = { stored: safeStored, value: typeof value === 'string' ? await redact(value, bot.workspacePath) : value,
      source: snapshot.effective[key].source, default: fallback, masked: stored !== safeStored }
  }
  return { botId: bot.botId, version: snapshot.version, fields }
}

/** Observational diagnostics: never resolve/create an Agent or change a binding. */
export async function inspectBot(host, bot, signal) {
  const issues = []
  const issue = (code, message) => issues.push({ code, message })
  try {
    if (await realpath(bot.workspacePath) !== bot.workspacePath) issue('data-moved', 'Data directory no longer matches its registered canonical path')
    await access(join(bot.workspacePath, '.mbot', 'config'))
    await access(join(bot.workspacePath, '.git'))
  } catch { issue('data-missing', 'Data repository is missing or inaccessible; restore its original directory before repair') }
  signal?.throwIfAborted()
  if (!nativeBindingAvailable(host)) issue('native-unavailable', 'Native controllers or MBot Runtime are unavailable in this Host')
  if (bot.binding?.state !== 'ready') issue('binding-incomplete', bot.binding?.error || 'Main Session binding needs repair')
  const registry = host.ctx.get('workspaceRegistry')
  if (registry) {
    const workspace = bot.workspaceId && registry.get(bot.workspaceId)
    if (!workspace) issue('workspace-missing', 'Native workspace is missing; repair its binding')
    else if (workspace.path !== bot.workspacePath) issue('workspace-mismatch', 'Native workspace points at a different directory')
    else if (bot.mainSessionId && !workspace.sessionIds.includes(bot.mainSessionId)) issue('membership-missing', 'Main Session is detached from its workspace; repair its binding')
    if (bot.mainSessionId && registry.archivedSessionIds.includes(bot.mainSessionId)) issue('session-archived', 'Main Session is archived; restore it in DSH before opening or repairing')
  }
  const sessionId = bot.mainSessionId ?? bot.binding?.pendingSessionId
  const persistence = host.ctx.get('sessionPersistence')
  if (sessionId && persistence) {
    try {
      const { snapshot } = await statNativeSession(host.ctx, sessionId, { signal })
      if (!snapshot) issue('session-missing', 'Native Session is missing; inspect its history and repair explicitly')
      else if (snapshot.header.id !== sessionId || snapshot.header.cwd !== bot.workspacePath || snapshot.header.origin === 'subagent') issue('session-mismatch', 'Native Session identity, directory or ownership does not match')
      else if (snapshot.formatStatus === 'migration-required') issue('session-migration', 'Native Session format requires migration in DSH')
    } catch (error) {
      signal?.throwIfAborted()
      issue('session-unreadable', await redact(error.message ?? String(error), bot.workspacePath))
    }
  } else if (sessionId) issue('session-unverified', 'Native persistence is unavailable; Session existence could not be checked')
  else issue('session-unbound', 'No main Session has been bound yet')
  return { botId: bot.botId, status: issues.length ? 'attention' : 'ready', issues }
}

export class MBotManagement extends TypertRemoteService {
  static inject = ['mbot', 'typert']
  constructor(ctx) {
    super(ctx, 'mbotManagement')
    ctx.typert.register({ package: 'dsh-mbot', face: 'host', schemas: [],
      model: { services: [], events: [], objects: [] }, invocations: managementDescriptors })
  }

  async snapshot(signal) {
    ownerOnly(this.ctx)
    signal?.throwIfAborted()
    const host = this.ctx.mbot, registry = host.registry()
    const diagnostics = [], configurations = []
    for (const bot of registry.bots) {
      diagnostics.push(await inspectBot(host, bot, signal))
      try { configurations.push(await presentConfig(bot, workspaceConfigSnapshot(bot.workspacePath, process.env))) }
      catch (error) { configurations.push({ botId: bot.botId, error: await redact(error.message ?? String(error), bot.workspacePath) }) }
    }
    signal?.throwIfAborted()
    if (host.closed || !isDeepStrictEqual(host.registry(), registry)) throw new Error('Bot registry changed; refresh the panel')
    return { registry, diagnostics, configurations, runtimeConfiguration: runtimeConfiguration(this.ctx) }
  }

  async execute(input, signal) {
    ownerOnly(this.ctx)
    const request = managementRequest(input)
    signal?.throwIfAborted()
    const host = this.ctx.mbot, { action, revision, botId, directory, updates, expectedVersion, selection } = request
    if (action === 'runtime' || action === 'runtime-read') {
      try {
        const configuration = await host.manage(async () => {
          const verify = () => {
            signal?.throwIfAborted()
            if (host.closed || host.registry().revision !== revision) throw new Error('Bot registry changed; reload before saving')
          }
          verify()
          return action === 'runtime-read' ? runtimeConfiguration(this.ctx) : updateRuntimeConfiguration(this.ctx, updates, expectedVersion, verify)
        })
        return { ok: true, text: 'Runtime configuration saved/read through DSH', runtimeConfiguration: configuration }
      } catch (error) { return { ok: false, text: error.message ?? String(error) } }
    }
    let workspace = botId ? host.bot({ botId }).workspacePath : host.workspace({ workspace: directory })
    try {
      if (action === 'init') {
        const result = await host.initialize(directory, { revision, signal })
        return { ok: result.exitCode === 0, text: `${result.stdout}${result.stderr}` }
      }
      if (['config', 'config-read', 'model'].includes(action)) {
        const { target, updated } = await host.manage(async () => {
          const verify = () => {
            signal?.throwIfAborted()
            if (host.closed) throw new Error('MBot Host is disposed')
            if (host.registry().revision !== revision) throw new Error('Bot registry changed; reload before saving')
          }
          verify()
          const target = host.bot({ botId })
          const runtime = host.ctx.get('mbotRuntime')
          let updated
          if (action === 'config-read') {
            updated = { configuration: await presentConfig(target, await readWorkspaceConfiguration(target.workspacePath, { signal })),
              models: await modelConfiguration(host, signal), mainModel: mainModelState(runtime, target) }
            verify()
          } else if (action === 'model') {
            if (!runtime) throw new Error('Native MBot Runtime is unavailable')
            updated = { mainModel: await runtime.selectMainModel(botId, selection, expectedVersion, { signal, verify }) }
          } else {
            const save = (_bot, nativeSignal = signal) => updateWorkspaceConfig(target.workspacePath, updates, { signal: nativeSignal, expectedVersion, verify })
            // Data-only headless Hosts retain the independent core entry point.
            if (!runtime && botSessionIds(host.registry(), target).length) throw new Error('Native MBot Runtime is unavailable; owned Session configuration cannot be edited')
            updated = runtime ? await runtime.configurationMaintenance(botId, save, { signal }) : await save()
            const configuration = await presentConfig(target, updated)
            updated = { changed: updated.changed, commit: updated.commit, version: updated.version, configuration,
              effective: Object.fromEntries(Object.entries(configuration.fields).map(([key, field]) => [key, { value: field.value, source: field.source }])) }
          }
          return { target, updated }
        })
        return {
          ok: true,
          text: action === 'config-read' ? `configuration: ${target.name}` : action === 'model' ? `model: ${target.name}`
            : updated.changed ? `config: ${target.name} (${updated.commit.slice(0, 12)})` : `config: ${target.name} unchanged`,
          botId: target.botId,
          registryRevision: revision,
          ...await redactValue(updated, target.workspacePath),
        }
      }
      let bot
      if (action === 'import') {
        bot = await host.importBot(directory, { revision, signal })
        workspace = bot.workspacePath
        // Import persists first; a native failure leaves the identity available for repair.
        if (nativeBindingAvailable(host)) bot = await host.ensureBinding(bot.botId, { signal, revision: host.registry().revision })
      } else if (action === 'select') bot = await host.selectBot(botId, { revision, signal })
      else if (action === 'repair') bot = await host.ensureBinding(botId, { revision, signal })
      else if (action === 'open') bot = await host.resolveMainSession(botId, { revision, signal })
      else {
        await host.removeBot(botId, { revision, signal })
        return { ok: true, text: 'Bot removed. Data, history and retired Session ownership are retained.' }
      }
      return { ok: true, text: `${action}: ${bot.name}`, botId: bot.botId,
        ...(action === 'open' ? { sessionId: bot.mainSessionId } : {}) }
    } catch (error) {
      return { ok: false, text: await redact(error.message ?? String(error), workspace),
        ...(action === 'model' ? { mainModel: await redactValue(mainModelState(host.ctx.get('mbotRuntime'), host.bot({ botId })), workspace) } : {}) }
    }
  }
}
