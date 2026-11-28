import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, writeFile, chmod, rm } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

const script = fileURLToPath(new URL('../ops/release-package.mjs', import.meta.url))
test('release artifact binds exact tag and lock, checks package resources and hashes actual bytes', async t => {
  const root = await mkdtemp('/tmp/mbot-release-test.'), repo = join(root, 'repo'), output = join(root, 'release')
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(repo)
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Release fixture', GIT_COMMITTER_NAME: 'Release fixture',
    GIT_AUTHOR_EMAIL: 'release@example.invalid', GIT_COMMITTER_EMAIL: 'release@example.invalid', npm_config_cache: join(root, 'npm-cache') }
  delete env.GIT_CONFIG_COUNT
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo, env, encoding: 'utf8', stdio: 'pipe' }).trim()
  const pkg = { name: 'dsh-mbot', version: '0.2.0-rc.1', files: ['*.md', 'LICENSE', 'plugin', 'core', 'skills', 'bin', 'docs', 'templates', 'cordis.patch.yml'],
    scripts: { prepack: 'exit 91' } }
  const lock = { name: pkg.name, version: pkg.version, lockfileVersion: 3, packages: { '': { name: pkg.name, version: pkg.version } } }
  await writeFile(join(repo, 'package.json'), JSON.stringify(pkg))
  await writeFile(join(repo, 'package-lock.json'), JSON.stringify(lock))
  for (const file of ['README.md', 'TODO.md', 'DESIGN.md', 'PLUGIN.md', 'RELEASE_NOTE.md', 'AGENTS.md', 'LICENSE',
    'plugin/index.js', 'plugin/index.d.ts', 'plugin/runtime.js', 'plugin/runtime.d.ts', 'plugin/client.js', 'plugin/ipc.js',
    'core/repo/index.js', 'core/workspace/config.js', 'core/transaction/outcome.js', 'core/maintenance/index.js',
    'skills/mbot/SKILL.md',
    'bin/mbot', 'bin/botctl', 'cordis.patch.yml', 'templates/workspace/AGENTS.md', 'docs/README.md']) {
    await mkdir(dirname(join(repo, file)), { recursive: true }); await writeFile(join(repo, file), 'Release fixture\n')
  }
  for (const file of ['bin/mbot', 'bin/botctl']) await chmod(join(repo, file), 0o755)
  git('init', '--initial-branch=main'); git('add', '.'); git('commit', '-m', 'release fixture'); git('tag', 'v0.2.0-rc.1')
  const run = (tag = 'v0.2.0-rc.1', dir = output) => spawnSync(process.execPath, [script, '--tag', tag, '--output', dir], { cwd: repo, env, encoding: 'utf8' })
  let result = run('v0.2.0'); assert.notEqual(result.status, 0); assert.match(result.stderr, /exactly match/u)
  result = run('v0.2.0-rc.1', join(repo, 'release')); assert.notEqual(result.status, 0); assert.match(result.stderr, /outside the working tree/u)
  await writeFile(join(repo, 'package-lock.json'), JSON.stringify({ ...lock, version: '0.2.0' }))
  result = run(); assert.notEqual(result.status, 0); assert.match(result.stderr, /versions disagree/u)
  await writeFile(join(repo, 'package-lock.json'), JSON.stringify(lock))
  await writeFile(join(repo, 'private-draft.txt'), 'local change')
  result = run(); assert.notEqual(result.status, 0); assert.match(result.stderr, /clean working tree/u)
  await rm(join(repo, 'private-draft.txt'))
  result = run(); assert.equal(result.status, 0, result.stderr)
  const manifest = JSON.parse(await readFile(join(output, 'release.json'), 'utf8'))
  assert.equal(manifest.commit, git('rev-parse', 'HEAD')); assert.equal(manifest.tag, 'v0.2.0-rc.1')
  const bytes = await readFile(join(output, manifest.filename))
  assert.equal(manifest.sha256, createHash('sha256').update(bytes).digest('hex'))
  assert.equal(await readFile(join(output, 'SHA256SUMS'), 'utf8'), `${manifest.sha256}  ${manifest.filename}\n`)
  const packed = JSON.parse(execFileSync('tar', ['-xOf', join(output, manifest.filename), 'package/package.json'], { encoding: 'utf8' }))
  assert.equal(packed.version, pkg.version)
  result = run(); assert.notEqual(result.status, 0); assert.match(result.stderr, /EEXIST/u)
  await writeFile(join(repo, 'README.md'), 'changed after tag\n'); git('add', 'README.md'); git('commit', '-m', 'after tag')
  result = run(); assert.notEqual(result.status, 0); assert.match(result.stderr, /does not point/u)
  // Test the actual npm file selection, not just package.json declarations.
  await rm(join(repo, 'plugin/runtime.js')); pkg.version = '0.2.0-rc.2'
  lock.version = pkg.version; lock.packages[''].version = pkg.version
  await writeFile(join(repo, 'package.json'), JSON.stringify(pkg)); await writeFile(join(repo, 'package-lock.json'), JSON.stringify(lock))
  git('add', '-A'); git('commit', '-m', 'missing packaged Runtime'); git('tag', 'v0.2.0-rc.2')
  result = run('v0.2.0-rc.2', join(root, 'missing-resource')); assert.notEqual(result.status, 0); assert.match(result.stderr, /Required release file is missing: plugin\/runtime.js/u)
  await writeFile(join(repo, 'plugin/runtime.js'), 'Release fixture\n')
  await writeFile(join(repo, 'plugin/.env'), 'DISPOSABLE_FIXTURE=not-a-secret\n')
  pkg.version = '0.2.0-rc.3'; lock.version = pkg.version; lock.packages[''].version = pkg.version
  await writeFile(join(repo, 'package.json'), JSON.stringify(pkg)); await writeFile(join(repo, 'package-lock.json'), JSON.stringify(lock))
  git('add', '-A'); git('commit', '-m', 'private packaged file'); git('tag', 'v0.2.0-rc.3')
  result = run('v0.2.0-rc.3', join(root, 'private-resource')); assert.notEqual(result.status, 0); assert.match(result.stderr, /Unexpected private or generated release file/u)
})
