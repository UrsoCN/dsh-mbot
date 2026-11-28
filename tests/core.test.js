import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, rm, symlink } from 'node:fs/promises'
import { execFileSync, spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseConfig, readConfigFile, readWorkspaceConfigFile, resolveWorkspaceConfig, workspaceDefaults } from '../core/workspace/config.js'
import { initWorkspace, loadWorkspace, renderBootContext } from '../core/workspace/index.js'
import { checkBoard, countChars, countLines, lintWorkspace, parseBoardRows } from '../core/workspace/lint.js'
import { addBoardTask, appendRememberCandidate, appendTaskResult, setBoardTask, showBoard, showTask } from '../core/board/index.js'
import { safeRepoPath, safeRepoPathSync } from '../core/repo/index.js'
import { readManagedOutcome, createManagedOutcome } from '../core/transaction/outcome.js'
import { computeExecutionFault, computeManagedOutcome, createManagedMeta } from '../plugin/dsh-adapter/turn-outcome.js'

const root = fileURLToPath(new URL('../', import.meta.url))
const golden = JSON.parse(await readFile(new URL('./fixtures/core-compat/outcomes.json', import.meta.url), 'utf8'))
const metaGolden = JSON.parse(await readFile(new URL('./fixtures/core-compat/managed-meta.json', import.meta.url), 'utf8'))

test('managed metadata matches the frozen v1–v6 commit writer, including request IDs and stripped permits', () => {
  for (const { name, input, expected } of metaGolden) {
    assert.deepEqual(createManagedMeta(input.meta, input.header, input.journal, input.events, input.reply), expected, name)
  }
})

test('Node outcomes retain the frozen v1–v6 jq acceptance and rejection contract', () => {
  for (const { name, input: { meta, events, version }, outcome, error } of golden.cases) {
    if (error) assert.throws(() => computeManagedOutcome(meta, events, version), undefined, name)
    else assert.equal(computeManagedOutcome(meta, events, version), outcome, name)
  }
  assert.equal(readManagedOutcome({ success: false }, 1), 'failed')
  assert.throws(() => readManagedOutcome({ success: false }, 2), /versioned/)
})

test('one outcome rule seals clean cancellation, violations, native failure and Worker failure', () => {
  const meta = { success: false, violations: [], reason: { kind: 'aborted', reason: { kind: 'user' } } }
  assert.deepEqual(createManagedOutcome(meta, 2, false), { success: false, outcome: 'cancelled', failure_count_effect: 'preserve' })
  assert.equal(createManagedOutcome({ ...meta, violations: ['memory'] }, 2, false).outcome, 'failed')
  assert.equal(createManagedOutcome(meta, 1, false).outcome, 'failed')
  const header = { botId: 'bot', sessionId: 'session', turn: 1, requestIds: ['first'] }
  const journal = { schemaVersion: 3, actors: [{ actorId: 'actor', token: 'private-permit', native: { executionFault: true } }] }
  const events = ['first', 'second'].map(rpcId => ({ type: 'user/message', data: { source: { kind: 'user', rpcId } } }))
  const sealed = createManagedMeta({ ...meta, success: true, reason: { kind: 'completed' } }, header, journal, events, { text: 'reply' })
  assert.equal(sealed.outcome, 'failed')
  assert.equal(sealed.runtime.execution_fault, true)
  assert.deepEqual(sealed.runtime.request_ids, ['first', 'second'])
  assert.equal(JSON.stringify(sealed).includes('private-permit'), false)
  assert.equal(journal.actors[0].token, 'private-permit')
  assert.equal(computeManagedOutcome(sealed, events, 3), 'failed')
  assert.equal(computeExecutionFault([{ type: 'assistant/attempt', data: { stream: [{ chunk: { type: 'finish', reason: { kind: 'max-tokens' } } }] } }]), true)
})

