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
