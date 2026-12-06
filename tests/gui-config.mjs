// Installed-tarball acceptance with agent-browser, isolated DSH data and no model key.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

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
  await mkdir(join(root, 'documents'))
  const events = join(root, 'events.jsonl'), observer = join(root, 'observer.mjs')
  await writeFile(observer, `import {appendFileSync} from 'node:fs'; export function apply(ctx) {ctx.on('session/event', (session,event)=>appendFileSync(${JSON.stringify(events)},JSON.stringify({sessionId:session.id,event})+'\\n'))}`)
  await writeFile(join(env.DSH_HOME, 'profiles/web/cordis.patch.yml'), `- id: workspace-controller\n  config:\n    documentsDirectory: ${join(root, 'documents')}\n- insert:\n    - id: mbot-config-observer\n      name: ${observer}\n`)
  async function launch() {
    const child = start('dsh', ['--profile', 'web', '--no-open', '--host', '127.0.0.1', '--port', '0'])
    const url = await until(() => /dsh web: (http:\/\/\S+)/u.exec(child.output)?.[1], 40000)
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
  const headB = await git(b, 'rev-parse', 'HEAD')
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
  await browser('click', `[data-mbot-config-edit="${botB}"]`); await snapshot()
  assert.equal(await git(b, 'rev-parse', 'HEAD'), headB)
  await browser('click', `[data-mbot-select="${botB}"]`); await settle()
  assert.equal(await git(a, 'status', '--porcelain'), '')
  assert.equal(await git(b, 'status', '--porcelain'), '')
  await browser('set', 'offline', 'on')
  await browser('click', '[data-mbot-refresh]')
  await browser('wait', '[data-mbot-panel] [role=alert]')
  assert.equal(await inspect(`document.querySelector('[data-mbot-config-edit="${botA}"]').disabled`), true)
  await browser('set', 'offline', 'off')
  await browser('click', '[data-mbot-refresh]')
  await until(async () => await inspect('!document.querySelector("[data-mbot-panel] [role=alert]")'))
  await browser('tab', 'close', firstTab)
  server.child.kill('SIGINT'); await server.child.finished; hostLogs.push(server.child.output)
  server = await launch()
  await browser('open', server.url)
  await browser('wait', '[contenteditable=true]'); await panel()
  assert.ok(await inspect(`document.querySelector('[data-mbot-bot="${botA}"]').innerText.includes(${JSON.stringify(mainA)})`))
  await browser('click', `[data-mbot-config-edit="${botA}"]`)
  assert.equal(await inspect(`document.querySelector('${field('MBOT_MEMORY_MAX_LINES')}').value`), '160')
  await browser('find', 'role', 'switch', 'click', '--name', '启用 MBot', '--exact')
  await until(async () => await inspect('!document.querySelector("[data-mbot-panel]")'))
  await until(async () => await inspect(`document.querySelector('[role=switch][aria-label="启用 MBot"],[role=switch][aria-label="Enable MBot"]')?.getAttribute('aria-checked')==='false'`))
  await snapshot()
  await browser('find', 'role', 'switch', 'click', '--name', '启用 MBot', '--exact')
  await until(async () => await inspect(`document.querySelector('[role=switch][aria-label="启用 MBot"],[role=switch][aria-label="Enable MBot"]')?.getAttribute('aria-checked')==='true'`))
  await browser('wait', '[data-mbot-panel][data-mbot-revision]'); await snapshot()
  assert.equal(await inspect('document.querySelectorAll("[data-mbot-config-editor]").length'), 0)
  const observed = (await readFile(events, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(row => JSON.parse(row))
  assert.ok(observed.every(row => !['user/message', 'assistant/message', 'turn/start', 'llm/request'].includes(row.event.type)))
  assert.equal(await git(b, 'rev-parse', 'HEAD'), headB)
  await browser('find', 'role', 'button', 'click', '--name', '卸载 MBot', '--exact')
  await snapshot()
  await browser('find', 'role', 'button', 'click', '--name', '卸载', '--exact')
  await until(async () => await inspect('!document.querySelector("[data-mbot-panel]")'))
  await writeFile(join(root, 'acceptance.json'), JSON.stringify({ botA, botB, mainA, savedHead, passed: true }, null, 2))
  console.log('GUI PASS: wire-v2/config-v1 installed create/open/edit/save/reset/invalid/stale-two-window/draft-retention/env-source/reconnect/A-B/restart/toggle/uninstall/no-model')
} catch (error) {
  if (opened) {
    await snapshot().catch(() => {})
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
  await writeFile(join(root, 'host.log'), hostLogs.join('\n'))
  console.log(`GUI artifacts: ${root}`)
}
