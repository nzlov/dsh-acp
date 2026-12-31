import { createHash, randomUUID } from 'node:crypto'
import { win32 } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import {
  client, ndJsonStream, RequestError,
  type AgentCapabilities, type AgentRequestMethod, type AgentRequestParamsByMethod, type AvailableCommand,
  type ClientConnection, type ContentBlock, type SessionConfigOption, type SessionModeState,
} from '@agentclientprotocol/sdk'
import type {
  AgentBackend, BackendModel, BackendPromptResponse, BackendQuota, BackendSession,
  ChildSessionObserver, ModelInspection, PromptRequestSize, SessionLocation, TurnCallbacks,
} from './backend.js'
import { readAgyChildHistory } from './agy-child-history.js'
import { agyPlanOption } from './agy-options.js'
import { agyHeadlessArgs, openAgyHeadless, promptAgyHeadless } from './agy-prompt.js'
import type { AgyHeadlessCursor } from './agy-headless.js'
import { AgyQuotaCache } from './agy-quota.js'
import { readCodexContextWindows } from './codex-catalog.js'
import { readCodexChildHistory, type CodexChildHistoryOptions } from './codex-child-history.js'
import type { BackendChildSessionReference } from './child-session.js'
import { spawnCommand } from './command-launch.js'
import {
  createCodexRequestUsage, observeCodexRequestUsage, type CodexRequestUsageCollector, type CodexTracedChildSession,
} from './codex-request-usage.js'
import { codexResponseModel } from './codex-usage.js'
import type { AgentConfig } from '../config.js'
import { acceptsOptionValue, type AcpOption, type OptionValue } from '../options/options.js'
import {
  agyPermissionMode, codexAgentName, codexPermissionMode, isAgy, isAgyPermissionFlag, launchArgs, permissionKey,
  type HostPermissions,
} from './permissions.js'
import { acpProcessEnv } from './process-env.js'
import { contextUsage, reportedCost, type ReportedCost } from '../usage/tokens.js'
import { acpToolCompatibility, createAcpToolActivityNormalizer } from './tool-compat.js'
import type { BackendToolActivity } from '../tools/tool-activity.js'

type SelectOption = Extract<SessionConfigOption, { type: 'select' }>

const defaultModel: BackendModel = { id: 'default', name: '底座默认模型' }
const cancelled = { outcome: { outcome: 'cancelled' as const } }
const sessionUpdateGraceMs = 150
const contextResumeTimeoutMs = 1_000
const codexMaxPromptTextCharacters = 1_048_576
const codexResumeRetryDelaysMs = [100, 250, 500, 1_000, 1_000]

function codexHistoryOptions(
  config: AgentConfig, cwd: string, args: readonly string[], env: NodeJS.ProcessEnv,
): CodexChildHistoryOptions {
  const launch = env.CODEX_PATH
    ? { command: env.CODEX_PATH, args: [] }
    : { command: config.command, args: [...args, 'cli'] }
  return { ...launch, cwd, env }
}

interface SessionState {
  usage?: ReturnType<typeof contextUsage>
  cost?: ReportedCost
  configOptions?: SessionConfigOption[]
  commands?: readonly AvailableCommand[]
}

function optionValues(option: SelectOption): BackendModel[] {
  return option.options.flatMap(entry => ('options' in entry ? entry.options : [entry]).map(value => ({
    id: value.value,
    name: value.name,
    ...(value.description ? { description: value.description } : {}),
  })))
}

function modelOption(option: SessionConfigOption): option is SelectOption {
  return option.type === 'select' && (option.category === 'model' || (option.category == null && option.id === 'model'))
}

function effortOption(option: SessionConfigOption): option is SelectOption {
  return option.type === 'select' && (option.category === 'thought_level'
    || (option.category == null && /^(effort|reasoning[_-]?effort|thinking([_-]?level)?|thought[_-]?level)$/i.test(option.id)))
}

function extensionOption(option: SessionConfigOption): AcpOption {
  const label = { id: option.id, name: option.name, ...(option.description && { description: option.description }) }
  return option.type === 'boolean'
    ? { ...label, type: 'boolean', currentValue: option.currentValue }
    : { ...label, type: 'select', currentValue: option.currentValue, values: optionValues(option) }
}

