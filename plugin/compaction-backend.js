import BasicCompaction from '@deepseek-ai/dsh-compaction-basic'
import * as CompactCommand from '@deepseek-ai/dsh-command-compact'

/** Keep the official scoped service callable through its own Cordis injection. */
export async function ensureNativeCompaction(agent, cell) {
  if (cell.compactionSetup) await cell.compactionSetup
  else if (!cell.compactionFiber && !agent.ctx.get('compaction') && agent.ctx.get('tokenMeter')) {
    cell.compactionSetup = install(agent, cell)
    try { await cell.compactionSetup } finally { cell.compactionSetup = undefined }
  }
  return agent.ctx.get('compaction') ?? cell.compactionBackend
}

async function install(agent, cell) {
  const composition = agent.ctx.isolate('compaction')
  cell.compactionFiber = await composition.plugin(BasicCompaction)
  cell.compactionBinding = composition.inject(['compaction'], child => {
    const backend = { compactNow: (...args) => child.compaction.compactNow(...args) }
    cell.compactionBackend = backend
    child.effect(() => () => { if (cell.compactionBackend === backend) cell.compactionBackend = undefined })
  })
  await cell.compactionBinding
  if (agent.ctx.get('commands')) cell.compactionCommandFiber = await composition.plugin(CompactCommand)
}
