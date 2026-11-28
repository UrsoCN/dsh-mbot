// Unified DSH Adapter barrel exporting capability probing, session/agent/tool helpers, and outcome translation.
export { VERIFIED_DSH_VERSIONS, probeHostCapabilities, resolveDshPackage } from './compat.js'
export { computeExecutionFault, computeManagedOutcome, createManagedMeta } from './turn-outcome.js'
export { appendPluginRecord, foldSurface, readSessionLog, readSessionSurface, flushSession, statNativeSession, resolveNativeAgent } from './sessions.js'
export { createUserMessage, readAgentInboxCounts, parkAgentMessages, isAgentIdle, streamAuxiliaryLlm } from './agents.js'
export { defineTool, projectToolSchema, approveEscalation, requestFullAccessApproval } from './tools.js'
