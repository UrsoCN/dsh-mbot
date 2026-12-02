import { registerConversationBotctl } from './conversation-tools.js'
export { actions, toolCommand } from '../core/conversation/tools.js'

export const name = 'tool-mbot'
export const inject = ['tools', 'mbot', 'sandboxPolicy']
export function registerBotctl(ctx, options = {}) { return registerConversationBotctl(ctx, options) }
export function apply(ctx) { registerBotctl(ctx) }
