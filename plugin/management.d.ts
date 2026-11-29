import type { Context } from '@deepseek-ai/cordis'
import { TypertRemoteService, type InvocationDescriptor } from '@deepseek-ai/dsh-typert-protocol'
import type { MBotService, BotRegistration, BotRegistrySnapshot } from './index.js'
export type ManagementRequest = { revision: number } & (
  | { action: 'init' | 'import'; directory: string }
  | { action: 'select' | 'repair' | 'remove' | 'open'; botId: string }
  | { action: 'config'; botId: string; updates: Record<string, string | number | null> }
)
export interface BotDiagnostic { botId: string; status: 'attention' | 'ready'; issues: { code: string; message: string }[] }
export interface ManagementSnapshot { registry: BotRegistrySnapshot; diagnostics: BotDiagnostic[] }
export interface ManagementResult { ok: boolean; text: string; botId?: string; sessionId?: string; commit?: string;
  effective?: Record<string, { value: string | number; source: string }> }
export declare function managementRequest(value: unknown): ManagementRequest
export declare const managementDescriptors: InvocationDescriptor[]
export declare function inspectBot(host: MBotService, bot: BotRegistration, signal?: AbortSignal): Promise<BotDiagnostic>
export declare class MBotManagement extends TypertRemoteService {
  static inject: string[]
  constructor(ctx: Context)
  snapshot(signal?: AbortSignal): Promise<ManagementSnapshot>
  execute(input: ManagementRequest, signal?: AbortSignal): Promise<ManagementResult>
}
declare module '@deepseek-ai/cordis' { interface Context { mbotManagement: MBotManagement } }
