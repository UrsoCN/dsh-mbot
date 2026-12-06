// Native discriminator survives missing context and prevents historical downgrade.
import { isDeepStrictEqual } from 'node:util'
import { validateContract } from './contract.js'
export const journalNativeType = 'plugin:mbot/journal-contract'
export function verifyNativeJournal(meta, events) {
  const markers = events.filter(event => event.type === journalNativeType)
  if (!markers.length) return // Low-level data bridge callers have no native Agent.
  const marker = markers[0].data
  validateContract(marker.journalContract)
  if (markers.length !== 1 || markers[0].ignorable !== true || marker.schemaVersion !== 1 || marker.runId !== meta.run_id
    || marker.botId !== meta.runtime?.bot_id || marker.sessionId !== meta.runtime.session_id || marker.turn !== meta.runtime.turn
    || !isDeepStrictEqual(marker.journalContract, meta.runtime.journal_contract)
    || !isDeepStrictEqual(marker.journalProof, meta.runtime.journal_proof)) throw new Error('Native journal contract cannot be dropped or downgraded')
}
