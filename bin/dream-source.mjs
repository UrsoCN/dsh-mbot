#!/usr/bin/env node
// Private Dreaming must not consume domain turns, including archived/pending inputs.
import { originalTranscriptPath, resolveTranscriptPath, transcriptVisibility } from '../core/maintenance/transcript-source.js'
try {
  const [workspace, commit, path, mode] = process.argv.slice(2)
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(commit ?? '') || typeof path !== 'string') throw new Error('Invalid Dreaming source')
  const result = mode === '--resolve' ? resolveTranscriptPath(workspace, commit, path)
    : mode === '--original' ? originalTranscriptPath(workspace, commit, path)
      : mode === undefined ? transcriptVisibility(workspace, commit, path) : null
  if (result === null) throw new Error('Unknown Dreaming source operation')
  process.stdout.write(`${result}\n`)
} catch {
  process.stderr.write('mbot: Dreaming transcript ownership could not be verified\n')
  process.exitCode = 1
}
