import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { Readable, Writable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import {
  client, ndJsonStream, RequestError,
  type AgentCapabilities, type ClientConnection, type ContentBlock,
  type NewSessionResponse, type SessionConfigOption,
} from '@agentclientprotocol/sdk'
import type { AgentBackend, BackendModel, BackendSession, ModelInspection, SessionLocation, TurnCallbacks } from './backend.js'
import type { AgentConfig } from './config.js'
import { acceptsOptionValue, type AcpOption, type OptionValue } from './options.js'
import { contextUsage } from './stream.js'

type SelectOption = Extract<SessionConfigOption, { type: 'select' }>

const defaultModel: BackendModel = { id: 'default', name: '底座默认模型' }
const cancelled = { outcome: { outcome: 'cancelled' as const } }
const contextUpdateGraceMs = 150
const contextResumeTimeoutMs = 1_000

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

function extensionOption(option: SessionConfigOption): AcpOption | undefined {
  if ([modelOption, effortOption].some(matches => matches(option))) return undefined
  const category = option.category
  if (category !== 'model_config' && category !== 'speed' && category !== 'collaboration_mode'
    && !(category === 'mode' && option.type === 'select' && optionValues(option).some(value => value.id === 'plan'))) {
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
  private sessionId?: string
  private readonly contextWindows = new Map<string, number>()
  private onContextWindow?: () => void
  readonly child: ReturnType<typeof spawn>
  readonly exited: Promise<void>

  constructor(config: AgentConfig, cwd: string) {
    const child = spawn(config.command, config.args, {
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
        const context = contextUsage(update)
        if (context && (this.sessionId === undefined || this.sessionId === sessionId)) {
          this.contextWindows.set(sessionId, context.size)
          this.onContextWindow?.()
        }
        if (sessionId === this.sessionId) this.callbacks?.update(update)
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

  bindSession(sessionId: string): void {
    const size = this.contextWindows.get(sessionId)
    this.contextWindows.clear()
    this.sessionId = sessionId
    if (size !== undefined) this.contextWindows.set(sessionId, size)
  }

  contextWindow(): number | undefined {
    return this.sessionId === undefined ? undefined : this.contextWindows.get(this.sessionId)
  }

  forgetContextWindow(sessionId: string): void {
    this.contextWindows.delete(sessionId)
  }

  async waitForContextWindow(signal: AbortSignal): Promise<void> {
    if (this.contextWindow() !== undefined) return
    const wait = AbortSignal.any([signal, this.connection.signal, AbortSignal.timeout(contextUpdateGraceMs)])
    try {
      // Some agents publish usage in a separate notification just after the RPC response.
      await interruptible(() => new Promise<void>(resolve => { this.onContextWindow = resolve }), wait)
    } catch {
      signal.throwIfAborted()
    } finally {
      this.onContextWindow = undefined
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
  constructor(
    readonly id: string,
    readonly resumed: boolean,
    private readonly peer: StdioPeer,
    private readonly capabilities: AgentCapabilities,
    private configOptions: SessionConfigOption[],
    readonly agentName?: string,
  ) {
    peer.bindSession(id)
  }

  get image(): boolean {
    return this.capabilities.promptCapabilities?.image === true
  }

  contextWindow(): number | undefined {
    return this.peer.contextWindow()
  }

  async inspectModel(model: string, cwd: string, signal: AbortSignal): Promise<number | undefined> {
    const current = this.configOptions.find(modelOption)?.currentValue ?? defaultModel.id
    let previousWindow: number | undefined
    if (model !== current) {
      await this.peer.waitForContextWindow(signal)
      previousWindow = this.contextWindow()
    }
    await this.select(model, undefined, signal)
    await this.peer.waitForContextWindow(signal)
    const window = this.contextWindow()
    if (window !== undefined || previousWindow === undefined || this.capabilities.sessionCapabilities?.resume == null) {
      return window
    }

    // Agents can suppress an unchanged usage update. Resume the temporary
    // session on the same connection and check which model the sample belongs to.
    const resumeSignal = AbortSignal.any([signal, AbortSignal.timeout(contextResumeTimeoutMs)])
    try {
      const response = await interruptible(() => this.peer.connection.agent.request('session/resume', {
        sessionId: this.id, cwd, mcpServers: [],
      }), resumeSignal)
      if (response.configOptions?.find(modelOption)?.currentValue !== model) return undefined
      await this.peer.waitForContextWindow(signal)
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
      const extension = extensionOption(option)
      return extension === undefined ? [] : [extension]
    })
  }

  async applyOptions(values: ReadonlyMap<string, OptionValue>, signal: AbortSignal): Promise<void> {
    for (const id of this.configOptions.map(option => option.id)) {
      const value = values.get(id)
      if (value === undefined) continue
      const option = this.configOptions.find(candidate => candidate.id === id)
      const extension = option && extensionOption(option)
      if (option && extension && acceptsOptionValue(extension, value)) await this.selectOption(option, value, signal)
    }
  }

  async select(model: string, effort: string | undefined, signal: AbortSignal): Promise<void> {
    const selectedModel = this.configOptions.find(modelOption)
    if (selectedModel) {
      await this.selectOption(selectedModel, model, signal)
    } else if (model !== defaultModel.id) {
      throw new Error(`底座没有公布模型 ${model}`)
    }
    if (effort !== undefined) {
      const selectedEffort = this.configOptions.find(effortOption)
      if (!selectedEffort) throw new Error(`模型 ${model} 没有公布推理档位`)
      await this.selectOption(selectedEffort, effort, signal)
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
    if (modelOption(option)) this.peer.forgetContextWindow(this.id)
    const response = await interruptible(() => this.peer.connection.agent.request('session/set_config_option', {
      sessionId: this.id,
      configId: option.id,
      ...(typeof value === 'boolean' ? { type: 'boolean' as const, value } : { value }),
    }), signal)
    this.configOptions = response.configOptions
    if (this.configOptions.find(entry => entry.id === option.id)?.currentValue !== value) {
      throw new Error(`底座未确认 ACP 选项 ${option.id} 为 ${value}`)
    }
  }

  async prompt(input: ContentBlock[], callbacks: TurnCallbacks, signal: AbortSignal) {
    signal.throwIfAborted()
    if (this.peer.callbacks) throw new Error('ACP 会话已在处理输入')
    this.peer.callbacks = callbacks
    const cancel = () => {
      void this.peer.connection.agent.notify('session/cancel', { sessionId: this.id }).catch(() => {})
    }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      return await interruptible(() => this.peer.connection.agent.request('session/prompt', { sessionId: this.id, prompt: input }), signal)
    } finally {
      signal.removeEventListener('abort', cancel)
      this.peer.callbacks = undefined
    }
  }

  async close(): Promise<void> {
    try {
      if (this.capabilities.sessionCapabilities?.close != null && !this.peer.connection.signal.aborted) {
        await interruptible(
          () => this.peer.connection.agent.request('session/close', { sessionId: this.id }), AbortSignal.timeout(500),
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
  private readonly catalog = new Map<string, { expires: number, value: BackendModel[] | ModelInspection }>()

  constructor(private readonly config: AgentConfig, private readonly startupTimeoutMs: number) {
    this.fingerprint = createHash('sha256').update(JSON.stringify([
      config.id, config.command, config.args, Object.entries(config.env).sort(), config.tools,
    ])).digest('hex')
  }

  async open(location: SessionLocation, signal: AbortSignal): Promise<StdioSession> {
    signal.throwIfAborted()
    const peer = new StdioPeer(this.config, location.cwd)
    try {
      const startup = AbortSignal.any([signal, AbortSignal.timeout(this.startupTimeoutMs)])
      const { agent } = peer.connection
      const hello = await interruptible(() => agent.request('initialize', {
        protocolVersion: 1,
        clientInfo: { name: 'dsh-acp', version: '0.1.0' },
        clientCapabilities: { session: { configOptions: { boolean: {} } } },
      }), startup)
      if (hello.protocolVersion !== 1) throw new Error(`底座协议版本 ${hello.protocolVersion} 不受支持`)
      const capabilities = hello.agentCapabilities ?? {}
      const agentName = hello.agentInfo?.name
      const workspace = { cwd: location.cwd, mcpServers: location.mcpServers ?? [] }
      const sessionId = location.previousSessionId
      if (sessionId) {
        try {
          if (capabilities.sessionCapabilities?.resume != null) {
            const response = await interruptible(() => agent.request('session/resume', { sessionId, ...workspace }), startup)
            if (response.configOptions?.length) {
              return new StdioSession(sessionId, true, peer, capabilities, response.configOptions, agentName)
            }
            await this.closeIncompleteResume(peer, capabilities, sessionId, startup)
          } else if (capabilities.loadSession === true) {
            const response = await interruptible(() => agent.request('session/load', { sessionId, ...workspace }), startup)
            if (response?.configOptions?.length) {
              return new StdioSession(sessionId, true, peer, capabilities, response.configOptions, agentName)
            }
            await this.closeIncompleteResume(peer, capabilities, sessionId, startup)
          }
        } catch (error) {
          if (!lostSession(error)) throw error
        }
        peer.forgetContextWindow(sessionId)
      }
      const response = await interruptible(() => agent.request<NewSessionResponse>('session/new', workspace), startup)
      return new StdioSession(response.sessionId, false, peer, capabilities, response.configOptions ?? [], agentName)
    } catch (error) {
      await peer.close()
      if (error instanceof RequestError && error.code === -32000) {
        throw new Error(`ACP 底座 ${this.config.id} 需要登录`, { cause: error })
      }
      throw error
    }
  }

  private async closeIncompleteResume(
    peer: StdioPeer,
    capabilities: AgentCapabilities,
    sessionId: string,
    signal: AbortSignal,
  ): Promise<void> {
    if (capabilities.sessionCapabilities?.close == null) return
    await interruptible(() => peer.connection.agent.request('session/close', { sessionId }), signal)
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
        agentName: session.agentName,
        image: session.image,
        efforts: session.efforts(),
        options: session.options(),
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
