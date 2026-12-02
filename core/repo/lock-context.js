import { AsyncLocalStorage } from 'node:async_hooks'

const locks = new AsyncLocalStorage()

/** Scope inherited descriptors to this operation, never to a process-wide Bot. */
export async function withRepoDescriptors(workspace, descriptors, operation) {
  const contexts = new Map(locks.getStore())
  const parent = contexts.get(workspace)
  if (parent && !parent.active) throw new Error('Repository lock operation has ended')
  const scope = { descriptors: [...new Set([...(parent?.descriptors ?? []), ...descriptors])], active: true }
  contexts.set(workspace, scope)
  try { return await locks.run(contexts, operation) }
  finally { scope.active = false }
}

export function repoLockStdio(workspace) {
  const scope = locks.getStore()?.get(workspace)
  if (scope && !scope.active) throw new Error('Repository lock operation has ended')
  return ['ignore', 'pipe', 'pipe', ...(scope?.descriptors ?? [])]
}

export function repoLockDescriptors(workspace) {
  const scope = locks.getStore()?.get(workspace)
  if (!scope?.active) throw new Error('Repository locks are not held by this operation')
  return [...scope.descriptors]
}
