// Real browser acceptance over an installed tarball and an isolated DSH Web host.
// Supply MBOT_PLAYWRIGHT_MODULE and PLAYWRIGHT_BROWSERS_PATH for /tmp installations.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, readFile, writeFile, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const { chromium } = await import(process.env.MBOT_PLAYWRIGHT_MODULE || 'playwright')
const repo = fileURLToPath(new URL('../', import.meta.url))
const root = await mkdtemp('/tmp/mbot-gui-management.')
const env = { ...process.env, DSH_HOME: join(root, 'dsh'), TMPDIR: root,
  XDG_CONFIG_HOME: join(root, 'config'), XDG_DATA_HOME: join(root, 'data'),
  XDG_CACHE_HOME: join(root, 'cache'), XDG_STATE_HOME: join(root, 'state'),
  COREPACK_HOME: join(root, 'corepack'), COREPACK_ENABLE_DOWNLOAD_PROMPT: '0', DSH_TELEMETRY_MODE: 'DISABLED',
  GIT_AUTHOR_NAME: 'mbot GUI tests', GIT_COMMITTER_NAME: 'mbot GUI tests',
  GIT_AUTHOR_EMAIL: 'mbot-tests@example.invalid', GIT_COMMITTER_EMAIL: 'mbot-tests@example.invalid' }
