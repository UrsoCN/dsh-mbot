import { Context, Service } from '@deepseek-ai/cordis'
import type z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ActorIdentity, ActorLease, TurnLease } from './turn.js'
import type { SubagentResult } from '@deepseek-ai/dsh-subagent'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { ConversationViewScope } from './conversation-view.js'
export { capturedReplyTarget, capturedReplyTransport } from './outbox.js'
export type { CapturedTargetInput, CapturedTarget, CapturedReplyTransport, CapturedReplyController,
  OutboxReceipt, ReplyOutbox, ReplyAcknowledgement } from './outbox.js'
export declare const name: 'mbot-runtime'
export declare const inject: string[]
export interface ContextBudgetConfig {
  mode?: 'off' | 'shadow' | 'active'
  highTokens?: number
  lowTokens?: number
  highTurns?: number
  lowTurns?: number
  keepRecentFullTurns?: number
  minSavedTokens?: number
  minBatchTokens?: number | null
  missHitRatio?: number
  maxPaybackTurns?: number
  maxSpillToolResultChars?: number
}
export interface ContextBudgetStatus {
  botId: string; sessionId: string; configuredMode: 'off' | 'shadow' | 'active'; mode: 'off' | 'shadow' | 'active'
  totalTokens: number
  buckets: { cards: number; taskState: number; recentFull: number; recentQa: number; folded: number }
  breakdown: { system: number; reasoning: number; toolCall: number; toolResult: number; user: number; assistantText: number; other: number }
  turns: { totalClosed: number; unfoldedClosed: number; foldedClosed: number; eligibleForFold: number; eligibleForRollup: number; keepRecentFullTurns: number }
  cacheMetrics: { recentCacheReadTokens: number; recentCacheWriteTokens: number; recentInputTokens: number; cacheHitRatio: number | null; avgStepsPerTurn: number }
  protection: { protectedTokens: number; turns: { turn: number; reason: 'notClosed' | 'recent' | 'pinned' | 'interleaved' | 'noAssistantTool' | 'toolPairing'; tokens: number }[]; reasons: Partial<Record<'notClosed' | 'recent' | 'pinned' | 'interleaved' | 'noAssistantTool' | 'toolPairing', { turns: number; tokens: number }>> }
  economics: { triggered: boolean; overTokenWatermark: boolean; overTurnWatermark: boolean; plannedFoldCount: number; plannedTurnCount: number; plannedSavedTokens: number; projectedTokens: number; oneTimeReprefillTokens: number; estimatedPaybackTurns: number | null; minSavedTokens: number; meetsMinSavings: boolean; batchTokens: number; meetsBatch: boolean; maxPaybackTurns: number; paybackOk: boolean; lowWatermarkReached: boolean; remainingExcessTokens: number; floorLimited: boolean; status: 'under-watermark' | 'no-eligible-savings' | 'insufficient-savings' | 'batch-pending' | 'payback-exceeded' | 'planned' }
  dreamConsumedTurns: number[]; dreamedBeforeSeq: number; taskState: Record<string, unknown> | null; lastReport: Record<string, unknown> | null
}
export interface Config { /** Task-scoped native Workers; default true. False keeps foreground-only turns. */ workers?: boolean; compactMaxBytes?: number; contextBudget?: ContextBudgetConfig }
export declare const Config: z<Config>
export type WorkerAction = 'worker_spawn' | 'worker_wait' | 'worker_message' | 'worker_stop'
export interface WorkerRequest { bot?: string; task_id?: string; text?: string; worker_id?: string }
export interface WorkerReceipt { worker_id: string; name?: string; role?: string; task_id?: string; stopReason?: SubagentResult['stopReason']; output?: SubagentResult['output']; native?: import('./turn.js').NativeWorkerProof }
export interface WorkerAssignment extends ActorIdentity { schemaVersion: 1; memoryCommit: string; snapshotHash: string }
export interface WorkerNativeLog { session: Agent['session']['header']; inheritedEventCount: number; events: readonly SessionEvent[] }
export declare const runtimeRecordType: 'plugin:mbot/runtime-turn'
export interface RuntimeTurnReceipt {
  schemaVersion: 1; botId: string; sessionId: string; turn: number
  phase: 'active' | 'auditing' | 'committed' | 'rejected' | 'failed' | 'cancelled'
  runId?: string; memoryCommit?: string; head?: string; meta?: string; success?: boolean; reason?: string; error?: string
  outcome?: import('./turn.js').ManagedOutcome; failureCountEffect?: import('./turn.js').FailureCountEffect
}
export interface RuntimeStatus {
  botId: string; sessionId: string
  state: 'idle' | 'active' | 'admitting' | 'auditing' | 'failed' | 'unavailable' | 'retired' | 'reserved' | 'removing' | 'recovering' | 'maintaining' | 'sleeping'
  queued: { nextTurn: number; nextStep: number }
  lastReceipt?: RuntimeTurnReceipt & { seq: number }; error?: string
}
export interface RuntimeStopResult extends RuntimeStatus {
  /** Captured turn; status may already describe work accepted afterward. */
  targetTurn?: number; receipt?: RuntimeTurnReceipt & { seq: number }
}
export interface ContextCheckpoint {
  schemaVersion: 1; snapshotSeq: number; snapshotHash: string; commit: string; meta: string; turn: number
  compactions?: CompactionProof[]
  snapshot: ({ schemaVersion: 1; visibility: 'owner-private'; knowledge: import('./turn.js').ContextKnowledge; compactionPolicyVersion?: 1 }
    | { schemaVersion: 2; candidateVersion?: 1; visibility: import('./conversation-view.js').ConversationViewScope['visibility'];
        knowledge: import('./conversation-view.js').ConversationKnowledge; compactionPolicyVersion?: 2 }) & {
    kind: 'turn-input'; botId: string; sessionId: string; conversationId: string
    turn: number; runId: string; role: string; memoryCommit: string; contextEpoch: number
    sourceCut: { throughSeq: number; events: { seq: number; type: string; hash: string }[] }
    input: { messageId: string; hash: string }[]
    previous: null | { schemaVersion: 1; snapshotHash: string; knowledgeVersion: string; contextEpoch: number; commit: string }
  }
}
export interface CompactionProof {
  schemaVersion: 1 | 2; compactionId: string; status: 'completed' | 'failed' | 'interrupted'; inputSeq: number
  input: Record<string, unknown>; outputSeq?: number; output?: Record<string, unknown>
  native: { startSeq: number; endSeq: number | null; summarySeq: number | null; replacementSeq: number | null; shadowedSeqs: number[] | null }
}
export interface OwnerMailboxBinding {
  visibility: 'owner-private'; adapterId: string; ownerId: string
  conversationKey: string; replyRoute: string
}
export interface OwnerMessageInput { requestId: string; text: string; correlationId?: string }
export interface MessageDeliveryReceipt {
  /** Persisted native request, independent of model completion or Git audit. */
  confirmation: 'confirmed' | 'unconfirmed'
  rpcId: string; messageId: string; requestId: string; botId: string
  conversationKey: string; replyRoute: string
  delivery: 'queued' | 'claimed' | 'ended' | 'cancelled'; turn?: number; reason?: string
}
export interface VerifiedReply {
  schemaVersion: 1; replyId: string; botId: string; sessionId: string; requestId: string; rpcId: string; messageId: string
  conversationKey: string; replyRoute: string; adapterId: string; ownerId: string; correlationId?: string
  turn: number; outcome: import('./turn.js').ManagedOutcome; commit: string; endEventSeq: number; assistantEventSeq: number | null; text: string
}
export interface ConversationMailboxBinding extends ConversationViewScope {
  schemaVersion: 2; adapterId: string; senderId: string; replyRoute: string
}
export interface ConversationDeliveryReceipt extends MessageDeliveryReceipt {
  conversationId: string; sessionId: string; senderId: string; visibility: import('./conversation-view.js').ConversationViewScope['visibility']
}
export interface ConversationVerifiedReply extends Omit<VerifiedReply, 'schemaVersion' | 'ownerId'> {
  schemaVersion: 2; conversationId: string; visibility: import('./conversation-view.js').ConversationViewScope['visibility']; accessHash: string; senderId: string
}
export interface MessageResult<Reply = VerifiedReply> {
  schemaVersion: 1; status: 'queued' | 'running' | 'auditing' | 'recovering' | 'unverified' | import('./turn.js').ManagedOutcome
  final: boolean; observedThroughSeq: number; error?: string; reply?: Reply
  audit?: { commit: string; observedHead: string; runId: string; meta: string; memoryCommit: string;
    outcome: import('./turn.js').ManagedOutcome; failureCountEffect: import('./turn.js').FailureCountEffect; success: boolean }
}
export interface MessageReceipt extends MessageDeliveryReceipt { result: MessageResult }
export interface OwnerMailbox {
  readonly binding: Readonly<OwnerMailboxBinding & { schemaVersion: 1; botId: string }>
  /** Returns after admission flush, never waits for a model response. */
  send(input: OwnerMessageInput): Promise<MessageDeliveryReceipt>
  receipt(requestId: string): Promise<MessageReceipt | undefined>
  dispose(): void
}
export interface ConversationMailbox {
  readonly binding: Readonly<ConversationMailboxBinding>
  /** Returns after native admission flush. Reserved domains remain gated. */
  send(input: OwnerMessageInput): Promise<ConversationDeliveryReceipt>
  receipt(requestId: string): Promise<(ConversationDeliveryReceipt & { result: MessageResult<ConversationVerifiedReply> }) | undefined>
  dispose(): void
}
export interface DomainDreamCheckpoint {
  schemaVersion: 1; scope: ConversationViewScope; maintenanceId: string; reportHash: string
  cursor: { schemaVersion: 1; scopeHash: string; commit: string; meta: string; turn: number; runId: string;
    index: number; callId: string; knowledgeVersion: string; sourceHash: string }
}
export type DomainDreamResult = { kind: 'empty'; more: false } | {
  kind: 'committed'; maintenanceId: string; commit: string; checkpoint: DomainDreamCheckpoint; more: boolean
}
export declare class MBotRuntime extends Service {
  static inject: string[]
  static Config: typeof Config
  constructor(ctx: Context, config?: Config)
  /** Trusted Host attachment; use before the Agent starts work. */
  attach(agent: Agent, options: { botId: string }): Promise<void>
  managed(agent: Agent): boolean
  worker(agent: Agent): boolean
  /** Recovery-only native write handle; never activates an Agent or an Actor permit. */
  acquireRecoveryWorker(journal: Record<string, unknown>, actor: Record<string, unknown>, signal?: AbortSignal): Promise<{ log: WorkerNativeLog; dispose(): Promise<void> }>
  /** Read native child logs referenced by this parent's captured catalog. */
  workerLogs(events: readonly SessionEvent[]): Promise<WorkerNativeLog[]>
  /** Scoped to this active Chief turn; a wait signal cancels observation only. */
  workerAction(agent: Agent, action: WorkerAction, args: WorkerRequest, signal: AbortSignal): Promise<WorkerReceipt | string>
  /** Trusted Host coordinator; retains the Runtime's Cordis dependency scope. */
  coordinateRecovery(bot: import('./instances.js').BotRegistration, journal: Record<string, unknown> | undefined, options?: import('./index.js').ManagementOptions & { retiredSessionIds?: string[] }): Promise<import('./index.js').RecoverTurnResult | undefined>
  /** Trusted removal coordinator: hold before ConfigEditor save, commit only its saved retirement. */
  prepareRemoval(botId: string): { sessionIds: string[]; verifySessions(signal?: AbortSignal): Promise<void>; commit(retired: import('./instances.js').RetiredBot): Promise<void>; release(): Promise<void> }
  /** Trusted Host capability: caller verifies the owner and binds a private main route. */
  ownerMailbox(agent: Agent, binding: OwnerMailboxBinding): OwnerMailbox
  /** Trusted adapter authenticates the full source/sender. Requires an existing attached domain Agent; does not activate it. */
  conversationMailbox(agent: Agent, attestation: import('./conversations.js').ConversationAttestation): ConversationMailbox
  /** Trusted Host capability; revalidates the mailbox proof before every send/ack. */
  replyOutbox(mailbox: OwnerMailbox | ConversationMailbox, transport: import('./outbox.js').CapturedReplyTransport): import('./outbox.js').ReplyOutbox
  /** Trusted Host async peer bridge over registered visibility='peer' conversations. */
  peerBridge(options?: { maxRequests?: number; windowMs?: number; maxHops?: number }): {
    send(input: { fromBotId?: string; fromAgent?: Agent; toBotId: string; requestId: string; text: string; correlationId?: string; causationId?: string | null; hop?: number; maxHops?: number; ttlMs?: number; kind?: 'request' | 'reply' | 'notice'; parentEnvelope?: Record<string, unknown>; now?: Date | string | number }): Promise<{ envelope: Record<string, unknown>; delivery: Record<string, unknown>; conversationId: string; sessionId: string; replyRoute: string }>
    receipt(input: { fromBotId: string; toBotId: string; requestId: string }): Promise<Record<string, unknown> | undefined>
    outbox(input: { fromBotId: string; toBotId: string; transport: import('./outbox.js').CapturedReplyTransport }): { outbox: import('./outbox.js').ReplyOutbox; dispose(): void }
  }
  /** Trusted Host contract: the tool joins all writers before returning. */
  foregroundTool(name: string): () => void
  dataLease(agent: Agent): TurnLease | ActorLease
  settled(agent: Agent): Promise<void>
  /** Run audited manual compaction under BotCoordinator barrier, Bot data lock & maintenance journal. */
  compact(agent: Agent, options?: { signal?: AbortSignal; sourceCommandId?: string; timeoutMs?: number }): Promise<{ kind: 'compacted'; maintenanceId: string; compacted: boolean; memoryCommit: string; knowledgeVersion: string; commit?: string; compactionId?: string; shadowedCount?: number; shadowedTokenCount?: number; summarySeq?: number; proofs: CompactionProof[] }>
  /** Trusted owner maintenance for an attached domain; never activates reserved business admission. */
  dream(agent: Agent, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<DomainDreamResult>
  /** Read-only list of registered domains for a Bot. */
  domainList(botId: string): { bot: { botId: string; name: string; workspacePath: string }; domains: Array<{ conversationId: string; sessionId: string; state: string; live: boolean; visibility: string; platform: string; spaceId: string }> }
  /** Owner maintenance entry for an already-materialized domain. */
  domainMaintain(action: 'dream' | 'compact', target: string, options?: { signal?: AbortSignal; timeoutMs?: number; sourceCommandId?: string }): Promise<{ conversationId: string; workspacePath: string; result: Record<string, unknown> }>
  /** Staged sleep: barrier -> cutoff -> Dreaming -> optional compact -> durable sleeping state. */
  sleep(botId: string, options?: { signal?: AbortSignal; skipDream?: boolean; compact?: boolean; waitForIdle?: boolean }): Promise<{ kind: 'slept'; alreadySleeping: boolean; botId: string; maintenanceId: string; sessionId: string | null; cutoffHead: string; dreamCommit: string | null; dreamSkipped: boolean; compacted: boolean; knowledgeVersion: string; domainDreamResults?: Array<{ sessionId: string; conversationId: string; outcome: 'committed' | 'noop'; commit: string | null; maintenanceId: string | null }>; domainCompactResults?: Array<{ sessionId: string; conversationId: string; compacted: boolean; commit: string | null; compactionId: string | null; maintenanceId: string | null }> }>
  /** Wake a sleeping Bot while retaining its original main Session ID. */
  wake(botId: string, options?: { signal?: AbortSignal }): Promise<{ kind: 'woken'; wasSleeping: boolean; botId: string; sessionId: string | null; head: string; knowledgeVersion: string; queued: { nextTurn: number; nextStep: number } }>
  /** Owner-only repository maintenance, under Bot and native maintenance barriers. */
  repositoryMaintenance(botId: string, input: { operation: 'archive-transcripts' | 'recover-archive' | 'gc'; beforeMonth?: string; dryRun?: boolean }, options?: { signal?: AbortSignal }): Promise<Record<string, unknown>>
  /** Trusted Host configuration operation; holds Bot and attached native maintenance until completion. */
  configurationMaintenance<T>(botId: string, operation: (bot: import('./instances.js').BotRegistration, signal: AbortSignal) => Promise<T>, options?: { signal?: AbortSignal; kind?: string }): Promise<T>
  /** Select and flush the existing main Agent model using the Runtime's service dependencies. */
  selectMainModel(botId: string, selection: import('@deepseek-ai/dsh-agent').ModelSelection, expectedVersion: string, options?: { signal?: AbortSignal; verify?: () => void }): Promise<import('./management.js').MainModelConfiguration | null>
  /** Read-only overview of all registered Bots (queues, knowledge version, budgets, faults, repair state). */
  overview(): Promise<{ schemaVersion: 1; revision: number; selectedBotId: string | null; bots: Record<string, unknown>[]; retiredBots: import('./instances.js').RetiredBot[] }>
  /** Read-only 5-bucket surface budget & cache-economics probe for an attached owner-private main Session. */
  contextBudgetStatus(agent: Agent, options?: { config?: ContextBudgetConfig }): Promise<ContextBudgetStatus>
  /** Flushed native context sealed by reachable Git audit; null before the first audited snapshot. */
  checkpoint(agent: Agent): Promise<ContextCheckpoint | null>
  status(agent: Agent): Promise<RuntimeStatus>
  stop(agent: Agent, options?: { signal?: AbortSignal }): Promise<RuntimeStopResult>
}
export declare function apply(ctx: Context, config?: Config): Promise<void>
declare module '@deepseek-ai/cordis' { interface Context { mbotRuntime: MBotRuntime } }
declare module '@deepseek-ai/dsh-session/types' { interface PluginRecordMap {
  'plugin:mbot/runtime-turn': RuntimeTurnReceipt
  'plugin:mbot/worker-assignment': WorkerAssignment
  'plugin:mbot/context-snapshot': ContextCheckpoint['snapshot']
  'plugin:mbot/compact-input': CompactionProof['input']
  'plugin:mbot/compact-output': NonNullable<CompactionProof['output']>
  'plugin:mbot/domain-dream-input': { schemaVersion: 1; maintenanceId: string; scope: ConversationViewScope; head: string; captureHash: string; requestHash: string }
  'plugin:mbot/domain-dream-output': { schemaVersion: 1; maintenanceId: string; captureHash: string; requestHash: string; planHash: string; rawOutputHash: string; usage: null | { inputTokens?: number; outputTokens?: number; totalTokens?: number } }
  'plugin:mbot/domain-dream-result': { schemaVersion: 1; maintenanceId: string; outcome: 'committed' | 'aborted'; commit?: string; checkpointHash?: string }
  'plugin:mbot/domain-compact-result': { schemaVersion: 1; maintenanceId: string; outcome: 'committed' | 'aborted'; commit?: string; checkpointHash?: string }
} }
declare module '@deepseek-ai/dsh-llm/types' {
  interface LlmRequestPurposeMap { 'mbot-compaction': true; 'mbot-domain-dream': true }
}
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'mbot-owner-rpc': { kind: 'user'; rpcId: string; mbot: OwnerMailboxBinding & {
      schemaVersion: 1; botId: string; requestId: string; fingerprint: string; correlationId?: string
    } }
    'mbot-conversation-rpc': { kind: 'user'; rpcId: string; mbot: ConversationMailboxBinding & {
      requestId: string; fingerprint: string; correlationId?: string
    } }
  }
}
