import { spawn } from 'node:child_process'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = dirname(dirname(fileURLToPath(import.meta.url)))
const cases = [
  'proc recovery evidence', 'recovery settles .* outcome once after a crash',
  'Runtime recovery', 'Worker recovery', 'failed Worker recovery',
  'actor boot stays at its assignment cut', 'actor close rejects late proxy',
  'a native Worker released before sealing', 'parent user stop joins a late native Worker',
  'native Workers enforce two concurrent tasks',
  'HostWriteProxy forwards', 'another Host waits',
  'IPC disposal drains', 'IPC lock rejects', 'losing the flock helper',
  'Runtime recovery after reload', 'cold Host restart restores',
  'graceful Host drain then real process restart',
  'management configuration uses native maintenance',
  'management diagnostics observe missing',
  'management config fencing',
  'concurrent Inbox and configuration edits',
].join('|')
async function run(args) {
  const child = spawn(process.execPath, args, { cwd: repo, env: process.env, stdio: 'inherit' })
  const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve) })
  if (code !== 0) throw new Error(`Combined recovery acceptance failed (${code})`)
}
await run(['--test', '--test-concurrency=1', `--test-name-pattern=${cases}`, 'tests/plugin.test.js', 'tests/runtime.test.js'])
// The dependency changed the persisted wire contract. Exercise its actual
// publication/clear crash windows, current proof rejection and frozen readers
// in the same locked entry point as the exact-PID recovery acceptance.
const journals = [
  'maintenance publication anchor', 'maintenance anchor authenticates',
  'current durable proof cannot become historical', 'unsettled historical journal',
  'delegated journal downgrade', 'isolated historical',
  'checkpoint capture failure after lease acquisition',
  'managed manual compact runs under barrier', 'sleep/wake blocks turns',
].join('|')
await run(['--test', '--test-concurrency=1', `--test-name-pattern=${journals}`,
  'tests/core.test.js', 'tests/plugin.test.js', 'tests/runtime.test.js'])
await run(['tests/recovery-entities.mjs'])
console.log('Combined recovery acceptance passed: /proc, current journal/proof and historical readers, writer ownership, Inbox/config, entities and real Host restart')