test('static config keeps first values, literal shell text, empty defaults and environment precedence', () => {
  const text = '# comment\nMBOT_TIMEOUT="41"\nMBOT_TIMEOUT=99\nMBOT_DSH=\'$(touch never-run)\'\nMBOT_GRANTS=\n'
  const parsed = parseConfig(text)
  assert.equal(parsed.MBOT_TIMEOUT, '41')
  assert.equal(parsed.MBOT_DSH, '$(touch never-run)')
  assert.deepEqual(resolveWorkspaceConfig(parsed, { MBOT_TIMEOUT: '42' }).MBOT_TIMEOUT, { value: 42, source: 'env' })
  assert.deepEqual(resolveWorkspaceConfig(parsed, { MBOT_TIMEOUT: '' }).MBOT_TIMEOUT, { value: 300, source: 'default' })
  assert.deepEqual(resolveWorkspaceConfig(parsed).MBOT_TIMEOUT, { value: 41, source: 'workspace-config' })
  assert.equal(parseConfig('MBOT_WS="/tmp/中文 space"', { scope: 'user' }).MBOT_WS, '/tmp/中文 space')
  for (const input of ['UNKNOWN=1', ' MBOT_TIMEOUT=1', 'MBOT_TIMEOUT=1\r\n', 'MBOT_DSH=a\0b']) assert.throws(() => parseConfig(input))
  for (const value of ['0', '-1', '1.5', '01', '1000000000']) assert.throws(() => resolveWorkspaceConfig({ MBOT_TIMEOUT: value }))
  assert.throws(() => parseConfig('MBOT_TIMEOUT=1', { scope: 'user' }), /unknown user/)
  assert.throws(() => resolveWorkspaceConfig({ MBOT_PUSH_AFTER_DREAM: '2' }), /0 or 1/)
  assert.equal(resolveWorkspaceConfig(parseConfig('MBOT_TIMEOUT='), {}).MBOT_TIMEOUT.value, 300)
})

test('shell bridge shares Node config semantics, preserves literal bytes and propagates parse failure', async t => {
  const dir = await mkdtemp('/tmp/mbot-core-config.')
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'config')
  await writeFile(file, 'MBOT_TIMEOUT=41\nMBOT_TIMEOUT=99\nMBOT_DSH="$(touch must-not-run)"\n')
  const env = { ...process.env, MBOT_ROOT: root }
  for (const key of Object.keys(workspaceDefaults)) delete env[key]
  const shell = 'set -eu; source "$MBOT_ROOT/lib/config.sh"; mbot_read_config "$1" workspace; printf "%s\\n%s\\n" "$MBOT_TIMEOUT" "$MBOT_DSH"'
  assert.equal(execFileSync('bash', ['-c', shell, 'config-test', file], { env, cwd: dir, encoding: 'utf8' }), '41\n$(touch must-not-run)\n')
  const fileValues = await readConfigFile(file)
  assert.equal(resolveWorkspaceConfig(fileValues).MBOT_TIMEOUT.value, 41)
  await writeFile(file, 'MBOT_TIMEOUT=41\nUNKNOWN=99\n')
  assert.notEqual(spawnSync('bash', ['-c', shell, 'config-test', file], { env, cwd: dir }).status, 0)
  assert.deepEqual(await readConfigFile(join(dir, 'absent')), {})
})

test('CLI load and Host config agree on defaults, nonexported overrides and multiline literal values', async t => {
  const dir = await mkdtemp('/tmp/mbot-core-workspace.')
  t.after(() => rm(dir, { recursive: true, force: true }))
  const ws = join(dir, 'workspace')
  const env = { ...process.env, MBOT_ROOT: root, DSH_HOME: join(dir, 'dsh'), XDG_CONFIG_HOME: join(dir, 'xdg'),
    GIT_AUTHOR_NAME: 'core tests', GIT_AUTHOR_EMAIL: 'core@example.invalid', GIT_COMMITTER_NAME: 'core tests', GIT_COMMITTER_EMAIL: 'core@example.invalid' }
  for (const key of [...Object.keys(workspaceDefaults), 'MBOT_WS', 'MBOT_RUN_ID', 'MBOT_CLI_WS']) delete env[key]
  execFileSync(join(root, 'bin/mbot'), ['init', ws], { env })
  const file = join(ws, '.mbot/config')
  await writeFile(file, 'MBOT_TIMEOUT=41\nMBOT_TIMEOUT=99\nMBOT_GRANTS="/tmp/中文 space"\n')
  const shell = 'set -eu; source "$MBOT_ROOT/lib/config.sh"; MBOT_CLI_WS=$1; MBOT_TIMEOUT=42; MBOT_GRANTS=$2; mbot_load_workspace; printf "%s\\0%s\\0%s\\0" "$MBOT_TIMEOUT" "$MBOT_GRANTS" "$MBOT_MEMORY_MAX_LINES"'
  const grants = '/tmp/a\nMBOT_TIMEOUT=9'
  const actual = execFileSync('bash', ['-c', shell, 'config-test', ws, grants], { env }).toString().split('\0')
  const host = resolveWorkspaceConfig(await readConfigFile(file), { MBOT_TIMEOUT: '42', MBOT_GRANTS: grants })
  assert.deepEqual(actual, [String(host.MBOT_TIMEOUT.value), host.MBOT_GRANTS.value, String(host.MBOT_MEMORY_MAX_LINES.value), ''])
  const bridge = execFileSync(process.execPath, [join(root, 'bin/botctl-core.mjs'), '--config-resolve', file], { env }).toString().split('\0')
  assert.equal(bridge[bridge.indexOf('MBOT_TIMEOUT') + 1], '41')
})

