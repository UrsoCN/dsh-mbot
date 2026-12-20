import { createHash } from 'node:crypto'
import { requireNoTurnSync } from '../core/transaction/turn-engine.js'
import { gitSync } from '../core/repo/index.js'
import { archiveJournalPath } from '../core/maintenance/archive.js'
import { readConversationKnowledge } from '../core/conversation/knowledge.js'
import { maintenanceHead, lockIdentity } from '../core/maintenance/files.js'
import { writeFileSync } from 'node:fs'
import { selectDreamInputs } from '../core/maintenance/dream-inputs.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, chmod, rm, symlink, mkdir, rename, lstat, realpath } from 'node:fs/promises'
import { createServer } from 'node:http'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { parseConfig, readConfigFile, readWorkspaceConfigFile, resolveWorkspaceConfig, workspaceDefaults, workspaceConfigSnapshot, workspaceConfigVersion } from '../core/workspace/config.js'
import { initWorkspace, initWorkspaceLocked, loadWorkspace, renderBootContext } from '../core/workspace/index.js'
import { checkBoard, countChars, countLines, lintWorkspace, parseBoardRows } from '../core/workspace/lint.js'
import { addBoardTask, appendRememberCandidate, appendTaskResult, parseRememberArgs, setBoardTask, showBoard, showTask } from '../core/board/index.js'
import { safeRepoPath, safeRepoPathSync } from '../core/repo/index.js'
import { acquireFlock, buildFlockExecArgs, withRepoLock } from '../core/repo/lock.js'
import { createGitBatchReader } from '../core/repo/batch.js'
import { createConversationProfile, conversationContextFields, validateProfileSnapshot } from '../core/conversation/profile.js'
import { applyRedactions, redactionSpans } from '../core/transaction/reply-proof.js'
import { currentBootId, processStart, validBootId } from '../core/transaction/process.js'
import { HostWriteProxy, sendProxyRequest } from '../core/transaction/write-proxy.js'
import { guardParent, snapshotIgnoredFiles, runGuard, recordViolation } from '../core/transaction/guard.js'
import { captureSecrets, detectSandboxDegradation, scrubText, scrubValue, renderAudit, parseRawEvents } from '../core/transaction/render.js'
import { extractCredentialYamlSecrets, redact } from '../core/workspace/redact.js'
import { runHeadless } from '../core/headless/run.js'
import { extractDecisionEntries } from '../core/conversation/decisions.js'
import { analyzeSurfaceBudget, planSurfaceBudget, extractDecisions, isFoldedTurnEvent, isRollupEvent } from '../core/conversation/surface-budget.js'
import { extractTaskStateUpdate, formatTailWorkingContext, readDreamConsumedBeforeSeq, readDreamConsumedTurns, readTaskState, spillToolArtifact, writeTaskState } from '../core/conversation/task-state.js'
import { parseInsightsMarkdown, readInsights, selectRelevantInsights } from '../core/conversation/insights.js'
import { domainToolCommand, toolCommand } from '../core/conversation/tools.js'
import { prepareDream } from '../core/maintenance/dream.js'
import { COMPACTION_FOLD_SOURCE_VERSION, isRetiredSummaryEvent, parseManagedSummaryMessage, retiredSummaryForm, summaryRequest, summarySources, validateDomainSummary, verifyCompactionSources } from '../core/conversation/compaction.js'
import { planContextReplacements } from '../core/conversation/reconcile.js'
import { sessionFormatCatalog } from '@deepseek-ai/dsh-session-format-catalog'
import { foldSurface } from '@deepseek-ai/dsh-session-store'
import { readOptionalCardsAtCommit } from '../core/conversation/cards.js'
import { conversationSections } from '../core/conversation/context.js'
import { readKnowledgeAtScope, createConversationKnowledgeReader } from '../core/conversation/knowledge.js'
import { executeBotctlInProcess } from '../core/transaction/botctl-exec.js'
import {
  eventsToRawJsonl,
  loadTurnSettings,
  saveTurnSettings,
  validateSnapshotIntegrity,
} from '../core/transaction/turn-engine.js'
import { archiveTranscripts, recoverTranscriptArchive, runRepoGc, updateWorkspaceConfig, readWorkspaceConfiguration } from '../core/maintenance/index.js'
import { resolveStateRoot, workspaceKey } from '../core/transaction/state.js'
import { transcriptVisibility } from '../core/maintenance/transcript-source.js'
import { readDomainView } from '../core/conversation/profile.js'
import { buildGolden01Repo, addGoldenDomainView } from './fixtures/core-compat/golden-repo.js'
import { readManagedOutcome, createManagedOutcome } from '../core/transaction/outcome.js'
import { runRuntimeRecovery } from '../core/transaction/runtime-recovery.js'
import { computeExecutionFault, computeManagedOutcome, createManagedMeta } from '../plugin/dsh-adapter/turn-outcome.js'
import { probeHostCapabilities, VERIFIED_DSH_VERSIONS } from '../plugin/dsh-adapter/compat.js'
import { selectTurnWriteContract } from '../core/transaction/journal-write-contract.js'
import { contextHash } from '../core/conversation/hash.js'
import { domainOwnership, domainCandidateOwnership, domainCompactionOwnership } from '../core/history/turn-journal-v1-v6.js'

const root = fileURLToPath(new URL('../', import.meta.url))
const golden = JSON.parse(await readFile(new URL('./fixtures/core-compat/outcomes.json', import.meta.url), 'utf8'))
const metaGolden = JSON.parse(await readFile(new URL('./fixtures/core-compat/managed-meta.json', import.meta.url), 'utf8'))

