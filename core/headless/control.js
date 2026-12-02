// Standalone owner controls. Model execution is migrated separately.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { gitSync, isSingleLine, runFileTransaction, safeRepoPathSync } from '../repo/index.js'
import { acquireFlock, withRepoLock } from '../repo/lock.js'
import { withRepoDescriptors } from '../repo/lock-context.js'
import { requireSettledRepository } from '../maintenance/index.js'
import { checkBoard, countChars, countLines, parseBoardRows } from '../workspace/lint.js'
import { formatLocalDate } from '../board/index.js'

const file = (workspace, relative) => safeRepoPathSync(workspace, relative)
const read = (workspace, relative) => readFileSync(file(workspace, relative), 'utf8')

export function failureCount(workspace) {
  const path = file(workspace, '.mbot/failures')
  const value = existsSync(path) ? readFileSync(path, 'utf8').replace(/\n+$/u, '') : '0'
  if (!/^[0-9]{1,8}$/u.test(value)) throw new Error('invalid failure counter')
  return Number(value)
}

export function headlessStatus(workspace, config) {
  let output = `Workspace: ${workspace}\nConsecutive failures: ${failureCount(workspace)}\n`
  const paused = file(workspace, '.mbot/PAUSED')
  output += `PAUSED: ${existsSync(paused) ? readFileSync(paused, 'utf8').replace(/\n+$/u, '') : 'no'}\n`
  let latest, modified = -Infinity
  const inspect = relative => {
    const path = file(workspace, relative), info = lstatSync(path)
    if (!info.isFile()) throw new Error('Unsafe status audit file')
    if (info.mtimeMs > modified) { latest = relative; modified = info.mtimeMs }
  }
  const transcripts = file(workspace, 'transcripts')
  if (existsSync(transcripts)) for (const day of readdirSync(transcripts).sort()) {
    const path = file(workspace, `transcripts/${day}`)
    if (!lstatSync(path).isDirectory()) continue
    for (const name of readdirSync(path).sort()) if (name.endsWith('.meta.json')) inspect(`transcripts/${day}/${name}`)
  }
  const reports = file(workspace, 'dream-reports')
  if (existsSync(reports)) for (const name of readdirSync(reports).sort()) if (name.endsWith('.meta.json')) inspect(`dream-reports/${name}`)
  if (latest) {
    const meta = JSON.parse(read(workspace, latest))
    output += `Latest: ${meta.run_id} success=${meta.success}${typeof meta.outcome === 'string' ? ` outcome=${meta.outcome}` : ''}\n`
    const push = file(workspace, `.mbot/runs/${meta.run_id}.push.json`)
    if (existsSync(push)) {
      const value = JSON.parse(readFileSync(push, 'utf8'))
      output += `Latest push: attempted=${value.attempted} success=${value.success} exit=${value.exit_code}\n`
    }
  } else output += 'Latest: none\n'
  const counts = { todo: 0, doing: 0, blocked: 0, done: 0 }
  for (const row of parseBoardRows(read(workspace, 'BOARD.md'))) counts[row.state]++
  output += `Board: todo=${counts.todo} doing=${counts.doing} blocked=${counts.blocked} done=${counts.done}\n`
  const memories = ['MEMORY.md']
  for (const role of readdirSync(file(workspace, 'bots')).sort()) {
    const relative = `bots/${role}/MEMORY.md`
    if (existsSync(file(workspace, relative))) memories.push(relative)
  }
  for (const relative of memories) {
    const text = read(workspace, relative)
    output += `${relative}: ${countLines(text)} lines/${config.MBOT_MEMORY_MAX_LINES}, ${countChars(text)} characters/${config.MBOT_MEMORY_MAX_CHARS}\n`
  }
  return output
}

export function pauseHeadless(workspace, reason = 'Paused by human') {
  if (!isSingleLine(reason)) throw new Error('pause reason must be a single line')
  writeFileSync(file(workspace, '.mbot/PAUSED'), reason + '\n', { mode: 0o600 })
  return 'Paused. Current run may finish; future runs will skip.\n'
}

export async function resumeHeadless(workspace, { env = process.env } = {}) {
  return withRepoLock(workspace, { busyMessage: 'a run is active; resume after it finishes' }, async () => {
    requireSettledRepository(workspace, env)
    rmSync(file(workspace, '.mbot/PAUSED'), { force: true })
    writeFileSync(file(workspace, '.mbot/failures'), '0\n', { mode: 0o600 })
    return 'Resumed; consecutive failures reset.\n'
  })
}

export async function archiveHeadless(workspace, { env = process.env, now = new Date() } = {}) {
  if (existsSync(file(workspace, '.mbot/PAUSED'))) return 'Skipped: workspace is PAUSED.\n'
  try {
    return await withRepoLock(workspace, {}, async dataLock => {
      requireSettledRepository(workspace, env)
      const toolLock = await acquireFlock(file(workspace, '.mbot/botctl.lock'), { nonBlocking: false, cwd: workspace })
      try {
        return await withRepoDescriptors(workspace, [...dataLock.descriptors, ...toolLock.descriptors], () => {
          if (gitSync(workspace, ['status', '--porcelain'], { env }).trim()) throw new Error('workspace must be clean before archive')
          const checked = checkBoard(workspace)
          if (!checked.ok) throw new Error(checked.errors.join('\n'))
          const ids = parseBoardRows(read(workspace, 'BOARD.md')).filter(row => row.state === 'done').map(row => row.id)
          if (!ids.length) return 'Skipped: no done tasks to archive.\n'
          const month = formatLocalDate(now).slice(0, 7), paths = ['BOARD.md']
          for (const id of ids) {
            const dest = file(workspace, `tasks/archive/${month}/${id}.md`)
            try { lstatSync(dest); throw new Error(`archive destination exists: ${dest}`) } catch (error) { if (error.code !== 'ENOENT') throw error }
            paths.push(`tasks/${id}.md`, `tasks/archive/${month}/${id}.md`)
          }
          mkdirSync(file(workspace, `tasks/archive/${month}`), { recursive: true })
          runFileTransaction(workspace, { prefix: 'chore(archive)', message: `archive ${ids.length} done tasks`, paths, env }, () => {
            for (const id of ids) renameSync(file(workspace, `tasks/${id}.md`), file(workspace, `tasks/archive/${month}/${id}.md`))
            const board = read(workspace, 'BOARD.md').split('\n').filter(line => {
              const cells = line.split('|').map(cell => cell.trim())
              return !(cells.length === 7 && cells[2] === 'done')
            }).join('\n')
            writeFileSync(file(workspace, 'BOARD.md'), board)
            const result = checkBoard(workspace)
            if (!result.ok) throw new Error(result.errors.join('\n'))
          })
          return `Archived ${ids.length} task(s) into tasks/archive/${month}\n`
        })
      } finally { await toolLock.release() }
    })
  } catch (error) {
    if (error.code === 'MBOT_LOCK_BUSY') return 'Skipped: another run is active.\n'
    throw error
  }
}
