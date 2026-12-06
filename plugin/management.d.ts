import type { Context } from '@deepseek-ai/cordis'
import { TypertRemoteService, type InvocationDescriptor } from '@deepseek-ai/dsh-typert-protocol'
import type { MBotService, BotRegistration, BotRegistrySnapshot } from './index.js'
import type { ModelSelection } from '@deepseek-ai/dsh-agent'
export type ManagementRequest = { revision: number } & (
  | { action: 'runtime-read' }
  | { action: 'runtime'; expectedVersion: string; updates: { workers: boolean; compactMaxBytes: number } }
  | { action: 'init' | 'import'; directory: string }
  | { action: 'select' | 'repair' | 'remove' | 'open' | 'config-read'; botId: string }
  | { action: 'config'; botId: string; expectedVersion: string; updates: Record<string, string | number | null> }
  | { action: 'model'; botId: string; expectedVersion: string; selection: ModelSelection }
)
export interface BotDiagnostic { botId: string; status: 'attention' | 'ready'; issues: { code: string; message: string }[] }
export interface WorkspaceConfigField { stored: string; value: string | number; source: string; default: string | number; masked: boolean }
export type WorkspaceConfigView = { botId: string; version: string; fields: Record<string, WorkspaceConfigField> }
export interface ManagementSnapshot { registry: BotRegistrySnapshot; diagnostics: BotDiagnostic[];
  configurations: (WorkspaceConfigView | { botId: string; error: string })[]; runtimeConfiguration: RuntimeConfiguration | null }
export interface RuntimeConfiguration { version: string; workers: boolean; compactMaxBytes: number }
export interface MainModelConfiguration { version: string; sessionId: string; selection: ModelSelection | null }
export interface ModelConfiguration { providers: { id: string; name: string; models: { provider: string; id: string; name: string }[];
  credentialRefs: { ref: string; configured: boolean; source: string; writable: boolean; masked: string | null }[]; unavailable?: boolean }[] }
export interface ManagementResult { ok: boolean; text: string; botId?: string; sessionId?: string; commit?: string; version?: string; changed?: boolean; registryRevision?: number; runtimeConfiguration?: RuntimeConfiguration | null;
  effective?: Record<string, { value: string | number; source: string }>; configuration?: WorkspaceConfigView; models?: ModelConfiguration; mainModel?: MainModelConfiguration | null }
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
