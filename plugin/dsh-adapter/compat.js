// Consolidated DSH Host/SDK capability probing and version compatibility descriptor.
// Replaces scattered hardcoded rc.5 checks with explicit feature probing and clear diagnostics.
import { access, readFile, realpath } from 'node:fs/promises'
import { constants } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createRequire } from 'node:module'

// API/reader compatibility baseline; this is not a vulnerability certification.
export const VERIFIED_DSH_VERSIONS = Object.freeze(['0.2.2-rc.5'])

// These are required public contracts, not guesses based on method names.
// rc.5, alpha.2 and alpha.4 expose maintenance and send(message, ..., wakeup),
// but none exposes durable pause or wake of an existing Inbox without input.
export const DOMAIN_LIFECYCLE_BLOCKERS = Object.freeze([
  'Agent/Session-scoped exclusion of the global agent-instructions contributor',
  'Native pause that survives Host restart while preserving Inbox delivery',
  'Independent cold wake of the original Session Inbox without a new message',
])

/** Probe Cordis runtime context capabilities without assuming a single hardcoded SDK build. */
export function probeHostCapabilities(ctx) {
  const has = name => Boolean(ctx?.get?.(name))
  return Object.freeze({
    agents: has('agents'),
    sessions: has('sessions'),
    sessionQuery: has('sessionQuery'),
    sessionPersistence: has('sessionPersistence'),
    sessionController: has('sessionController'),
    workspaceRegistry: has('workspaceRegistry'),
    tools: has('tools'),
    commands: has('commands'),
    systemPrompt: has('systemPrompt'),
    subprocess: has('subprocess'),
    llm: has('llm'),
    subagents: has('subagents'),
    configEditor: has('configEditor'),
    profileContext: has('profileContext'),
    typert: has('typert'),
    // No verified public contract in the audited SDKs. In particular, an
    // arbitrary plugin's wakeSession() is not evidence of a native cold wake.
    // See docs/sdk-compatibility.md before adding support for a future SDK.
    coldWakeApi: false,
    nativePauseApi: false,
    scopedInstructionExclusion: false,
    publicDomainLifecycle: false,
    domainLifecycleBlockers: DOMAIN_LIFECYCLE_BLOCKERS,
  })
}

/** Resolve the installed DSH package root and check compatibility without evaluating shell code. */
export async function resolveDshPackage(command = process.env.MBOT_DSH || 'dsh') {
  if (typeof command !== 'string' || !command || /[\0\r\n]/u.test(command)) throw new Error('Invalid Harness executable')
  const choices = command.includes('/') ? [resolve(command)] : (process.env.PATH || '/usr/bin:/bin').split(':').map(dir => join(dir || '.', command))
  let executable
  for (const candidate of choices) {
    try { await access(candidate, constants.X_OK); executable = await realpath(candidate); break }
    catch (error) { if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes(error.code)) throw error }
  }
  if (!executable) throw new Error('Harness executable is unavailable; specify --dsh with the installed dsh path')
  let directory = dirname(executable)
  for (let level = 0; level < 8; level++) {
    const file = join(directory, 'package.json')
    try {
      const pkg = JSON.parse(await readFile(file, 'utf8'))
      if (pkg.name === '@deepseek-ai/dsh') {
        return { packageFile: file, version: pkg.version, verified: VERIFIED_DSH_VERSIONS.includes(pkg.version), require: createRequire(file) }
      }
    } catch (error) { if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error }
    const parent = dirname(directory)
    if (parent === directory) break
    directory = parent
  }
  throw new Error('Cannot resolve the native Harness SDK from its executable')
}
