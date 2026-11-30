import type {
  ContentBlock, McpServer, PromptResponse, RequestPermissionRequest,
  RequestPermissionResponse, SessionUpdate,
} from '@agentclientprotocol/sdk'
import type { AcpOption, OptionValue } from './options.js'

export interface BackendModel {
  id: string
  name: string
  description?: string
  contextWindow?: number
}

export interface ModelInspection {
  model: BackendModel
  agentName?: string
  image: boolean
  efforts: readonly BackendModel[]
  options: readonly AcpOption[]
}

export interface SessionLocation {
  cwd: string
  previousSessionId?: string
  mcpServers?: McpServer[]
}

export interface TurnCallbacks {
  update(update: SessionUpdate): void
  approve(request: RequestPermissionRequest): Promise<RequestPermissionResponse>
}

export interface BackendSession {
  readonly id: string
  readonly resumed: boolean
  readonly image: boolean
  models(): BackendModel[]
  contextWindow(): number | undefined
  select(model: string, effort: string | undefined, signal: AbortSignal): Promise<void>
  efforts(): BackendModel[]
  options(): AcpOption[]
  applyOptions(values: ReadonlyMap<string, OptionValue>, signal: AbortSignal): Promise<void>
  prompt(input: ContentBlock[], callbacks: TurnCallbacks, signal: AbortSignal): Promise<PromptResponse>
  close(): Promise<void>
}

export interface AgentBackend {
  readonly fingerprint: string
  models(signal?: AbortSignal): Promise<BackendModel[]>
  inspect(model: string, signal?: AbortSignal, cwd?: string): Promise<ModelInspection>
  open(location: SessionLocation, signal: AbortSignal): Promise<BackendSession>
}