test('core repo/workspace/board/lint perform end-to-end mutations, symlink rejection, and rollback', async t => {
  const dir = await mkdtemp('/tmp/mbot-core-e2e.')
  t.after(() => rm(dir, { recursive: true, force: true }))
  const ws = join(dir, 'ws')
  const env = { ...process.env, DSH_HOME: join(dir, 'dsh'), XDG_CONFIG_HOME: join(dir, 'xdg'),
    GIT_AUTHOR_NAME: 'core tests', GIT_AUTHOR_EMAIL: 'core@example.invalid',
    GIT_COMMITTER_NAME: 'core tests', GIT_COMMITTER_EMAIL: 'core@example.invalid' }
  for (const key of [...Object.keys(workspaceDefaults), 'MBOT_WS', 'MBOT_RUN_ID']) delete env[key]

  const initialized = initWorkspace(ws, { templateDir: join(root, 'templates/workspace'), frameworkRoot: root, env })
  assert.equal(initialized, ws)
  const loaded = loadWorkspace({ cliWorkspace: ws, frameworkRoot: root, env })
  assert.equal(loaded.workspace, ws)
  assert.equal(loaded.config.MBOT_BOARD_MAX_LINES, 80)
  assert.equal(lintWorkspace(ws, loaded.config).ok, true)

  const id = addBoardTask(ws, { title: '核心 | 测试', owner: 'coder', boardMaxLines: loaded.config.MBOT_BOARD_MAX_LINES, env })
  assert.equal(id, '001')
  assert.match(showBoard(ws), /\| 001 \| todo \| coder \| 核心 &#124; 测试 \|/u)
  assert.equal(setBoardTask(ws, { id, state: 'doing', actor: 'human', env }).changed, true)
  assert.equal(setBoardTask(ws, { id, state: 'doing', actor: 'human', env }).changed, false)
  assert.match(showBoard(ws, { status: 'doing' }), /\| 001 \| doing \| coder \|/u)
  appendTaskResult(ws, { id, actor: 'coder', body: '完成\n## 非结构标题\n', env })
  assert.match(showTask(ws, id), /> ## 非结构标题/u)
  const inboxRel = appendRememberCandidate(ws, { fact: '共享规则', actor: 'coder', taskId: id, env })
  assert.match(await readFile(join(ws, inboxRel), 'utf8'), /共享规则 \[by: coder; run: human; task: 001;/u)
  const boot = renderBootContext(ws, 'coder', { taskId: id })
  assert.match(boot, /<context file="bots\/coder\/SOUL\.md">/u)
  assert.match(boot, /<context file="tasks\/001\.md">/u)
  assert.equal(checkBoard(ws).ok, true)
  assert.equal(parseBoardRows(showBoard(ws)).length, 1)
  assert.equal(countLines('a\nb\n'), 2)
  assert.equal(countLines('a\nb'), 2)
  assert.equal(countChars('中文a\n'), 4)

  // Symlink protection on config and repo paths
  const outside = join(dir, 'outside-config')
  await writeFile(outside, 'MBOT_TIMEOUT=55\n')
  await rm(join(ws, '.mbot/config'))
  await symlink(outside, join(ws, '.mbot/config'))
  assert.throws(() => safeRepoPathSync(ws, '.mbot/config'), /symlink not allowed/u)
  await assert.rejects(safeRepoPath(ws, '.mbot/config'), /symlink not allowed/u)
  await assert.rejects(readWorkspaceConfigFile(ws), /symlink not allowed/u)
})

test('core remains independent of the Host and SDK', async () => {
  // Git subprocesses may live in core/repo; Host services must stay in adapters.
  const { readdir } = await import('node:fs/promises')
  for (const file of await readdir(join(root, 'core'), { recursive: true })) {
    if (!file.endsWith('.js')) continue
    const source = await readFile(join(root, 'core', file), 'utf8')
    assert.doesNotMatch(source, /from\s+['"][^'"]*(?:plugin\/|@deepseek-ai\/)/u, file)
  }
})
