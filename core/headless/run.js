import { runMaintenanceLifecycle } from '../maintenance/lifecycle.js'
// Standalone run/tick transaction, without a Shell orchestration layer.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { accessSync, closeSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join, isAbsolute } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { prepareDream, validateDream, publishDream, dreamUpstream } from '../maintenance/dream.js'
import { repoLockStdio } from '../repo/lock-context.js'
import { withRepoLock } from '../repo/lock.js'
import { safeRepoPathSync, resolveCanonicalPath } from '../repo/index.js'
import { loadWorkspace, renderBootContext, taskPathSync, validateRole } from '../workspace/index.js'
import { checkBoard, parseBoardRows } from '../workspace/lint.js'
import { requireSettledRepository } from '../maintenance/index.js'
import { formatLocalDate } from '../board/index.js'
import { guardParent, markPaused, recordViolation, repoGit, runGuard, snapshotIgnoredFiles } from '../transaction/guard.js'
import { captureSecrets, renderAudit, scrubText, scrubValue } from '../transaction/render.js'
import { failureCount } from './control.js'

export function headlessGrants(value, workspace, frameworkRoot, env = process.env) {
  if (!value) return []
  if (/[\0\r\n]/u.test(value)) throw new Error('MBOT_GRANTS must be a single line')
  const roots = value.split(':'), seen = new Set()
  if (roots.some(path => !path)) throw new Error('MBOT_GRANTS contains an empty path')
  const protectedPaths = [frameworkRoot, workspace, resolveCanonicalPath(env.DSH_HOME || join(env.HOME || homedir(), '.dsh')), resolveCanonicalPath(join(env.HOME || homedir(), '.dsh'))]
  for (const path of roots) {
    if (!isAbsolute(path) || !existsSync(path) || !lstatSync(path).isDirectory()) throw new Error(`grant must be an existing absolute directory: ${path}`)
    if (realpathSync(path) !== path) throw new Error(`grant must use its physical path: ${path}`)
    if (path === '/') throw new Error('cannot grant filesystem root')
    if (protectedPaths.some(protectedPath => path === protectedPath || path.startsWith(protectedPath + '/') || protectedPath.startsWith(path + '/'))) throw new Error(`grant overlaps a protected directory: ${path}`)
    if (seen.has(path)) throw new Error(`duplicate grant: ${path}`)
    seen.add(path)
  }
  return roots
}

function executable(name, env) {
  const candidates = name.includes('/') ? [name] : (env.PATH || '').split(':').map(dir => join(dir || '.', name))
  for (const path of candidates) {
    try { accessSync(path, constants.X_OK); if (lstatSync(realpathSync(path)).isFile()) return realpathSync(path) } catch {}
  }
  throw new Error(`DSH executable not found: ${name}`)
}

async function modelProcess(program, args, workspace, env, scratch, seconds, push = false, signal) {
  const fds = push ? ['ignore', openSync(join(scratch, 'push.log'), 'w', 0o600)] : ['prompt', 'raw.jsonl', 'stderr'].map((name, index) => openSync(join(scratch, name), index ? 'w' : 'r', 0o600))
  if (push) fds.push(fds[1])
  let child, timedOut = false, interrupted = 0, escalation
  const kill = signal => {
    if (!child?.pid) return
    try { process.kill(-child.pid, signal) } catch (error) { if (error.code !== 'ESRCH') throw error }
  }
  const stop = signal => {
    kill(signal)
    escalation ??= setTimeout(() => kill('SIGKILL'), 10000)
  }
  const interrupt = () => { interrupted = 130; stop('SIGINT') }
  const terminate = () => { interrupted = 143; stop('SIGTERM') }
  const abort = () => { interrupted = 143; stop('SIGTERM') }
  let timer
  try {
    child = spawn(program, args, { cwd: workspace, env, detached: true, stdio: push ? [...fds, ...repoLockStdio(workspace).slice(3)] : fds })
    if (signal) { signal.addEventListener('abort', abort, { once: true }); if (signal.aborted) abort() }
    else { process.on('SIGINT', interrupt); process.on('SIGTERM', terminate) }
    timer = setTimeout(() => { timedOut = true; stop('SIGTERM') }, seconds * 1000)
    const result = await new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code, signal) => resolve(code ?? (signal === 'SIGKILL' ? 137 : 143)))
    })
    return timedOut ? 124 : interrupted || result
  } catch (error) {
    writeFileSync(join(scratch, push ? 'push.log' : 'stderr'), `${error.message}\n`)
    return error.code === 'ENOENT' ? 127 : 126
  } finally {
    clearTimeout(timer); clearTimeout(escalation)
    signal?.removeEventListener('abort', abort)
    if (!signal) { process.off('SIGINT', interrupt); process.off('SIGTERM', terminate) }
    // Join the CLI leader, then stop remaining members of its owned process group.
    // This lifecycle cleanup does not establish filesystem isolation for unknown writers.
    kill('SIGKILL')
    for (const fd of new Set(fds.filter(fd => typeof fd === 'number'))) closeSync(fd)
  }
}

