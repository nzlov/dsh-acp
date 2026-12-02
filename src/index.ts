import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-attachment'
import { SessionLogOffset } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-user-approval'
import type { AvailableCommand, ContentBlock, RequestPermissionRequest, RequestPermissionResponse, SessionUpdate } from '@agentclientprotocol/sdk'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import {
  LlmAdapter, LlmError, ReasoningEffortId, ToolCallId, fileHandleText, textOnlyImageText,
  type GenerateOptions, type LlmModelInfo, type LlmResolvedModelInfo, type StreamChunk,
  type RequestMessage, type ToolResultMessage,
} from '@deepseek-ai/dsh-llm'
import { StdioBackend } from './acp.js'
import { AgyQuotaCache } from './agy-quota.js'
import { installAcpCommands } from './commands.js'
import type { AgentBackend, BackendSession } from './backend.js'
import { readCodexContextWindows } from './codex-catalog.js'
import { Config, type AgentConfig } from './config.js'
import { openContinuationStore, type ContinuationCheckpoint, type ContinuationState, type ContinuationStore } from './continuation-store.js'
import { buildContinuationPrompt, continuationInputs, isCompactionCheckpoint, latestContextUsage, nextPromptInputs, HistoryPrefix, prefixHash, resumeFrom, toAcpImage, traceOf, type AcpTrace, type Continuation, type ReadImage } from './history.js'
import { HostHistory } from './host-history.js'
import { contextUsage, finishReason, persistentUpdates, TextBlocks, turnUsage } from './stream.js'
import { ToolBridge } from './tools.js'
import { ActiveTurn, SessionRouter } from './turn.js'
import { AcpOptionsController } from './options-controller.js'
import { optionRemote } from './options-remote.js'
import { openOptionStore, type OptionStore } from './option-store.js'
import { acpCostProjection, appendUsage, reportedCost } from './live-usage.js'
import { matchesRoute, type Route as ModelRoute } from './options.js'
import { installReasoningMemory } from './reasoning-memory.js'
import { isAgy, type HostPermissions } from './permissions.js'
import { AcpQuotaController } from './quota-controller.js'
import { openRestartRecovery, type RestartRecord, type RestartRecovery } from './restart-recovery.js'

export { Config }
export const name = 'dsh-acp'
export const inject = ['llm', 'agents', 'sessions']

interface Route {
  config: AgentConfig
  backend: AgentBackend
  observedWindows: Map<string, { size: number; time: number }>
  codexCatalog?: { expires: number; windows: ReadonlyMap<string, number> }
}

interface HostStep {
  agent: Agent
  turn: number
  currentInputs: Set<string>
  turnInputs: Set<string>
  confirmedCommandIds: Set<string>
  inputIds: Set<string>
  committed: Set<string>
  checkpoint?: ContinuationCheckpoint
  restart?: RestartRecord
  restartMessageId?: string
  rejectedInputs: Set<string>
  rejectedByRoute: ContinuationState['rejectedByRoute']
  rejectionScope: string
  interruptedTurn?: number
}

interface SandboxPolicy {
  resolve(request: { session: Agent['session'] }): {
    mode: HostPermissions['sandbox']
    additionalWritableRoots?: readonly string[]
  }
}

const cancelled = { outcome: { outcome: 'cancelled' as const } }

function requestLimit(session: BackendSession, prompt: ContentBlock[]): string | undefined {
  const { bytes, maxBytes, textCharacters, maxTextCharacters } = session.promptRequestSize(prompt)
  if (maxTextCharacters !== undefined && textCharacters > maxTextCharacters) {
    return 'ACP 单次请求文本为 ' + textCharacters + ' 字符，超过底座上限 ' + maxTextCharacters + ' 字符'
  }
  if (maxBytes !== undefined && bytes > maxBytes) {
    return 'ACP 单次请求为 ' + bytes + ' 字节，超过底座上限 ' + maxBytes + ' 字节'
  }
  return undefined
}

function estimatedInputTokens(prompt: ContentBlock[]): number {
  // ACP supplies model capacity, but no tokenizer or model-specific image cost.
  return prompt.reduce((total, block) => total
    + (block.type === 'text' ? Math.ceil(Buffer.byteLength(block.text, 'utf8') / 3) + 1 : 1024), 0)
}

function initialDelegationId(agent: Agent): string | undefined {
  const { session } = agent
  if (session.header.origin !== 'subagent') return undefined
  // DSH queues the initial delegation with the same source as human prompts.
  const initial = session.snapshotEvents().find(event => event.type === 'agent/inbox/spliced'
    && session.isOwnSeq(event.seq) && event.data.target === 'next-turn' && event.data.inserted.length > 0)
  if (initial?.type !== 'agent/inbox/spliced') return undefined
  const message = initial.data.inserted[0]
  return message?.source.kind === 'user' ? message.id : undefined
}

class AcpAdapter extends LlmAdapter {
  readonly routes = new Map<string, Route>()
  readonly router = new SessionRouter()
  optionStore?: OptionStore
  continuationStore?: ContinuationStore
  restartRecovery?: RestartRecovery
  updateCommands?: ReturnType<typeof installAcpCommands>
  private readonly continuations = new WeakMap<Agent['session'], ContinuationState>()
  private readonly prefixes = new WeakMap<Agent['session'], HistoryPrefix>()
  private readonly hostHistory = new WeakMap<Agent['session'], HostHistory>()

