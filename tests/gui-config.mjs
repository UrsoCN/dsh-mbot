// Installed-tarball acceptance with agent-browser, isolated DSH data and no model key.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, writeFile, access, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { openNativeRead } from '../plugin/dsh-adapter/storage.js'

const repo = fileURLToPath(new URL('../', import.meta.url))
const root = await mkdtemp('/tmp/mbot-gui-config.')
const env = { ...process.env, DSH_HOME: join(root, 'dsh'), TMPDIR: root,
  XDG_CONFIG_HOME: join(root, 'config'), XDG_DATA_HOME: join(root, 'data'), XDG_STATE_HOME: join(root, 'state'), XDG_CACHE_HOME: join(root, 'cache'),
  COREPACK_HOME: join(root, 'corepack'), COREPACK_ENABLE_DOWNLOAD_PROMPT: '0', DSH_TELEMETRY_MODE: 'DISABLED',
  GIT_AUTHOR_NAME: 'MBot config acceptance', GIT_COMMITTER_NAME: 'MBot config acceptance',
  GIT_AUTHOR_EMAIL: 'mbot-tests@example.invalid', GIT_COMMITTER_EMAIL: 'mbot-tests@example.invalid',
  AGENT_BROWSER_SOCKET_DIR: join(root, 'browser'), AGENT_BROWSER_CONFIG: join(root, 'browser.json'),
  AGENT_BROWSER_NO_VERSION_CHECK: '1', AGENT_BROWSER_DOWNLOAD_PATH: join(root, 'downloads') }