test('conversation profiles bind owner identity and knowledge schema without upgrading or redirecting scope', async t => {
  const { ws } = await reviewFixture(t, 'conversation-profile-binding')
  const profile = createConversationProfile({ botId: 'bot-profile', sessionId: 'session-profile', role: 'chief' })
  const head = execFileSync('git', ['-C', ws, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const knowledge = readConversationKnowledge(ws, head, profile)
  assert.deepEqual(conversationContextFields(profile), { schemaVersion: 1, kind: 'turn-input', visibility: 'owner-private',
    botId: 'bot-profile', sessionId: 'session-profile', conversationId: 'session-profile' })
  validateProfileSnapshot(profile, { role: 'chief', knowledge })
  assert.throws(() => validateProfileSnapshot(profile, { role: 'coder', knowledge }), /disagree/u)
  assert.throws(() => validateProfileSnapshot(profile, { role: 'chief', knowledge: { ...knowledge, schemaVersion: 2 } }), /disagree/u)
  assert.throws(() => conversationContextFields({ ...profile, toolMode: 'domain-scoped' }), /policy or identity/u)
  assert.throws(() => createConversationProfile({ botId: 'bot-profile', sessionId: 'session-profile', role: 'human' }), /role or state/u)
  const scope = { botId: 'bot-00000000-0000-4000-8000-000000000001', sessionId: 'session-00000000-0000-4000-8000-000000000002',
    conversationId: 'conversation-00000000-0000-4000-8000-000000000003', conversationKey: `domain:${'a'.repeat(64)}`, visibility: 'group', accessHash: 'b'.repeat(64) }
  assert.throws(() => createConversationProfile({ botId: 'foreign-bot', role: 'chief', conversationScope: scope }), /contradicts/u)
  assert.throws(() => createConversationProfile({ sessionId: 'foreign-session', role: 'chief', conversationScope: scope }), /contradicts/u)
  const domain = createConversationProfile({ role: 'chief', conversationScope: scope, state: 'reserved' })
  assert.equal(domain.state, 'reserved')
  assert.equal(conversationContextFields(domain).schemaVersion, 2)
  assert.throws(() => validateProfileSnapshot(domain, { role: 'chief', conversation: scope, knowledge: { schemaVersion: 1, scope } }), /disagree/u)
})

test('maintenance Git reads require two owned locks and refuse a replaced lock inode', async t => {
  const { ws } = await reviewFixture(t, 'maintenance-lock-scope')
  const head = execFileSync('git', ['-C', ws, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  assert.throws(() => maintenanceHead(ws), /locks are not held/u)
  await withRepoLock(ws, { kind: 'both' }, async () => {
    assert.equal(lockIdentity(ws).length, 2)
    assert.equal(maintenanceHead(ws), head)
    await rename(join(ws, '.mbot/lock'), join(ws, '.mbot/old-lock'))
    await writeFile(join(ws, '.mbot/lock'), '')
    assert.throws(() => maintenanceHead(ws), /lock was replaced/u)
  })
  assert.equal(execFileSync('git', ['-C', ws, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), head)
})

test('guard repairs a parent symlink to a directory without deleting or writing its external target', async t => {
  const dir = await mkdtemp('/tmp/mbot-parent-link.')
  t.after(() => rm(dir, { recursive: true, force: true }))
  const workspace = join(dir, 'workspace'), outside = join(dir, 'outside')
  await mkdir(workspace); await mkdir(outside)
  await writeFile(join(outside, '001.md'), 'outside-original')
  await symlink(outside, join(workspace, 'tasks'))
  guardParent(workspace, 'tasks/001.md')
  await writeFile(join(workspace, 'tasks/001.md'), 'restored-workspace-file')
  assert.equal(await readFile(join(outside, '001.md'), 'utf8'), 'outside-original')
  assert.equal(await readFile(join(workspace, 'tasks/001.md'), 'utf8'), 'restored-workspace-file')
})

test('raw audit parser accepts consecutive pretty JSON events and rejects incomplete or non-event roots', () => {
  const events = [{ type: 'tool_result', result: '中文 } [ " \\ text', nested: [{ value: true }] },
    { type: 'final', reason: { kind: 'completed' }, text: 'done' }]
  const pretty = events.map(event => JSON.stringify(event, null, 2)).join('\n')
  assert.deepEqual(parseRawEvents(pretty), events)
  assert.deepEqual(parseRawEvents(pretty.replace('}\n{', '}{')), events)
  for (const raw of [pretty.slice(0, -1), '[{"type":"final"}]', '42', '{}', '{"type":"final"}\ngarbage']) {
    assert.throws(() => parseRawEvents(raw))
  }
})

test('locked initialization admits one concurrent creator and preserves an existing partial directory', async t => {
  const dir = await mkdtemp('/tmp/mbot-init-core.')
  t.after(() => rm(dir, { recursive: true, force: true }))
  const ws = join(dir, 'workspace')
  const env = { ...process.env, MBOT_RUN_ID: undefined, GIT_AUTHOR_NAME: 'init test', GIT_AUTHOR_EMAIL: 'init@example.invalid',
    GIT_COMMITTER_NAME: 'init test', GIT_COMMITTER_EMAIL: 'init@example.invalid' }
  const options = { templateDir: join(root, 'templates/workspace'), frameworkRoot: root, env }
  const results = await Promise.allSettled([initWorkspaceLocked(ws, options), initWorkspaceLocked(ws, options)])
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1)
  assert.equal(execFileSync('git', ['-C', ws, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).trim(), '1')
  assert.equal(execFileSync('git', ['-C', ws, 'status', '--porcelain'], { encoding: 'utf8' }), '')
  const before = await readFile(join(ws, 'AGENTS.md'), 'utf8')
  await assert.rejects(initWorkspaceLocked(ws, options), /absent or empty/u)
  assert.equal(await readFile(join(ws, 'AGENTS.md'), 'utf8'), before)
  const partial = join(dir, 'partial')
  await mkdir(join(partial, '.mbot'), { recursive: true })
  await writeFile(join(partial, '.mbot/init.lock'), 'preserved')
  await assert.rejects(initWorkspaceLocked(partial, options), /absent or empty/u)
  assert.equal(await readFile(join(partial, '.mbot/init.lock'), 'utf8'), 'preserved')
  await assert.rejects(readFile(join(partial, 'AGENTS.md')), { code: 'ENOENT' })
})

test('recovery materialization resumes a partial write set and refuses altered derived evidence', async t => {
  const scratch = await mkdtemp('/tmp/mbot-recovery-core.')
  t.after(() => rm(scratch, { recursive: true, force: true }))
  const journal = { schemaVersion: 3, scratch, token: 'private-token', phase: 'abandoned' }
  const input = { events: [{ seq: 0, type: 'turn/end', data: { reason: { kind: 'completed' } } }],
    finish: { reason: { kind: 'completed' }, text: '中文 recovery' }, actors: [] }
  let trusted = false
  const hooks = { readJournal: async () => journal, privateFile: path => readFile(path, 'utf8'),
    validateRecoveryProof: async () => { if (!trusted) throw new Error('unverified native proof'); return { input } } }
  const options = { mode: 'materialize', file: 'proof', workspace: 'workspace' }
  await assert.rejects(runRuntimeRecovery(options, hooks), /unverified native proof/u)
  await assert.rejects(readFile(join(scratch, 'runtime-recovery.events.jsonl')), { code: 'ENOENT' })
  trusted = true
  // Simulate interruption after the first durable output, then re-enter the same operation.
  const eventsPath = join(scratch, 'runtime-recovery.events.jsonl')
  const events = input.events.map(event => JSON.stringify(event) + '\n').join('')
  await writeFile(eventsPath, events, { mode: 0o600 })
  await runRuntimeRecovery(options, hooks)
  const finishPath = join(scratch, 'runtime-recovery.finish.json')
  const finish = await readFile(finishPath, 'utf8')
  assert.equal(JSON.parse(finish).text, '中文 recovery')
  assert.deepEqual(JSON.parse(await readFile(join(scratch, 'runtime-recovery.ledger.json'), 'utf8')), { ...journal, actors: [] })
  await runRuntimeRecovery(options, hooks)
  await writeFile(eventsPath, 'altered evidence\n')
  await assert.rejects(runRuntimeRecovery(options, hooks), /Derived recovery inputs changed/u)
  assert.equal(await readFile(eventsPath, 'utf8'), 'altered evidence\n')
  assert.equal(await readFile(finishPath, 'utf8'), finish)
})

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

test('repo flock prototype enforces Host/second-Host/CLI exclusivity and child lock inheritance on parent SIGKILL', async t => {
  const dir = await mkdtemp('/tmp/mbot-lock-proto.')
  t.after(() => rm(dir, { recursive: true, force: true }))
  const ws = join(dir, 'ws')
  const env = { ...process.env, DSH_HOME: join(dir, 'dsh'), XDG_CONFIG_HOME: join(dir, 'xdg'),
    GIT_AUTHOR_NAME: 'lock proto', GIT_AUTHOR_EMAIL: 'lock@example.invalid',
    GIT_COMMITTER_NAME: 'lock proto', GIT_COMMITTER_EMAIL: 'lock@example.invalid' }
  for (const key of [...Object.keys(workspaceDefaults), 'MBOT_WS', 'MBOT_RUN_ID']) delete env[key]
  initWorkspace(ws, { templateDir: join(root, 'templates/workspace'), frameworkRoot: root, env })

  // 1. Host holds repo lock -> second Host and offline CLI mutation are rejected, read still works.
  await withRepoLock(ws, { kind: 'data', nonBlocking: true }, async () => {
    await assert.rejects(withRepoLock(ws, { kind: 'data', nonBlocking: true }, async () => {}), /busy/u)
    const cliWrite = spawnSync(join(root, 'bin/botctl'), ['-C', ws, 'board', 'add', 'blocked by lock'], { env, encoding: 'utf8' })
    assert.notEqual(cliWrite.status, 0)
    assert.match(cliWrite.stderr, /a run is active/u)
    const cliRead = spawnSync(join(root, 'bin/botctl'), ['-C', ws, 'board', 'show'], { env, encoding: 'utf8' })
    assert.equal(cliRead.status, 0)
  })

  // 2. Acquisition has no long-lived helper: Node owns the locked descriptor.
  const lockPath = join(ws, '.mbot/lock')
  const held = await acquireFlock(lockPath, { cwd: ws })
  await assert.rejects(withRepoLock(ws, { kind: 'data' }, async () => {}), /busy/u)
  const abort = new AbortController()
  const waiting = acquireFlock(lockPath, { cwd: ws, nonBlocking: false, signal: abort.signal })
  abort.abort(new Error('cancel lock wait'))
  await assert.rejects(waiting, /cancel lock wait/u)
  await held.release()
  await withRepoLock(ws, { kind: 'data', nonBlocking: true }, async () => {})

  // 3. Grandchild (e.g. git subprocess) inherits flock FD even if intermediate parent is SIGKILLed.
  const childPidFile = join(dir, 'grandchild.pid')
  const argv = buildFlockExecArgs([lockPath, join(ws, '.mbot/botctl.lock')], [
    'sh', '-c',
    `sleep 10 & child=$!; echo "$child" > "${childPidFile}"; echo "$$"; exec sleep 30`,
  ])
  const parent = spawn(argv[0], argv.slice(1), { cwd: ws, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
  t.after(() => { try { process.kill(-parent.pid, 'SIGKILL') } catch {} })
  const shellPid = Number((await new Promise((resolve, reject) => {
    parent.stdout.once('data', chunk => resolve(chunk.toString('utf8')))
    parent.once('exit', code => reject(new Error(`lock parent exited early: ${code}`)))
  })).trim())
  const grandchildPid = Number((await readFile(childPidFile, 'utf8')).trim())
  t.after(() => { try { process.kill(grandchildPid, 'SIGKILL') } catch {} })
  // Kill the shell parent and outer flock wrapper while grandchild is still alive:
  // lock MUST stay held by the surviving grandchild until grandchild exits.
  process.kill(shellPid, 'SIGKILL')
  parent.kill('SIGKILL')
  await new Promise(resolve => parent.once('exit', resolve))
  await delay(50)
  await assert.rejects(withRepoLock(ws, { kind: 'data', nonBlocking: true }, async () => {}), /busy/u)
  // Once grandchild exits, both locks are immediately recoverable.
  process.kill(grandchildPid, 'SIGKILL')
  let acquired = false
  for (let i = 0; i < 40; i++) {
    try { await withRepoLock(ws, { kind: 'both', nonBlocking: true }, async () => { acquired = true }); break }
    catch { await delay(25) }
  }
  assert.equal(acquired, true)
})

test('HostWriteProxy enforces hostGeneration, idempotent retries, revoke draining, and Unix socket forwarding', async t => {
  const dir = await mkdtemp('/tmp/mbot-proxy-proto.')
  t.after(() => rm(dir, { recursive: true, force: true }))
  const ws = join(dir, 'ws')
  const ipcDir = join(dir, 'ipc')
  const env = { ...process.env, DSH_HOME: join(dir, 'dsh'), XDG_CONFIG_HOME: join(dir, 'xdg'),
    GIT_AUTHOR_NAME: 'proxy proto', GIT_AUTHOR_EMAIL: 'proxy@example.invalid',
    GIT_COMMITTER_NAME: 'proxy proto', GIT_COMMITTER_EMAIL: 'proxy@example.invalid' }
  for (const key of [...Object.keys(workspaceDefaults), 'MBOT_WS', 'MBOT_RUN_ID']) delete env[key]
  initWorkspace(ws, { templateDir: join(root, 'templates/workspace'), frameworkRoot: root, env })

  const proxy = new HostWriteProxy({ frameworkRoot: root })
  const socketPath = await proxy.listen(ipcDir)
  t.after(() => proxy.close())

  const lease = proxy.issueLease({ workspace: ws, runId: '20261129T000000Z-turn-0123456789abcdef', role: 'chief' })

  // 1. Socket forwarding + idempotent retry returns exact same task ID without duplicate creation.
  const req = { hostGeneration: lease.hostGeneration, token: lease.token, runId: lease.runId,
    requestId: 'req-add-1', command: 'board', args: ['add', 'proxy idempotent task', '--owner', 'coder'] }
  const first = await sendProxyRequest(socketPath, req)
  const retry = await sendProxyRequest(socketPath, req)
  assert.equal(first.ok, true)
  assert.equal(first.value.stdout, '001\n')
  assert.deepEqual(retry.value, first.value)
  assert.equal(parseBoardRows(showBoard(ws)).length, 1)

  // 2. Reusing requestId with different payload is rejected.
  const conflict = await sendProxyRequest(socketPath, { ...req, args: ['add', 'different title'] })
  assert.equal(conflict.ok, false)
  assert.equal(conflict.error.code, 'IDEMPOTENCY_CONFLICT')

  // 3. Stale hostGeneration (e.g. after Host restart) is rejected.
  const stale = await sendProxyRequest(socketPath, { ...req, hostGeneration: 'old-host-gen', requestId: 'req-stale' })
  assert.equal(stale.ok, false)
  assert.equal(stale.error.code, 'STALE_HOST_GENERATION')

  // 4. Revoke immediately rejects new requests while draining an already-accepted slow write.
  let releaseSlow
  const slowStarted = new Promise(resolve => {
    void proxy.execute(
      { hostGeneration: lease.hostGeneration, token: lease.token, runId: lease.runId, requestId: 'req-slow', command: 'board', args: ['show'] },
      { executor: async () => { resolve(); await new Promise(done => { releaseSlow = done }); return { stdout: 'slow-done' } } },
    )
  })
  await slowStarted
  let drained = false
  const revoking = lease.revoke().then(res => { drained = true; return res })
  // While draining, any new request on the revoked lease is rejected immediately.
  const rejectedAfterRevoke = await sendProxyRequest(socketPath, { ...req, requestId: 'req-after-revoke' })
  assert.equal(rejectedAfterRevoke.ok, false)
  assert.equal(rejectedAfterRevoke.error.code, 'LEASE_REVOKED')
  assert.equal(drained, false)
  releaseSlow()
  const revokeResult = await revoking
  assert.equal(drained, true)
  assert.equal(revokeResult.drained, 1)

  // 5. After proxy restart (new hostGeneration), old token/generation cannot execute.
  await proxy.close()
  const restarted = new HostWriteProxy({ frameworkRoot: root })
  const newSocket = await restarted.listen(ipcDir)
  t.after(() => restarted.close())
  const postRestart = await sendProxyRequest(newSocket, { ...req, requestId: 'req-post-restart' })
  assert.equal(postRestart.ok, false)
  assert.equal(postRestart.error.code, 'STALE_HOST_GENERATION')
})

test('conversation profile, git batch reader, reply redaction spans, process identity, and host capability probe work consistently', async t => {
  const dir = await mkdtemp('/tmp/mbot-batch-profile.')
  t.after(() => rm(dir, { recursive: true, force: true }))
  const ws = join(dir, 'ws')
  const env = { ...process.env, DSH_HOME: join(dir, 'dsh'), XDG_CONFIG_HOME: join(dir, 'xdg'),
    GIT_AUTHOR_NAME: 'core tests', GIT_AUTHOR_EMAIL: 'core@example.invalid',
    GIT_COMMITTER_NAME: 'core tests', GIT_COMMITTER_EMAIL: 'core@example.invalid' }
  for (const key of [...Object.keys(workspaceDefaults), 'MBOT_WS', 'MBOT_RUN_ID']) delete env[key]
  initWorkspace(ws, { templateDir: join(root, 'templates/workspace'), frameworkRoot: root, env })

  // Git batch reader reads committed blobs and caches content hashes
  const reader = createGitBatchReader(ws)
  t.after(() => reader.close())
  const blob = await reader.readBlob('HEAD:BOARD.md')
  assert.equal(blob.type, 'blob')
  assert.match(blob.body.toString('utf8'), /# 看板/u)
  const h1 = reader.hashBlob(blob.oid, blob.body)
  const h2 = reader.hashBlob(blob.oid, blob.body)
  assert.equal(h1, h2)
  assert.match(h1, /^[a-f0-9]{64}$/u)

  // Unified ConversationProfile for owner-private and domain scopes
  const ownerProfile = createConversationProfile({
    botId: 'bot-00000000-0000-4000-8000-000000000001',
    sessionId: 'session-00000000-0000-4000-8000-000000000002',
    role: 'chief',
  })
  assert.equal(ownerProfile.kind, 'owner-private')
  assert.equal(ownerProfile.knowledgeSchemaVersion, 1)
  assert.equal(ownerProfile.toolMode, 'owner-full')
  const domainProfile = createConversationProfile({
    botId: 'bot-00000000-0000-4000-8000-000000000001',
    sessionId: 'session-00000000-0000-4000-8000-000000000003',
    role: 'chief',
    conversationScope: {
      botId: 'bot-00000000-0000-4000-8000-000000000001',
      conversationId: 'conversation-00000000-0000-4000-8000-000000000004',
      sessionId: 'session-00000000-0000-4000-8000-000000000003',
      conversationKey: `domain:${'a'.repeat(64)}`,
      visibility: 'group',
      accessHash: 'b'.repeat(64),
    },
    state: 'reserved',
  })
  assert.equal(domainProfile.kind, 'domain')
  assert.equal(domainProfile.knowledgeSchemaVersion, 2)
  assert.equal(domainProfile.toolMode, 'domain-scoped')

  // Reply redaction spans round-trip
  const spans = redactionSpans('token sk-secret1234567890 ok', 'token [REDACTED] ok')
  assert.equal(spans.length, 1)
  assert.equal(applyRedactions('token sk-secret1234567890 ok', spans), 'token [REDACTED] ok')

  // Process birth identity & boot ID
  assert.equal(validBootId(await currentBootId()), true)
  assert.ok(await processStart(process.pid))

  // DSH adapter capability probe
  assert.ok(VERIFIED_DSH_VERSIONS.includes('0.3.0-rc.2') && VERIFIED_DSH_VERSIONS.includes('0.2.2-rc.5'))
  const caps = probeHostCapabilities({ get: name => (name === 'agents' || name === 'tools' ? {} : null) })
  assert.equal(caps.agents, true)
  assert.equal(caps.tools, true)
  assert.equal(caps.coldWakeApi, false)
})

test('Host capability probing does not mistake an unverified wake method for public domain lifecycle support', () => {
  const caps = probeHostCapabilities({ get: name => name === 'sessionController'
    ? { wakeSession() { throw new Error('Unverified method must not be invoked') } } : null })
  assert.equal(caps.sessionController, true)
  assert.equal(caps.coldWakeApi, false)
  assert.equal(caps.nativePauseApi, false)
  assert.equal(caps.scopedInstructionExclusion, false)
  assert.equal(caps.publicDomainLifecycle, false)
  assert.equal(caps.domainLifecycleBlockers.length, 3)
  assert.ok(Object.isFrozen(caps.domainLifecycleBlockers))
})

test('Node guard, render, and in-process botctl enforce memory protection, HEAD rollback, symlink safety, and redaction', async t => {
  const dir = await mkdtemp('/tmp/mbot-guard-render.')
  t.after(() => rm(dir, { recursive: true, force: true }))
  const ws = join(dir, 'ws')
  const scratch = join(dir, 'scratch')
  const { mkdir } = await import('node:fs/promises')
  await mkdir(scratch, { recursive: true, mode: 0o700 })
  const env = { ...process.env, DSH_HOME: join(dir, 'dsh'), XDG_CONFIG_HOME: join(dir, 'xdg'),
    GIT_AUTHOR_NAME: 'guard tests', GIT_AUTHOR_EMAIL: 'guard@example.invalid',
    GIT_COMMITTER_NAME: 'guard tests', GIT_COMMITTER_EMAIL: 'guard@example.invalid' }
  for (const key of [...Object.keys(workspaceDefaults), 'MBOT_WS', 'MBOT_RUN_ID']) delete env[key]
  initWorkspace(ws, { templateDir: join(root, 'templates/workspace'), frameworkRoot: root, env })

  // 1. In-process botctl executes mutations under flock and creates human commits
  const addRes = await executeBotctlInProcess({ workspace: ws, args: ['board', 'add', 'in-process task', '--owner', 'coder'], frameworkRoot: root, env })
  assert.equal(addRes.exitCode, 0, addRes.stderr)
  assert.equal(addRes.stdout.trim(), '001')
  const showRes = await executeBotctlInProcess({ workspace: ws, args: ['board', 'show'], frameworkRoot: root, env })
  assert.equal(showRes.exitCode, 0)
  assert.match(showRes.stdout, /in-process task/u)

  // 2. Node guard snapshots ignored files, catches forbidden MEMORY.md edit + forbidden new file + HEAD move, and restores cleanly
  await writeFile(join(ws, '.mbot/lock'), '')
  await writeFile(join(ws, '.mbot/botctl.lock'), '')
  await writeFile(join(ws, '.env'), 'TEST_SECRET=guard-secret-987654321\n')
  const baseHead = execFileSync('git', ['-C', ws, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const baseRef = execFileSync('git', ['-C', ws, 'symbolic-ref', '-q', 'HEAD'], { encoding: 'utf8' }).trim()
  const lockInode = snapshotIgnoredFiles(ws, scratch)
  await writeFile(join(scratch, 'violations.jsonl'), '')
  await writeFile(join(scratch, 'stderr'), '')

  const origMemory = await readFile(join(ws, 'MEMORY.md'), 'utf8')
  await writeFile(join(ws, 'MEMORY.md'), 'FORBIDDEN MEMORY WRITE\n')
  await writeFile(join(ws, 'stray-file.txt'), 'not allowed\n')
  await writeFile(join(ws, '.env'), 'TEST_SECRET=tampered\n')
  const { observedHead } = runGuard({
    workspace: ws,
    scratch,
    baseHead,
    baseRef,
    lockInode,
    boardMaxLines: 80,
    mode: 'run',
  })
  assert.equal(observedHead, baseHead)
  assert.equal(await readFile(join(ws, 'MEMORY.md'), 'utf8'), origMemory)
  assert.equal(await readFile(join(ws, '.env'), 'utf8'), 'TEST_SECRET=guard-secret-987654321\n')
  const violations = (await readFile(join(scratch, 'violations.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l))
  assert.ok(violations.some(v => v.path === 'MEMORY.md' && v.reason === 'forbidden_change_or_nonappend'))
  assert.ok(violations.some(v => v.path === 'stray-file.txt' && v.reason === 'forbidden_new_file'))
  assert.ok(violations.some(v => v.path === '.env' && v.reason === 'ignored_file_changed'))

  // 3. Node render scrubs secrets from events, request, meta, and transcript
  const secrets = captureSecrets(ws, env)
  assert.ok(secrets.includes('guard-secret-987654321'))
  assert.equal(scrubValue({ msg: 'leak guard-secret-987654321 and sk-abcdefghijklmno' }, secrets).msg, 'leak [REDACTED] and [REDACTED]')
  await writeFile(join(scratch, 'raw.jsonl'),
    JSON.stringify({ type: 'status', phase: 'step_end', usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 } }) + '\n'
    + JSON.stringify({ type: 'final', text: 'done guard-secret-987654321', reason: { kind: 'completed' }, sessionId: 'sess-1' }) + '\n')
  const rendered = renderAudit({
    workspace: ws,
    scratch,
    runId: '20261129T000000Z-turn-0123456789abcdef',
    bot: 'chief',
    request: 'handle guard-secret-987654321',
    elapsed: 123,
    rc: 0,
    baseHead,
    observedHead,
    startedAt: '2026-11-29T00:00:00Z',
    secrets,
    recordViolation,
  })
  assert.equal(rendered.meta.success, false) // had violations
  assert.equal(rendered.meta.usage.total_tokens, 20)
  assert.ok(!JSON.stringify(rendered.meta).includes('guard-secret-987654321'))
  assert.ok(!rendered.transcript.includes('guard-secret-987654321'))
  assert.match(rendered.transcript, /\[REDACTED\]/u)
})

test('core maintenance handles transcript monthly archiving, git gc, and atomic .mbot/config human commits', async t => {
  const dir = await mkdtemp('/tmp/mbot-maint-core.')
  t.after(() => rm(dir, { recursive: true, force: true }))
  const ws = join(dir, 'ws')
  const { mkdir, access } = await import('node:fs/promises')
  const env = { ...process.env, DSH_HOME: join(dir, 'dsh'), XDG_CONFIG_HOME: join(dir, 'xdg'),
    GIT_AUTHOR_NAME: 'maint tests', GIT_AUTHOR_EMAIL: 'maint@example.invalid',
    GIT_COMMITTER_NAME: 'maint tests', GIT_COMMITTER_EMAIL: 'maint@example.invalid' }
  for (const key of [...Object.keys(workspaceDefaults), 'MBOT_WS', 'MBOT_RUN_ID']) delete env[key]
  initWorkspace(ws, { templateDir: join(root, 'templates/workspace'), frameworkRoot: root, env })

  // 1. Seed two older daily transcript dirs and one current-month dir
  await mkdir(join(ws, 'transcripts/2026-09-15'), { recursive: true })
  await mkdir(join(ws, 'transcripts/2026-10-02'), { recursive: true })
  await mkdir(join(ws, 'transcripts/2026-11-29'), { recursive: true })
  await writeFile(join(ws, 'transcripts/2026-09-15/r1.md'), '# r1\n')
  await writeFile(join(ws, 'transcripts/2026-10-02/r2.md'), '# r2\n')
  await writeFile(join(ws, 'transcripts/2026-11-29/r3.md'), '# r3\n')
  execFileSync('git', ['-C', ws, 'add', 'transcripts'], { env })
  execFileSync('git', ['-C', ws, 'commit', '-qm', 'fixture: seed transcripts'], { env })

  const dry = await archiveTranscripts(ws, { beforeMonth: '2026-11', dryRun: true, env })
  assert.deepEqual(dry.archivedMonths, ['2026-09', '2026-10'])
  assert.equal(dry.commit, null)

  const archived = await archiveTranscripts(ws, { beforeMonth: '2026-11', env })
  assert.deepEqual(archived.movedDays, ['2026-09-15', '2026-10-02'])
  assert.ok(archived.commit)
  await access(join(ws, 'transcripts/archive/2026-09/15/r1.md'))
  await access(join(ws, 'transcripts/archive/2026-10/02/r2.md'))
  await access(join(ws, 'transcripts/2026-11-29/r3.md'))
  await assert.rejects(access(join(ws, 'transcripts/2026-09-15')))
  assert.match(execFileSync('git', ['-C', ws, 'log', '-1', '--format=%s'], { encoding: 'utf8' }), /^chore\(archive\):/u)
  assert.equal(execFileSync('git', ['-C', ws, 'status', '--porcelain'], { encoding: 'utf8' }), '')

  // Second run is a clean no-op
  const again = await archiveTranscripts(ws, { beforeMonth: '2026-11', env })
  assert.equal(again.movedDays.length, 0)
  assert.equal(again.commit, null)

  // 2. git gc runs cleanly under repo lock
  const gc = await runRepoGc(ws, { auto: false, env })
  assert.equal(gc.ok, true)
  assert.match(gc.countObjects, /count:/u)

  // 3. Atomic .mbot/config editing validates values, creates human commit, and keeps old config on invalid input
  const headBefore = execFileSync('git', ['-C', ws, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  await assert.rejects(updateWorkspaceConfig(ws, { MBOT_TIMEOUT: '0' }, { env }), /1..86400|positive|integer/iu)
  await assert.rejects(updateWorkspaceConfig(ws, { UNKNOWN_KEY: '1' }, { env }), /unknown workspace config key/u)
  assert.equal(execFileSync('git', ['-C', ws, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), headBefore)

  const updated = await updateWorkspaceConfig(ws, { MBOT_TIMEOUT: 180, MBOT_BOARD_MAX_LINES: 120 }, { env })
  assert.equal(updated.changed, true)
  assert.equal(updated.effective.MBOT_TIMEOUT.value, 180)
  assert.equal(updated.effective.MBOT_BOARD_MAX_LINES.value, 120)
  assert.match(execFileSync('git', ['-C', ws, 'log', '-1', '--format=%s'], { encoding: 'utf8' }), /^human: update config/u)
  assert.equal(execFileSync('git', ['-C', ws, 'status', '--porcelain'], { encoding: 'utf8' }), '')

  // Resetting a key to null removes override and falls back to default
  const reset = await updateWorkspaceConfig(ws, { MBOT_TIMEOUT: null }, { env })
  assert.equal(reset.changed, true)
  assert.equal(reset.effective.MBOT_TIMEOUT.value, 300)
  assert.equal(reset.effective.MBOT_TIMEOUT.source, 'default')
})

test('golden 0.1/rc.1/dev repository fixture preserves custom roles/protocols through read, write, archive, domain view, and guard', async t => {
  const dir = await mkdtemp('/tmp/mbot-golden-compat.')
  t.after(() => rm(dir, { recursive: true, force: true }))
  const ws = join(dir, 'ws')
  const env = { ...process.env, DSH_HOME: join(dir, 'dsh'), XDG_CONFIG_HOME: join(dir, 'xdg'),
    GIT_AUTHOR_NAME: 'golden tests', GIT_AUTHOR_EMAIL: 'golden@example.invalid',
    GIT_COMMITTER_NAME: 'golden tests', GIT_COMMITTER_EMAIL: 'golden@example.invalid' }
  for (const key of [...Object.keys(workspaceDefaults), 'MBOT_WS', 'MBOT_RUN_ID']) delete env[key]

  buildGolden01Repo(ws, env)
  const originalAgents = await readFile(join(ws, 'AGENTS.md'), 'utf8')
  const originalResearcherSoul = await readFile(join(ws, 'bots/researcher/SOUL.md'), 'utf8')
  const originalMemory = await readFile(join(ws, 'MEMORY.md'), 'utf8')

  // 1. Load & lint 0.1 repo without modifying custom roles/protocols
  const loaded = loadWorkspace({ cliWorkspace: ws, frameworkRoot: root, env })
  assert.equal(loaded.config.MBOT_TIMEOUT, 240)
  assert.equal(loaded.config.MBOT_BOARD_MAX_LINES, 100)
  assert.equal(lintWorkspace(ws, loaded.config).ok, true)

  // 2. Boot custom 0.1 role and verify task ID sequence respects archived 001 + active 002 -> next is 003
  const boot = renderBootContext(ws, 'researcher', { taskId: '002' })
  assert.match(boot, /User-defined custom role from 0\.1/u)
  const addRes = await executeBotctlInProcess({ workspace: ws, args: ['board', 'add', 'Post-upgrade task', '--owner', 'researcher'], frameworkRoot: root, env })
  assert.equal(addRes.exitCode, 0, addRes.stderr)
  assert.equal(addRes.stdout.trim(), '003')

  // 3. Domain VIEW.json reads only published domain/shared docs and never leaks private 0.1 MEMORY.md
  const domain = addGoldenDomainView(ws, env, {
    botId: 'bot-00000000-0000-4000-8000-000000000010',
    conversationId: 'conversation-00000000-0000-4000-8000-000000000020',
    conversationKey: `domain:${'c'.repeat(64)}`,
    sessionId: 'session-00000000-0000-4000-8000-000000000030',
    accessHash: 'd'.repeat(64),
  })
  const view = readDomainView(ws, domain.head, domain.scope, 'chief')
  assert.equal(view.documents.length, 4)
  assert.ok(!JSON.stringify(view).includes('Custom 0.1 long-term fact'))

  // 4. Transcript archiving + config edit preserve all custom 0.1 roles, SOUL, AGENTS, and MEMORY verbatim
  const archived = await archiveTranscripts(ws, { beforeMonth: '2026-11', env })
  assert.deepEqual(archived.movedDays, ['2026-08-10'])
  await updateWorkspaceConfig(ws, { MBOT_WIKI_MAX_LINES: 250 }, { env })
  assert.equal(await readFile(join(ws, 'AGENTS.md'), 'utf8'), originalAgents)
  assert.equal(await readFile(join(ws, 'bots/researcher/SOUL.md'), 'utf8'), originalResearcherSoul)
  assert.equal(await readFile(join(ws, 'MEMORY.md'), 'utf8'), originalMemory)
  assert.equal(lintWorkspace(ws, loadWorkspace({ cliWorkspace: ws, frameworkRoot: root, env }).config).ok, true)

  // 5. Verify packaged mbot skill exists and has valid frontmatter
  const skill = await readFile(join(root, 'skills/mbot/SKILL.md'), 'utf8')
  assert.match(skill, /^---\nname: mbot\ndescription: /u)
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

test('fresh write policy rejects unknown ownership without changing persisted contracts', () => {
  assert.equal(selectTurnWriteContract({}).lifecycle, 'data-turn')
  assert.equal(selectTurnWriteContract({}).policy, 'private-data')
  assert.ok(selectTurnWriteContract({}).proofs.includes('repo-locks-v1'))
  const privateHeader = { writerScope: 'agent-runtime', runtimeOwnership: { schemaVersion: 1, mode: 'foreground-only', workerDepth: 0, tools: ['botctl'] } }
  assert.equal(selectTurnWriteContract(privateHeader).policy, 'private-foreground')
  assert.equal(selectTurnWriteContract({ ...privateHeader, runtimeOwnership: { schemaVersion: 2, mode: 'foreground-workers', workerDepth: 1, maxWorkers: 2, tools: ['botctl'], workerTools: ['botctl'] } }).policy, 'private-workers')
  const conversation = { botId: 'bot-00000000-0000-4000-8000-000000000001', sessionId: 'session-00000000-0000-4000-8000-000000000002',
    conversationId: 'conversation-00000000-0000-4000-8000-000000000003', conversationKey: `domain:${'a'.repeat(64)}`, visibility: 'group', accessHash: 'b'.repeat(64) }
  for (const [ownership, version] of [[domainOwnership, 4], [domainCandidateOwnership, 5], [domainCompactionOwnership, 6]]) {
    const header = { writerScope: 'agent-runtime', botId: conversation.botId, sessionId: conversation.sessionId, conversation, runtimeOwnership: ownership,
      compactionPolicyVersion: ownership.compactionPolicyVersion }
    const original = JSON.stringify(header)
    assert.equal(selectTurnWriteContract(header).policy, ({ 4: 'domain-readonly', 5: 'domain-candidates', 6: 'domain-compaction' })[version])
    assert.equal(JSON.stringify(header), original)
    assert.throws(() => selectTurnWriteContract({ ...header, runtimeOwnership: { ...ownership, schemaVersion: 7 } }), /Unsupported/u)
    assert.throws(() => selectTurnWriteContract({ ...header, sessionId: 'another-session' }), /identity/u)
  }
  assert.throws(() => selectTurnWriteContract({ writerScope: 'unknown' }), /Unsupported/u)
  assert.throws(() => selectTurnWriteContract({ runtimeOwnership: privateHeader.runtimeOwnership }), /cannot acquire/u)
  assert.throws(() => readManagedOutcome({ success: true }, 7), /Unsupported historical/u)
})

test('plain Node domain helper imports historical readers without loading the Session SDK', async t => {
  const directory = await mkdtemp('/tmp/mbot-history-import.')
  t.after(() => rm(directory, { recursive: true, force: true }))
  const loader = join(directory, 'deny-sdk.mjs')
  await writeFile(loader, "export async function resolve(specifier, context, next) { if (specifier.startsWith('@deepseek-ai/dsh-')) throw new Error('Unexpected static SDK import: ' + specifier); return next(specifier, context) }\n")
  const script = `
    import assert from 'node:assert/strict';
    const reader = await import(${JSON.stringify(new URL('../plugin/history/context-v1-v2.js', import.meta.url).href)});
    await import(${JSON.stringify(new URL('../plugin/dsh-adapter/maintenance-evidence.js', import.meta.url).href)});
    assert.throws(() => reader.contextEvidence({ snapshots: [] }, { events: [] }), /requires the native surface fold/);
    assert.equal(reader.contextEvidence({ snapshots: [] }, { events: [] }, undefined, () => ({ nodes: [] })).size, 0);
  `
  execFileSync(process.execPath, ['--no-warnings', '--loader', loader, '--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] })
})

async function reviewFixture(t, prefix) {
  const dir = await mkdtemp(`/tmp/mbot-${prefix}.`)
  t.after(() => rm(dir, { recursive: true, force: true }))
  const ws = join(dir, 'ws')
  const env = { ...process.env, DSH_HOME: join(dir, 'dsh'), XDG_CONFIG_HOME: join(dir, 'config'),
    MBOT_STATE_DIR: join(dir, 'state'), GIT_AUTHOR_NAME: 'review fixture', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'review fixture', GIT_COMMITTER_EMAIL: 'test@example.invalid' }
  for (const key of [...Object.keys(workspaceDefaults), 'MBOT_WS', 'MBOT_RUN_ID']) delete env[key]
  initWorkspace(ws, { templateDir: join(root, 'templates/workspace'), frameworkRoot: root, env })
  const git = (...args) => execFileSync('git', ['-C', ws, ...args], { env, encoding: 'utf8' }).trim()
  return { dir, ws, env, git }
}

async function eventually(check) {
  for (let i = 0; i < 200; i++) {
    const result = await check()
    if (result) return result
    await delay(25)
  }
  throw new Error('Timed out waiting for fixture')
}

test('config content fences survive unrelated commits and reject stale saves without changing the repository', async t => {
  const { ws, env, git } = await reviewFixture(t, 'config-fence')
  const original = workspaceConfigSnapshot(ws, env)
  assert.match(original.version, /^config-v1:[a-f0-9]{64}$/u)
  assert.equal((await readWorkspaceConfiguration(ws, { env })).version, original.version, 'Core reads and maintenance writes share the same fence')
  assert.notEqual(workspaceConfigVersion(Buffer.from([0xff])), workspaceConfigVersion(Buffer.from([0xfe])), 'Distinct bytes must not share a fence after lossy UTF-8 decoding')
  assert.throws(() => workspaceConfigSnapshot(join(ws, 'missing'), env), { code: 'ENOENT' })
  await writeFile(join(ws, 'notes.md'), 'unrelated commit\n')
  git('add', 'notes.md'); git('commit', '-m', 'fixture: unrelated data')
  assert.equal(workspaceConfigSnapshot(ws, env).version, original.version)
  const input = { MBOT_TIMEOUT: 180 }
  const pending = updateWorkspaceConfig(ws, input, { env, expectedVersion: original.version })
  input.MBOT_TIMEOUT = 240
  const saved = await pending
  assert.equal(saved.effective.MBOT_TIMEOUT.value, 180, 'The accepted update owns its values before waiting on locks')
  const head = git('rev-parse', 'HEAD'), text = await readFile(join(ws, '.mbot/config'), 'utf8')
  await assert.rejects(updateWorkspaceConfig(ws, { MBOT_TIMEOUT: 240 }, { env, expectedVersion: original.version }), /CONFIG_CONFLICT/)
  assert.equal(git('rev-parse', 'HEAD'), head)
  assert.equal(git('status', '--porcelain'), '')
  assert.equal(await readFile(join(ws, '.mbot/config'), 'utf8'), text)
  const unchanged = await updateWorkspaceConfig(ws, { MBOT_TIMEOUT: 180 }, { env, expectedVersion: saved.version })
  assert.equal(unchanged.changed, false)
  assert.equal(unchanged.version, saved.version)
  assert.equal(git('rev-parse', 'HEAD'), head)
  const reset = await updateWorkspaceConfig(ws, { MBOT_TIMEOUT: null }, { env, expectedVersion: saved.version })
  assert.equal(reset.effective.MBOT_TIMEOUT.value, 300)
  assert.equal(reset.effective.MBOT_TIMEOUT.source, 'default')
  const baseline = await readFile(join(ws, '.mbot/config'), 'utf8')
  await assert.rejects(updateWorkspaceConfig(ws, { MBOT_TIMEOUT: 240 }, {
    env: { ...env, GIT_AUTHOR_NAME: '' }, expectedVersion: reset.version,
  }), error => error.status === 128)
  assert.equal(await readFile(join(ws, '.mbot/config'), 'utf8'), baseline)
  assert.equal(git('rev-parse', 'HEAD'), reset.commit)
  assert.equal(git('status', '--porcelain'), '')
})

async function exited(pid) {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8')
    return stat.slice(stat.lastIndexOf(')') + 2).startsWith('Z ')
  } catch (error) { if (error.code === 'ENOENT') return true; throw error }
}

test('actual Host and CLI Git writers retain both repository locks after their Node parent is killed', async t => {
  for (const mode of ['host', 'cli']) await t.test(mode, async t => {
    const { dir, ws, env, git } = await reviewFixture(t, `git-lock-${mode}`)
    const marker = join(dir, 'commit-started'), go = join(dir, 'commit-continue')
    const { pathToFileURL } = await import('node:url')
    // A real Git process waits in its commit hook while we kill its Node parent.
    await writeFile(join(ws, '.git/hooks/pre-commit'), `#!${process.execPath}\nimport { writeFileSync, existsSync } from 'node:fs';\nimport { setTimeout as delay } from 'node:timers/promises';\nwriteFileSync(${JSON.stringify(marker)}, String(process.ppid));\nwhile (!existsSync(${JSON.stringify(go)})) await delay(20);\n`, { mode: 0o700 })
    const code = `import {executeBotctlInProcess} from ${JSON.stringify(pathToFileURL(join(root, 'core/transaction/botctl-exec.js')).href)}; const result = await executeBotctlInProcess({workspace:${JSON.stringify(ws)},args:['board','add','surviving git'],frameworkRoot:${JSON.stringify(root)},env:process.env}); if(result.exitCode) throw Error(result.stderr);`
    const child = mode === 'host'
      ? spawn(process.execPath, ['--input-type=module', '-e', code], { env, stdio: ['ignore', 'ignore', 'pipe'] })
      : spawn(join(root, 'bin/botctl'), ['-C', ws, 'board', 'add', 'surviving git'], { env, stdio: ['ignore', 'ignore', 'pipe'] })
    let errors = '', writerPid
    child.stderr.on('data', chunk => { errors += chunk })
    const done = new Promise(resolve => child.once('exit', resolve))
    try {
      writerPid = await eventually(async () => {
        if (child.exitCode !== null) throw new Error(`writer exited early: ${errors}`)
        try { return Number(await readFile(marker, 'utf8')) } catch (error) { if (error.code !== 'ENOENT') throw error }
      })
      assert.equal((await readFile(`/proc/${writerPid}/comm`, 'utf8')).trim(), 'git')
      child.kill('SIGKILL')
      await done
      assert.equal(await exited(writerPid), false)
      for (const kind of ['data', 'tool']) {
        await assert.rejects(withRepoLock(ws, { kind }, () => {}), /busy/u)
      }
    } finally {
      await writeFile(go, 'continue')
      if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await done }
      if (writerPid) await eventually(() => exited(writerPid))
    }
    await withRepoLock(ws, { kind: 'both' }, () => {})
    assert.match(git('log', '-1', '--format=%s'), /^human:/u)
    assert.match(await readFile(join(ws, 'BOARD.md'), 'utf8'), /surviving git/u)
  })
})

test('config editing validates persisted values independently and round-trips literal paths', async t => {
  const { ws, env, git } = await reviewFixture(t, 'config-literals')
  const original = await readFile(join(ws, '.mbot/config'), 'utf8'), head = git('rev-parse', 'HEAD')
  await assert.rejects(updateWorkspaceConfig(ws, { MBOT_TIMEOUT: 'invalid' }, { env: { ...env, MBOT_TIMEOUT: '240' } }), /positive integer/u)
  assert.equal(await readFile(join(ws, '.mbot/config'), 'utf8'), original)
  assert.equal(git('rev-parse', 'HEAD'), head)
  for (const path of ["/tmp/O'Brien data", '/tmp/"quoted"/folder', "'literal outer quotes'", 'C:\\literal\\path', '/tmp/a # $HOME `echo x`']) {
    await updateWorkspaceConfig(ws, { MBOT_GRANTS: path }, { env })
    assert.equal((await readConfigFile(join(ws, '.mbot/config'))).MBOT_GRANTS, path)
    // Editing another field must not re-escape existing literals.
    await updateWorkspaceConfig(ws, { MBOT_TIMEOUT: 180 }, { env })
    assert.equal((await readConfigFile(join(ws, '.mbot/config'))).MBOT_GRANTS, path)
  }
})

test('repository maintenance refuses pending turn, marker, or external journal before changing data', async t => {
  const { ws, env, git } = await reviewFixture(t, 'maintenance-journals')
  const paths = [join(ws, '.mbot/runs/active-turn.json'), join(ws, '.mbot/runs/maintenance.json'),
    join(resolveStateRoot(env), 'maintenance', workspaceKey(ws), 'current.json')]
  const before = git('rev-parse', 'HEAD'), config = await readFile(join(ws, '.mbot/config'), 'utf8')
  for (const path of paths) {
    await mkdir(join(path, '..'), { recursive: true })
    await writeFile(path, 'incomplete or corrupt recovery evidence\n')
    for (const action of [() => updateWorkspaceConfig(ws, { MBOT_TIMEOUT: 180 }, { env }),
      () => archiveTranscripts(ws, { env }), () => runRepoGc(ws, { env })]) {
      await assert.rejects(action(), /needs recovery/u)
    }
    assert.equal(git('rev-parse', 'HEAD'), before)
    assert.equal(await readFile(join(ws, '.mbot/config'), 'utf8'), config)
    assert.equal(await readFile(path, 'utf8'), 'incomplete or corrupt recovery evidence\n')
    await rm(path)
  }
})

test('durable transcript archive resumes partial moves and committed intents once and retains unknown writes', async t => {
  for (const stage of ['planned', 'moved', 'committed', 'indexed', 'marker-cleared']) await t.test(stage, async t => {
    const dir = await mkdtemp('/tmp/mbot-archive-recovery.')
    t.after(() => rm(dir, { recursive: true, force: true }))
    const ws = join(dir, 'ws'), env = { ...process.env, XDG_STATE_HOME: join(dir, 'state'), MBOT_STATE_DIR: join(dir, 'state/mbot'),
      DSH_HOME: join(dir, 'dsh'), GIT_AUTHOR_NAME: 'archive test', GIT_COMMITTER_NAME: 'archive test',
      GIT_AUTHOR_EMAIL: 'archive@example.invalid', GIT_COMMITTER_EMAIL: 'archive@example.invalid' }
    buildGolden01Repo(ws, env)
    const base = gitSync(ws, ['rev-parse', 'HEAD'], { env }).trim()
    const fault = new Error('archive interruption')
    await assert.rejects(archiveTranscripts(ws, { beforeMonth: '2026-11', env, onStep: step => {
      if (step === stage || stage === 'moved' && step.startsWith('moved:')) throw fault
    } }), error => error === fault)
    const journal = await readFile(archiveJournalPath(ws, env), 'utf8')
    await assert.rejects(runRepoGc(ws, { env }), /needs recovery/u)
    await assert.rejects(archiveTranscripts(ws, { env }), /needs recovery/u)
    if (stage === 'moved') {
      const target = join(ws, 'transcripts/archive/2026-08/10/20260810T010000Z-run-0001.md')
      const bytes = await readFile(target)
      await writeFile(target, 'unknown modification')
      const head = gitSync(ws, ['rev-parse', 'HEAD'], { env }).trim()
      await assert.rejects(recoverTranscriptArchive(ws, { env }), /bytes changed/u)
      assert.equal(gitSync(ws, ['rev-parse', 'HEAD'], { env }).trim(), head)
      assert.equal(await readFile(archiveJournalPath(ws, env), 'utf8'), journal)
      await writeFile(target, bytes) // Restore this test's original captured bytes; production recovery did not repair them.
    }
    const result = await recoverTranscriptArchive(ws, { env })
    assert.ok(result.commit)
    assert.equal(gitSync(ws, ['rev-list', '--count', `${base}..HEAD`], { env }).trim(), '1')
    assert.equal(gitSync(ws, ['status', '--porcelain'], { env }).trim(), '')
    assert.equal((await recoverTranscriptArchive(ws, { env })).needed, false)
    assert.equal(gitSync(ws, ['rev-list', '--count', `${base}..HEAD`], { env }).trim(), '1')
    assert.deepEqual(result.movedDays, ['2026-08-10'])
  })
})

test('archive SIGKILL recovery verifies commit intent and refuses a resigned report scope', async t => {
  for (const stage of ['planned', 'committed']) await t.test(stage, async t => {
    const dir = await mkdtemp('/tmp/mbot-archive-kill.')
    t.after(() => rm(dir, { recursive: true, force: true }))
    const ws = join(dir, 'ws'), env = { ...process.env, MBOT_STATE_DIR: join(dir, 'state/mbot'),
      GIT_AUTHOR_NAME: 'archive kill', GIT_COMMITTER_NAME: 'archive kill', GIT_AUTHOR_EMAIL: 'archive@example.invalid', GIT_COMMITTER_EMAIL: 'archive@example.invalid' }
    buildGolden01Repo(ws, env)
    const base = gitSync(ws, ['rev-parse', 'HEAD'], { env }).trim()
    const module = new URL('../core/maintenance/index.js', import.meta.url).href
    const code = `import { archiveTranscripts } from ${JSON.stringify(module)}; await archiveTranscripts(${JSON.stringify(ws)}, { beforeMonth: '2026-11', onStep: step => { if (step === ${JSON.stringify(stage)}) process.kill(process.pid, 'SIGKILL') } })`
    assert.throws(() => execFileSync(process.execPath, ['--input-type=module', '-e', code], { env, stdio: 'pipe' }), error => error.signal === 'SIGKILL')
    const journalFile = archiveJournalPath(ws, env), original = await readFile(journalFile, 'utf8')
    await rm(join(ws, '.mbot/runs/maintenance.json')) // Prove that dropping the worktree marker cannot bypass the external journal.
    assert.throws(() => requireNoTurnSync(ws, env), /archive needs recovery/u)
    if (stage === 'planned') {
      const record = JSON.parse(original)
      record.reportPath = 'MEMORY.md'
      const { phase, planHash, ...plan } = record
      record.planHash = createHash('sha256').update(JSON.stringify(plan)).digest('hex')
      await writeFile(journalFile, JSON.stringify(record))
      await assert.rejects(recoverTranscriptArchive(ws, { env }), /scope changed/u)
      assert.equal(gitSync(ws, ['rev-parse', 'HEAD'], { env }).trim(), base)
      await writeFile(journalFile, original) // Restore the original test preimage; the rejected recovery wrote nothing to data.
    }
    const recovered = await recoverTranscriptArchive(ws, { env })
    assert.equal(gitSync(ws, ['rev-list', '--count', `${base}..HEAD`], { env }).trim(), '1')
    assert.equal(recovered.commit, gitSync(ws, ['rev-parse', 'HEAD'], { env }).trim())
    assert.equal(gitSync(ws, ['status', '--porcelain'], { env }).trim(), '')
  })
})

test('transcript archiving preserves domain exclusion and private Dreaming consumed/pending byte cursors', async t => {
  const { dir, ws, env, git } = await reviewFixture(t, 'archive-cursors')
  const day = '2026-10-01', base = `transcripts/${day}`
  await mkdir(join(ws, base), { recursive: true })
  const name = (id) => `20261001T000000Z-turn-${id.repeat(16)}.md`
  const names = { consumed: name('1'), pending: name('2'), domain: name('3') }
  for (const [kind, filename] of Object.entries(names)) {
    await writeFile(join(ws, base, filename), kind === 'pending' ? 'first line\nremaining line\n' : `${kind} text\n`)
    await writeFile(join(ws, base, filename.replace(/\.md$/u, '.meta.json')), JSON.stringify({
      run_id: filename.slice(0, -3), runtime: { journal_schema_version: kind === 'domain' ? 5 : 2 },
    }) + '\n')
  }
  git('add', 'transcripts'); git('commit', '-qm', 'fixture: original transcripts')
  const oldHead = git('rev-parse', 'HEAD'), path = `${base}/${names.pending}`
  const pending = { path, blob: git('rev-parse', `HEAD:${path}`), offset: 11, size: Buffer.byteLength('first line\nremaining line\n') }
  await mkdir(join(ws, 'dream-reports'), { recursive: true })
  const domainPath = `${base}/${names.domain}`
  const domainPending = { path: domainPath, blob: git('rev-parse', `HEAD:${domainPath}`), offset: 0, size: 12 }
  await writeFile(join(ws, 'dream-reports/checkpoint.meta.json'), JSON.stringify({ checkpoint: { pending: [pending, domainPending] } }) + '\n')
  git('add', 'dream-reports'); git('commit', '-qm', 'dream: fixture checkpoint')
  const unseen = name('4')
  await writeFile(join(ws, base, unseen), 'new private text\n')
  await writeFile(join(ws, base, unseen.replace(/\.md$/u, '.meta.json')), JSON.stringify({ run_id: unseen.slice(0, -3), runtime: { journal_schema_version: 2 } }))
  git('add', 'transcripts'); git('commit', '-qm', 'fixture: unconsumed transcript')
  const archive = await archiveTranscripts(ws, { beforeMonth: '2026-11', env })
  const archivedBase = 'transcripts/archive/2026-10/01'
  assert.equal(transcriptVisibility(ws, oldHead, `${base}/${names.domain}`), 'domain')
  assert.equal(transcriptVisibility(ws, archive.commit, `${archivedBase}/${names.domain}`), 'domain')
  const scratch = join(dir, 'dream-scratch'); await mkdir(scratch)
  await writeFile(join(scratch, 'prompt'), '')
  const run = () => {
    const result = selectDreamInputs(ws, git('rev-parse', 'HEAD'), 64000)
    writeFileSync(join(scratch, 'checkpoint.json'), JSON.stringify(result.checkpoint))
    writeFileSync(join(scratch, 'prompt'), result.prompt)
  }
  run()
  const checkpoint = JSON.parse(await readFile(join(scratch, 'checkpoint.json'), 'utf8'))
  assert.deepEqual(checkpoint.processed.map(item => [item.path, item.offset]), [[`${archivedBase}/${names.pending}`, 11], [`${archivedBase}/${unseen}`, 0]])
  const prompt = await readFile(join(scratch, 'prompt'), 'utf8')
  assert.match(prompt, /remaining line/u)
  assert.match(prompt, /new private text/u)
  assert.doesNotMatch(prompt, /first line|domain text|consumed text/u)
  // Changing current metadata cannot relabel a historically domain-scoped turn.
  await writeFile(join(ws, archivedBase, names.domain.replace(/\.md$/u, '.meta.json')), JSON.stringify({ run_id: names.domain.slice(0, -3), runtime: { journal_schema_version: 2 } }))
  git('add', 'transcripts'); git('commit', '-qm', 'fixture: altered archive metadata')
  assert.equal(transcriptVisibility(ws, git('rev-parse', 'HEAD'), `${archivedBase}/${names.domain}`), 'domain')
  // An archive-looking path alone is not proof of a move or of ownership.
  const forged = `${archivedBase}/${name('5')}`
  await writeFile(join(ws, forged), 'forged archive\n')
  git('add', 'transcripts'); git('commit', '-qm', 'fixture: fabricated archive')
  assert.throws(() => transcriptVisibility(ws, git('rev-parse', 'HEAD'), forged), /archive changed/u)
})

test('Node turn-engine snapshot validation, settings, raw event translation, and dangling symlink guard', async t => {
  const { ws, env } = await reviewFixture(t, 'turn-engine-unit')
  const scratch = await mkdtemp('/tmp/mbot-engine-scratch.')
  t.after(() => rm(scratch, { recursive: true, force: true }))
  const { lstat, readlink } = await import('node:fs/promises')

  // 1. saveTurnSettings / loadTurnSettings
  const validConfig = {
    MBOT_MEMORY_MAX_LINES: 120,
    MBOT_MEMORY_MAX_CHARS: 8000,
    MBOT_SOUL_MAX_CHARS: 4000,
    MBOT_WIKI_MAX_LINES: 200,
    MBOT_BOARD_MAX_LINES: 80,
    MBOT_TIMEOUT: 300,
  }
  saveTurnSettings(scratch, validConfig)
  assert.deepEqual(loadTurnSettings(scratch), validConfig)

  await writeFile(join(scratch, 'settings'), 'MBOT_TIMEOUT=0\n')
  assert.throws(() => loadTurnSettings(scratch), /invalid saved turn limit/u)
  await writeFile(join(scratch, 'settings'), 'MBOT_TIMEOUT=300\nMBOT_TIMEOUT=300\n')
  assert.throws(() => loadTurnSettings(scratch), /duplicate saved turn limit/u)
  await writeFile(join(scratch, 'settings'), 'MBOT_TIMEOUT=300\n')
  assert.throws(() => loadTurnSettings(scratch), /missing saved turn limit/u)

  // 2. eventsToRawJsonl handles JSON args, non-JSON args, multi-text tool_result, usage, and final
  const raw = eventsToRawJsonl(
    [
      { type: 'tool/call', data: { name: 'botctl', arguments: '{"action":"board_show"}' } },
      { type: 'tool/call', data: { name: 'bash', arguments: '{malformed' } },
      { type: 'tool/result', data: { message: { content: [{ type: 'text', text: 'line1' }, { type: 'image' }, { type: 'text', text: 'line2' }] } } },
      { type: 'assistant/message', data: { usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 } } },
      { type: 'plugin:mbot/compact-output', data: { usage: { inputTokens: 3, outputTokens: 1, totalTokens: 4 } } },
    ],
    { sessionId: 'sess-xyz' },
    { text: 'all done', reason: { kind: 'completed' } },
  ).trim().split('\n').map(line => JSON.parse(line))
  assert.equal(raw.length, 6)
  assert.deepEqual(raw[0], { type: 'tool_call', tool: 'botctl', input: { action: 'board_show' } })
  assert.deepEqual(raw[1], { type: 'tool_call', tool: 'bash', input: '{malformed' })
  assert.deepEqual(raw[2], { type: 'tool_result', result: 'line1\nline2' })
  assert.deepEqual(raw[3], { type: 'status', phase: 'step_end', usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 } })
  assert.deepEqual(raw[4], { type: 'status', phase: 'step_end', usage: { inputTokens: 3, outputTokens: 1, totalTokens: 4 } })
  assert.deepEqual(raw[5], { type: 'final', text: 'all done', reason: { kind: 'completed' }, sessionId: 'sess-xyz' })

  // 3. Dangling ignored symlink survives snapshotIgnoredFiles + validateSnapshotIntegrity + runGuard restore
  await writeFile(join(ws, '.mbot/lock'), '')
  await writeFile(join(ws, '.mbot/botctl.lock'), '')
  await writeFile(join(ws, '.gitignore'), '.env*\ndangling-ignored.link\n')
  execFileSync('git', ['-C', ws, 'add', '.gitignore'], { env })
  execFileSync('git', ['-C', ws, 'commit', '-qm', 'ignore dangling link'], { env })
  await symlink('/nonexistent/target/outside', join(ws, 'dangling-ignored.link'))

  const baseHead = execFileSync('git', ['-C', ws, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const baseRef = execFileSync('git', ['-C', ws, 'symbolic-ref', '-q', 'HEAD'], { encoding: 'utf8' }).trim()
  const lockInode = snapshotIgnoredFiles(ws, scratch)
  for (const name of ['ledger.json', 'header.json', 'token.json', 'settings', 'session-events.jsonl', 'violations.jsonl', 'stderr', 'grants.json', 'secrets.json']) {
    await writeFile(join(scratch, name), name.endsWith('.json') ? '{}' : '')
  }
  validateSnapshotIntegrity(scratch)

  // Tamper with the dangling ignored symlink and verify runGuard restores it as a symlink
  await rm(join(ws, 'dangling-ignored.link'))
  await writeFile(join(ws, 'dangling-ignored.link'), 'replaced with regular file\n')
  runGuard({ workspace: ws, scratch, baseHead, baseRef, lockInode, boardMaxLines: 80, mode: 'run' })
  assert.equal((await lstat(join(ws, 'dangling-ignored.link'))).isSymbolicLink(), true)
  assert.equal(await readlink(join(ws, 'dangling-ignored.link')), '/nonexistent/target/outside')

  // Unexpected symlink in scratch fails validateSnapshotIntegrity; missing required file fails too
  await symlink('/tmp/bad', join(scratch, 'bad-link'))
  assert.throws(() => validateSnapshotIntegrity(scratch), /Unsafe private snapshot link/u)
  await rm(join(scratch, 'bad-link'))
  await rm(join(scratch, 'token.json'))
  assert.throws(() => validateSnapshotIntegrity(scratch), /Incomplete or unsafe turn snapshot/u)
})

test('repository control CLI archives and runs GC without ambient Git redirection', async t => {
  const { ws, env, git } = await reviewFixture(t, 'repository-control-cli')
  const { repositoryArgs } = await import('../core/maintenance/control.js')
  assert.throws(() => repositoryArgs(['gc', '--dry-run']), /only to archive/u)
  assert.throws(() => repositoryArgs(['archive-transcripts', '--before-month', '2026-13']), /cutoff/u)
  assert.throws(() => repositoryArgs(['archive-transcripts', '--dry-run', '--dry-run']), /duplicate/u)
  const before = git('rev-parse', 'HEAD')
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, [join(root, 'bin/mbot'), '-C', ws, 'maintain', ...args], { env, encoding: 'utf8' }))
  assert.equal(cli('archive-transcripts', '--before-month', '2026-11', '--dry-run').commit, null)
  assert.equal(cli('gc').ok, true)
  assert.equal(git('rev-parse', 'HEAD'), before)
  await assert.rejects(runRepoGc(ws, { env: { ...env, MBOT_RUN_ID: 'forbidden' } }), /Managed tools/u)
  await assert.rejects(runRepoGc(ws, { env, auto: 'yes' }), /Invalid/u)
  assert.equal((await runRepoGc(ws, { auto: false, env: { ...env, GIT_DIR: '/missing', GIT_WORK_TREE: '/missing', GIT_INDEX_FILE: '/missing' } })).ok, true)
  assert.equal(git('rev-parse', 'HEAD'), before)
})

test('write proxy owns queued request and Actor snapshot bytes before caller mutation', async t => {
  const { ws } = await reviewFixture(t, 'proxy-owned-bytes')
  const proxy = new HostWriteProxy({ hostGeneration: 'owned-bytes', frameworkRoot: root })
  const snapshot = { role: 'coder', soul: 'captured Actor snapshot' }
  const lease = proxy.issueLease({ workspace: ws, runId: 'owned-turn', role: 'chief', actorSnapshot: snapshot })
  const base = { hostGeneration: proxy.hostGeneration, token: lease.token, runId: lease.runId }
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  t.after(async () => { release.resolve(); await proxy.close() })
  await withRepoLock(ws, { kind: 'data' }, async () => {
    const first = proxy.execute({ ...base, requestId: 'first', command: 'board', args: ['show'] }, { executor: async ({ lease }) => {
      entered.resolve(); await release.promise
      assert.equal(lease.actorSnapshot.soul, 'captured Actor snapshot')
      return { stdout: 'joined' }
    } })
    await entered.promise
    snapshot.soul = 'caller rewrote Actor authority'
    const args = ['add', 'accepted request title', '--owner', 'chief']
    const second = proxy.execute({ ...base, requestId: 'second', command: 'board', args })
    args[1] = 'caller changed accepted bytes'
    assert.equal(proxy.pendingRequests, 2)
    release.resolve(); await first
    const result = await second
    assert.match(await readFile(join(ws, 'BOARD.md'), 'utf8'), /accepted request title/u)
    assert.doesNotMatch(await readFile(join(ws, 'BOARD.md'), 'utf8'), /caller changed accepted bytes/u)
    assert.deepEqual(await proxy.execute({ ...base, requestId: 'second', command: 'board', args: ['add', 'accepted request title', '--owner', 'chief'] }), result)
    await assert.rejects(proxy.execute({ ...base, requestId: 'second', command: 'board', args }), error => error.code === 'IDEMPOTENCY_CONFLICT')
    await assert.rejects(proxy.execute({ ...base, requestId: 'bad-input', command: 'board', args: ['show'], input: {} }), error => error.code === 'INVALID_REQUEST')
  })
})

test('write proxy shutdown joins pending listener startup and cannot leave a late endpoint', async t => {
  const { dir } = await reviewFixture(t, 'proxy-start-close')
  const proxy = new HostWriteProxy({ hostGeneration: 'startup-close', frameworkRoot: root })
  t.after(() => proxy.close())
  const directory = join(dir, 'socket')
  const opening = proxy.listen(directory)
  const refusal = assert.rejects(opening, /closed/u)
  const closing = proxy.close()
  assert.equal(proxy.close(), closing, 'Concurrent shutdowns must share the same completion')
  await refusal; await closing
  assert.equal(proxy.closed, true); assert.equal(proxy.socketPath, null)
  await assert.rejects(lstat(join(directory, 'turn-proxy.sock')), { code: 'ENOENT' })
  await assert.rejects(proxy.listen(directory), /closed/u)
})

test('second write proxy cannot unlink an occupied live Host endpoint', async t => {
  const { ws, dir } = await reviewFixture(t, 'proxy-endpoint-owner')
  const first = new HostWriteProxy({ hostGeneration: 'first-owner', frameworkRoot: root })
  const second = new HostWriteProxy({ hostGeneration: 'second-owner', frameworkRoot: root })
  t.after(() => first.close()); t.after(() => second.close())
  const directory = join(dir, 'socket'), path = await first.listen(directory), before = await lstat(path)
  await assert.rejects(second.listen(directory), error => error.code === 'EADDRINUSE')
  const after = await lstat(path)
  assert.equal(after.ino, before.ino); assert.equal(after.dev, before.dev)
  const lease = first.issueLease({ workspace: ws, runId: 'live-endpoint', role: 'chief' })
  const response = await sendProxyRequest(path, { hostGeneration: first.hostGeneration, token: lease.token, runId: lease.runId,
    requestId: 'live-read', command: 'board', args: ['show'] })
  assert.equal(response.ok, true)
})

test('write proxy close drains an already accepted CLI mutation after disconnect', async t => {
  const { ws, dir } = await reviewFixture(t, 'proxy-cli-close')
  const proxy = new HostWriteProxy({ hostGeneration: 'cli-close', frameworkRoot: root })
  const path = await proxy.listen(join(dir, 'socket'))
  const lease = proxy.issueLease({ workspace: ws, runId: 'close-turn', role: 'chief' })
  const base = { hostGeneration: proxy.hostGeneration, token: lease.token, runId: lease.runId }
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  t.after(async () => { release.resolve(); await proxy.close() })
  await withRepoLock(ws, { kind: 'data' }, async () => {
    const first = proxy.execute({ ...base, requestId: 'held', command: 'board', args: ['show'] }, { executor: async () => {
      entered.resolve(); await release.promise; return { stdout: 'joined' }
    } })
    await entered.promise
    const sent = sendProxyRequest(path, { ...base, requestId: 'accepted-cli', command: 'board', args: ['add', 'accepted before Host close'] })
    const disconnected = assert.rejects(sent, /closed before response|ECONNRESET/u)
    await eventually(() => proxy.pendingRequests === 2)
    let ended = false
    const closing = proxy.close().then(() => { ended = true })
    await disconnected
    assert.equal(ended, false, 'Disconnect does not prove accepted writers drained')
    assert.equal((await lstat(path)).isSocket(), true, 'Endpoint ownership must remain until accepted data writes finish')
    const replacement = new HostWriteProxy({ hostGeneration: 'premature-handoff', frameworkRoot: root })
    try { await assert.rejects(replacement.listen(join(dir, 'socket')), error => error.code === 'EADDRINUSE') }
    finally { await replacement.close() }
    release.resolve(); await first; await closing
    assert.equal(proxy.pendingRequests, 0)
    assert.match(await readFile(join(ws, 'BOARD.md'), 'utf8'), /accepted before Host close/u)
  })
})

test('configuration CAS fences file bytes, ignores unrelated HEAD changes and preserves values on commit failure', async t => {
  const { dir, ws, env, git } = await reviewFixture(t, 'config-cas')
  const file = join(ws, '.mbot/config')
  const initial = await readWorkspaceConfiguration(ws, { env })
  const changed = await updateWorkspaceConfig(ws, { MBOT_TIMEOUT: 241 }, { env: { ...env, MBOT_TIMEOUT: '333' }, expectedVersion: initial.version })
  assert.equal(changed.effective.MBOT_TIMEOUT.value, 333)
  assert.equal(changed.effective.MBOT_TIMEOUT.source, 'env')
  assert.notEqual(changed.version, initial.version)
  const saved = await readFile(file, 'utf8'), head = git('rev-parse', 'HEAD')
  await assert.rejects(updateWorkspaceConfig(ws, { MBOT_TIMEOUT: 250 }, { env, expectedVersion: initial.version }), /CONFIG_CONFLICT/u)
  assert.equal(await readFile(file, 'utf8'), saved)
  assert.equal(git('rev-parse', 'HEAD'), head)
  await writeFile(join(ws, 'wiki/unrelated.md'), '# unrelated human edit\n')
  git('add', 'wiki/unrelated.md'); git('commit', '-m', 'human: unrelated')
  const noop = await updateWorkspaceConfig(ws, { MBOT_TIMEOUT: 241 }, { env, expectedVersion: changed.version })
  assert.equal(noop.changed, false)
  assert.equal(noop.version, changed.version)
  const currentHead = git('rev-parse', 'HEAD')
  const fakeBin = join(dir, 'bin')
  await mkdir(fakeBin)
  await writeFile(join(fakeBin, 'git'), '#!/bin/sh\nfor argument do [ \"$argument\" != commit ] || exit 42; done\nexec /usr/bin/git \"$@\"\n', { mode: 0o700 })
  await assert.rejects(updateWorkspaceConfig(ws, { MBOT_TIMEOUT: 251 }, { env: { ...env, PATH: `${fakeBin}:${env.PATH}` }, expectedVersion: changed.version }))
  assert.equal(await readFile(file, 'utf8'), saved)
  assert.equal(git('status', '--porcelain'), '')
  assert.equal(git('rev-parse', 'HEAD'), currentHead)
  assert.equal((await readWorkspaceConfiguration(ws, { env })).effective.MBOT_TIMEOUT.value, 241)
  await writeFile(file, saved + '# external config edit\n'); git('add', '.mbot/config'); git('commit', '-m', 'human: config comment')
  await assert.rejects(updateWorkspaceConfig(ws, { MBOT_TIMEOUT: 252 }, { env, expectedVersion: changed.version }), /CONFIG_CONFLICT/u)
  await assert.rejects(updateWorkspaceConfig(ws, { MBOT_TIMEOUT: 0 }, { env: { ...env, MBOT_TIMEOUT: '333' } }), /positive integer/u)
  assert.equal((await readWorkspaceConfiguration(ws, { env })).effective.MBOT_TIMEOUT.value, 241)
})


test('maintenance publication anchor preserves exact intent and forbids history downgrade', async t => {
  const { ws, env } = await reviewFixture(t, 'current-maintenance-anchor')
  const { writeMaintenanceJournal, readMaintenanceJournal, clearMaintenanceJournal } = await import('../core/maintenance/journal.js')
  const written = await writeMaintenanceJournal(ws, { kind: 'compact', phase: 'running', maintenanceId: 'compact-fixture',
    botId: 'fixture-bot', sessionId: 'fixture-session', baselineSeq: -1, memoryCommit: 'a'.repeat(40), knowledgeVersion: 'b'.repeat(64) }, env)
  const bytes = await readFile(written.file, 'utf8'), current = JSON.parse(bytes)
  await rm(written.file)
  assert.deepEqual((await readMaintenanceJournal(ws, env)).record, current)
  await writeFile(written.file, bytes, { mode: 0o600 })
  const stripped = { ...current }
  delete stripped.format; delete stripped.journalContract; delete stripped.journalProof
  await writeFile(written.file, JSON.stringify(stripped), { mode: 0o600 })
  await assert.rejects(readMaintenanceJournal(ws, env), /drop.*anchor/u)
  assert.equal(await readFile(written.file, 'utf8'), JSON.stringify(stripped))
  await writeFile(written.file, bytes, { mode: 0o600 })
  await clearMaintenanceJournal(ws, env)
  assert.equal(await readMaintenanceJournal(ws, env), null)
})

test('maintenance anchor authenticates complete contents and real process publication/clear windows', async t => {
  const frameworkRoot = process.env.MBOT_JOURNAL_PACKAGE_ROOT ?? root
  const { writeMaintenanceJournal, readMaintenanceJournal, clearMaintenanceJournal, maintenanceLocation } =
    await import(pathToFileURL(join(frameworkRoot, 'core/maintenance/journal.js')))
  const record = { kind: 'domain-dream', phase: 'committing', maintenanceId: 'dream-fixture', botId: 'fixture-bot',
    sessionId: 'fixture-session', directory: '/tmp/fixture-stage', stateHash: 'a'.repeat(64),
    host: { pid: process.pid, start: await processStart(), bootId: await currentBootId() } }
  async function fixture(name) {
    const { ws, env } = await reviewFixture(t, `maintenance-${name}`)
    const loc = await maintenanceLocation(ws, env)
    return { ws, env, ...loc, anchor: join(loc.bucket, 'current.contract.json') }
  }
  async function killAt(f, operation, crash, next = record) {
    const input = join(f.root, `crash-${crash}.json`)
    await writeFile(input, JSON.stringify({ workspace: f.ws, env: { MBOT_STATE_DIR: f.env.MBOT_STATE_DIR }, record: next }), { mode: 0o600 })
    const child = spawnSync(process.execPath, [join(root, 'tests/maintenance-journal-crash.mjs'), input, operation, crash, frameworkRoot], { encoding: 'utf8', timeout: 10000 })
    assert.equal(child.error, undefined)
    assert.equal(child.signal, 'SIGKILL', child.stderr)
    await assert.rejects(readFile(`/proc/${child.pid}/stat`), { code: 'ENOENT' })
    return child.pid
  }
  await t.test('rehashed phase/body and dropped proof cannot change the certified stage', async () => {
    const f = await fixture('mutations')
    const saved = (await writeMaintenanceJournal(f.ws, { ...record, phase: 'committed' }, f.env)).record
    const anchorBytes = await readFile(f.anchor, 'utf8')
    const mutations = [
      value => { value.phase = 'prepared' }, value => { value.phase = 'unknown' },
      value => { value.stateHash = 'b'.repeat(64) }, value => { value.directory += '-other' },
      value => { value.host.start += '1' }, value => { value.unrecognized = true },
      value => { delete value.updatedAt }, value => { delete value.stateHash },
      value => { delete value.journalProof }, value => { value.schemaVersion = 2 },
      value => { delete value.format; delete value.journalContract; delete value.journalProof },
    ]
    for (const mutate of mutations) {
      const changed = structuredClone(saved); mutate(changed)
      if (changed.journalProof) {
        const { journalProof, ...body } = changed
        changed.journalProof.stateHash = contextHash(body)
      }
      const bytes = JSON.stringify(changed)
      await writeFile(f.file, bytes, { mode: 0o600 })
      await assert.rejects(readMaintenanceJournal(f.ws, f.env), /anchor|proof|contract/u)
      await assert.rejects(writeMaintenanceJournal(f.ws, saved, f.env), /anchor|proof|contract/u)
      await assert.rejects(clearMaintenanceJournal(f.ws, f.env), /anchor|proof|contract/u)
      assert.equal(await readFile(f.anchor, 'utf8'), anchorBytes)
      assert.equal(await readFile(f.file, 'utf8'), bytes)
    }
  })
  await t.test('older anchor without a predecessor accepts only its exact record', async () => {
    const f = await fixture('old-anchor')
    const saved = (await writeMaintenanceJournal(f.ws, record, f.env)).record
    const anchor = JSON.parse(await readFile(f.anchor, 'utf8')); delete anchor.previousRecord
    await writeFile(f.anchor, JSON.stringify(anchor), { mode: 0o600 })
    assert.deepEqual((await readMaintenanceJournal(f.ws, f.env)).record, saved)
    const { journalProof, ...body } = saved
    const changed = { ...body, phase: 'prepared' }
    await writeFile(f.file, JSON.stringify({ ...changed, journalProof: { ...journalProof, stateHash: contextHash(changed) } }))
    await assert.rejects(readMaintenanceJournal(f.ws, f.env), /uncertified stage/u)
  })
  await t.test('initial anchor fsynced before missing current recovers its exact record', async () => {
    const f = await fixture('initial')
    const pid = await killAt(f, 'write', 'publish')
    await assert.rejects(readFile(f.file), { code: 'ENOENT' })
    const anchor = JSON.parse(await readFile(f.anchor, 'utf8'))
    assert.equal(anchor.previousRecord, null)
    assert.equal(anchor.record.ownerPid, pid)
    assert.deepEqual((await readMaintenanceJournal(f.ws, f.env)).record, anchor.record)
    await assert.rejects(writeMaintenanceJournal(f.ws, { ...record, phase: 'prepared' }, f.env), /downgraded/u)
    await clearMaintenanceJournal(f.ws, f.env)
    assert.equal(await readMaintenanceJournal(f.ws, f.env), null)
  })
  await t.test('interrupted updates return the latest anchor and finish publication before advancing again', async () => {
    const f = await fixture('update')
    const previous = (await writeMaintenanceJournal(f.ws, record, f.env)).record
    await killAt(f, 'write', 'publish', { ...record, phase: 'committed' })
    const anchor = JSON.parse(await readFile(f.anchor, 'utf8'))
    assert.deepEqual(anchor.previousRecord, previous)
    assert.deepEqual(JSON.parse(await readFile(f.file, 'utf8')), previous)
    assert.deepEqual((await readMaintenanceJournal(f.ws, f.env)).record, anchor.record)
    await assert.rejects(writeMaintenanceJournal(f.ws, { ...record, phase: 'prepared' }, f.env), /downgraded/u)
    await killAt(f, 'write', 'republish', { ...record, phase: 'settled' })
    const latest = JSON.parse(await readFile(f.anchor, 'utf8'))
    assert.deepEqual(latest.previousRecord, anchor.record)
    assert.deepEqual(JSON.parse(await readFile(f.file, 'utf8')), anchor.record)
    assert.deepEqual((await readMaintenanceJournal(f.ws, f.env)).record, latest.record)
    // A certified predecessor is exact; a rehashed modification of it is not.
    const { journalProof, ...body } = latest.previousRecord
    const changed = { ...body, stateHash: 'c'.repeat(64) }
    await writeFile(f.file, JSON.stringify({ ...changed, journalProof: { ...journalProof, stateHash: contextHash(changed) } }))
    await assert.rejects(readMaintenanceJournal(f.ws, f.env), /uncertified stage/u)
    await writeFile(f.file, JSON.stringify(latest.previousRecord))
    await clearMaintenanceJournal(f.ws, f.env)
    assert.equal(await readMaintenanceJournal(f.ws, f.env), null)
  })
  for (const crash of ['clear-current', 'clear-anchor']) {
    for (const retry of ['clear', 'write']) await t.test(`${crash} remains cleared and supports ${retry} retry`, async () => {
      const f = await fixture(`${crash}-${retry}`)
      const saved = (await writeMaintenanceJournal(f.ws, { ...record, phase: 'settled' }, f.env)).record
      await killAt(f, 'clear', crash)
      const anchor = JSON.parse(await readFile(f.anchor, 'utf8'))
      assert.equal(anchor.state, 'cleared'); assert.deepEqual(anchor.record, saved)
      assert.equal(await readMaintenanceJournal(f.ws, f.env), null)
      if (retry === 'clear') {
        await clearMaintenanceJournal(f.ws, f.env)
        await clearMaintenanceJournal(f.ws, f.env)
        await assert.rejects(readFile(f.anchor), { code: 'ENOENT' })
        await assert.rejects(readFile(f.file), { code: 'ENOENT' })
      } else {
        await killAt(f, 'write', 'new-anchor', { ...record, maintenanceId: 'dream-next', phase: 'prepared' })
        assert.equal(await readMaintenanceJournal(f.ws, f.env), null)
        const next = (await writeMaintenanceJournal(f.ws, { ...record, maintenanceId: 'dream-next', phase: 'prepared' }, f.env)).record
        assert.deepEqual((await readMaintenanceJournal(f.ws, f.env)).record, next)
        assert.equal(JSON.parse(await readFile(f.anchor, 'utf8')).previousRecord, null)
      }
    })
  }
  await t.test('clear with a lagging or missing current never revives maintenance and rejects tampering', async () => {
    const f = await fixture('clear-lagging')
    await writeMaintenanceJournal(f.ws, record, f.env)
    await killAt(f, 'write', 'publish', { ...record, phase: 'committed' })
    await killAt(f, 'clear', 'clear-current')
    const anchor = JSON.parse(await readFile(f.anchor, 'utf8'))
    assert.equal(anchor.record.phase, 'committed'); assert.equal(anchor.previousRecord.phase, 'committing')
    assert.equal(await readMaintenanceJournal(f.ws, f.env), null)
    const { journalProof, ...body } = anchor.previousRecord
    const changed = { ...body, phase: 'prepared' }
    await writeFile(f.file, JSON.stringify({ ...changed, journalProof: { ...journalProof, stateHash: contextHash(changed) } }))
    await assert.rejects(clearMaintenanceJournal(f.ws, f.env), /uncertified stage/u)
    await writeFile(f.file, JSON.stringify(anchor.previousRecord))
    await clearMaintenanceJournal(f.ws, f.env)
    await killAt(f, 'write', 'publish')
    await killAt(f, 'clear', 'clear-current')
    assert.equal(await readMaintenanceJournal(f.ws, f.env), null)
    await clearMaintenanceJournal(f.ws, f.env)
    await assert.rejects(readFile(f.anchor), { code: 'ENOENT' })
  })
})

test('headless patches enable DSH credentials store without clobbering user config and resolve .credentials.yaml', async t => {
  for (const rel of ['patches/dream.yml', 'patches/run.yml']) {
    const text = await readFile(join(root, rel), 'utf8')
    assert.match(text, /^- id: credentials\n  disabled: false$/mu, `${rel} must enable credentials`)
    assert.doesNotMatch(text, /^- id: credentials\n  disabled: false\n  config:/mu, `${rel} must not replace user credentials config`)
  }
  const dshCheck = spawnSync('which', ['dsh'], { encoding: 'utf8' })
  if (dshCheck.status !== 0) return
  const dshBin = dshCheck.stdout.trim()
  const base = await mkdtemp('/tmp/mbot-headless-creds.')
  t.after(() => rm(base, { recursive: true, force: true }))
  const dshHome = join(base, 'dsh-home'), workDir = join(base, 'work')
  await mkdir(join(dshHome, 'profiles', 'headless'), { recursive: true })
  await mkdir(workDir, { recursive: true })
  const customCredPath = join(base, 'custom-creds.yaml')
  await writeFile(join(dshHome, 'profiles', 'headless', 'cordis.patch.yml'), `- id: credentials\n  config:\n    path: ${customCredPath}\n`)
  const baseEnv = { ...process.env, DSH_HOME: dshHome, DSH_TELEMETRY_MODE: 'DISABLED' }
  delete baseEnv.DEEPSEEK_API_KEY
  for (const rel of ['patches/dream.yml', 'patches/run.yml']) {
    const dumped = spawnSync(dshBin, ['--profile', 'headless', '--patch', join(root, rel), '--dump-config'], { env: baseEnv, encoding: 'utf8' })
    assert.equal(dshCheck.status, 0)
    assert.equal(dumped.status, 0, dumped.stderr)
    assert.match(dumped.stdout, new RegExp(`- id: credentials\\n  name: '@deepseek-ai/dsh-credentials-local'\\n  disabled: false\\n  config:\\n    path: ${customCredPath.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}`, 'u'))
  }
  await rm(join(dshHome, 'profiles', 'headless', 'cordis.patch.yml'))
  const fixtureKey = 'sk-headless-cred-fixture-0123456789abcdef'
  await writeFile(join(dshHome, '.credentials.yaml'), `version: 1\nrefs:\n  DEEPSEEK_API_KEY: ${fixtureKey}\n`, { mode: 0o600 })
  await chmod(join(dshHome, '.credentials.yaml'), 0o600)
  const seenKeys = []
  const server = createServer((req, res) => {
    const apiKey = req.headers['x-api-key'] || (typeof req.headers.authorization === 'string' ? req.headers.authorization.replace(/^Bearer\s+/iu, '') : '')
    if (apiKey) seenKeys.push(apiKey)
    res.writeHead(401, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'fixture loopback auth reject' } }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const { port } = server.address()
  for (const rel of ['patches/dream.yml', 'patches/run.yml']) {
    seenKeys.length = 0
    const child = spawn(dshBin, ['--profile', 'headless', '--patch', join(root, rel), '--json', '--permission-mode', 'workspace-write', '--approval-policy', 'never', '-'], {
      cwd: workDir,
      env: { ...baseEnv, DEEPSEEK_BASE_URL: `http://127.0.0.1:${port}` },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = '', stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8') })
    child.stdin.end('credential resolution probe\n')
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`dsh timed out for ${rel}`)) }, 30000)
      child.once('error', error => { clearTimeout(timer); reject(error) })
      child.once('close', () => { clearTimeout(timer); resolve() })
    })
    assert.ok(seenKeys.includes(fixtureKey), `${rel} should resolve DEEPSEEK_API_KEY from .credentials.yaml (stdout=${stdout}, stderr=${stderr})`)
    assert.doesNotMatch(stdout + stderr, /MISSING_CREDENTIAL/u)
  }
})

test('runHeadless surfaces MISSING_CREDENTIAL, runner errors, stderr diagnostics, and redacts .credentials.yaml secrets', async t => {
  const base = await mkdtemp('/tmp/mbot-headless-diag.')
  t.after(() => rm(base, { recursive: true, force: true }))
  const ws = join(base, 'ws'), dshHome = join(base, 'dsh-home'), mockDsh = join(base, 'mock-dsh')
  await mkdir(dshHome, { recursive: true })
  const customRefSecret = 'custom-non-sk-ref-secret-99887766'
  const customRecordSecret = 'custom-record-token-value-55443322'
  const quotedRefSecret = 'quoted-"secret"-value-11223344'
  const singleRefSecret = "single-'secret'-value-66778899"
  const blockSecretLine = 'block-multiline-secret-line-445566'
  const credsYaml = [
    'version: 1',
    'refs:',
    `  DEEPSEEK_API_KEY: ${customRefSecret}`,
    `  DOUBLE_QUOTED_KEY: ${JSON.stringify(quotedRefSecret)}`,
    `  SINGLE_QUOTED_KEY: 'single-''secret''-value-66778899'`,
    '  BLOCK_KEY: |-',
    `    ${blockSecretLine}`,
    '    second-secret-line-778899',
    'records:',
    '  llm-pi-ai/fixture:',
    '    kind: grant',
    '    payload:',
    '      type: oauth',
    `      access: ${customRecordSecret}`,
    '      expires: 1786000000000',
    '  llm-pi-ai/bedrock:',
    '    kind: api-key',
    '    env:',
    '      AWS_PROFILE: prod-profile-name',
    '      AWS_SECRET_ACCESS_KEY: aws-custom-secret-key-123456',
  ].join('\n') + '\n'
  await writeFile(join(dshHome, '.credentials.yaml'), credsYaml, { mode: 0o600 })
  const extracted = extractCredentialYamlSecrets(credsYaml)
  for (const secret of [customRefSecret, customRecordSecret, quotedRefSecret, singleRefSecret, blockSecretLine, 'aws-custom-secret-key-123456']) {
    assert.ok(extracted.includes(secret), `expected ${secret} to be extracted`)
  }
  assert.ok(!extracted.includes('grant') && !extracted.includes('oauth') && !extracted.includes('prod-profile-name'))

  const env = {
    ...process.env,
    DSH_HOME: dshHome,
    XDG_CONFIG_HOME: join(base, 'config'),
    GIT_AUTHOR_NAME: 'mbot tests', GIT_AUTHOR_EMAIL: 'mbot-tests@example.invalid',
    GIT_COMMITTER_NAME: 'mbot tests', GIT_COMMITTER_EMAIL: 'mbot-tests@example.invalid',
    MBOT_DSH: mockDsh,
    MBOT_TIMEOUT: '15',
  }
  delete env.MBOT_RUN_ID; delete env.MBOT_PERMIT_TOKEN; delete env.DEEPSEEK_API_KEY
  initWorkspace(ws, { templateDir: join(root, 'templates/workspace'), env })

  const captured = captureSecrets(ws, env)
  assert.ok(captured.includes(customRefSecret))
  assert.ok(captured.includes(customRecordSecret))
  assert.equal(scrubText(`leaked ${customRefSecret} and ${customRecordSecret} keep prod-profile-name`, captured), 'leaked [REDACTED] and [REDACTED] keep prod-profile-name')
  const prevDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = dshHome
  try {
    assert.equal(await redact(`leaked ${customRefSecret} and ${customRecordSecret}`, ws), 'leaked [REDACTED] and [REDACTED]')
  } finally {
    if (prevDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevDshHome
  }

  const missingCredEvent = JSON.stringify({
    type: 'final',
    sessionId: 's-1',
    reason: {
      kind: 'error',
      error: {
        message: `llm-deepseek: no API key for provider route "deepseek-official"; leaked ${customRefSecret}`,
        code: 'MISSING_CREDENTIAL',
      },
    },
    text: '',
  })
  await writeFile(mockDsh, `#!/usr/bin/env bash
set -euo pipefail
cat >/dev/null
case "\${MOCK_CASE}" in
  missing-cred)
    printf '%s\\n' '${missingCredEvent}'
    printf 'dsh: MISSING_CREDENTIAL: leaked %s\\n' '${customRefSecret}' >&2
    exit 1
    ;;
  runner-error)
    printf '%s\\n' '{"type":"error","code":"LOAD_FAILED","message":"failed to boot credentials provider"}'
    exit 1
    ;;
  stderr-only)
    printf '%s\\n' 'credentials-local: .credentials.yaml is readable beyond its owner (mode 644); run chmod 600' >&2
    exit 1
    ;;
  missing-report)
    printf '%s\\n' '{"type":"final","sessionId":"s-2","reason":{"kind":"completed"},"text":""}'
    exit 0
    ;;
esac
`, { mode: 0o755 })

  const missingCred = await runHeadless({ cliWorkspace: ws, frameworkRoot: root, env: { ...env, MOCK_CASE: 'missing-cred' }, bot: 'dream', request: 'dream', dream: true })
  assert.equal(missingCred.exitCode, 1)
  assert.match(missingCred.stdout, /Error \(MISSING_CREDENTIAL\): llm-deepseek: no API key for provider route "deepseek-official"/u)
  assert.doesNotMatch(missingCred.stdout, new RegExp(customRefSecret, 'u'))
  assert.match(missingCred.stdout, /\[REDACTED\]/u)

  const runnerErr = await runHeadless({ cliWorkspace: ws, frameworkRoot: root, env: { ...env, MOCK_CASE: 'runner-error' }, bot: 'dream', request: 'dream', dream: true })
  assert.equal(runnerErr.exitCode, 1)
  assert.match(runnerErr.stdout, /Error \(LOAD_FAILED\): failed to boot credentials provider/u)

  const stderrOnly = await runHeadless({ cliWorkspace: ws, frameworkRoot: root, env: { ...env, MOCK_CASE: 'stderr-only' }, bot: 'dream', request: 'dream', dream: true })
  assert.equal(stderrOnly.exitCode, 1)
  assert.match(stderrOnly.stdout, /credentials-local: .*chmod 600/u)

  // Clear PAUSED triggered after 3 consecutive failures before testing guard violation surfacing.
  await rm(join(ws, '.mbot/PAUSED'), { force: true })
  await writeFile(join(ws, '.mbot/failures'), '0\n')
  const missingReport = await runHeadless({ cliWorkspace: ws, frameworkRoot: root, env: { ...env, MOCK_CASE: 'missing-report' }, bot: 'dream', request: 'dream', dream: true })
  assert.equal(missingReport.exitCode, 1)
  assert.match(missingReport.stdout, /Violations: dream-reports\/.* \(missing_dream_report\)/u)
})

test('context budget analyzer, shadow/active watermark batch folding, decision/user retention, economics and idempotency', () => {
  const longReasoning = '思考分析：'.repeat(300) + '\n决定：采用高低水位批量折叠而非每轮裁剪，原因：保护前缀 KV 缓存命中率。\n'
  const longToolOut = 'line-of-command-output-0123456789\n'.repeat(120)
  const rawEvents = []
  const surfaceEvents = []
  let seq = 0
  const pushBoth = event => {
    const stamped = { seq: seq++, ...event }
    rawEvents.push(stamped)
    surfaceEvents.push(stamped)
    return stamped
  }
  const pushRaw = event => {
    const stamped = { seq: seq++, ...event }
    rawEvents.push(stamped)
    return stamped
  }

  pushBoth({ type: 'system/message', data: { message: { role: 'system', content: [{ type: 'text', text: '# MBot role: chief\nSOUL and MEMORY cards' }] } } })
  for (let turn = 1; turn <= 5; turn++) {
    pushRaw({ type: 'turn/start', data: { turn }, timestamp: 1000 * turn })
    pushBoth({ type: 'user/message', data: { id: `u-${turn}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `User verbatim question #${turn}` }] } })
    pushBoth({
      type: 'assistant/message',
      data: {
        turn,
        message: {
          role: 'assistant',
          source: { kind: 'model' },
          content: [
            { type: 'reasoning', text: longReasoning },
            { type: 'tool-call', id: `call-${turn}`, name: 'bash', arguments: JSON.stringify({ command: `cat file-${turn}.log` }) },
          ],
        },
      },
    })
    pushBoth({
      type: 'tool/result',
      data: {
        turn,
        message: { role: 'tool', toolCallId: `call-${turn}`, isError: false, content: [{ type: 'text', text: longToolOut }] },
      },
    })
    pushBoth({
      type: 'assistant/message',
      data: {
        turn,
        message: {
          role: 'assistant',
          source: { kind: 'model' },
          content: [
            { type: 'reasoning', text: `二次思考 #${turn}` },
            { type: 'text', text: `Finished task #${turn} cleanly.\n决定：采用高低水位批量折叠而非每轮裁剪，原因：保护前缀 KV 缓存命中率。` },
          ],
        },
      },
    })
    pushRaw({ type: 'step/end', data: { turn, step: 1, usage: { inputTokens: 1000, cacheReadTokens: 9000 } } })
    pushRaw({ type: 'turn/end', data: { turn, reason: { kind: 'completed' } }, timestamp: 1000 * turn + 500 })
  }
  // Open turn 6 (no turn/end yet) must never be eligible for folding.
  pushRaw({ type: 'turn/start', data: { turn: 6 }, timestamp: 6000 })
  pushBoth({ type: 'user/message', data: { id: 'u-6', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Current open turn' }] } })

  // Shadow mode computes 5 buckets, sub-breakdown, cache hit ratio & payback economics without mutating.
  const shadow = planSurfaceBudget({
    surfaceEvents,
    rawEvents,
    currentTurn: 6,
    config: { mode: 'shadow', highTurns: 4, lowTurns: 2, highTokens: 500, lowTokens: 100, keepRecentFullTurns: 1, minSavedTokens: 10 },
    openTurns: [2], // Pin turn 2 as an open task-state item so it cannot be folded.
    dreamedBeforeSeq: rawEvents.find(e => e.type === 'turn/end' && e.data.turn === 1).seq,
  })
  assert.equal(shadow.applied, false)
  assert.equal(shadow.replacements.length, 0)
  assert.ok(shadow.plannedReplacements.length >= 2)
  assert.ok(shadow.analysis.buckets.cards > 0)
  assert.ok(shadow.analysis.buckets.recentFull > 0)
  assert.ok(shadow.analysis.breakdown.reasoning > shadow.analysis.breakdown.user)
  assert.ok(shadow.analysis.breakdown.toolResult > shadow.analysis.breakdown.user)
  assert.equal(shadow.analysis.cacheMetrics.cacheHitRatio, 0.9)
  assert.ok(shadow.economics.plannedSavedTokens > 0)
  assert.ok(shadow.economics.oneTimeReprefillTokens > 0)
  assert.ok(shadow.economics.estimatedPaybackTurns > 0)
  // Turn 2 is pinned in openTurns, turn 5 is in keepRecentFullTurns, turn 6 is open -> none of [2, 5, 6] may be folded.
  const plannedTurns = shadow.plannedReplacements.map(item => item.turn)
  assert.ok(!plannedTurns.includes(2), 'pinned openTurn must not be folded')
  assert.ok(!plannedTurns.includes(5), 'recentFull turn must not be folded')
  assert.ok(!plannedTurns.includes(6), 'open turn must not be folded')
  assert.equal(shadow.plannedReplacements[0].turn, 1)
  assert.equal(shadow.plannedReplacements[0].dreamConsumed, true)
  assert.match(shadow.plannedReplacements[0].text, /^\[MBOT FOLDED TURN #1 \| seq \d+\.\.\d+ \| raw via session_event_read\]/u)
  assert.match(shadow.plannedReplacements[0].text, /tools: bash\(cat file-1\.log\):ok\[seq \d+->\d+\]/u)
  assert.match(shadow.plannedReplacements[0].text, /decision: .*采用高低水位批量折叠.* \[seq \d+\]/u)
  assert.match(shadow.plannedReplacements[0].text, /assistant: Finished task #1 cleanly\./u)

  // Active mode produces replacements, preserves verbatim user messages, and is idempotent on replay.
  const active = planSurfaceBudget({
    surfaceEvents,
    rawEvents,
    currentTurn: 6,
    config: { mode: 'active', highTurns: 4, lowTurns: 2, highTokens: 500, lowTokens: 100, keepRecentFullTurns: 1, minSavedTokens: 10, maxPaybackTurns: 0 },
    openTurns: [2],
  })
  assert.equal(active.applied, true)
  assert.equal(active.replacements.length, shadow.plannedReplacements.length)
  // Apply replacements to a simulated surface and verify user messages remain verbatim + replay is idempotent.
  let nextSurface = [...surfaceEvents]
  let nextSeq = seq
  for (const rep of active.replacements) {
    const startIdx = nextSurface.findIndex(e => e.seq === rep.startSeq)
    const endIdx = nextSurface.findIndex(e => e.seq === rep.endSeq)
    assert.ok(startIdx >= 0 && endIdx >= startIdx)
    for (const shadowed of nextSurface.slice(startIdx, endIdx + 1)) {
      assert.notEqual(shadowed.type, 'user/message', 'verbatim user messages must never be shadowed by turn folding')
    }
    const replacementEvent = {
      seq: nextSeq++,
      type: 'user/message',
      data: { id: `fold-${rep.turn}`, role: 'user', source: rep.source, content: [{ type: 'text', text: rep.text }] },
      sourceEventSeqs: rep.sourceEventSeqs,
    }
    assert.equal(isFoldedTurnEvent(replacementEvent), true)
    nextSurface.splice(startIdx, endIdx - startIdx + 1, replacementEvent)
  }
  for (let turn = 1; turn <= 5; turn++) {
    assert.ok(nextSurface.some(e => e.type === 'user/message' && e.data.id === `u-${turn}`), `user prompt #${turn} must stay verbatim`)
  }
  // Re-running planner on already-folded surface produces zero duplicate folds for already-folded turns.
  const replay = planSurfaceBudget({
    surfaceEvents: nextSurface,
    rawEvents,
    currentTurn: 6,
    config: { mode: 'active', highTurns: 4, lowTurns: 2, highTokens: 500, lowTokens: 100, keepRecentFullTurns: 1, minSavedTokens: 10, maxPaybackTurns: 0 },
    openTurns: [2],
  })
  assert.equal(replay.replacements.length, 0, 'already-folded turns must never be folded twice')
  assert.ok(replay.analysis.buckets.folded > 0)
  assert.ok(replay.analysis.totalTokens < shadow.analysis.totalTokens)
  assert.ok(extractDecisions(surfaceEvents.filter(e => e.type === 'assistant/message')).includes('采用高低水位批量折叠'))
})

test('Issue #3 task/fold decisions share complete final-text conclusions and reject reminder/reasoning noise', async t => {
  const assistant = (seq, text, reasoning = '', calls = []) => ({ seq, type: 'assistant/message',
    data: { message: { content: [{ type: 'reasoning', text: reasoning }, { type: 'text', text }, ...calls] } } })
  const drafts = 'DECISION: Keep the unverified draft.\nWait — is the session managed? Actually, maybe use a transient unit.\nThe turn may have been aborted because...'
  const final = 'Keep the strict validator because the native seq is verified.\nDECISION: 改用已提交的 checkpoint，避免重复提交。\nDECISION: 保留原始 Session，避免丢失 Inbox。'
  const events = [assistant(80, 'DECISION: Use a transient unit.', drafts,
    [{ type: 'tool-call', id: 'c1', name: 'bash', arguments: '{}' }]), assistant(205, final, drafts)]
  const entries = extractDecisionEntries(events)
  assert.deepEqual(entries, ['改用已提交的 checkpoint，避免重复提交。 [seq 205]', '保留原始 Session，避免丢失 Inbox。 [seq 205]'])
  const state = extractTaskStateUpdate({ turn: 32, requestMessages: [
    { source: { kind: 'schedule' }, content: [{ type: 'text', text: '[SCHEDULE REMINDER BATCH]\nreminders_json: [{"title":"tick"}]' }] },
    { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'system details' }] },
  ], events, previous: { schemaVersion: 1, goal: '[SCHEDULE REMINDER BATCH] reminders_json: []', decisions: [drafts] } })
  assert.equal(state.goal, '')
  assert.deepEqual(state.decisions, entries)
  const { formatFoldedTurn } = await import('../core/conversation/surface-budget.js')
  const fold = formatFoldedTurn({ turn: 32, spanEvents: events })
  assert.ok(fold.includes(`decision: ${state.decisions.join(' | ')}`))
  assert.ok(!fold.includes('transient unit') && !fold.includes('unverified draft'))
  assert.ok(fold.includes(`assistant: ${final}`))

  const rejects = ['Implemented.', 'Maybe keep it? No.', 'Wait — keep the old parser.', 'Hmm. Use fallback.',
    'Actually, retain both.', 'DECISION: Use the parser...', 'DECISION: ' + 'long clause '.repeat(30) + '.',
    '```text\nDECISION: Use the quoted draft.\n```', '> DECISION: Keep the quoted draft.', 'DECISION: Keep the']
  for (const text of rejects) {
    const only = [assistant(3, text, drafts)]
    assert.deepEqual(extractDecisionEntries(only), [], text)
    assert.match(formatFoldedTurn({ turn: 1, spanEvents: only }), /decision: \(none recorded\)/u)
  }
  assert.deepEqual(extractDecisionEntries([assistant(7, 'Use the strict parser. ' + 'Keep '.repeat(100) + 'the long explanation.')]), ['Use the strict parser. [seq 7]'])
  assert.deepEqual(extractDecisionEntries([assistant(8, '改用严格校验器。保留原始日志。')]), ['改用严格校验器。 [seq 8]', '保留原始日志。 [seq 8]'])
  assert.deepEqual(extractDecisionEntries([assistant(9, 'Keep the strict parser because the verified evidence is authoritative.')], 30), [])
  assert.deepEqual(extractDecisionEntries([assistant(9, 'DECISION: Keep the strict parser. Updated two files.')]), ['Keep the strict parser. [seq 9]'])
  const humanState = extractTaskStateUpdate({ previous: state, turn: 33, requestMessages: [
    { source: { kind: 'user' }, content: [{ type: 'text', text: '修复 parser 并保持原 Session' }] },
    { source: { kind: 'schedule' }, content: [{ type: 'text', text: 'reminders_json: []' }] },
  ], events: [] })
  assert.equal(humanState.goal, '修复 parser 并保持原 Session')
  assert.equal(extractTaskStateUpdate({ previous: humanState, requestMessages: [], events: [] }).goal, humanState.goal)
  assert.equal(extractTaskStateUpdate({ requestText: '<system-reminder>json</system-reminder>' }).goal, '')

  const base = await mkdtemp('/tmp/mbot-task-quality.')
  t.after(() => rm(base, { recursive: true, force: true }))
  const env = { MBOT_STATE_DIR: join(base, 'state') }
  const saved = writeTaskState(base, state, [], env)
  const path = join(env.MBOT_STATE_DIR, 'working-set', workspaceKey(base), 'task-state.json')
  await writeFile(path, JSON.stringify({ ...saved, extractionVersion: 1, goal: '[SCHEDULE REMINDER] json', decisions: [drafts] }))
  const cleanRead = readTaskState(base, env)
  assert.equal(cleanRead.goal, '')
  assert.deepEqual(cleanRead.decisions, [])
  assert.deepEqual(cleanRead.touchedFiles, [])
  assert.match(await readFile(path, 'utf8'), /unverified draft/u, 'read filtering never rewrites legacy state')
})

test('Issue #3 working-set v3 tracks write-only existing files, filters non-task/stale goals, rejects status narration, and caps tail fields', async t => {
  const { isNonTaskGoal, TASK_EXTRACTION_VERSION } = await import('../core/conversation/decisions.js')
  assert.equal(TASK_EXTRACTION_VERSION, 3)

  // Non-task goal classification
  assert.equal(isNonTaskGoal('所以你升级好了吗？'), true)
  assert.equal(isNonTaskGoal('在吗？'), true)
  assert.equal(isNonTaskGoal('[NOTIFY] u 发来一条消息'), true)
  assert.equal(isNonTaskGoal('来自 u 的通知：检查一下'), true)
  assert.equal(isNonTaskGoal('修复 parser 并保持原 Session'), false)
  assert.equal(isNonTaskGoal('帮我排查一下为什么报错？'), false)
  assert.equal(isNonTaskGoal('hold audit'), false)

  // Status narration rejected as implicit decision, explicit DECISION: still allowed
  const asst = (seq, text) => ({ seq, type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } })
  for (const noise of [
    '当前 turn 37 的 goal 仍是升级检查。',
    'goal 仍是旧请求，保留不变。',
    '更新了工作卡，记录了当前状态。',
    '还有两个决定在你手里。',
    '目前状态仍停在等待确认。',
  ]) {
    assert.deepEqual(extractDecisionEntries([asst(10, noise)]), [], `should reject narration: ${noise}`)
  }
  assert.deepEqual(
    extractDecisionEntries([asst(11, '当前 turn 38 的 goal 仍是旧请求。\nDECISION: 改为只记录写入文件。')]),
    ['改为只记录写入文件。 [seq 11]'],
  )

  const ws = await mkdtemp('/tmp/mbot-ws-v3.')
  t.after(() => rm(ws, { recursive: true, force: true }))
  const env = { MBOT_STATE_DIR: join(ws, 'state') }
  await mkdir(join(ws, 'src'), { recursive: true })
  await writeFile(join(ws, 'src/kept.js'), 'export const ok = true\n')
  await writeFile(join(ws, 'src/patched.js'), 'export const p = 1\n')
  await writeFile(join(ws, 'BOARD.md'), '# BOARD\n')
  await mkdir(join(ws, 'tasks'), { recursive: true })
  await writeFile(join(ws, 'tasks/007.md'), '# 007\n')

  const call = (seq, name, args) => ({ seq, type: 'assistant/message', data: { message: { content: [
    { type: 'tool-call', id: `c-${seq}`, name, arguments: JSON.stringify(args) },
  ] } } })

  // Read-only tools must NOT pollute touchedFiles; write tools + apply_patch + mutating botctl DO.
  const s1 = extractTaskStateUpdate({
    workspace: ws,
    turn: 1,
    requestText: '重构 workingSet 卡片',
    events: [
      call(1, 'read', { file_path: 'src/kept.js' }),
      call(2, 'glob', { path: 'src' }),
      call(3, 'grep', { path: 'src' }),
      call(4, 'botctl', { action: 'board_show', task_id: '007' }),
      call(5, 'edit', { file_path: 'src/kept.js' }),
      call(6, 'write', { file_path: 'src/deleted-later.js' }),
      call(7, 'apply_patch', { patch: '*** Update File: src/patched.js\n*** Delete File: src/gone.js\n' }),
      call(8, 'botctl', { action: 'board_add' }),
      call(9, 'botctl', { action: 'task_result', task_id: '007' }),
    ],
  })
  assert.equal(s1.goal, '重构 workingSet 卡片')
  assert.equal(s1.goalTurn, 1)
  // deleted-later.js does not exist on disk, so pruned immediately when workspace is supplied
  assert.deepEqual(s1.touchedFiles, ['src/kept.js', 'src/patched.js', 'BOARD.md', 'tasks/007.md'])

  // Non-task notification and short casual ping do not overwrite valid goal; within staleness window it stays.
  const s2 = extractTaskStateUpdate({ workspace: ws, previous: s1, turn: 5, requestText: '所以你升级好了吗？', events: [] })
  assert.equal(s2.goal, '重构 workingSet 卡片')
  assert.equal(s2.goalTurn, 1)

  const s3 = extractTaskStateUpdate({ workspace: ws, previous: s2, turn: 6, requestText: '[NOTIFY] u 发来一条消息', events: [] })
  assert.equal(s3.goal, '重构 workingSet 卡片')
  assert.equal(s3.goalTurn, 1)

  // Stale goal expires after > 8 clean turns (turn 10 - goalTurn 1 = 9 > 8).
  const s4 = extractTaskStateUpdate({ workspace: ws, previous: s3, turn: 10, requestText: '', events: [] })
  assert.equal(s4.goal, '')
  assert.equal(s4.goalTurn, null)

  // Legacy v2 card drops old read-only touchedFiles on read without mutating disk.
  const saved = writeTaskState(ws, { ...s1, touchedFiles: ['src/kept.js', 'src/deleted-later.js'] }, [], env)
  const tail = formatTailWorkingContext({ workspace: ws, taskState: saved })
  assert.deepEqual(tail.taskState.touchedFiles, ['src/kept.js'])

  // Tightened caps: touchedFiles <= 8, decisions <= 6, evidence <= 6.
  const many = writeTaskState(ws, {
    goal: 'verify caps',
    goalTurn: 1,
    touchedFiles: Array.from({ length: 12 }, (_, i) => `f${i}.js`),
    decisions: Array.from({ length: 10 }, (_, i) => `DECISION ${i}. [seq ${i}]`),
    evidence: Array.from({ length: 10 }, (_, i) => `turn#${i}:seq 1..2`),
    openQuestions: Array.from({ length: 8 }, (_, i) => `q${i}`),
  }, [], env)
  assert.equal(many.touchedFiles.length, 8)
  assert.equal(many.decisions.length, 6)
  assert.equal(many.evidence.length, 6)
  assert.equal(many.openQuestions.length, 4)

  const statePath = join(env.MBOT_STATE_DIR, 'working-set', workspaceKey(await realpath(ws)), 'task-state.json')
  await writeFile(statePath, JSON.stringify({ ...many, extractionVersion: 2, touchedFiles: ['notes/read-only.md'], decisions: ['old'] }))
  const v2Read = readTaskState(ws, env)
  assert.deepEqual(v2Read.touchedFiles, [])
  assert.deepEqual(v2Read.decisions, [])
  assert.equal(v2Read.evidence.length, 6)
  assert.match(await readFile(statePath, 'utf8'), /read-only\.md/u)
})

test('Issue #3 budget reports protected floors, pairing/interleaving blockers and no-op/min-savings plans', () => {
  const rawEvents = [], surfaceEvents = []
  const append = (type, data, visible = false) => {
    const event = { seq: rawEvents.length, type, data }
    rawEvents.push(event)
    if (visible) surfaceEvents.push(event)
  }
  for (let turn = 1; turn <= 5; turn++) {
    append('turn/start', { turn })
    append('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: `request ${turn}` }] }, true)
    append('assistant/message', { turn, message: { content: [
      { type: 'reasoning', text: 'thinking '.repeat(800) },
      { type: 'tool-call', id: `call${turn}`, name: 'bash', arguments: '{}' },
    ] } }, true)
    if (turn === 3) append('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'injected user intent' }] }, true)
    if (turn !== 2) append('tool/result', { message: { toolCallId: `call${turn}`, content: [{ type: 'text', text: 'ok' }] } }, true)
    append('assistant/message', { turn, message: { content: [{ type: 'text', text: 'DECISION: Keep the verified native record.' }] } }, true)
    append('turn/end', { turn })
  }
  const config = { mode: 'active', highTokens: 500, lowTokens: 100, keepRecentFullTurns: 1, minSavedTokens: 1, maxPaybackTurns: 0 }
  const plan = planSurfaceBudget({ surfaceEvents, rawEvents, config, openTurns: [4] })
  assert.deepEqual(plan.replacements.map(item => item.turn), [1])
  assert.deepEqual(plan.analysis.protection.turns.map(item => [item.turn, item.reason]), [[2, 'toolPairing'], [3, 'interleaved'], [4, 'pinned'], [5, 'recent']])
  assert.ok(plan.analysis.protection.protectedTokens > config.lowTokens)
  assert.equal(plan.economics.floorLimited, true)
  assert.equal(plan.economics.lowWatermarkReached, false)
  assert.equal(plan.economics.remainingExcessTokens, plan.economics.projectedTokens - config.lowTokens)
  const rep = plan.replacements[0]
  const folded = { seq: rawEvents.length, type: 'user/message', sourceEventSeqs: rep.sourceEventSeqs,
    data: { source: rep.source, content: [{ type: 'text', text: rep.text }] } }
  const surface = [...surfaceEvents]
  surface.splice(rep.startIdx, rep.endIdx - rep.startIdx + 1, folded)
  const replay = planSurfaceBudget({ surfaceEvents: surface, rawEvents: [...rawEvents, folded], config, openTurns: [4] })
  assert.equal(replay.economics.status, 'no-eligible-savings')
  assert.deepEqual(replay.replacements, [], 'a protected floor must not cause repeated ineffective replacements')
  const gated = planSurfaceBudget({ surfaceEvents, rawEvents, config: { ...config, minSavedTokens: 1000000 }, openTurns: [4] })
  assert.equal(gated.economics.status, 'insufficient-savings')
  assert.deepEqual(gated.replacements, [])
  assert.equal(planSurfaceBudget({ surfaceEvents, rawEvents, config: { ...config, highTokens: 1000000 } }).economics.status, 'under-watermark')
})

test('working-set task-state, spilled tool artifacts, Dream cursor alignment, and declarative optional cards', async t => {
  const base = await mkdtemp('/tmp/mbot-budget-cards.')
  t.after(() => rm(base, { recursive: true, force: true }))
  const ws = join(base, 'ws'), stateDir = join(base, 'state')
  const env = {
    ...process.env,
    MBOT_STATE_DIR: stateDir,
    XDG_CONFIG_HOME: join(base, 'config'),
    GIT_AUTHOR_NAME: 'mbot tests', GIT_AUTHOR_EMAIL: 'mbot-tests@example.invalid',
    GIT_COMMITTER_NAME: 'mbot tests', GIT_COMMITTER_EMAIL: 'mbot-tests@example.invalid',
  }
  initWorkspace(ws, { templateDir: join(root, 'templates/workspace'), env })
  const headBefore = gitSync(ws, ['rev-parse', 'HEAD']).trim()

  // 1. Without optional cards, knowledge has the exact 4 baseline documents.
  const baseKnowledge = readKnowledgeAtScope(ws, headBefore, 'chief')
  assert.equal(baseKnowledge.documents.length, 4)
  assert.equal(readOptionalCardsAtCommit(ws, headBefore, 'chief').length, 0)

  // 2. Adding committed WORLD.md and bots/chief/EVENTS.md updates knowledge.version, sections, and lint.
  await writeFile(join(ws, 'WORLD.md'), '# 世界观\n\n这是一个受 Git 审计的协作世界。\n')
  await writeFile(join(ws, 'bots/chief/EVENTS.md'), '# 近期事件\n\n- 完成上下文预算化架构规划。\n')
  gitSync(ws, ['add', 'WORLD.md', 'bots/chief/EVENTS.md'], { env })
  gitSync(ws, ['commit', '-qm', 'human: add declarative cards'], { env })
  const headWithCards = gitSync(ws, ['rev-parse', 'HEAD']).trim()
  const cardKnowledge = readKnowledgeAtScope(ws, headWithCards, 'chief')
  assert.equal(cardKnowledge.documents.length, 6)
  assert.notEqual(cardKnowledge.version, baseKnowledge.version)
  const batchReader = createConversationKnowledgeReader(ws)
  t.after(() => batchReader.close())
  assert.deepEqual(await batchReader.readKnowledge(headWithCards, 'chief'), cardKnowledge)
  const cards = readOptionalCardsAtCommit(ws, headWithCards, 'chief')
  const sections = conversationSections({ role: 'chief', soul: 'S', protocol: 'P', memory: 'M', roleMemory: 'RM', cards })
  assert.equal(sections.length, 3, 'optional cards must preserve the 3-section prompt ABI signature')
  assert.match(sections[2].text, /<mbot-card kind="world" file="WORLD\.md">/u)
  assert.match(sections[2].text, /<mbot-card kind="events" file="bots\/chief\/EVENTS\.md">/u)
  const cfg = loadWorkspace({ cliWorkspace: ws, frameworkRoot: root, env }).config
  assert.equal(lintWorkspace(ws, cfg).ok, true)
  await writeFile(join(ws, 'WORLD.md'), `${'x'.repeat(cfg.MBOT_SOUL_MAX_CHARS + 5)}\n`)
  const oversized = lintWorkspace(ws, cfg)
  assert.equal(oversized.ok, false)
  assert.ok(oversized.errors.some(err => err.includes('WORLD.md:')))
  gitSync(ws, ['restore', '--', 'WORLD.md'])

  // 3. Working-set task-state & spilled tool artifacts live outside the Git worktree and redact secrets.
  const secret = 'non-sk-working-set-secret-99887766'
  const updated = extractTaskStateUpdate({
    turn: 3,
    requestText: `Fix parser with ${secret}`,
    outcome: 'failed',
    events: [
      { seq: 10, type: 'assistant/message', data: { message: { content: [
        { type: 'tool-call', id: 'c1', name: 'edit', arguments: JSON.stringify({ file_path: 'src/a.js' }) },
        { type: 'text', text: '决定：回退到严格校验器，原因：防止静默吞错。' },
      ] } } },
      { seq: 11, type: 'tool/result', data: { message: { toolCallId: 'c1', isError: true, content: [{ type: 'text', text: `error with ${secret}` }] } } },
    ],
  })
  const saved = writeTaskState(ws, updated, [secret], env)
  assert.deepEqual(saved.openTurns, [3])
  assert.ok(saved.touchedFiles.includes('src/a.js'))
  assert.ok(!JSON.stringify(saved).includes(secret))
  assert.deepEqual(readTaskState(ws, env), saved)
  const artifact = spillToolArtifact(ws, { runId: 'r-1', turn: 3, seq: 11, text: `raw output ${secret}`, secrets: [secret], env })
  assert.ok(artifact.startsWith(stateDir))
  assert.equal(await readFile(artifact, 'utf8'), 'raw output [REDACTED]')
  assert.equal(gitSync(ws, ['status', '--porcelain']).trim(), '', 'working-set state & artifacts must stay outside Git worktree')

  addBoardTask(ws, { title: 'Verify context budgeting', owner: 'chief', boardMaxLines: cfg.MBOT_BOARD_MAX_LINES, env })
  const tail = formatTailWorkingContext({ workspace: ws, taskState: saved })
  assert.equal(tail.activeBoard.length, 1)
  assert.equal(tail.taskState.goal, 'Fix parser with [REDACTED]')

  // 4. Dream cursor alignment reads Git-verified dream: commit & excludes checkpoint.pending transcripts.
  await mkdir(join(ws, 'transcripts/2026-12-08'), { recursive: true })
  await mkdir(join(ws, 'dream-reports'), { recursive: true })
  await writeFile(join(ws, 'transcripts/2026-12-08/r1.md'), '# turn 1\n')
  await writeFile(join(ws, 'transcripts/2026-12-08/r1.meta.json'), JSON.stringify({ run_id: 'r1', runtime: { session_id: 'sess-dream', turn: 1 } }))
  await writeFile(join(ws, 'transcripts/2026-12-08/r2.md'), '# turn 2 pending\n')
  await writeFile(join(ws, 'transcripts/2026-12-08/r2.meta.json'), JSON.stringify({ run_id: 'r2', runtime: { session_id: 'sess-dream', turn: 2 } }))
  gitSync(ws, ['add', 'transcripts'], { env })
  gitSync(ws, ['commit', '-qm', 'run(chief): turns 1 and 2'], { env })
  const r2Blob = gitSync(ws, ['rev-parse', 'HEAD:transcripts/2026-12-08/r2.md']).trim()
  await writeFile(join(ws, 'dream-reports/20261208T120000Z-dream-0001.md'), '# Dream report\n')
  await writeFile(join(ws, 'dream-reports/20261208T120000Z-dream-0001.meta.json'), JSON.stringify({
    success: true,
    started_at: '2026-12-08T12:00:00Z',
    checkpoint: {
      processed: [{ path: 'transcripts/2026-12-08/r1.md', offset: 0, bytes: 9 }],
      pending: [{ path: 'transcripts/2026-12-08/r2.md', blob: r2Blob, offset: 0, size: 17 }],
    },
  }))
  gitSync(ws, ['add', 'dream-reports'], { env })
  gitSync(ws, ['commit', '-qm', 'dream: 20261208T120000Z-dream-0001 partial'], { env })
  const consumedTurns = readDreamConsumedTurns(ws, 'sess-dream')
  assert.deepEqual([...consumedTurns], [1], 'pending transcript turn 2 must NOT be treated as Dream-consumed')
  // Native DSH events use `time` (not `timestamp`).
  const consumedSeq = readDreamConsumedBeforeSeq(ws, [
    { seq: 5, type: 'turn/end', data: { turn: 1 }, time: '2026-12-08T11:00:00Z' },
    { seq: 12, type: 'turn/end', data: { turn: 2 }, time: '2026-12-08T11:30:00Z' },
  ], 'sess-dream')
  assert.equal(consumedSeq, 5)
})

test('context budget fixes: assistant/message usage, keepRecentFullTurns=0, reasoning exclusion from decisions/compaction, and 500-turn high-age rollup', () => {
  // 1. Real SDK assistant/message.data.usage (with zero step/end events) + keepRecentFullTurns: 0 never throws.
  const raw = [
    { seq: 0, type: 'system/message', data: { message: { role: 'system', content: [{ type: 'text', text: 'cards' }] } } },
    { seq: 1, type: 'turn/start', data: { turn: 1 }, time: '2026-12-09T00:00:00Z' },
    { seq: 2, type: 'user/message', data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'implement feature A' }] } },
    {
      seq: 3,
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 1,
        usage: { inputTokens: 800, cacheReadTokens: 9000, cacheWriteTokens: 200, outputTokens: 150 },
        message: {
          role: 'assistant',
          source: { kind: 'model' },
          content: [
            { type: 'reasoning', text: '分析：' + '详细思考'.repeat(200) + '\n决定：选择方案 A 而非方案 B，原因：零写放大。\n' },
            { type: 'text', text: 'Implemented.' },
          ],
        },
      },
    },
    { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } }, time: '2026-12-09T00:00:05Z' },
  ]
  const surface = [raw[0], raw[2], raw[3]]
  const planZero = planSurfaceBudget({
    surfaceEvents: surface,
    rawEvents: raw,
    currentTurn: 2,
    config: { mode: 'active', keepRecentFullTurns: 0, highTurns: 1, lowTurns: 0, highTokens: 50, lowTokens: 20, minSavedTokens: 1 },
  })
  assert.equal(planZero.analysis.cacheMetrics.recentCacheReadTokens, 9000)
  assert.equal(planZero.analysis.cacheMetrics.recentCacheWriteTokens, 200)
  assert.equal(planZero.analysis.cacheMetrics.recentInputTokens, 800)
  assert.equal(planZero.analysis.cacheMetrics.cacheHitRatio, 0.9)
  assert.equal(planZero.applied, true)
  assert.equal(planZero.replacements.length, 1)
  assert.match(planZero.replacements[0].text, /decision: \(none recorded\)/u)

  // 2. Subsequent compaction expands raw text without reintroducing reasoning as decisions.
  const foldedEvent = {
    seq: 5,
    type: 'user/message',
    data: { id: 'fold-1', role: 'user', source: planZero.replacements[0].source, content: [{ type: 'text', text: planZero.replacements[0].text }] },
    sourceEventSeqs: planZero.replacements[0].sourceEventSeqs,
  }
  const fullEvents = [...raw, foldedEvent]
  const extracted = summarySources(fullEvents, [raw[2].seq, foldedEvent.seq], new Map(), 'k'.repeat(64))
  assert.ok(extracted.sources.some(s => s.text === 'Implemented.' && s.sourceEventSeqs[0] === 3))
  assert.ok(!extracted.sources.some(s => s.text.includes('选择方案 A 而非方案 B')),
    'compaction must not promote reasoning-only decisions into model reports')

  // 3. 500 already-folded turns (~160k+ tokens) trigger Stage 2 high-age rollup and reduce below lowTokens.
  const hugeRaw = [{ seq: 0, type: 'system/message', data: { message: { role: 'system', content: [{ type: 'text', text: 'cards' }] } } }]
  const hugeSurface = [hugeRaw[0]]
  let s = 1
  const foldedBody = 'decision: 采用固定方案处理批任务 ' + 'detail-payload-'.repeat(70)
  for (let t = 1; t <= 500; t++) {
    hugeRaw.push({ seq: s++, type: 'turn/start', data: { turn: t }, time: `2026-12-09T00:00:00Z` })
    const u = { seq: s++, type: 'user/message', data: { id: `u-${t}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `User turn #${t}` }] } }
    const origA = { seq: s++, type: 'assistant/message', data: { turn: t, step: 1, message: { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: `Done #${t}` }] } } }
    const f = {
      seq: s++,
      type: 'user/message',
      data: {
        id: `fold-${t}`,
        role: 'user',
        source: { kind: 'runtime-context', form: 'mbot-folded-turn', version: 1, turn: t, seqRange: [origA.seq, origA.seq] },
        content: [{ type: 'text', text: `[MBOT FOLDED TURN #${t} | seq ${origA.seq}..${origA.seq}]\ntools: bash(cmd-${t}):ok[seq ${origA.seq}]\n${foldedBody}\nassistant: Done #${t}` }],
      },
      sourceEventSeqs: [origA.seq],
    }
    hugeRaw.push(u, origA, f, { seq: s++, type: 'turn/end', data: { turn: t, reason: { kind: 'completed' } }, time: `2026-12-09T00:00:05Z` })
    hugeSurface.push(u, f)
  }
  const dreamTurns = new Set(Array.from({ length: 200 }, (_, i) => i + 1))
  const rollupPlan = planSurfaceBudget({
    surfaceEvents: hugeSurface,
    rawEvents: hugeRaw,
    currentTurn: 501,
    dreamConsumedTurns: dreamTurns,
    config: { mode: 'active', highTokens: 120000, lowTokens: 80000, highTurns: 36, lowTurns: 20, keepRecentFullTurns: 2, minSavedTokens: 4000, maxPaybackTurns: 0 },
  })
  assert.ok(rollupPlan.analysis.totalTokens > 120000, `expected >120k tokens, got ${rollupPlan.analysis.totalTokens}`)
  assert.equal(rollupPlan.applied, true, '500 folded turns over highTokens must trigger Stage 2 rollup')
  assert.ok(rollupPlan.replacements.length >= 1)
  assert.equal(rollupPlan.replacements[0].source.form, 'mbot-dream-folded', 'Dream-consumed high-age turns roll up first')
  assert.ok(rollupPlan.economics.projectedTokens <= 80000, `projected tokens ${rollupPlan.economics.projectedTokens} should drop <= lowTokens 80000`)
  // Apply rollup replacements and verify replay is idempotent (no secondary rollup when below highTokens).
  let rolledSurface = [...hugeSurface]
  let rSeq = s
  for (let i = rollupPlan.replacements.length - 1; i >= 0; i--) {
    const rep = rollupPlan.replacements[i]
    const ev = {
      seq: rSeq++,
      type: 'user/message',
      data: { id: `rollup-${i}`, role: 'user', source: rep.source, content: [{ type: 'text', text: rep.text }] },
      sourceEventSeqs: rep.sourceEventSeqs,
    }
    assert.equal(isRollupEvent(ev), true)
    rolledSurface.splice(rep.startIdx, rep.endIdx - rep.startIdx + 1, ev)
  }
  const afterRollup = planSurfaceBudget({
    surfaceEvents: rolledSurface,
    rawEvents: hugeRaw,
    currentTurn: 501,
    dreamConsumedTurns: dreamTurns,
    config: { mode: 'active', highTokens: 120000, lowTokens: 80000, highTurns: 36, lowTurns: 20, keepRecentFullTurns: 2, minSavedTokens: 4000, maxPaybackTurns: 0 },
  })
  assert.ok(afterRollup.analysis.totalTokens <= 80000)
  assert.equal(afterRollup.replacements.length, 0)
})

test('context budget repeated rollups bound 200 growing turns and preserve ranges, decisions, native attribution and compact ancestry', () => {
  const rawEvents = [], assistants = new Map(), users = new Map()
  let surfaceEvents = [], repeatedRollups = 0
  const config = { mode: 'active', highTokens: 1200, lowTokens: 800, highTurns: 36, lowTurns: 2, keepRecentFullTurns: 0, minSavedTokens: 1, minBatchTokens: 0, maxPaybackTurns: 0 }
  const append = (type, data, opts = {}) => {
    const event = { seq: rawEvents.length, type, data, time: '2026-12-09T00:00:00Z', ...opts }
    rawEvents.push(event)
    return event
  }
  for (let turn = 1; turn <= 200; turn++) {
    append('turn/start', { turn })
    const user = append('user/message', { id: `u-${turn}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `Question ${turn}` }] }, { surfaceOp: 'append' })
    const assistant = append('assistant/message', { turn, message: { role: 'assistant', content: [
      { type: 'reasoning', text: `Decision: Decision ${turn}: ${'evidence '.repeat(25)}` },
      { type: 'text', text: `DECISION: Decision ${turn}: Keep verified evidence.\n${'output '.repeat(100)}` },
    ] } }, { surfaceOp: 'append' })
    assistants.set(turn, assistant)
    users.set(turn, user)
    append('turn/end', { turn, reason: { kind: 'completed' } })
    // Seed the same thin nodes produced by stage 1; stage 2 must repeatedly
    // include its own previous replacements as more completed turns arrive.
    const folded = append('user/message', { role: 'user', source: { kind: 'runtime-context', form: 'mbot-folded-turn', turn, seqRange: [assistant.seq, assistant.seq] }, content: [{ type: 'text', text:
      `decision: Decision ${turn}: ${'evidence '.repeat(25)} [seq ${assistant.seq}] | Wait — legacy-process guess\ntools: bash(command-${turn}):ok\nassistant: ${'output '.repeat(100)}`,
    }] }, { surfaceOp: { op: 'replace', startSeq: assistant.seq, endSeq: assistant.seq }, sourceEventSeqs: [assistant.seq] })
    surfaceEvents.push(user, folded)
    const plan = planSurfaceBudget({ surfaceEvents, rawEvents, currentTurn: turn + 1, config })
    for (const rep of plan.replacements) {
      const start = surfaceEvents.findIndex(e => e.seq === rep.startSeq)
      const end = surfaceEvents.findIndex(e => e.seq === rep.endSeq)
      const shadowed = surfaceEvents.slice(start, end + 1)
      assert.deepEqual(rep.sourceEventSeqs, shadowed.map(e => e.seq), 'native provenance includes every replaced surface node')
      if (shadowed.some(isRollupEvent)) {
        repeatedRollups++
        assert.match(rep.text, /decisions: Decision 1:/u, 'plural decisions from the oldest rollup survive repeated merging')
      }
      assert.ok(!rep.text.includes('legacy-process'), 'new rollups regenerate decisions from raw final replies')
      const replacement = append('user/message', { role: 'user', source: rep.source, content: [{ type: 'text', text: rep.text }] }, {
        surfaceOp: { op: 'replace', startSeq: rep.startSeq, endSeq: rep.endSeq }, sourceEventSeqs: rep.sourceEventSeqs,
      })
      surfaceEvents.splice(start, end - start + 1, replacement)
    }
    assert.ok(analyzeSurfaceBudget({ surfaceEvents, rawEvents, config }).totalTokens < config.highTokens, `surface must remain bounded after turn ${turn}`)
  }
  assert.ok(repeatedRollups > 32, 'exercise a provenance chain beyond the compact summary depth limit')
  assert.equal(surfaceEvents.filter(isRollupEvent).length, 1)
  assert.ok(surfaceEvents.some(e => e.seq === users.get(199).seq))
  assert.ok(surfaceEvents.some(e => e.seq === users.get(200).seq))
  assert.deepEqual(foldSurface(rawEvents).nodes, surfaceEvents.map(e => e.seq), 'official native replay validates repeated surface replacements')
  const rollup = surfaceEvents.find(isRollupEvent)
  const lastTurn = rollup.data.source.turns[1]
  assert.deepEqual(rollup.data.source.turns, [1, lastTurn])
  assert.deepEqual(rollup.data.source.seqRange, [users.get(1).seq, assistants.get(lastTurn).seq])
  assert.match(rollup.data.content[0].text, new RegExp(`TURNS #1\\.\\.#${lastTurn} \\(${lastTurn} turns, pending Dream\\)`))
  const expanded = summarySources(rawEvents, [rollup.seq], new Map(), 'knowledge-v1')
  for (let turn = 1; turn <= lastTurn; turn++) {
    assert.ok(expanded.sources.some(item => item.sourceEventSeqs.includes(users.get(turn).seq)), `user ${turn} remains recoverable`)
    assert.ok(expanded.sources.some(item => item.sourceEventSeqs.includes(assistants.get(turn).seq) && item.text.includes(`Decision ${turn}:`)), `final-text decision ${turn} remains attributable`)
  }
  assert.ok(expanded.refs.filter(ref => isRollupEvent(rawEvents[ref.seq])).length > 32, 'all intermediate rollups remain hashed audit references')
  assert.throws(() => summarySources(rawEvents.map(e => e.seq === rollup.seq ? { ...e, sourceEventSeqs: [e.seq] } : e), [rollup.seq], new Map(), 'knowledge-v1'), /ancestry/u)
  assert.throws(() => summarySources(rawEvents.filter(e => e.seq !== assistants.get(1).seq), [rollup.seq], new Map(), 'knowledge-v1'), /missing/u)
  // A pin/recent window inside a represented range protects the whole rollup.
  assert.ok(!analyzeSurfaceBudget({ surfaceEvents, rawEvents, config, openTurns: [2] }).rollupEligible.some(item => item.turn === 1))
  assert.ok(!analyzeSurfaceBudget({ surfaceEvents, rawEvents, config: { ...config, keepRecentFullTurns: 199 } }).rollupEligible.some(item => item.turn === 1))
  // A context node interleaved with a thin Q&A must never be swallowed.
  const blocked = [...surfaceEvents]
  blocked.splice(blocked.findIndex(e => e.seq === users.get(200).seq) + 1, 0, {
    seq: rawEvents.length, type: 'user/message', data: { source: { kind: 'runtime-context', form: 'snapshot' }, content: [{ type: 'text', text: 'unrelated context' }] },
  })
  assert.ok(!analyzeSurfaceBudget({ surfaceEvents: blocked, rawEvents, config }).rollupEligible.some(item => item.turn === 200))
})

test('context budget exact non-contiguous Dream set overrides legacy prefix for raw turns and repeated rollups', () => {
  const rawEvents = []
  for (let turn = 1; turn <= 3; turn++) {
    rawEvents.push({ seq: rawEvents.length, type: 'turn/start', data: { turn } })
    rawEvents.push({ seq: rawEvents.length, type: 'assistant/message', data: { turn, message: { content: [{ type: 'text', text: 'Decision: use strict validation. '.repeat(50) }] } } })
    rawEvents.push({ seq: rawEvents.length, type: 'turn/end', data: { turn } })
  }
  const surfaceEvents = rawEvents.filter(e => e.type === 'assistant/message')
  const config = { mode: 'active', keepRecentFullTurns: 0, highTokens: 100, lowTokens: 50, minSavedTokens: 1 }
  const input = { surfaceEvents, rawEvents, config, dreamConsumedTurns: new Set([2]) }
  const executor = planSurfaceBudget(input)
  const probe = planSurfaceBudget({ ...input, dreamedBeforeSeq: 8 })
  assert.deepEqual(probe.plannedReplacements, executor.plannedReplacements)
  assert.deepEqual(analyzeSurfaceBudget({ ...input, dreamedBeforeSeq: 8 }).eligible.map(e => [e.turn, e.dreamConsumed]), [[1, false], [2, true], [3, false]])
  assert.ok(analyzeSurfaceBudget({ ...input, dreamConsumedTurns: new Set(), dreamedBeforeSeq: 8 }).eligible.every(e => !e.dreamConsumed), 'empty exact set cannot fall back to a prefix')
  assert.ok(analyzeSurfaceBudget({ surfaceEvents, rawEvents, config, dreamedBeforeSeq: 8 }).eligible.every(e => e.dreamConsumed), 'legacy callers retain cutoff compatibility')
  const folded = surfaceEvents.map(e => ({ seq: 10 + e.seq, type: 'user/message', sourceEventSeqs: [e.seq], data: {
    source: { kind: 'runtime-context', form: 'mbot-folded-turn', turn: e.data.turn, seqRange: [e.seq, e.seq] }, content: [{ type: 'text', text: 'decision: strict validation' }],
  } }))
  assert.deepEqual(analyzeSurfaceBudget({ ...input, surfaceEvents: folded, dreamedBeforeSeq: 8 }).rollupEligible.map(e => [e.turn, e.dreamConsumed]), [[1, false], [2, true], [3, false]])
  const rollup = { ...folded[0], sourceEventSeqs: folded.slice(0, 2).map(e => e.seq), data: { ...folded[0].data,
    source: { kind: 'runtime-context', form: 'mbot-overflow-rollup', turns: [1, 2], seqRange: [1, 4] },
  } }
  assert.equal(analyzeSurfaceBudget({ ...input, surfaceEvents: [rollup, folded[2]], dreamedBeforeSeq: 8 }).rollupEligible[0].dreamConsumed, false, 'a partially consumed rollup remains pending Dream')
})

test('compaction proof verification preserves unstamped v1 reasoning proofs while rejecting v2 downgrade', () => {
  const knowledgeVersion = 'a'.repeat(64)
  const raw = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'choose strategy' }] } },
    { seq: 2, type: 'assistant/message', data: { turn: 1, step: 1, message: { role: 'assistant', source: { kind: 'model' }, content: [
      { type: 'reasoning', text: 'DECISION: 选择方案 A 而非方案 B，避免重试风暴。' },
      { type: 'text', text: 'Done.' },
    ] } } },
    { seq: 3, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    { seq: 4, type: 'user/message', data: { role: 'user', source: { kind: 'runtime-context', form: 'mbot-folded-turn', version: 1, turn: 1, seqRange: [2, 2] }, content: [{ type: 'text', text: '[MBOT FOLDED TURN #1 | seq 2..2]' }] }, sourceEventSeqs: [2] },
    { seq: 5, type: 'compaction/start', data: { turn: null, compactionId: 'cmp-1' } },
  ]
  const buildProof = ({ foldSourceVersion, legacyFoldDecisions }) => {
    const data = summarySources(raw, [1, 4], new Map(), knowledgeVersion, undefined, undefined, { legacyFoldDecisions })
    const input = {
      schemaVersion: 1,
      mode: 'accepted',
      botId: 'bot-1',
      sessionId: 'sess-1',
      turn: null,
      maintenance: true,
      knowledgeVersion,
      compactionId: 'cmp-1',
      nativeStartSeq: 5,
      throughSeq: 5,
      sourceSpan: [1, 4],
      sourceRefs: data.refs,
      reusedSummaries: data.reused,
      redactions: [],
      options: { provider: 'mock', model: 'mock' },
      ...(foldSourceVersion === undefined ? {} : { foldSourceVersion }),
    }
    input.requestHash = contextHash(summaryRequest(input, JSON.stringify(data.sources)))
    return { proof: { schemaVersion: 1, input }, data }
  }

  // Unstamped historical proof built under frozen v1 reasoning-inclusion rule verifies cleanly.
  const legacyV1 = buildProof({ foldSourceVersion: undefined, legacyFoldDecisions: true })
  assert.ok(legacyV1.data.sources.some(s => s.text.includes('选择方案 A')))
  assert.doesNotThrow(() => verifyCompactionSources(legacyV1.proof, raw, new Map()))

  // Stamped v2 proof excludes reasoning and verifies cleanly.
  const currentV2 = buildProof({ foldSourceVersion: COMPACTION_FOLD_SOURCE_VERSION, legacyFoldDecisions: false })
  assert.ok(!currentV2.data.sources.some(s => s.text.includes('选择方案 A')))
  assert.doesNotThrow(() => verifyCompactionSources(currentV2.proof, raw, new Map()))

  // Stamped v2 proof MUST NOT downgrade to v1 reasoning derivation.
  const downgradedV2 = buildProof({ foldSourceVersion: COMPACTION_FOLD_SOURCE_VERSION, legacyFoldDecisions: true })
  assert.throws(() => verifyCompactionSources(downgradedV2.proof, raw, new Map()), /auxiliary request changed/u)

  // Unsupported foldSourceVersion is rejected.
  const unknownVersion = buildProof({ foldSourceVersion: 99, legacyFoldDecisions: false })
  assert.throws(() => verifyCompactionSources(unknownVersion.proof, raw, new Map()), /Unsupported compaction fold source version/u)
})

test('task-state pins only non-completed turns or unresolved trailing tool errors', () => {
  // 1. Mid-turn tool error followed by a successful recovery tool call in a completed turn does NOT pin.
  const recovered = extractTaskStateUpdate({
    previous: { schemaVersion: 1, openTurns: [1], lastError: 'old error [seq 1]' },
    turn: 2,
    requestText: 'Debug and fix build',
    outcome: 'completed',
    events: [
      { seq: 10, type: 'tool/result', data: { message: { toolCallId: 'c1', isError: true, content: [{ type: 'text', text: 'first command failed' }] } } },
      { seq: 12, type: 'tool/result', data: { message: { toolCallId: 'c2', isError: false, content: [{ type: 'text', text: 'tests passed' }] } } },
    ],
  })
  assert.deepEqual(recovered.openTurns, [])
  assert.equal(recovered.lastError, null)

  // 2. Trailing unresolved tool error still pins even when turn outcome is completed.
  const trailingErr = extractTaskStateUpdate({
    previous: null,
    turn: 3,
    requestText: 'Run migration',
    outcome: 'completed',
    events: [
      { seq: 20, type: 'tool/result', data: { message: { toolCallId: 'c3', isError: false, content: [{ type: 'text', text: 'ok' }] } } },
      { seq: 22, type: 'tool/result', data: { message: { toolCallId: 'c4', isError: true, content: [{ type: 'text', text: 'still failing' }] } } },
    ],
  })
  assert.deepEqual(trailingErr.openTurns, [3])
  assert.match(trailingErr.lastError, /still failing \[seq 22\]/u)

  // 3. Non-completed turn pins even without tool errors.
  const failedTurn = extractTaskStateUpdate({
    previous: null,
    turn: 4,
    requestText: 'Interrupted task',
    outcome: 'failed',
    events: [],
  })
  assert.deepEqual(failedTurn.openTurns, [4])
})

test('context budget splits step-boundary interleaved turns into atomic sub-spans, preserves notices verbatim and rolls up cleanly', () => {
  const rawEvents = [], surfaceEvents = []
  const append = (type, data, opts = {}, visible = false) => {
    const event = { seq: rawEvents.length, type, data, time: '2026-12-10T00:00:00Z', ...opts }
    rawEvents.push(event)
    if (visible) surfaceEvents.push(event)
    return event
  }
  append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'cards' }] } }, { surfaceOp: 'append' }, true)
  // Turn 1: two self-contained assistant+tool runs separated by a mid-turn [SCHEDULE CHANGE] user message.
  append('turn/start', { turn: 1 })
  const u1 = append('user/message', { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Investigate pipeline' }] }, { surfaceOp: 'append' }, true)
  append('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [
    { type: 'reasoning', text: 'step1 reasoning '.repeat(300) },
    { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"command":"ls"}' },
  ] } }, { surfaceOp: 'append' }, true)
  append('tool/result', { message: { toolCallId: 'c1', content: [{ type: 'text', text: 'dir-listing '.repeat(200) }] } }, { surfaceOp: 'append' }, true)
  const midNotice = append('user/message', { id: 'sched-notice', role: 'user', source: { kind: 'schedule' }, content: [{ type: 'text', text: '[SCHEDULE CHANGE] task updated' }] }, { surfaceOp: 'append' }, true)
  append('assistant/message', { turn: 1, step: 2, message: { role: 'assistant', content: [
    { type: 'reasoning', text: 'step2 reasoning '.repeat(300) },
    { type: 'tool-call', id: 'c2', name: 'bash', arguments: '{"command":"cat a.log"}' },
  ] } }, { surfaceOp: 'append' }, true)
  append('tool/result', { message: { toolCallId: 'c2', content: [{ type: 'text', text: 'log-body '.repeat(200) }] } }, { surfaceOp: 'append' }, true)
  const a1Final = append('assistant/message', { turn: 1, step: 3, message: { role: 'assistant', content: [
    { type: 'text', text: 'DECISION: 改用分段折叠并保留中途通知。' },
  ] } }, { surfaceOp: 'append' }, true)
  append('turn/end', { turn: 1, reason: { kind: 'completed' } })

  // Turn 2: a user message splits tool-call from its tool/result -> must remain protected as 'interleaved'.
  append('turn/start', { turn: 2 })
  append('user/message', { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Broken split' }] }, { surfaceOp: 'append' }, true)
  append('assistant/message', { turn: 2, step: 1, message: { role: 'assistant', content: [
    { type: 'tool-call', id: 'c3', name: 'bash', arguments: '{}' },
  ] } }, { surfaceOp: 'append' }, true)
  append('user/message', { id: 'mid-split', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'interrupt' }] }, { surfaceOp: 'append' }, true)
  append('tool/result', { message: { toolCallId: 'c3', content: [{ type: 'text', text: 'ok' }] } }, { surfaceOp: 'append' }, true)
  append('turn/end', { turn: 2, reason: { kind: 'completed' } })

  // Turn 3: recent full turn.
  append('turn/start', { turn: 3 })
  append('user/message', { id: 'u3', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Latest turn' }] }, { surfaceOp: 'append' }, true)
  append('assistant/message', { turn: 3, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'OK.' }] } }, { surfaceOp: 'append' }, true)
  append('turn/end', { turn: 3, reason: { kind: 'completed' } })

  const cfg = { mode: 'active', highTokens: 500, lowTokens: 100, keepRecentFullTurns: 1, minSavedTokens: 10, maxPaybackTurns: 0 }
  const plan = planSurfaceBudget({ surfaceEvents, rawEvents, currentTurn: 4, config: cfg })
  assert.equal(plan.applied, true)
  assert.equal(plan.replacements.length, 2, 'Turn 1 must split into 2 part replacements around the mid-turn notice')
  assert.deepEqual(plan.replacements.map(r => [r.turn, r.source.part, r.source.parts]), [[1, 1, 2], [1, 2, 2]])
  assert.equal(plan.economics.plannedTurnCount, 1)
  assert.match(plan.replacements[0].text, /part 1\/2/u)
  assert.ok(!plan.replacements[0].text.includes('decision:'), 'earlier parts must not duplicate turn decision')
  assert.match(plan.replacements[1].text, /part 2\/2/u)
  assert.match(plan.replacements[1].text, new RegExp(`decision: 改用分段折叠并保留中途通知。 \\[seq ${a1Final.seq}\\]`, 'u'))
  assert.equal(plan.analysis.protection.reasons.interleaved.turns, 1)
  assert.equal(plan.analysis.protection.reasons.recent.turns, 1)

  // Apply replacements and verify mid-turn notice stays verbatim + foldSurface matches + replay is idempotent.
  const nextSurface = [...surfaceEvents]
  for (let i = plan.replacements.length - 1; i >= 0; i--) {
    const rep = plan.replacements[i]
    const ev = append('user/message', { role: 'user', source: rep.source, content: [{ type: 'text', text: rep.text }] }, {
      surfaceOp: { op: 'replace', startSeq: rep.startSeq, endSeq: rep.endSeq }, sourceEventSeqs: rep.sourceEventSeqs,
    })
    nextSurface.splice(rep.startIdx, rep.endIdx - rep.startIdx + 1, ev)
  }
  assert.ok(nextSurface.some(e => e.seq === u1.seq), 'original user message preserved')
  assert.ok(nextSurface.some(e => e.seq === midNotice.seq), 'mid-turn schedule notice preserved verbatim')
  assert.deepEqual(foldSurface(rawEvents).nodes, nextSurface.map(e => e.seq), 'official foldSurface validates split replacements')
  const replay = planSurfaceBudget({ surfaceEvents: nextSurface, rawEvents, currentTurn: 4, config: cfg })
  assert.equal(replay.replacements.length, 0, 'split-folded turn is idempotent on replay')
  assert.ok(analyzeSurfaceBudget({ surfaceEvents: nextSurface, rawEvents, currentTurn: 4, config: cfg }).rollupEligible.some(item => item.turn === 1),
    'split-folded turn remains eligible for Stage 2 rollup')
})

test('context budget enforces floor-aware batch hysteresis and default maxPaybackTurns gate', () => {
  const rawEvents = [], surfaceEvents = []
  const append = (type, data, visible = false) => {
    const event = { seq: rawEvents.length, type, data }
    rawEvents.push(event)
    if (visible) surfaceEvents.push(event)
  }
  // Turn 1: huge pinned/protected floor (~4000 tokens).
  append('turn/start', { turn: 1 })
  append('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'pinned floor' }] }, true)
  append('assistant/message', { turn: 1, step: 1, message: { content: [{ type: 'reasoning', text: 'floor '.repeat(2400) }, { type: 'text', text: 'Pinned.' }] } }, true)
  append('turn/end', { turn: 1 })
  // Turn 2: small foldable turn (~250 tokens).
  append('turn/start', { turn: 2 })
  append('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'small turn' }] }, true)
  append('assistant/message', { turn: 2, step: 1, message: { content: [{ type: 'reasoning', text: 'small '.repeat(140) }, { type: 'text', text: 'Small.' }] } }, true)
  append('turn/end', { turn: 2 })
  // Turn 3: recent full turn.
  append('turn/start', { turn: 3 })
  append('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'latest' }] }, true)
  append('assistant/message', { turn: 3, step: 1, message: { content: [{ type: 'text', text: 'Latest.' }] } }, true)
  append('turn/end', { turn: 3 })

  // Floor (~4000) > lowTokens (500); highTokens - lowTokens = 500 > saved (~200) -> batch-pending.
  const batchPending = planSurfaceBudget({
    surfaceEvents, rawEvents, currentTurn: 4, openTurns: [1],
    config: { mode: 'active', highTokens: 1000, lowTokens: 500, keepRecentFullTurns: 1, minSavedTokens: 10, maxPaybackTurns: 0 },
  })
  assert.equal(batchPending.economics.floorLimited, true)
  assert.equal(batchPending.economics.meetsBatch, false)
  assert.equal(batchPending.economics.status, 'batch-pending')
  assert.equal(batchPending.applied, false)
  assert.deepEqual(batchPending.replacements, [])

  // Lowering minBatchTokens allows batching, but default maxPaybackTurns (8) blocks poor cache payback.
  const paybackBlocked = planSurfaceBudget({
    surfaceEvents, rawEvents, currentTurn: 4, openTurns: [1],
    config: { mode: 'active', highTokens: 1000, lowTokens: 500, keepRecentFullTurns: 1, minSavedTokens: 10, minBatchTokens: 50 },
  })
  assert.equal(paybackBlocked.economics.maxPaybackTurns, 8)
  assert.equal(paybackBlocked.economics.meetsBatch, true)
  assert.equal(paybackBlocked.economics.paybackOk, false)
  assert.equal(paybackBlocked.economics.status, 'payback-exceeded')
  assert.equal(paybackBlocked.applied, false)
  assert.deepEqual(paybackBlocked.replacements, [])

  // Explicit maxPaybackTurns: 0 disables the payback gate and applies the batch.
  const bypassed = planSurfaceBudget({
    surfaceEvents, rawEvents, currentTurn: 4, openTurns: [1],
    config: { mode: 'active', highTokens: 1000, lowTokens: 500, keepRecentFullTurns: 1, minSavedTokens: 10, minBatchTokens: 50, maxPaybackTurns: 0 },
  })
  assert.equal(bypassed.economics.paybackOk, true)
  assert.equal(bypassed.economics.status, 'planned')
  assert.equal(bypassed.applied, true)
  assert.deepEqual(bypassed.replacements.map(r => r.turn), [2])
})

test('Issue #6 headless sandbox config validation, opt-in mode forwarding, and explicit SANDBOX_UNAVAILABLE degradation reporting', async t => {
  // 1. Safe default and strict validation.
  assert.equal(workspaceDefaults.MBOT_HEADLESS_SANDBOX, 'workspace-write')
  assert.equal(resolveWorkspaceConfig({}).MBOT_HEADLESS_SANDBOX.value, 'workspace-write')
  assert.equal(resolveWorkspaceConfig({ MBOT_HEADLESS_SANDBOX: 'read-only' }).MBOT_HEADLESS_SANDBOX.value, 'read-only')
  assert.equal(resolveWorkspaceConfig({ MBOT_HEADLESS_SANDBOX: 'danger-full-access' }).MBOT_HEADLESS_SANDBOX.value, 'danger-full-access')
  assert.equal(resolveWorkspaceConfig({ MBOT_HEADLESS_SANDBOX: 'workspace-write' }, { MBOT_HEADLESS_SANDBOX: 'danger-full-access' }).MBOT_HEADLESS_SANDBOX.source, 'env')
  assert.throws(() => resolveWorkspaceConfig({ MBOT_HEADLESS_SANDBOX: 'unconfined' }), /MBOT_HEADLESS_SANDBOX must be one of/u)

  // 2. Sandbox degradation detector catches both DSH prose and SANDBOX_UNAVAILABLE code.
  assert.deepEqual(detectSandboxDegradation([
    { type: 'tool_result', error: 'Error: sandbox mode "workspace-write" is requested but no sandbox backend is usable on this host; refusing to run the command unconfined.' },
    { type: 'tool_result', result: 'ok' },
  ]), { degraded: true, calls: 1 })
  assert.deepEqual(detectSandboxDegradation([{ type: 'error', code: 'SANDBOX_UNAVAILABLE', message: 'missing bwrap' }]), { degraded: true, calls: 1 })
  assert.deepEqual(detectSandboxDegradation([{ type: 'tool_result', result: 'ok' }]), { degraded: false, calls: 0 })

  // 3. End-to-end headless dream & run with fake DSH capturing --permission-mode and simulating sandbox degradation.
  const base = await mkdtemp('/tmp/mbot-issue6-sandbox.')
  t.after(() => rm(base, { recursive: true, force: true }))
  const ws = join(base, 'ws'), fakeDsh = join(base, 'fake-dsh'), argsLog = join(base, 'dsh-args.txt')
  await writeFile(fakeDsh, [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    `printf '%s\\n' "$*" > ${JSON.stringify(argsLog)}`,
    'cat >/dev/null',
    'if [[ "${FAKE_DEGRADED:-0}" == "1" ]]; then',
    '  if [[ "$MBOT_MODE" == "dream" ]]; then',
    '    mkdir -p "$MBOT_WS/dream-reports"',
    '    cat <<\'REPORT\' > "$MBOT_WS/dream-reports/${MBOT_RUN_ID}.md"',
    '## 新增',
    '- 无',
    '## 修改',
    '- 无',
    '## 删除',
    '- 无',
    '## 丢弃的候选',
    '- 无',
    '## 待裁决',
    '- 无',
    'REPORT',
    '  fi',
    '  cat <<\'EVENTS\'',
    '{"type":"tool_call","tool":"bash","input":{"command":"wc -l MEMORY.md"}}',
    '{"type":"tool_result","tool":"bash","isError":true,"error":"Error: sandbox mode \\"workspace-write\\" is requested but no sandbox backend is usable on this host; refusing to run the command unconfined."}',
    '{"type":"final","reason":{"kind":"completed"},"text":"Completed with file tools."}',
    'EVENTS',
    'else',
    '  cat <<\'EVENTS\'',
    '{"type":"final","reason":{"kind":"completed"},"text":"Completed cleanly."}',
    'EVENTS',
    'fi',
  ].join('\n'), { mode: 0o755 })
  const env = {
    ...process.env,
    XDG_CONFIG_HOME: join(base, 'config'),
    MBOT_DSH: fakeDsh,
    MBOT_TIMEOUT: '15',
    GIT_AUTHOR_NAME: 'mbot tests', GIT_AUTHOR_EMAIL: 'mbot-tests@example.invalid',
    GIT_COMMITTER_NAME: 'mbot tests', GIT_COMMITTER_EMAIL: 'mbot-tests@example.invalid',
  }
  delete env.MBOT_HEADLESS_SANDBOX
  initWorkspace(ws, { templateDir: join(root, 'templates/workspace'), env })

  // Default mode: workspace-write, degraded dream still commits cleanly AND surfaces explicit host warnings.
  const dreamRes = await runHeadless({ cliWorkspace: ws, frameworkRoot: root, env: { ...env, FAKE_DEGRADED: '1' }, dream: true })
  assert.equal(dreamRes.exitCode, 0)
  assert.match(await readFile(argsLog, 'utf8'), /--permission-mode workspace-write/u)
  assert.match(dreamRes.stdout, /Warning: sandbox backend unavailable \(mode=workspace-write\); bash tool degraded \(1 blocked call\(s\)\)/u)
  const dreamRecordMatch = /record=([^\n]+)/u.exec(dreamRes.stdout)
  assert.ok(dreamRecordMatch)
  const dreamReport = await readFile(dreamRecordMatch[1], 'utf8')
  assert.match(dreamReport, /Warning: headless sandbox backend unavailable \(mode=workspace-write\)/u)
  const dreamMeta = JSON.parse(await readFile(dreamRecordMatch[1].replace(/\.md$/u, '.meta.json'), 'utf8'))
  assert.equal(dreamMeta.sandbox_mode, 'workspace-write')
  assert.equal(dreamMeta.sandbox_degraded, true)
  assert.equal(dreamMeta.sandbox_degraded_calls, 1)

  // Explicit opt-in MBOT_HEADLESS_SANDBOX=danger-full-access forwards cleanly without degradation warning.
  const optInRes = await runHeadless({
    cliWorkspace: ws, frameworkRoot: root,
    env: { ...env, MBOT_HEADLESS_SANDBOX: 'danger-full-access', FAKE_DEGRADED: '0' },
    bot: 'chief', request: 'check status',
  })
  assert.equal(optInRes.exitCode, 0)
  assert.match(await readFile(argsLog, 'utf8'), /--permission-mode danger-full-access/u)
  assert.ok(!optInRes.stdout.includes('Warning: sandbox backend unavailable'))
  const runRecordMatch = /record=([^\n]+)/u.exec(optInRes.stdout)
  const runMeta = JSON.parse(await readFile(runRecordMatch[1].replace(/\.md$/u, '.meta.json'), 'utf8'))
  assert.equal(runMeta.sandbox_mode, 'danger-full-access')
  assert.equal(runMeta.sandbox_degraded, undefined)
})

test('Issue #4 first-class insight candidates, Dream reference context, and tail working-set retrieval', async t => {
  const base = await mkdtemp('/tmp/mbot-issue4-insights.')
  t.after(() => rm(base, { recursive: true, force: true }))
  const ws = join(base, 'ws')
  const env = {
    ...process.env,
    XDG_CONFIG_HOME: join(base, 'config'),
    MBOT_STATE_DIR: join(base, 'state'),
    GIT_AUTHOR_NAME: 'mbot tests', GIT_AUTHOR_EMAIL: 'mbot-tests@example.invalid',
    GIT_COMMITTER_NAME: 'mbot tests', GIT_COMMITTER_EMAIL: 'mbot-tests@example.invalid',
  }
  initWorkspace(ws, { templateDir: join(root, 'templates/workspace'), env })

  // 1. Strict validation: insight requires all four fields (before/evidence/after/salience 1-5).
  assert.throws(() => parseRememberArgs(['--kind', 'insight', '--before', 'A', '--evidence', 'E', '--after', 'B']), /requires --before, --evidence, --after, and --salience/u)
  assert.throws(() => parseRememberArgs(['--kind', 'insight', '--before', 'A', '--evidence', 'E', '--after', 'B', '--salience', '6']), /1 and 5/u)
  assert.throws(() => parseRememberArgs(['fact text', '--before', 'A']), /require --kind insight/u)
  assert.throws(() => parseRememberArgs(['fact text', '--kind', 'insight', '--before', 'A', '--evidence', 'E', '--after', 'B', '--salience', '4']), /instead of positional fact/u)
  assert.throws(() => toolCommand({ action: 'remember', kind: 'insight', before: 'A', evidence: 'E', after: 'B', salience: 0 }), /1 and 5/u)
  assert.throws(() => toolCommand({ action: 'remember', text: 'x', before: 'A' }), /require kind=insight/u)
  // Isolated domain toolCommand remains strictly action+text only.
  const validDomainScope = {
    botId: 'bot-00000000-0000-0000-0000-000000000001',
    conversationId: 'conversation-00000000-0000-0000-0000-000000000001',
    conversationKey: `domain:${'a'.repeat(64)}`,
    sessionId: 'session-00000000-0000-0000-0000-000000000001',
    visibility: 'group',
    accessHash: 'b'.repeat(64),
  }
  assert.throws(() => domainToolCommand(
    { action: 'remember', kind: 'insight', before: 'A', evidence: 'E', after: 'B', salience: 4 },
    { conversation: validDomainScope, role: 'chief', candidateVersion: 1, documents: [] },
    'call-1',
  ), /outside the published conversation view/u)

  // 2. Valid insight candidate appends structured line via both toolCommand -> executeBotctlInProcess and direct API.
  const cmd = toolCommand({
    action: 'remember',
    kind: 'insight',
    before: 'Thought compaction only replayed assistant text',
    evidence: 'dsh-llm-deepseek replay trace [seq 80]',
    after: 'Reasoning blocks are replayed as thinking and take 51.7% of surface',
    salience: 5,
    topic: 'context-budget',
    as: 'chief',
  })
  const execRes = await executeBotctlInProcess({ workspace: ws, args: cmd.argv, env })
  assert.equal(execRes.exitCode, 0, execRes.stderr)
  const inboxFile = /Remembered in (inbox\/[^\s]+)/u.exec(execRes.stdout)?.[1]
  assert.ok(inboxFile)
  const inboxText = await readFile(join(ws, inboxFile), 'utf8')
  assert.match(inboxText, /^- \[insight\|salience=5\|topic=context-budget\] before: Thought compaction only replayed assistant text \| evidence: dsh-llm-deepseek replay trace \[seq 80\] \| after: Reasoning blocks are replayed as thinking and take 51\.7% of surface \[by: chief;/mu)

  // Without wiki/insights.md, formatTailWorkingContext stays unchanged and prepareDream does not mention wiki/insights.md context.
  assert.equal(formatTailWorkingContext({ workspace: ws }), null)
  const headNoInsights = gitSync(ws, ['rev-parse', 'HEAD']).trim()
  const cfg = loadWorkspace({ cliWorkspace: ws, frameworkRoot: root, env }).config
  const prepBefore = prepareDream(ws, root, headNoInsights, 'run-no-ins', cfg)
  assert.ok(!prepBefore.prompt.includes('以下是当前参考数据：wiki/insights.md'))

  // 3. Committed wiki/insights.md is linted, included in Dream reference context, and retrieved into tail workingSet.
  const insightsDoc = [
    '# Model-Revision Insights',
    '',
    '## context-budget',
    '- [salience=5] before: 认为卡片占大头 | evidence: 实测 reasoning 51.7% [seq 80] | after: 优先折叠旧 reasoning 和工具 IO [source: inbox/2026-12-09.md; added: 2026-12-09; last_used: 2026-12-12]',
    '- [salience=2] before: 旧的微调猜测 | evidence: 单次观测 | after: 待复核的低显著性条目 [source: inbox/2026-01-01.md; added: 2026-01-01; last_used: 2026-01-01]',
    '',
    '## headless-sandbox',
    '- [salience=4] before: 以为 headless 一定有 bash 沙箱 | evidence: kernel 4.9 无 bwrap/Landlock | after: 无后端时 bash 会静默降级，需检测 SANDBOX_UNAVAILABLE [source: inbox/2026-12-09.md; added: 2026-12-09; last_used: 2026-12-11]',
    '',
    '## worker-leases',
    '- [salience=4] before: 以为 Worker 复用父历史 | evidence: docs/native-workers.md | after: fresh Worker 不继承父历史，靠任务单交接 [source: inbox/2026-12-08.md; added: 2026-12-08; last_used: 2026-12-08]',
    '',
    '## stale-topic',
    '- [salience=3] before: 旧假设 | evidence: 历史记录 | after: 已衰减旧结论 [source: inbox/2025-06-01.md; added: 2025-06-01; last_used: 2025-06-01]',
    '',
  ].join('\n')
  await writeFile(join(ws, 'wiki/insights.md'), insightsDoc)
  gitSync(ws, ['add', 'wiki/insights.md'], { env })
  gitSync(ws, ['commit', '-qm', 'dream: promote insights'], { env })
  assert.equal(lintWorkspace(ws, cfg).ok, true)

  const headWithInsights = gitSync(ws, ['rev-parse', 'HEAD']).trim()
  const prepAfter = prepareDream(ws, root, headWithInsights, 'run-with-ins', cfg)
  assert.ok(prepAfter.prompt.includes('以下是当前参考数据：wiki/insights.md'))

  const parsed = parseInsightsMarkdown(insightsDoc)
  assert.equal(parsed.length, 5)
  assert.equal(readInsights(ws).length, 5)

  // Query matching "sandbox / 沙箱" ranks headless-sandbox first and caps at 3.
  const sandboxHits = selectRelevantInsights(parsed, { query: '排查 headless 沙箱 bash 报错', maxItems: 3, now: new Date('2026-12-12T00:00:00Z') })
  assert.equal(sandboxHits.length, 3)
  assert.equal(sandboxHits[0].topic, 'headless-sandbox')
  assert.match(sandboxHits[0].after, /SANDBOX_UNAVAILABLE/u)
  assert.ok(!sandboxHits.some(item => item.topic === 'stale-topic'), 'stale low-salience insight decays out of top-3')

  // Query matching "reasoning 折叠" ranks context-budget first in formatTailWorkingContext.
  const tail = formatTailWorkingContext({ workspace: ws, query: '优化旧 reasoning 折叠预算' })
  assert.ok(tail?.relevantInsights?.length > 0)
  assert.equal(tail.relevantInsights[0].topic, 'context-budget')
  assert.match(tail.relevantInsights[0].evidence, /seq 80/u)
})

test('Issue #4 8-scenario insight recall evaluation and isolated domain visibility boundary', async t => {
  const { readDomainView } = await import('../core/conversation/profile.js')
  const base = await mkdtemp('/tmp/mbot-insight-eval.')
  t.after(() => rm(base, { recursive: true, force: true }))
  const controlWs = join(base, 'control')
  const treatWs = join(base, 'treatment')
  const env = {
    ...process.env,
    MBOT_STATE_DIR: join(base, 'state'),
    XDG_CONFIG_HOME: join(base, 'config'),
    GIT_AUTHOR_NAME: 'mbot tests', GIT_AUTHOR_EMAIL: 'mbot-tests@example.invalid',
    GIT_COMMITTER_NAME: 'mbot tests', GIT_COMMITTER_EMAIL: 'mbot-tests@example.invalid',
  }
  initWorkspace(controlWs, { templateDir: join(root, 'templates/workspace'), env })
  initWorkspace(treatWs, { templateDir: join(root, 'templates/workspace'), env })
  const headControl = gitSync(controlWs, ['rev-parse', 'HEAD']).trim()
  const baseTreatHead = gitSync(treatWs, ['rev-parse', 'HEAD']).trim()
  const knowledgeBefore = readKnowledgeAtScope(treatWs, baseTreatHead, 'chief')
  const sectionsBefore = conversationSections({ role: 'chief', soul: 'S', protocol: 'P', memory: 'M', roleMemory: 'RM' })

  const corpus = [
    '# Model-Revision Insights',
    '',
    '## context-budget',
    '- [salience=5] before: 以为仅assistant文本占surface | evidence: 实测 reasoning 占 51.7% [seq 80] | after: 优先剥离旧 reasoning 并保留最终结论 [source: inbox/2026-12-08.md; added: 2026-12-08; last_used: 2026-12-12]',
    '',
    '## headless-sandbox',
    '- [salience=4] before: 以为headless总有bwrap沙箱 | evidence: kernel 4.9 无 Landlock | after: 需检测 SANDBOX_UNAVAILABLE 并显式上报降级 [source: inbox/2026-12-09.md; added: 2026-12-09; last_used: 2026-12-12]',
    '',
    '## worker-leases',
    '- [salience=4] before: 以为Worker继承父Session历史 | evidence: native-workers.md | after: fresh Worker 不继承父历史，通过任务单与证据交接 [source: inbox/2026-12-08.md; added: 2026-12-08; last_used: 2026-12-12]',
    '',
    '## compaction-retire',
    '- [salience=5] before: 在turn边界直接写compact-checkpoint退役摘要 | evidence: DSH v4冷重载 SessionFormatError | after: 必须使用 runtime-context form mbot-summary-retired [source: inbox/2026-12-12.md; added: 2026-12-12; last_used: 2026-12-12]',
    '',
    '## workspace-membership',
    '- [salience=4] before: workspace.sessionIds缺主Session直接create替代 | evidence: main-session.md | after: 先 statNativeSession 诊断，健康时用 ensureWorkspaceMembership 幂等补挂 [source: inbox/2026-12-12.md; added: 2026-12-12; last_used: 2026-12-12]',
    '',
    '## reply-outbox',
    '- [salience=4] before: 只看原生confirmed就认为reply可投递 | evidence: outbox.md | after: 每次 enqueue/deliver/ack 重验原生+Git+journal，失败报 MBOT_REPLY_UNVERIFIED [source: inbox/2026-12-11.md; added: 2026-12-11; last_used: 2026-12-12]',
    '',
    '## stale-low-salience',
    '- [salience=2] before: 旧的无关假设 | evidence: 2024单次记录 | after: 应衰减且不被无关查询置顶 [source: inbox/2024-01-01.md; added: 2024-01-01; last_used: 2024-01-01]',
    '',
  ].join('\n')
  await writeFile(join(treatWs, 'wiki/insights.md'), corpus)
  // Private wiki/insights.md must NOT be selectable by an isolated domain VIEW.json,
  // whereas an explicitly curated memory/shared/insights.md IS allowed when listed.
  const scope = {
    botId: 'bot-00000000-0000-4000-8000-000000000001',
    conversationId: 'conversation-00000000-0000-4000-8000-000000000002',
    conversationKey: 'domain:' + 'a'.repeat(64),
    sessionId: 'session-00000000-0000-4000-8000-000000000003',
    visibility: 'group',
    accessHash: 'b'.repeat(64),
  }
  const convDir = join(treatWs, 'memory/conversations', scope.conversationId)
  const sharedDir = join(treatWs, 'memory/shared')
  await mkdir(convDir, { recursive: true })
  await mkdir(sharedDir, { recursive: true })
  await writeFile(join(sharedDir, 'AGENTS.md'), '# Shared Protocol\n')
  await writeFile(join(sharedDir, 'chief.md'), '# Shared Chief\n')
  await writeFile(join(sharedDir, 'insights.md'), '# Shared Curated Notes\nOnly explicitly published notes.\n')
  const privateViewPolicy = {
    schemaVersion: 1,
    botId: scope.botId,
    conversationId: scope.conversationId,
    conversationKey: scope.conversationKey,
    role: 'chief',
    protocol: 'memory/shared/AGENTS.md',
    soul: 'memory/shared/chief.md',
    memory: [],
    references: ['wiki/insights.md'],
  }
  await writeFile(join(convDir, 'VIEW.json'), JSON.stringify(privateViewPolicy))
  gitSync(treatWs, ['add', 'wiki/insights.md', 'memory'], { env })
  gitSync(treatWs, ['commit', '-qm', 'test: add private and shared insight fixtures'], { env })
  const leakHead = gitSync(treatWs, ['rev-parse', 'HEAD']).trim()

  // Scenario 7a: isolated domain VIEW.json strictly rejects owner-private wiki/insights.md.
  assert.throws(() => readDomainView(treatWs, leakHead, scope, 'chief'), /allowed|shared|memory/iu)

  // Scenario 7b: explicitly published memory/shared/insights.md succeeds without exposing private insights.
  await writeFile(join(convDir, 'VIEW.json'), JSON.stringify({ ...privateViewPolicy, references: ['memory/shared/insights.md'] }))
  gitSync(treatWs, ['add', 'memory/conversations'], { env })
  gitSync(treatWs, ['commit', '-qm', 'test: allow curated shared insight ref'], { env })
  const headTreat = gitSync(treatWs, ['rev-parse', 'HEAD']).trim()
  const domainView = readDomainView(treatWs, headTreat, scope, 'chief')
  assert.equal(domainView.documents.some(doc => doc.path === 'memory/shared/insights.md'), true)
  assert.equal(domainView.documents.some(doc => doc.path === 'wiki/insights.md'), false)

  // Scenarios 1–6: control vs treatment recall check on 6 real engineering tasks.
  const cases = [
    ['context-budget', '分析 reasoning 重放导致的 surface 膨胀', /reasoning/iu],
    ['headless-sandbox', '排查 headless bash 沙箱降级报错', /SANDBOX_UNAVAILABLE/u],
    ['worker-leases', '确认 fresh Worker 是否继承父历史', /不继承父历史/u],
    ['compaction-retire', '修复冷重载 SessionFormatError 摘要退役问题', /mbot-summary-retired/u],
    ['workspace-membership', '修复 workspace.sessionIds 暂缺主 Session', /ensureWorkspaceMembership/u],
    ['reply-outbox', '检查 replyOutbox 投递前证明核验', /MBOT_REPLY_UNVERIFIED/u],
  ]
  for (const [topic, query, needle] of cases) {
    assert.equal(formatTailWorkingContext({ workspace: controlWs, query }), null, `control must have no insights for ${topic}`)
    const treated = formatTailWorkingContext({ workspace: treatWs, query, maxInsights: 3 })
    assert.ok(treated?.relevantInsights?.length, `treatment must recall insights for ${topic}`)
    assert.equal(treated.relevantInsights[0].topic, topic, `top-1 topic mismatch for query: ${query}`)
    assert.match(treated.relevantInsights[0].after, needle, `expected corrective criterion for ${topic}`)
  }

  // Scenario 8: unrelated query excludes stale low-salience insight, and static prefix stays byte-identical.
  const unrelated = formatTailWorkingContext({ workspace: treatWs, query: '周末天气与食谱建议', maxInsights: 3 })
  assert.ok(!unrelated.relevantInsights.some(item => item.topic === 'stale-low-salience'))
  assert.equal(readKnowledgeAtScope(treatWs, headTreat, 'chief').version, knowledgeBefore.version)
  assert.deepEqual(
    conversationSections({ role: 'chief', soul: 'S', protocol: 'P', memory: 'M', roleMemory: 'RM' }),
    sectionsBefore,
  )
  assert.equal(readKnowledgeAtScope(controlWs, headControl, 'chief').documents.length, 4)
})

test('Issue #5 peer envelope enforces hop limits, TTL expiry, allowlist, rate limit, secret redaction, and untrusted framing', async () => {
  const {
    PeerRateLimiter,
    advancePeerHop,
    authorizePeerRoute,
    createPeerEnvelope,
    formatPeerEnvelopeText,
    parsePeerEnvelopeText,
    validatePeerEnvelope,
  } = await import('../core/conversation/peer.js')
  const botA = 'bot-00000000-0000-4000-8000-00000000000a'
  const botB = 'bot-00000000-0000-4000-8000-00000000000b'
  const botC = 'bot-00000000-0000-4000-8000-00000000000c'
  const t0 = new Date('2026-12-20T12:00:00.000Z')
  const secret = 'non-sk-peer-secret-value-445566'

  assert.throws(
    () => createPeerEnvelope({ fromBotId: botA, toBotId: botA, requestId: 'self-1', text: 'loop', now: t0 }),
    error => error.code === 'MBOT_PEER_SELF_MESSAGE',
  )
  const env0 = createPeerEnvelope({
    fromBotId: botA,
    toBotId: botB,
    requestId: 'req-1',
    text: `check status with ${secret}`,
    maxHops: 2,
    ttlMs: 10_000,
    now: t0,
    secrets: [secret],
  })
  assert.equal(env0.text, 'check status with [REDACTED]')
  assert.equal(env0.correlationId, 'req-1')
  assert.equal(env0.causationId, null)
  assert.equal(env0.hop, 0)
  const framed = formatPeerEnvelopeText(env0)
  assert.match(framed, /^<mbot-peer-envelope schemaVersion="1">\n/u)
  assert.deepEqual(parsePeerEnvelopeText(framed, { now: t0, checkExpiry: true }), env0)

  // Expiry & tamper checks
  assert.throws(() => validatePeerEnvelope(env0, { now: new Date(t0.getTime() + 10_001), checkExpiry: true }), error => error.code === 'MBOT_PEER_EXPIRED')
  assert.throws(() => validatePeerEnvelope({ ...env0, extra: 1 }), /missing or unknown fields/u)

  // Hop progression clamps TTL to remaining parent TTL and refuses hop overflow.
  const t1 = new Date(t0.getTime() + 3_000)
  const env1 = advancePeerHop(env0, { fromBotId: botB, toBotId: botA, requestId: 'req-2', text: 'reply 1', kind: 'reply', ttlMs: 60_000, now: t1 })
  assert.equal(env1.hop, 1)
  assert.equal(env1.correlationId, 'req-1')
  assert.equal(env1.causationId, 'req-1')
  assert.equal(env1.ttlMs, 7_000)
  assert.equal(env1.expiresAt, env0.expiresAt)
  assert.throws(
    () => advancePeerHop(env0, { fromBotId: botC, toBotId: botA, requestId: 'spoof', text: 'nope', now: t1 }),
    error => error.code === 'MBOT_PEER_UNAUTHORIZED',
  )
  const env2 = advancePeerHop(env1, { fromBotId: botA, toBotId: botB, requestId: 'req-3', text: 'hop 2', kind: 'notice', now: t1 })
  assert.equal(env2.hop, 2)
  assert.throws(
    () => advancePeerHop(env2, { fromBotId: botB, toBotId: botA, requestId: 'req-4', text: 'hop 3', now: t1 }),
    error => error.code === 'MBOT_PEER_HOP_LIMIT',
  )

  // Allowlist, kind policy, and rate limit
  const limiter = new PeerRateLimiter({ maxRequests: 2, windowMs: 60_000 })
  assert.equal(authorizePeerRoute({ toBotId: botB, allowedPeers: [botA], allowedKinds: ['request', 'notice'] }, env0, { now: t0, rateLimiter: limiter }).authorized, true)
  assert.equal(authorizePeerRoute({ toBotId: botB, allowedPeers: [botA], allowedKinds: ['request', 'notice'] }, env2, { now: t1, rateLimiter: limiter }).authorized, true)
  assert.throws(
    () => authorizePeerRoute({ toBotId: botB, allowedPeers: [botA] }, env0, { now: t1, rateLimiter: limiter }),
    error => error.code === 'MBOT_PEER_RATE_LIMITED',
  )
  assert.throws(
    () => authorizePeerRoute({ toBotId: botB, allowedPeers: [botC] }, env0, { now: t0 }),
    error => error.code === 'MBOT_PEER_UNAUTHORIZED',
  )
  assert.throws(
    () => authorizePeerRoute({ toBotId: botB, allowedPeers: [botA], allowedKinds: ['notice'] }, env0, { now: t0 }),
    error => error.code === 'MBOT_PEER_KIND_DENIED',
  )
})

test('Issue #7 retired summaries use runtime-context form mbot-summary-retired, pass DSH v4 format restore, expand on next compaction, and retain legacy compatibility', () => {
  const k1 = '1'.repeat(64)
  const k2 = '2'.repeat(64)
  const compactionId = '767679da-0000-4000-8000-000000000001'
  const summaryEnvelope = 'MBot conversation summary (reference data; current persona and memory apply).\n' + JSON.stringify({
    schemaVersion: 1,
    visibility: 'owner-private',
    botId: 'bot-00000000-0000-4000-8000-000000000001',
    sessionId: 'session-00000000-0000-4000-8000-000000000001',
    knowledgeVersion: k1,
    items: [{ text: 'Old fact under k1.', sourceEventSeqs: [1], sourceKinds: ['user-input'] }],
  })
  const header = {
    version: 4,
    id: 'session-00000000-0000-4000-8000-000000000001',
    createdAt: 1700000000000,
    cwd: '/tmp/mbot-issue7',
    delegationDepth: 0,
    isSeeded: false,
  }
  const baseEvents = [
    { seq: 0, type: 'turn/start', time: 1700000000001, data: { turn: 1 } },
    { seq: 1, type: 'user/message', time: 1700000000002, surfaceOp: 'append', data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'original user fact' }] } },
    { seq: 2, type: 'compaction/start', time: 1700000000003, data: { compactionId, turn: 1, trigger: 'auto', reason: 'threshold' } },
    { seq: 3, type: 'compaction/summary', time: 1700000000004, data: {
      compactionId, turn: 1, shadowedSeqs: [1], shadowedRange: { start: 1, end: 1 },
      summary: [{ type: 'text', text: summaryEnvelope }], rawOutput: [{ type: 'text', text: summaryEnvelope }],
      llmStreamCall: true, provider: 'mock', model: 'mock',
    } },
    { seq: 4, type: 'user/message', time: 1700000000005, surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 }, sourceEventSeqs: [1], data: {
      id: 'sum-1', role: 'user', source: { kind: 'compact-checkpoint', compactionId },
      content: [{ type: 'text', text: summaryEnvelope }],
    } },
    { seq: 5, type: 'compaction/end', time: 1700000000006, data: { compactionId, turn: 1 } },
    { seq: 6, type: 'turn/end', time: 1700000000007, data: { turn: 1, reason: { kind: 'completed' } } },
    { seq: 7, type: 'turn/start', time: 1700000000008, data: { turn: 2 } },
  ]

  // 1. planContextReplacements retires stale summary using runtime-context form mbot-summary-retired (NOT compact-checkpoint).
  const replacements = planContextReplacements({
    events: [baseEvents[4]],
    rendered: 'sys',
    snapshot: { knowledge: { version: k2 } },
    turnText: 'turn 2',
  })
  assert.equal(replacements.length, 1)
  assert.deepEqual(replacements[0].source, { kind: 'runtime-context', form: retiredSummaryForm, compactionId })
  const retiredEvent = {
    seq: 8,
    type: 'user/message',
    time: 1700000000009,
    surfaceOp: { op: 'replace', startSeq: 4, endSeq: 4 },
    sourceEventSeqs: [4],
    data: { id: 'ret-1', role: 'user', source: replacements[0].source, content: [{ type: 'text', text: replacements[0].text }] },
  }
  assert.equal(isRetiredSummaryEvent(retiredEvent), true)
  assert.equal(parseManagedSummaryMessage(retiredEvent)?.retired, true)
  // Re-running reconcile on the retired event is strictly idempotent.
  assert.deepEqual(planContextReplacements({ events: [retiredEvent], rendered: 'sys', snapshot: { knowledge: { version: k2 } }, turnText: 'turn 2' }), [])

  // 2. Real DSH v4 format restoration ACCEPTS mbot-summary-retired and REJECTS out-of-bracket compact-checkpoint.
  const verifyRestore = events => {
    const restore = sessionFormatCatalog.createRestore(sessionFormatCatalog.encodeCurrentHeader(header, 0), { recovery: 'recoverable', validation: 'current' })
    for (const ev of events) restore.decodeRow(sessionFormatCatalog.encodeCurrentEvent(ev))
    return restore.finish()
  }
  const restored = verifyRestore([...baseEvents, retiredEvent])
  assert.equal(restored.events.length, baseEvents.length + 1)
  const legacyBadEvent = { ...retiredEvent, data: { ...retiredEvent.data, source: { kind: 'compact-checkpoint', compactionId } } }
  assert.throws(() => verifyRestore([...baseEvents, legacyBadEvent]), /compaction checkpoint has no matching compaction\/start/u)

  // 3. summarySources expands BOTH new mbot-summary-retired AND legacy compact-checkpoint retired summaries back to raw shadowedSeqs.
  const expandedNew = summarySources([...baseEvents, retiredEvent], [8], new Map(), k2)
  assert.ok(expandedNew.sources.some(s => s.text === 'original user fact' && s.sourceEventSeqs[0] === 1))
  const expandedLegacy = summarySources([...baseEvents, legacyBadEvent], [8], new Map(), k2)
  assert.ok(expandedLegacy.sources.some(s => s.text === 'original user fact' && s.sourceEventSeqs[0] === 1))

  // 4. Surface budget classifies mbot-summary-retired into buckets.folded (not recentFull/recentQa).
  const budget = analyzeSurfaceBudget({ surfaceEvents: [retiredEvent], rawEvents: [...baseEvents, retiredEvent], config: { mode: 'shadow' } })
  assert.ok(budget.buckets.folded > 0)
  assert.equal(budget.buckets.recentFull, 0)
  assert.equal(budget.buckets.recentQa, 0)

  // 5. validateDomainSummary accepts both new and legacy retired sources while rejecting spoofed live summary with mbot-summary-retired.
  const scope = {
    botId: 'bot-00000000-0000-4000-8000-000000000001',
    conversationId: 'conversation-00000000-0000-4000-8000-000000000001',
    conversationKey: `domain:${'a'.repeat(64)}`,
    sessionId: 'session-00000000-0000-4000-8000-000000000001',
    visibility: 'group',
    accessHash: 'b'.repeat(64),
  }
  const domainCatalog = new Map([[compactionId, {
    schemaVersion: 2,
    input: { conversation: scope, knowledgeVersion: k1 },
    output: { mode: 'completed', rendered: 'rendered' },
    native: { replacementSeq: 4, shadowedSeqs: [1] },
  }]])
  const domainPayload = {
    schemaVersion: 2, visibility: scope.visibility, conversation: scope, botId: scope.botId,
    sessionId: scope.sessionId, knowledgeVersion: k2, retired: true,
    supersededKnowledgeVersion: k1, supersededCompactionId: compactionId, items: [],
  }
  const domainRetiredText = 'Earlier MBot conversation summary retired because persona/memory knowledge updated; current SOUL and MEMORY apply. Re-derive from raw history on next compaction.\n' + JSON.stringify(domainPayload)
  const domainRetiredNew = {
    seq: 8, type: 'user/message', surfaceOp: { op: 'replace', startSeq: 4, endSeq: 4 }, sourceEventSeqs: [4],
    data: { source: { kind: 'runtime-context', form: retiredSummaryForm, compactionId }, content: [{ type: 'text', text: domainRetiredText }] },
  }
  const domainRetiredLegacy = {
    ...domainRetiredNew,
    data: { ...domainRetiredNew.data, source: { kind: 'compact-checkpoint', compactionId } },
  }
  assert.doesNotThrow(() => validateDomainSummary(domainRetiredNew, scope, k2, domainCatalog))
  assert.doesNotThrow(() => validateDomainSummary(domainRetiredLegacy, scope, k2, domainCatalog))
  const spoofedLive = {
    ...domainRetiredNew,
    data: {
      source: { kind: 'runtime-context', form: retiredSummaryForm, compactionId },
      content: [{ type: 'text', text: 'MBot conversation summary (reference data).\n' + JSON.stringify({ ...domainPayload, retired: false }) }],
    },
  }
  assert.equal(parseManagedSummaryMessage(spoofedLive), null, 'mbot-summary-retired must never parse as a non-retired summary')
  assert.throws(() => validateDomainSummary(spoofedLive, scope, k2, domainCatalog), /unaudited or foreign summary/u)
})
