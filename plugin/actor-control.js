// Native event/ownership interpretation stays at the Host boundary.
import { controlActor } from '../core/transaction/actor.js'
import { validateOwnership } from './recovery-proof.js'
import { workerProof } from './worker-proof.js'

export async function runActorControl(options) {
  try {
    return await controlActor(options, { validateOwnership, workerProof })
  } catch (error) {
    if (error.code || error instanceof SyntaxError) throw new Error('Actor inputs are unavailable or invalid')
    throw error
  }
}
