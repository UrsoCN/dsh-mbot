#!/usr/bin/env node
// Compatibility CLI for historical scripts and isolated actor-context callers.
import { runActorControl } from '../plugin/actor-control.js'

const flag = process.argv[2]
const mode = flag === '--prepare-finalization' ? 'prepare-finalization'
  : flag === '--verify' ? 'verify' : flag === '--context' ? 'context' : 'control'
const [scratch, workspace] = process.argv.slice(mode === 'control' ? 2 : 3)
let request
try {
  if (mode === 'control') {
    process.stdin.setEncoding('utf8')
    let raw = ''; for await (const chunk of process.stdin) raw += chunk
    request = JSON.parse(raw)
  }
  const response = await runActorControl({ scratch, workspace, request, mode })
  if (response !== undefined) process.stdout.write(JSON.stringify(response) + '\n')
} catch (error) {
  const message = error.code || error instanceof SyntaxError ? 'Actor inputs are unavailable or invalid' : error.message
  if (mode !== 'control') { process.stderr.write(`mbot: ${message}\n`); process.exitCode = 1 }
  else process.stdout.write(JSON.stringify({ kind: 'actor-error', requestId: request?.requestId, error: message }) + '\n')
}
