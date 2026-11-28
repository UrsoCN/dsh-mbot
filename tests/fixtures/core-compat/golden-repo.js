// Golden repository compatibility fixture builders for 0.1 / rc.1 / dev layouts.
// Used by tests/core.test.js and tests/plugin.test.js to verify read -> write -> archive -> Dreaming/guard -> recovery
// without overwriting custom user roles, SOUL.md, AGENTS.md, or historical archived tasks.
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

function git(ws, env, ...args) {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-C', ws, ...args], {
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

/**
 * Create a realistic 0.1-era Bot data repository with:
 * - Custom user-authored AGENTS.md, MEMORY.md, and custom role (`researcher`)
 * - Archived historical task (001) + active task (002)
 * - Legacy 0.1 `.mbot/config` (minimal keys)
 * - Historical transcript + dream-report
 */
export function buildGolden01Repo(ws, env) {
  mkdirSync(join(ws, '.mbot/runs'), { recursive: true })
  mkdirSync(join(ws, 'bots/chief'), { recursive: true })
  mkdirSync(join(ws, 'bots/coder'), { recursive: true })
  mkdirSync(join(ws, 'bots/researcher'), { recursive: true })
  mkdirSync(join(ws, 'tasks/archive/2026-08'), { recursive: true })
  mkdirSync(join(ws, 'inbox'), { recursive: true })
  mkdirSync(join(ws, 'wiki'), { recursive: true })
  mkdirSync(join(ws, 'transcripts/2026-08-10'), { recursive: true })
  mkdirSync(join(ws, 'dream-reports'), { recursive: true })

  writeFileSync(join(ws, '.gitignore'), '.env\n.mbot/lock\n.mbot/botctl.lock\n.mbot/PAUSED\n.mbot/failures\n.mbot/runs/\n')
  writeFileSync(join(ws, '.mbot/config'), '# 0.1 legacy config\nMBOT_TIMEOUT=240\nMBOT_BOARD_MAX_LINES=100\n')
  writeFileSync(join(ws, 'AGENTS.md'), '# Custom 0.1 Protocol\n\nPreserve user protocol verbatim across upgrades.\n')
  writeFileSync(join(ws, 'MEMORY.md'), '# 全局记忆\n\n- [2026-08-01] Custom 0.1 long-term fact (must survive upgrade).\n')
  writeFileSync(join(ws, 'bots/chief/SOUL.md'), '# Chief 0.1 Custom Soul\n\nLead carefully.\n')
  writeFileSync(join(ws, 'bots/chief/MEMORY.md'), '# Chief 记忆\n\n- [2026-08-01] Chief custom note.\n')
  writeFileSync(join(ws, 'bots/coder/SOUL.md'), '# Coder 0.1 Soul\n')
  writeFileSync(join(ws, 'bots/coder/MEMORY.md'), '# Coder 记忆\n')
  writeFileSync(join(ws, 'bots/researcher/SOUL.md'), '# Researcher Custom Role\n\nUser-defined custom role from 0.1.\n')
  writeFileSync(join(ws, 'bots/researcher/MEMORY.md'), '# Researcher 记忆\n\n- [2026-08-02] Literature notes.\n')
  writeFileSync(join(ws, 'wiki/_index.md'), '# Wiki 索引\n\n- [[wiki/notes.md]]\n')
  writeFileSync(join(ws, 'wiki/notes.md'), '# Notes\n\nLegacy 0.1 wiki page.\n')
  writeFileSync(join(ws, 'tasks/_template.md'), '## 目标\n\n见任务摘要。\n\n## 执行记录 / 结果\n')
  writeFileSync(join(ws, 'tasks/archive/2026-08/001.md'), '# 001 Archived 0.1 task\n\n- 状态: done\n- owner: coder\n- 创建: 2026-08-01\n- 更新: 2026-08-02\n\n## 结果\n\nCompleted in 0.1.\n')
  writeFileSync(join(ws, 'tasks/002.md'), '# 002 Active 0.1 task\n\n- 状态: doing\n- owner: researcher\n- 创建: 2026-08-05\n- 更新: 2026-08-05\n')
  writeFileSync(join(ws, 'BOARD.md'), '# 看板\n\n| id | 状态 | owner | 摘要 | 更新 |\n|---|---|---|---|---|\n| 002 | doing | researcher | Active 0.1 task | 2026-08-05 |\n')
  writeFileSync(join(ws, 'inbox/2026-08.md'), '- Legacy candidate [by: researcher; run: human; task: 002; at: 2026-08-05]\n')
  writeFileSync(join(ws, 'transcripts/2026-08-10/20260810T010000Z-run-0001.md'), '# Legacy 0.1 transcript\n')
  writeFileSync(join(ws, 'transcripts/2026-08-10/20260810T010000Z-run-0001.meta.json'),
    JSON.stringify({ run_id: '20260810T010000Z-run-0001', mode: 'run', bot: 'chief', success: true, summary: 'legacy 0.1 run' }, null, 2) + '\n')
  writeFileSync(join(ws, 'dream-reports/20260810T030000Z-dream-0001.md'), '# Legacy 0.1 dream report\n')

  git(ws, env, 'init', '--initial-branch=main')
  git(ws, env, 'add', '.')
  git(ws, env, 'commit', '-qm', 'human: init')
  return {
    head: git(ws, env, 'rev-parse', 'HEAD'),
    customRole: 'researcher',
    archivedTaskId: '001',
    activeTaskId: '002',
  }
}

/**
 * Extend a repository with a committed dev/rc.1 domain `VIEW.json` and shared memory document.
 */
export function addGoldenDomainView(ws, env, { botId, conversationId, conversationKey, sessionId, accessHash }) {
  const domainDir = `memory/conversations/${conversationId}`
  mkdirSync(join(ws, 'memory/shared'), { recursive: true })
  mkdirSync(join(ws, domainDir), { recursive: true })
  writeFileSync(join(ws, 'memory/shared/facts.md'), '# Shared Facts\n\n- Public domain fact.\n')
  writeFileSync(join(ws, domainDir, 'AGENTS.md'), '# Domain Protocol\n\nStay scoped.\n')
  writeFileSync(join(ws, domainDir, 'SOUL.md'), '# Domain Soul\n\nHelpful and scoped.\n')
  writeFileSync(join(ws, domainDir, 'MEMORY.md'), '# Domain Memory\n\n- Scoped group memory.\n')
  const policy = {
    schemaVersion: 1,
    botId,
    conversationId,
    conversationKey,
    role: 'chief',
    protocol: `${domainDir}/AGENTS.md`,
    soul: `${domainDir}/SOUL.md`,
    memory: [`${domainDir}/MEMORY.md`, 'memory/shared/facts.md'],
    references: [],
  }
  writeFileSync(join(ws, domainDir, 'VIEW.json'), JSON.stringify(policy, null, 2) + '\n')
  git(ws, env, 'add', 'memory')
  git(ws, env, 'commit', '-qm', 'human: publish golden domain view')
  return {
    head: git(ws, env, 'rev-parse', 'HEAD'),
    policy,
    scope: { botId, conversationId, conversationKey, sessionId, visibility: 'group', accessHash },
  }
}