for (const key of Object.keys(env)) if (/KEY|PASSWORD|SECRET|TOKEN/iu.test(key) || key.startsWith('MBOT_') || key.startsWith('DSH_MBOT_')) delete env[key]
env.MBOT_PUSH_TIMEOUT = '45'
env.MBOT_GUI_CONFIG_ROOT = root
env.MBOT_GUI_PACKAGE = join(env.DSH_HOME, 'profiles/web/node_modules/dsh-mbot/package.json')
await mkdir(env.AGENT_BROWSER_SOCKET_DIR)
await writeFile(env.AGENT_BROWSER_CONFIG, '{}\n')
const processes = new Set()
function start(program, args) {
  const child = spawn(program, args, { cwd: args[0] === 'session' && args[1] === 'id' ? repo : root, env, stdio: 'pipe' })
  child.output = ''; child.stdoutText = ''
  child.stdout.on('data', data => { child.output += data; child.stdoutText += data })
  child.stderr.on('data', data => { child.output += data })
  child.finished = new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', code => { processes.delete(child); resolve(code) }) })
  processes.add(child)
  return child
}
async function run(program, args) {
  const child = start(program, args)
  const timer = setTimeout(() => child.kill('SIGKILL'), 60000)
  timer.unref()
  try { assert.equal(await child.finished, 0, child.output); return child.stdoutText }
  finally { clearTimeout(timer) }
}
async function until(check, timeout = 20000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) { const value = await check(); if (value) return value; await delay(100) }
  throw new Error('Timed out waiting for configuration acceptance')
}
const executable = process.env.MBOT_AGENT_BROWSER || 'agent-browser'
const session = (await run(executable, ['session', 'id', '--scope', 'worktree', '--prefix', 'mbot-config'])).trim()
async function browser(...args) {
  if (['click', 'fill', 'select', 'check', 'uncheck'].includes(args[0]) && !args[1].startsWith('@')) {
    await browser('wait', args[1])
    await browser('scrollintoview', args[1])
  }
  if (args[0] === 'find' && args[1] === 'role' && args.includes('--name')) {
    const index = args.indexOf('--name') + 1
    const names = { '插件': ['插件', 'Plugins'], '查看 MBot': ['查看 MBot', 'View MBot'],
      '启用 MBot': ['启用 MBot', 'Enable MBot'], '卸载 MBot': ['卸载 MBot', 'Uninstall MBot'], '卸载': ['卸载', 'Uninstall'] }[args[index]] ?? [args[index]]
    const controls = args[2] === 'switch' ? '[role=switch]' : 'button,[role=button]'
    const match = `element=>${JSON.stringify(names)}.includes(element.getAttribute('aria-label')??element.textContent.trim())`
    await browser('wait', '--fn', `Array.from(document.querySelectorAll(${JSON.stringify(controls)})).some(${match})`)
    const control = await inspect(`(()=>{
      const element=Array.from(document.querySelectorAll(${JSON.stringify(controls)})).find(${match});
      const name=element.getAttribute('aria-label')??element.textContent.trim();
      if(element.getAttribute('aria-label')) return {name,selector:'[aria-label='+JSON.stringify(name)+']'};
      const path=[];let node=element;
      while(node&&node!==document.body){path.unshift(node.localName+':nth-child('+(Array.from(node.parentElement.children).indexOf(node)+1)+')');node=node.parentElement}
      return {name,selector:'body > '+path.join(' > ')}
    })()`)
    args[index] = control.name
    if (args[3] === 'click') return browser('click', control.selector)

  }
  const answer = JSON.parse(await run(executable, ['--session', session, '--json', ...args]))
  assert.equal(answer.success, true, JSON.stringify(answer))
  return answer.data
}
async function inspect(expression) { return (await browser('eval', expression)).result }
async function snapshot() {
  const result = await browser('snapshot', '-i')
  await writeFile(join(root, 'last-snapshot.json'), JSON.stringify(result, null, 2))
  return result
}
async function panel() {
  await until(async () => {
    const current = await snapshot()
    const dismiss = Object.entries(current.refs ?? {}).find(([, ref]) => ref.role === 'button' && ['继续', '关闭', '稍后配置', 'Continue', 'Close', 'Set up later'].includes(ref.name))
    if (dismiss) {
      await browser('wait', '--fn', `!Array.from(document.querySelectorAll('button')).some(button=>button.textContent.trim()===${JSON.stringify(dismiss[1].name)}&&button.disabled)`)
      const fresh = await snapshot()
      const ready = Object.entries(fresh.refs ?? {}).find(([, ref]) => ref.role === 'button' && ref.name === dismiss[1].name)
      if (ready) await browser('find', 'role', 'button', 'click', '--name', ready[1].name, '--exact')
      return false
    }
    return inspect(`Array.from(document.querySelectorAll('button')).some(button=>{
      if(button.disabled || !['插件','Plugins'].includes(button.getAttribute('aria-label'))) return false;
      const r=button.getBoundingClientRect(), hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);
      return hit===button||button.contains(hit)
    })`)
  }, 40000)
  await browser('find', 'role', 'button', 'click', '--name', '插件', '--exact')
  await snapshot()
  await browser('find', 'role', 'button', 'click', '--name', '查看 MBot', '--exact')
  await browser('wait', '[data-mbot-panel][data-mbot-revision]')
  await snapshot()
}
async function settle() { await browser('wait', '[data-mbot-panel][aria-busy=false]'); await snapshot() }
const field = key => `[data-mbot-config-field="${key}"]`
const git = (ws, ...args) => run('git', ['-C', ws, ...args]).then(text => text.trim())
let server, opened = false
const hostLogs = []
try {
  const [packed] = JSON.parse(await run('npm', ['pack', repo, '--json', '--ignore-scripts', '--pack-destination', root, '--cache', join(root, 'npm-cache')]))
  await run('dsh', ['plugin', '--profile', 'web', 'add', join(root, packed.filename), '--store-dir', join(root, 'pnpm-store'), '--ignore-scripts'])
  const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
  const productFiles = packed.files.map(file => file.path).filter(path => /^(?:core|plugin|bin|lib|templates)\//u.test(path)
    || ['package.json', 'cordis.patch.yml'].includes(path)).sort()
  const installedRoot = join(env.DSH_HOME, 'profiles/web/node_modules/dsh-mbot')
  const files = []
  for (const path of productFiles) {
    const source = await readFile(join(repo, path)), installed = await readFile(join(installedRoot, path))
    assert.deepEqual(installed, source, `Installed GUI product bytes differ: ${path}`)
    files.push({ path, sha256: sha256(installed) })
  }
  const packageEvidence = { sourceCommit: (await run('git', ['-C', repo, 'rev-parse', 'HEAD'])).trim(),
    tarball: packed.filename, tarballSha256: sha256(await readFile(join(root, packed.filename))),
    productSha256: sha256(JSON.stringify(files)), files,
    fixtureSha256: sha256(await readFile(join(repo, 'tests/gui-config-fixture.mjs'))),
    guiHarnessSha256: sha256(await readFile(join(repo, 'tests/gui-config.mjs'))) }
  await writeFile(join(root, 'package-evidence.json'), JSON.stringify(packageEvidence, null, 2))
  await mkdir(join(root, 'documents'))
  const events = join(root, 'events.jsonl')
  await writeFile(join(env.DSH_HOME, 'profiles/web/cordis.patch.yml'), `- id: workspace-controller\n  config:\n    documentsDirectory: ${join(root, 'documents')}\n- id: agent-default-model\n  config:\n    provider: mbot-config-one\n    model: first\n- insert:\n    - id: mbot-config-fixture\n      name: ${join(repo, 'tests/gui-config-fixture.mjs')}\n`)
  async function launch() {
    await unlink(join(root, 'fixture-ready')).catch(error => { if (error.code !== 'ENOENT') throw error })
    const child = start('dsh', ['--profile', 'web', '--no-open', '--host', '127.0.0.1', '--port', '0'])
    const url = await until(() => /dsh web: (http:\/\/\S+)/u.exec(child.output)?.[1], 40000)
    await until(() => access(join(root, 'fixture-ready')).then(() => true, () => false))
    return { child, url }
  }
  server = await launch()
  opened = true; await browser('open', server.url)
  await browser('wait', '[contenteditable=true]'); await panel()
  const a = join(root, 'Panel A'), b = join(root, 'Panel B')
  await browser('fill', '[data-mbot-directory]', a)
  await browser('click', '[data-mbot-init]'); await settle()
  const botA = await inspect('document.querySelector("[data-mbot-bot]").dataset.mbotBot')
  const mainA = await inspect('document.querySelector("[data-mbot-bot]").innerText.match(/(?:主会话|Main Session): (\\S+)/)[1]')
  await browser('click', `[data-mbot-open="${botA}"]`)
  await browser('wait', '[contenteditable=true]'); await panel()
  await run(join(repo, 'bin/mbot'), ['init', b])
  await browser('fill', '[data-mbot-directory]', b)
  await browser('click', '[data-mbot-import]'); await settle()
  const botB = await inspect(`Array.from(document.querySelectorAll('[data-mbot-bot]')).find(e=>e.dataset.mbotBot!==${JSON.stringify(botA)}).dataset.mbotBot`)
  let headB = await git(b, 'rev-parse', 'HEAD')
  const rows = async filename => {
    const value = await readFile(join(root, filename), 'utf8').catch(() => '')
    return value.slice(0, value.lastIndexOf('\n') + 1).split('\n').filter(Boolean).map(line => JSON.parse(line))
  }
  const requests = async () => (await rows('requests.jsonl')).filter(row => !row.purpose)
  const audits = []
  async function talk(botId, workspace, text, expected) {
    const head = await git(workspace, 'rev-parse', 'HEAD')
    const eventCut = (await rows('events.jsonl')).length
    await browser('click', `[data-mbot-open="${botId}"]`)
    await browser('wait', '[contenteditable=true]')
    await browser('click', '[contenteditable=true]'); await browser('fill', '[contenteditable=true]', text); await browser('press', 'Enter')
    await until(async () => {
      const failed = (await rows('events.jsonl')).slice(eventCut).find(row => row.sessionId === expected.sessionId
        && row.event.type === 'plugin:mbot/runtime-turn' && ['failed', 'rejected'].includes(row.event.data.phase))
      assert.equal(failed, undefined, `UI conversation failed: ${JSON.stringify(failed?.event.data)}`)
      return (await requests()).some(row => row.text === text)
    })
    await until(async () => await git(workspace, 'rev-parse', 'HEAD') !== head && !(await access(join(workspace, '.mbot/active-turn.json')).then(() => true, () => false)))
    const committed = await git(workspace, 'rev-parse', 'HEAD')
    const receipt = await until(async () => (await rows('events.jsonl')).slice(eventCut).find(row => row.sessionId === expected.sessionId
      && row.event.type === 'plugin:mbot/runtime-turn' && row.event.data.head === committed && row.event.data.phase === 'committed'))
    assert.equal(receipt.event.data.success, true)
    assert.equal(receipt.event.data.outcome, 'completed')
    audits.push(receipt.event.data)
    await until(async () => await inspect(`document.body.innerText.includes(${JSON.stringify(`GUI reply: ${text}`)})`))
    await until(async () => await inspect(`document.querySelector('[data-mbot-audit="${receipt.event.data.turn}"][data-phase="committed"]')?.innerText.includes(${JSON.stringify(committed.slice(0, 12))})`))
    await browser('screenshot', join(root, `conversation-${text}.png`))
    const native = (await rows('events.jsonl')).slice(eventCut).filter(row => row.sessionId === expected.sessionId)
    assert.ok(native.some(row => row.event.type === 'request/header' && row.event.data.header.config.provider === expected.provider
      && row.event.data.header.config.model === expected.model), 'The native request header must match the selected model')
    assert.ok(native.some(row => row.event.type === 'assistant/message'
      && row.event.data.message.content.some(block => block.text === `GUI reply: ${text}`)))
    const request = (await requests()).find(row => row.text === text)
    for (const [key, value] of Object.entries(expected)) assert.equal(request[key], value, `${text}: ${key}`)
    assert.equal((await requests()).filter(row => row.text === text).length, 1)
    assert.equal(await git(workspace, 'status', '--porcelain'), '')
    await panel()
    return request
  }
  await talk(botA, a, 'config-a-before', { sessionId: mainA, provider: 'mbot-config-one', model: 'first', workers: true, compactMaxBytes: 262144 })
  const beforeEditing = (await requests()).length
  console.log('GUI phase: installed create/open and first audited conversation')
  await browser('click', `[data-mbot-config-edit="${botA}"]`); await snapshot()
  const initialVersion = await inspect('document.querySelector("[data-mbot-config-editor]").dataset.configVersion')
  assert.match(initialVersion, /^config-v1:[a-f0-9]{64}$/u)
  const initialRevision = await inspect('document.querySelector("[data-mbot-panel]").dataset.mbotRevision')
  await browser('fill', field('MBOT_TIMEOUT'), '180')
  await browser('fill', field('MBOT_MEMORY_MAX_LINES'), '160')
  await browser('fill', field('MBOT_PUSH_TIMEOUT'), '60')
  const firstTab = (await browser('tab')).tabs[0].tabId
  assert.equal(typeof firstTab, 'string')
  await browser('tab', 'new', '--label', 'witness', server.url)
  await browser('wait', '[contenteditable=true]'); await panel()
  const secondTab = 'witness'
  await browser('click', `[data-mbot-config-edit="${botA}"]`)
  await browser('fill', field('MBOT_TIMEOUT'), '240')
  await browser('tab', firstTab); await snapshot()
  await browser('click', '[data-mbot-config-save]'); await settle()
  assert.match(await git(a, 'log', '-1', '--format=%s'), /^human: update config/)
  assert.match(await readFile(join(a, '.mbot/config'), 'utf8'), /^MBOT_TIMEOUT=180$/mu)
  assert.equal(await inspect(`document.querySelector('${field('MBOT_TIMEOUT')}').value`), '180')
  assert.ok((await inspect('document.querySelector("[data-mbot-config-effective=MBOT_PUSH_TIMEOUT]").innerText')).includes('45'))
  assert.match(await readFile(join(a, '.mbot/config'), 'utf8'), /^MBOT_PUSH_TIMEOUT=60$/mu)
  const savedHead = await git(a, 'rev-parse', 'HEAD')
  assert.equal(await inspect('document.querySelector("[data-mbot-panel]").dataset.mbotRevision'), initialRevision, 'Config CAS must work without a registry revision change')
  assert.notEqual(await inspect('document.querySelector("[data-mbot-config-editor]").dataset.configVersion'), initialVersion)
  await browser('screenshot', join(root, 'configuration-saved.png'))
  await browser('tab', secondTab); await browser('click', '[data-mbot-refresh]'); await snapshot()
  await browser('wait', '[data-mbot-config-conflict]')
  assert.equal(await inspect(`document.querySelector('${field('MBOT_TIMEOUT')}').value`), '240')
  await browser('click', '[data-mbot-config-save]'); await settle()
  assert.equal(await inspect('document.querySelector("[data-mbot-result]").dataset.mbotResult'), 'error')
  assert.equal(await git(a, 'rev-parse', 'HEAD'), savedHead)
  assert.equal(await inspect(`document.querySelector('${field('MBOT_TIMEOUT')}').value`), '240')
  await browser('click', '[data-mbot-config-reload]')
  await until(async () => await inspect(`document.querySelector('${field('MBOT_TIMEOUT')}').value==='180'`))
  await browser('fill', field('MBOT_TIMEOUT'), '240')
  await browser('click', '[data-mbot-config-save]'); await settle()
  await browser('fill', field('MBOT_TIMEOUT'), '0')
  const beforeInvalid = await git(a, 'rev-parse', 'HEAD')
  await browser('click', '[data-mbot-config-save]')
  assert.equal(await inspect('document.querySelector("[data-mbot-config-editor]").checkValidity()'), false)
  assert.equal(await git(a, 'rev-parse', 'HEAD'), beforeInvalid)
  await browser('click', '[data-mbot-config-reload]')
  await until(async () => await inspect(`document.querySelector('${field('MBOT_TIMEOUT')}').value==='240'`))
  await browser('click', '[data-mbot-config-reset="MBOT_TIMEOUT"]')
  await browser('click', '[data-mbot-config-save]'); await settle()
  assert.ok(!(await readFile(join(a, '.mbot/config'), 'utf8')).includes('MBOT_TIMEOUT='))
  assert.ok((await inspect('document.querySelector("[data-mbot-config-effective=MBOT_TIMEOUT]").innerText')).includes('300'))
  assert.equal((await requests()).length, beforeEditing, 'Data editing cannot invoke a business model')
  console.log('GUI phase: data CAS, draft retention, invalid input and reset')
  const modelField = id => `[data-mbot-model="${id}"]`
  const modelValue = (provider, model) => JSON.stringify([provider, model])
  async function modelReady(id) {
    await browser('wait', modelField(id))
    await until(async () => await inspect(`!document.querySelector('${modelField(id)}').disabled`))
  }
  async function saveModel(id, ok) {
    await browser('click', `[data-mbot-model-save="${id}"]`)
    await browser('wait', `[data-mbot-model-editor="${id}"][aria-busy=false] [data-mbot-model-result="${ok ? 'ok' : 'error'}"]`)
  }
  await modelReady(botA)
  await browser('select', modelField(botA), modelValue('mbot-config-one', 'second'))
  await browser('tab', firstTab); await modelReady(botA)
  assert.equal(await inspect(`document.querySelectorAll('[data-mbot-provider^="mbot-config-"]').length`), 2)
  assert.equal(await inspect(`document.querySelectorAll('[data-mbot-credential-ref="MBOT_CONFIG_FIXTURE_KEY"]').length`), 2)
  assert.ok((await inspect('document.querySelector("[data-mbot-model-editor]").innerText')).includes('[REDACTED]'))
  assert.ok(!(await inspect('document.body.innerText')).includes('isolated-configuration-fixture-value'))
  await browser('select', modelField(botA), modelValue('mbot-config-two', 'second')); await saveModel(botA, true)
  const modelSelections = () => rows('events.jsonl').then(records => records.filter(row => row.sessionId === mainA && row.event.type === 'model/selection'))
  const selectionsAfterSave = (await modelSelections()).length
  await browser('tab', secondTab); await browser('click', '[data-mbot-refresh]'); await settle()
  assert.equal(await inspect(`document.querySelector('${modelField(botA)}').value`), modelValue('mbot-config-one', 'second'))
  await saveModel(botA, false)
  assert.match(await inspect('document.querySelector("[data-mbot-model-result]").innerText'), /MODEL_CONFLICT/u)
  assert.equal((await modelSelections()).length, selectionsAfterSave)
  await browser('screenshot', join(root, 'model-conflict.png'))
  await browser('click', `[data-mbot-model-reload="${botA}"]`); await modelReady(botA)
  assert.equal(await inspect(`document.querySelector('${modelField(botA)}').value`), modelValue('mbot-config-two', 'second'))
  await browser('screenshot', join(root, 'model-conflict-reloaded.png'))
  await talk(botA, a, 'config-a-after-model', { sessionId: mainA, provider: 'mbot-config-two', model: 'second' })

  console.log('GUI phase: native model CAS, credentials mask and switched request')

  // Both tabs capture one Runtime configuration/instance version. Loader reload must preserve the stale draft.
  await browser('click', '[data-mbot-runtime-edit]'); await browser('fill', '[data-mbot-runtime-compact]', '65536')
  await browser('tab', firstTab); await browser('click', '[data-mbot-runtime-edit]')
  await browser('uncheck', '[data-mbot-runtime-workers]'); await browser('fill', '[data-mbot-runtime-compact]', '131072')
  await browser('click', '[data-mbot-runtime-save]')
  await until(async () => await inspect('!document.querySelector("[data-mbot-runtime-save]")'))
  await browser('tab', secondTab); await browser('click', '[data-mbot-refresh]'); await settle()
  await until(async () => await inspect('!document.querySelector("[data-mbot-runtime-config]").disabled'))
  assert.equal(await inspect('document.querySelector("[data-mbot-runtime-compact]").value'), '65536')
  await browser('click', '[data-mbot-runtime-save]')
  await browser('wait', '[data-mbot-runtime-config-result]')
  assert.match(await inspect('document.querySelector("[data-mbot-runtime-config-result]").innerText'), /RUNTIME_CONFLICT/u)
  assert.equal(await inspect('document.querySelector("[data-mbot-runtime-compact]").value'), '65536')
  await browser('screenshot', join(root, 'runtime-stale-draft.png'))
  await browser('click', '[data-mbot-runtime-edit]')
  assert.equal(await inspect('document.querySelector("[data-mbot-runtime-workers]").checked'), false)
  assert.equal(await inspect('document.querySelector("[data-mbot-runtime-compact]").value'), '131072')
  await browser('fill', '[data-mbot-runtime-compact]', '0'); await browser('click', '[data-mbot-runtime-save]')
  await browser('wait', '[data-mbot-runtime-config-result]')
  assert.ok(await inspect('document.querySelector("[data-mbot-runtime-save]")!==null'), 'Invalid Runtime value must retain its draft')
  await browser('click', '[data-mbot-runtime-edit]')
  assert.equal(await inspect('document.querySelector("[data-mbot-runtime-compact]").value'), '131072')
  await browser('check', '[data-mbot-runtime-workers]'); await browser('fill', '[data-mbot-runtime-compact]', '196608')
  await browser('click', '[data-mbot-runtime-save]')
  await until(async () => await inspect('!document.querySelector("[data-mbot-runtime-save]")'))
  await browser('tab', firstTab); await browser('click', '[data-mbot-refresh]'); await settle(); await browser('click', '[data-mbot-runtime-edit]')
  assert.equal(await inspect('document.querySelector("[data-mbot-runtime-workers]").checked'), true)
  assert.equal(await inspect('document.querySelector("[data-mbot-runtime-compact]").value'), '196608')
  await browser('tab', secondTab)
  await talk(botA, a, 'config-a-after-runtime', { sessionId: mainA, provider: 'mbot-config-two', model: 'second', workers: true, compactMaxBytes: 196608 })
  const callsBeforeReconnect = (await requests()).length
  console.log('GUI phase: Runtime CAS, Loader reload, invalid save and next-turn values')

  await browser('click', `[data-mbot-open="${botB}"]`); await browser('wait', '[contenteditable=true]'); await panel()
  const mainB = await inspect(`document.querySelector('[data-mbot-bot="${botB}"]').innerText.match(/(?:主会话|Main Session): (\\S+)/)[1]`)
  await browser('click', `[data-mbot-config-edit="${botB}"]`); await snapshot()
  assert.equal(await git(b, 'rev-parse', 'HEAD'), headB)
  await modelReady(botB)
  assert.equal(await inspect(`document.querySelector('${modelField(botB)}').value`), modelValue('mbot-config-one', 'first'))
  await browser('select', modelField(botB), modelValue('mbot-config-one', 'second')); await saveModel(botB, true)
  await browser('select', modelField(botB), modelValue('mbot-config-two', 'first'))
  await browser('click', '[data-mbot-runtime-edit]'); await browser('fill', '[data-mbot-runtime-compact]', '262144')
  await browser('click', `[data-mbot-select="${botB}"]`); await settle()
  assert.equal(await git(a, 'status', '--porcelain'), '')
  assert.equal(await git(b, 'status', '--porcelain'), '')
  await browser('set', 'offline', 'on')
  await browser('click', '[data-mbot-refresh]')
  await browser('wait', '[data-mbot-panel] [role=alert]')
  assert.equal(await inspect(`document.querySelector('[data-mbot-config-edit="${botA}"]').disabled`), true)
  assert.equal(await inspect(`document.querySelector('[data-mbot-model-save="${botB}"]').disabled || document.querySelector('[data-mbot-model-editor="${botB}"]').disabled`), true)
  assert.equal(await inspect('document.querySelector("[data-mbot-runtime-config]").disabled'), true)
  await browser('set', 'offline', 'off')
  await browser('click', '[data-mbot-refresh]')
  await until(async () => await inspect('!document.querySelector("[data-mbot-panel] [role=alert]")'))
  assert.equal(await inspect(`document.querySelector('${modelField(botB)}').value`), modelValue('mbot-config-two', 'first'))
  assert.equal(await inspect('document.querySelector("[data-mbot-runtime-compact]").value'), '262144')
  await browser('click', `[data-mbot-model-reload="${botB}"]`); await modelReady(botB)
  assert.equal(await inspect(`document.querySelector('${modelField(botB)}').value`), modelValue('mbot-config-one', 'second'))
  assert.equal((await requests()).length, callsBeforeReconnect)
  await talk(botB, b, 'config-b-after-reconnect', { sessionId: mainB, provider: 'mbot-config-one', model: 'second', workers: true, compactMaxBytes: 196608 })
  headB = await git(b, 'rev-parse', 'HEAD')
  console.log('GUI phase: reconnect drafts and audited B model route')
  await browser('tab', 'close', firstTab)
  server.child.kill('SIGINT'); await server.child.finished; hostLogs.push(server.child.output)
  server = await launch()
  await browser('open', server.url)
  await browser('wait', '[contenteditable=true]'); await panel()
  assert.ok(await inspect(`document.querySelector('[data-mbot-bot="${botA}"]').innerText.includes(${JSON.stringify(mainA)})`))
  await browser('click', `[data-mbot-config-edit="${botA}"]`)
  assert.equal(await inspect(`document.querySelector('${field('MBOT_MEMORY_MAX_LINES')}').value`), '160')
  await browser('click', '[data-mbot-runtime-edit]')
  assert.equal(await inspect('document.querySelector("[data-mbot-runtime-compact]").value'), '196608')
  await talk(botA, a, 'config-a-after-restart', { sessionId: mainA, provider: 'mbot-config-two', model: 'second', workers: true, compactMaxBytes: 196608 })
  await browser('click', `[data-mbot-config-edit="${botA}"]`); await modelReady(botA)
  assert.equal(await inspect(`document.querySelector('${modelField(botA)}').value`), modelValue('mbot-config-two', 'second'))
  console.log('GUI phase: restart persisted original A Session, model and Runtime')
  await browser('screenshot', join(root, 'configuration-restart.png'))
  await browser('find', 'role', 'switch', 'click', '--name', '启用 MBot', '--exact')
  await until(async () => await inspect('!document.querySelector("[data-mbot-panel]")'))
  await until(async () => await inspect(`document.querySelector('[role=switch][aria-label="启用 MBot"],[role=switch][aria-label="Enable MBot"]')?.getAttribute('aria-checked')==='false'`))
  await snapshot()
  await browser('find', 'role', 'switch', 'click', '--name', '启用 MBot', '--exact')
  await until(async () => await inspect(`document.querySelector('[role=switch][aria-label="启用 MBot"],[role=switch][aria-label="Enable MBot"]')?.getAttribute('aria-checked')==='true'`))
  await browser('wait', '[data-mbot-panel][data-mbot-revision]'); await snapshot()
  assert.equal(await inspect('document.querySelectorAll("[data-mbot-config-editor]").length'), 0)
  assert.equal(await inspect('document.querySelectorAll("[data-mbot-runtime-config]").length'), 1)
  assert.equal(await inspect('document.querySelectorAll("[data-mbot-model-editor]").length'), 0)
  const observed = (await readFile(events, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(row => JSON.parse(row))
  assert.equal((await requests()).length, 5, 'Only the five explicit UI conversations may invoke a business model')
  assert.equal(observed.filter(row => row.event.type === 'user/message' && row.event.data.content.some(block => /^config-[ab]-/u.test(block.text ?? ''))).length, 5)
  assert.equal(await git(b, 'rev-parse', 'HEAD'), headB)
  await browser('find', 'role', 'button', 'click', '--name', '卸载 MBot', '--exact')
  await snapshot()
  await browser('find', 'role', 'button', 'click', '--name', '卸载', '--exact')
  await until(async () => await inspect('!document.querySelector("[data-mbot-panel]")'))
  const browserErrors = await browser('errors')
  await writeFile(join(root, 'browser-errors.json'), JSON.stringify(browserErrors, null, 2))
  assert.deepEqual(browserErrors.errors, [], 'Uncaught browser errors fail the installed UI acceptance')
  assert.equal(await git(a, 'status', '--porcelain'), '')
  assert.equal(await git(b, 'rev-parse', 'HEAD'), headB, 'Unloading must retain B data/history')
  // End the browser and Host before parsing cold native storage with the official
  // read handle. The in-process event observer alone cannot prove log validity.
  await browser('close'); opened = false
  server.child.kill('SIGINT'); await server.child.finished; hostLogs.push(server.child.output); server = null
  const nativeLogs = []
  for (const sessionId of [mainA, mainB]) {
    const reader = await openNativeRead(sessionId, { sessionRoot: join(env.DSH_HOME, 'sessions'), signal: AbortSignal.timeout(10000) })
    try {
      const log = reader.log
      const bySeq = new Map(log.events.map(event => [event.seq, event]))
      for (const row of observed.filter(row => row.sessionId === sessionId)) assert.deepEqual(bySeq.get(row.event.seq), row.event)
      for (const audit of audits.filter(audit => audit.sessionId === sessionId)) {
        assert.ok(log.events.some(event => event.type === 'plugin:mbot/runtime-turn' && event.data.head === audit.head && event.data.phase === 'committed'))
      }
      await writeFile(join(root, `${sessionId}.native.json`), JSON.stringify(log, null, 2))
      nativeLogs.push({ sessionId, events: log.events.length, replacements: log.events.filter(event => event.surfaceOp?.op === 'replace').length })
    } finally { await reader.close() }
  }
  await writeFile(join(root, 'acceptance.json'), JSON.stringify({ botA, botB, mainA, mainB, savedHead, requests: await requests(), audits, nativeLogs,
    productSha256: packageEvidence.productSha256, tarballSha256: packageEvidence.tarballSha256, passed: true }, null, 2))
  console.log('GUI PASS: wire-v2/config-v1 installed create/open/edit/save/reset/invalid/stale-two-window/draft-retention/env-source/reconnect/A-B/restart/runtime-native-CAS/model-native-CAS/credential-mask/five-audited-conversations/toggle/uninstall')
} catch (error) {
  if (opened) {
    await snapshot().catch(() => {})
    await browser('screenshot', join(root, 'failure.png')).catch(() => {})
    await writeFile(join(root, 'browser-errors.json'), JSON.stringify(await browser('errors').catch(() => null), null, 2))
    await writeFile(join(root, 'browser-console.json'), JSON.stringify(await browser('console').catch(() => null), null, 2))
    await writeFile(join(root, 'failure.json'), JSON.stringify(await inspect(`({body:document.body.innerText,
      buttons:Array.from(document.querySelectorAll('button')).map(b=>{const r=b.getBoundingClientRect();return {label:b.getAttribute('aria-label'),text:b.innerText,disabled:b.disabled,rect:r.toJSON(),hit:document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)?.outerHTML.slice(0,500)}})})`).catch(() => null), null, 2))
  }
  throw error
} finally {
  if (opened) await browser('close').catch(() => {})
  if (server) { hostLogs.push(server.child.output); server.child.kill('SIGINT') }
  for (const child of processes) child.kill('SIGINT')
  await Promise.allSettled([...processes].map(child => child.finished))
  await writeFile(join(root, 'host.log'), hostLogs.join('\n').replace(/([?&]token=)[^&\s]+/gu, '$1[REDACTED]'))
  console.log(`GUI artifacts: ${root}`)
}