  constructor(private readonly ctx: Context, private readonly config: Config) {
    super()
    for (const agent of config.agents) {
      const route = `acp-${agent.id}`
      if (this.routes.has(route)) throw new Error(`重复的 ACP 路由 ${route}`)
      this.routes.set(route, {
        config: agent,
        backend: new StdioBackend(agent, config.startupTimeoutMs),
        observedWindows: new Map(),
      })
    }
  }

  override async listModels(provider: string): Promise<LlmModelInfo[]> {
    return (await this.route(provider).backend.models()).map(model => ({
      provider,
      ...model,
    }))
  }

  override async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    const route = this.route(provider)
    const facts = await route.backend.inspect(model, signal)
    const { contextWindow: probedWindow, ...modelInfo } = facts.model
    let contextWindow: number | undefined =
      route.observedWindows.get(model)?.size ?? probedWindow
    if (contextWindow === undefined && facts.agentName === '@agentclientprotocol/codex-acp') {
      if (!route.codexCatalog || route.codexCatalog.expires <= Date.now()) {
        const windows = await readCodexContextWindows(route.config, this.config.startupTimeoutMs, signal)
        route.codexCatalog = { windows, expires: Date.now() + 300_000 }
      }
      contextWindow = route.codexCatalog.windows.get(model)
    }
    contextWindow ??= route.config.contextWindows[model]
    return {
      provider,
      ...modelInfo,
      inputModalities: facts.image ? ['text', 'image'] : ['text'],
      ...(contextWindow !== undefined && { context: { contextWindow } }),
      ...(facts.efforts.length > 0 && {
        reasoning: { efforts: facts.efforts.map(level => ({ ...level, id: ReasoningEffortId(level.id) })) },
      }),
    }
  }

  private route(provider: string): Route {
    const route = this.routes.get(provider)
    if (!route) throw new Error(`未知 ACP 路由 ${provider}`)
    return route
  }

  private permissions(agent: Agent | undefined): HostPermissions | undefined {
    if (!agent) return undefined
    const { ctx, session } = agent
    const sandboxPolicy: SandboxPolicy | undefined = ctx.get('sandboxPolicy')
    const sandbox = sandboxPolicy?.resolve({ session })
    if (!sandbox) return undefined
    const approval = ctx.get('approval')
    const presets: { current(session: Agent['session']): string } | undefined = ctx.get('permissionPresets')
    return {
      sandbox: sandbox.mode,
      approval: approval ? approval.overrideOf(session) ?? approval.config.policy ?? 'ask' : 'never',
      autoReview: presets?.current(session) === 'auto',
      additionalDirectories: sandbox.additionalWritableRoots,
    }
  }

  private async configureSession(
    session: BackendSession, id: string | undefined,
    selection: Pick<GenerateOptions, 'provider' | 'model' | 'reasoningEffort'>, signal: AbortSignal,
  ): Promise<void> {
    await session.select(selection.model, selection.reasoningEffort, signal)
    const options = id === undefined ? undefined : this.optionStore?.read(id, selection)
    if (options?.size) await session.applyOptions(options, signal)
    await session.syncPermissions(signal)
  }

  async discoverCommands(agent: Agent, selection: ModelRoute, signal: AbortSignal): Promise<readonly AvailableCommand[] | undefined> {
    const route = this.routes.get(selection.provider)
    if (!route) return undefined
    const timeoutMs = this.config.startupTimeoutMs
    const startup = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    const cwd = agent.session.header.cwd ?? route.config.cwd ?? process.cwd()
    const checkpoint = (this.continuations.get(agent.session) ?? this.continuationStore?.read(agent.id))?.checkpoint
    if (checkpoint?.commands && checkpoint.nextSeq <= agent.session.seq && checkpoint.cwd === cwd && checkpoint.backend === route.backend.fingerprint
      && matchesRoute(checkpoint, selection)) {
      // A later native reply or an interrupted turn breaks the old ACP binding.
      const replaced = agent.session.snapshotEvents(SessionLogOffset(checkpoint.nextSeq)).some(event =>
        (event.type === 'assistant/message' && event.data.message.source.provider !== selection.provider)
        || (event.type === 'turn/end' && ['aborted', 'interrupted'].includes(event.data.reason.kind)))
      if (!replaced) return checkpoint.commands
    }
    const effort = agent.model.current()?.reasoningEffort
    const session = await route.backend.open({ cwd, permissions: this.permissions(agent) }, startup)
    try {
      await this.configureSession(session, agent.id, { ...selection, reasoningEffort: effort }, startup)
      return await session.waitForCommands(startup, timeoutMs)
    } finally {
      await session.close()
    }
  }

  private rememberContextWindow(route: Route, model: string, size: number, time: number): void {
    // The synthetic default id can refer to a different model in each workspace.
    if (model === 'default') return
    const previous = route.observedWindows.get(model)
    if (!previous || time >= previous.time) route.observedWindows.set(model, { size, time })
  }

  restoreContextWindows(agent: Agent): void {
    for (const event of agent.session.snapshotEvents()) {
      if (event.type !== 'assistant/message') continue
      const { message } = event.data
      const { provider, model } = message.source
      const route = this.routes.get(provider)
      if (!route) continue
      const trace = traceOf(message)
      if (!trace || trace.binding?.backend !== route.backend.fingerprint) continue
      const sample = latestContextUsage(trace)
      if (sample) this.rememberContextWindow(route, model, sample.size, event.time)
    }
  }

  private publishContextWindow(route: Route, request: Pick<GenerateOptions, 'provider' | 'model'>, size: number, session: Agent['session']): void {
    const context = session.requestContext()
    if (context?.provider !== request.provider || context.model !== request.model) return
    this.rememberContextWindow(route, request.model, size, Date.now())
    if (context.contextWindow !== size) {
      const { acpUsage: _usage, ...metadata } = context
      session.append('request/context', { ...metadata, contextWindow: size })
    }
  }

  private matchesActiveRoute(host: HostStep, active: ActiveTurn): boolean {
    const { agent } = host
    return this.router.get(agent.id) === active
      && matchesRoute(agent.session.requestContext(), active) && matchesRoute(agent.model.current(), active)
  }

  private observeUsage(route: Route, host: HostStep, active: ActiveTurn, newSession: boolean) {
    const { provider, model } = active
    const { session } = host.agent
    if (newSession && this.matchesActiveRoute(host, active)) appendUsage(session, { provider, model, newSession: true })

    let lastContext: ReturnType<typeof contextUsage>
    let lastCost: ReturnType<typeof reportedCost>
    return (update: SessionUpdate) => {
      if (update.sessionUpdate !== 'usage_update' || !this.matchesActiveRoute(host, active)) return
      const context = contextUsage(update)
      const cost = reportedCost(update.cost)
      const contextChanged = context && (lastContext?.used !== context.used || lastContext.size !== context.size)
      const costChanged = cost && (lastCost?.amount !== cost.amount || lastCost.currency !== cost.currency)
      if (!contextChanged && !costChanged) return
      appendUsage(session, {
        provider, model,
        ...(contextChanged && { context }),
        ...(costChanged && { cost }),
      })
      if (contextChanged) {
        lastContext = context
        this.rememberContextWindow(route, model, context.size, Date.now())
      }
      if (costChanged) lastCost = cost
    }
  }

  private hostStep(request: GenerateOptions): HostStep | undefined {
    if (request.purpose || request.sessionId === undefined) return undefined
    const agent = this.ctx.agents.get(request.sessionId)
    if (!agent) return undefined
    const { session } = agent
    const { lastTurn, openTurnStartSeq, lastStepStartSeq } = this.ctx.agents.turnBoundaryOf(session)
    if (openTurnStartSeq === null) return undefined
    let history = this.hostHistory.get(session)
    if (!history) {
      history = new HostHistory(session, this.routes)
      this.hostHistory.set(session, history)
    }
    const saved = this.continuations.get(session) ?? this.continuationStore?.read(agent.id)
    const route = this.routes.get(request.provider)
    const rejectionScope = JSON.stringify([
      request.provider, request.model, route?.backend.fingerprint,
      route?.config.maxPromptTextCharacters, route?.config.maxPromptRequestBytes,
    ])
    const rejectedByRoute = saved?.rejectedByRoute ?? {}
    const rejectedInputs = new Set(rejectedByRoute[rejectionScope])
    const { recoveryInput, ...step } = history.read(openTurnStartSeq, lastStepStartSeq, saved?.checkpoint)
    const record = recoveryInput && this.restartRecovery?.read(agent.id, recoveryInput.interruptedTurn)
    return {
      agent, turn: lastTurn, rejectedInputs, rejectedByRoute, rejectionScope, ...step,
      restart: record?.wakeId === recoveryInput?.id ? record : undefined,
      restartMessageId: recoveryInput?.id,
    }
  }

  private async compactIfNeeded(
    host: HostStep | undefined, run: ActiveTurn, capacity: number | undefined, used: number, tokens: number,
  ): Promise<boolean> {
    if (capacity === undefined || used + tokens <= capacity) return true
    const session = run.session
    if (used <= 0 || tokens > capacity || !session || !await session.compact(run.signal)) return false
    run.compacted = true
    const updated = session.contextUsage()
    for (let index = run.updates.length - 1; index >= 0; index--) {
      if (run.updates[index].sessionUpdate === 'usage_update') run.updates.splice(index, 1)
    }
    if (updated) run.updates.push({ sessionUpdate: 'usage_update', ...updated })
    if (host && this.matchesActiveRoute(host, run)) {
      const { provider, model } = run
      appendUsage(host.agent.session, {
        provider, model, ...(updated ? { context: updated } : { contextReset: true }),
      })
      if (updated) this.rememberContextWindow(this.route(provider), model, updated.size, Date.now())
    }
    const checkpoint = host?.checkpoint
    if (host && checkpoint?.remoteSessionId === session.id && checkpoint.model === run.model) {
      const { usage: _previousUsage, ...rest } = checkpoint
      await this.saveContinuation(host, { ...rest, ...(updated && { usage: updated }) })
    }
    // A successful compact command can omit the new occupancy.
    return (updated?.used ?? 0) + tokens <= (updated?.size ?? capacity)
  }

  private async saveContinuation(host: HostStep, checkpoint = host.checkpoint): Promise<void> {
    const rejectedByRoute = host.rejectedInputs.size
      ? { ...host.rejectedByRoute, [host.rejectionScope]: [...host.rejectedInputs] }
      : host.rejectedByRoute
    const state = { ...(checkpoint && { checkpoint }), rejectedByRoute }
    this.continuations.set(host.agent.session, state)
    host.checkpoint = checkpoint
    await this.continuationStore?.save(host.agent.id, state)
  }

  private async rejectInput(
    host: HostStep | undefined, session: BackendSession, request: GenerateOptions,
    messages: readonly RequestMessage[], signal: AbortSignal, text: string,
  ): Promise<never> {
    if (host) {
      let changed = false
      for (const message of messages) {
        if (!message.id || host.rejectedInputs.has(message.id)) continue
        const blocks = await buildContinuationPrompt({ ...request, messages: [message] }, {
          kind: 'resume', after: 0, currentInputIds: new Set([message.id]),
        }, session.image, this.readImage, signal)
        if (requestLimit(session, blocks)) {
          host.rejectedInputs.add(message.id)
          changed = true
        }
      }
      if (changed) await this.saveContinuation(host)
    }
    throw new LlmError(text, 'INVALID_REQUEST')
  }

  private requestPrefix(host: HostStep | undefined, request: GenerateOptions, after: number): string {
    if (!host) return prefixHash(request, after, 'messages')
    const session = host.agent.session
    let prefix = this.prefixes.get(session)
    if (!prefix) {
      prefix = new HistoryPrefix()
      this.prefixes.set(session, prefix)
    }
    return prefix.get(request, after)
  }

  private async checkpoint(host: HostStep, run: ActiveTurn): Promise<void> {
    const { binding, submitted, session } = run
    if (!binding || !submitted || !session) return
    const sample = session.contextUsage() ?? (!run.compacted ? run.previousUsage : undefined)
    // A slash command owns its own prompt. Keep an unsubmitted sibling recoverable after a partial turn.
    const remaining = submitted.messages.findIndex(message => message.id && run.remainingInputIds.has(message.id))
    const after = remaining < 0 ? submitted.messages.length : remaining
    const previous = host.checkpoint
    const commands = session.availableCommands?.map(({ name, description, input }) => ({
      name, description, ...(input && { input: { hint: input.hint } }),
    })) ?? (previous?.remoteSessionId === session.id && matchesRoute(previous, run) ? previous.commands : undefined)
    await this.saveContinuation(host, {
      provider: run.provider, model: run.model,
      ...(run.effort !== undefined && { effort: run.effort }),
      backend: binding.backend, cwd: binding.cwd, remoteSessionId: session.id,
      after, prefix: this.requestPrefix(host, submitted, after),
      ...(run.pendingContext && { pendingContext: run.pendingContext }),
      nextSeq: host.agent.session.seq,
      confirmedInputIds: [...run.deliveredInputs],
      ...(commands && { commands }),
      ...(sample && { usage: sample }),
    })
  }

  private async recordRestart(
    host: HostStep | undefined, run: ActiveTurn, remoteSessionId?: string, inputs: readonly RequestMessage[] = [],
  ) {
    if (!host || !run.binding || !this.restartRecovery) return
    const { provider, model, effort } = run
    const { backend, cwd } = run.binding
    const inputIds = new Set(host.turnInputs)
    if (host.restartMessageId) inputIds.delete(host.restartMessageId)
    await this.restartRecovery.note(host.agent, host.turn, { provider, model, effort, backend, cwd, remoteSessionId },
      inputIds, inputs.flatMap(input => input.id && input.id !== host.restartMessageId ? [input.id] : []), run.signal, host.restart)
  }

  private async preparePrompt(
    host: HostStep | undefined, run: ActiveTurn, session: BackendSession, request: GenerateOptions,
    policy: Continuation, capacity: number | undefined,
  ) {
    const pending = continuationInputs(request, policy)
    const inputs = nextPromptInputs(pending)
    const source = inputs[0]?.source
    const command = source?.kind === 'acp-command' ? source : undefined
    const contextKind = policy.kind === 'resume' ? run.pendingContext : policy.kind
    if (command) {
      const advertised = await session.waitForCommands(run.signal)
      if (!matchesRoute(command, request) || (advertised && !advertised.some(entry => entry.name === command.name))) {
        const id = inputs[0].id
        if (host && id) {
          host.rejectedInputs.add(id)
          await this.saveContinuation(host)
        }
        throw new LlmError(`当前 ACP 会话不再提供 /${command.name}`, 'INVALID_REQUEST')
      }
    }
    const restart = host?.restart
    let restartInputIds: Set<string> | undefined
    if (restart && host && inputs.some(input => input.id === restart.wakeId)) {
      const saved = this.continuations.get(host.agent.session) ?? this.continuationStore?.read(host.agent.id)
      const checkpoint = saved?.checkpoint
      const confirmed = checkpoint?.provider === restart.provider && checkpoint.backend === restart.backend
        && checkpoint.remoteSessionId === restart.remoteSessionId ? checkpoint.confirmedInputIds : undefined
      restartInputIds = new Set(restart.attemptedInputIds)
      for (const id of confirmed ?? []) restartInputIds.delete(id)
    }
    const fits = (blocks: ContentBlock[]) => !requestLimit(session, blocks)
      && (capacity === undefined || estimatedInputTokens(blocks) <= capacity)
    const context = contextKind && !command ? {
      contextKind, hasToolBridge: run.bridge !== undefined,
      initialDelegationId: host && initialDelegationId(host.agent),
      interruptedTurn: host?.interruptedTurn,
      originalMessages: host?.agent.session.deriveMessages(),
      sessionEvents: host?.agent.session.snapshotEvents(),
    } : {}
    const prompt = await buildContinuationPrompt(request, { ...policy, ...context, restartInputIds, fits }, session.image, this.readImage, run.signal, inputs)
    const limit = requestLimit(session, prompt)
    if (limit) await this.rejectInput(host, session, request, inputs, run.signal, limit)
    if (inputs.length) {
      run.remainingInputIds = new Set(pending.slice(inputs.length).flatMap(message => message.id ? [message.id] : []))
      // Deliver setup or handoff with the first ordinary input, outside the slash command's arguments.
      run.pendingContext = command ? contextKind : undefined
    }
    return { inputs, prompt, explicitCompact: command?.name === 'compact' }
  }

  private readonly readImage: ReadImage = (ref, signal) => {
    const attachments = this.ctx.get('attachments')
    if (!attachments) throw new LlmError('此 DSH profile 未挂载附件服务', 'UNSUPPORTED_CONTENT')
    return attachments.readImage(ref, signal)
  }

  private async approve(
    host: HostStep | undefined,
    request: RequestPermissionRequest,
    signal: AbortSignal,
  ): Promise<RequestPermissionResponse> {
    const service = this.ctx.get('approval')
    if (!host || !service || signal.aborted) return cancelled
    const allow = request.options.find(option => option.kind === 'allow_once')
    const reject = request.options.find(option => option.kind === 'reject_once')
    if (!allow) {
      return reject ? { outcome: { outcome: 'selected', optionId: reject.optionId } } : cancelled
    }
    const title = request.toolCall.title ?? 'ACP 工具'
    const outcome = await service.request({ agent: host.agent, toolName: title, reason: title, signal })
    const option = outcome === 'allowed-once' ? allow : outcome === 'cancelled' ? undefined : reject
    return option ? { outcome: { outcome: 'selected', optionId: option.optionId } } : cancelled
  }

  private async toolResult(message: ToolResultMessage, run: ActiveTurn): Promise<CallToolResult> {
    const content: CallToolResult['content'] = []
    for (const block of message.content) {
      if (block.type === 'image') {
        if (run.session?.image && !block.offloaded) {
          content.push(await toAcpImage(block.attachment, this.readImage, run.signal))
        } else {
          content.push({ type: 'text', text: textOnlyImageText(block.attachment) })
        }
      } else if (block.type === 'file') {
        content.push({ type: 'text', text: fileHandleText(block.attachment, undefined) })
      } else if (block.type === 'text') {
        content.push(block)
      }
    }
    return { content, ...(message.isError && { isError: true }) }
  }

  override async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    const signal = request.signal ?? new AbortController().signal
    const host = this.hostStep(request)
    const id = host?.agent.id
    let run: ActiveTurn | undefined
    let paused = false
    const blocks = new TextBlocks()
    try {
      signal.throwIfAborted()
      this.validateControls(request)
      const route = this.route(request.provider)
      run = this.router.get(id)
      if (run && (run.number !== host?.turn || run.provider !== request.provider
        || run.model !== request.model || run.effort !== request.reasoningEffort)) {
        await this.router.release(id, run)
        run = undefined
      }
      if (!run) {
        const cwd = host?.agent.session.header.cwd ?? route.config.cwd ?? process.cwd()
        const binding = id ? { dshSessionId: id, cwd, backend: route.backend.fingerprint } : undefined
        run = new ActiveTurn(request.provider, request.model, request.reasoningEffort, host?.turn, signal, this.config.turnTimeoutMs, binding)
        this.router.set(id, run)
        const saved = host?.checkpoint
        const restart = host?.restart
        let previous: ReturnType<typeof resumeFrom>
        if (restart) {
          if (restart.remoteSessionId && restart.provider === request.provider && restart.backend === binding?.backend && restart.cwd === cwd) {
            previous = { id: restart.remoteSessionId, after: 0 }
          }
        } else if (saved) {
          if (saved.provider === request.provider && saved.backend === binding?.backend && saved.cwd === cwd
            && saved.after <= request.messages.length && saved.prefix === this.requestPrefix(host, request, saved.after)) {
            previous = { id: saved.remoteSessionId, after: saved.after, pendingContext: saved.pendingContext }
          }
        } else if (binding) {
          previous = resumeFrom(request, binding, host?.committed)
        }
        const checkpoint = !saved && previous ? request.messages[previous.after - 1] : undefined
        const checkpointTrace = traceOf(checkpoint)
        const previousModel = restart?.model ?? saved?.model ?? (checkpoint?.role === 'assistant' ? checkpoint.source.model : undefined)
        const previousEffort = restart?.effort ?? saved?.effort
        await this.recordRestart(host, run, previous?.id)
        const owner = host?.agent ?? (request.sessionId && this.ctx.agents.get(request.sessionId))
        const permissions = this.permissions(owner || undefined)
        const tools = request.tools ?? []
        const wantsBridge = Boolean(host && route.config.tools && tools.length)
        const active = run
        const dispatch = (name: string, args: Record<string, unknown>) => active.dispatch(name, args)
        let cached
        if (id !== undefined) {
          const options = this.optionStore?.read(id, request)
          active.connectionKey = JSON.stringify([
            request.provider, request.model, request.reasoningEffort, route.backend.fingerprint, cwd,
            permissions, options && [...options], wantsBridge,
          ])
          cached = await this.router.take(id, active.connectionKey, previous?.id)
        }
        if (cached) {
          active.session = cached.session
          active.bridge = cached.bridge
          active.bridge?.update(tools)
          active.bridge?.setDispatch(dispatch)
        } else if (wantsBridge) {
          active.bridge = await ToolBridge.open(tools, dispatch)
        }
        active.signal.throwIfAborted()

        const location = { cwd, mcpServers: active.bridge ? [active.bridge.serverSpec] : [], permissions }
        const open = async (resume: boolean, existing?: BackendSession) => {
          const session = existing ?? await route.backend.open({
            ...location,
            ...(resume && { previousSessionId: previous?.id, previousModel, previousEffort }),
          }, active.signal)
          active.session = session
          active.signal.throwIfAborted()
          await this.configureSession(session, id, request, active.signal)
          if (host && this.updateCommands) {
            await session.observeCommands(commands => {
              if (!active.signal.aborted && active.session === session && this.matchesActiveRoute(host, active)) {
                this.updateCommands?.(host.agent, active, commands)
              }
            }, active.signal)
          }
          return session
        }
        // Carry command receipts across ACP sessions opened during the same DSH turn.
        for (const id of host?.confirmedCommandIds ?? []) active.deliveredInputs.add(id)
        let session = await open(Boolean(previous), cached?.session)
        let resumed = cached !== undefined || session.resumed
        const configuredWindow = host?.agent.session.requestContext()?.contextWindow
          ?? route.observedWindows.get(request.model)?.size ?? route.codexCatalog?.windows.get(request.model)
          ?? route.config.contextWindows[request.model]
        const recoveryInputs = restart && new Set([...restart.inputIds, ...host.turnInputs])
        const pending = {
          kind: 'resume' as const, after: previous?.after ?? 0,
          currentInputIds: host?.currentInputs ?? new Set<string>(), inputIds: recoveryInputs ?? host?.inputIds,
          deliveredInputIds: host && new Set([...active.deliveredInputs, ...host.rejectedInputs, ...(restart?.attemptedInputIds ?? [])]),
          confirmedInputIds: saved?.confirmedInputIds && new Set(saved.confirmedInputIds),
        }
        let prepared
        if (resumed) {
          active.pendingContext = previous?.pendingContext
          prepared = await this.preparePrompt(host, active, session, request, pending, session.contextWindow() ?? configuredWindow)
          active.previousUsage = previousModel === request.model
            ? saved?.usage ?? (checkpointTrace && latestContextUsage(checkpointTrace))
            : undefined
          const sample = session.contextUsage() ?? active.previousUsage
          if (!prepared.explicitCompact && !await this.compactIfNeeded(host, active, sample?.size ?? configuredWindow,
            sample?.used ?? 0, estimatedInputTokens(prepared.prompt))) {
            await session.close()
            session = await open(false)
            resumed = false
            active.previousUsage = undefined
            active.compacted = false
            active.updates.length = 0
          }
        }
        if (resumed) {
          if (saved?.confirmedInputIds) {
            for (const id of saved.confirmedInputIds) active.deliveredInputs.add(id)
          } else {
            for (const message of request.messages.slice(0, pending.after)) {
              if (message.role === 'user' && message.id && host?.inputIds.has(message.id)) active.deliveredInputs.add(message.id)
            }
          }
        } else {
          const capacity = session.contextWindow() ?? configuredWindow
          const currentInputIds = recoveryInputs ?? host?.turnInputs ?? new Set<string>()
          const hasHistory = restart !== undefined || request.messages.some(message => message.role === 'assistant' || isCompactionCheckpoint(message)
            || (message.role === 'user' && message.id && host?.inputIds.has(message.id) && !currentInputIds.has(message.id)))
          prepared = await this.preparePrompt(host, active, session, request, {
            kind: hasHistory ? 'handoff' : 'initial', after: 0, currentInputIds, deliveredInputIds: pending.deliveredInputIds,
          }, capacity)
          if (capacity !== undefined && estimatedInputTokens(prepared.prompt) > capacity) {
            throw new LlmError('ACP 当前输入超过目标模型的上下文预算', 'CONTEXT_WINDOW_EXCEEDED')
          }
        }
        if (!prepared?.prompt.length) throw new LlmError('ACP 请求没有尚未送达的输入', 'INVALID_REQUEST')
        const initialWindow = session.contextWindow()
        if (host && initialWindow !== undefined) this.publishContextWindow(route, request, initialWindow, host.agent.session)
        await this.recordRestart(host, active, session.id, prepared.inputs)
        active.signal.throwIfAborted()
        active.prompt(request, prepared.inputs, prepared.prompt, permission => this.approve(host, permission, active.signal),
          host && this.observeUsage(route, host, active, !resumed))
      } else {
        const pending = run.waiting
        if (!pending) throw new Error('ACP 回合尚未交付原生工具续步')
        const result = request.messages.findLast(message => message.role === 'tool' && message.source.callId === pending.id)
        if (result?.role !== 'tool') throw new Error(`DSH 工具 ${pending.name} 缺少已提交结果`)
        run.bridge?.update(request.tools ?? [])
        pending.resolve(await this.toolResult(result, run))
        run.waiting = undefined
      }

      for (;;) {
        const event = await run.next()
        run.signal.throwIfAborted()
        if (event.type === 'error') throw event.error
        if (event.type === 'tool') {
          run.waiting = event.call
          yield* blocks.block({
            type: 'tool-call', id: ToolCallId(event.call.id), name: event.call.name,
            arguments: JSON.stringify(event.call.args),
          })
          paused = true
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        if (event.type === 'update') {
          const update = event.update
          if (persistentUpdates(update)) run.updates.push(update)
          if (update.sessionUpdate === 'agent_message_chunk' || update.sessionUpdate === 'agent_thought_chunk') {
            if (update.content.type === 'text') {
              yield* blocks.delta(update.sessionUpdate === 'agent_thought_chunk' ? 'reasoning' : 'text', update.content.text)
            } else if (update.content.type === 'image') {
              const attachments = this.ctx.get('attachments')
              if (!attachments) throw new LlmError('此 DSH profile 未挂载附件服务', 'UNSUPPORTED_CONTENT')
              const attachment = await attachments.saveImage({
                data: Buffer.from(update.content.data, 'base64'),
                mediaType: update.content.mimeType as Parameters<typeof attachments.saveImage>[0]['mediaType'],
              })
              yield* blocks.block({ type: 'image', attachment })
            } else {
              throw new LlmError(`ACP 输出内容类型 ${update.content.type} 暂无法投影到 DSH`, 'UNSUPPORTED_CONTENT')
            }
          }
          continue
        }

        if (host && run.submitted) await this.checkpoint(host, run)
        yield* blocks.end()
        const usage = turnUsage(event.response.usage)
        if (usage) yield { type: 'usage', usage }
        // Keep the original ACP prompt alive while a native tool is returning.
        // Once it completes, deliver messages that DSH admitted during the pause.
        if (event.response.stopReason === 'end_turn' && host && run.session) {
          const active = run
          const session = run.session
          const sample = session.contextUsage() ?? (!run.compacted ? run.previousUsage : undefined)
          const capacity = sample?.size ?? session.contextWindow() ?? host.agent.session.requestContext()?.contextWindow
            ?? route.config.contextWindows[request.model]
          const { inputs, prompt, explicitCompact } = await this.preparePrompt(host, run, session, request, {
            kind: 'resume', after: 0, currentInputIds: host.turnInputs, inputIds: run.remainingInputIds,
            deliveredInputIds: new Set([...run.deliveredInputs, ...host.rejectedInputs]),
          }, capacity)
          if (prompt.length) {
            if (!explicitCompact && !await this.compactIfNeeded(host, run, capacity, sample?.used ?? 0, estimatedInputTokens(prompt))) {
              throw new LlmError('ACP 当前输入超过目标模型的上下文预算', 'CONTEXT_WINDOW_EXCEEDED')
            }
            await this.recordRestart(host, active, session.id, inputs)
            active.signal.throwIfAborted()
            active.prompt(request, inputs, prompt, permission => this.approve(host, permission, active.signal),
              this.observeUsage(route, host, active, false))
            continue
          }
        }
        const trace: AcpTrace = {
          kind: 'dsh-acp', version: 1,
          stopReason: event.response.stopReason,
          updates: run.updates,
          ...(event.response.usage != null && { usage: event.response.usage }),
          ...(event.response._meta != null && { responseMeta: event.response._meta }),
          ...(run.binding && run.session && run.submitted && {
            binding: {
              ...run.binding, remoteSessionId: run.session.id, prefixKind: 'messages',
              prefix: this.requestPrefix(host, run.submitted, run.submitted.messages.length),
              ...(run.pendingContext && { pendingContext: run.pendingContext }),
              ...(run.confirmedCommandIds.size > 0 && { confirmedCommandIds: [...run.confirmedCommandIds] }),
            },
          }),
        }
        if (id !== undefined && run.submitted && event.response.stopReason === 'end_turn') this.router.keep(id, run)
        yield { type: 'finish', reason: finishReason(event.response), replayState: { response: trace } }
        return
      }
    } catch (error) {
      signal.throwIfAborted()
      yield* blocks.end()
      const failure = error instanceof LlmError
        ? error.failure
        : new LlmError(error instanceof Error ? error.message : String(error), 'UNKNOWN').failure
      const trace = run?.updates.length
        ? { kind: 'dsh-acp', version: 1, updates: run.updates, stopReason: 'error' } satisfies AcpTrace
        : undefined
      yield {
        type: 'finish', reason: { kind: 'error', failure },
        ...(trace && { replayState: { response: trace } }),
      }
    } finally {
      if (run && (!paused || run.signal.aborted)) await this.router.release(id, run)
    }
  }

  private validateControls(request: GenerateOptions): void {
    if (request.temperature !== undefined || request.maxTokens !== undefined || request.stop?.length) {
      throw new LlmError('ACP v1 路由无法应用 DSH 指定的 temperature、maxTokens 或 stop 请求控制', 'UNSUPPORTED_OPTION')
    }
  }
}