async function interruptible<T>(start: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  let abort!: () => void
  const interrupted = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
  })
  try {
    return await Promise.race([start(), interrupted])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

function unavailableSessionReason(error: unknown, agentName: string | undefined, sessionId: string): string | undefined {
  if (!(error instanceof RequestError)) return
  const reason = `(${error.code}) ${error.message}`
  if (error.code === -32002 || error.code === -32601) return reason
  if (error.code !== -32602) return

  // The Pi bridges put their missing-session details in different JSON-RPC fields.
  if (agentName === 'pi-acp' && error.data === `Unknown sessionId: ${sessionId}`) {
    return `${reason}: ${error.data}`
  }
  if (agentName === 'openma-pi-acp' && error.message === `Invalid params: unknown session: ${sessionId}`) return reason
}

function codexThreadInUse(error: unknown, sessionId: string): boolean {
  if (!(error instanceof RequestError) || error.code !== -32600) return false
  const { data } = error
  return data !== null && typeof data === 'object'
    && 'reason' in data && data.reason === 'thread_active_writer'
    && 'threadId' in data && data.threadId === sessionId
}

async function resumeWithRetry<T>(
  resume: () => Promise<T>, agentName: string | undefined, sessionId: string, signal: AbortSignal,
): Promise<T> {
  // Codex can hold the thread's writer lock while the previous ACP connection shuts down.
  for (let attempt = 0; ; attempt++) {
    try {
      return await interruptible(resume, signal)
    } catch (error) {
      const wait = codexResumeRetryDelaysMs[attempt]
      if (wait === undefined || agentName !== codexAgentName || !codexThreadInUse(error, sessionId)) throw error
      await delay(wait, undefined, { signal })
    }
  }
}

class StdioPeer {
  readonly connection: ClientConnection
  callbacks?: TurnCallbacks
  commandsChanged?: (commands: readonly AvailableCommand[]) => void
  usageChanged?: (context: SessionState['usage']) => void
  private sessionId?: string
  private readonly sessions = new Map<string, SessionState>()
  private onSessionUpdate?: () => void
  private readonly requestNamespace = randomUUID()
  private nextRequestId = 0
  readonly child: ReturnType<typeof spawnCommand>
  readonly exited: Promise<void>
  beforeTraceClose?: () => Promise<void>

  constructor(
    config: AgentConfig, cwd: string, args: string[], env: NodeJS.ProcessEnv,
    readonly requestUsage?: CodexRequestUsageCollector,
  ) {
    const child = spawnCommand(config.command, args, {
      cwd,
      env: requestUsage?.env ?? env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.child = child
    this.exited = new Promise(resolve => {
      child.once('close', () => {
        void Promise.resolve(this.beforeTraceClose?.()).catch(() => {})
          .finally(() => this.requestUsage?.close()).finally(resolve).catch(() => {})
      })
    })
    child.stderr.resume()
    const protocol = client({ name: 'dsh-acp' })
      .onNotification('session/update', ({ params }) => {
        const { sessionId, update } = params
        if (this.sessionId !== undefined && this.sessionId !== sessionId) return
        const state = this.sessions.get(sessionId) ?? {}
        if (update.sessionUpdate === 'usage_update') {
          state.usage = contextUsage(update) ?? state.usage
          state.cost = reportedCost(update.cost) ?? state.cost
        } else if (update.sessionUpdate === 'available_commands_update') {
          state.commands = update.availableCommands
        } else if (update.sessionUpdate === 'config_option_update') {
          state.configOptions = update.configOptions
        } else {
          if (this.sessionId === sessionId) this.callbacks?.update(update)
          return
        }
        this.sessions.set(sessionId, state)
        if (this.sessionId === sessionId) {
          this.onSessionUpdate?.()
          if (update.sessionUpdate === 'available_commands_update') this.commandsChanged?.(update.availableCommands)
          if (update.sessionUpdate === 'usage_update') this.usageChanged?.(contextUsage(update))
          this.callbacks?.update(update)
        }
      })
      .onRequest('session/request_permission', async ({ params }) => {
        if (params.sessionId !== this.sessionId || !this.callbacks) return cancelled
        return this.callbacks.approve(params)
      })
    this.connection = protocol.connect(ndJsonStream(
      Writable.toWeb(child.stdin) as unknown as Parameters<typeof ndJsonStream>[0],
      Readable.toWeb(child.stdout) as unknown as Parameters<typeof ndJsonStream>[1],
    ))
    child.on('error', error => this.connection.close(error))
    child.once('close', (code, signal) => {
      this.connection.close(new Error(`ACP 进程退出（${signal ?? code ?? 'unknown'}）`))
    })
  }

  request<Method extends AgentRequestMethod>(method: Method, params: AgentRequestParamsByMethod[Method]) {
    // SDK 1.4 allocates one sequential numeric ID per outbound request.
    if (!this.connection.signal.aborted) this.nextRequestId++
    return this.connection.agent.request(method, params)
  }

  promptRequestId(): string {
    return `${this.requestNamespace}:${this.nextRequestId}`
  }

  promptBytes(sessionId: string, prompt: ContentBlock[]): number {
    return Buffer.byteLength(JSON.stringify({
      jsonrpc: '2.0', id: this.nextRequestId, method: 'session/prompt', params: { sessionId, prompt },
    }) + '\n')
  }

  bindSession(sessionId: string): SessionState {
    const state = this.sessions.get(sessionId) ?? {}
    this.sessions.clear()
    this.sessions.set(sessionId, state)
    this.sessionId = sessionId
    return state
  }

  forgetSession(sessionId: string): void {
    this.sessions.delete(sessionId)
  }

  async waitForUpdate(ready: () => boolean, signal: AbortSignal, timeoutMs = sessionUpdateGraceMs): Promise<void> {
    if (ready()) return
    const wait = AbortSignal.any([signal, this.connection.signal, AbortSignal.timeout(timeoutMs)])
    try {
      // An agent can publish state in a separate notification just after the RPC response.
      await interruptible(() => new Promise<void>(resolve => {
        this.onSessionUpdate = () => { if (ready()) resolve() }
      }), wait)
    } catch {
      signal.throwIfAborted()
    } finally {
      this.onSessionUpdate = undefined
    }
  }

  async close(): Promise<void> {
    this.callbacks = undefined
    this.connection.close()
    this.child.stdin?.end()
    await this.waitForExit()
    if (this.child.exitCode !== null || this.child.signalCode !== null || !this.child.pid) return
    this.child.kill()
    await this.waitForExit()
    if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill('SIGKILL')
  }

  private async waitForExit(): Promise<void> {
    const timer = new AbortController()
    try {
      await Promise.race([this.exited, delay(250, undefined, { signal: timer.signal })])
    } finally {
      timer.abort()
    }
  }
}

class StdioSession implements BackendSession {
  private readonly state: SessionState
  private readonly maxTextCharacters?: number
  private commandsBeforeSelection?: readonly AvailableCommand[]
  private acpClosed = false
  private reusable = true
  private hasPrompted = false
  private headlessCursor?: AgyHeadlessCursor
  private headlessAbort?: AbortController
  private childObserver?: ChildSessionObserver
  private readonly childReferences = new Map<string, BackendChildSessionReference>()

  constructor(
    readonly id: string,
    readonly resumed: boolean,
    private readonly peer: StdioPeer,
    private readonly capabilities: AgentCapabilities,
    configOptions: SessionConfigOption[] | null | undefined,
    private readonly previous: Pick<SessionLocation, 'previousModel' | 'previousEffort'> | undefined,
    private readonly config: AgentConfig,
    readonly agentName?: string,
    private readonly permissions?: HostPermissions,
    private readonly modes?: SessionModeState | null,
    private readonly resolveDefaultEffort?: (model: string, signal: AbortSignal) => Promise<string | undefined>,
    private readonly headless?: { cwd: string; args: string[]; startupTimeoutMs: number },
    private readonly codexHistory?: CodexChildHistoryOptions,
  ) {
    this.state = peer.bindSession(id)
    if (configOptions?.length) this.state.configOptions = configOptions
    this.maxTextCharacters = config.maxPromptTextCharacters
      ?? (agentName === codexAgentName ? codexMaxPromptTextCharacters : undefined)
  }

  observeChildSessions(observer: ChildSessionObserver): void {
    if (!this.headless && !this.codexHistory) return
    this.childObserver = observer
    for (const reference of observer.known()) {
      if (!this.childReferences.has(reference.sessionId)) this.childReferences.set(reference.sessionId, reference)
    }
    if (this.peer.requestUsage) this.peer.beforeTraceClose = async () => {
      await this.collectCodexChildren(AbortSignal.timeout(1_000))
    }
  }

  async readChildSession(reference: BackendChildSessionReference, signal: AbortSignal) {
    if (this.codexHistory) return this.peer.requestUsage?.readChild(this.id, reference.sessionId, signal)
  }

  private childActivity(activity: BackendToolActivity): BackendToolActivity {
    if (!this.childObserver || !activity.content?.some(item => item.type === 'session')) return activity
    return { ...activity, content: activity.content.map(item => {
      if (item.type !== 'session' || item.sessionId === this.id) return item
      const { type, historyKey: _historyKey, ...partial } = item
      const reference = { ...this.childReferences.get(item.sessionId), ...partial }
      this.childReferences.set(item.sessionId, reference)
      const historyKey = this.childObserver?.observe(reference)
      return historyKey ? { type, ...reference, historyKey } : item
    }) }
  }

  private async collectCodexChildren(signal: AbortSignal): Promise<readonly CodexTracedChildSession[]> {
    const observer = this.childObserver
    const history = this.codexHistory
    if (!observer || !history) return []
    const data = await this.peer.requestUsage?.readChildren(this.id, signal).catch(() => undefined) ?? []
    const traced = new Map(data.map(child => [child.sessionId, child]))
    const references = new Map(this.childReferences)
    for (const { sessionId } of traced.values()) {
      if (!references.has(sessionId)) references.set(sessionId, { sessionId })
    }
    await Promise.allSettled([...references.values()].map(async reference => {
      const trace = traced.get(reference.sessionId)
      const saved = await readCodexChildHistory(history, this.id, reference.sessionId, signal)
      if (saved) await observer.collect(reference, { ...saved, usages: trace?.usages ?? saved.usages })
      else if (trace) await observer.collect(reference, trace)
    }))
    return data
  }

  private publishCodexDelegations(
    children: readonly CodexTracedChildSession[], activities: ReadonlyMap<string, BackendToolActivity>,
    publish: (activity: BackendToolActivity) => void,
  ): void {
    const byChild = new Map<string, BackendToolActivity>()
    for (const activity of activities.values()) {
      for (const block of activity.content ?? []) {
        if (block.type === 'session' && !byChild.has(block.sessionId)) byChild.set(block.sessionId, activity)
      }
    }
    const patches = new Map<string, BackendToolActivity>()
    for (const { sessionId, delegation } of children) {
      if (this.childReferences.has(sessionId)) continue
      const { toolId, rootChildId, status } = delegation
      const observed = activities.get(toolId) ?? byChild.get(rootChildId)
      if (!observed && this.childReferences.has(rootChildId)) continue
      const id = observed?.id ?? toolId
      const previous = patches.get(id) ?? observed
      const activity = previous ?? { id, name: 'spawn_agent', kind: 'other', status: status ?? 'completed' }
      patches.set(id, { ...activity, content: [...(previous?.content ?? []), { type: 'session', sessionId }] })
    }
    for (const patch of patches.values()) publish(this.childActivity(patch))
  }

  private async collectAgyChildren(signal: AbortSignal): Promise<void> {
    const observer = this.childObserver
    if (!observer) return
    const env = acpProcessEnv(this.config.env)
    await Promise.allSettled([...this.childReferences.values()].map(async reference => {
      const child = await readAgyChildHistory(reference, env, signal)
      if (child) await observer.collect(reference, child)
    }))
  }

  private get configOptions(): SessionConfigOption[] {
    return this.state.configOptions ?? []
  }

  get availableCommands(): readonly AvailableCommand[] | undefined {
    return this.state.commands
  }

  async observeCommands(listener: (commands: readonly AvailableCommand[]) => void, signal: AbortSignal): Promise<void> {
    // A buffered list may still belong to the model selected before configuration.
    if (this.state.commands !== undefined) await this.waitForCommands(signal)
    this.peer.commandsChanged = listener
    if (this.state.commands !== undefined) listener(this.state.commands)
  }

  clearCommandObserver(): void {
    this.peer.commandsChanged = undefined
  }

  async waitForCommands(signal: AbortSignal, timeoutMs?: number): Promise<readonly AvailableCommand[] | undefined> {
    const before = this.commandsBeforeSelection
    if (before && this.state.commands === before) {
      // A model or mode switch can announce its replacement just after the selection response.
      await this.peer.waitForUpdate(() => this.state.commands !== before, signal)
    }
    this.commandsBeforeSelection = undefined
    await this.peer.waitForUpdate(() => this.state.commands !== undefined, signal, timeoutMs)
    return this.state.commands
  }

  get connectionSignal(): AbortSignal {
    return this.peer.connection.signal
  }

  get reuseScope(): BackendSession['reuseScope'] {
    const { child } = this.peer
    if (!this.reusable || this.acpClosed || this.connectionSignal.aborted || child.killed
      || child.exitCode !== null || child.signalCode !== null || !child.stdin?.writable || !child.stdout?.readable) return
    // Resume/load capabilities only matter once this live connection has gone away.
    return 'idle'
  }

  get image(): boolean {
    return this.capabilities.promptCapabilities?.image === true
  }

  contextWindow(): number | undefined {
    return this.contextUsage()?.size
  }

  contextUsage() {
    return this.state.usage
  }

  reportedSessionCost() {
    return this.state.cost
  }

  observeUsage(listener: NonNullable<StdioPeer['usageChanged']>): void {
    this.peer.usageChanged = listener
  }

  private async waitForContextWindow(signal: AbortSignal): Promise<void> {
    await this.peer.waitForUpdate(() => this.contextWindow() !== undefined, signal)
  }

  async inspectModel(model: string, cwd: string, signal: AbortSignal): Promise<number | undefined> {
    const current = this.configOptions.find(modelOption)?.currentValue ?? defaultModel.id
    let previousWindow: number | undefined
    if (model !== current) {
      await this.waitForContextWindow(signal)
      previousWindow = this.contextWindow()
    }
    await this.selectModel(model, signal)
    await this.waitForContextWindow(signal)
    const window = this.contextWindow()
    if (window !== undefined || previousWindow === undefined || this.capabilities.sessionCapabilities?.resume == null) {
      return window
    }

    // Agents can suppress an unchanged usage update. Resume the temporary
    // session on the same connection and check which model the sample belongs to.
    const resumeSignal = AbortSignal.any([signal, AbortSignal.timeout(contextResumeTimeoutMs)])
    try {
      const response = await interruptible(() => this.peer.request('session/resume', {
        sessionId: this.id, cwd, mcpServers: [],
      }), resumeSignal)
      if (response?.configOptions?.find(modelOption)?.currentValue !== model) return undefined
      await this.waitForContextWindow(signal)
      return this.contextWindow()
    } catch {
      signal.throwIfAborted()
      return undefined
    }
  }

  models(): BackendModel[] {
    const option = this.configOptions.find(modelOption)
    return option ? optionValues(option) : [defaultModel]
  }

  efforts(): BackendModel[] {
    const option = this.configOptions.find(effortOption)
    return option ? optionValues(option) : []
  }

  options(): AcpOption[] {
    return this.configOptions.flatMap(option => {
      const extension = this.extension(option)
      return extension === undefined ? [] : [extension]
    })
  }

  private automaticPermissions(permissions: HostPermissions): Record<string, string> | undefined {
    if (this.agentName === codexAgentName) return { mode: codexPermissionMode(permissions) }
    if (isAgy(this.config)) return
    const supports = (id: string, value: string) => {
      const option = this.configOptions.find(candidate => candidate.id === id)
      if (option) return option.type === 'select' && optionValues(option).some(entry => entry.id === value)
      return id === 'mode' && this.modes?.availableModes.some(mode => mode.id === value)
    }
    const key = permissionKey(permissions)
    if (supports('mode', key)) return { mode: key }
    if (permissions.autoReview) return
    const { sandbox, approval } = permissions
    if (supports('sandbox', sandbox) && supports('approval', approval)) return { sandbox, approval }
    if (approval === 'ask' && sandbox !== 'danger-full-access' && supports('mode', sandbox)) return { mode: sandbox }
  }

  private extension(option: SessionConfigOption): AcpOption | undefined {
    if (modelOption(option) || effortOption(option)) return undefined
    const mapping = this.automaticPermissions(this.permissions ?? { sandbox: 'workspace-write', approval: 'ask' })
    if (mapping && Object.hasOwn(mapping, option.id)) return undefined
    if (Object.values(this.config.permissionOptions ?? {}).some(values => Object.hasOwn(values, option.id))) return undefined
    const extension = extensionOption(option)
    return isAgy(this.config) ? (agyPlanOption(option.category, extension) ?? extension) : extension
  }

  async applyOptions(values: ReadonlyMap<string, OptionValue>, signal: AbortSignal): Promise<void> {
    for (const id of this.configOptions.map(option => option.id)) {
      const value = values.get(id)
      if (value === undefined) continue
      const option = this.configOptions.find(candidate => candidate.id === id)
      const extension = option && this.extension(option)
      if (!option || !extension || !acceptsOptionValue(extension, value)) continue
      const plan = isAgy(this.config) && agyPlanOption(option.category, extensionOption(option))
      const available = plan && option.type === 'select' ? optionValues(option).map(entry => entry.id) : undefined
      const target = available && value === 'default'
        ? (agyPermissionMode(this.permissions, available) ?? value)
        : value
      await this.selectOption(option, target, signal)
    }
  }

  async syncPermissions(signal: AbortSignal): Promise<void> {
    const { permissions, modes } = this
    if (!permissions) return
    const key = permissionKey(permissions)
    const values = this.config.permissionOptions?.[key]
      ?? this.automaticPermissions(permissions)
    if (!values || Object.keys(values).length === 0) {
      if (isAgy(this.config) && permissions.sandbox !== 'read-only') {
        const planMode = this.configOptions.find(option => agyPlanOption(option.category, extensionOption(option)))
        if (planMode?.type === 'select' && planMode.currentValue !== 'plan') {
          const target = agyPermissionMode(permissions, optionValues(planMode).map(entry => entry.id))
          if (target !== undefined) await this.selectOption(planMode, target, signal)
        }
        return
      }
      if (!values && key === 'danger-full-access:never') return
      throw new Error(`ACP 底座 ${this.config.id} 缺少 DSH 权限 ${key} 对应的 permissionOptions 配置`)
    }
    const advertised = (id: string) => this.configOptions.find(option => option.id === id)
    for (const [id, value] of Object.entries(values)) {
      const legacy = id === 'mode' && typeof value === 'string' && modes?.availableModes.some(mode => mode.id === value)
      if (!advertised(id) && !legacy) await this.peer.waitForUpdate(() => advertised(id) !== undefined, signal)
      const option = advertised(id)
      if (option) {
        await this.selectOption(option, value, signal)
      } else if (legacy) {
        if (modes?.currentModeId !== value) {
          this.commandsBeforeSelection = this.state.commands
          await interruptible(() => this.peer.request('session/set_mode', { sessionId: this.id, modeId: value }), signal)
        }
      } else {
        throw new Error(`ACP 底座 ${this.config.id} 未公布 DSH 权限 ${key} 需要的选项 ${id}`)
      }
    }
  }

  private async selectModel(model: string, signal: AbortSignal): Promise<void> {
    const selectedModel = this.configOptions.find(modelOption)
    if (selectedModel) {
      await this.selectOption(selectedModel, model, signal)
    } else if (model !== (this.previous?.previousModel ?? defaultModel.id)) {
      throw new Error(`底座没有公布模型 ${model}`)
    }
  }

  async initialEffort(model: string, signal: AbortSignal): Promise<string | undefined> {
    await this.selectModel(model, signal)
    await this.peer.waitForUpdate(() => this.configOptions.some(effortOption), signal)
    return this.configOptions.find(effortOption)?.currentValue
  }

  async select(model: string, effort: string | undefined, signal: AbortSignal): Promise<void> {
    await this.selectModel(model, signal)
    if (effort !== undefined || (this.resumed && this.previous?.previousEffort !== undefined)) {
      await this.peer.waitForUpdate(() => this.configOptions.some(effortOption), signal)
    }
    const selected = this.configOptions.find(effortOption)
    if (effort === undefined && selected && this.resolveDefaultEffort) {
      const initial = await this.resolveDefaultEffort(model, signal)
      if (initial === undefined) throw new Error(`ACP 底座未公布模型 ${model} 的默认推理档位`)
      // Updates received during discovery can change the resumed option.
      await this.selectOption(this.configOptions.find(effortOption) ?? selected, initial, signal)
    } else if (effort !== undefined) {
      if (selected) await this.selectOption(selected, effort, signal)
      else if (model !== this.previous?.previousModel || effort !== this.previous.previousEffort) {
        throw new Error(`模型 ${model} 没有公布推理档位`)
      }
    }
  }

  private async selectOption(
    option: SessionConfigOption,
    value: OptionValue,
    signal: AbortSignal,
  ): Promise<void> {
    if (option.type === 'boolean' ? typeof value !== 'boolean' : !optionValues(option).some(entry => entry.id === value)) {
      throw new Error(`ACP 选项 ${option.id} 不支持 ${value}`)
    }
    if (option.currentValue === value) return
    this.commandsBeforeSelection = this.state.commands
    if (modelOption(option)) this.state.usage = undefined
    const response = await interruptible(() => this.peer.request('session/set_config_option', {
      sessionId: this.id,
      configId: option.id,
      ...(typeof value === 'boolean' ? { type: 'boolean' as const, value } : { value }),
    }), signal)
    this.state.configOptions = response.configOptions
    if (this.configOptions.find(entry => entry.id === option.id)?.currentValue !== value) {
      throw new Error(`底座未确认 ACP 选项 ${option.id} 为 ${value}`)
    }
  }

  async compact(signal: AbortSignal, onResponse?: (response: BackendPromptResponse) => void): Promise<boolean> {
    signal.throwIfAborted()
    const commands = await this.waitForCommands(signal)
    if (!commands?.some(command => command.name === 'compact' && command.input == null)) return false
    const previousUsage = this.state.usage
    this.state.usage = undefined
    let compacted = false
    try {
      // ACP transports advertised slash commands as a separate prompt.
      const response = await this.prompt([{ type: 'text', text: '/compact' }], {
        update: () => {},
        approve: async () => cancelled,
      }, signal)
      onResponse?.(response)
      compacted = response.stopReason === 'end_turn'
      if (compacted) await this.peer.waitForUpdate(() => this.contextUsage() !== undefined, signal)
      return compacted
    } finally {
      if (!compacted) this.state.usage ??= previousUsage
    }
  }

  promptRequestSize(input: ContentBlock[]): PromptRequestSize {
    let textCharacters = 0
    for (const block of input) {
      if (block.type !== 'text') continue
      for (const _character of block.text) textCharacters++
    }
    return {
      bytes: this.peer.promptBytes(this.id, input),
      maxBytes: this.config.maxPromptRequestBytes,
      textCharacters,
      maxTextCharacters: this.maxTextCharacters,
    }
  }

  async prompt(input: ContentBlock[], callbacks: TurnCallbacks, signal: AbortSignal, promptSignal?: AbortSignal): Promise<BackendPromptResponse> {
    signal.throwIfAborted()
    if (this.peer.callbacks || this.headlessAbort) throw new Error('ACP 会话已在处理输入')
    if (this.config.maxPromptRequestBytes !== undefined || this.maxTextCharacters !== undefined) {
      const { bytes, maxBytes, textCharacters, maxTextCharacters } = this.promptRequestSize(input)
      if (maxBytes !== undefined && bytes > maxBytes) {
        throw new Error(`ACP 单次请求为 ${bytes} 字节，超过底座上限 ${maxBytes} 字节`)
      }
      if (maxTextCharacters !== undefined && textCharacters > maxTextCharacters) {
        throw new Error(`ACP 单次请求文本为 ${textCharacters} 字符，超过底座上限 ${maxTextCharacters} 字符`)
      }
    }
    if (this.headless) {
      const response = await this.promptHeadless(input, callbacks, signal)
      if (response) return response
    }
    signal.throwIfAborted()
    if (this.acpClosed) await this.resumeAgySession(signal)
    this.hasPrompted = true
    this.headlessCursor = undefined
    let reply = ''
    const observeTool = callbacks.toolActivity
    const normalizeTool = createAcpToolActivityNormalizer(this.agentName === codexAgentName ? this.id : undefined)
    const tools = new Map<string, NonNullable<BackendPromptResponse['tools']>[number]>()
    const codexActivities = new Map<string, BackendToolActivity>()
    let live: ReturnType<typeof observeCodexRequestUsage> | undefined
    this.peer.callbacks = {
      approve: callbacks.approve,
      update: update => {
        if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
          reply += update.content.text
        }
        const activity = normalizeTool(update)
        if (activity) {
          const { id, name, kind } = activity
          tools.set(id, {
            ...tools.get(id), id, ...(name !== undefined && { name }), ...(kind !== undefined && { kind }),
          })
          const enriched = this.childActivity(activity)
          if (this.codexHistory && observeTool) codexActivities.set(id, { ...codexActivities.get(id), ...enriched })
          observeTool?.(enriched)
        }
        if (activity || update.sessionUpdate === 'agent_message_chunk' || update.sessionUpdate === 'usage_update') live?.sample()
        callbacks.update(update)
      },
    }
    try {
      const requestId = this.peer.promptRequestId()
      const trace = this.agentName === codexAgentName ? await this.peer.requestUsage?.begin(this.id, signal) : undefined
      if (trace && callbacks.requestUsage) {
        live = observeCodexRequestUsage(trace, () => [...tools.values()], callbacks.requestUsage, signal)
        this.sampleRequestUsage = live.sampleForTool
      }
      let cancelSent = false
      const cancel = () => {
        if (cancelSent || this.acpClosed) return
        cancelSent = true
        void this.peer.connection.agent.notify('session/cancel', { sessionId: this.id }).catch(() => {})
      }
      const response = await interruptible(() => {
        const pending = this.peer.request('session/prompt', { sessionId: this.id, prompt: input })
        signal.addEventListener('abort', cancel, { once: true })
        if (promptSignal?.aborted) cancel()
        else promptSignal?.addEventListener('abort', cancel, { once: true })
        return pending
      }, signal).finally(() => {
        signal.removeEventListener('abort', cancel)
        promptSignal?.removeEventListener('abort', cancel)
        live?.close()
      })
      // Some CLIs return startup failures as text. An explanation may follow in a later chunk.
      if (/^(?:error:[ \t]*)?failed to construct executor:[ \t]*unknown model key[ \t]+\S+:[ \t]+model not found$/i.test(reply.trim())) {
        this.reusable = false
      }
      const responseModel = this.agentName === codexAgentName && codexResponseModel(response._meta)
      const observedTools = tools.size > 0 ? [...tools.values()] : undefined
      const cancelled = response.stopReason === 'cancelled'
      const requests = await trace?.read(observedTools, signal, !cancelled)
      if (cancelled && requests) callbacks.requestUsage?.(requests)
      if (this.agentName === codexAgentName) {
        const children = await this.collectCodexChildren(AbortSignal.any([signal, AbortSignal.timeout(2_000)]))
        if (observeTool && !signal.aborted) this.publishCodexDelegations(children, codexActivities, observeTool)
      }
      return {
        ...response, requestId, ...(responseModel && { responseModel }),
        ...(observedTools && { tools: observedTools }),
        ...(requests?.length && { requests }),
      }
    } finally {
      this.sampleRequestUsage = undefined
      this.peer.callbacks = undefined
    }
  }

  sampleRequestUsage?: (ready?: () => boolean) => Promise<void> | undefined

  private async promptHeadless(input: ContentBlock[], callbacks: TurnCallbacks, signal: AbortSignal): Promise<BackendPromptResponse | undefined> {
    const headless = this.headless
    if (!headless || !input.length || !input.every(block => block.type === 'text')) return
    const text = input.map(block => block.text)
    if (text.some(block => block.trimStart().startsWith('/'))) return
    const model = this.configOptions.find(modelOption)?.currentValue
    const effort = this.configOptions.find(effortOption)?.currentValue
    const planOption = this.configOptions.find(option => agyPlanOption(option.category, extensionOption(option)))
    if (this.configOptions.some(option => option !== planOption && !modelOption(option) && !effortOption(option))) return
    const args = agyHeadlessArgs(headless.args, this.id, model, effort, planOption?.currentValue)
    if (!args) return
    const control = this.headlessAbort = new AbortController()
    const running = AbortSignal.any([signal, control.signal])
    const startup = AbortSignal.any([running, AbortSignal.timeout(headless.startupTimeoutMs)])
    try {
      if (!this.acpClosed) {
        await interruptible(() => this.peer.request('session/close', { sessionId: this.id }), startup)
        // A context refresh can resume ACP after Headless, but must not make it cacheable.
        this.reusable = false
        this.acpClosed = true
      }
      const transport = await openAgyHeadless(this.config, headless.cwd, args, this.id, startup)
      if (!transport) {
        running.throwIfAborted()
        return
      }
      try {
        const previous = this.headlessCursor
        this.headlessCursor = undefined
        const { response, cursor } = await promptAgyHeadless(
          transport, text.join('\n\n'), {
            ...callbacks, toolActivity: activity => callbacks.toolActivity?.(this.childActivity(activity)),
          }, running, !this.resumed && !this.hasPrompted, previous,
        )
        this.headlessCursor = cursor
        return response
      } finally {
        this.hasPrompted = true
        await transport.close()
        await this.collectAgyChildren(AbortSignal.timeout(1_000))
        if (!running.aborted) await this.refreshAgyContext(callbacks, running)
      }
    } finally {
      this.headlessAbort = undefined
    }
  }

  private async resumeAgySession(signal: AbortSignal): Promise<void> {
    const headless = this.headless
    if (!headless || !this.acpClosed) return
    const previous = this.configOptions
    const response = await interruptible(() => this.peer.request('session/resume', {
      sessionId: this.id, cwd: headless.cwd, mcpServers: [],
    }), signal)
    this.acpClosed = false
    if (response?.configOptions?.length) this.state.configOptions = response.configOptions
    for (const option of previous) {
      const current = this.configOptions.find(item => item.id === option.id)
      if (current) await this.selectOption(current, option.currentValue, signal)
    }
  }

  private async refreshAgyContext(callbacks: TurnCallbacks, signal: AbortSignal): Promise<void> {
    const refresh = AbortSignal.any([signal, AbortSignal.timeout(contextResumeTimeoutMs)])
    const previous = this.state.usage
    this.peer.callbacks = { ...callbacks, update: update => {
      if (update.sessionUpdate === 'usage_update') callbacks.update(update)
    } }
    try {
      await this.resumeAgySession(refresh)
      await this.peer.waitForUpdate(() => this.state.usage !== previous, refresh)
    } catch {
      // A completed Headless prompt remains complete if the ACP context refresh fails.
    } finally {
      this.peer.callbacks = undefined
    }
  }

  async close(): Promise<void> {
    this.headlessAbort?.abort()
    this.peer.commandsChanged = undefined
    this.peer.usageChanged = undefined
    try {
      if (!this.acpClosed && this.capabilities.sessionCapabilities?.close != null && !this.peer.connection.signal.aborted) {
        await interruptible(
          () => this.peer.request('session/close', { sessionId: this.id }), AbortSignal.timeout(500),
        )
      }
    } catch {
      // Process shutdown also closes the connection.
    } finally {
      await this.peer.close()
    }
  }
}

interface PendingProbe<T> {
  controller: AbortController
  result: Promise<T>
  waiters: number
}

class ProbeCache<T> {
  private readonly cache = new Map<string, T>()
  private readonly pending = new Map<string, PendingProbe<T>>()

  constructor(private readonly cacheable: (value: T) => boolean = () => true) {}

  cached(key: string): T | undefined {
    return this.cache.get(key)
  }

  async get(
    key: string, signal: AbortSignal | undefined, load: (signal: AbortSignal) => Promise<T>, refresh = false,
  ): Promise<T> {
    signal?.throwIfAborted()
    const current = this.cache.get(key)
    if (!refresh && current !== undefined) return current

    let pending = this.pending.get(key)
    if (!pending) {
      const controller = new AbortController()
      const result = load(controller.signal).then(value => {
        if (!controller.signal.aborted && this.cacheable(value)) this.cache.set(key, value)
        return value
      }).finally(() => {
        if (this.pending.get(key)?.controller === controller) this.pending.delete(key)
      })
      pending = { controller, result, waiters: 0 }
      this.pending.set(key, pending)
    }

    const { result, controller } = pending
    pending.waiters++
    try {
      return await (signal ? interruptible(() => result, signal) : result)
    } finally {
      // Session switches can cancel one reader while another still needs this probe.
      pending.waiters--
      if (pending.waiters === 0 && this.pending.get(key) === pending) {
        this.pending.delete(key)
        controller.abort()
      }
    }
  }
}

export class StdioBackend implements AgentBackend {
  readonly fingerprint: string
  readonly toolCompatibility = acpToolCompatibility
  readonly quota?: BackendQuota
  private readonly catalog = new ProbeCache<BackendModel[]>()
  private inspections = new ProbeCache<ModelInspection>()
  private agyInspection?: Promise<void>
  private codexCatalog = new ProbeCache<ReadonlyMap<string, number>>(windows => windows.size > 0)

  constructor(private readonly config: AgentConfig, private readonly startupTimeoutMs: number, provider: string) {
    // AGY's permission flags affect the process policy, not the identity of its saved sessions.
    const agy = isAgy(config)
    const args = agy ? config.args.filter(argument => !isAgyPermissionFlag(argument)) : config.args
    // Keep the historical fingerprint for agents with the native tool bridge enabled.
    this.fingerprint = createHash('sha256').update(JSON.stringify([
      config.id, config.command, args, Object.entries(config.env).sort(), true,
    ])).digest('hex')
    if (agy) {
      const quota = new AgyQuotaCache(startupTimeoutMs)
      this.quota = {
        read: (refresh, signal) => quota.get(provider, config, { refresh }, signal),
        invalidate: () => quota.invalidate(provider),
      }
    }
  }

  cachedContextWindow(model: string): number | undefined {
    return this.codexCatalog.cached('')?.get(model)
  }

  private async discoverCodexContextWindow(model: string, signal?: AbortSignal): Promise<number | undefined> {
    const windows = await this.codexCatalog.get('', signal, shared =>
      readCodexContextWindows(this.config, this.startupTimeoutMs, shared))
    return windows.get(model)
  }

  private defaultEfforts = new Map<string, string>()

  private async defaultEffort(
    { cwd, permissions }: SessionLocation, model: string, signal: AbortSignal,
  ): Promise<string | undefined> {
    const key = JSON.stringify([cwd, model, permissions])
    const efforts = this.defaultEfforts
    const cached = efforts.get(key)
    if (cached !== undefined) return cached
    // ACP publishes the current value, which may have been restored by resume/load.
    // A temporary session gives the initial value for the same model.
    const startup = AbortSignal.any([signal, AbortSignal.timeout(this.startupTimeoutMs)])
    const session = await this.open({ cwd, permissions, probe: true }, startup)
    try {
      const value = await session.initialEffort(model, startup)
      if (value !== undefined) efforts.set(key, value)
      return value
    } finally {
      await session.close()
    }
  }

  async open({ onResumeFallback, ...location }: SessionLocation, signal: AbortSignal): Promise<StdioSession> {
    signal.throwIfAborted()
    const permission = location.probe ? undefined : location.permissions
    const args = launchArgs(this.config, location.probe ? { sandbox: 'workspace-write', approval: 'ask' } : permission)
    const env = acpProcessEnv(this.config.env)
    const requestUsage = location.collectRequestUsage && this.isCodexLauncher(args)
      ? await createCodexRequestUsage({
        env, cwd: location.cwd, adapter: { command: this.config.command, args },
      }) : undefined
    if (signal.aborted) {
      await requestUsage?.close()
      signal.throwIfAborted()
    }
    let peer: StdioPeer
    try {
      peer = new StdioPeer(this.config, location.cwd, args, env, requestUsage)
    } catch (error) {
      await requestUsage?.close()
      throw error
    }
    try {
      const startup = AbortSignal.any([signal, AbortSignal.timeout(this.startupTimeoutMs)])
      const hello = await interruptible(() => peer.request('initialize', {
        protocolVersion: 1,
        clientInfo: { name: 'dsh-acp', version: '0.1.0' },
        clientCapabilities: { session: { configOptions: { boolean: {} } } },
      }), startup)
      if (hello.protocolVersion !== 1) throw new Error(`底座协议版本 ${hello.protocolVersion} 不受支持`)
      const capabilities = hello.agentCapabilities ?? {}
      const agentName = hello.agentInfo?.name
      const codexHistory = location.collectRequestUsage && agentName === codexAgentName && this.isCodexLauncher(args)
        ? codexHistoryOptions(this.config, location.cwd, args, env) : undefined
      const headless = !location.probe && location.collectRequestUsage && isAgy(this.config) && agentName === 'Antigravity ACP Server'
        && !location.mcpServers?.length && capabilities.sessionCapabilities?.close != null
        && capabilities.sessionCapabilities.resume != null
        && (!permission || !this.config.permissionOptions?.[permissionKey(permission)])
        && (permission
          ? permission.sandbox === 'danger-full-access' && permission.approval === 'never' && !permission.autoReview
          : args.includes('--dangerously-skip-permissions') || args.includes('--dangerously-skip-permissions=true'))
        ? { cwd: location.cwd, args, startupTimeoutMs: this.startupTimeoutMs } : undefined
      const workspace = {
        cwd: location.cwd, mcpServers: location.mcpServers ?? [],
        ...(permission && capabilities.sessionCapabilities?.additionalDirectories != null && {
          additionalDirectories: permission.sandbox === 'workspace-write' ? [...(permission.additionalDirectories ?? [])] : [],
        }),
      }
      const prepare = (
        id: string, resumed: boolean, response?: { configOptions?: SessionConfigOption[] | null; modes?: SessionModeState | null } | void,
      ) => new StdioSession(id, resumed, peer, capabilities, response?.configOptions,
        resumed ? location : undefined, this.config, agentName, permission, response?.modes,
        resumed ? (model, signal) => this.defaultEffort(location, model, signal) : undefined, headless, codexHistory)
      const sessionId = location.previousSessionId
      if (sessionId) {
        const methods: ('session/resume' | 'session/load')[] = []
        if (capabilities.sessionCapabilities?.resume != null) methods.push('session/resume')
        if (capabilities.loadSession === true) methods.push('session/load')
        const failures: string[] = []
        for (const method of methods) {
          let response
          try {
            response = await resumeWithRetry(() => peer.request(method, { sessionId, ...workspace }), agentName, sessionId, startup)
          } catch (error) {
            startup.throwIfAborted()
            const reason = unavailableSessionReason(error, agentName, sessionId)
            if (reason === undefined) throw error
            failures.push(`${method} ${reason}`)
            peer.forgetSession(sessionId)
            continue
          }
          return prepare(sessionId, true, response)
        }
        onResumeFallback?.(failures.join(' / ') || '底座未声明 session/resume 或 session/load 能力')
      }
      const response = await interruptible(() => peer.request('session/new', workspace), startup)
      return prepare(response.sessionId, false, response)
    } catch (error) {
      await peer.close()
      if (error instanceof RequestError && error.code === -32000) {
        throw new Error(`ACP 底座 ${this.config.id} 需要登录`, { cause: error })
      }
      throw error
    }
  }

  private isCodexLauncher(args: readonly string[]): boolean {
    const command = win32.basename(this.config.command).toLowerCase()
    return /^codex-acp(?:\.(?:com|exe|cmd|bat|js|mjs))?$/.test(command)
      || /^npx(?:\.(?:com|exe|cmd|bat))?$/.test(command) && args.some(arg => /^@agentclientprotocol\/codex-acp(?:@[^\s]+)?$/.test(arg))
  }

  readChildSession(parentId: string, reference: BackendChildSessionReference, cwd: string, signal: AbortSignal) {
    const env = acpProcessEnv(this.config.env)
    if (isAgy(this.config)) return readAgyChildHistory(reference, env, signal)
    if (!this.isCodexLauncher(this.config.args)) return Promise.resolve(undefined)
    return readCodexChildHistory(codexHistoryOptions(this.config, cwd, this.config.args, env), parentId, reference.sessionId, signal)
  }

  async models(signal?: AbortSignal, refresh = false): Promise<BackendModel[]> {
    const cwd = this.config.cwd ?? process.cwd()
    const inspections = this.inspections
    const models = await this.catalog.get(cwd, signal, shared =>
      this.probe(shared, session => Promise.resolve(session.models()), cwd), refresh)
    if (refresh && inspections === this.inspections) {
      // Replace once per shared refresh so old in-flight probes cannot repopulate these caches.
      this.inspections = new ProbeCache<ModelInspection>()
      this.codexCatalog = new ProbeCache<ReadonlyMap<string, number>>(windows => windows.size > 0)
      this.defaultEfforts = new Map()
    }
    return models
  }

  inspect(id: string, signal?: AbortSignal, cwd = this.config.cwd ?? process.cwd()): Promise<ModelInspection> {
    return this.inspections.get(JSON.stringify([cwd, id]), signal, startupSignal => {
      const run = () => this.probe(startupSignal, async (session, startup) => {
        const model = session.models().find(candidate => candidate.id === id)
        if (!model) throw new Error(`底座没有公布模型 ${id}`)
        const contextWindow = await session.inspectModel(id, cwd, startup)
        return {
          model: contextWindow === undefined ? model : { ...model, contextWindow },
          image: session.image,
          efforts: session.efforts(),
          options: session.options(),
          ...(session.agentName === codexAgentName && {
            discoverContextWindow: (signal?: AbortSignal) => this.discoverCodexContextWindow(id, signal),
          }),
        }
      }, cwd)
      if (!isAgy(this.config)) return run()

      // Each agy inspection starts a language server. Keep catalog reads independent.
      const result = this.agyInspection ? this.agyInspection.then(run) : run()
      this.agyInspection = result.then(() => {}, () => {})
      return result
    })
  }

  private async probe<T>(
    signal: AbortSignal,
    inspect: (session: StdioSession, startup: AbortSignal) => Promise<T>,
    cwd = this.config.cwd ?? process.cwd(),
  ): Promise<T> {
    signal.throwIfAborted()
    const startup = AbortSignal.any([signal, AbortSignal.timeout(this.startupTimeoutMs)])
    const session = await this.open({ cwd, probe: true }, startup)
    try {
      return await inspect(session, startup)
    } finally {
      await session.close()
    }
  }
}
