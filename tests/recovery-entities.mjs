// Run with the repository validation flock. Uses a fresh installed Web profile;
// never reads a real profile and never opens a browser or sends a message.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, readFile, writeFile, rename, realpath } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { processIdentity } from './recovery-proc.mjs'

process.umask(0o077)
const repo = dirname(dirname(fileURLToPath(import.meta.url)))
const root = await mkdtemp('/tmp/mbot-recovery-entities.')
const profile = 'recovery-entities', stateFile = join(root, 'state.json')
const env = { PATH: process.env.PATH, LANG: 'C.UTF-8', DSH_HOME: join(root, 'dsh'), AGENTS_HOME: join(root, 'agents'),
  XDG_CONFIG_HOME: join(root, 'config'), XDG_DATA_HOME: join(root, 'data'), XDG_CACHE_HOME: join(root, 'cache'), XDG_STATE_HOME: join(root, 'state'),
  TMPDIR: root, COREPACK_HOME: join(root, 'corepack'), COREPACK_ENABLE_DOWNLOAD_PROMPT: '0', DSH_TELEMETRY_MODE: 'DISABLED',
  npm_config_cache: join(root, 'npm-cache'),
  GIT_AUTHOR_NAME: 'Recovery acceptance', GIT_COMMITTER_NAME: 'Recovery acceptance',
  GIT_AUTHOR_EMAIL: 'mbot-tests@example.invalid', GIT_COMMITTER_EMAIL: 'mbot-tests@example.invalid',
  MBOT_RECOVERY_ENTITIES_STATE: stateFile, MBOT_RECOVERY_ENTITIES_WS: join(root, 'bot') }
const active = new Set()
function launch(args, name, phase) {
  const child = spawn('dsh', args, { cwd: root, env: { ...env, MBOT_RECOVERY_ENTITIES_PHASE: phase ?? '' }, stdio: ['pipe', 'pipe', 'pipe'] })
  active.add(child)
  let output = ''
  const ready = Promise.withResolvers()
  const timer = setTimeout(() => child.kill('SIGKILL'), 120000)
  const collect = data => { output += data; if (output.includes('RECOVERY_ENTITIES_READY\n')) ready.resolve() }
  child.stdout.on('data', collect); child.stderr.on('data', collect)
  const closed = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', async (code, signal) => {
      clearTimeout(timer); active.delete(child)
      await writeFile(join(root, `${name}.log`), output.replace(/([?&]token=)[^\s&]+/gu, '$1[REDACTED]'))
      if (code === 0 || phase === 'seed' && signal === 'SIGKILL') resolve({ code, signal })
      else { const error = new Error(`Entity acceptance ${name} failed (${code ?? signal}); inspect ${root}/${name}.log`); ready.reject(error); reject(error) }
    })
  })
  closed.catch(() => {}); ready.promise.catch(() => {})
  return { child, ready: ready.promise, closed }
}
try {
  await launch(['--profile', profile, '--from-default-profile', 'web', '--dump-config'], 'default').closed
  await launch(['plugin', '--profile', profile, 'add', repo, '--store-dir', join(root, 'pnpm-store'), '--ignore-scripts'], 'install').closed
  const directory = join(env.DSH_HOME, 'profiles', profile)
  // Default-profile builtins belong to the actual CLI installation; they are
  // not necessarily copied into the profile's plugin node_modules directory.
  let executable
  for (const path of env.PATH.split(':')) {
    try { executable = await realpath(join(path, 'dsh')); break } catch (error) { if (error.code !== 'ENOENT') throw error }
  }
  assert.ok(executable, 'Installed DSH CLI is required')
  const requireCli = createRequire(executable)
  const packageInfo = JSON.parse(await readFile(requireCli.resolve('@deepseek-ai/dsh-api-session-controller/package.json')))
  assert.equal(packageInfo.version, '0.2.2-rc.5')
  const sdk = {}
  for (const name of ['dsh-api-session-controller', 'dsh-api-workspace-controller', 'dsh-agent', 'dsh-session-persistence-jsonl']) {
    const specifier = `@deepseek-ai/${name}`
    const info = JSON.parse(await readFile(requireCli.resolve(`${specifier}/package.json`)))
    assert.equal(info.version, packageInfo.version)
    sdk[name] = { version: info.version, sourceHash: createHash('sha256').update(await readFile(requireCli.resolve(specifier))).digest('hex') }
  }
  const patch = [
    '- id: sandbox-policy', '  config:', '    mode: danger-full-access',
    '- id: approval', '  config:', '    policy: never', '- id: agent-instructions', '  disabled: true',
    '- insert:', '    - id: recovery-entities-probe', `      name: '${join(repo, 'tests/recovery-entities-probe.mjs')}'`,
  ].join('\n') + '\n'
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'cordis.patch.yml'), patch)
  const args = ['--profile', profile, '--no-open', '--host', '127.0.0.1', '--port', '0']
  const seed = launch(args, 'seed', 'seed')
  await seed.ready
  const state = JSON.parse(await readFile(stateFile, 'utf8'))
  await launch(args, 'contend', 'contend').closed
  seed.child.kill('SIGKILL'); await seed.closed
  assert.equal((await processIdentity(state.identity.pid)).state, 'absent')
  const archived = join(root, 'native-session-preserved')
  await rename(state.location, archived)
  await launch(args, 'missing', 'missing').closed
  await rename(archived, state.location)
  await launch(args, 'restored', 'restored').closed
  const reports = await Promise.all(['contend', 'missing', 'restored'].map(async phase => JSON.parse(await readFile(`${stateFile}.${phase}`))))
  const report = { node: process.version, sdk, success: true, checks: [...state.checks, ...reports.flatMap(report => report.checks)],
    originalHost: state.identity, contender: reports[0].identity, restoredHost: reports[2].identity,
    git: state.scene, nativeHash: state.nativeHash, inboxHash: reports[2].inboxHash }
  await writeFile(join(root, 'acceptance.json'), JSON.stringify(report, null, 2))
  console.log(JSON.stringify({ success: true, artifacts: root, checks: report.checks }))
} finally {
  await Promise.all([...active].map(child => new Promise(resolve => { child.once('close', resolve); child.kill('SIGKILL') })))
  console.log(`Entity acceptance artifacts: ${root}`)
}
