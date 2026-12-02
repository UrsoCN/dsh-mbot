#!/usr/bin/env node
// Compatibility CLI for historical audit callers; managed recovery calls core directly.
import { runtimeRecoveryData } from '../plugin/runtime-recovery-data.js'
try {
  const [flag, file, workspace, commit] = process.argv.slice(2)
  const mode = flag?.replace(/^--/u, '')
  let input
  if (mode === 'audit-input') {
    process.stdin.setEncoding('utf8')
    let data = ''; for await (const chunk of process.stdin) data += chunk
    input = JSON.parse(data)
  }
  await runtimeRecoveryData({ mode, file, workspace, commit, input })
} catch (error) {
  process.stderr.write(`mbot: ${error.code ? 'Runtime recovery proof could not be validated' : error.message}\n`)
  process.exitCode = 1
}
