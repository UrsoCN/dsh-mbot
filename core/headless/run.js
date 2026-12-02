// Standalone run/tick transaction, without a Shell orchestration layer.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { accessSync, closeSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join, isAbsolute } from 'node:path'
import { homedir, tmpdir } from 'node:os'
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

async function modelProcess(program, args, workspace, env, scratch, seconds) {
  const fds = ['prompt', 'raw.jsonl', 'stderr'].map((name, index) => openSync(join(scratch, name), index ? 'w' : 'r', 0o600))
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
  let timer
  try {
    child = spawn(program, args, { cwd: workspace, env, detached: true, stdio: fds })
    process.on('SIGINT', interrupt); process.on('SIGTERM', terminate)
    timer = setTimeout(() => { timedOut = true; stop('SIGTERM') }, seconds * 1000)
    const result = await new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code, signal) => resolve(code ?? (signal === 'SIGKILL' ? 137 : 143)))
    })
    return timedOut ? 124 : interrupted || result
  } catch (error) {
    writeFileSync(join(scratch, 'stderr'), `${error.message}\n`)
    return error.code === 'ENOENT' ? 127 : 126
  } finally {
    clearTimeout(timer); clearTimeout(escalation)
    process.off('SIGINT', interrupt); process.off('SIGTERM', terminate)
    // Join the CLI leader, then stop remaining members of its owned process group.
    // This lifecycle cleanup does not establish filesystem isolation for unknown writers.
    kill('SIGKILL')
    for (const fd of fds) closeSync(fd)
  }
}

export async function runHeadless({ cliWorkspace, frameworkRoot, env = process.env, bot = 'chief', request, task = '', tick = false }) {
  if (Object.hasOwn(env, 'MBOT_RUN_ID') && env.MBOT_RUN_ID !== undefined) throw new Error(`nested mbot ${tick ? 'tick' : 'run'} is forbidden (MBOT_RUN_ID is set)`)
  if (Object.hasOwn(env, 'MBOT_PERMIT_TOKEN') && env.MBOT_PERMIT_TOKEN !== undefined) throw new Error('managed turn permit cannot fall back to a standalone run')
  const { workspace, config } = loadWorkspace({ cliWorkspace, frameworkRoot, env })
  const paused = () => existsSync(safeRepoPathSync(workspace, '.mbot/PAUSED'))
  if (paused()) return { exitCode: 0, stdout: 'Skipped: workspace is PAUSED.\n' }
  try {
    return await withRepoLock(workspace, {}, async () => {
      requireSettledRepository(workspace, env)
      if (paused()) return { exitCode: 0, stdout: 'Skipped: workspace is PAUSED.\n' }
      const gitDir = realpathSync(repoGit(workspace, ['rev-parse', '--absolute-git-dir']).trim())
      const inode = lstatSync(gitDir)
      const git = (...args) => repoGit(workspace, args, { gitDir })
      if (git('status', '--porcelain').trim()) throw new Error('workspace must be clean before run')
      validateRole(workspace, bot)
      if (bot === 'human') throw new Error('run requires a bot role')
      if (task) taskPathSync(workspace, task)
      const grants = headlessGrants(config.MBOT_GRANTS, workspace, frameworkRoot, env)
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
      const scratch = mkdtempSync(join(tmpdir(), 'mbot-run.'))
      const runId = new Date().toISOString().replace(/[-:]/gu, '').replace(/\.\d{3}Z$/u, 'Z') + '-run-' + randomBytes(2).toString('hex')
      const baseFailures = failureCount(workspace)
      try {
        writeFileSync(join(scratch, 'violations.jsonl'), '')
        const secrets = captureSecrets(workspace, env)
        let prompt = scrubText(renderBootContext(workspace, bot, { taskId: task || undefined }), secrets)
        prompt += `\n只通过 botctl 改看板/任务/候选，记忆只读；禁止 git commit 或调用 mbot。\n本次请求：\n<request>\n${request}\n</request>\n\n宿主已授予的外部可写目录（任务还须限定自己的文件范围）：\n`
        for (const path of grants) prompt += path + '\n'
        writeFileSync(join(scratch, 'prompt'), prompt)
        const toolFd = openSync(safeRepoPathSync(workspace, '.mbot/botctl.lock'), constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600); closeSync(toolFd)
        writeFileSync(join(scratch, 'secrets.json'), JSON.stringify(secrets))
        const lockInode = snapshotIgnoredFiles(workspace, scratch, { gitDir })
        const startedAt = new Date().toISOString().replace(/\.\d{3}Z$/u, 'Z'), start = Date.now()
        const childEnv = { ...env, MBOT_RUN_ID: runId, MBOT_WS: workspace, MBOT_MODE: 'run', MBOT_BOT: bot, MBOT_GRANTS: config.MBOT_GRANTS, PATH: join(frameworkRoot, 'bin') + ':' + (env.PATH || '') }
        const args = ['--profile', 'headless', '--patch', join(frameworkRoot, 'patches/run.yml'), ...grants.flatMap(path => ['--add-dir', path]), '--json', '--permission-mode', 'workspace-write', '--approval-policy', 'never', '-']
        const rc = await modelProcess(program, args, workspace, childEnv, scratch, config.MBOT_TIMEOUT)
        const elapsed = Date.now() - start
        const raw = () => {
          guardParent(workspace, `.mbot/runs/${runId}.jsonl`)
          for (const [from, suffix] of [['raw.jsonl', 'jsonl'], ['stderr', 'stderr']]) copyFileSync(join(scratch, from), join(workspace, `.mbot/runs/${runId}.${suffix}`))
        }
        try {
          const current = lstatSync(gitDir)
          if (current.dev !== inode.dev || current.ino !== inode.ino || realpathSync(gitDir) !== gitDir) throw new Error('Git directory replaced during run')
          const { observedHead } = runGuard({ workspace, scratch, baseHead, baseRef, gitDir, lockInode, boardMaxLines: config.MBOT_BOARD_MAX_LINES })
          const audit = renderAudit({ workspace, scratch, runId, bot, task, request, elapsed, rc, baseHead, observedHead, startedAt, secrets, grants: scrubValue(grants, secrets), recordViolation })
          raw()
          const day = formatLocalDate(), transcript = `transcripts/${day}/${runId}.md`, meta = `transcripts/${day}/${runId}.meta.json`
          safeRepoPathSync(workspace, transcript); safeRepoPathSync(workspace, meta)
          mkdirSync(join(workspace, 'transcripts', day), { recursive: true })
          copyFileSync(join(scratch, 'transcript.md'), join(workspace, transcript)); copyFileSync(join(scratch, 'meta.json'), join(workspace, meta))
          git('add', '-A', '--', 'BOARD.md', 'tasks', 'inbox', transcript, meta)
          let failed = !audit.meta.success
          try { git('commit', '-q', '-m', `run(${bot}): ${runId} ${audit.meta.summary}`) }
          catch { markPaused(workspace, 'Commit failed; review the preserved workspace changes.'); failed = true }
          const failures = failed ? baseFailures + 1 : 0
          writeFileSync(safeRepoPathSync(workspace, '.mbot/failures'), failures + '\n')
          if (failures >= 3) markPaused(workspace, `Automatically paused after ${failures} consecutive failed runs.`)
          const final = audit.cleanEvents.findLast(event => event.type === 'final')?.text
          return { exitCode: failed ? 1 : 0, stdout: (final ? final + '\n' : '') + `run ${runId}: success=${failed ? 0 : 1}; record=${workspace}/${transcript}\n` }
        } catch (error) {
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