export function apply(ctx: Context, config: Config): void {
  const adapter = new AcpAdapter(ctx, config)
  if (adapter.routes.size === 0) return
  const quotaCache = new AgyQuotaCache(config.startupTimeoutMs)
  ctx.llm.registerAdapter([...adapter.routes.keys()], adapter)
  ctx.inject(['commands'], scope => {
    const update = installAcpCommands(scope, (agent, route, signal) => adapter.discoverCommands(agent, route, signal))
    scope.effect(() => {
      adapter.updateCommands = update
      return () => { adapter.updateCommands = undefined }
    }, 'dsh-acp: publish session commands')
  })
  ctx.inject(['sessionProjections'], async scope => {
    await scope.sessionProjections.register(acpCostProjection)
    await installReasoningMemory(scope, provider => adapter.routes.get(provider)?.backend, () => adapter.optionStore)
  })
  ctx.on('agent/created', ({ agent, source }) => {
    if (source !== 'startup') adapter.restoreContextWindows(agent)
    return undefined
  })
  ctx.inject(['storageDomain'], async scope => {
    const store = await openContinuationStore(scope)
    scope.effect(() => {
      adapter.continuationStore = store
      return () => { adapter.continuationStore = undefined }
    }, 'dsh-acp: persist continuation checkpoints')
    const recovery = await openRestartRecovery(scope)
    scope.effect(() => {
      adapter.restartRecovery = recovery
      return () => { adapter.restartRecovery = undefined }
    }, 'dsh-acp: persist interrupted ACP turns')
    scope.inject(['sessionController', 'agentLoop'], web => {
      const controller = web.get('sessionController') as { resolveAgent?: Parameters<RestartRecovery['recover']>[0] } | undefined
      const resolveAgent = controller?.resolveAgent?.bind(controller)
      if (!resolveAgent) return
      web.effect(() => {
        const stop = new AbortController()
        void recovery.recover(resolveAgent, provider => adapter.routes.has(provider), stop.signal)
          .catch(error => web.logger.warn('dsh-acp: 无法读取重启恢复记录', error))
        return () => stop.abort()
      }, 'dsh-acp: recover ACP turns after restart')
    })
  })
  ctx.inject(['storageDomain'], async scope => {
    const store = await openOptionStore(scope)
    scope.effect(() => {
      adapter.optionStore = store
      return () => { adapter.optionStore = undefined }
    }, 'dsh-acp: route option selections')
    scope.inject(['typert', 'sessionController'], remoteScope => {
      remoteScope.plugin(AcpOptionsController, {
        store,
        async inspect(selection, cwd, signal) {
          const route = adapter.routes.get(selection.provider)
          return route && (await route.backend.inspect(selection.model, signal, cwd)).options
        },
      })
    })
  })
  ctx.inject(['typert', 'sessionController'], remoteScope => {
    remoteScope.typert.remotes.register(optionRemote)
    remoteScope.plugin(AcpQuotaController, {
      resolveAgy(provider) {
        const route = adapter.routes.get(provider)
        return route && isAgy(route.config) ? route.config : undefined
      },
      read(provider, agyConfig, refresh, signal) {
        return quotaCache.get(provider, agyConfig, { refresh }, signal)
      },
    })
  })
  ctx.on('session/event', (session, event) => {
    if (event.type === 'model/selection' || event.type === 'approval/policy' || String(event.type) === 'permission/preset') {
      void adapter.router.discardIdle(session.id)
      return
    }
    if (event.type !== 'turn/end') return
    const provider = session.requestContext()?.provider ?? ctx.agents.get(session.id)?.model.current()?.provider
    const route = provider ? adapter.routes.get(provider) : undefined
    if (provider && route && isAgy(route.config)) quotaCache.invalidate(provider)
    void adapter.restartRecovery?.end(session.id, event.data.turn, event.data.reason)
      .catch(error => ctx.logger.warn('dsh-acp: 无法清理重启恢复记录', error))
    if (event.data.reason.kind !== 'completed') void adapter.router.discardIdle(session.id, event.data.turn)
    void adapter.router.stop(session.id, event.data.turn)
  })
  ctx.on('session/disposed', session => {
    void adapter.router.discardIdle(session.id)
    void adapter.router.stop(session.id)
  })
  ctx.effect(() => () => adapter.router.dispose(), 'dsh-acp: release active turns')
}
