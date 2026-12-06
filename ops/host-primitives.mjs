#!/usr/bin/env node
// Explicit local maintained DSH extension. Always prepare a NEW private prefix;
// never edit a profile, running Host, global installation or sibling dependency.
import { readFile, writeFile, mkdir, readdir, lstat, realpath, copyFile, readlink } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'

const resources = resolve(dirname(fileURLToPath(import.meta.url)), '../patches/host-primitives')
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
async function readRegular(file) {
  const stat = await lstat(file)
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Preparation metadata/archive must be a regular file')
  return readFile(file)
}
export async function treeHash(directory, { packageOnly = true } = {}) {
  const files = []
  async function walk(dir, relative = '') {
    for (const item of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, item.name), name = relative + item.name
      // A package archive excludes its npm-installed dependencies. The entire
      // installed dependency tree is hashed separately in the private receipt.
      if (packageOnly && relative === '' && item.name === 'node_modules') continue
      if (item.isSymbolicLink()) {
        if (packageOnly || !(await realpath(path)).startsWith(await realpath(directory) + '/')) throw new Error(`Refuse external symlink in maintained installation: ${name}`)
        files.push([name, sha('symlink:' + await readlink(path))])
        continue
      }
      if (item.isDirectory()) await walk(path, name + '/')
      else if (item.isFile()) files.push([name, sha(await readFile(path))])
      else throw new Error(`Refuse non-regular package entry: ${name}`)
    }
  }
  await walk(directory)
  files.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
  return sha(files.map(([path, digest]) => `${path}\0${digest}\n`).join(''))
}
function run(command, args, cwd) {
  return new Promise((fulfill, reject) => {
    // No inherited npm registry credentials or profile/key variables. npm's user
    // config is an isolated empty file, and all install sources are locked public URLs.
    const env = { PATH: process.env.PATH || '/usr/bin:/bin', LANG: 'C.UTF-8',
      XDG_CONFIG_HOME: join(cwd, 'config'), npm_config_userconfig: join(cwd, 'empty-npmrc'),
      npm_config_globalconfig: join(cwd, 'empty-global-npmrc'), npm_config_cache: join(cwd, 'cache') }
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout.on('data', data => { output += data })
    child.stderr.on('data', data => { output += data })
    child.on('error', reject)
    child.on('close', code => code === 0 ? fulfill(output) : reject(new Error(`${command} exited ${code}: ${output.slice(-2000)}`)))
  })
}
async function loadManifest() {
  const bytes = await readFile(join(resources, 'manifest.json'))
  const manifest = JSON.parse(bytes)
  if (manifest.format !== 1 || manifest.id !== 'dsh-mbot/host-primitives/rc5-v1'
    || manifest.hostVersion !== '0.2.2-rc.5' || manifest.registry !== 'https://registry.npmjs.org') throw new Error('Unsupported maintained Host manifest')
  for (const [file, hash] of [['package-lock.json', manifest.lockSha256], ['package.json', manifest.packageSha256]]) {
    if (sha(await readFile(join(resources, file))) !== hash) throw new Error(`Preparation resource mismatch: ${file}`)
  }
  for (const pkg of manifest.packages) {
    if (!pkg.tarball.startsWith(manifest.registry + '/') || !pkg.integrity.startsWith('sha512-')
      || pkg.version !== manifest.hostVersion) throw new Error('Non-public or mismatched package source')
    if (pkg.patch && sha(await readFile(join(resources, pkg.patch))) !== pkg.patchSha256) throw new Error(`Patch mismatch: ${pkg.name}`)
  }
  return { manifest, manifestSha256: sha(bytes) }
}
async function privateDirectory(directory) {
  const absolute = resolve(directory)
  let current = absolute
  while (true) {
    const stat = await lstat(current)
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('Preparation path contains a symlink or non-directory')
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  const stat = await lstat(absolute)
  if (stat.uid !== process.getuid() || (stat.mode & 0o077)) throw new Error('Preparation prefix must be owned and mode 0700')
  return absolute
}
export async function verifyPreparation(directory, expected = 'after') {
  const root = await privateDirectory(directory)
  await privateDirectory(join(root, 'archives'))
  const { manifest, manifestSha256 } = await loadManifest()
  const receipt = JSON.parse(await readRegular(join(root, '.mbot-host-preparation.json')))
  if (receipt.id !== manifest.id || receipt.manifestSha256 !== manifestSha256 || receipt.prefix !== await realpath(root)) throw new Error('Preparation receipt mismatch; refuse adoption')
  for (const pkg of manifest.packages) {
    const archive = await readRegular(join(root, 'archives', pkg.name.split('/')[1] + '.tgz'))
    if (sha(archive) !== pkg.sha256 || 'sha512-' + createHash('sha512').update(archive).digest('base64') !== pkg.integrity) throw new Error(`Source archive changed: ${pkg.name}`)
    const path = join(root, 'node_modules', pkg.name)
    for (let current = path; current !== root; current = dirname(current)) {
      const stat = await lstat(current)
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('Installed package path contains a symlink or non-directory')
    }
    const value = JSON.parse(await readFile(join(path, 'package.json'), 'utf8'))
    if (value.name !== pkg.name || value.version !== pkg.version || await treeHash(path) !== pkg[`${expected}Tree`]) throw new Error(`Host/package tree mismatch: ${pkg.name}; preserve prefix for inspection`)
  }
  if (receipt.phase === 'complete' && receipt.installationTreeSha256 !== await treeHash(join(root, 'node_modules'), { packageOnly: false })) throw new Error('Installed dependency tree changed; preserve prefix for inspection')
  if (sha(await readRegular(join(root, 'package-lock.json'))) !== manifest.lockSha256) throw new Error('Installed lock mismatch')
  return { root, manifest, receipt }
}
export async function applyPreparation(directory) {
  const { manifest } = await loadManifest()
  // Idempotent only if the entire output is byte-identical. A partially applied
  // or differently patched prefix never receives another write attempt.
  try {
    const value = await verifyPreparation(directory)
    if (value.receipt.phase !== 'complete') throw new Error('Incomplete receipt')
    return { id: manifest.id, prefix: value.root, alreadyApplied: true }
  } catch { /* require the entire pristine tree below before mutating anything */ }
  const { root, receipt } = await verifyPreparation(directory, 'before')
  if (receipt.phase !== 'pristine') throw new Error('Incomplete/failed preparation; preserve it and use a fresh output')
  for (const pkg of manifest.packages.filter(pkg => pkg.patch)) {
    await run('patch', ['--dry-run', '--batch', '--fuzz=0', '-p1', '-i', join(resources, pkg.patch)], join(root, 'node_modules', pkg.name))
  }
  await writeFile(join(root, '.mbot-host-preparation.json'), JSON.stringify({ ...receipt, phase: 'applying' }, null, 2) + '\n')
  for (const pkg of manifest.packages.filter(pkg => pkg.patch)) {
    await run('patch', ['--batch', '--fuzz=0', '-p1', '-i', join(resources, pkg.patch)], join(root, 'node_modules', pkg.name))
  }
  await verifyPreparation(root)
  await writeFile(join(root, '.mbot-host-preparation.json'), JSON.stringify({ ...receipt, phase: 'complete', installationTreeSha256: await treeHash(join(root, 'node_modules'), { packageOnly: false }) }, null, 2) + '\n')
  return { id: manifest.id, prefix: root, alreadyApplied: false }
}
export async function prepareHost(directory) {
  process.umask(0o077)
  const [major, minor] = process.versions.node.split('.').map(Number)
  if (major < 24 || major === 24 && minor < 9) throw new Error('Maintained rc.5 Host preparation requires Node >=24.9.0')
  const { manifest, manifestSha256 } = await loadManifest()
  const root = resolve(directory)
  await mkdir(root, { mode: 0o700 }) // EEXIST always refuses, even if empty.
  await privateDirectory(root)
  await writeFile(join(root, 'empty-npmrc'), '')
  await writeFile(join(root, 'empty-global-npmrc'), '')
  for (const file of ['package.json', 'package-lock.json']) await copyFile(join(resources, file), join(root, file))
  await mkdir(join(root, 'archives'), { mode: 0o700 })
  for (const pkg of manifest.packages) {
    const response = await fetch(pkg.tarball, { redirect: 'error' })
    if (!response.ok) throw new Error(`Public archive unavailable: ${pkg.name} (${response.status})`)
    const bytes = Buffer.from(await response.arrayBuffer())
    if (sha(bytes) !== pkg.sha256 || 'sha512-' + createHash('sha512').update(bytes).digest('base64') !== pkg.integrity) throw new Error(`Public archive hash mismatch: ${pkg.name}`)
    await writeFile(join(root, 'archives', pkg.name.split('/')[1] + '.tgz'), bytes)
  }
  await run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--registry=https://registry.npmjs.org'], root)
  const receipt = { id: manifest.id, manifestSha256, prefix: await realpath(root), phase: 'pristine', officialUpstream: false }
  await writeFile(join(root, '.mbot-host-preparation.json'), JSON.stringify(receipt, null, 2) + '\n')
  return applyPreparation(root)
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [action, flag, directory, ...extra] = process.argv.slice(2)
  if (!['prepare', 'apply', 'verify'].includes(action) || flag !== '--output' || !directory || extra.length) throw new Error('Usage: node ops/host-primitives.mjs prepare|apply|verify --output <private-prefix>')
  const result = action === 'prepare' ? await prepareHost(directory) : action === 'apply' ? await applyPreparation(directory) : await verifyPreparation(directory).then(({ root, manifest, receipt }) => {
    if (receipt.phase !== 'complete') throw new Error('Preparation is incomplete')
    return { id: manifest.id, prefix: root, verified: true, officialUpstream: false }
  })
  console.log(JSON.stringify(result))
}
