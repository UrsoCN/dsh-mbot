import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir, rm, readdir, copyFile, access } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const patchRoot = fileURLToPath(new URL('../patches/dsh-qq-sdk-mbot-v1/', import.meta.url));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', timeout: 120_000 });
  if (result.status !== 0) throw new Error(`QQ SDK build failed: ${result.stdout}\n${result.stderr}`);
}
export async function files(root, prefix = '') {
  const output = {};
  for (const entry of (await readdir(join(root, prefix), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const name = prefix ? prefix + '/' + entry.name : entry.name;
    if (entry.isDirectory()) Object.assign(output, await files(root, name));
    else if (entry.isFile()) output[name] = hash(await readFile(join(root, name)));
    else throw new Error('Unsupported SDK package entry: ' + name);
  }
  return output;
}
export async function buildQqSdkPatch({ output, dependencies, upstream, expectedManifestSha256 }) {
  try { await access(output); throw new Error('QQ SDK output already exists; refusing replacement'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const manifestBytes = await readFile(join(patchRoot, 'manifest.json'));
  if (hash(manifestBytes) !== expectedManifestSha256) throw new Error('QQ SDK manifest mismatch');
  const manifest = JSON.parse(manifestBytes);
  if (hash(await readFile(join(patchRoot, 'source.patch'))) !== manifest.patchSha256
    || hash(await readFile(join(patchRoot, 'tsconfig.json'))) !== manifest.compilerConfigSha256) throw new Error('QQ SDK patch manifest mismatch');
  const response = upstream ? null : await fetch(manifest.upstream.url, { redirect: 'error', signal: AbortSignal.timeout(120_000) });
  if (response && !response.ok) throw new Error('QQ SDK download failed');
  const bytes = upstream ? await readFile(upstream) : Buffer.from(await response.arrayBuffer());
  if ('sha512-' + createHash('sha512').update(bytes).digest('base64') !== manifest.upstream.integrity) throw new Error('QQ SDK official integrity mismatch');
  await mkdir(dirname(output), { recursive: true, mode: 0o700 });
  await mkdir(output, { mode: 0o700 });
  const archive = join(output, 'upstream.tgz');
  await writeFile(archive, bytes);
  run('tar', ['-xzf', archive, '-C', output, '--strip-components=1'], output);
  await rm(archive);
  for (const [name, record] of Object.entries(manifest.sourceFiles)) {
    if (hash(await readFile(join(output, name))) !== record.before) throw new Error('QQ SDK before mismatch: ' + name);
  }
  run('git', ['init', '--quiet'], output);
  run('git', ['-c', 'core.hooksPath=/dev/null', 'apply', '--check', join(patchRoot, 'source.patch')], output);
  run('git', ['-c', 'core.hooksPath=/dev/null', 'apply', join(patchRoot, 'source.patch')], output);
  await rm(join(output, '.git'), { recursive: true });
  for (const [name, record] of Object.entries(manifest.sourceFiles)) {
    if (hash(await readFile(join(output, name))) !== record.after) throw new Error('QQ SDK after mismatch: ' + name);
  }
  await copyFile(join(patchRoot, 'tsconfig.json'), join(output, 'tsconfig.json'));
  await rm(join(output, 'dist'), { recursive: true });
  run(process.execPath, [join(dependencies, 'typescript/bin/tsc'), '-p', join(output, 'tsconfig.json')], output);
  const pkg = JSON.parse(await readFile(join(output, 'package.json'), 'utf8'));
  pkg.version = manifest.outputVersion;
  pkg.mbotMaintainedLifecycle = { version: 1, upstream: manifest.upstream };
  await writeFile(join(output, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
  const actual = await files(output);
  const mismatches = [...new Set([...Object.keys(actual), ...Object.keys(manifest.outputFiles)])]
    .filter(name => actual[name] !== manifest.outputFiles[name]);
  if (mismatches.length) throw new Error('QQ SDK source/type/dist package file hashes differ: ' + mismatches.join(', '));
  await writeFile(join(output, 'MBOT_PATCH.json'), manifestBytes);
  actual['MBOT_PATCH.json'] = hash(manifestBytes);
  return { lifecycleVersion: manifest.lifecycleVersion, upstreamIntegrity: manifest.upstream.integrity, files: actual };
}
