// Pure Node workspace lint, board format/consistency check, budget checks, and wikilink validation.
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { safeRepoPathSync } from '../repo/index.js'
import { taskPathSync, validateRole } from './index.js'

const VALID_STATES = new Set(['todo', 'doing', 'blocked', 'done'])

/** Match awk `END{print NR+0}` line count semantics. */
export function countLines(text) {
  if (!text) return 0
  let lines = 0
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) lines++
  }
  return text.endsWith('\n') ? lines : lines + 1
}

/** Match `LC_ALL=C.UTF-8 wc -m` Unicode code point count. */
export function countChars(text) {
  let count = 0
  for (const _ of text) count++
  return count
}

export function parseBoardRows(boardText) {
  const rows = []
  for (const line of boardText.split('\n')) {
    const parts = line.split('|')
    if (parts.length !== 7) continue
    const cols = parts.slice(1, 6).map(cell => cell.trim())
    if (/^[0-9]{3,}$/u.test(cols[0])) {
      rows.push({ id: cols[0], state: cols[1], owner: cols[2], title: cols[3], updated: cols[4] })
    }
  }
  return rows
}

export function checkBoard(workspace) {
  const errors = []
  const boardPath = safeRepoPathSync(workspace, 'BOARD.md')
  const text = readFileSync(boardPath, 'utf8')
  const rawLines = text.endsWith('\n') ? text.slice(0, -1).split('\n') : (text ? text.split('\n') : [])
  let stage = 0
  let formatBad = false
  const seen = new Set()
  const parsedRows = []
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i]
    const lineNo = i + 1
    if (/^[ \t]*$/u.test(line)) continue
    if (line === '# 看板' && stage === 0) continue
    if (stage === 0) {
      if (line !== '| id | 状态 | owner | 摘要 | 更新 |') {
        errors.push(`BOARD.md:${lineNo}: invalid board header`)
        formatBad = true
      }
      stage = 1
      continue
    }
    if (stage === 1) {
      if (line !== '|---|---|---|---|---|') {
        errors.push(`BOARD.md:${lineNo}: invalid board separator`)
        formatBad = true
      }
      stage = 2
      continue
    }
    const parts = line.split('|')
    if (parts.length !== 7 || parts[0].trim() !== '' || parts[6].trim() !== '') {
      errors.push(`BOARD.md:${lineNo}: expected five table columns`)
      formatBad = true
      continue
    }
    const id = parts[1].trim()
    const state = parts[2].trim()
    const owner = parts[3].trim()
    const title = parts[4].trim()
    const date = parts[5].trim()
    if (!/^[0-9]{3,}$/u.test(id) || id.length > 9 || Number(id) === 0) {
      errors.push(`BOARD.md:${lineNo}: invalid task id`)
      formatBad = true
    }
    if (seen.has(id)) {
      errors.push(`BOARD.md:${lineNo}: duplicate task id ${id}`)
      formatBad = true
    }
    seen.add(id)
    if (!VALID_STATES.has(state)) {
      errors.push(`BOARD.md:${lineNo}: invalid state ${state}`)
      formatBad = true
    }
    if (!/^[a-z][a-z0-9_-]*$/u.test(owner) || !title) {
      errors.push(`BOARD.md:${lineNo}: invalid owner or empty summary`)
      formatBad = true
    }
    if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/u.test(date)) {
      errors.push(`BOARD.md:${lineNo}: invalid update date`)
      formatBad = true
    }
    parsedRows.push({ id, state, owner, title, updated: date })
  }
  if (stage !== 2) {
    errors.push(`BOARD.md:${rawLines.length}: missing board table`)
    formatBad = true
  }
  if (formatBad) return { ok: false, errors, rows: parsedRows }

  for (const row of parsedRows) {
    let taskFile
    try {
      taskFile = taskPathSync(workspace, row.id)
      validateRole(workspace, row.owner)
    } catch (error) {
      return { ok: false, errors: [`mbot: ${error.message}`], rows: parsedRows }
    }
    const content = readFileSync(taskFile, 'utf8')
    const ownerLines = content.split('\n').filter(line => line.startsWith('- owner: ')).map(line => line.slice(9))
    const actualOwner = ownerLines.join('\n')
    if (actualOwner !== row.owner) {
      return { ok: false, errors: [`mbot: tasks/${row.id}.md: owner disagrees with BOARD.md`], rows: parsedRows }
    }
    const stateLines = content.split('\n').filter(line => line.startsWith('- 状态: ')).map(line => line.slice(6))
    const actualState = stateLines.join('\n')
    if (actualState !== row.state) {
      return { ok: false, errors: [`mbot: tasks/${row.id}.md: state disagrees with BOARD.md`], rows: parsedRows }
    }
  }
  return { ok: true, errors: [], rows: parsedRows }
}

export function checkBudget(workspace, rel, limit, unit) {
  const file = safeRepoPathSync(workspace, rel)
  const text = readFileSync(file, 'utf8')
  const count = unit === 'lines' ? countLines(text) : countChars(text)
  if (count > limit) {
    return `${rel}: ${count} ${unit} > ${limit} (exceeds by ${count - limit})`
  }
  return null
}

