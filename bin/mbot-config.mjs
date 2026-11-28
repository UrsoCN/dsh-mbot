#!/usr/bin/env node
// Temporary bridge for shell callers. Host callers import core/workspace/config.js.
import { readConfigFile, resolveWorkspaceConfig } from '../core/workspace/config.js'

try {
  const [operation, file, scope = 'workspace'] = process.argv.slice(2)
  if (!file || !['read', 'resolve'].includes(operation)) throw new Error('usage: mbot-config read|resolve <file> [user|workspace]')
  const values = await readConfigFile(file, scope)
  const output = operation === 'read' ? values
    : Object.fromEntries(Object.entries(resolveWorkspaceConfig(values, process.env)).map(([key, item]) => [key, item.value]))
  // NUL frames preserve even a caller's multiline environment value. The final
  // marker lets shell readers reject a failed/truncated bridge before assigning.
  process.stdout.write(Object.entries(output).map(([key, value]) => `${key}\0${value}\0`).join('') + 'MBOT_CONFIG_OK\0')
} catch (error) {
  process.stderr.write(`mbot: ${error.message}\n`)
  process.exitCode = 1
}
