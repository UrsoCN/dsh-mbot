// Genuine frozen writers for compatibility tests. Never transform a current journal.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, symlink, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
export const historicalSources = Object.freeze({
  v1: 'f82ad4ad6cedd495643f9f5739ebc75d8f0e0511',
  v2v6: '1fb87582802b7bdf6a3782b9f8808810f3eba47d',
})
export async function historicalJournalBridge(t, version = 'v2v6') {
  const source = historicalSources[version]
  assert.ok(source)
  const repository = fileURLToPath(new URL('../', import.meta.url))
  const present = execFileSync('git', ['-C', repository, 'ls-tree', '--name-only', source], { encoding: 'utf8' }).trim().split('\n')
  const paths = ['core', 'plugin', 'bin', 'lib', 'templates', 'prompts', 'package.json'].filter(path => present.includes(path))
  const archive = execFileSync('git', ['-C', repository, 'archive', source, '--', ...paths], { maxBuffer: 32 * 1024 * 1024 })
  const root = await mkdtemp('/tmp/mbot-historical-journal-source.')
  t.after(() => rm(root, { recursive: true, force: true }))
  execFileSync('tar', ['-x', '-C', root], { input: archive })
  await symlink(join(repository, 'node_modules'), join(root, 'node_modules'), 'dir')
  const writer = await import(pathToFileURL(join(root, 'plugin/turn.js')).href)
  return { root, source, maintenance: version === 'v2v6' ? await import(pathToFileURL(join(root, 'core/maintenance/journal.js')).href) : undefined, open: (mbot, bot, options) => writer.openTurn(mbot, root, bot, options),
    install: ctx => { ctx.mbot.beginTurn = options => writer.openTurn(ctx.mbot, root, ctx.mbot.bot(options), options) } }
}