function collectMarkdownFiles(rootDir, prefix = '', { skipRoots = [] } = {}) {
  const results = []
  let entries
  try { entries = readdirSync(rootDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)) }
  catch { return results }
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (skipRoots.some(skip => rel === skip || rel.startsWith(`${skip}/`))) continue
    const full = join(rootDir, entry.name)
    if (entry.isSymbolicLink()) {
      if (rel.endsWith('.md')) results.push(rel)
      continue
    }
    if (entry.isDirectory()) {
      results.push(...collectMarkdownFiles(full, rel, { skipRoots }))
    } else if (entry.isFile() && rel.endsWith('.md')) {
      results.push(rel)
    }
  }
  return results
}

function listRoleSubfiles(workspace, filename) {
  const botsDir = join(workspace, 'bots')
  let entries
  try { entries = readdirSync(botsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)) }
  catch { return [] }
  const rels = []
  for (const entry of entries) {
    const rel = `bots/${entry.name}/${filename}`
    const full = join(workspace, rel)
    try {
      const info = lstatSync(full)
      if (info.isFile() || info.isSymbolicLink()) rels.push(rel)
    } catch {}
  }
  return rels
}

export function lintWorkspace(workspace, config) {
  const errors = []
  let failures = 0
  const recordFailure = message => {
    if (message) errors.push(message)
    failures++
  }

  const board = checkBoard(workspace)
  if (!board.ok) {
    errors.push(...board.errors)
    failures++
  }
  const boardBudget = checkBudget(workspace, 'BOARD.md', config.MBOT_BOARD_MAX_LINES, 'lines')
  if (boardBudget) recordFailure(boardBudget)

  for (const rel of ['MEMORY.md', ...listRoleSubfiles(workspace, 'MEMORY.md')]) {
    try { safeRepoPathSync(workspace, rel) }
    catch (error) { recordFailure(`mbot: ${error.message}`); continue }
    const lineErr = checkBudget(workspace, rel, config.MBOT_MEMORY_MAX_LINES, 'lines')
    if (lineErr) recordFailure(lineErr)
    const charErr = checkBudget(workspace, rel, config.MBOT_MEMORY_MAX_CHARS, 'characters')
    if (charErr) recordFailure(charErr)
  }

  for (const rel of listRoleSubfiles(workspace, 'SOUL.md')) {
    try { safeRepoPathSync(workspace, rel) }
    catch (error) { recordFailure(`mbot: ${error.message}`); continue }
    const charErr = checkBudget(workspace, rel, config.MBOT_SOUL_MAX_CHARS, 'characters')
    if (charErr) recordFailure(charErr)
  }

  for (const cardFile of ['WORLD.md', 'RELATIONS.md', 'EVENTS.md']) {
    const candidates = [cardFile, ...listRoleSubfiles(workspace, cardFile)]
    for (const rel of candidates) {
      if (rel === cardFile) {
        try { lstatSync(join(workspace, rel)) } catch { continue }
      }
      try { safeRepoPathSync(workspace, rel) }
      catch (error) { recordFailure(`mbot: ${error.message}`); continue }
      const lineErr = checkBudget(workspace, rel, config.MBOT_MEMORY_MAX_LINES, 'lines')
      if (lineErr) recordFailure(lineErr)
      const charErr = checkBudget(workspace, rel, config.MBOT_SOUL_MAX_CHARS, 'characters')
      if (charErr) recordFailure(charErr)
    }
  }

  for (const rel of collectMarkdownFiles(join(workspace, 'wiki'), 'wiki')) {
    try { safeRepoPathSync(workspace, rel) }
    catch (error) { recordFailure(`mbot: ${error.message}`); continue }
    const lineErr = checkBudget(workspace, rel, config.MBOT_WIKI_MAX_LINES, 'lines')
    if (lineErr) recordFailure(lineErr)
  }

  const mdFiles = collectMarkdownFiles(workspace, '', {
    skipRoots: ['transcripts', 'dream-reports', 'tasks/archive', '.git', '.mbot'],
  })
  const linkRe = /\[\[([^\]]+)\]\]/gu
  for (const rel of mdFiles) {
    let full
    try { full = safeRepoPathSync(workspace, rel) }
    catch (error) { recordFailure(`mbot: ${error.message}`); continue }
    const text = readFileSync(full, 'utf8')
    let match
    while ((match = linkRe.exec(text)) !== null) {
      const rawMatch = match[0]
      const targetRel = match[1].split('|')[0].split('#')[0]
      let targetPath = null
      let valid = false
      try {
        targetPath = safeRepoPathSync(workspace, targetRel)
        valid = lstatSync(targetPath).isFile()
      } catch {
        valid = false
      }
      if (!valid) recordFailure(`${rel}: missing or unsafe link ${rawMatch}`)
    }
  }

  if (failures > 0) {
    errors.push(`lint: ${failures} violation(s)`)
    return { ok: false, failures, errors }
  }
  return { ok: true, failures: 0, errors: [] }
}
