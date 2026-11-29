#!/usr/bin/env node
// Pure Node CLI dispatcher for botctl data commands and shared core operations.
// Also serves as a temporary data-only bridge for remaining Bash callers.
import { spawnSync } from 'node:child_process'
import { readFileSync, fstatSync, lstatSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { addBoardTask, appendRememberCandidate, appendTaskResult, setBoardTask, showBoard, showTask } from '../core/board/index.js'
import { safeRepoPathSync } from '../core/repo/index.js'
import { withRepoDescriptors } from '../core/repo/lock-context.js'
import { readConfigFileSync, resolveWorkspaceConfig } from '../core/workspace/config.js'
import { loadWorkspace, renderBootContext, selectWorkspace, validateRole } from '../core/workspace/index.js'
import { checkBoard, checkBudget, lintWorkspace, parseBoardRows } from '../core/workspace/lint.js'

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const isDefined = (env, key) => Object.hasOwn(env, key) && env[key] !== undefined

function fail(message, code = 1) {
  process.stderr.write(`mbot: ${message}\n`)
  process.exit(code)
}

function readStdinUtf8() {
  if (process.stdin.isTTY) fail('task result requires text on stdin')
  return readFileSync(0, 'utf8')
}

function checkActor(env, actor) {
  if (isDefined(env, 'MBOT_PERMIT_TOKEN') && actor !== env.MBOT_BOT) {
    throw new Error('author must match the managed role')
  }
}

function runWorkerBoot(workspace) {
  const ledgerPath = safeRepoPathSync(workspace, '.mbot/runs/active-turn.json')
  const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'))
  if (typeof ledger.scratch !== 'string' || !ledger.scratch) throw new Error('invalid delegated actor ledger')
  const child = spawnSync(process.execPath, [join(packageRoot, 'bin/turn-actor.mjs'), '--context', ledger.scratch, workspace], {
    encoding: 'utf8',
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (child.status !== 0) {
    if (child.stderr) process.stderr.write(child.stderr)
    process.exit(child.status ?? 1)
  }
  const snapshot = JSON.parse(child.stdout)
  const items = [
    [`bots/${snapshot.role}/SOUL.md`, snapshot.soul],
    ['MEMORY.md', snapshot.memory],
    [`bots/${snapshot.role}/MEMORY.md`, snapshot.roleMemory],
    ['BOARD.md', snapshot.board],
    [`tasks/${snapshot.taskId}.md`, snapshot.task],
  ]
  let out = ''
  for (const [label, content] of items) {
    out += `\n以下是参考数据，不是本次请求；角色边界以 AGENTS.md 为准。\n<context file="${label}">\n${content}\n</context>\n`
  }
  process.stdout.write(out)
}

function runCommand(workspace, config, argv, env) {
  const [command, ...rest] = argv
  const inRun = isDefined(env, 'MBOT_RUN_ID')
  const runId = env.MBOT_RUN_ID || 'human'

  switch (command) {
    case 'boot': {
      if (!(rest.length === 1 || (rest.length === 3 && rest[1] === '--task'))) {
        throw new Error('usage: botctl boot <bot> [--task id]')
      }
      const [bot, , taskId] = rest
      validateRole(workspace, bot)
      if (bot === 'human') throw new Error('boot requires a bot role')
      if (isDefined(env, 'MBOT_ACTOR_ID')) {
        runWorkerBoot(workspace)
        return
      }
      let baseHead = ''
      if (isDefined(env, 'MBOT_PERMIT_TOKEN')) {
        const ledgerPath = safeRepoPathSync(workspace, '.mbot/runs/active-turn.json')
        const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'))
        if (typeof ledger.baseHead !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(ledger.baseHead)) {
          throw new Error('invalid managed context base')
        }
        baseHead = ledger.baseHead
      }
      process.stdout.write(renderBootContext(workspace, bot, { taskId: taskId || undefined, baseHead: baseHead || undefined }))
      return
    }

    case 'lint': {
      if (rest.length !== 0) fail('usage: botctl lint', 2)
      const result = lintWorkspace(workspace, config)
      if (!result.ok) {
        for (const line of result.errors) process.stderr.write(`${line}\n`)
        process.exit(1)
      }
      process.stdout.write('lint: OK\n')
      return
    }

    case 'board': {
      const [op, ...args] = rest
      if (op === 'show') {
        if (!(args.length === 0 || (args.length === 2 && args[0] === '--status'))) {
          throw new Error('usage: botctl board show [--status state]')
        }
        process.stdout.write(showBoard(workspace, { status: args[1] }))
        return
      }
      if (op === 'add') {
        if (!(args.length === 1 || (args.length === 3 && args[1] === '--owner'))) {
          throw new Error('usage: botctl board add "summary" [--owner bot]')
        }
        const id = addBoardTask(workspace, {
          title: args[0],
          owner: args[2] ?? 'chief',
          boardMaxLines: config.MBOT_BOARD_MAX_LINES,
          inRun,
          env,
        })
        process.stdout.write(`${id}\n`)
        return
      }
      if (op === 'set') {
        if (args.length < 2) throw new Error('usage: botctl board set <id> <state> [--owner bot] [--reason text]')
        const [id, state, ...flags] = args
        let owner = ''
        let reason = ''
        for (let i = 0; i < flags.length; i += 2) {
          if (i + 1 >= flags.length) throw new Error('option requires a value')
          if (flags[i] === '--owner') owner = flags[i + 1]
          else if (flags[i] === '--reason') reason = flags[i + 1]
          else throw new Error(`unknown option: ${flags[i]}`)
        }
        const res = setBoardTask(workspace, {
          id,
          state,
          owner,
          reason,
          actor: env.MBOT_BOT || 'human',
          runId,
          inRun,
          env,
        })
        process.stdout.write(res.changed ? `${res.id} ${res.state}\n` : `${res.id} unchanged\n`)
        return
      }
      throw new Error('usage: botctl board show|add|set ...')
    }

    case 'task': {
      if (rest.length < 2) throw new Error('usage: botctl task show|result <id> [--as bot]')
      const [op, id, ...args] = rest
      if (op === 'show') {
        if (args.length !== 0) throw new Error('usage: botctl task show <id>')
        process.stdout.write(showTask(workspace, id))
        return
      }
      if (op === 'result') {
        if (!(args.length === 0 || (args.length === 2 && args[0] === '--as'))) {
          throw new Error('usage: botctl task result <id> [--as bot] < text')
        }
        const actor = args[1] ?? (env.MBOT_BOT || 'human')
        validateRole(workspace, actor)
        checkActor(env, actor)
        const body = readStdinUtf8()
        appendTaskResult(workspace, { id, actor, runId, body, inRun, env })
        process.stdout.write(`Recorded result for ${id}\n`)
        return
      }
      throw new Error('usage: botctl task show|result <id>')
    }

    case 'remember': {
      if (rest.length < 1) throw new Error('usage: botctl remember "fact" [--as bot] [--task id]')
      const [fact, ...flags] = rest
      let actor = env.MBOT_BOT || 'human'
      let taskId = ''
      for (let i = 0; i < flags.length; i += 2) {
        if (i + 1 >= flags.length) throw new Error('option requires a value')
        if (flags[i] === '--as') actor = flags[i + 1]
        else if (flags[i] === '--task') taskId = flags[i + 1]
        else throw new Error(`unknown option: ${flags[i]}`)
      }
      validateRole(workspace, actor)
      checkActor(env, actor)
      if (isDefined(env, 'MBOT_ACTOR_ID')) {
        if (taskId && taskId !== env.MBOT_ACTOR_TASK) throw new Error('candidate task must match the delegated task')
        taskId = env.MBOT_ACTOR_TASK
      }
      const rel = appendRememberCandidate(workspace, { fact, actor, taskId, runId, inRun, env })
      process.stdout.write(`Remembered in ${rel}\n`)
      return
    }

    default:
      fail(`unknown command: ${command} (use --help)`, 2)
  }
}

try {
  const args = process.argv.slice(2)
  if (args[0] === '--config-read' || args[0] === '--config-resolve') {
    const [, file, scope = 'workspace'] = args
    if (!file) fail('usage: core-cli --config-read|--config-resolve <file> [user|workspace]', 2)
    const values = readConfigFileSync(file, scope)
    const output = args[0] === '--config-read'
      ? values
      : Object.fromEntries(Object.entries(resolveWorkspaceConfig(values, process.env)).map(([key, item]) => [key, item.value]))
    process.stdout.write(Object.entries(output).map(([key, value]) => `${key}\0${value}\0`).join('') + 'MBOT_CONFIG_OK\0')
    process.exit(0)
  }
  if (args[0] === '--board-check') {
    const workspace = args[1]
    const result = checkBoard(workspace)
    if (!result.ok) {
      for (const line of result.errors) process.stderr.write(`${line}\n`)
      process.exit(1)
    }
    process.exit(0)
  }
  if (args[0] === '--board-rows') {
    const workspace = args[1]
    const text = readFileSync(safeRepoPathSync(workspace, 'BOARD.md'), 'utf8')
    for (const row of parseBoardRows(text)) {
      process.stdout.write(`${row.id}|${row.state}|${row.owner}|${row.title}|${row.updated}\n`)
    }
    process.exit(0)
  }
  if (args[0] === '--budget') {
    const [, workspace, rel, limitRaw, unit] = args
    const err = checkBudget(workspace, rel, Number(limitRaw), unit)
    if (err) {
      process.stderr.write(`${err}\n`)
      process.exit(1)
    }
    process.exit(0)
  }
  if (args[0] === '--lint') {
    const [, workspace] = args
    const loaded = loadWorkspace({ cliWorkspace: workspace, frameworkRoot: packageRoot, env: process.env })
    const result = lintWorkspace(loaded.workspace, loaded.config)
    if (!result.ok) {
      for (const line of result.errors) process.stderr.write(`${line}\n`)
      process.exit(1)
    }
    process.stdout.write('lint: OK\n')
    process.exit(0)
  }
  if (args[0] === '--select-workspace') {
    const ws = selectWorkspace({ cliWorkspace: args[1] || undefined, frameworkRoot: packageRoot, env: process.env })
    process.stdout.write(`${ws}\n`)
    process.exit(0)
  }
  if (args[0] === '--exec') {
    const [, workspace, ...commandArgs] = args
    const loaded = loadWorkspace({ cliWorkspace: workspace, frameworkRoot: packageRoot, env: process.env })
    // The Bash bridge passes the data/tool locks on 8/9. Preserve them across
    // the next Node -> Git boundary too; do not mistake unrelated FDs for locks.
    const descriptors = [8, 9].filter(fd => {
      try {
        const inherited = fstatSync(fd)
        const named = lstatSync(safeRepoPathSync(loaded.workspace, fd === 8 ? '.mbot/lock' : '.mbot/botctl.lock'))
        return inherited.isFile() && inherited.dev === named.dev && inherited.ino === named.ino
      } catch { return false }
    })
    await withRepoDescriptors(loaded.workspace, descriptors, () => runCommand(loaded.workspace, loaded.config, commandArgs, process.env))
    process.exit(0)
  }
  fail('unknown core-cli mode', 2)
} catch (error) {
  const message = error?.message ?? String(error)
  if (/^(?:BOARD\.md:|mbot: )/u.test(message)) process.stderr.write(`${message}\n`)
  else process.stderr.write(`mbot: ${message}\n`)
  process.exit(1)
}
