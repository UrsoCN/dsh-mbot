// Offline Hermes importer bridge: current initializer/lint, no Host or DSH imports.
import { readFileSync, writeFileSync, mkdirSync, chmodSync, readdirSync, lstatSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { createHash } from 'node:crypto'
import { initWorkspaceLocked, loadWorkspace } from '../core/workspace/index.js'
import { lintWorkspace } from '../core/workspace/lint.js'
import { acquireFlock } from '../core/repo/lock.js'
import { withRepoDescriptors } from '../core/repo/lock-context.js'
import { gitSync, safeRepoPathSync } from '../core/repo/index.js'

const frameworkRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const [action, data] = process.argv.slice(2)
const input = JSON.parse(readFileSync(0, 'utf8'))
if (!['create', 'verify'].includes(action) || !data || !input.files) throw new Error('Invalid bridge input')
function privateModes(root) {
  chmodSync(root, 0o700)
  for (const name of readdirSync(root)) {
    const path = join(root, name), info = lstatSync(path)
    if (info.isSymbolicLink()) throw new Error('Unexpected link')
    if (info.isDirectory()) privateModes(path)
    else chmodSync(path, 0o600)
  }
}
if (action === 'create') {
  await initWorkspaceLocked(data, { frameworkRoot, templateDir: join(frameworkRoot, 'templates/workspace'), env: process.env })
  const lock = await acquireFlock([join(data, '.mbot/lock'), join(data, '.mbot/botctl.lock')], { cwd: data })
  try {
    await withRepoDescriptors(data, lock.descriptors, () => {
      for (const [rel, body] of Object.entries(input.files)) {
        // Restrict the bridge to migration documents and configuration, never transaction/native files.
        if (!['MEMORY.md', 'bots/chief/MEMORY.md', 'bots/chief/SOUL.md', '.mbot/config', 'legacy-import.json'].includes(rel) &&
          !/^wiki\/legacy-hermes\/doc-\d{3}-\d{3}\.md$/u.test(rel)) throw new Error('Unsupported migration path')
        if (typeof body !== 'string') throw new Error('Invalid body')
        const path = safeRepoPathSync(data, rel)
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
        writeFileSync(path, body, { mode: 0o600 })
      }
      const { workspace, config } = loadWorkspace({ cliWorkspace: data, frameworkRoot, env: process.env })
      if (!lintWorkspace(workspace, config).ok) throw new Error('Migration lint failed')
      // Exact files, no broad add of private source archives or generated evaluation.
      gitSync(data, ['add', '--', ...Object.keys(input.files)], { env: process.env })
      gitSync(data, ['commit', '-q', '-m', 'human: import private Hermes reference documents'], { env: process.env })
    })
  } finally { await lock.release() }
  privateModes(data)
}
const { workspace, config } = loadWorkspace({ cliWorkspace: data, frameworkRoot, env: process.env })
if (!lintWorkspace(workspace, config).ok) throw new Error('Migration lint failed')
for (const [rel, body] of Object.entries(input.files)) {
  if (readFileSync(safeRepoPathSync(data, rel), 'utf8') !== body) throw new Error('Migration content changed')
}
if (gitSync(data, ['status', '--porcelain=v1', '--untracked-files=all']).trim()) throw new Error('Migration worktree changed')
const tracked = gitSync(data, ['ls-files', '-z']).split('\0').filter(Boolean)
if (tracked.some(rel => /(?:^|\/)(?:\.env(?:\.|$)|archives|evaluations)(?:\/|$)/u.test(rel) ||
  /^(?:transcripts|inbox|dream-reports)\//u.test(rel) && !rel.endsWith('/.gitkeep'))) throw new Error('Unexpected tracked private history')
const head = gitSync(data, ['rev-parse', 'HEAD']).trim()
const tree = gitSync(data, ['rev-parse', 'HEAD^{tree}']).trim()
const protocol = createHash('sha256').update(readFileSync(join(data, 'AGENTS.md'))).digest('hex')
if (protocol !== createHash('sha256').update(readFileSync(join(frameworkRoot, 'templates/workspace/AGENTS.md'))).digest('hex')) throw new Error('Migration protocol changed')
process.stdout.write(JSON.stringify({ head, tree, lint: 'passed', protocolSha256: protocol, nativeHistoryImported: false }))
