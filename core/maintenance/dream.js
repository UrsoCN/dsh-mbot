// Private Dreaming prompt, validation and publication over a fixed source cut.
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { formatLocalDate } from '../board/index.js'
import { repoGit, recordViolation, restorePath } from '../transaction/guard.js'
import { scrubText, scrubValue } from '../transaction/render.js'
import { lintWorkspace } from '../workspace/lint.js'
import { safeRepoPathSync } from '../repo/index.js'
import { selectDreamInputs } from './dream-inputs.js'

export function prepareDream(workspace, frameworkRoot, head, runId, config) {
  const report = `dream-reports/${runId}.md`
  safeRepoPathSync(workspace, report)
  let prompt = readFileSync(join(frameworkRoot, 'prompts/dream.md'), 'utf8')
  prompt += `\n本地整理日期：${formatLocalDate()}。条目 added 使用这个日期；run-id 的日期为 UTC。\n\n本次唯一报告路径：${report}\n预算：MEMORY ≤${config.MBOT_MEMORY_MAX_LINES} 行且 ≤${config.MBOT_MEMORY_MAX_CHARS} 字符，SOUL ≤${config.MBOT_SOUL_MAX_CHARS} 字符，wiki ≤${config.MBOT_WIKI_MAX_LINES} 行。\n`
  const roles = repoGit(workspace, ['ls-tree', '-r', '--name-only', head, '--', 'bots']).split('\n').filter(path => /^bots\/[^/]+\/MEMORY\.md$/u.test(path)).sort()
  const optionalWiki = repoGit(workspace, ['ls-tree', '--name-only', head, '--', 'wiki/insights.md']).trim() ? ['wiki/insights.md'] : []
  for (const path of ['MEMORY.md', ...roles, 'wiki/_index.md', ...optionalWiki]) {
    safeRepoPathSync(workspace, path)
    const content = repoGit(workspace, ['show', `${head}:${path}`])
    prompt += `\n以下是当前参考数据：${path}\n<context>\n${content}\n</context>\n`
  }
  const inputs = selectDreamInputs(workspace, head, config.MBOT_DREAM_MAX_BYTES)
  return { report, checkpoint: inputs.checkpoint, blocked: inputs.blocked, prompt: prompt + inputs.prompt }
}

export function validateDream(workspace, scratch, head, report, config) {
  const path = safeRepoPathSync(workspace, report)
  let info; try { info = lstatSync(path) } catch (error) { if (error.code !== 'ENOENT') throw error }
  if (!info?.isFile() || info.isSymbolicLink() || info.size === 0) recordViolation(scratch, report, 'missing_dream_report')
  const lint = lintWorkspace(workspace, config)
  if (!lint.ok) {
    writeFileSync(join(scratch, 'dream-lint'), lint.errors.join('\n') + '\n')
    recordViolation(scratch, 'MEMORY.md', 'dream_lint_failed')
  }
  let on = false
  const basis = []
  for (const line of (info?.isFile() ? readFileSync(path, 'utf8') : '').split('\n')) {
    if (/^## 删除\s*$/u.test(line)) { on = true; continue }
    if (/^## /u.test(line)) on = false
    if (on) basis.push(line)
  }
  for (const row of repoGit(workspace, ['diff', '--no-ext-diff', '--no-renames', '--numstat', '-z', head, '--', 'MEMORY.md', 'bots', 'wiki']).split('\0').filter(Boolean)) {
    const [added, deleted, relative] = row.split('\t')
    if (deleted === '0' || !(relative === 'MEMORY.md' || /^bots\/[^/]+\/MEMORY\.md$/u.test(relative) || relative.startsWith('wiki/'))) continue
    const justified = basis.some(line => {
      if (!/依据[:：]\s*\S/u.test(line)) return false
      let label = line.replace(/[`*]/gu, '').trimStart().replace(/^- /u, '')
      return label.startsWith(relative) && /^[:：]/u.test(label.slice(relative.length).trimStart())
    })
    if (!justified) recordViolation(scratch, relative, 'missing_deletion_basis')
  }
}

export function publishDream(workspace, scratch, head, prepared, audit, failed, secrets) {
  if (failed) {
    const changed = repoGit(workspace, ['diff', '--no-ext-diff', '--name-only', '-z', head, '--', 'MEMORY.md', 'bots', 'wiki']).split('\0')
    const fresh = repoGit(workspace, ['ls-files', '--others', '--exclude-standard', '-z', '--', 'bots', 'wiki']).split('\0')
    for (const path of new Set([...changed, ...fresh].filter(Boolean))) restorePath(workspace, scratch, head, path)
  }
  const path = safeRepoPathSync(workspace, prepared.report)
  mkdirSync(join(workspace, 'dream-reports'), { recursive: true })
  if (existsSync(path) && lstatSync(path).isDirectory()) rmSync(path, { recursive: true, force: true })
  let text = existsSync(path) ? scrubText(readFileSync(path, 'utf8'), secrets) + '\n' : '# Dreaming report\n\nModel report missing.\n'
  text += '\n## 宿主验收\n\n    ' + JSON.stringify(audit.meta) + '\n'
  if (audit.meta.sandbox_degraded) {
    text += `\nWarning: headless sandbox backend unavailable (mode=${audit.meta.sandbox_mode || 'workspace-write'}); bash tool degraded (${audit.meta.sandbox_degraded_calls || 1} blocked call(s)).\n`
  }
  if (existsSync(join(scratch, 'dream-lint'))) text += '\n    ' + scrubText(readFileSync(join(scratch, 'dream-lint'), 'utf8'), secrets).replace(/\n/gu, '\n    ') + '\n'
  writeFileSync(path, text)
  const metaPath = prepared.report.replace(/\.md$/u, '.meta.json')
  writeFileSync(safeRepoPathSync(workspace, metaPath), JSON.stringify(scrubValue({ ...audit.meta, checkpoint: prepared.checkpoint }, secrets)) + '\n')
  return { record: prepared.report, prefix: failed ? 'dream(failed)' : 'dream', paths: [prepared.report, metaPath, ...(failed ? [] : ['MEMORY.md', 'bots', 'wiki'])] }
}

export function dreamUpstream(workspace, gitDir, ref) {
  const git = (...args) => repoGit(workspace, args, { gitDir }).trim()
  const remote = git('for-each-ref', '--format=%(upstream:remotename)', ref)
  const target = git('for-each-ref', '--format=%(upstream:remoteref)', ref)
  let urls = ''
  if (remote && remote !== '.') { try { urls = git('remote', 'get-url', '--push', '--all', remote) } catch {} }
  return { remote, ref: target, urls }
}
