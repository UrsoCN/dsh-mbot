#!/usr/bin/env node
// Compatibility CLI; all domain transaction operations live in core.
import { readDomainJson, buildDomainSnapshot, readDomainTransaction, executeDomainData, checkDomainCandidate } from '../core/transaction/domain.js'
import { validateDomainHeader } from '../core/conversation/profile.js'
import { candidatePath } from '../core/conversation/candidates.js'
try {
  const [mode, file, workspace, ...args] = process.argv.slice(2)
  let result, raw = false
  if (mode === '--validate-header') {
    const header = readDomainJson(file)
    if (header.conversation !== undefined) validateDomainHeader(header)
    else if ([3, 4, 5].includes(header.runtimeOwnership?.schemaVersion)) throw new Error('Domain writer contract requires conversation identity')
  } else if (mode === '--snapshot') {
    const [commit, role, ...values] = args
    if (values.length !== 4 || values.some(value => !/^[1-9][0-9]{0,8}$/u.test(value))) throw new Error('Invalid domain context budgets')
    const [memoryLines, memoryChars, soulChars, wikiLines] = values.map(Number)
    result = await buildDomainSnapshot(readDomainJson(file), workspace, commit, role, { memoryLines, memoryChars, soulChars, wikiLines })
  } else if (mode === '--guard') {
    checkDomainCandidate(file, workspace, args[0], args[1])
  } else if (mode === '--command' || mode === '--candidate-path') {
    const { journal, snapshot } = readDomainTransaction(file, workspace, { active: mode === '--command' })
    if (mode === '--candidate-path') {
      if (![5, 6].includes(journal.schemaVersion)) throw new Error('Readonly domain has no candidate path')
      result = candidatePath(journal.conversation, journal.runId); raw = true
    } else result = await executeDomainData(workspace, journal, snapshot, args)
  } else throw new Error('Invalid domain transaction operation')
  if (result !== undefined) process.stdout.write((raw ? result : JSON.stringify(result)) + '\n')
} catch (error) {
  process.stderr.write(`mbot: ${error.code ? 'Domain transaction input could not be verified' : error.message}\n`)
  process.exitCode = 1
}
