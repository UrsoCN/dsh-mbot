#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir, access, copyFile, symlink, rm, readdir } from 'node:fs/promises';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { buildQqSdkPatch } from './build-qq-sdk-patch.mjs';

const patchRoot = fileURLToPath(new URL('../patches/dsh-im-mbot-v1/', import.meta.url));
const sha = (bytes, kind = 'sha256') => createHash(kind).update(bytes).digest(kind === 'sha512' ? 'base64' : 'hex');
function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, npm_config_cache: join(dirname(cwd), 'npm-cache') }, timeout: 300_000 });
  if (result.status !== 0) throw new Error(`${command} failed (${result.status}): ${result.stderr.slice(-3000)}`);
  return result.stdout;
}
export async function buildImPatch({ upstream, qqUpstream, output, dependencies } = {}) {
  if (!output) throw new Error('An explicit new output directory is required');
  output = resolve(output);
  try { await access(output); throw new Error('Output already exists; refusing replacement'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const manifest = JSON.parse(await readFile(join(patchRoot, 'manifest.json'), 'utf8'));
  for (const [name, expected] of Object.entries(manifest.buildInputsSha256)) {
    if (sha(await readFile(join(patchRoot, name))) !== expected) throw new Error('Build input mismatch: ' + name);
  }
  const patch = await readFile(join(patchRoot, 'source.patch'));
  if (sha(patch) !== manifest.patchSha256) throw new Error('Patch manifest mismatch');
  let bytes;
  if (upstream) bytes = await readFile(resolve(upstream));
  else {
    const response = await fetch(manifest.upstream.url, { redirect: 'error', signal: AbortSignal.timeout(120_000) });
    if (!response.ok) throw new Error('Upstream download failed');
    bytes = Buffer.from(await response.arrayBuffer());
  }
  if ('sha512-' + sha(bytes, 'sha512') !== manifest.upstream.integrity) throw new Error('Official tarball integrity mismatch');
  await mkdir(output, { recursive: true, mode: 0o700 });
  const archive = join(output, 'upstream.tgz'), source = join(output, 'package');
  await writeFile(archive, bytes, { mode: 0o600 }); await mkdir(source, { mode: 0o700 });
  // Extraction occurs only after exact official-byte verification.
  run('tar', ['-xzf', archive, '-C', source, '--strip-components=1'], output);
  for (const [name, hashes] of Object.entries(manifest.sourceFiles)) {
    if (sha(await readFile(join(source, name))) !== hashes.before) throw new Error(`Upstream source mismatch: ${name}`);
  }
  run('git', ['init', '--quiet'], source);
  run('git', ['-c', 'core.hooksPath=/dev/null', 'apply', '--check', join(patchRoot, 'source.patch')], source);
  run('git', ['-c', 'core.hooksPath=/dev/null', 'apply', join(patchRoot, 'source.patch')], source);
  await rm(join(source, '.git'), { recursive: true });
  for (const [name, hashes] of Object.entries(manifest.sourceFiles)) {
    if (sha(await readFile(join(source, name))) !== hashes.after) throw new Error(`Patched source mismatch: ${name}`);
  }
  for (const [name, record] of Object.entries(manifest.addedFiles)) {
    const content = await readFile(join(patchRoot, record.source));
    if (sha(content) !== record.sha256) throw new Error(`Added source mismatch: ${name}`);
    await writeFile(join(source, name), content);
  }
  const build = join(output, 'build'); await mkdir(build, { mode: 0o700 });
  await copyFile(join(patchRoot, 'build-package.json'), join(build, 'package.json'));
  await copyFile(join(patchRoot, 'build-package-lock.json'), join(build, 'package-lock.json'));
  if (dependencies) {
    dependencies = resolve(dependencies);
    for (const name of Object.keys(JSON.parse(await readFile(join(patchRoot, 'build-package.json'), 'utf8')).dependencies)) {
      const expected = JSON.parse(await readFile(join(patchRoot, 'build-package-lock.json'), 'utf8')).packages['node_modules/' + name].version;
      const actual = JSON.parse(await readFile(join(dependencies, name, 'package.json'), 'utf8')).version;
      if (actual !== expected) throw new Error(`Build dependency version mismatch: ${name}`);
    }
  } else {
    run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], build);
    dependencies = join(build, 'node_modules');
  }
  await symlink(dependencies, join(source, 'node_modules'), 'dir');
  const qqSdk = await buildQqSdkPatch({ output: join(source, 'vendor/qqbot-nodejs'), dependencies,
    upstream: qqUpstream, expectedManifestSha256: manifest.qqSdkManifestSha256 });
  run(process.execPath, ['plugin-src/host/build.mjs', '--channels=' + manifest.buildChannels.join(',')], source);
  const hostBundleSha256 = sha(await readFile(join(source, 'lib/index.js')));
  if (hostBundleSha256 !== manifest.hostBundleSha256) throw new Error('Rebuilt Host bundle differs from the reviewed bytes');
  await writeFile(join(source, 'MBOT_PATCH.json'), JSON.stringify(manifest, null, 2) + '\n');
  const packageJson = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'));
  const packed = JSON.parse(run('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', output], source))[0];
  if (!packed.files.some(file => file.path === 'src/channels/shared/external-consumer.d.ts')
    || !packed.files.some(file => file.path === 'MBOT_PATCH.json')
    || packed.files.some(file => /(^|\/)(node_modules|\.git|\.env)(\/|$)/.test(file.path))) throw new Error('Invalid patched package contents');
  const artifact = join(output, packed.filename);
  const result = { schema: 1, version: manifest.outputVersion, source, artifact,
    sha256: sha(await readFile(artifact)), hostBundleSha256, upstreamIntegrity: manifest.upstream.integrity,
    channels: manifest.buildChannels, platformContractVersion: 2, qqSdk };
  await writeFile(join(output, 'result.json'), JSON.stringify(result, null, 2) + '\n', { mode: 0o600 });
  return result;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const options = {};
  for (let i = 2; i < process.argv.length; i += 2) {
    const key = process.argv[i];
    if (!['--upstream', '--qq-upstream', '--output', '--dependencies'].includes(key) || !process.argv[i + 1]) throw new Error('Usage: build-im-patch.mjs --output NEW_DIR [--upstream OFFICIAL_TGZ] [--qq-upstream OFFICIAL_QQ_TGZ] [--dependencies NODE_MODULES]');
    options[key === '--qq-upstream' ? 'qqUpstream' : key.slice(2)] = process.argv[i + 1];
  }
  const result = await buildImPatch(options);
  const { qqSdk, ...summary } = result;
  console.log(JSON.stringify({ ...summary, qqSdk: { lifecycleVersion: qqSdk.lifecycleVersion,
    upstreamIntegrity: qqSdk.upstreamIntegrity, verifiedFiles: Object.keys(qqSdk.files).length } }));
}
