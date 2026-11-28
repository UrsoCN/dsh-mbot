// Build a reviewable tag artifact. This never pushes, creates a release or publishes to npm.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve, join } from 'node:path'

const args = process.argv.slice(2), options = {}
for (let i = 0; i < args.length; i += 2) {
  if (!['--tag', '--output'].includes(args[i]) || options[args[i]] !== undefined || !args[i + 1] || args[i + 1].startsWith('--')) {
    throw new Error('Usage: node ops/release-package.mjs --tag vVERSION --output NEW_DIRECTORY')
  }
  options[args[i]] = args[i + 1]
}
if (!options['--tag'] || !options['--output']) throw new Error('Release tag and a new output directory are required')
const root = process.cwd(), output = resolve(options['--output'])
if (output === root || output.startsWith(root + '/')) throw new Error('Release output must be outside the working tree')
const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
const lock = JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8'))
const tag = options['--tag']
if (pkg.name !== 'dsh-mbot' || !/^v[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/u.test(tag) || tag !== `v${pkg.version}`) {
  throw new Error('Release tag must exactly match the dsh-mbot package version')
}
if (lock.name !== pkg.name || lock.version !== pkg.version || lock.packages?.['']?.name !== pkg.name || lock.packages[''].version !== pkg.version) {
  throw new Error('Release package and lock versions disagree')
}
const git = (...args) => execFileSync('git', ['--no-replace-objects', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args],
  { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const commit = git('rev-parse', '--verify', 'HEAD^{commit}')
if (git('rev-parse', '--verify', `refs/tags/${tag}^{commit}`) !== commit) throw new Error('Release tag does not point to the checked-out commit')
if (git('status', '--porcelain', '--untracked-files=normal')) throw new Error('Release requires a clean working tree')
await mkdir(output)
const packs = JSON.parse(execFileSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', output],
  { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }))
const pack = packs[0], filename = `dsh-mbot-${pkg.version}.tgz`
if (packs.length !== 1 || pack.name !== pkg.name || pack.version !== pkg.version || pack.filename !== filename) throw new Error('Unexpected npm pack identity')
const paths = new Map(pack.files.map(file => [file.path, file]))
for (const file of ['package.json', 'README.md', 'TODO.md', 'DESIGN.md', 'PLUGIN.md', 'RELEASE_NOTE.md', 'AGENTS.md', 'LICENSE',
  'plugin/index.js', 'plugin/index.d.ts', 'plugin/runtime.js', 'plugin/runtime.d.ts', 'plugin/client.js', 'plugin/ipc.js',
  'core/repo/index.js', 'core/workspace/config.js', 'core/transaction/outcome.js', 'core/maintenance/index.js',
  'skills/mbot/SKILL.md',
  'bin/mbot', 'bin/botctl', 'cordis.patch.yml', 'templates/workspace/AGENTS.md', 'docs/README.md']) {
  if (!paths.has(file)) throw new Error(`Required release file is missing: ${file}`)
}
for (const file of ['bin/mbot', 'bin/botctl']) if (!(paths.get(file).mode & 0o111)) throw new Error(`Release entry is not executable: ${file}`)
for (const file of paths.keys()) {
  if (/(?:^|\/)(?:\.env(?:\.[^/]*)?|node_modules|\.git)(?:\/|$)|\.(?:tgz|log)$/u.test(file)) throw new Error(`Unexpected private or generated release file: ${file}`)
}
const archive = await readFile(join(output, filename))
const integrity = `sha512-${createHash('sha512').update(archive).digest('base64')}`
if (integrity !== pack.integrity) throw new Error('npm pack integrity does not match the archive bytes')
const sha256 = createHash('sha256').update(archive).digest('hex')
const manifest = { schemaVersion: 1, name: pkg.name, version: pkg.version, tag, commit, filename,
  bytes: archive.length, files: paths.size, sha256, integrity }
await writeFile(join(output, 'SHA256SUMS'), `${sha256}  ${filename}\n`, { flag: 'wx' })
await writeFile(join(output, 'release.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' })
console.log(JSON.stringify(manifest, null, 2))
