// Installed Web profile: real command cards, native Inbox, restart and same-Session wake.
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, writeFile, access, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const { chromium } = await import(process.env.MBOT_PLAYWRIGHT_MODULE || 'playwright')
const repo = fileURLToPath(new URL('../', import.meta.url))
const root = await mkdtemp('/tmp/mbot-gui-sleep.')
const env = { ...process.env, DSH_HOME: join(root, 'dsh'), TMPDIR: root,
  COREPACK_HOME: join(root, 'corepack'), COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
  XDG_CONFIG_HOME: join(root, 'config'), XDG_DATA_HOME: join(root, 'data'),
  XDG_CACHE_HOME: join(root, 'cache'), XDG_STATE_HOME: join(root, 'state'),
  DSH_TELEMETRY_MODE: 'DISABLED', DEEPSEEK_API_KEY: 'disposable-local-sleep-fixture-key',
  MBOT_GUI_COMPACTION_ROOT: root, MBOT_GUI_PACKAGE: join(root, 'dsh/profiles/web/node_modules/dsh-mbot/package.json'),
  GIT_AUTHOR_NAME: 'MBot GUI sleep', GIT_COMMITTER_NAME: 'MBot GUI sleep',
  GIT_AUTHOR_EMAIL: 'mbot-tests@example.invalid', GIT_COMMITTER_EMAIL: 'mbot-tests@example.invalid' }
