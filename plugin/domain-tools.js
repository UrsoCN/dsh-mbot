import { registerConversationBotctl } from './conversation-tools.js'
export { domainToolSchema, domainCandidateToolSchema, domainSchema } from './tool-definitions.js'
export { domainToolCommand } from '../core/conversation/tools.js'

export function registerDomainBotctl(ctx, scope, candidates = true) {
  return registerConversationBotctl(ctx, { scope, candidates })
}
