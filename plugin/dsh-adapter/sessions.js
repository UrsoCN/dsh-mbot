import { interruptedTurnClosers } from '@deepseek-ai/dsh-session'
// Native entity resolution and persistence boundaries. No alternative Agent or queue.

/** Resolve only; native errors retain their identity and never trigger creation. */
export async function resolveNativeAgent(ctx, sessionId) {
  const controller = ctx.get('sessionController')
  if (!controller) throw new Error('Native Session Controller is unavailable in this Host')
  const resolved = await controller.resolveAgent(sessionId)
  if ('error' in resolved) throw resolved.error
  return resolved.agent
}

/** Main provisioning is the only path allowed to create on exact not-found. */
export async function provisionNativeMain(ctx, { workspaceId, sessionId }) {
  const controller = ctx.get('sessionController')
  if (!controller) throw new Error('Native Session Controller is unavailable in this Host')
  let resolved = await controller.resolveAgent(sessionId)
  let newlyCreated = false
  if ('error' in resolved) {
    if (resolved.error.code !== 'session/not-found') throw resolved.error
    const result = await controller.create({ workspaceId, sessionId })
    if (result.sessionId !== sessionId) throw new Error(`DSH created unexpected Session ${result.sessionId}; reserved ${sessionId} retained for repair`)
    newlyCreated = true
    resolved = await controller.resolveAgent(sessionId)
    if ('error' in resolved) throw resolved.error
  }
  return { agent: resolved.agent, newlyCreated }
}

/** stat is observational: no resolve, writer handle, migration, or flush. */
export async function statNativeSession(ctx, sessionId, options) {
  const persistence = ctx.get('sessionPersistence')
  if (!persistence) return { available: false, snapshot: undefined }
  return { available: true, snapshot: await persistence.stat(sessionId, options) }
}

/** Return a detached header only after closing the native read handle. */
export async function readColdSessionHeader(ctx, sessionId) {
  const persistence = ctx.get('sessionPersistence')
  if (!persistence) throw new Error('Native Session persistence is unavailable in this Host')
  const handle = await persistence.open(sessionId, 'read')
  try { return structuredClone(handle.header) }
  finally { await handle.close() }
}

/** Hold an interrupted child writer through its parent's Git/native settlement. */
export async function acquireRecoveryWorkerWriter(ctx, journal, actor, signal, verifyPrefix) {
  const persistence = ctx.get('sessionPersistence')
  if (!persistence) throw new Error('Worker recovery requires native Session persistence')
  const handle = await persistence.open(actor.sessionId, 'write', { signal })
  try {
    const header = handle.header
    if (header.origin !== 'subagent' || header.parentSession !== journal.sessionId || header.cwd !== journal.workspace
      || header.delegationDepth !== 1 || header.isSeeded === true || handle.inheritedEventCount !== 0) throw new Error('Worker recovery Session assignment changed')
    const loaded = await handle.read(0, undefined, { signal })
    await verifyPrefix(journal, actor, { session: header, events: loaded.events })
    // The public repair fold used by Agent.resume; never create/reactivate an Agent.
    const closers = interruptedTurnClosers(loaded.events)
    if (closers.length) await handle.append(closers)
    const read = await handle.read(0, undefined, { signal })
    return { log: { session: structuredClone(header), inheritedEventCount: handle.inheritedEventCount, events: read.events },
      dispose: () => handle.close() }
  } catch (error) {
    await handle.close().catch(() => {})
    throw error
  }
}

/** Cold retirement writers belong to one reversible registry-save operation. */
export class NativeRetirementWriters {
  constructor(ctx) { this.ctx = ctx; this.handles = [] }
  async hold(sessionId, signal) {
    const persistence = this.ctx.get('sessionPersistence')
    if (!persistence) throw new Error('Cold Bot removal requires native Session persistence')
    const handle = await persistence.open(sessionId, 'write', { signal })
    this.handles.push(handle)
    return handle.header
  }
  async close() { await Promise.all(this.handles.map(handle => handle.close())) }
}
