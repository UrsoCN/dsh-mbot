// Pure Node BOARD.md, tasks/, and inbox/ mutations with rollback transactions.
import { appendFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isSingleLine, runFileTransaction, safeRepoPathSync } from '../repo/index.js'
import { taskPathSync, validateRole } from '../workspace/index.js'
import { checkBoard, checkBudget, parseBoardRows } from '../workspace/lint.js'

const VALID_STATES = new Set(['todo', 'doing', 'blocked', 'done'])

export function formatLocalDate(now = new Date()) {
  const year = String(now.getFullYear()).padStart(4, '0')
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

export function formatUtcTimestamp(now = new Date()) {
  return now.toISOString().replace(/\.\d{3}Z$/u, 'Z')
}

export function assertResultSection(filePath) {
  const content = readFileSync(filePath, 'utf8')
  let lastHeading = ''
  for (const line of content.split('\n')) {
    if (line.startsWith('## ')) lastHeading = line
  }
  if (lastHeading !== '## 执行记录 / 结果') {
    throw new Error('task must end with 执行记录 / 结果 section')
  }
}

function collectTaskIds(dir) {
  const ids = []
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) }
  catch { return ids }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      ids.push(...collectTaskIds(full))
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      const stem = entry.name.slice(0, -3)
      if (/^[0-9]{3,9}$/u.test(stem)) ids.push(Number.parseInt(stem, 10))
    }
  }
  return ids
}

function appendResultBlock(filePath, actor, runId, body, now = new Date()) {
  const quoted = body.split('\n').map(line => `> ${line}`).join('\n')
  const suffix = `\n### ${formatUtcTimestamp(now)} [by: ${actor}; run: ${runId}]\n\n${quoted}\n`
  appendFileSync(filePath, suffix, 'utf8')
}

function assertBoardValid(workspace) {
  const result = checkBoard(workspace)
  if (!result.ok) throw new Error(result.errors.join('\n').replace(/^mbot: /u, ''))
  return result.rows
}

export function showBoard(workspace, { status } = {}) {
  const rows = assertBoardValid(workspace)
  if (status === undefined) {
    return readFileSync(safeRepoPathSync(workspace, 'BOARD.md'), 'utf8')
  }
  if (!VALID_STATES.has(status)) throw new Error(`invalid state: ${status}`)
  const lines = ['# 看板', '', '| id | 状态 | owner | 摘要 | 更新 |', '|---|---|---|---|---|']
  for (const row of rows) {
    if (row.state === status) {
      lines.push(`| ${row.id} | ${row.state} | ${row.owner} | ${row.title} | ${row.updated} |`)
    }
  }
  return lines.join('\n') + '\n'
}

export function addBoardTask(workspace, { title, owner = 'chief', boardMaxLines, inRun = false, env = process.env, now = new Date() }) {
  if (!isSingleLine(title) || !title.trim()) throw new Error('summary must be a nonempty single line')
  validateRole(workspace, owner)
  assertBoardValid(workspace)
  const templatePath = safeRepoPathSync(workspace, 'tasks/_template.md')
  assertResultSection(templatePath)

  const existingIds = collectTaskIds(safeRepoPathSync(workspace, 'tasks'))
  const max = existingIds.reduce((acc, n) => (n > acc ? n : acc), 0)
  if (max >= 999999999) throw new Error('task id space exhausted')
  const id = String(max + 1).padStart(3, '0')
  const today = formatLocalDate(now)
  const tableTitle = title.replaceAll('|', '&#124;')
  const relTask = `tasks/${id}.md`

  runFileTransaction(workspace, { prefix: 'human', message: `board add ${id} ${title}`, paths: ['BOARD.md', relTask], inRun, env }, () => {
    const template = readFileSync(templatePath, 'utf8')
    const header = `# ${id} ${title}\n\n- owner: ${owner}\n- 状态: todo\n- 创建: ${today}\n- 更新: ${today}\n\n`
    writeFileSync(join(workspace, relTask), header + template, 'utf8')
    const boardPath = join(workspace, 'BOARD.md')
    const boardRaw = readFileSync(boardPath, 'utf8')
    const prefix = boardRaw.length > 0 && !boardRaw.endsWith('\n') ? '\n' : ''
    appendFileSync(boardPath, `${prefix}| ${id} | todo | ${owner} | ${tableTitle} | ${today} |\n`, 'utf8')
    assertBoardValid(workspace)
    const budgetErr = checkBudget(workspace, 'BOARD.md', boardMaxLines, 'lines')
    if (budgetErr) throw new Error(budgetErr)
  })
  return id
}

