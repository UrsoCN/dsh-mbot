#!/usr/bin/env node
// Compatibility entry for legacy callers holding descriptor 8/9 locks.
import { withRepoDescriptors } from '../core/repo/lock-context.js'
import { maintenanceProtocol } from '../plugin/maintenance-protocol.js'
const [workspace, mode, inputBytes, memoryLines, memoryChars, soulChars, wikiLines, timeout] = process.argv.slice(2)
const limits = Object.fromEntries(Object.entries({ inputBytes, memoryLines, memoryChars, soulChars, wikiLines }).map(([key, value]) => [key, Number(value)]))
try {
  process.exitCode = await withRepoDescriptors(workspace, [8, 9], () => maintenanceProtocol({ workspace, mode, limits, timeout,
    stdin: process.stdin, stdout: process.stdout, stderr: process.stderr, onTimeout: () => process.exit(1) }))
} catch (error) { process.stderr.write(`mbot: ${error.message}\n`); process.exitCode = 1 }
