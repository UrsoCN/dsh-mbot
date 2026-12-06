import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { here, pins, patch, sha256, json, privateTmpPath, installedPackagePaths, files, advisoryRange } from '../ops/host-security/common.mjs'

test('security layer pins the entire actual Host closure, changes only reviewed dependencies, and removes every old undici', async () => {
  assert.equal(advisoryRange('>= 6.7.0 < 6.28.1; 7.0.0 < 7.29.1; 8.0.0 < 8.10.2'),
    '>= 6.7.0 < 6.28.1 || >=7.0.0 < 7.29.1 || >=8.0.0 < 8.10.2')
  assert.equal(advisoryRange('=< 5.8.1'), '<= 5.8.1')
  const original = await json(join(here, 'original-package-lock.json'))
  const fixed = await json(join(here, 'package-lock.json'))
  const manifest = await json(join(here, 'package.json'))
  assert.equal(manifest.overrides, undefined)
  const changed = new Set(patch.replacements.map(r => 'node_modules/' + r.package))
  for (const [path, spec] of Object.entries(fixed.packages)) {
    if (!path) continue
    assert.ok(spec.integrity.startsWith('sha512-'))
    assert.ok(!spec.link)
    if (path.endsWith('/undici')) assert.equal(spec.version, '8.14.1')
    else if (!changed.has(path)) assert.deepEqual(spec, original.packages[path], path)
  }
  for (const replacement of patch.replacements) {
    const source = pins.packages.find(p => p.name === replacement.package)
    assert.equal(source.version, '0.2.2-rc.5')
    assert.equal(original.packages['node_modules/' + replacement.package].integrity, source.integrity)
    assert.equal(fixed.packages['node_modules/' + replacement.package].resolved, 'file:' + replacement.artifact)
    assert.equal(pins.sourceFiles[replacement.package]['package.json'], replacement.beforeSha256)
    assert.equal(replacement.pointer, '/dependencies/undici')
  }
  for (const [file, digest] of Object.entries(pins.files)) assert.equal(sha256(await readFile(join(here, file))), digest)
})

test('preparation refuses existing directories, symlink ancestry and non-tmp paths without invoking npm', async t => {
  const root = await mkdtemp('/tmp/mbot-host-security-refusal.')
  t.after(() => rm(root, { recursive: true, force: true }))
  await assert.rejects(privateTmpPath('/home/mbot-not-authorized'), /fresh \/tmp/u)
  await mkdir(join(root, 'real'))
  await symlink(join(root, 'real'), join(root, 'linked'))
  await assert.rejects(privateTmpPath(join(root, 'linked/new')), /real directories/u)
  const existing = join(root, 'existing')
  await mkdir(existing)
  const command = spawnSync(process.execPath, [join(here, 'prepare.mjs'), '--output', existing], { encoding: 'utf8' })
  assert.notEqual(command.status, 0)
  assert.match(command.stderr, /EEXIST/u)
})

test('canonical repack is independent of extraction umask and permits only the declared JSON edit', async t => {
  const root = await mkdtemp('/tmp/mbot-host-security-repack.')
  t.after(() => rm(root, { recursive: true, force: true }))
  // Independent local fixture tests the actual GNU archive flags. Official tar
  // hashes, actual source byte comparisons and npm integrity are checked by prepare.
  const { writeFile, chmod } = await import('node:fs/promises')
  const outputs = []
  for (const mode of [0o700, 0o775]) {
    const path = join(root, String(mode))
    await mkdir(join(path, 'package'), { recursive: true })
    await chmod(join(path, 'package'), mode)
    await writeFile(join(path, 'package/package.json'), '{"dependencies":{"undici":"8.14.1"}}\n')
    await chmod(join(path, 'package/package.json'), mode === 0o700 ? 0o600 : 0o644)
    const tar = execFileSync('tar', ['--sort=name', '--mtime=@0', '--owner=0', '--group=0', '--numeric-owner',
      '--mode=u+rwX,go+rX,go-w', '--format=gnu', '-cf', '-', 'package'], { cwd: path })
    outputs.push(sha256(tar))
  }
  assert.equal(outputs[0], outputs[1])
})

test('installed package inventory includes unexpected nested dependencies and refuses package symlinks', async t => {
  const { writeFile } = await import('node:fs/promises')
  const root = await mkdtemp('/tmp/mbot-host-security-inventory.')
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const path of ['node_modules/host', 'node_modules/host/node_modules/undici']) {
    await mkdir(join(root, path), { recursive: true })
    await writeFile(join(root, path, 'package.json'), '{}')
  }
  assert.deepEqual(await installedPackagePaths(join(root, 'node_modules')), ['node_modules/host', 'node_modules/host/node_modules/undici'])
  await mkdir(join(root, 'node_modules/host/dist/node_modules/vendor'), { recursive: true })
  await writeFile(join(root, 'node_modules/host/dist/node_modules/vendor/index.js'), 'vendored byte')
  assert.ok((await files(join(root, 'node_modules/host')))['dist/node_modules/vendor/index.js'], 'Hash bundled dependency bytes too')
  await rm(join(root, 'node_modules/host/node_modules/undici/package.json'))
  await assert.rejects(installedPackagePaths(join(root, 'node_modules')), { code: 'ENOENT' })
  await writeFile(join(root, 'node_modules/host/node_modules/undici/package.json'), '{}')
  await symlink(join(root, 'node_modules/host'), join(root, 'node_modules/foreign'))
  await assert.rejects(installedPackagePaths(join(root, 'node_modules')), /Unexpected node_modules entry/u)
})

test('SDK resolution recognizes only the explicit maintained launcher layout and rejects altered routing or bytes', async t => {
  const { writeFile, copyFile, chmod } = await import('node:fs/promises')
  const { resolveDshPackage } = await import('../plugin/dsh-adapter/compat.js')
  const root = await mkdtemp('/tmp/mbot-host-security-sdk-layout.')
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'bin'))
  await mkdir(join(root, 'node_modules/@deepseek-ai/dsh'), { recursive: true })
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'mbot-maintained-host-rc5-security' }))
  await writeFile(join(root, 'node_modules/@deepseek-ai/dsh/package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2-rc.5' }))
  await copyFile(join(here, 'host.json'), join(root, 'mbot-host.json'))
  await copyFile(join(here, 'launcher.sh'), join(root, 'bin/dsh'))
  await chmod(join(root, 'bin/dsh'), 0o700)
  await copyFile(join(here, 'fetch-preload.mjs'), join(root, 'fetch-preload.mjs'))
  const result = await resolveDshPackage(join(root, 'bin/dsh'))
  assert.equal(result.packageFile, join(root, 'node_modules/@deepseek-ai/dsh/package.json'))
  assert.equal(result.maintenanceLayer, patch.layerId)
  const descriptor = await json(join(root, 'mbot-host.json'))
  await writeFile(join(root, 'mbot-host.json'), JSON.stringify({ ...descriptor, packageFile: '../unexpected/package.json' }))
  await assert.rejects(resolveDshPackage(join(root, 'bin/dsh')), /Invalid maintained Harness launcher descriptor/u)
  await copyFile(join(here, 'host.json'), join(root, 'mbot-host.json'))
  await writeFile(join(root, 'fetch-preload.mjs'), 'changed')
  await assert.rejects(resolveDshPackage(join(root, 'bin/dsh')), /does not match its descriptor/u)
})
