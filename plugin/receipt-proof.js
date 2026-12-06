import { journalNativeType } from '../core/journal/native.js'
import { proveTurnReceipt as current, pendingReceipt } from './turn-receipt.js'
import { proveTurnReceipt as historical } from './history/turn-receipt-v1-v6.js'
export { pendingReceipt }
export function proveTurnReceipt(input) {
  const stamped = input.events?.some(event => event.type === journalNativeType || event.type === 'plugin:mbot/context-snapshot' && (event.data.journalContract || event.data.journalProof))
  return (stamped ? current : historical)(input)
}
