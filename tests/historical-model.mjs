#!/usr/bin/env node
import { readFileSync, writeFileSync, appendFileSync, mkdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
const prompt = readFileSync(0, 'utf8')
const report = /本次唯一报告路径：([^\s]+)/u.exec(prompt)?.[1]
if (report) {
  if (!/^dream-reports\/[a-zA-Z0-9_-]+\.md$/u.test(report)) throw new Error('Unexpected report path')
  appendFileSync(join(process.cwd(), 'MEMORY.md'), '\n- Historical scripted Dreaming reviewed its candidate.\n')
  mkdirSync(join(process.cwd(), 'dream-reports'), { recursive: true })
  writeFileSync(join(process.cwd(), report), '# Historical Dreaming report\n\nReviewed the captured candidate.\n\n## 删除\n\nNone.\n')
} else {
  execFileSync('botctl', ['remember', 'Historical conversation candidate', '--as', 'chief'], { stdio: ['ignore', 'pipe', 'pipe'] })
}
console.log(JSON.stringify({ type: 'status', phase: 'step_end', usage: { inputTokens: 10, outputTokens: 5 } }))
console.log(JSON.stringify({ type: 'final', sessionId: 'historical-scripted', reason: { kind: 'completed' }, text: 'Historical scripted response' }))
