// Official native surface validation for standalone audit/maintenance helpers.
import { nativeSessionSdk } from './dsh-adapter/storage.js'
import { contextSnapshotType, contextHash, verifyContextCut } from './context-state.js'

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
