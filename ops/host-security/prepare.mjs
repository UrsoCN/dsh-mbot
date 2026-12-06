// Prepare two NEW isolated Hosts. Never operates on a live installation/profile.
import assert from 'node:assert/strict'
import { mkdir, writeFile, readFile, copyFile, rm, access, realpath } from 'node:fs/promises'
import { execFileSync, spawn } from 'node:child_process'
import { join, dirname } from 'node:path'
import { here, sha256, json, pins, patch, isolatedEnv, privateTmpPath, verifyHost } from './common.mjs'

process.umask(0o077)
const args = process.argv.slice(2)
assert.equal(args.length, 2, 'Usage: node ops/host-security/prepare.mjs --output /tmp/<new-directory>')
assert.equal(args[0], '--output')
const [major, minor] = process.versions.node.split('.').map(Number)
assert.ok(major > 24 || major === 24 && minor >= 9, 'This Host requires Node >=24.9.0')
const root = await privateTmpPath(args[1])
assert.ok(pins.files && Object.keys(pins.files).length === 8, 'Missing fixed preparation inputs')
for (const [file, hash] of Object.entries(pins.files)) assert.equal(sha256(await readFile(join(here, file))), hash, `Changed preparation input: ${file}`)
// Fail on existing directories, even when apparently empty. Leave failures for review.
await mkdir(root, { mode: 0o700 })
const env = isolatedEnv(root)
await writeFile(env.npm_config_userconfig, '')
await writeFile(env.npm_config_globalconfig, '')
async function run(command, argv, cwd, log) {
  const output = []
  await new Promise((accept, reject) => {
    const child = spawn(command, argv, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    child.stdout.on('data', bytes => output.push(bytes))
    child.stderr.on('data', bytes => output.push(bytes))
    child.on('error', reject)
    child.on('close', async code => {
      await writeFile(join(root, log), Buffer.concat(output))
      if (code === 0) accept(); else reject(new Error(`Preparation command failed (${code}); inspect ${join(root, log)}`))
    })
  })
}
// The maintained package contains only the reviewed dependency edit. Tar metadata
// is canonical so the output is identical on the supported GNU tar/gzip platform.
const artifacts = new Map()
const unpack = join(root, 'repack')
await mkdir(unpack)
const { createHash } = await import('node:crypto')
for (const replacement of patch.replacements) {
  const source = pins.packages.find(p => p.name === replacement.package)
  const response = await fetch(source.url)
  assert.equal(response.status, 200)
  const archive = Buffer.from(await response.arrayBuffer())
  assert.equal(sha256(archive), source.sha256)
  assert.equal('sha512-' + createHash('sha512').update(archive).digest('base64'), source.integrity)
  const basename = replacement.package.split('/')[1]
  const sourceFile = join(root, basename + '-upstream.tgz')
  await writeFile(sourceFile, archive)
  const directory = join(unpack, basename)
  await mkdir(directory)
  execFileSync('tar', ['-xzf', sourceFile, '-C', directory], { env })
  const file = join(directory, 'package/package.json')
  assert.equal(sha256(await readFile(file)), replacement.beforeSha256)
  const pkg = await json(file)
  assert.equal(pkg.name, replacement.package)
  assert.equal(pkg.version, replacement.version)
  assert.equal(pkg.dependencies.undici, patch.before)
  pkg.dependencies.undici = patch.after
  await writeFile(file, JSON.stringify(pkg, null, 2) + '\n')
  assert.equal(sha256(await readFile(file)), replacement.afterSha256)
  const tar = join(root, basename + '.tar')
  execFileSync('tar', ['--sort=name', '--mtime=@0', '--owner=0', '--group=0', '--numeric-owner', '--mode=u+rwX,go+rX,go-w', '--format=gnu', '-cf', tar, 'package'], { cwd: directory, env })
  const artifact = execFileSync('gzip', ['-n', '-c', tar], { env, maxBuffer: 10 * 1024 * 1024 })
  assert.equal(sha256(artifact), replacement.artifactSha256)
  artifacts.set(replacement.artifact, artifact)
}
const reports = []
for (const maintained of [false, true]) {
  const prefix = join(root, maintained ? 'maintained' : 'original')
  await mkdir(join(prefix, 'artifacts'), { recursive: true })
  await copyFile(join(here, maintained ? 'package.json' : 'original-package.json'), join(prefix, 'package.json'))
  await copyFile(join(here, maintained ? 'package-lock.json' : 'original-package-lock.json'), join(prefix, 'package-lock.json'))
  if (maintained) for (const [path, artifact] of artifacts) await writeFile(join(prefix, path), artifact)
  // Explicit prefix, private cache/config and ignore-scripts. npm ci checks each
  // package's SHA-512 against the committed complete closure, with no overrides.
  let npmCommand
  for (const dir of (process.env.PATH || '/usr/bin:/bin').split(':')) {
    try { const candidate = join(dir, 'npm'); await access(candidate); npmCommand = await realpath(candidate); break } catch {}
  }
  assert.ok(npmCommand, 'npm is required on PATH')
  await run(npmCommand, ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--cache', join(root, 'npm-cache'),
    '--userconfig', env.npm_config_userconfig, '--globalconfig', env.npm_config_globalconfig], prefix, maintained ? 'maintained-install.log' : 'original-install.log')
  if (maintained) {
    await mkdir(join(prefix, 'bin'))
    await copyFile(join(here, 'launcher.sh'), join(prefix, 'bin/dsh'))
    await copyFile(join(here, 'fetch-preload.mjs'), join(prefix, 'fetch-preload.mjs'))
    await copyFile(join(here, 'host.json'), join(prefix, 'mbot-host.json'))
    const { chmod } = await import('node:fs/promises')
    await chmod(join(prefix, 'bin/dsh'), 0o700)
  }
  reports.push(await verifyHost(prefix, maintained))
}
const before = new Map(reports[0].packages.map(p => [p.path, p]))
for (const pkg of reports[1].packages) {
  if (['undici', ...patch.replacements.map(r => r.package)].includes(pkg.name)) continue
  assert.deepEqual(pkg, before.get(pkg.path), `Unrelated Host package changed: ${pkg.path}`)
  before.delete(pkg.path)
}
assert.ok([...before.values()].every(p => ['undici', ...patch.replacements.map(r => r.package)].includes(p.name)), 'Unrelated package disappeared')
await writeFile(join(root, 'preparation.json'), JSON.stringify({ schemaVersion: 1, layerId: patch.layerId,
  preparedAt: new Date().toISOString(), sourcesSha256: sha256(await readFile(join(here, 'sources.json'))), inputs: pins.files, reports, deployment: 'pending-main-agent-review',
  scope: 'Dated undici advisory fixes; original upstream rc.5 remains unmodified and vulnerable' }, null, 2) + '\n')
await rm(unpack, { recursive: true })
console.log(JSON.stringify({ prepared: root, original: reports[0].undici, maintained: reports[1].undici,
  packages: reports[1].packages.length, receipt: join(root, 'preparation.json'), deployment: 'pending-review' }))
