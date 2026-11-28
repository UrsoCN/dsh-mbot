// Official native surface validation for standalone audit/maintenance helpers.
import { pathToFileURL } from 'node:url'
import { nativeSdk } from './native-storage.js'
import { contextSnapshotType, contextHash, verifyContextCut } from './context-state.js'

let sessionSdk
async function nativeSessionSdk() {
  return sessionSdk ??= import('@deepseek-ai/dsh-session').catch(async error => {
    if (error.code !== 'ERR_MODULE_NOT_FOUND' || !error.message.includes("package '@deepseek-ai/dsh-session'")) throw error
    const sdk = await nativeSdk()
    return import(pathToFileURL(sdk.resolve('@deepseek-ai/dsh-session')).href)
  })
}

export async function verifyNativeContextCuts(log, snapshots) {
  if (log.inheritedEventCount !== 0 || !Array.isArray(log.events)
    || log.events.some((event, index) => event.seq !== index)) throw new Error('Context proof requires its complete ordered native Session')
  const { foldSurface } = await nativeSessionSdk()
  for (const reference of snapshots) {
    const event = log.events[reference.seq]
    if (event?.type !== contextSnapshotType || contextHash(event.data) !== reference.hash) throw new Error('Native context snapshot changed')
    verifyContextCut(event.data, log.events, foldSurface(log.events.slice(0, event.data.sourceCut.throughSeq + 1)).nodes)
  }
}
