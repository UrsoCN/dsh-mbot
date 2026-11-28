// Consolidated DSH Adapter: Session read/flush/fold/stat helpers.
import { appendPluginRecord, foldSurface } from '@deepseek-ai/dsh-session'

export { appendPluginRecord, foldSurface }

export async function readSessionLog(ctx, sessionId) {
  return ctx.sessionQuery.readSession(sessionId)
}

export async function readSessionSurface(ctx, sessionId) {
  return ctx.sessionQuery.readSurface(sessionId)
}

export async function flushSession(ctx, session) {
  return ctx.sessions.flush(session)
}

export async function statNativeSession(ctx, sessionId, options) {
  const persistence = ctx.get?.('sessionPersistence')
  if (!persistence) return { available: false, snapshot: undefined }
  const snapshot = await persistence.stat(sessionId, options)
  return { available: true, snapshot }
}

export async function resolveNativeAgent(ctx, sessionId) {
  const controller = ctx.get?.('sessionController')
  if (!controller) throw new Error('Native Session Controller is unavailable in this Host')
  const resolved = await controller.resolveAgent(sessionId)
  if ('error' in resolved) throw resolved.error
  return resolved.agent
}
