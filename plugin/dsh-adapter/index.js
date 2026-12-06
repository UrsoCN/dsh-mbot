// Unified DSH Adapter barrel exporting capability probing, session/agent/tool helpers, and outcome translation.
export { VERIFIED_DSH_VERSIONS, DOMAIN_LIFECYCLE_BLOCKERS, probeHostCapabilities, resolveDshPackage } from './compat.js'
export { computeExecutionFault, computeManagedOutcome, createManagedMeta } from './turn-outcome.js'
export { statNativeSession, readColdSessionHeader, resolveNativeAgent, provisionNativeMain, acquireRecoveryWorkerWriter, NativeRetirementWriters } from './sessions.js'
export { readAgentInboxCounts, parkAgentMessages, restoreAgentClaims } from './agents.js'
export { defineTool, projectToolSchema, approveEscalation, requestFullAccessApproval } from './tools.js'
export { AuxiliaryResponse } from './llm.js'
export { defaultSessionRoot, nativeSdk, nativeSessionSdk, openNativeRead } from './storage.js'