delete env.DEEPSEEK_API_KEY
delete env.MBOT_WS
delete env.MBOT_RUN_ID
const processes = new Set()
function start(program, args) {
  const child = spawn(program, args, { cwd: root, env, stdio: 'pipe' })
  processes.add(child)
  child.output = ''
  child.stdoutText = ''
  child.stdout.on('data', data => { child.output += data; child.stdoutText += data })
  child.stderr.on('data', data => { child.output += data })
  child.finished = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', code => { processes.delete(child); resolve(code) })
  })
  return child
}
async function run(program, args) {
  const child = start(program, args)
  const timer = setTimeout(() => child.kill('SIGKILL'), 60000)
  timer.unref()
  let code
  try { code = await child.finished } finally { clearTimeout(timer) }
  assert.equal(code, 0, child.output)
  return child.stdoutText
}
async function until(check, timeout = 15000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const value = await check()
    if (value) return value
    await delay(50)
  }
  throw new Error('Timed out waiting for GUI acceptance condition')
}
let browser
try {
  const [packed] = JSON.parse(await run('npm', ['pack', repo, '--json', '--ignore-scripts', '--pack-destination', root, '--cache', join(root, 'npm-cache')]))
  await run('dsh', ['plugin', '--profile', 'web', 'add', join(root, packed.filename), '--store-dir', join(root, 'pnpm-store'), '--ignore-scripts'])
  await mkdir(join(root, 'documents'))
  const profilePatch = join(env.DSH_HOME, 'profiles', 'web', 'cordis.patch.yml')
  // This observer supplies evidence only; it never changes session/model behavior.
  const observer = join(root, 'observer.mjs')
  const eventsPath = join(root, 'events.jsonl')
  await writeFile(observer, `import { appendFileSync } from 'node:fs'\nexport function apply(ctx) { ctx.on('session/event', (session, event) => { appendFileSync(${JSON.stringify(eventsPath)}, JSON.stringify({sessionId: session.id, event}) + '\\n') }) }\n`)
  await writeFile(profilePatch, `- id: workspace-controller\n  config:\n    documentsDirectory: ${join(root, 'documents')}\n- insert:\n    - id: mbot-gui-observer\n      name: ${observer}\n`)
  async function host() {
    const child = start('dsh', ['--profile', 'web', '--no-open', '--host', '127.0.0.1', '--port', '0'])
    const url = await until(() => /dsh web: (http:\/\/\S+)/u.exec(child.output)?.[1])
    return { child, url }
  }
  let server = await host()
  browser = await chromium.launch({ headless: true })
  const context = await browser.newContext({ viewport: { width: 1280, height: 960 } })
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', message => { if (['warning', 'error'].includes(message.type())) console.log('browser:', message.text()) })
  await page.goto(server.url)
  await page.locator('[contenteditable=true]').waitFor()
  const welcome = page.getByRole('button', { name: '继续', exact: true })
  await welcome.waitFor({ timeout: 3000 }).then(() => welcome.click(), () => {})

  async function panel(target = page) {
    const dismiss = target.getByRole('dialog').getByRole('button', { name: /^(关闭|继续|稍后配置)$/u }).first()
    if (await dismiss.isVisible()) await dismiss.click()
    for (let attempt = 0; ; attempt++) {
      try { await target.getByRole('button', { name: '插件', exact: true }).click({ timeout: 2000 }); break }
      catch (error) {
        if (attempt >= 3 || !await dismiss.isVisible()) throw error
        await dismiss.click()
      }
    }
    await target.getByRole('button', { name: '查看 MBot', exact: true }).click()
    await target.locator('[data-mbot-panel]').waitFor()
    await target.locator('[data-mbot-panel][data-mbot-revision]').waitFor()
  }
  await panel()
  const witness = await context.newPage()
  await witness.goto(server.url)
  await witness.locator('[contenteditable=true]').waitFor()
  await panel(witness)
  const rows = target => target.locator('[data-mbot-bot]')
  const result = () => page.locator('[data-mbot-result]')
  const observed = async () => (await readFile(eventsPath, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  async function act(action, id) {
    await page.locator(`[data-mbot-${action}="${id ?? 'true'}"]`).click()
    if (action === 'open') { await page.locator('[contenteditable=true]').waitFor(); return }
    await page.locator('[data-mbot-panel][aria-busy="false"]').waitFor()
    await result().waitFor()
    assert.equal(await result().getAttribute('data-mbot-result'), 'ok', await result().innerText())
  }
  const workspace = join(root, '文档', 'Panel A')
  await page.locator('[data-mbot-directory]').fill(workspace)
  await act('init')
  await until(async () => await rows(page).count() === 1)
  const botA = await rows(page).first().getAttribute('data-mbot-bot')
  await until(async () => await rows(page).first().getAttribute('data-binding') === 'ready')
  const mainA = /session-[0-9a-f-]+/u.exec(await rows(page).innerText())[0]
  assert.equal(await rows(page).getAttribute('data-diagnostic'), 'ready')
  await until(async () => await rows(witness).count() === 1)
  assert.ok((await rows(witness).innerText()).includes(botA))
  const imported = join(root, '文档', 'Panel B')
  await run(join(repo, 'bin', 'mbot'), ['init', imported])
  const importHead = await run('git', ['-C', imported, 'rev-parse', 'HEAD'])
  await page.locator('[data-mbot-directory]').fill(imported)
  await act('import')
  await until(async () => await rows(page).count() === 2)
  const botB = await rows(page).nth(1).getAttribute('data-mbot-bot')
  assert.ok((await rows(page).first().innerText()).includes('[当前]'))
  await act('import')
  assert.equal(await rows(page).count(), 2, 'Repeated import must not duplicate identities')
  await act('select', botB)
  await until(async () => (await witness.locator(`[data-mbot-bot="${botB}"]`).innerText()).includes('[当前]'))
  await act('repair', botA)
  assert.ok((await rows(page).first().innerText()).includes(mainA), 'Repair must keep the existing main Session')
  assert.equal(await run('git', ['-C', imported, 'rev-parse', 'HEAD']), importHead)
  await page.locator('[data-mbot-panel]').screenshot({ path: join(root, 'instances.png') })
  await act('open', botA)
  await page.locator('[contenteditable=true]').waitFor()
  assert.equal(await witness.locator('[data-mbot-panel]').count(), 1, 'Opening affects only the initiating window')
  const input = page.locator('[contenteditable=true]')
  for (let attempt = 0; ; attempt++) {
    try { await input.click({ timeout: 2000 }); break }
    catch (error) {
      const dismiss = page.getByRole('dialog').getByRole('button', { name: /^(关闭|继续|稍后配置)$/u }).first()
      if (attempt >= 3 || !await dismiss.isVisible()) throw error
      await dismiss.click()
    }
  }
  await input.fill('/mbot status'); await input.press('Enter')
  await until(async () => (await observed()).some(row => row.event.type === 'command/done'))
  const command = (await observed()).filter(row => row.event.type === 'command/done').at(-1)
  assert.equal(command.sessionId, mainA)
  assert.ok(command.event.data.text.includes(workspace), 'A bound Session must retain A despite selecting B')
  await panel()
  await page.reload(); await page.locator('[contenteditable=true]').waitFor(); await panel()
  await until(async () => await rows(page).count() === 2)
  await witness.close()
  await context.setOffline(true)
  await page.locator('[data-mbot-refresh]').click()
  await page.locator('[data-mbot-panel] [role="alert"]').waitFor()
  assert.equal(await page.locator(`[data-mbot-select="${botA}"]`).isDisabled(), true)
  await context.setOffline(false)
  await page.locator('[data-mbot-refresh]').click()
  await until(async () => await page.locator('[data-mbot-panel] [role="alert"]').count() === 0)
  assert.equal(await page.locator(`[data-mbot-select="${botA}"]`).isEnabled(), true)
  server.child.kill('SIGINT'); await server.child.finished
  server = await host(); await page.goto(server.url)
  await page.locator('[contenteditable=true]').waitFor(); await panel()
  await until(async () => await rows(page).count() === 2)
  assert.ok((await rows(page).first().innerText()).includes(mainA))
  assert.ok((await rows(page).nth(1).innerText()).includes('[当前]'))
  await page.locator('[data-mbot-panel]').screenshot({ path: join(root, 'restart.png') })
  // Live diagnostic refresh does not require a working Session or data repository.
  const offline = `${workspace}.offline`
  await rename(workspace, offline)
  try {
    await page.locator('[data-mbot-refresh]').click()
    await page.locator(`[data-mbot-bot="${botA}"] [data-mbot-issue="data-missing"]`).waitFor()
    await page.locator(`[data-mbot-repair="${botA}"]`).click()
    await page.locator('[data-mbot-result="error"]').waitFor()
    assert.ok((await result().innerText()).length > 0)
    await page.locator('[data-mbot-directory]').fill(join(root, 'Panel C'))
    await act('init')
    await until(async () => await rows(page).count() === 3)
    await page.locator('[data-mbot-panel]').screenshot({ path: join(root, 'missing-data.png') })
    await page.locator(`[data-mbot-remove="${botA}"]`).click()
    await page.locator(`[data-mbot-confirm-remove="${botA}"]`).click()
    await page.locator('[data-mbot-result="ok"]').waitFor()
    await until(async () => await rows(page).count() === 2)
    assert.ok((await page.locator('[data-mbot-retired]').innerText()).includes(botA))
  } finally { await rename(offline, workspace) }
  await page.locator('[data-mbot-panel]').screenshot({ path: join(root, 'retirement.png') })
  // Exercise actual package switches so Remote descriptors must withdraw/remount.
  await page.getByRole('switch', { name: '启用 MBot', exact: true }).click()
  await until(async () => await page.locator('[data-mbot-panel]').count() === 0)
  await until(async () => await page.getByRole('switch', { name: '启用 MBot', exact: true }).getAttribute('aria-checked') === 'false')
  await page.getByRole('switch', { name: '启用 MBot', exact: true }).click()
  await until(async () => await page.getByRole('switch', { name: '启用 MBot', exact: true }).getAttribute('aria-checked') === 'true')
  await page.locator('[data-mbot-panel]').waitFor()
  await until(async () => await rows(page).count() === 2)
  assert.ok((await page.locator('[data-mbot-retired]').innerText()).includes(botA))
  await page.getByRole('button', { name: '卸载 MBot', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: '卸载', exact: true }).click()
  await until(async () => await page.locator('[data-mbot-panel]').count() === 0)
  assert.equal(await run('git', ['-C', imported, 'rev-parse', 'HEAD']), importHead)
  assert.deepEqual(errors, [])
  assert.ok((await observed()).every(row => !['user/message', 'assistant/message', 'turn/start', 'llm/request'].includes(row.event.type)), 'Management must not start model turns')
  console.log('GUI PASS: installed panel/create/import/dedup/select/repair/open/multi-window/reload/reconnect/restart/diagnostic/missing-data/create-after-failure/remove/toggle/uninstall/no-model')
} catch (error) {
  for (const context of browser?.contexts() ?? []) for (const [index, page] of context.pages().entries()) {
    await page.screenshot({ path: join(root, `failure-${index}.png`), fullPage: true }).catch(() => {})
    await writeFile(join(root, `failure-${index}.txt`), await page.locator('body').innerText()).catch(() => {})
  }
  throw error
} finally {
  await browser?.close()
  for (const child of processes) { await writeFile(join(root, 'host.log'), child.output); child.kill('SIGINT') }
  await Promise.allSettled([...processes].map(child => child.finished))
  console.log(`GUI artifacts: ${root}`)
}
