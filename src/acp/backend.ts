import type {
  AvailableCommand, ContentBlock, McpServer, PromptResponse, RequestPermissionRequest,
  RequestPermissionResponse, SessionUpdate,
} from '@agentclientprotocol/sdk'
import type { AcpOption, OptionValue } from '../options/options.js'
import type { HostPermissions } from './permissions.js'
import type { QuotaView } from '../usage/quota.js'
import type { ReportedCost } from '../usage/tokens.js'
import type { BackendToolActivity, BackendToolCompatibility } from '../tools/tool-activity.js'
import type { BackendChildSessionData, BackendChildSessionReference } from './child-session.js'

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
  onResumeFallback?(reason: string): void
  mcpServers?: McpServer[]
  permissions?: HostPermissions
  /** Temporary session used to inspect the agent's advertised capabilities. */
  probe?: boolean
  collectRequestUsage?: boolean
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
  /** Completed requests observed so far in this prompt. Final usage is reconciled separately. */
  requestUsage?(requests: readonly BackendRequestUsage[]): void
  approve(request: RequestPermissionRequest): Promise<RequestPermissionResponse>
}

export interface ChildSessionObserver {
  observe(reference: BackendChildSessionReference): string | undefined
  collect(reference: BackendChildSessionReference, data: BackendChildSessionData): Promise<void>
  known(): readonly BackendChildSessionReference[]
}

type UsageTools = ReadonlyArray<Pick<BackendToolActivity, 'id' | 'name' | 'kind'>>

export interface BackendRequestUsage {
  requestId: string
  usage: NonNullable<PromptResponse['usage']>
  granularity: 'request' | 'step'
  responseModel?: string
  tools?: UsageTools
  /** The next inference in this prompt consumed the outputs of these completed tools. */
  continuation?: { nextRequestId: string; toolCallIds: string[] }
}

export interface BackendPromptResponse extends PromptResponse {
  requestId?: string
  responseModel?: string
  tools?: UsageTools
  requests?: readonly BackendRequestUsage[]
}

export interface BackendSession {
  readonly id: string
  readonly resumed: boolean
  readonly connectionSignal?: AbortSignal
  readonly reuseScope?: 'turn' | 'idle'
  readonly image: boolean
  readonly availableCommands?: readonly AvailableCommand[]
  observeCommands(listener: (commands: readonly AvailableCommand[]) => void, signal: AbortSignal): Promise<void>
  clearCommandObserver(): void
  waitForCommands(signal: AbortSignal, timeoutMs?: number): Promise<readonly AvailableCommand[] | undefined>
  models(): BackendModel[]
  contextWindow(): number | undefined
  contextUsage(): { used: number; size: number } | undefined
  reportedSessionCost(): ReportedCost | undefined
  observeUsage?(listener: (context: ReturnType<BackendSession['contextUsage']>) => void): void
  observeChildSessions?(observer: ChildSessionObserver): void
  readChildSession?(reference: BackendChildSessionReference, signal: AbortSignal): Promise<BackendChildSessionData | undefined>
  select(model: string, effort: string | undefined, signal: AbortSignal): Promise<void>
  efforts(): BackendModel[]
  options(): AcpOption[]
  applyOptions(values: ReadonlyMap<string, OptionValue>, signal: AbortSignal): Promise<void>
  syncPermissions(signal: AbortSignal): Promise<void>
  compact(signal: AbortSignal, onResponse?: (response: BackendPromptResponse) => void): Promise<boolean>
  promptRequestSize(input: ContentBlock[]): PromptRequestSize
  prompt(input: ContentBlock[], callbacks: TurnCallbacks, signal: AbortSignal, promptSignal?: AbortSignal): Promise<BackendPromptResponse>
  sampleRequestUsage?(ready?: () => boolean): Promise<void> | undefined
  close(): Promise<void>
}

export interface AgentBackend {
  readonly fingerprint: string
  readonly toolCompatibility: BackendToolCompatibility
  readonly quota?: BackendQuota
  cachedContextWindow(model: string): number | undefined
  models(signal?: AbortSignal, refresh?: boolean): Promise<BackendModel[]>
  inspect(model: string, signal?: AbortSignal, cwd?: string): Promise<ModelInspection>
  open(location: SessionLocation, signal: AbortSignal): Promise<BackendSession>
  readChildSession?(parentId: string, reference: BackendChildSessionReference, cwd: string, signal: AbortSignal): Promise<BackendChildSessionData | undefined>
}

export interface BackendQuota {
  read(refresh: boolean, signal: AbortSignal): Promise<QuotaView>
  invalidate(): void
}