export function setBoardTask(workspace, { id, state, owner = '', reason = '', actor = 'human', runId = 'human', inRun = false, env = process.env, now = new Date() }) {
  if (!VALID_STATES.has(state)) throw new Error(`invalid state: ${state}`)
  if (state === 'blocked' && !reason.trim()) throw new Error('blocked requires --reason "explanation"')
  if (reason && !isSingleLine(reason)) throw new Error('reason must be a single line')
  const taskFile = taskPathSync(workspace, id)
  assertResultSection(taskFile)
  const rows = assertBoardValid(workspace)
  const row = rows.find(item => item.id === id)
  if (!row) throw new Error(`task is not on BOARD.md: ${id}`)
  const nextOwner = owner || row.owner
  validateRole(workspace, nextOwner)
  if (row.state === state && row.owner === nextOwner && !reason) {
    return { id, state, changed: false }
  }

  const today = formatLocalDate(now)
  runFileTransaction(workspace, { prefix: 'human', message: `board set ${id} ${state}`, paths: ['BOARD.md', `tasks/${id}.md`], inRun, env }, () => {
    const boardPath = join(workspace, 'BOARD.md')
    const boardText = readFileSync(boardPath, 'utf8')
    const updatedBoard = boardText.split('\n').map(line => {
      const parts = line.split('|')
      if (parts.length === 7 && parts[1].trim() === id) {
        parts[2] = ` ${state} `
        parts[3] = ` ${nextOwner} `
        parts[5] = ` ${today} `
        return parts.join('|')
      }
      return line
    }).join('\n')
    const tmpBoard = join(workspace, `.mbot/board.${process.pid}.${Date.now()}.tmp`)
    writeFileSync(tmpBoard, updatedBoard, 'utf8')
    renameSync(tmpBoard, boardPath)

    const taskText = readFileSync(taskFile, 'utf8')
    const updatedTask = taskText.split('\n').map(line => {
      if (line.startsWith('- owner: ')) return `- owner: ${nextOwner}`
      if (line.startsWith('- 状态: ')) return `- 状态: ${state}`
      if (line.startsWith('- 更新: ')) return `- 更新: ${today}`
      return line
    }).join('\n')
    const tmpTask = join(workspace, `.mbot/task.${process.pid}.${Date.now()}.tmp`)
    writeFileSync(tmpTask, updatedTask, 'utf8')
    renameSync(tmpTask, taskFile)

    if (reason) appendResultBlock(taskFile, actor, runId, `[${state}] ${reason}`, now)
    assertBoardValid(workspace)
  })
  return { id, state, changed: true }
}

export function showTask(workspace, id) {
  return readFileSync(taskPathSync(workspace, id), 'utf8')
}

export function appendTaskResult(workspace, { id, actor = 'human', runId = 'human', body, inRun = false, env = process.env, now = new Date() }) {
  const taskFile = taskPathSync(workspace, id)
  validateRole(workspace, actor)
  assertResultSection(taskFile)
  if (typeof body !== 'string' || !body.trim()) throw new Error('result must not be empty')
  if (!isSingleLine(runId)) throw new Error('invalid run id')
  // Match Bash `body=$(cat)` which strips trailing newlines before piping to sed.
  const normalizedBody = body.replace(/\n+$/u, '')
  runFileTransaction(workspace, { prefix: 'human', message: `task result ${id} (${actor})`, paths: [`tasks/${id}.md`], inRun, env }, () => {
    appendResultBlock(taskFile, actor, runId, normalizedBody, now)
  })
  return id
}

export const REMEMBER_KINDS = Object.freeze(['fact', 'insight'])

