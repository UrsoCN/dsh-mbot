export interface CapturedRoute {
  eventId: string; messageId: string; conversationId: string; actorId: string;
  threadId?: string; capturedEvidenceHash: string;
}
export interface ExternalEvidence {
  version: 1; platformContractVersion: 2; channel: 'telegram' | 'qq';
  botId: string; fingerprint: string; eventId: string; messageId: string;
  actor: { kind: 'user'; id: string }; conversation: { kind: 'dm' | 'group'; id: string };
  at: string; text: string; mentions: Array<{ id?: string; username?: string; key?: string; isAccount: boolean }>;
  mentionedAccount: boolean; source: { kind: 'authenticated-provider-event'; hash: string; payload: unknown };
  reply: CapturedRoute; replay: { kind: string; resumeCursor: boolean; gapPossible: true };
}
export interface AccountEvidence { fingerprint: string; identity: { id: string; username?: string; appId?: string } }
export type NormalizedExternalEvidence = Omit<ExternalEvidence, 'reply'> & { reply: Omit<CapturedRoute, 'capturedEvidenceHash'> };
export interface DeliveryResult {
  sent: boolean; deliveryOutcome: 'confirmed' | 'unknown'; receipt?: { messageId: string };
  verification?: 'captured-route-v1'; platformContractVersion?: 2;
}
export function refusal(code: string): Error & { code: string };
export function canonical(value: unknown): string;
export function digest(value: unknown): string;
export function accountFingerprint(channel: string, botId: string, identity: object): string;
export function normalizeConsumerMode(value?: string): 'standalone' | 'external-consumer';
export function normalizeTelegramExternal(update: unknown, account: AccountEvidence & { botId: string }): NormalizedExternalEvidence;
export function normalizeQqExternal(message: unknown, account: AccountEvidence & { botId: string }): NormalizedExternalEvidence;
export class CapturedInboundStore {
  constructor(path: string);
  capture(evidence: NormalizedExternalEvidence): Promise<ExternalEvidence>;
  accept(evidence: ExternalEvidence): Promise<void>;
  reply(channel: string, botId: string, fingerprint: string, route: CapturedRoute, text: string,
    send: (evidence: ExternalEvidence, text: string, signal?: AbortSignal) => Promise<{ id: string }>,
    signal?: AbortSignal): Promise<DeliveryResult>;
}
export class ExternalConsumerController {
  constructor(options: {
    channel: 'telegram' | 'qq'; closed(): boolean; config(botId: string): { consumerMode?: string };
    runtime(botId: string): { status: { ready: boolean }; readonly externalSignal?: AbortSignal; externalAccount(): Promise<AccountEvidence>;
      externalStore: CapturedInboundStore; replyFromCaptured(evidence: ExternalEvidence, text: string, signal?: AbortSignal): Promise<{ id: string }> };
    transition<T>(botId: string, operation: () => Promise<T>): Promise<T>;
    save(config: object): Promise<object>; stop(botId: string): Promise<void>; start(config: object): Promise<unknown>;
    normalize(event: unknown, account: AccountEvidence & { botId: string }): NormalizedExternalEvidence;
  });
  describe(botId: string): Promise<object>;
  consume(botId: string, options: { expectedFingerprint: string; onEvent(evidence: ExternalEvidence,
    context: { signal: AbortSignal }): Promise<{ accepted: true }>; signal?: AbortSignal }): Promise<() => void>;
  accept(botId: string, runtime: object, event: unknown, context?: { signal?: AbortSignal }): Promise<{ accepted: true }>;
  reply(botId: string, route: CapturedRoute, text: string, options: { expectedFingerprint: string; signal?: AbortSignal }): Promise<DeliveryResult>;
  drainRuntime(runtime: object): Promise<void>;
  history(): never; has(botId: string): boolean; remove(botId: string): void; close(): void;
}
