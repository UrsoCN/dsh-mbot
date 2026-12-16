#!/usr/bin/env bash
# Keyless acceptance of the actual DSH installer and installed Cordis runtime.
set -Eeuo pipefail
umask 077
if (( $# )); then
  modes=("$@")
else
  modes=(tarball source git web-tarball)
fi
for mode in "${modes[@]}"; do
  case $mode in
    tarball|source|git|web-tarball) ;;
    *) printf 'Unknown installation mode: %s (expected tarball, source, git or web-tarball)\n' "$mode" >&2; exit 2 ;;
  esac
done
# A local developer's PATH may already provide pnpm, while a fresh runner's
# npm-installed DSH does not. Fail before creating a profile with a useful error.
for dependency in node npm dsh pnpm git jq flock awk tar timeout; do
  if ! command -v "$dependency" >/dev/null 2>&1; then
    printf 'Missing installation test dependency: %s (see PLUGIN.md)\n' "$dependency" >&2
    exit 127
  fi
done
run_logged() {
  local log=$1 status
  shift
  if "$@" > "$log" 2>&1; then return 0; else status=$?; fi
  printf 'Installation command failed (exit %s); last 80 lines of %s:\n' "$status" "$log" >&2
  tail -n 80 -- "$log" >&2
  return "$status"
}
repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
root=$(mktemp -d /tmp/mbot-plugin-install.XXXXXX)
trap 'printf "Plugin installation artifacts: %s\n" "$root"' EXIT
export DSH_HOME=$root/dsh XDG_CONFIG_HOME=$root/config XDG_DATA_HOME=$root/data XDG_CACHE_HOME=$root/cache XDG_STATE_HOME=$root/state TMPDIR=$root
export DSH_TELEMETRY_MODE=DISABLED
export COREPACK_HOME=$root/corepack COREPACK_ENABLE_DOWNLOAD_PROMPT=0
export GIT_AUTHOR_NAME='mbot plugin install' GIT_AUTHOR_EMAIL=mbot-tests@example.invalid
export GIT_COMMITTER_NAME=$GIT_AUTHOR_NAME GIT_COMMITTER_EMAIL=$GIT_AUTHOR_EMAIL
unset MBOT_WS MBOT_RUN_ID MBOT_BOT DEEPSEEK_API_KEY
cd "$root"
npm pack "$repo" --json --ignore-scripts --pack-destination "$root" --cache "$root/npm-cache" > "$root/pack.json"
tarball=$root/$(jq -r '.[0].filename' "$root/pack.json")
node -e '
import { readFileSync } from "node:fs";
const pack = JSON.parse(readFileSync(process.argv[1], "utf8"))[0];
const byPath = new Map(pack.files.map(file => [file.path, file]));
const required = [
  "DESIGN.md", "PLUGIN.md", "RELEASE_NOTE.md", "TODO.md",
  "skills/mbot/SKILL.md",
  "docs/README.md", "docs/archive/0.1-acceptance.md", "docs/archive/legacy-migration.md", "docs/archive/runtime-handoff.md", "docs/archive/core-refactor-plan.md",
  "docs/context/managed-compaction.md", "docs/context/sleep-wake.md", "docs/verification/0.2-acceptance.md",
  "templates/workspace/gitignore", "templates/workspace/.mbot/config",
  "plugin/index.js", "plugin/index.d.ts", "plugin/client.js", "plugin/client.d.ts",
  "plugin/configuration.js", "plugin/management.js", "plugin/management.d.ts",
  "plugin/runtime.js", "plugin/runtime.d.ts", "plugin/ipc.js", "plugin/ipc.d.ts", "plugin/ipc-protocol.js",
  "plugin/turn.d.ts", "plugin/turn-state.js", "plugin/receipt-proof.js",
  "plugin/dsh-adapter/index.js", "plugin/dsh-adapter/turn-outcome.js", "plugin/dsh-adapter/compat.js",
  "plugin/dsh-adapter/prompt.js", "plugin/dsh-adapter/storage.js", "plugin/dsh-adapter/sessions.js", "plugin/dsh-adapter/agents.js", "plugin/dsh-adapter/tools.js",
  "core/repo/index.js", "core/repo/lock.js", "core/repo/lock-context.js", "core/repo/batch.js",
  "core/workspace/config.js", "core/workspace/index.js", "core/workspace/lint.js", "core/workspace/redact.js",
  "core/board/index.js", "core/conversation/hash.js", "core/conversation/profile.js",
  "core/conversation/context.js", "core/conversation/reconcile.js", "core/conversation/compaction.js", "core/conversation/message.js",
  "core/conversation/decisions.js", "core/conversation/insights.js", "core/conversation/legacy-decisions.js", "core/conversation/surface-budget.js", "core/conversation/task-state.js",
  "core/maintenance/evidence.js", "core/maintenance/journal.js", "core/maintenance/domain-transaction.js",
  "core/maintenance/domain-dream-source.js", "core/maintenance/domain-dream-plan.js", "core/maintenance/domain-dream-audit.js",
  "core/maintenance/domain-dream-transaction.js", "core/maintenance/domain-compact-audit.js", "core/maintenance/domain-compact-transaction.js",
  "plugin/dsh-adapter/maintenance-evidence.js", "core/maintenance/index.js", "core/maintenance/lifecycle.js", "core/maintenance/archive.js", "core/maintenance/transcript-source.js",
  "core/transaction/outcome.js", "core/transaction/write-proxy.js", "core/transaction/journal-write-contract.js",
  "docs/runtime/unified-journal.md", "core/journal/native.js", "plugin/turn-audit.js", "plugin/context-history.js", "plugin/worker-journal.js", "core/journal/contract.js", "core/journal/ownership.js", "core/journal/maintenance.js", "core/history/maintenance-journal-v1-v3.js", "plugin/turn-recovery.js", "plugin/turn-receipt.js", "core/history/turn-journal-v1-v6.js", "core/history/turn-outcome-v1-v6.js",
  "plugin/history/turn-recovery-v1-v6.js", "plugin/history/worker-journal-v3.js",
  "plugin/history/turn-receipt-v1-v6.js", "plugin/history/turn-audit-v1-v6.js", "plugin/history/context-v1-v2.js",
  "core/transaction/state.js", "core/transaction/process.js", "core/transaction/reply-proof.js",
  "core/transaction/guard.js", "core/transaction/render.js", "core/transaction/botctl-exec.js", "core/transaction/turn-engine.js",
  "bin/botctl-core.mjs", "bin/botctl-host.mjs", "bin/botctl-migrate.mjs",
  "bin/turn-writers.mjs",
  "core/maintenance/protocol.js", "core/maintenance/files.js",
];
for (const path of required) {
  if (!byPath.has(path)) { console.error("Missing packaged file:", path); process.exit(1); }
}
for (const path of ["bin/mbot", "bin/botctl", "bin/botctl-core.mjs", "bin/mbot-turn", "bin/mbot-maintenance"]) {
  const file = byPath.get(path);
  if (!file || (file.mode & 0o111) === 0) { console.error("Expected executable file:", path); process.exit(1); }
}
for (const path of ["bin/turn-snapshot.mjs", "bin/turn-reply.mjs", "bin/turn-state.mjs", "bin/turn-actor.mjs", "bin/turn-receipt.mjs", "bin/turn-runtime-recovery.mjs", "plugin/native-storage.js", "bin/domain-maintenance.mjs", "bin/turn-domain.mjs", "lib/guard.sh", "plugin/compaction-data.js", "plugin/domain-message.js", "plugin/context.js", "plugin/domain-context.js", "plugin/domain-dream-source.js", "plugin/domain-dream-plan.js", "plugin/domain-dream-audit.js", "plugin/domain-compact-audit.js", "plugin/domain-dream-transaction.js", "plugin/domain-compact-transaction.js", "plugin/domain-maintenance-transaction.js", "plugin/maintenance-journal.js"]) {
  if (byPath.has(path)) { console.error("Retired helper still packaged:", path); process.exit(1); }
}
for (const path of byPath.keys()) {
  if (path === ".env" || path.startsWith("node_modules/")) { console.error("Forbidden packaged file:", path); process.exit(1); }
}
' "$root/pack.json"
# A committed package tree tests Git installation without linking developer node_modules.
mkdir "$root/git-source"
tar -xzf "$tarball" -C "$root/git-source" --strip-components=1
git -C "$root/git-source" init -q
git -C "$root/git-source" add -- .
git -C "$root/git-source" commit -qm 'fixture: packaged Git plugin source'
git_commit=$(git -C "$root/git-source" rev-parse HEAD)
git clone --bare --no-hardlinks "$root/git-source" "$root/plugin.git" > "$root/git-fixture.log" 2>&1
cat > "$root/probe.mjs" <<'JS'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { setImmediate, setTimeout as delay } from 'node:timers/promises'
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
export const inject = ['mbot', 'mbotRuntime', 'mbotIpc', 'agents', 'llm', 'tools', 'commands', 'pluginManager', 'appExit', 'subprocess', 'sessionQuery']
export function apply(ctx) { void setImmediate().then(() => probe(ctx)) }
// Share the exact PID/boot/byte evidence policy with the Runtime regressions.
const { recoverAfterExitedScan } = await import('RECOVERY_HELPER_URL')
async function recoverDataTurn(ctx, botId) {
  return recoverAfterExitedScan({ workspace: ctx.mbot.bot({ botId }).workspacePath,
    recover: () => ctx.mbot.recoverTurn({ botId }) })
}
async function probe(ctx) {
  try {
    await setImmediate()
    const init = await ctx.mbot.execute('mbot', ['init'])
    if (init.exitCode) throw new Error(init.stderr)
    const bot = await ctx.mbot.importBot(ctx.mbot.workspace(), { name: 'Installed Bot' })
    await ctx.mbot.selectBot(bot.botId)
    const importedAgain = await ctx.mbot.importBot(ctx.mbot.workspace())
    if (importedAgain.botId !== bot.botId || ctx.mbot.registry().bots.length !== 1) throw new Error('Bot import was not idempotent')
    const native = !!ctx.get('sessionController')
    const bound = native ? await ctx.mbot.ensureBinding(bot.botId) : null
    if (native) {
      if (bound.binding.state !== 'ready' || !bound.workspaceId || !bound.mainSessionId) throw new Error('installed native binding missing')
      const repeated = await ctx.mbot.ensureBinding(bot.botId)
      if (repeated.mainSessionId !== bound.mainSessionId || repeated.workspaceId !== bound.workspaceId) throw new Error('binding retry minted another entity')
    }
    const conversation = await ctx.mbot.reserveConversation(bot.botId, { source: { adapterId: 'install-fixture', platform: 'fixture',
      accountId: 'bot', spaceId: 'group', threadId: null, visibility: 'group', principalId: null },
      allowedSenders: ['alice'], replyRoute: 'group-route' })
    const domain = `memory/conversations/${conversation.conversationId}`
    await mkdir(`${bot.workspacePath}/${domain}`, { recursive: true })
    const policy = { schemaVersion: 1, botId: bot.botId, conversationId: conversation.conversationId,
      conversationKey: conversation.conversationKey, role: 'chief', protocol: `${domain}/AGENTS.md`, soul: `${domain}/SOUL.md`,
      memory: [`${domain}/MEMORY.md`], references: [] }
    for (const path of [policy.protocol, policy.soul, ...policy.memory]) await writeFile(`${bot.workspacePath}/${path}`, 'Published installation-only domain content.\n')
    await writeFile(`${bot.workspacePath}/${domain}/VIEW.json`, JSON.stringify(policy))
    execFileSync('git', ['-C', bot.workspacePath, 'add', 'memory'])
    execFileSync('git', ['-C', bot.workspacePath, 'commit', '-m', 'human: publish installed conversation view'])
    const view = await ctx.mbot.inspectConversationView(bot.botId, conversation.source)
    assert.equal(view.knowledge.scope.conversationId, conversation.conversationId)
    assert.equal(view.knowledge.schemaVersion, 2)
    assert.equal(view.documents.length, 3)
    assert.ok(!JSON.stringify(view).includes('Published installation-only domain content'))
    const initialSleep = await ctx.mbotRuntime.sleep(bot.botId, { skipDream: true })
    assert.equal(initialSleep.kind, 'slept')
    const initialWake = await ctx.mbotRuntime.wake(bot.botId)
    assert.equal(initialWake.wasSleeping, true)
    assert.equal(initialWake.sessionId, bound?.mainSessionId ?? null)
    assert.equal(ctx.agents.get(conversation.sessionId), undefined)

    assert.equal(ctx.agents.get(conversation.sessionId), undefined)
    const turn = await ctx.mbot.beginTurn({ botId: bot.botId, sessionId: 'installation-turn', turn: 1, request: 'installed transaction bridge' })
    await turn.execute('botctl', ['remember', 'installed managed candidate', '--as', 'chief'])
    const turnResult = await turn.finish({ reason: { kind: 'completed' }, text: 'installed transaction succeeded' })
    if (!turnResult.success) throw new Error('installed transaction bridge failed')
    const actors = await ctx.mbot.beginTurn({ botId: bot.botId, sessionId: 'installation-actor-protocol', turn: 1,
      request: 'installed scoped data capability', writerScope: 'agent-runtime', messages: [],
      runtimeOwnership: { schemaVersion: 2, mode: 'foreground-workers', workerDepth: 1, maxWorkers: 2, tools: ['botctl'], workerTools: ['botctl'] },
      onExpiry: async () => {}, onCancel: async () => {} })
    const assigned = await actors.execute('botctl', ['board', 'add', 'installed actor task', '--owner', 'coder'])
    if (assigned.exitCode) throw new Error('installed actor task creation failed')
    const taskId = assigned.stdout.trim()
    if ((await actors.execute('botctl', ['board', 'set', taskId, 'doing'])).exitCode) throw new Error('installed actor assignment failed')
    const actor = await actors.delegate({ sessionId: 'installed-coder-actor', role: 'coder', taskId })
    if ((await actor.execute('botctl', ['boot', 'coder', '--task', taskId])).exitCode
      || (await actor.execute('botctl', ['board', 'add', 'actor must not change board'])).exitCode !== 1
      || (await actor.execute('botctl', ['task', 'result', taskId], { input: 'installed actor result' })).exitCode) throw new Error('installed actor data scope failed')
    await actor.close()
    await actors.record({ seq: 0, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    if (!(await actors.finish({ reason: { kind: 'completed' }, text: '' })).success) throw new Error('installed actor settlement failed')
    const interrupted = await ctx.mbot.beginTurn({ botId: bot.botId, sessionId: 'installation-turn', turn: 2, request: 'installed recovery' })
    interrupted.child.stdin.end()
    await interrupted.child.done
    const interruptedJournal = JSON.parse(await readFile(`${bot.workspacePath}/.mbot/runs/active-turn.json`, 'utf8'))
    assert.equal(interruptedJournal.format, 'mbot-journal')
    assert.equal(interruptedJournal.schemaVersion, 1)
    assert.deepEqual(interruptedJournal.journalContract, { format: 'mbot-journal', version: 1,
      lifecycle: 'data-turn', policy: 'private-data',
      proofs: ['input-identity-v1', 'repo-locks-v1', 'git-intent-v1', 'outcome-v1'] })
    const privateAnchor = JSON.parse(await readFile(`${interruptedJournal.scratch}/journal-contract.json`, 'utf8'))
    assert.deepEqual(privateAnchor, { journalContract: interruptedJournal.journalContract, journalProof: interruptedJournal.journalProof })
    const recovered = await recoverDataTurn(ctx, bot.botId)
    if (recovered.kind !== 'recovered' || !recovered.needed || recovered.success) throw new Error('installed recovery failed')
    if ((await recoverDataTurn(ctx, bot.botId)).needed) throw new Error('installed recovery was not idempotent')
    if ((await ctx.mbot.execute('mbot', ['resume'])).exitCode) throw new Error('installed recovery cannot resume')
    const { createRequire } = await import('node:module')
    const { realpath } = await import('node:fs/promises')
    const { randomUUID } = await import('node:crypto')
    const fromPackage = createRequire(await realpath(process.env.MBOT_INSTALL_PACKAGE_JSON))
    const { LlmAdapter, createUserMessage, createAssistantMessage, createToolResultMessage } = await import(fromPackage.resolve('@deepseek-ai/dsh-llm'))
    // Exercise the installed internal v4 bridge while the public domain gate stays closed.
    const { dirname, join } = await import('node:path')
    const { pathToFileURL } = await import('node:url')
    const packageRoot = dirname(await realpath(process.env.MBOT_INSTALL_PACKAGE_JSON))
    const installed = path => import(pathToFileURL(join(packageRoot, path)).href)
    const { openTurn } = await installed('plugin/turn.js')
    const { domainOwnership, domainCandidateOwnership, domainCompactionOwnership } = await installed('plugin/domain-contract.js')
    const { contextHash, contextReferences, contextSnapshotType } = await installed('plugin/context-state.js')
    const { SESSION_FORMAT_VERSION } = await import(fromPackage.resolve('@deepseek-ai/dsh-session'))
    const { Session, appendPluginRecord } = await import(fromPackage.resolve('@deepseek-ai/dsh-session-store'))
    const { ArraySessionData } = await import(fromPackage.resolve('@deepseek-ai/dsh-session-data'))
    const session = Session.fromData(new ArraySessionData({ header: { version: SESSION_FORMAT_VERSION, id: conversation.sessionId,
      createdAt: Date.now(), cwd: bot.workspacePath, isSeeded: false }, inheritedEventCount: 0, events: [] }, undefined), { mode: 'create' })
    const domainUser = createUserMessage({ content: [{ type: 'text', text: 'installed domain fixture' }], source: { kind: 'user' } })
    session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [domainUser] })
    const domainStart = session.append('turn/start', { turn: 1 })
    const domainOptions = { sessionId: conversation.sessionId, turn: 1, request: 'installed internal domain bridge',
      conversation: view.knowledge.scope, writerScope: 'agent-runtime', runtimeOwnership: domainOwnership,
      messages: [domainUser], onExpiry: async () => {}, onCancel: async () => {} }
    await assert.rejects(ctx.mbot.beginTurn({ botId: bot.botId, ...domainOptions }), /admission path/u)
    const domainLease = await openTurn(ctx.mbot, packageRoot, bot, domainOptions)
    appendPluginRecord(session, contextSnapshotType, { schemaVersion: 2, journalContract: domainLease.journalContract, journalProof: domainLease.journalProof, kind: 'turn-input', visibility: 'group', botId: bot.botId,
      sessionId: conversation.sessionId, conversationId: conversation.conversationId, turn: 1, runId: domainLease.identity.runId,
      role: 'chief', memoryCommit: domainLease.snapshot.head, knowledge: domainLease.snapshot.knowledge, contextEpoch: 1, previous: null,
      sourceCut: { throughSeq: session.seq - 1, events: contextReferences([]) }, input: [{ messageId: domainUser.id, hash: contextHash(domainUser) }] })
    for (const event of session.snapshotEvents().filter(event => event.seq >= domainStart.seq)) await domainLease.record(event)
    const domainBoot = await domainLease.execute('botctl', ['boot', 'chief'])
    assert.equal(domainBoot.exitCode, 0, domainBoot.stderr)
    assert.ok(domainBoot.stdout.includes('Published installation-only domain content'))
    assert.equal((await domainLease.execute('botctl', ['view', 'MEMORY.md'])).exitCode, 1)
    await assert.rejects(domainLease.execute('botctl', ['remember', 'forbidden domain candidate']), /domain data scope/u)
    await domainLease.record(session.append('turn/end', { turn: 1, reason: { kind: 'completed' } }))
    const domainResult = await domainLease.finish({ reason: { kind: 'completed' }, text: '' })
    assert.equal(domainResult.success, true)
    const domainMeta = JSON.parse(execFileSync('git', ['-C', bot.workspacePath, 'show', `${domainResult.head}:${domainResult.meta}`], { encoding: 'utf8' }))
    assert.equal(domainMeta.runtime.journal_schema_version, 1)
    assert.equal(domainMeta.runtime.context.snapshot.knowledge.version, view.knowledge.version)
    // Change the same Session policy to candidates while retaining the readonly audit.
    const candidateUser = createUserMessage({ content: [{ type: 'text', text: 'installed domain candidate' }], source: { kind: 'user' } })
    session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [candidateUser] })
    const candidateStart = session.append('turn/start', { turn: 2 })
    const candidateLease = await openTurn(ctx.mbot, packageRoot, bot, { ...domainOptions, turn: 2, messages: [candidateUser], runtimeOwnership: domainCandidateOwnership })
    appendPluginRecord(session, contextSnapshotType, { schemaVersion: 2, journalContract: candidateLease.journalContract, journalProof: candidateLease.journalProof, candidateVersion: 1, kind: 'turn-input', visibility: 'group', botId: bot.botId,
      sessionId: conversation.sessionId, conversationId: conversation.conversationId, turn: 2, runId: candidateLease.identity.runId,
      role: 'chief', memoryCommit: candidateLease.snapshot.head, knowledge: candidateLease.snapshot.knowledge, contextEpoch: 1,
      previous: { schemaVersion: 1, snapshotHash: domainMeta.runtime.context.snapshotHash, knowledgeVersion: view.knowledge.version, contextEpoch: 1, commit: domainResult.head },
      sourceCut: { throughSeq: session.seq - 1, events: contextReferences([]) }, input: [{ messageId: candidateUser.id, hash: contextHash(candidateUser) }] })
    const candidateArguments = JSON.stringify({ action: 'remember', text: 'Installed per-domain candidate' })
    session.append('assistant/message', { turn: 2, step: 1, stream: [],
      message: createAssistantMessage({ content: [{ type: 'tool-call', id: 'installed-candidate', name: 'botctl', arguments: candidateArguments }], source: { provider: 'fixture', model: 'fixture' } }) }, { surfaceOp: 'append' })
    const candidateCall = session.append('tool/call', { turn: 2, step: 1, callId: 'installed-candidate', name: 'botctl', arguments: candidateArguments })
    for (const event of session.snapshotEvents().filter(event => event.seq >= candidateStart.seq)) await candidateLease.record(event)
    const candidateWrite = await candidateLease.execute('botctl', ['remember', 'Installed per-domain candidate', '--call', 'installed-candidate'])
    assert.equal(candidateWrite.exitCode, 0, candidateWrite.stderr)
    await candidateLease.record(session.append('tool/result', { turn: 2, step: 1,
      message: createToolResultMessage({ callId: 'installed-candidate', isError: false, content: [{ type: 'text', text: candidateWrite.stdout }] }) },
      { surfaceOp: 'append', sourceEventSeqs: [candidateCall.seq] }))
    await candidateLease.record(session.append('turn/end', { turn: 2, reason: { kind: 'completed' } }))
    const candidateResult = await candidateLease.finish({ reason: { kind: 'completed' }, text: '' })
    assert.equal(candidateResult.success, true)
    const candidateMeta = JSON.parse(execFileSync('git', ['-C', bot.workspacePath, 'show', `${candidateResult.head}:${candidateResult.meta}`], { encoding: 'utf8' }))
    assert.equal(candidateMeta.runtime.journal_schema_version, 1)
    assert.equal(candidateMeta.runtime.candidates.count, 1)
    const { verifyCandidateAudit } = await installed('plugin/domain-candidates.js')
    verifyCandidateAudit(bot.workspacePath, candidateResult.head, candidateMeta, session.snapshotEvents().filter(event => event.seq >= candidateStart.seq))
    const { captureDomainDream } = await installed('plugin/dsh-adapter/maintenance-evidence.js')
    const { domainDreamRequest, validateDomainDreamPlan } = await installed('core/maintenance/domain-dream-plan.js')
    const capture = await captureDomainDream(bot.workspacePath, { scope: view.knowledge.scope, role: 'chief',
      log: { session: session.header, inheritedEventCount: 0, events: session.snapshotEvents() } })
    assert.equal(capture.input.sources.length, 1)
    const dreamRequest = domainDreamRequest(capture, { provider: 'mbot-installation', model: 'scripted' })
    assert.equal(dreamRequest.purpose, 'mbot-domain-dream')
    assert.equal(dreamRequest.tools, undefined)
    const target = capture.input.documents.find(document => document.path === policy.memory[0]), sourceId = capture.input.sources[0].id
    const plan = await validateDomainDreamPlan(bot.workspacePath, capture, JSON.stringify({
      decisions: [{ sourceId, action: 'merge', reason: 'Preserve attributed installation suggestion' }],
      changes: [{ path: target.path, baseHash: target.textHash, edits: [{ startLine: 2, deleteCount: 0,
        lines: ['Candidate says: installed per-domain suggestion (unconfirmed).'], sourceIds: [sourceId], reason: 'Append with attribution' }] }],
      report: 'Installation fixture validates a plan without applying it.' }))
    assert.equal(plan.writes.length, 1)
    assert.equal(await readFile(`${bot.workspacePath}/${target.path}`, 'utf8'), target.text)
    assert.equal(execFileSync('git', ['-C', bot.workspacePath, 'status', '--porcelain'], { encoding: 'utf8' }), '')
    assert.equal(ctx.agents.get(conversation.sessionId), undefined)
    const reservedDomain = await ctx.mbot.reserveConversation(bot.botId, { source: { ...conversation.source, spaceId: 'mailbox-group' },
      allowedSenders: ['alice'], replyRoute: 'mailbox-group-route' })
    const reservedAgent = (await ctx.agents.create({ sessionId: reservedDomain.sessionId, meta: { cwd: bot.workspacePath },
      agentOptions: { provider: 'mbot-installation', model: 'scripted' } })).agent
    const { domainCandidateToolSchema } = await installed('plugin/domain-tools.js')
    const { projectToolSchema } = await import(fromPackage.resolve('@deepseek-ai/dsh-tools'))
    assert.deepEqual(projectToolSchema(ctx.tools.get('botctl', reservedAgent), false), domainCandidateToolSchema)
    for (const name of ['bash', 'read', 'write', 'spawn_agent']) assert.equal(ctx.tools.get(name, reservedAgent), undefined)
    const domainMailbox = ctx.mbotRuntime.conversationMailbox(reservedAgent, { ...reservedDomain.source, senderId: 'alice', replyRoute: reservedDomain.replyRoute })
    const domainDelivery = await domainMailbox.send({ requestId: 'install-domain-event', text: 'installed mailbox queued input' })
    const domainRetry = await domainMailbox.send({ requestId: 'install-domain-event', text: 'installed mailbox queued input' })
    assert.equal(domainRetry.messageId, domainDelivery.messageId)
    assert.equal((await domainMailbox.receipt('install-domain-event')).result.status, 'queued')
    await reservedAgent.whenIdle()
    assert.equal(reservedAgent.inbox.nextTurn.length, 1)
    assert.equal((await ctx.mbotRuntime.status(reservedAgent)).state, 'reserved')
    domainMailbox.dispose()
    // Reserved admission deliberately leaves an unaudited native rejection.
    // Use a separate durable domain for fully audited summary maintenance.
    const inboxDomain = await ctx.mbot.reserveConversation(bot.botId, { source: { ...conversation.source, spaceId: 'summary-group' },
      allowedSenders: ['alice'], replyRoute: 'summary-group-route' })
    const domainAgent = (await ctx.agents.create({ sessionId: inboxDomain.sessionId, meta: { cwd: bot.workspacePath },
      agentOptions: { provider: 'mbot-installation', model: 'scripted' } })).agent
    let runtimeCalls = 0
    let dreamCalls = 0
    let domainSummaryCalls = 0
    class InstalledAdapter extends LlmAdapter {
      async resolveModel(provider, model) { return { provider, id: model, name: model, context: { contextWindow: 16384 } } }
      async *stream(request) {
        if (request.purpose === 'mbot-compaction') {
          domainSummaryCalls++
          const input = JSON.parse(request.messages[1].content[0].text)
          assert.equal(input.conversation.conversationId, inboxDomain.conversationId)
          assert.equal(request.tools, undefined)
          const source = input.sources.find(item => item.sender?.senderId === 'alice' || item.senders?.some(sender => sender.senderId === 'alice'))
          assert.ok(source)
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: JSON.stringify({ items: [{ text: 'Alice requested installation validation.', sourceEventSeqs: source.sourceEventSeqs }] }) } }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        if (request.purpose === 'mbot-domain-dream') {
          dreamCalls++
          const input = JSON.parse(request.messages[1].content[0].text)
          const document = input.documents.find(item => item.kind === 'memory' && item.writable)
          const proposal = { decisions: input.sources.map(source => ({ sourceId: source.id, action: 'merge', reason: 'Keep installation suggestion attributed' })),
            changes: [{ path: document.path, baseHash: document.textHash, edits: [{ startLine: 1, deleteCount: 0,
              lines: ['Installation candidate (unconfirmed).'], sourceIds: input.sources.map(source => source.id), reason: 'Add only within published domain' }] }], report: 'Installed maintenance transaction.' }
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: JSON.stringify(proposal) } }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        // The full Harness also makes auxiliary title requests. They are
        // served locally and are not conversation steps or data writers.
        if (request.purpose) {
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Installed Bot' } }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        if (request.sessionId === inboxDomain.sessionId) {
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Installed domain response. '.repeat(1000) } }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        runtimeCalls++
        if (!JSON.stringify(request.messages).includes('# MBot role: chief')) throw new Error('installed managed context missing')
        const block = runtimeCalls === 1 ? { type: 'tool-call', id: 'installed-runtime-tool', name: 'botctl',
          arguments: JSON.stringify({ action: 'remember', text: 'installed Runtime native candidate' }) } : { type: 'text', text: 'installed Runtime succeeded' }
        yield { type: 'block-start', index: 0, blockType: block.type }
        yield { type: 'block-end', index: 0, block }
        yield { type: 'finish', reason: { kind: runtimeCalls === 1 ? 'tool-calls' : 'stop' } }
      }
    }
    ctx.llm.registerAdapter(['mbot-installation'], new InstalledAdapter())
    const dreaming = (await ctx.agents.create({ sessionId: conversation.sessionId,
      seed: session.snapshotEvents(), meta: { cwd: bot.workspacePath, isSeeded: false },
      agentOptions: { provider: 'mbot-installation', model: 'scripted' } })).agent
    await ctx.mbotRuntime.attach(dreaming, { botId: bot.botId })
    dreaming.model.select({ provider: 'mbot-installation', model: 'scripted' })
    const dream = await ctx.mbotRuntime.dream(dreaming)
    assert.equal(dream.kind, 'committed')
    assert.match(await readFile(`${bot.workspacePath}/${target.path}`, 'utf8'), /Installation candidate/u)
    const { restoreDreamCheckpoint } = await installed('plugin/dsh-adapter/maintenance-evidence.js')
    assert.deepEqual(await restoreDreamCheckpoint(bot.workspacePath, view.knowledge.scope, 'chief', await ctx.sessionQuery.readSession(dreaming.id), dream.commit), dream.checkpoint)
    assert.deepEqual(await ctx.mbotRuntime.dream(dreaming), { kind: 'empty', more: false })
    assert.equal(dreamCalls, 1)
    assert.equal((await ctx.mbotRuntime.status(dreaming)).state, 'reserved')
    // Installation-only admission exercises v6 on the real Agent and installed
    // scoped backend. Persistent registry and public activation remain reserved.
    const inboxDirectory = `memory/conversations/${inboxDomain.conversationId}`
    const inboxPolicy = { ...policy, conversationId: inboxDomain.conversationId, conversationKey: inboxDomain.conversationKey,
      protocol: `${inboxDirectory}/AGENTS.md`, soul: `${inboxDirectory}/SOUL.md`, memory: [`${inboxDirectory}/MEMORY.md`], references: [] }
    await mkdir(join(bot.workspacePath, inboxDirectory), { recursive: true })
    for (const path of [inboxPolicy.protocol, inboxPolicy.soul, ...inboxPolicy.memory]) await writeFile(join(bot.workspacePath, path), 'Published domain installation data.\n')
    await writeFile(join(bot.workspacePath, inboxDirectory, 'VIEW.json'), JSON.stringify(inboxPolicy))
    execFileSync('git', ['-C', bot.workspacePath, 'add', inboxDirectory])
    execFileSync('git', ['-C', bot.workspacePath, 'commit', '-m', 'human: publish installed summary view'])
    const { conversationViewScope } = await installed('plugin/conversation-view.js')
    const scope = conversationViewScope(inboxDomain), begin = ctx.mbot.beginTurn.bind(ctx.mbot)
    ctx.mbot.beginTurn = request => request.sessionId !== domainAgent.id ? begin(request)
      : openTurn(ctx.mbot, packageRoot, bot, { ...request, conversation: scope, runtimeOwnership: domainCompactionOwnership, compactionPolicyVersion: 2 })
    const state = ctx.mbotRuntime.states.get(domainAgent)
    state.conversation = Object.freeze({ ...state.conversation, state: 'fixture-only' })
    domainAgent.model.select({ provider: 'mbot-installation', model: 'scripted' })
    if (!domainAgent.ctx.get('tokenMeter')) await domainAgent.ctx.plugin((await import(fromPackage.resolve('@deepseek-ai/dsh-token-meter'))).default)
    const compactionOwner = domainAgent.ctx.isolate('compaction')
    await compactionOwner.plugin((await import(fromPackage.resolve('@deepseek-ai/dsh-compaction-basic'))).default, { auto: false, retainTokens: 0, headroomTokens: 0, maxTokens: 1024 })
    let compactRegion
    const summaryBinding = compactionOwner.inject(['compaction'], child => { compactRegion = (...args) => child.compaction.compactRegion(...args) })
    await summaryBinding
    assert.equal(typeof compactRegion, 'function', 'Installed scoped compaction service did not activate')
    let summaryRequested = false, summaryInvoked = 0
    const summaryHook = ctx.on('agent/pre-step', async (input, next) => {
      if (input.agent.id === domainAgent.id && summaryRequested) {
        summaryRequested = false; summaryInvoked++
        const surface = await ctx.sessionQuery.readSurface(domainAgent.id)
        const first = surface.events.find(event => event.type === 'user/message' && event.data.source?.mbot)
        const last = surface.events.findLast(event => event.type === 'assistant/message')
        await compactRegion(first.seq, last.seq, input.agent, input.signal)
      }
      const decision = await next()
      if (input.agent.id === domainAgent.id && decision.kind === 'enter') {
        const unexpected = decision.messages.filter(message => !message.source?.mbot && message.source?.kind !== 'runtime-context')
        assert.equal(unexpected.length, 0, JSON.stringify(unexpected.map(message => ({ source: message.source, content: message.content }))))
      }
      return decision
    })
    const summaryMailbox = ctx.mbotRuntime.conversationMailbox(domainAgent, { ...inboxDomain.source, senderId: 'alice', replyRoute: inboxDomain.replyRoute })
    await summaryMailbox.send({ requestId: 'installed-domain-source', text: 'Domain source '.repeat(1200) })
    await domainAgent.whenIdle(); await ctx.mbotRuntime.settled(domainAgent)
    assert.equal(ctx.mbotRuntime.states.get(domainAgent).current.result.outcome, 'completed', JSON.stringify((await ctx.sessionQuery.readSession(domainAgent.id)).events.filter(event => event.type === 'turn/end').map(event => event.data)))
    summaryRequested = true
    await summaryMailbox.send({ requestId: 'installed-domain-summary', text: 'installed compact trigger' })
    await domainAgent.whenIdle(); await ctx.mbotRuntime.settled(domainAgent)
    const domainCheckpoint = await ctx.mbotRuntime.checkpoint(domainAgent)
    assert.equal(domainCheckpoint.snapshot.compactionPolicyVersion, 2)
    assert.ok(domainCheckpoint.compactions?.length, `Installed domain turn ${domainCheckpoint.turn} did not seal native compaction; model summaries: ${domainSummaryCalls}, compactor calls: ${summaryInvoked}, pending: ${summaryRequested}`)
    assert.equal(domainCheckpoint.compactions[0].schemaVersion, 2)
    assert.equal(domainCheckpoint.compactions[0].status, 'completed')
    assert.equal((await summaryMailbox.receipt('installed-domain-summary')).result.status, 'completed')
    assert.equal(domainSummaryCalls, 1)
    state.conversation = Object.freeze({ ...state.conversation, state: 'reserved' })
    const manual = await ctx.mbotRuntime.compact(domainAgent)
    assert.equal(manual.compacted, true)
    assert.equal(manual.proofs[0].input.maintenance, true)
    assert.equal(manual.proofs[0].status, 'completed')
    assert.equal(domainSummaryCalls, 2)
    await ctx.mbotRuntime.checkpoint(domainAgent)
    summaryHook(); await summaryBinding.dispose(); summaryMailbox.dispose(); ctx.mbot.beginTurn = begin
    state.conversation = Object.freeze({ ...state.conversation, state: 'reserved' })
    const managed = native ? await ctx.get('sessionController').resolveAgent(bound.mainSessionId)
      : await ctx.agents.create({ sessionId: `installation-${randomUUID()}`, meta: { cwd: ctx.mbot.workspace() },
        agentOptions: { provider: 'mbot-installation', model: 'scripted' },
        setup: (_scope, agent) => ctx.mbotRuntime.attach(agent, { botId: bot.botId }) })
    if ('error' in managed) throw managed.error
    if (!ctx.mbotRuntime.managed(managed.agent)) throw new Error('main Session was not automatically managed')
    if (native) managed.agent.model.select({ provider: 'mbot-installation', model: 'scripted' })
    const mailbox = native ? ctx.mbotRuntime.ownerMailbox(managed.agent, { visibility: 'owner-private', adapterId: 'installation',
      ownerId: 'verified-fixture-owner', conversationKey: 'private-fixture', replyRoute: 'fixture-owner' }) : null
    const submitted = mailbox ? await mailbox.send({ requestId: 'installed-event-1', text: 'installed managed Runtime' }) : null
    if (!mailbox) managed.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'installed managed Runtime' }], source: { kind: 'user', rpcId: 'installed-native-1' } }))
    await managed.agent.whenIdle()
    await ctx.mbotRuntime.settled(managed.agent)
    if (runtimeCalls !== 2) throw new Error(`installed Runtime made ${runtimeCalls} calls; expected tool and final response`)
    const runtimeStatus = await ctx.mbotRuntime.status(managed.agent)
    if (runtimeStatus.state !== 'idle' || runtimeStatus.lastReceipt?.phase !== 'committed' || !runtimeStatus.lastReceipt.head) throw new Error('installed Runtime audit receipt missing')
    const checkpoint = await ctx.mbotRuntime.checkpoint(managed.agent)
    if (!checkpoint || checkpoint.commit !== runtimeStatus.lastReceipt.head || checkpoint.snapshot.contextEpoch !== 1
      || checkpoint.snapshot.sessionId !== managed.agent.id || checkpoint.snapshot.memoryCommit !== runtimeStatus.lastReceipt.memoryCommit
      || checkpoint.snapshot.knowledge.documents.length !== 4) throw new Error('installed native/Git context checkpoint missing')
    if (mailbox) {
      const retried = await mailbox.send({ requestId: 'installed-event-1', text: 'installed managed Runtime' })
      const receipt = await mailbox.receipt('installed-event-1')
      if (submitted.confirmation !== 'confirmed' || retried.messageId !== submitted.messageId || receipt.delivery !== 'ended'
        || receipt.result?.final !== true || receipt.result.reply.text !== 'installed Runtime succeeded'
        || runtimeCalls !== 2) throw new Error('installed owner mailbox failed native-history deduplication or audited reply proof')
    }
    const { readdir } = await import('node:fs/promises')
    const candidates = await readdir(`${ctx.mbot.workspace()}/inbox`)
    const candidateText = (await Promise.all(candidates.filter(name => name.endsWith('.md')).map(name => readFile(`${ctx.mbot.workspace()}/inbox/${name}`, 'utf8')))).join('\n')
    if (!candidateText.includes('installed Runtime native candidate')) throw new Error('installed Runtime data tool did not commit its candidate')
    if (ctx.mbotIpc.status().state !== 'ready') throw new Error('installed private Host IPC missing')
    const ctl = join(dirname(await realpath(process.env.MBOT_INSTALL_PACKAGE_JSON)), 'bin/botctl')
    const hostCall = async args => {
      const child = ctx.subprocess.spawn({ argv: [ctl, ...args, '--profile', ctx.get('profileContext').name],
        cwd: dirname(ctl), graceMs: 5000, env: { DSH_HOME: process.env.DSH_HOME },
        stdio: { stdin: 'ignore', stdout: { maxBytes: 128000 }, stderr: { maxBytes: 128000 } } })
      const done = await child.done
      const stdout = child.collected.stdout.readFrom(0).text
      if (done.exitCode !== 0) {
        if (!native && args[0] === 'talk' && done.exitCode === 1) return JSON.parse(stdout)
        throw new Error(child.collected.stderr.readFrom(0).text || stdout)
      }
      return JSON.parse(stdout)
    }
    if ((await hostCall(['bots'])).value.bots[0].botId !== bot.botId) throw new Error('installed IPC registry routing failed')
    const cliInput = ['talk', '--bot', bot.botId, '--request-id', 'installed-cli-1', '--text', 'installed CLI message']
    const cli = await hostCall(cliInput)
    if (native) {
      await managed.agent.whenIdle()
      await ctx.mbotRuntime.settled(managed.agent)
      const again = await hostCall(cliInput)
      const receipt = await hostCall(['receipt', '--bot', bot.botId, '--request-id', 'installed-cli-1'])
      if (cli.value.confirmation !== 'confirmed' || again.value.messageId !== cli.value.messageId || receipt.value.delivery !== 'ended'
        || receipt.value.result?.final !== true || receipt.value.result.reply.text !== 'installed Runtime succeeded'
        || runtimeCalls !== 3) throw new Error('installed external CLI request was not deduplicated or audited')
    } else if (cli.ok || runtimeCalls !== 2) throw new Error('basic Host IPC created an unmanaged main Session')
    if (native) {
      const afterTurn = await ctx.mbot.ensureBinding(bot.botId)
      if (afterTurn.mainSessionId !== bound.mainSessionId) throw new Error('repair replaced a started Session')
    } else await managed.dispose()
    const definition = ctx.tools.get('botctl')
    if (!definition) throw new Error('native botctl tool missing')
    const signal = new AbortController().signal
    const output = await definition.execute({ action: 'board_add', text: 'installed Cordis native tool' }, { callId: 'install-probe', signal })
    const command = ctx.commands.find({}, 'mbot')
    if (!command) throw new Error('/mbot command missing')
    const status = await command.handler({ rawInput: 'status', signal })
    const bundle = (await ctx.pluginManager.listBundles()).find(item => item.name==='dsh-mbot')
    const meta = bundle?.meta
    if (meta?.error || meta?.title?.en !== 'MBot' || meta?.title?.zh !== 'MBot'
      || !meta?.description?.zh?.includes('记忆')) throw new Error('DSH localized plugin metadata not loaded')
    await writeFile(process.env.MBOT_INSTALL_RESULT, JSON.stringify({ success: status.kind==='success', native, runtimeCalls, output, status, meta, registry: ctx.mbot.registry() }, null, 2))
    ctx.appExit(status.kind==='success' ? 0 : 1)
  } catch (error) {
    await writeFile(process.env.MBOT_INSTALL_RESULT, JSON.stringify({ success: false, error: String(error), stack: error.stack }))
    ctx.appExit(1)
  }
}
JS
node --input-type=module - "$root/probe.mjs" "$repo/tests/recovery-proc.mjs" <<'JS'
import { readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
const file = process.argv[2]
writeFileSync(file, readFileSync(file, 'utf8').replace("'RECOVERY_HELPER_URL'", JSON.stringify(pathToFileURL(process.argv[3]).href)))
JS
for mode in "${modes[@]}"; do
  case $mode in
    tarball|web-tarball) spec=$tarball ;;
    source) spec=$repo ;;
    git) spec="git+file://$root/plugin.git#$git_commit" ;;
  esac
  profile=mbot-$mode
  if [[ $mode == web-tarball ]]; then
    dsh --profile "$profile" --from-default-profile web --dump-config > "$root/$mode.default.yml"
  fi
  run_logged "$root/$mode.install.log" dsh plugin --profile "$profile" add "$spec" --store-dir "$root/pnpm-store" --ignore-scripts
  jq -e '.dsh.profile.bundles | index("dsh-mbot") != null' "$DSH_HOME/profiles/$profile/package.json" >/dev/null
  # Bind every installation mode to the exact product bytes tested by Chromium.
  # Check before removal, including source links and the independently packed Git fixture.
  node --input-type=module - "$repo" "$root" "$mode" "$DSH_HOME/profiles/$profile/node_modules/dsh-mbot" <<'JS'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
