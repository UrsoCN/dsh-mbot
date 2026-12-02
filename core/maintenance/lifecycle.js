// Shared maintenance orchestration. Ports own native identity, data locks and
// durable journal formats. A native replacement is irreversible even when its
// model fails; a model proposal can still be aborted before commit begins.
// Headless transactions capture their subprocess outcome in their own audit
// before staging and committing, including cancellation and failed proposals.
export async function runMaintenanceLifecycle(ports) {
  if (!['model', 'native', 'transaction'].includes(ports.execution)) throw new Error('Unknown maintenance execution contract')
  if (ports.failureSettlement !== undefined && (!['audit', 'recover'].includes(ports.failureSettlement) || !['native', 'transaction'].includes(ports.execution))) throw new Error('Unknown native failure settlement contract')
  let prepared, executed, committed, failure, entered = false, committing = false
  try {
    prepared = await ports.begin()
    if (prepared?.kind === 'empty') return { kind: 'empty', more: false }
    await ports.start(prepared)
    ports.checkCancellation()
    entered = true
    if (ports.execution !== 'model') {
      try { executed = await ports.execute(prepared) } catch (error) {
        if (ports.failureSettlement === 'recover') throw error
        failure = error
      }
    } else {
      executed = await ports.execute(prepared)
      ports.checkCancellation()
    }
    await ports.plan(prepared, executed)
    if (ports.execution === 'model') ports.checkCancellation()
    committing = true
    committed = await ports.commit()
    await ports.publish(committed)
    await ports.refresh()
    await ports.finish()
    if (failure) throw failure
    return ports.result ? await ports.result(prepared, executed, committed) : committed
  } catch (error) {
    if (ports.abort && prepared && !committing && (ports.execution === 'model' ? prepared.kind === 'prepared' : !entered)) {
      try {
        const aborted = await ports.abort()
        await ports.publish(aborted)
        await ports.finish()
      } catch { /* Lost ownership or unknown writes retain the original journal. */ }
    }
    throw error
  } finally { await ports.close() }
}

// Recovery never invokes a model or reapplies a native replacement. The native
// adapter may append only the closers certified by the original durable plan.
export async function recoverMaintenanceLifecycle(ports) {
  try {
    let result = await ports.recover()
    if (result.kind === 'native-pending') {
      if (!ports.closeNative) throw new Error('Maintenance recovery requires certified native closers')
      await ports.closeNative(result.closures)
      result = await ports.recover()
      if (result.kind === 'native-pending') throw new Error('Native maintenance recovery did not close its original result')
    }
    await ports.publish(result)
    await ports.refresh()
    await ports.finish()
    return ports.result ? await ports.result(result) : result
  } finally { await ports.close() }
}
