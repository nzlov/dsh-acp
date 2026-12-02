import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { Readable, Writable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import {
  client, ndJsonStream, RequestError,
  type AgentCapabilities, type AgentRequestMethod, type AgentRequestParamsByMethod, type AvailableCommand,
  type ClientConnection, type ContentBlock, type SessionConfigOption, type SessionModeState,
} from '@agentclientprotocol/sdk'
import type {
  AgentBackend, BackendModel, BackendQuota, BackendSession, ModelInspection, PromptRequestSize, SessionLocation, TurnCallbacks,
} from './backend.js'
import { AgyQuotaCache } from './agy-quota.js'
import { readCodexContextWindows } from './codex-catalog.js'
import { codexResponseModel } from './codex-usage.js'
import type { AgentConfig } from '../config.js'
import { acceptsOptionValue, type AcpOption, type OptionValue } from '../options/options.js'
import {
  agyPermissionMode, codexAgentName, codexPermissionMode, isAgy, isAgyPermissionFlag, launchArgs, permissionKey,
  type HostPermissions,
} from './permissions.js'
import { contextUsage, reportedCost, type ReportedCost } from '../usage/tokens.js'
import { acpToolCompatibility, createAcpToolActivityNormalizer } from './tool-compat.js'

type SelectOption = Extract<SessionConfigOption, { type: 'select' }>

const defaultModel: BackendModel = { id: 'default', name: '底座默认模型' }
const cancelled = { outcome: { outcome: 'cancelled' as const } }
const sessionUpdateGraceMs = 150
const contextResumeTimeoutMs = 1_000
const codexMaxPromptTextCharacters = 1_048_576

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
  return option.type === 'select' && (option.category === 'model' || option.id === 'model')
}

function effortOption(option: SessionConfigOption): option is SelectOption {
  return option.type === 'select' && (option.category === 'thought_level'
    || /^(effort|reasoning[_-]?effort|thinking([_-]?level)?|thought[_-]?level)$/i.test(option.id))
}

function planModeOption(option: SessionConfigOption): SelectOption | undefined {
  if (option.type !== 'select') return undefined
  if (option.category !== 'mode' && option.id !== 'mode') return undefined
  return optionValues(option).some(value => value.id === 'plan') ? option : undefined
}

function hasPermissionChoicesInPlanMode(option: SelectOption): boolean {
  return optionValues(option).some(value => value.id !== 'default' && value.id !== 'plan')
}