export function parseRememberArgs(args, defaultActor = 'human') {
  if (!Array.isArray(args) || args.length < 1) {
    throw new Error('usage: botctl remember "fact" [--as bot] [--task id] | --kind insight --before <text> --evidence <text> --after <text> --salience <1-5> [--topic label] [--as bot] [--task id]')
  }
  let fact = ''
  let kind = 'fact'
  let before = ''
  let evidence = ''
  let after = ''
  let salience = null
  let topic = ''
  let actor = defaultActor
  let taskId = ''
  let i = 0
  if (!args[0].startsWith('--')) {
    fact = args[0]
    i = 1
  }
  for (; i < args.length; i += 2) {
    const flag = args[i]
    if (i + 1 >= args.length) throw new Error('option requires a value')
    const val = args[i + 1]
    if (flag === '--as') actor = val
    else if (flag === '--task') taskId = val
    else if (flag === '--kind') kind = val
    else if (flag === '--before') before = val
    else if (flag === '--evidence') evidence = val
    else if (flag === '--after') after = val
    else if (flag === '--salience') {
      if (!/^[1-5]$/u.test(val)) throw new Error('salience must be an integer between 1 and 5')
      salience = Number(val)
    } else if (flag === '--topic') topic = val
    else throw new Error(`unknown option: ${flag}`)
  }
  if (!REMEMBER_KINDS.includes(kind)) throw new Error(`kind must be one of ${REMEMBER_KINDS.join(', ')}`)
  if (kind === 'fact') {
    if (before || evidence || after || salience !== null || topic) {
      throw new Error('before/evidence/after/salience/topic require --kind insight')
    }
    if (!fact) throw new Error('fact must be a nonempty single line')
  } else {
    if (fact) throw new Error('insight remember uses --before/--evidence/--after/--salience instead of positional fact')
    if (!before || !evidence || !after || salience === null) {
      throw new Error('insight requires --before, --evidence, --after, and --salience (1-5)')
    }
  }
  return { kind, fact, before, evidence, after, salience, topic, actor, taskId }
}

export function appendRememberCandidate(workspace, {
  kind = 'fact',
  fact = '',
  before = '',
  evidence = '',
  after = '',
  salience = null,
  topic = '',
  actor = 'human',
  taskId = '',
  runId = 'human',
  inRun = false,
  env = process.env,
  now = new Date(),
}) {
  if (!REMEMBER_KINDS.includes(kind)) throw new Error(`kind must be one of ${REMEMBER_KINDS.join(', ')}`)
  if (!isSingleLine(runId)) throw new Error('invalid run id')
  validateRole(workspace, actor)
  if (taskId) taskPathSync(workspace, taskId)
  let body
  if (kind === 'fact') {
    if (!isSingleLine(fact) || !fact.trim()) throw new Error('fact must be a nonempty single line')
    body = fact
  } else {
    for (const [label, value] of [['before', before], ['evidence', evidence], ['after', after]]) {
      if (!isSingleLine(value) || !value.trim()) throw new Error(`${label} must be a nonempty single line`)
    }
    if (!Number.isSafeInteger(salience) || salience < 1 || salience > 5) {
      throw new Error('salience must be an integer between 1 and 5')
    }
    if (topic) {
      if (!isSingleLine(topic) || !topic.trim() || /[|\[\]]/u.test(topic)) {
        throw new Error('topic must be a single line without |, [, or ]')
      }
    }
    const cleanTopic = topic ? topic.trim() : ''
    const tag = cleanTopic ? `insight|salience=${salience}|topic=${cleanTopic}` : `insight|salience=${salience}`
    body = `[${tag}] before: ${before.trim()} | evidence: ${evidence.trim()} | after: ${after.trim()}`
  }
  const inboxDir = safeRepoPathSync(workspace, 'inbox')
  const rel = `inbox/${formatLocalDate(now)}.md`
  runFileTransaction(workspace, { prefix: 'human', message: `remember (${actor})`, paths: [rel], inRun, env }, () => {
    mkdirSync(inboxDir, { recursive: true })
    const line = `- ${body} [by: ${actor}; run: ${runId}; task: ${taskId || '-'}; at: ${formatUtcTimestamp(now)}]\n`
    appendFileSync(join(workspace, rel), line, 'utf8')
  })
  return rel
}

export function getBoardRow(workspace, id) {
  const boardPath = safeRepoPathSync(workspace, 'BOARD.md')
  const info = lstatSync(boardPath)
  if (!info.isFile()) throw new Error('BOARD.md is not a regular file')
  return parseBoardRows(readFileSync(boardPath, 'utf8')).find(row => row.id === id) ?? null
}
