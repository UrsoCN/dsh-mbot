import { gitSync } from '../core/repo/index.js'

export function contextGit(workspace, ...args) {
  return gitSync(workspace, args, { safe: true, encoding: null })
}