function extensionOption(option: SessionConfigOption): AcpOption | undefined {
  if ([modelOption, effortOption].some(matches => matches(option))) return undefined
  const planMode = planModeOption(option)
  if (planMode) {
    const values = optionValues(planMode)
    const baseline = values.find(value => value.id === 'default')
    const plan = values.find(value => value.id === 'plan')!
    return {
      id: planMode.id,
      name: planMode.name,
      ...(planMode.description && { description: planMode.description }),
      type: 'select',
      currentValue: planMode.currentValue === 'plan' ? 'plan' : 'default',
      values: [
        { id: 'default', name: baseline?.name ?? 'Default', ...(baseline?.description && { description: baseline.description }) },
        plan,
      ],
    }
  }
  const category = option.category
  if (category !== 'model_config' && category !== 'speed' && category !== 'collaboration_mode') {
    return undefined
  }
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

function lostSession(error: unknown): boolean {
  return error instanceof RequestError && (error.code === -32002 || error.code === -32601)
}

class StdioPeer {
  readonly connection: ClientConnection
  callbacks?: TurnCallbacks
  commandsChanged?: (commands: readonly AvailableCommand[]) => void
  private sessionId?: string
  private readonly sessions = new Map<string, SessionState>()
  private onSessionUpdate?: () => void
  private nextRequestId = 0
  readonly child: ReturnType<typeof spawn>
  readonly exited: Promise<void>

  constructor(config: AgentConfig, cwd: string, args: string[]) {
    const child = spawn(config.command, args, {
      cwd,
      env: { ...process.env, ...config.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.child = child
    this.exited = new Promise(resolve => {
      child.once('close', () => resolve())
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
  ) {
    this.state = peer.bindSession(id)
    if (configOptions?.length) this.state.configOptions = configOptions
    this.maxTextCharacters = config.maxPromptTextCharacters
      ?? (agentName === codexAgentName ? codexMaxPromptTextCharacters : undefined)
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

  get reusable(): boolean {
    return this.capabilities.loadSession === true && this.capabilities.sessionCapabilities?.resume == null
      && !this.peer.connection.signal.aborted && this.peer.child.exitCode === null && this.peer.child.signalCode === null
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
    await this.select(model, undefined, signal)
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

  private extension(option: SessionConfigOption): AcpOption | undefined {
    if (Object.values(this.config.permissionOptions ?? {}).some(values => Object.hasOwn(values, option.id))) return undefined
    return extensionOption(option)
  }

  private baselinePlanMode(option: SelectOption): string | undefined {
    const available = optionValues(option).map(entry => entry.id)
    if (this.permissions && (isAgy(this.config) || hasPermissionChoicesInPlanMode(option))) {
      return agyPermissionMode(this.permissions, available)
    }
    return available.includes('default') ? 'default' : available.find(id => id !== 'plan')
  }

  async applyOptions(values: ReadonlyMap<string, OptionValue>, signal: AbortSignal): Promise<void> {
    for (const id of this.configOptions.map(option => option.id)) {
      const value = values.get(id)
      if (value === undefined) continue
      const option = this.configOptions.find(candidate => candidate.id === id)
      const extension = option && this.extension(option)
      if (!option || !extension || !acceptsOptionValue(extension, value)) continue
      const planMode = planModeOption(option)
      const target = planMode && value === 'default'
        ? (this.baselinePlanMode(planMode) ?? value)
        : value
      await this.selectOption(option, target, signal)
    }
  }

  async syncPermissions(signal: AbortSignal): Promise<void> {
    const { permissions, modes } = this
    if (!permissions) return
    const key = permissionKey(permissions)
    const values = this.config.permissionOptions?.[key]
      ?? (this.agentName === codexAgentName ? { mode: codexPermissionMode(permissions) } : undefined)
    if (!values || Object.keys(values).length === 0) {
      const planMode = this.configOptions.map(planModeOption).find(Boolean)
      if (planMode && permissions.sandbox !== 'read-only' && (isAgy(this.config) || hasPermissionChoicesInPlanMode(planMode))) {
        if (planMode.currentValue !== 'plan') {
          const target = agyPermissionMode(permissions, optionValues(planMode).map(entry => entry.id))
          if (target !== undefined) await this.selectOption(planMode, target, signal)
        }
        return
      }
      if (isAgy(this.config) && permissions.sandbox !== 'read-only') return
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

  async select(model: string, effort: string | undefined, signal: AbortSignal): Promise<void> {
    const selectedModel = this.configOptions.find(modelOption)
    if (selectedModel) {
      await this.selectOption(selectedModel, model, signal)
    } else if (model !== (this.previous?.previousModel ?? defaultModel.id)) {
      throw new Error(`底座没有公布模型 ${model}`)
    }
    if (effort !== undefined) {
      const selectedEffort = this.configOptions.find(effortOption)
      if (selectedEffort) {
        await this.selectOption(selectedEffort, effort, signal)
      } else if (model !== this.previous?.previousModel || effort !== this.previous.previousEffort) {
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

  async compact(signal: AbortSignal): Promise<boolean> {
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

  async prompt(input: ContentBlock[], callbacks: TurnCallbacks, signal: AbortSignal) {
    signal.throwIfAborted()
    if (this.peer.callbacks) throw new Error('ACP 会话已在处理输入')
    if (this.config.maxPromptRequestBytes !== undefined || this.maxTextCharacters !== undefined) {
      const { bytes, maxBytes, textCharacters, maxTextCharacters } = this.promptRequestSize(input)
      if (maxBytes !== undefined && bytes > maxBytes) {
        throw new Error(`ACP 单次请求为 ${bytes} 字节，超过底座上限 ${maxBytes} 字节`)
      }
      if (maxTextCharacters !== undefined && textCharacters > maxTextCharacters) {
        throw new Error(`ACP 单次请求文本为 ${textCharacters} 字符，超过底座上限 ${maxTextCharacters} 字符`)
      }
    }
    const observeTool = callbacks.toolActivity
    const normalizeTool = observeTool && createAcpToolActivityNormalizer()
    this.peer.callbacks = {
      approve: callbacks.approve,
      update: update => {
        const activity = normalizeTool?.(update)
        if (activity) observeTool?.(activity)
        callbacks.update(update)
      },
    }
    const cancel = () => {
      void this.peer.connection.agent.notify('session/cancel', { sessionId: this.id }).catch(() => {})
    }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      const response = await interruptible(() => this.peer.request('session/prompt', { sessionId: this.id, prompt: input }), signal)
      const responseModel = this.agentName === codexAgentName && response.usage && codexResponseModel(response._meta)
      return responseModel ? { ...response, responseModel } : response
    } finally {
      signal.removeEventListener('abort', cancel)
      this.peer.callbacks = undefined
    }
  }

  async close(): Promise<void> {
    this.peer.commandsChanged = undefined
    try {
      if (this.capabilities.sessionCapabilities?.close != null && !this.peer.connection.signal.aborted) {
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

export class StdioBackend implements AgentBackend {
  readonly fingerprint: string
  readonly toolCompatibility = acpToolCompatibility
  readonly quota?: BackendQuota
  private readonly catalog = new Map<string, { expires: number, value: BackendModel[] | ModelInspection }>()
  private codexCatalog?: { expires: number; windows: ReadonlyMap<string, number> }

  constructor(private readonly config: AgentConfig, private readonly startupTimeoutMs: number, provider: string) {
    // AGY's permission flags affect the process policy, not the identity of its saved sessions.
    const agy = isAgy(config)
    const args = agy ? config.args.filter(argument => !isAgyPermissionFlag(argument)) : config.args
    this.fingerprint = createHash('sha256').update(JSON.stringify([
      config.id, config.command, args, Object.entries(config.env).sort(), config.tools,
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
    return this.codexCatalog?.windows.get(model)
  }

  private async discoverCodexContextWindow(model: string, signal?: AbortSignal): Promise<number | undefined> {
    if (!this.codexCatalog || this.codexCatalog.expires <= Date.now()) {
      const windows = await readCodexContextWindows(this.config, this.startupTimeoutMs, signal)
      this.codexCatalog = { windows, expires: Date.now() + 300_000 }
    }
    return this.cachedContextWindow(model)
  }

  async open(location: SessionLocation, signal: AbortSignal): Promise<StdioSession> {
    signal.throwIfAborted()
    const peer = new StdioPeer(this.config, location.cwd, launchArgs(this.config, location.permissions))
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
      const workspace = {
        cwd: location.cwd, mcpServers: location.mcpServers ?? [],
        ...(location.permissions && capabilities.sessionCapabilities?.additionalDirectories != null && {
          additionalDirectories: location.permissions.sandbox === 'workspace-write'
            ? [...(location.permissions.additionalDirectories ?? [])] : [],
        }),
      }
      const prepare = (
        id: string, resumed: boolean, response?: { configOptions?: SessionConfigOption[] | null; modes?: SessionModeState | null } | void,
      ) => new StdioSession(id, resumed, peer, capabilities, response?.configOptions,
        resumed ? location : undefined, this.config, agentName, location.permissions, response?.modes)
      const sessionId = location.previousSessionId
      if (sessionId) {
        const methods: ('session/resume' | 'session/load')[] = []
        if (capabilities.sessionCapabilities?.resume != null) methods.push('session/resume')
        if (capabilities.loadSession === true) methods.push('session/load')
        for (const method of methods) {
          let response
          try {
            response = await interruptible(() => peer.request(method, { sessionId, ...workspace }), startup)
          } catch (error) {
            if (!lostSession(error)) throw error
            peer.forgetSession(sessionId)
            continue
          }
          return prepare(sessionId, true, response)
        }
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

  async models(signal?: AbortSignal): Promise<BackendModel[]> {
    const current = this.catalog.get('')
    if (current && current.expires > Date.now() && Array.isArray(current.value)) return current.value
    const models = await this.probe(signal, session => Promise.resolve(session.models()))
    this.catalog.set('', { value: models, expires: Date.now() + 300_000 })
    return models
  }

  async inspect(id: string, signal?: AbortSignal, cwd = this.config.cwd ?? process.cwd()): Promise<ModelInspection> {
    const key = JSON.stringify([cwd, id])
    const current = this.catalog.get(key)
    if (current && current.expires > Date.now() && !Array.isArray(current.value)) return current.value
    const value = await this.probe(signal, async (session, startup) => {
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
    this.catalog.set(key, { value, expires: Date.now() + 300_000 })
    return value
  }

  private async probe<T>(
    signal: AbortSignal | undefined,
    inspect: (session: StdioSession, startup: AbortSignal) => Promise<T>,
    cwd = this.config.cwd ?? process.cwd(),
  ): Promise<T> {
    const timeout = AbortSignal.timeout(this.startupTimeoutMs)
    const startup = signal ? AbortSignal.any([signal, timeout]) : timeout
    const session = await this.open({ cwd }, startup)
    try {
      return await inspect(session, startup)
    } finally {
      await session.close()
    }
  }
}
