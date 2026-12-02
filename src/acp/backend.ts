import type {
  AvailableCommand, ContentBlock, McpServer, PromptResponse, RequestPermissionRequest,
  RequestPermissionResponse, SessionUpdate,
} from '@agentclientprotocol/sdk'
import type { AcpOption, OptionValue } from '../options/options.js'
import type { HostPermissions } from './permissions.js'
import type { QuotaView } from '../usage/quota.js'
import type { ReportedCost } from '../usage/tokens.js'
import type { BackendToolActivity, BackendToolCompatibility } from '../tools/tool-activity.js'

export interface BackendModel {
  id: string
  name: string
  description?: string
  contextWindow?: number
}

export interface ModelInspection {
  model: BackendModel
  image: boolean
  efforts: readonly BackendModel[]
  options: readonly AcpOption[]
  discoverContextWindow?(signal?: AbortSignal): Promise<number | undefined>
}

export interface SessionLocation {
  cwd: string
  previousSessionId?: string
  previousModel?: string
  previousEffort?: string
  mcpServers?: McpServer[]
  permissions?: HostPermissions
}

export interface PromptRequestSize {
  bytes: number
  maxBytes?: number
  textCharacters: number
  maxTextCharacters?: number
}

export interface TurnCallbacks {
  update(update: SessionUpdate): void
  toolActivity?(activity: BackendToolActivity): void
  approve(request: RequestPermissionRequest): Promise<RequestPermissionResponse>
}

export interface BackendPromptResponse extends PromptResponse {
  responseModel?: string
}

export interface BackendSession {
  readonly id: string
  readonly resumed: boolean
  readonly reusable: boolean
  readonly image: boolean
  readonly availableCommands?: readonly AvailableCommand[]
  observeCommands(listener: (commands: readonly AvailableCommand[]) => void, signal: AbortSignal): Promise<void>
  clearCommandObserver(): void
  waitForCommands(signal: AbortSignal, timeoutMs?: number): Promise<readonly AvailableCommand[] | undefined>
  models(): BackendModel[]
  contextWindow(): number | undefined
  contextUsage(): { used: number; size: number } | undefined
  reportedSessionCost(): ReportedCost | undefined
  select(model: string, effort: string | undefined, signal: AbortSignal): Promise<void>
  efforts(): BackendModel[]
  options(): AcpOption[]
  applyOptions(values: ReadonlyMap<string, OptionValue>, signal: AbortSignal): Promise<void>
  syncPermissions(signal: AbortSignal): Promise<void>
  compact(signal: AbortSignal): Promise<boolean>
  promptRequestSize(input: ContentBlock[]): PromptRequestSize
  prompt(input: ContentBlock[], callbacks: TurnCallbacks, signal: AbortSignal): Promise<BackendPromptResponse>
  close(): Promise<void>
}

export interface AgentBackend {
  readonly fingerprint: string
  readonly toolCompatibility: BackendToolCompatibility
  readonly quota?: BackendQuota
  cachedContextWindow(model: string): number | undefined
  models(signal?: AbortSignal): Promise<BackendModel[]>
  inspect(model: string, signal?: AbortSignal, cwd?: string): Promise<ModelInspection>
  open(location: SessionLocation, signal: AbortSignal): Promise<BackendSession>
}

export interface BackendQuota {
  read(refresh: boolean, signal: AbortSignal): Promise<QuotaView>
  invalidate(): void
}