function headlessFailureDetail(audit, finalText = '') {
  const parts = []
  const reason = audit.meta.reason
  if (reason && typeof reason === 'object' && reason.kind === 'error') {
    const err = reason.error && typeof reason.error === 'object' ? reason.error : reason
    const code = typeof err.code === 'string' && err.code.trim() ? err.code.trim() : ''
    const message = typeof err.message === 'string' && err.message.trim() ? err.message.trim() : ''
    if (code && message) parts.push(`Error (${code}): ${message}`)
    else if (message) parts.push(`Error: ${message}`)
    else if (code) parts.push(`Error (${code})`)
  }
  if (!parts.length) {
    const errorEvent = audit.cleanEvents.findLast(event => event && typeof event === 'object' && event.type === 'error')
    if (errorEvent) {
      const code = typeof errorEvent.code === 'string' && errorEvent.code.trim() ? errorEvent.code.trim() : ''
      const message = typeof errorEvent.message === 'string' && errorEvent.message.trim() ? errorEvent.message.trim() : ''
      if (code && message) parts.push(`Error (${code}): ${message}`)
      else if (message) parts.push(`Error: ${message}`)
      else if (code) parts.push(`Error (${code})`)
    }
  }
  if (!parts.length && !finalText) {
    const diag = (audit.diagnostics || '').trim()
    if (diag) parts.push(diag.length > 1000 ? `${diag.slice(0, 1000)}...` : diag)
    else if (audit.meta.dsh_exit_code === 124) parts.push('Error: timed out (exit 124)')
  }
  if (!parts.length && audit.meta.violations?.length) {
    parts.push(`Violations: ${audit.meta.violations.map(item => `${item.path} (${item.reason})`).join(', ')}`)
  }
  const detail = parts.join('\n')
  return detail && (!finalText || !finalText.includes(detail)) ? detail : ''
}

