import assert from 'node:assert/strict'
import { readFile, readdir, lstat, realpath } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const here = dirname(fileURLToPath(import.meta.url))
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
export const json = async file => JSON.parse(await readFile(file, 'utf8'))
export const pins = await json(join(here, 'sources.json'))
export const patch = await json(join(here, 'patch.json'))
export function isolatedEnv(root) {
  return { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, LANG: 'C.UTF-8',
    DSH_HOME: join(root, 'dsh-home'), AGENTS_HOME: join(root, 'agents'),
    XDG_CONFIG_HOME: join(root, 'config'), XDG_DATA_HOME: join(root, 'data'),
    XDG_CACHE_HOME: join(root, 'cache'), XDG_STATE_HOME: join(root, 'state'),
    TMPDIR: root, DSH_TELEMETRY_MODE: 'DISABLED',
    npm_config_userconfig: join(root, 'npm-user.rc'), npm_config_globalconfig: join(root, 'npm-global.rc'),
    npm_config_cache: join(root, 'npm-cache') }
}
export async function privateTmpPath(path) {
  assert.equal(typeof path, 'string', 'Supply an output path')
  const full = resolve(path)
  assert.ok(full.startsWith('/tmp/'), 'Preparation is restricted to a fresh /tmp directory')
  let parent = dirname(full)
  while (parent !== '/') {
    const stat = await lstat(parent)
    assert.ok(stat.isDirectory() && !stat.isSymbolicLink(), 'Output ancestors must be real directories')
    parent = dirname(parent)
  }
  assert.equal(await realpath(dirname(full)), dirname(full))
  return full
}
export async function files(root, prefix = '') {
  const result = {}
  for (const entry of (await readdir(root, { withFileTypes: true })).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
    if (!prefix && entry.name === 'node_modules') continue
    const relative = prefix + entry.name
    const path = join(root, entry.name)
    if (entry.isDirectory()) Object.assign(result, await files(path, relative + '/'))
    else {
      assert.ok(entry.isFile(), `Unexpected non-regular package file: ${relative}`)
      result[relative] = sha256(await readFile(path))
    }
  }
  return result
}
export async function installedPackagePaths(directory, base = 'node_modules') {
  const found = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.name === '.bin' || entry.name === '.package-lock.json') continue
    assert.ok(entry.isDirectory() && !entry.isSymbolicLink(), `Unexpected node_modules entry: ${base}/${entry.name}`)
    if (entry.name.startsWith('@')) {
      for (const scoped of await readdir(join(directory, entry.name), { withFileTypes: true })) {
        assert.ok(scoped.isDirectory() && !scoped.isSymbolicLink())
        found.push(...await inspect(join(directory, entry.name, scoped.name), `${base}/${entry.name}/${scoped.name}`))
      }
    } else found.push(...await inspect(join(directory, entry.name), `${base}/${entry.name}`))
  }
  async function inspect(path, relative) {
    await readFile(join(path, 'package.json'))
    const paths = [relative]
    let nested
    try { nested = await lstat(join(path, 'node_modules')) }
    catch (error) { if (error.code !== 'ENOENT') throw error }
    if (nested) {
      assert.ok(nested.isDirectory() && !nested.isSymbolicLink(), 'Nested node_modules must be a real directory')
      paths.push(...await installedPackagePaths(join(path, 'node_modules'), relative + '/node_modules'))
    }
    return paths
  }
  return found.sort()
}
export function advisoryRange(raw) {
  // GitHub's undici snapshot includes semicolon-separated major-version arms
  // whose later lower bounds omit the >= token. Preserve the raw source in pins.
  return raw.split(';').map(arm => {
    const range = arm.trim().replaceAll(',', ' ').replace(/^=</u, '<=')
    return /^\d+\.\d+\.\d+\s+</u.test(range) ? '>=' + range : range
  }).join(' || ')
}
export async function verifyHost(prefix, maintained) {
  const lock = await json(join(prefix, 'package-lock.json'))
  const expectedLock = maintained ? 'package-lock.json' : 'original-package-lock.json'
  assert.equal(sha256(await readFile(join(prefix, 'package-lock.json'))), pins.files[expectedLock])
  assert.equal(sha256(await readFile(join(prefix, 'package.json'))), pins.files[maintained ? 'package.json' : 'original-package.json'])
  const hostFile = join(prefix, 'node_modules/@deepseek-ai/dsh/package.json')
  const require = createRequire(hostFile)
  const semver = require('semver')
  const host = await json(hostFile)
  assert.equal(host.version, '0.2.2-rc.5')
  assert.ok(semver.satisfies(process.version, host.engines.node), `Node ${process.version} does not satisfy ${host.engines.node}`)
  const proxyFile = require.resolve('@deepseek-ai/dsh-http-proxy/package.json')
  const proxy = await json(proxyFile)
  const proxyRequire = createRequire(proxyFile)
  const undiciFile = proxyRequire.resolve('undici/package.json')
  const undici = await json(undiciFile)
  const target = maintained ? patch.after : patch.before
  assert.equal(proxy.dependencies.undici, target)
  assert.equal(undici.version, target)
  assert.ok(semver.satisfies(process.version, undici.engines.node))
  for (const replacement of patch.replacements) {
    const packageFile = require.resolve(replacement.package + '/package.json')
    const content = await files(dirname(packageFile))
    assert.deepEqual(content, { ...pins.sourceFiles[replacement.package],
      'package.json': maintained ? replacement.afterSha256 : replacement.beforeSha256 })
    const dependency = await json(createRequire(packageFile).resolve('undici/package.json'))
    assert.equal(dependency.version, target, `Wrong undici for ${replacement.package}`)
  }
  const packages = []
  for (const [path, spec] of Object.entries(lock.packages)) {
    if (!path) continue
    assert.ok(!spec.link && spec.integrity?.startsWith('sha512-'), `Unpinned package: ${path}`)
    if (spec.resolved?.startsWith('file:')) {
      assert.ok(maintained && patch.replacements.some(r => path === 'node_modules/' + r.package))
      assert.equal(spec.resolved, 'file:' + patch.replacements.find(r => path === 'node_modules/' + r.package).artifact)
    } else assert.ok(spec.resolved?.startsWith('https://registry.npmjs.org/'), `Unexpected package source: ${path}`)
    let pkg
    try { pkg = await json(join(prefix, path, 'package.json')) }
    catch (error) { if (error.code === 'ENOENT' && spec.optional) continue; throw error }
    assert.equal(pkg.version, spec.version, `Package version mismatch: ${path}`)
    const content = await files(join(prefix, path))
    packages.push({ path, name: pkg.name, version: pkg.version, integrity: spec.integrity, filesSha256: sha256(JSON.stringify(content)) })
    if (pkg.name === 'undici') assert.equal(pkg.version, target, 'A vulnerable nested undici remains installed')
  }
  assert.deepEqual(await installedPackagePaths(join(prefix, 'node_modules')), packages.map(p => p.path).sort(),
    'Unexpected installed package outside the complete pinned Host closure')
  for (const advisory of pins.advisories) for (const v of advisory.vulnerabilities) {
    if (v.package.name === 'undici') assert.ok(semver.validRange(advisoryRange(v.vulnerable_version_range)),
      `Unparseable official advisory range: ${advisory.id}`)
  }
  const affected = pins.advisories.filter(a => a.vulnerabilities.some(v => v.package.name === 'undici'
    && semver.satisfies(target, advisoryRange(v.vulnerable_version_range))))
  if (maintained) assert.equal(affected.length, 0, 'Pinned undici is affected by the dated official advisory snapshot')
  return { host: host.version, node: process.version, undici: target, hostPackage: hostFile, proxyFile, undiciFile,
    advisoryDate: pins.checkDate, affected: affected.map(a => a.id), packages }
}

export async function verifyPreparedHost(prefix) {
  const report = await verifyHost(prefix, true)
  for (const replacement of patch.replacements) {
    assert.equal(sha256(await readFile(join(prefix, replacement.artifact))), replacement.artifactSha256)
  }
  assert.equal(sha256(await readFile(join(prefix, 'mbot-host.json'))), pins.files['host.json'])
  assert.equal(sha256(await readFile(join(prefix, 'bin/dsh'))), pins.files['launcher.sh'])
  assert.equal(sha256(await readFile(join(prefix, 'fetch-preload.mjs'))), pins.files['fetch-preload.mjs'])
  const receipt = await json(join(prefix, '../preparation.json'))
  assert.equal(receipt.layerId, patch.layerId)
  assert.equal(receipt.sourcesSha256, sha256(await readFile(join(here, 'sources.json'))))
  assert.deepEqual(report.packages, receipt.reports[1].packages, 'Installed Host bytes changed after preparation')
  return report
}
