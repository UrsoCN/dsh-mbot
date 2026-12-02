#!/usr/bin/env node
// Explicit regeneration only: actual versioned CLI writes, scripted model, frozen Git bundles.
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, readFile, rm, cp, access } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
const repo = fileURLToPath(new URL('../', import.meta.url))
const output = resolve(process.argv[2] ?? join(repo, 'tests/fixtures/historical-repos'))
const versions = [['0.1.0', 'v0.1.0'], ['0.2.0-rc.1', 'v0.2.0-rc.1'], ['dev', '6af582ffd16be8f1cbafe89d0ad4f4bef3850cbb']]
const hash = value => createHash('sha256').update(value).digest('hex')
for (const file of ['manifest.json', ...versions.map(([label]) => `${label}.bundle`)]) {
  try { await access(join(output, file)); throw new Error('Frozen or partial fixture exists; choose a new output directory') }
  catch (error) { if (error.code !== 'ENOENT') throw error }
}
await mkdir(output, { recursive: true })
const root = await mkdtemp('/tmp/mbot-historical-generation.')
let completed = false
const manifest = { schemaVersion: 1, generatedAt: new Date().toISOString(), model: 'local scripted headless fixture; no external model', repositories: [] }
try {
  const fake = join(root, 'scripted-dsh')
  const model = await readFile(join(repo, 'tests/historical-model.mjs'))
  await writeFile(fake, model, { mode: 0o700 })
  manifest.modelHash = hash(model)
  for (const [label, ref] of versions) {
    const sourceCommit = execFileSync('git', ['rev-parse', `${ref}^{commit}`], { cwd: repo, encoding: 'utf8' }).trim()
    const framework = join(root, label, 'framework'), workspace = join(root, label, 'data')
    await mkdir(framework, { recursive: true })
    execFileSync('tar', ['-xf', '-', '-C', framework], { input: execFileSync('git', ['archive', sourceCommit], { cwd: repo, maxBuffer: 64 * 1024 * 1024 }) })
    const env = { PATH: `${join(framework, 'bin')}:${process.env.PATH}`, HOME: process.env.HOME,
      DSH_HOME: join(root, label, 'dsh'), XDG_CONFIG_HOME: join(root, label, 'config'), XDG_DATA_HOME: join(root, label, 'xdg-data'),
      XDG_CACHE_HOME: join(root, label, 'cache'), XDG_STATE_HOME: join(root, label, 'state'), MBOT_STATE_DIR: join(root, label, 'state/mbot'),
      MBOT_DSH: fake, LANG: 'C.UTF-8', TZ: 'UTC',
      GIT_AUTHOR_NAME: 'MBot historical fixture', GIT_COMMITTER_NAME: 'MBot historical fixture',
      GIT_AUTHOR_EMAIL: 'historical@example.invalid', GIT_COMMITTER_EMAIL: 'historical@example.invalid' }
    const commands = []
    const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-C', workspace, ...args], { env, encoding: 'utf8' }).trim()
    const cli = (program, ...args) => {
      const input = program === 'botctl' && args[0] === 'task' && args[1] === 'result' ? 'Historical task result authored through the versioned CLI.\n' : undefined
      const stdout = execFileSync(join(framework, 'bin', program), ['-C', workspace, ...args], { env, input, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
      commands.push({ program, args, exitCode: 0, ...(input ? { stdinHash: hash(input) } : {}), stdoutHash: hash(stdout), head: git('rev-parse', 'HEAD') })
      return stdout
    }
    cli('mbot', 'init', workspace)
    await mkdir(join(workspace, 'bots/researcher'), { recursive: true })
    for (const name of ['SOUL.md', 'MEMORY.md']) await cp(join(workspace, 'bots/chief', name), join(workspace, 'bots/researcher', name))
    for (const name of ['AGENTS.md', 'bots/researcher/SOUL.md']) {
      const path = join(workspace, name)
      await writeFile(path, await readFile(path, 'utf8') + '\nHistorical user-authored customization; preserve verbatim.\n')
    }
    git('add', 'AGENTS.md', 'bots/researcher'); git('commit', '-qm', 'human: customize historical fixture')
    const preserved = Object.fromEntries(await Promise.all(['AGENTS.md', 'bots/researcher/SOUL.md', 'bots/researcher/MEMORY.md'].map(async path => [path, hash(await readFile(join(workspace, path)))])))
    const task = cli('botctl', 'board', 'add', 'Historical archived task', '--owner', 'researcher').trim()
    cli('botctl', 'task', 'result', task, '--as', 'researcher')
    cli('botctl', 'board', 'set', task, 'done')
    cli('mbot', 'archive')
    cli('botctl', 'boot', 'researcher')
    cli('mbot', 'run', 'chief', 'Historical fixture conversation')
    cli('mbot', 'dream')
    cli('botctl', 'lint')
    let domain
    if (label === 'dev') {
      const scope = { botId: 'bot-10000000-0000-4000-8000-000000000001', conversationId: 'conversation-10000000-0000-4000-8000-000000000002',
        conversationKey: `domain:${'c'.repeat(64)}`, sessionId: 'session-10000000-0000-4000-8000-000000000003', visibility: 'group', accessHash: 'd'.repeat(64) }
      const prefix = `memory/conversations/${scope.conversationId}`
      await mkdir(join(workspace, prefix), { recursive: true })
      await mkdir(join(workspace, 'memory/shared'), { recursive: true })
      const documents = { [`${prefix}/AGENTS.md`]: '# Historical published protocol\n\nStay within the explicit domain view.\n',
        [`${prefix}/SOUL.md`]: '# Historical domain persona\n', [`${prefix}/MEMORY.md`]: '# Historical domain memory\n\n- Scoped historical fact.\n',
        'memory/shared/facts.md': '# Shared facts\n\n- Historical published reference.\n' }
      const view = { schemaVersion: 1, botId: scope.botId, conversationId: scope.conversationId, conversationKey: scope.conversationKey, role: 'chief',
        protocol: `${prefix}/AGENTS.md`, soul: `${prefix}/SOUL.md`, memory: [`${prefix}/MEMORY.md`, 'memory/shared/facts.md'], references: [] }
      documents[`${prefix}/VIEW.json`] = JSON.stringify(view, null, 2) + '\n'
      for (const [path, text] of Object.entries(documents)) await writeFile(join(workspace, path), text)
      git('add', 'memory'); git('commit', '-qm', 'human: publish historical domain view')
      const { readDomainView } = await import(pathToFileURL(join(framework, 'core/conversation/profile.js')))
      const validated = readDomainView(workspace, git('rev-parse', 'HEAD'), scope, 'chief')
      if (validated.documents.length !== 4) throw new Error('Historical published view did not verify')
      domain = { scope, role: 'chief', publication: git('rev-parse', 'HEAD') }
      for (const path of Object.keys(documents)) preserved[path] = hash(await readFile(join(workspace, path)))
      cli('botctl', 'lint')
    }
    if (git('status', '--porcelain')) throw new Error('Historical CLI left dirty data')
    const file = `${label}.bundle`, bundle = join(output, file)
    execFileSync('git', ['-C', workspace, 'bundle', 'create', bundle, '--all'], { env })
    manifest.repositories.push({ label, sourceCommit, bundle: file, bundleHash: hash(await readFile(bundle)), head: git('rev-parse', 'HEAD'),
      commits: git('rev-list', '--reverse', 'HEAD').split('\n'), commands, preserved, ...(domain ? { domain } : {}) })
  }
  await writeFile(join(output, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
  completed = true
  console.log(`Historical repositories frozen: ${output}`)
} finally { if (completed) await rm(root, { recursive: true, force: true }); else console.error(`Failed generation preserved: ${root}`) }
