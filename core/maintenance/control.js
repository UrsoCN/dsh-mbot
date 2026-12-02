import { archiveTranscripts, recoverTranscriptArchive, runRepoGc } from './index.js'
export const repositoryOperations = ['archive-transcripts', 'recover-archive', 'gc']
export function repositoryRequest(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || !repositoryOperations.includes(input.operation)
    || Object.keys(input).some(key => !['operation', 'beforeMonth', 'dryRun'].includes(key))) throw new Error('Invalid repository maintenance request')
  if (input.operation !== 'archive-transcripts' && (input.beforeMonth !== undefined || input.dryRun !== undefined)) throw new Error('Options apply only to archive-transcripts')
  if (input.beforeMonth !== undefined && !/^\d{4}-(?:0[1-9]|1[0-2])$/u.test(input.beforeMonth)) throw new Error('Invalid archive cutoff month')
  if (input.dryRun !== undefined && typeof input.dryRun !== 'boolean') throw new Error('Invalid archive dry-run option')
  return { ...input }
}
export function repositoryArgs(args) {
  const values = [...args], input = { operation: values.shift() }
  while (values.length) {
    const flag = values.shift()
    if (flag === '--before-month' && input.beforeMonth === undefined && values.length) input.beforeMonth = values.shift()
    else if (flag === '--dry-run' && input.dryRun === undefined) input.dryRun = true
    else throw new Error('Unknown or duplicate repository maintenance option')
  }
  return repositoryRequest(input)
}
export async function runRepositoryControl(workspace, input, options = {}) {
  const request = repositoryRequest(input)
  const env = options.env ?? process.env
  if (['MBOT_RUN_ID', 'DSH_MBOT_RUN_ID', 'MBOT_PERMIT_TOKEN', 'DSH_MBOT_PERMIT_TOKEN', 'DSH_MBOT_PROXY_SOCK', 'DSH_MBOT_HOST_GEN'].some(key => env[key] !== undefined)) throw new Error('Managed tools cannot enter repository maintenance')
  const result = request.operation === 'gc' ? await runRepoGc(workspace, { ...options, auto: false })
    : request.operation === 'recover-archive' ? await recoverTranscriptArchive(workspace, options)
      : await archiveTranscripts(workspace, { ...options, ...request })
  return { operation: request.operation, ...result }
}