delete env.MBOT_RUN_ID; delete env.MBOT_WS
const processes = new Set(), hosts = []
function start(program, args) {
  const child = spawn(program, args, { cwd: root, env, stdio: 'pipe' })
  processes.add(child); child.output = ''
  child.stdout.on('data', data => { child.output += data }); child.stderr.on('data', data => { child.output += data })
  child.finished = new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', code => { processes.delete(child); resolve(code) }) })
  return child
}
async function run(program, args) {
  const child = start(program, args), timer = setTimeout(() => child.kill('SIGKILL'), 60000)
  try { assert.equal(await child.finished, 0, child.output); return child.output } finally { clearTimeout(timer) }
}
async function until(check) {
  const deadline = Date.now() + 30000
  while (Date.now() < deadline) { const value = await check(); if (value) return value; await delay(30) }
  throw new Error('Timed out waiting for GUI sleep/wake')
}
const rows = async filename => {
  const text = await readFile(join(root, filename), 'utf8').catch(() => '')
  return text.slice(0, text.lastIndexOf('\n') + 1).split('\n').filter(Boolean).map(line => JSON.parse(line))
}
async function launchHost(port = '0') {
  await rm(join(root, 'fixture-ready'), { force: true })
  const host = start('dsh', ['--profile', 'web', '--no-open', '--host', '127.0.0.1', '--port', port])
  hosts.push(host)
  const url = await until(() => /dsh web: (http:\/\/\S+)/u.exec(host.output)?.[1])
  await until(() => access(join(root, 'fixture-ready')).then(() => true, () => false))
  return { host, url }
}
let browser, page
try {
  const [pack] = JSON.parse(await run('npm', ['pack', repo, '--json', '--ignore-scripts', '--pack-destination', root, '--cache', join(root, 'npm-cache')]))
  await run('dsh', ['plugin', '--profile', 'web', 'add', join(root, pack.filename), '--store-dir', join(root, 'pnpm-store'), '--ignore-scripts'])
  await mkdir(join(root, 'documents'))
  await writeFile(join(env.DSH_HOME, 'profiles/web/cordis.patch.yml'),
    `- id: workspace-controller\n  config:\n    documentsDirectory: ${join(root, 'documents')}\n- id: mbot-runtime\n  config:\n    workers: false\n- id: agent-default-model\n  config:\n    provider: mbot-compaction-fixture\n    model: scripted\n- insert:\n    - id: mbot-compaction-fixture\n      name: ${join(repo, 'tests/gui-compaction-fixture.mjs')}\n`)
  const { host, url } = await launchHost()
  browser = await chromium.launch({ headless: true })
  page = await browser.newPage({ viewport: { width: 1280, height: 1000 } })
  const errors = []; page.on('pageerror', error => errors.push(error.message))
  await page.goto(url); await page.locator('[contenteditable=true]').waitFor()
  await page.getByRole('button', { name: /^(?:继续|Continue)$/u }).waitFor({ timeout: 3000 }).then(() => page.getByRole('button', { name: /^(?:继续|Continue)$/u }).click(), () => {})
  const send = async text => { const input = page.locator('[contenteditable=true]'); await input.click(); await input.fill(text); await input.press('Enter') }
  async function command(text) {
    const before = (await rows('events.jsonl')).filter(row => row.event.type === 'command/done').length
    await send(text)
    return until(async () => {
      const done = (await rows('events.jsonl')).filter(row => row.event.type === 'command/done')
      return done.length > before ? done.at(-1).event.data.text : undefined
    })
  }
  const ws = join(root, 'GUI Sleep Bot'), init = await command(`/mbot init ${ws}`)
  const sessionId = /^Main Session: (session-[0-9a-f-]+)$/mu.exec(init)[1]
  const status = await command('/mbot runtime'), botId = /^Bot: (.+)$/mu.exec(status)[1]
  const maintenanceRequests = (await rows('requests.jsonl')).length
  const preview = JSON.parse(await command('/mbot maintain archive-transcripts --before-month 2026-11 --dry-run'))
  assert.equal(preview.operation, 'archive-transcripts'); assert.equal(preview.commit, null)
  await page.getByText('archive-transcripts', { exact: false }).last().waitFor()
  assert.equal(JSON.parse(await command('/mbot maintain gc')).ok, true)
  assert.equal((await rows('requests.jsonl')).length, maintenanceRequests)
  assert.ok((await command('/mbot runtime')).includes(sessionId))
  await send('before sleep')
  await until(() => page.locator('[data-mbot-audit="1"]').getAttribute('data-phase').catch(() => null).then(value => value === 'committed'))
  const checkpoint = JSON.parse(await command('/mbot_fixture_checkpoint'))
  const before = (await rows('requests.jsonl')).length
  const botctl = join(root, 'dsh/profiles/web/node_modules/dsh-mbot/bin/botctl')
  await run(botctl, ['sleep', '--profile', 'web', '--bot', botId, '--skip-dream'])
  assert.match(await command('/mbot runtime'), /MBot Runtime: sleeping/u)
  const pending = 'original input while sleeping'
  await send(pending)
  await until(async () => (await rows('events.jsonl')).some(row => row.sessionId === sessionId && row.event.type === 'turn/end' && row.event.data.turn === 2))
  const inbox = JSON.parse(await command('/mbot_fixture_inbox'))
  assert.equal(inbox.sessionId, sessionId); assert.equal(inbox.nextTurn.length, 1)
  assert.ok(JSON.stringify(inbox.nextTurn).includes(pending))
  assert.equal((await rows('requests.jsonl')).length, before)
  assert.match(await command('/mbot runtime'), /Queued: 1 next-turn/u)
  await page.getByText('MBot Runtime: sleeping', { exact: false }).last().waitFor()
  await page.screenshot({ path: join(root, 'sleep-inbox.png'), fullPage: true })
  await page.reload(); await page.locator('[contenteditable=true]').waitFor()
  assert.match(await command('/mbot runtime'), /MBot Runtime: sleeping/u)
  assert.deepEqual(JSON.parse(await command('/mbot_fixture_inbox')), inbox)

  // Flush above establishes the persisted Inbox before an actual Host crash.
  host.kill('SIGKILL'); await host.finished
  await launchHost(new URL(url).port)
  await page.reload(); await page.locator('[contenteditable=true]').waitFor()
  const cold = await until(async () => {
    const status = await command('/mbot runtime')
    return status.includes('MBot Runtime: sleeping') ? status : undefined
  })
  assert.match(cold, /MBot Runtime: sleeping/u); assert.ok(cold.includes(sessionId))
  assert.deepEqual(JSON.parse(await command('/mbot_fixture_inbox')), inbox)
  assert.equal((await rows('requests.jsonl')).length, before)
  const woken = await command('/mbot wake')
  assert.match(woken, /Bot woke up\./u); assert.ok(woken.includes(sessionId))
  assert.match(woken, /Queued: 1 next-turn/u)
  await page.getByText('Bot woke up.', { exact: false }).last().waitFor()
  assert.deepEqual(JSON.parse(await command('/mbot_fixture_inbox')), inbox)
  assert.deepEqual(JSON.parse(await command('/mbot_fixture_checkpoint')), checkpoint)
  // Wake currently reopens admission; the next real input drives the native queue.
  await send('continue after wake')
  await until(() => page.locator('[data-mbot-audit="3"]').getAttribute('data-phase').catch(() => null).then(value => value === 'committed'))
  await until(async () => {
    const requests = await rows('requests.jsonl')
    return requests.slice(before).some(request => request.inputs.some(text => text.includes('continue after wake')))
  })
  await until(async () => {
    const status = await command('/mbot runtime')
    return /MBot Runtime: idle/u.test(status) && /Queued: 0 next-turn, 0 next-step/u.test(status)
  })
  const requests = await rows('requests.jsonl')
  assert.ok(requests.length > before); assert.ok(requests.every(request => request.sessionId === sessionId))
  assert.ok(requests.at(-1).inputs.some(text => text.includes(pending)))
  assert.ok(requests.at(-1).inputs.some(text => text.includes('continue after wake')))
  assert.equal((await rows('events.jsonl')).filter(row => row.sessionId === sessionId && row.event.type === 'user/message' && row.event.data.id === inbox.nextTurn[0].id).length, 1)
  assert.equal(JSON.parse(await command('/mbot_fixture_inbox')).nextTurn.length, 0)
  assert.equal(execFileSync('git', ['-C', ws, 'status', '--porcelain'], { encoding: 'utf8' }), '')
  assert.deepEqual(errors, [])
  await page.screenshot({ path: join(root, 'wake-continued.png'), fullPage: true })
  console.log(`Installed GUI sleep passed: ${sessionId}, repository preview/GC cards without model calls, sleeping card, original Inbox, refresh, SIGKILL/restart, wake and continued audit.`)
} catch (error) {
  if (page) await page.screenshot({ path: join(root, 'failure.png'), fullPage: true }).catch(() => {})
  await writeFile(join(root, 'failure.txt'), error.stack ?? String(error)); throw error
} finally {
  if (browser) await browser.close().catch(() => {})
  for (const child of processes) child.kill('SIGTERM')
  for (const child of processes) await child.finished
  for (const [i, host] of hosts.entries()) await writeFile(join(root, `host-${i + 1}.log`), host.output)
  console.log(`GUI sleep artifacts: ${root}`)
}
