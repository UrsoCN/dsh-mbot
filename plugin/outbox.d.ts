/** Maintained @xmanrui/dsh-im@5.12.0-mbot.2 captured-route-v1 surface. */
export interface CapturedRoute {
  eventId: string; messageId: string; conversationId: string; actorId: string
  threadId?: string; capturedEvidenceHash: string
}
export interface CapturedTargetInput {
  channel: 'telegram' | 'qq'; accountId: string; fingerprint: string; route: CapturedRoute
}
export interface CapturedTarget extends CapturedTargetInput { contract: 'captured-route-v1'; replyRoute: string }
export interface CapturedDeliveryResult {
  sent: boolean; deliveryOutcome: 'confirmed' | 'unknown'; receipt?: { messageId: string }
  verification?: 'captured-route-v1'; platformContractVersion?: 2
}
export interface CapturedReplyController {
  replyChecked(accountId: string, route: CapturedRoute, text: string,
    options: { expectedFingerprint: string; signal?: AbortSignal }): Promise<CapturedDeliveryResult>
}
declare const transportBrand: unique symbol
export interface CapturedReplyTransport {
  readonly [transportBrand]: true
  readonly target: Readonly<CapturedTarget>
}
export declare function capturedReplyTarget(input: CapturedTargetInput): Readonly<CapturedTarget>
export declare function capturedReplyTransport(controller: CapturedReplyController, input: CapturedTargetInput): CapturedReplyTransport
export interface ReplyAcknowledgement {
  replyId: string; replyHash: string; targetHash: string; attemptId: string; receipt: { messageId: string }
}
export interface OutboxReceipt {
  schemaVersion: 1; phase: 'pending' | 'claimed' | 'uncertain' | 'delivered' | 'acked'; verified: boolean
  replyId: string; requestId: string; rpcId: string; botId: string; sessionId: string; replyRoute: string
  replyHash: string; textHash: string; targetHash: string; attempts: number; attemptId?: string
  audit: Omit<NonNullable<import('./runtime.js').MessageResult['audit']>, 'observedHead'>
  receipt?: { messageId: string }; ack?: ReplyAcknowledgement
}
export interface ReplyOutbox {
  readonly target: Readonly<CapturedTarget>
  /** Requires a settled native/Git/journal receipt. Never dispatches. */
  enqueue(requestId: string): Promise<OutboxReceipt>
  /** Metadata only; verified=false preserves the ledger but forbids release. */
  inspect(requestId: string): Promise<OutboxReceipt | undefined>
  /** Retries use the same captured SDK attempt; unknown never causes a raw resend. */
  deliver(requestId: string, options?: { signal?: AbortSignal }): Promise<OutboxReceipt>
  /** Only a durable confirmed provider receipt can be acknowledged. */
  ack(requestId: string, acknowledgement: ReplyAcknowledgement): Promise<OutboxReceipt>
}