export async function runHeadless({ cliWorkspace, frameworkRoot, env = process.env, bot = 'chief', request, task = '', tick = false, dream = false, signal, maintenanceCheck }) {
  if (Object.hasOwn(env, 'MBOT_RUN_ID') && env.MBOT_RUN_ID !== undefined) throw new Error(`nested mbot ${dream ? 'dream' : tick ? 'tick' : 'run'} is forbidden (MBOT_RUN_ID is set)`)
  if (Object.hasOwn(env, 'MBOT_PERMIT_TOKEN') && env.MBOT_PERMIT_TOKEN !== undefined) throw new Error('managed turn permit cannot fall back to a standalone run')
  const { workspace, config } = loadWorkspace({ cliWorkspace, frameworkRoot, env })
  const paused = () => existsSync(safeRepoPathSync(workspace, '.mbot/PAUSED'))
  if (paused()) return { exitCode: 0, stdout: 'Skipped: workspace is PAUSED.\n' }
  try {
    return await withRepoLock(workspace, { signal }, async () => {
      requireSettledRepository(workspace, env, dream ? maintenanceCheck : undefined)
      if (paused()) return { exitCode: 0, stdout: 'Skipped: workspace is PAUSED.\n' }
      const gitDir = realpathSync(repoGit(workspace, ['rev-parse', '--absolute-git-dir']).trim())
      const inode = lstatSync(gitDir)
      const git = (...args) => repoGit(workspace, args, { gitDir })
      if (git('status', '--porcelain').trim()) throw new Error('workspace must be clean before run')
      if (!dream) validateRole(workspace, bot)
      if (!dream && bot === 'human') throw new Error('run requires a bot role')
      if (task) taskPathSync(workspace, task)
      const grants = dream ? [] : headlessGrants(config.MBOT_GRANTS, workspace, frameworkRoot, env)
      if (tick) {
        const board = checkBoard(workspace)
        if (!board.ok) throw new Error(board.errors.join('\n'))
        const rows = parseBoardRows(readFileSync(join(workspace, 'BOARD.md'), 'utf8'))
        task = (rows.find(row => row.state === 'doing') || rows.find(row => row.state === 'todo'))?.id || ''
        if (!task) return { exitCode: 0, stdout: 'Skipped: no todo or doing tasks.\n' }
        taskPathSync(workspace, task)
      }
      const program = executable(config.MBOT_DSH, env)
      const baseHead = git('rev-parse', 'HEAD').trim()
      let baseRef = ''; try { baseRef = git('symbolic-ref', '-q', 'HEAD').trim() } catch {}
      const upstream = dream && config.MBOT_PUSH_AFTER_DREAM === 1 && baseRef ? dreamUpstream(workspace, gitDir, baseRef) : null
      const mode = dream ? 'dream' : 'run'
      const scratch = mkdtempSync(join(tmpdir(), 'mbot-run.'))
      const runId = new Date().toISOString().replace(/[-:]/gu, '').replace(/\.\d{3}Z$/u, 'Z') + `-${mode}-` + randomBytes(2).toString('hex')
      const baseFailures = failureCount(workspace)
      try {
        writeFileSync(join(scratch, 'violations.jsonl'), '')
        const secrets = captureSecrets(workspace, env)
        const prepared = dream ? prepareDream(workspace, frameworkRoot, baseHead, runId, config) : null
        let prompt = dream ? prepared.prompt : scrubText(renderBootContext(workspace, bot, { taskId: task || undefined }), secrets)
        if (!dream) prompt += `\n只通过 botctl 改看板/任务/候选，记忆只读；禁止 git commit 或调用 mbot。\n本次请求：\n<request>\n${request}\n</request>\n\n宿主已授予的外部可写目录（任务还须限定自己的文件范围）：\n`
        if (!dream) for (const path of grants) prompt += path + '\n'
        writeFileSync(join(scratch, 'prompt'), prompt)
        const toolFd = openSync(safeRepoPathSync(workspace, '.mbot/botctl.lock'), constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600); closeSync(toolFd)
        writeFileSync(join(scratch, 'secrets.json'), JSON.stringify(secrets))
        const lockInode = snapshotIgnoredFiles(workspace, scratch, { gitDir })
        const startedAt = new Date().toISOString().replace(/\.\d{3}Z$/u, 'Z'), start = Date.now()
        const childEnv = { ...env, MBOT_RUN_ID: runId, MBOT_WS: workspace, MBOT_MODE: mode, MBOT_BOT: bot, MBOT_DSH: program, MBOT_GRANTS: dream ? '' : config.MBOT_GRANTS, PATH: join(frameworkRoot, 'bin') + ':' + (env.PATH || '') }
        const args = ['--profile', 'headless', '--patch', join(frameworkRoot, dream ? 'patches/dream.yml' : 'patches/run.yml'), ...grants.flatMap(path => ['--add-dir', path]), '--json', '--permission-mode', config.MBOT_HEADLESS_SANDBOX, '--approval-policy', 'never', '-']
        let rc, elapsed, audit, failed, published, pushMessage = '', validating = false
        const raw = () => {
          guardParent(workspace, `.mbot/runs/${runId}.jsonl`)
          for (const [from, suffix] of [['raw.jsonl', 'jsonl'], ['stderr', 'stderr']]) copyFileSync(join(scratch, from), join(workspace, `.mbot/runs/${runId}.${suffix}`))
        }
        try {
          return await runMaintenanceLifecycle({
            execution: 'transaction', failureSettlement: 'recover',
            // The subprocess records cancellation as its actual audited rc;
            // pre-abort already refuses the repository lock before preparation.
            checkCancellation: () => {}, begin: async () => prepared ?? {}, start: async () => {},
            execute: async () => {
              if (prepared?.blocked) {
                writeFileSync(join(scratch, 'stderr'), 'Dream input budget cannot fit a complete line; increase MBOT_DREAM_MAX_BYTES.\n')
                writeFileSync(join(scratch, 'raw.jsonl'), JSON.stringify({ type: 'final', reason: { kind: 'error' }, text: 'Input budget too small' }) + '\n')
                mkdirSync(join(workspace, 'dream-reports'), { recursive: true })
                copyFileSync(join(scratch, 'stderr'), safeRepoPathSync(workspace, prepared.report))
                recordViolation(scratch, 'inbox', 'input_budget_too_small'); rc = 1
              } else rc = await modelProcess(program, args, workspace, childEnv, scratch, config.MBOT_TIMEOUT, false, signal)
              elapsed = Date.now() - start
            },
            plan: async () => {
              validating = true
              const current = lstatSync(gitDir)
              if (current.dev !== inode.dev || current.ino !== inode.ino || realpathSync(gitDir) !== gitDir) throw new Error('Git directory replaced during run')
              const { observedHead } = runGuard({ workspace, scratch, baseHead, baseRef, gitDir, lockInode, boardMaxLines: config.MBOT_BOARD_MAX_LINES, mode, dreamReport: prepared?.report || '' })
              if (dream) validateDream(workspace, scratch, baseHead, prepared.report, config)
              audit = renderAudit({ workspace, scratch, runId, mode, bot, task, request, elapsed, rc, baseHead, observedHead, startedAt, secrets, grants: scrubValue(grants, secrets), sandboxMode: config.MBOT_HEADLESS_SANDBOX, recordViolation })
              raw()
              failed = !audit.meta.success
              if (dream) published = publishDream(workspace, scratch, baseHead, prepared, audit, failed, secrets)
              else {
                const day = formatLocalDate(), transcript = `transcripts/${day}/${runId}.md`, meta = `transcripts/${day}/${runId}.meta.json`
                safeRepoPathSync(workspace, transcript); safeRepoPathSync(workspace, meta)
                mkdirSync(join(workspace, 'transcripts', day), { recursive: true })
                copyFileSync(join(scratch, 'transcript.md'), join(workspace, transcript)); copyFileSync(join(scratch, 'meta.json'), join(workspace, meta))
                published = { record: transcript, prefix: `run(${bot})`, paths: ['BOARD.md', 'tasks', 'inbox', transcript, meta] }
              }
            },
            commit: async () => {
              git('add', '-A', '--', ...published.paths)
              try { git('commit', '-q', '-m', `${published.prefix}: ${runId} ${audit.meta.summary}`) }
              catch { markPaused(workspace, 'Commit failed; review the preserved workspace changes.'); failed = true }
            },
            publish: async () => {
              const failures = failed ? baseFailures + 1 : 0
              writeFileSync(safeRepoPathSync(workspace, '.mbot/failures'), failures + '\n')
              if (failures >= 3) markPaused(workspace, `Automatically paused after ${failures} consecutive failed runs.`)
              if (dream && !failed && config.MBOT_PUSH_AFTER_DREAM === 1) {
                let pushRc = 128, attempted = false
                const current = baseRef ? dreamUpstream(workspace, gitDir, baseRef) : null
                if (upstream?.urls && upstream.ref && JSON.stringify(current) === JSON.stringify(upstream)) {
                  attempted = true
                  pushRc = await modelProcess('git', [`--git-dir=${gitDir}`, `--work-tree=${workspace}`, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', 'push', upstream.remote, `${baseRef}:${upstream.ref}`], workspace,
                    { ...env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never' }, scratch, config.MBOT_PUSH_TIMEOUT, true, signal)
                } else writeFileSync(join(scratch, 'push.log'), 'Push skipped: no prepared upstream or upstream changed.\n')
                const logPath = `.mbot/runs/${runId}.push.log`
                writeFileSync(safeRepoPathSync(workspace, logPath), scrubText(readFileSync(join(scratch, 'push.log'), 'utf8'), secrets))
                writeFileSync(safeRepoPathSync(workspace, `.mbot/runs/${runId}.push.json`), JSON.stringify(scrubValue({ run_id: runId, remote: upstream?.remote || '', ref: upstream?.ref || '', attempted, exit_code: pushRc, success: pushRc === 0 }, secrets)) + '\n')
                pushMessage = pushRc ? `Push failed/skipped (exit ${pushRc}); local dream commit retained. Log: ${workspace}/${logPath}\n` : 'Pushed successful dream to configured upstream.\n'
              }
            },
            refresh: async () => {}, finish: async () => {}, close: async () => {},
            result: () => {
              const final = audit.cleanEvents.findLast(event => event.type === 'final')?.text || ''
              const detail = failed ? headlessFailureDetail(audit, final) : ''
              const sandboxWarning = audit.meta.sandbox_degraded
                ? `Warning: sandbox backend unavailable (mode=${config.MBOT_HEADLESS_SANDBOX}); bash tool degraded (${audit.meta.sandbox_degraded_calls || 1} blocked call(s)). Install bubblewrap/Landlock or explicitly set MBOT_HEADLESS_SANDBOX=danger-full-access if host isolation is managed externally.\n`
                : ''
              return {
                exitCode: failed ? 1 : 0,
                stdout: pushMessage
                  + sandboxWarning
                  + (final ? final + '\n' : '')
                  + (detail ? detail + '\n' : '')
                  + `${mode} ${runId}: success=${failed ? 0 : 1}; record=${workspace}/${published.record}\n`,
              }
            },
          })
        } catch (error) {
          if (!validating) throw error
          raw()
          writeFileSync(safeRepoPathSync(workspace, '.mbot/failures'), baseFailures + 1 + '\n')
          markPaused(workspace, 'Host validation failed; inspect raw logs and workspace before resuming.')
          throw new Error('host validation failed; raw logs preserved; workspace PAUSED', { cause: error })
        }
      } finally { rmSync(scratch, { recursive: true, force: true }) }
    })
  } catch (error) {
    if (error.code === 'MBOT_LOCK_BUSY') return { exitCode: 0, stdout: 'Skipped: another run is active.\n' }
    throw error
  }
}
