import { isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { homedir } from 'node:os'
import { resolveDshPackage } from './compat.js'

export function defaultSessionRoot(env = process.env) {
  let home = env.DSH_HOME?.trim() ? env.DSH_HOME : join(homedir(), '.dsh')
  if (home === '~') home = homedir()
  else if (home.startsWith('~/') || home.startsWith('~\\')) home = join(homedir(), home.slice(2))
  return join(resolve(home), 'sessions')
}

/** Resolve the installed Harness, without evaluating shell text or profile code. */
export async function nativeSdk(command = process.env.MBOT_DSH || 'dsh') {
  const resolved = await resolveDshPackage(command)
  if (!resolved.verified) throw new Error(`Readonly migration requires a verified Harness SDK (${resolved.version} is not verified)`)
  return resolved.require
}

/** Native read handles never acquire a Session writer, append, flush or resume. */
export async function openNativeRead(sessionId, options = {}) {
  const root = options.sessionRoot ?? defaultSessionRoot()
  if (typeof root !== 'string' || !isAbsolute(root) || /[\0\r\n]/u.test(root)) throw new Error('Native session root must be an absolute single-line directory')
  const require = await nativeSdk(options.dsh)
  const [{ Context }, Sessions, Persistence] = await Promise.all([
    import(pathToFileURL(require.resolve('@deepseek-ai/cordis')).href),
    import(pathToFileURL((() => { try { return require.resolve('@deepseek-ai/dsh-session-store') } catch { return require.resolve('@deepseek-ai/dsh-session') } })()).href),
    import(pathToFileURL(require.resolve('@deepseek-ai/dsh-session-persistence-jsonl')).href),
  ])
  const ctx = new Context()
  let handle
  try {
    await ctx.plugin(Sessions.default ?? Sessions)
    await ctx.plugin(Persistence, { root, compression: 'zstd' })
    handle = await ctx.sessionPersistence.open(sessionId, 'read', { signal: options.signal })
    const read = await handle.read(0, undefined, { signal: options.signal })
    return { log: { session: handle.header, inheritedEventCount: handle.inheritedEventCount, events: read.events },
      close: async () => { try { await handle.close() } finally { await ctx.fiber.dispose() } } }
  } catch (error) {
    await handle?.close().catch(() => {})
    await ctx.fiber.dispose()
    throw error
  }
}

// Prefer the Host peer SDK; standalone readers fall back only on exact missing-package.
let sessionSdk
export async function nativeSessionSdk() {
  return sessionSdk ??= import('@deepseek-ai/dsh-session-store').catch(async error => {
    if (error.code !== 'ERR_MODULE_NOT_FOUND' || !error.message.includes("package '@deepseek-ai/dsh-session-store'")) throw error
    const sdk = await nativeSdk()
    const target = (() => { try { return sdk.resolve('@deepseek-ai/dsh-session-store') } catch { return sdk.resolve('@deepseek-ai/dsh-session') } })()
    return import(pathToFileURL(target).href)
  })
}
