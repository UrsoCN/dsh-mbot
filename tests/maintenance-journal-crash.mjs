// Kill only this isolated fixture process at an actual publication/deletion
// syscall. Production has no fault-injection option or alternate verifier.
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [input, operation, crash, frameworkRoot] = process.argv.slice(2)
const { workspace, env, record } = JSON.parse(await fs.readFile(input, 'utf8'))
const rename = fs.rename, rm = fs.rm
let publications = 0
fs.rename = async (from, to) => {
  if (to.endsWith('/current.json')) {
    publications++
    if (crash === 'publish' || crash === 'republish' && publications === 2) process.kill(process.pid, 'SIGKILL')
  }
  if (crash === 'new-anchor' && to.endsWith('/current.contract.json')) process.kill(process.pid, 'SIGKILL')
  return rename(from, to)
}
fs.rm = async (file, options) => {
  if (crash === 'clear-current' && file.endsWith('/current.json')
    || crash === 'clear-anchor' && file.endsWith('/current.contract.json')) process.kill(process.pid, 'SIGKILL')
  return rm(file, options)
}
syncBuiltinESMExports()
const journal = await import(pathToFileURL(join(frameworkRoot, 'core/maintenance/journal.js')))
if (operation === 'write') await journal.writeMaintenanceJournal(workspace, record, env)
else if (operation === 'clear') await journal.clearMaintenanceJournal(workspace, env)
else throw new Error('Unknown fixture operation')
throw new Error('Expected syscall was not reached')