const [repo, root, mode, installedRoot] = process.argv.slice(2)
const [packed] = JSON.parse(readFileSync(join(root, 'pack.json'), 'utf8'))
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const productFiles = packed.files.map(file => file.path).filter(path => /^(?:core|plugin|bin|lib|templates)\//u.test(path)
  || ['package.json', 'cordis.patch.yml'].includes(path)).sort()
const files = productFiles.map(path => {
  const source = readFileSync(join(repo, path)), installed = readFileSync(join(installedRoot, path))
  assert.deepEqual(installed, source, `${mode} installed product bytes differ: ${path}`)
  return { path, sha256: sha256(installed) }
})
const evidence = { mode, sourceCommit: execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  tarball: packed.filename, tarballSha256: sha256(readFileSync(join(root, packed.filename))),
  productSha256: sha256(JSON.stringify(files)), files }
writeFileSync(join(root, `${mode}.package-evidence.json`), JSON.stringify(evidence, null, 2) + '\n')
JS
  dsh --profile "$profile" --dump-config > "$root/$mode.config.yml"
  [[ $(cat "$root/$mode.config.yml") == *'# == dsh-mbot'* ]]
  ws=$root/$mode-workspace
  printf '%s\n' '- id: mbot' '  config:' "    workspace: '$ws'" '- id: sandbox-policy' '  config:' '    mode: danger-full-access' '- id: approval' '  config:' '    policy: never' '- id: agent-instructions' '  disabled: true' '- insert:' '    - id: mbot-install-probe' "      name: '$root/probe.mjs'" > "$DSH_HOME/profiles/$profile/cordis.patch.yml"
  app_args=()
  if [[ $mode == web-tarball ]]; then app_args=(--no-open --host 127.0.0.1 --port 0); fi
  MBOT_INSTALL_RESULT="$root/$mode.result.json" MBOT_INSTALL_PACKAGE_JSON="$DSH_HOME/profiles/$profile/node_modules/dsh-mbot/package.json" run_logged "$root/$mode.runtime.log" timeout --kill-after=5s 60 dsh --profile "$profile" "${app_args[@]}"
  jq -e '.success and .runtimeCalls==(if .native then 3 else 2 end) and (.output|test("^[0-9]{3,9}")) and (.status.text|contains("todo=1"))' "$root/$mode.result.json" >/dev/null
  jq -e '.registry.schemaVersion==3 and (.registry.conversations|length)==3 and all(.registry.conversations[]; .state=="reserved") and (.registry.bots|length)==1 and .registry.bots[0].name=="Installed Bot" and .registry.bots[0].botId==.registry.selectedBotId' "$root/$mode.result.json" >/dev/null
  if [[ $mode == web-tarball ]]; then jq -e '.native and .registry.bots[0].binding.state=="ready" and (.registry.bots[0].mainSessionId|startswith("session-"))' "$root/$mode.result.json" >/dev/null; fi
  [[ -z $(git -C "$ws" status --porcelain) ]]
  installed_task_id=$(jq -r '.output | rtrimstr("\n")' "$root/$mode.result.json")
  [[ $(git -C "$ws" log -1 --format=%s) == "human: board add $installed_task_id "* ]]
  [[ -x $DSH_HOME/profiles/$profile/node_modules/.bin/mbot && -x $DSH_HOME/profiles/$profile/node_modules/.bin/botctl ]]
  "$DSH_HOME/profiles/$profile/node_modules/.bin/botctl" -C "$ws" lint > "$root/$mode.lint.log"
  if [[ $mode != web-tarball ]]; then
    schema_rc=0
    dsh --profile "$profile" --dump-config-schema > "$root/$mode.schema.json" 2> "$root/$mode.schema.log" || schema_rc=$?
    [[ $schema_rc -eq 0 || $schema_rc -eq 1 ]]
    # DSH 0.3.0-rc.2 exits 1 when any built-in plugin (e.g. upstream-skills) is partial; require complete, zero-diagnostic projection for every dsh-mbot entry.
    jq -e --argjson rc "$schema_rc" '
      (($rc == 0 and .["x-cordis"].complete == true) or ($rc == 1 and .["x-cordis"].complete == false))
      and ([.["x-cordis"].entries[] | select(.name == "dsh-mbot" or (.name | startswith("dsh-mbot/"))) | select(.status == "schema") | .name] | sort) == ["dsh-mbot", "dsh-mbot/ipc", "dsh-mbot/runtime"]
      and ([.["x-cordis"].entries[] | select(.name == "dsh-mbot" or (.name | startswith("dsh-mbot/"))) | select(.status != "schema" and .status != "absent")] | length == 0)
      and ([.["x-cordis"].entries[] | select(.name == "dsh-mbot" or (.name | startswith("dsh-mbot/"))) | .path] as $mbotPaths |
        [.["x-cordis"].diagnostics[] | select(.path as $p | $mbotPaths | index($p) != null)] | length == 0)
      and ([.. | objects | select(.properties?.workspace? != null) | .properties.workspace["x-cordis"].volatile == true] | length > 0 and all)
    ' "$root/$mode.schema.json" >/dev/null
  fi
  if [[ $mode == web-tarball ]]; then
    printf '%s\n' '- insert:' '    - id: mbot-binding-probe' "      name: '$repo/tests/binding-probe.mjs'" > "$DSH_HOME/profiles/$profile/cordis.patch.yml"
    MBOT_BINDING_WS="$root/binding-faults" MBOT_BINDING_RESULT="$root/binding.result.json" run_logged "$root/binding.runtime.log" timeout --kill-after=5s 30 dsh --profile "$profile" "${app_args[@]}"
    jq -e '.success and .bot.binding.state=="ready"' "$root/binding.result.json" >/dev/null
  fi
  run_logged "$root/$mode.remove.log" dsh plugin --profile "$profile" remove dsh-mbot --store-dir "$root/pnpm-store"
  jq -e '.dsh.profile.bundles | index("dsh-mbot") == null' "$DSH_HOME/profiles/$profile/package.json" >/dev/null
  [[ -f $ws/BOARD.md && -z $(git -C "$ws" status --porcelain) ]]
  printf 'Plugin install PASS: %s install/activation/native tool/command/schema/bin/metadata/removal\n' "$mode"
done
