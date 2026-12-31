import { isDeepStrictEqual } from 'node:util'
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
  type RequestMessage, type TokenUsage, type ToolResultMessage,
} from '@deepseek-ai/dsh-llm'
import { StdioBackend } from '../acp/stdio.js'
import type { installAcpCommands } from '../dsh/commands.js'
import type { AgentBackend, BackendPromptResponse, BackendSession } from '../acp/backend.js'
import { normalizeAgentConfig, type Config, type AgentConfig } from '../config.js'
import type { ContinuationCheckpoint, ContinuationState, ContinuationStore } from './continuation-store.js'
import {
  buildContinuationPrompt, continuationInputs, HistoryPrefix, isCompactionCheckpoint, latestContextUsage,
  nextPromptInputs, prefixHash, resumeFrom, toAcpImage, traceForReplay, traceOf, type Continuation, type ReadImage,
} from './history.js'
import { HostHistory, invalidatesContinuation } from './host-history.js'
import { finishReason, persistentUpdates, TextBlocks } from './stream.js'
import { combinePromptUsage, contextUsage, turnUsage, type ReportedCost } from '../usage/tokens.js'
import { ToolBridge } from '../tools/mcp-bridge.js'
import { openToolActivityLog } from '../tools/tool-activity-log.js'
import { ActiveTurn, SessionRouter } from './turn.js'
import { injectToolReceipt } from './tool-receipt.js'
import type { OptionStore } from '../options/option-store.js'
import { resolvePluginRecords } from '../dsh/plugin-records.js'
import { appendUsage, usageRecord } from '../usage/live-usage.js'
import { observeLiveRequestUsage } from '../usage/live-request-usage.js'
import { openRequestUsageLog, reconciledRequests, requestStep } from '../usage/request-usage.js'
import { matchesRoute, type Route as ModelRoute } from '../options/options.js'
import type { HostPermissions } from '../acp/permissions.js'
import { restartInputs, unknownRestartInputs, type RestartRecord, type RestartRecovery } from './restart-recovery.js'
import type { ChildSessionStore } from './child-sessions.js'

interface Route {
  config: AgentConfig
  backend: AgentBackend
  observedWindows: Map<string, { size: number; time: number }>
}

class AcpSessionRouter extends SessionRouter {
  private readonly warmRoutes = new Map<string, { provider: string; turn: number | undefined; session: BackendSession }>()

  override keep(id: string, run: ActiveTurn): void {
    const session = run.session
    super.keep(id, run)
    if (session && !run.session) this.warmRoutes.set(id, { provider: run.provider, turn: run.number, session })
  }

  override async take(id: string, run: ActiveTurn, previousId: string | undefined) {
    const cached = await super.take(id, run, previousId)
    if (cached && this.warmRoutes.get(id)?.session === cached.session) this.warmRoutes.delete(id)
    return cached
  }

  override discardIdle(id: string, turn?: number): Promise<void> {
    const route = this.warmRoutes.get(id)
    if (route && (turn === undefined || turn === route.turn)) this.warmRoutes.delete(id)
    return super.discardIdle(id, turn)
  }

  async discardProviders(providers: ReadonlySet<string>): Promise<void> {
    const closing = []
    for (const [id, { provider }] of this.warmRoutes) {
      if (providers.has(provider)) closing.push(this.discardIdle(id))
    }
    await Promise.all(closing)
  }
}

interface HostStep {
  agent: Agent
  turn: number
  step?: number
  currentInputs: Set<string>
  turnInputs: Set<string>
  confirmedCommandIds: Set<string>
  inputIds: ReadonlyMap<string, number>
  resumeInputIds: NonNullable<Continuation['inputIds']>
  committed: Set<string>
  checkpoint?: ContinuationCheckpoint
  restart?: RestartRecord
  restartMessageId?: string
  recoveredInputs?: ReadonlyMap<string, RequestMessage>
  restartConfirmedIds?: Set<string>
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

export class AcpAdapter extends LlmAdapter {
  childSessionStore?: ChildSessionStore
  readonly routes = new Map<string, Route>()
  readonly router = new AcpSessionRouter()
  optionStore?: OptionStore
  continuationStore?: ContinuationStore
  restartRecovery?: RestartRecovery
  promptInjectionOverride?: boolean
  updateCommands?: ReturnType<typeof installAcpCommands>
  private readonly turnRoutes = new WeakMap<ActiveTurn, Route>()
  private readonly continuations = new WeakMap<Agent['session'], ContinuationState>()
  private readonly prefixes = new WeakMap<Agent['session'], HistoryPrefix>()
  private readonly hostHistory = new WeakMap<Agent['session'], HostHistory>()

  constructor(private readonly ctx: Context, private readonly config: Config) {
    super()
    for (const [provider, route] of this.buildRoutes(config.agents)) this.routes.set(provider, route)
  }

  get injectDshPrompt(): boolean {
    return this.promptInjectionOverride ?? this.config.injectDshPrompt ?? true
  }

  private buildRoutes(agents: readonly AgentConfig[]): Map<string, Route> {
    const next = new Map<string, Route>()
    for (const agent of agents) {
      const provider = `acp-${agent.id}`
      if (next.has(provider)) throw new Error(`重复的 ACP 路由 ${provider}`)
      const current = this.routes.get(provider)
      const config = normalizeAgentConfig(agent)
      if (current && isDeepStrictEqual(current.config, config)) {
        next.set(provider, current)
      } else {
        const snapshot = structuredClone(config)
        next.set(provider, {
          config: snapshot,
          backend: new StdioBackend(snapshot, this.config.startupTimeoutMs, provider),
          observedWindows: new Map(),
        })
      }
    }
    return next
  }

  async updateAgents(agents: readonly AgentConfig[]): Promise<string[]> {
    const next = this.buildRoutes(agents)
    const retired = new Set<string>()
    for (const [provider, route] of this.routes) {
      if (route !== next.get(provider)) {
        retired.add(provider)
        route.backend.quota?.invalidate()
      }
    }
    // HostHistory keeps a reference to the live route map.
    this.routes.clear()
    for (const [provider, route] of next) this.routes.set(provider, route)
    await this.router.discardProviders(retired)
    return [...this.routes.keys()]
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
    const contextWindow =
      route.observedWindows.get(model)?.size ?? probedWindow
      ?? await facts.discoverContextWindow?.(signal) ?? route.config.contextWindows[model]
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

  private runningTurn(id: string | undefined, turn: number | undefined, request: GenerateOptions): ActiveTurn | undefined {
    const run = this.router.get(id)
    if (run && run.number === turn && matchesRoute(run, request) && run.effort === request.reasoningEffort) return run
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
      // Use the same interruption boundary as the saved ACP binding.
      const replaced = agent.session.snapshotEvents(SessionLogOffset(checkpoint.nextSeq)).some(event =>
        (event.type === 'assistant/message' && event.data.message.source.provider !== selection.provider)
        || (event.type === 'turn/end' && invalidatesContinuation(event.data.reason)))
      if (!replaced) return checkpoint.commands
    }
    const effort = agent.model.current()?.reasoningEffort
    const session = await route.backend.open({ cwd, permissions: this.permissions(agent), probe: true }, startup)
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

  private publishContextWindow(route: Route, request: ModelRoute, size: number, session: Agent['session']): void {
    const context = session.requestContext()
    if (!context || !matchesRoute(context, request)) return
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

  private async observeUsage(route: Route, host: HostStep, active: ActiveTurn, remote: BackendSession, newSession: boolean, warm = false) {
    const { provider, model } = active
    const { session } = host.agent
    const { appendPluginRecord } = await resolvePluginRecords(this.ctx)
    let lastContext: ReturnType<typeof contextUsage>
    let lastCost: ReportedCost | undefined

    const publish = (context: ReturnType<typeof contextUsage>, { contextReset = false, resetSession = false } = {}) => {
      const running = this.router.get(host.agent.id)
      if ((running && running !== active) || !matchesRoute(session.requestContext(), active)
        || !matchesRoute(host.agent.model.current(), active)) return
      const cost = remote.reportedSessionCost()
      const contextChanged = context && (lastContext?.used !== context.used || lastContext.size !== context.size)
      const costChanged = cost && (lastCost?.amount !== cost.amount || lastCost.currency !== cost.currency)
      if (!contextChanged && !costChanged && !contextReset && !resetSession) return
      const sample = {
        provider, model,
        ...(contextChanged && { context }),
        ...(costChanged && { cost }),
        ...(contextReset && { contextReset: true as const }),
        ...(resetSession && { newSession: true as const }),
      }
      // DSH rejects request/context outside a turn. Only the current idle owner may publish late samples.
      if (running === active && active.session === remote && !active.signal.aborted) appendUsage(session, sample)
      else if (this.router.backendSession(host.agent.id, provider, remote.id) === remote) {
        appendPluginRecord(session, usageRecord, sample)
      } else return
      if (contextChanged) {
        lastContext = context
        this.rememberContextWindow(route, model, context.size, Date.now())
      }
      if (contextReset) lastContext = undefined
      if (costChanged) lastCost = cost
    }

    const initial = remote.contextUsage()
    // A resume handshake can report a startup sample before the retained context is active.
    const continuing = !warm && !newSession && active.previousUsage !== undefined && !active.compacted
    if (initial && continuing && this.matchesActiveRoute(host, active)) {
      this.publishContextWindow(route, active, initial.size, session)
    }
    publish(continuing ? undefined : initial, { resetSession: newSession })
    remote.observeUsage?.(context => {
      try {
        publish(context)
      } catch (error) {
        this.ctx.logger.warn('dsh-acp: 无法刷新 ACP 会话用量', error)
      }
    })
    return (contextReset?: boolean) => {
      if (!remote.observeUsage || contextReset) publish(remote.contextUsage(), { contextReset })
    }
  }

  private hostStep(request: GenerateOptions): HostStep | undefined {
    if (request.purpose || request.sessionId === undefined) return undefined
    const agent = this.ctx.agents.get(request.sessionId)
    if (!agent) return undefined
    const { session } = agent
    const { lastTurn, openTurnStartSeq, lastStepStartSeq } = this.ctx.agents.turnBoundaryOf(session)
    if (openTurnStartSeq === null) return undefined
    const stepStart = lastStepStartSeq === null ? undefined
      : session.snapshotEvents(SessionLogOffset(lastStepStartSeq), SessionLogOffset(lastStepStartSeq + 1))[0]
    let history = this.hostHistory.get(session)
    if (!history) {
      history = new HostHistory(session, this.routes)
      this.hostHistory.set(session, history)
    }
    const saved = this.continuations.get(session) ?? this.continuationStore?.read(agent.id)
    const run = this.runningTurn(agent.id, lastTurn, request)
    const route = run ? this.turnRoutes.get(run) : this.routes.get(request.provider)
    const rejectionScope = JSON.stringify([
      request.provider, request.model, route?.backend.fingerprint,
      route?.config.maxPromptTextCharacters, route?.config.maxPromptRequestBytes,
    ])
    const rejectedByRoute = saved?.rejectedByRoute ?? {}
    const rejectedInputs = new Set(rejectedByRoute[rejectionScope])
    const { recoveryInput, ...step } = history.read(openTurnStartSeq, lastStepStartSeq, saved?.checkpoint)
    const record = recoveryInput && this.restartRecovery?.read(agent.id, recoveryInput.interruptedTurn)
    const restart = record?.wakeId === recoveryInput?.id ? record : undefined
    const recoveredInputs = restart && restartInputs(session.snapshotEvents(), restart.firstTurn ?? restart.turn, lastTurn - 1,
      event => session.isOwnSeq(event.seq))
    const checkpoint = saved?.checkpoint
    const restartConfirmedIds = restart && new Set([
      ...(restart.confirmedInputIds ?? []),
      ...(checkpoint?.provider === restart.provider && checkpoint.backend === restart.backend
        && checkpoint.remoteSessionId === restart.remoteSessionId ? checkpoint.confirmedInputIds ?? [] : []),
    ])
    return {
      agent, turn: lastTurn, step: stepStart?.type === 'step/start' ? stepStart.data.step : undefined,
      rejectedInputs, rejectedByRoute, rejectionScope, ...step,
      restart, restartMessageId: recoveryInput?.id, recoveredInputs, restartConfirmedIds,
    }
  }

  private async compactIfNeeded(
    route: Route, host: HostStep | undefined, run: ActiveTurn, capacity: number | undefined, used: number, tokens: number,
    onResponse: (response: BackendPromptResponse) => void,
  ): Promise<boolean> {
    if (capacity === undefined || used + tokens <= capacity) return true
    const session = run.session
    if (used <= 0 || tokens > capacity || !session || !await session.compact(run.signal, onResponse)) return false
    run.compacted = true
    const updated = session.contextUsage()
    for (let index = run.updates.length - 1; index >= 0; index--) {
      if (run.updates[index].sessionUpdate === 'usage_update') run.updates.splice(index, 1)
    }
    if (updated) run.updates.push({ sessionUpdate: 'usage_update', ...updated })
    if (run.observeUsage) {
      run.observeUsage(updated === undefined)
    } else if (host && this.matchesActiveRoute(host, run)) {
      const { provider, model } = run
      appendUsage(host.agent.session, {
        provider, model, ...(updated ? { context: updated } : { contextReset: true }),
      })
      if (updated) this.rememberContextWindow(route, model, updated.size, Date.now())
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

  private async recordRestart(host: HostStep | undefined, run: ActiveTurn, remoteSessionId?: string) {
    if (!host || !run.binding || !this.restartRecovery) return
    const { provider, model, effort } = run
    const { backend, cwd } = run.binding
    const inputIds = new Set([...host.turnInputs, ...(host.recoveredInputs?.keys() ?? [])])
    if (host.restartMessageId) inputIds.delete(host.restartMessageId)
    const recovery = this.restartRecovery
    await recovery.note(host.agent, host.turn, { provider, model, effort, backend, cwd, remoteSessionId },
      inputIds, run.signal, host.restart)
    if (host.restartConfirmedIds?.size) {
      await recovery.delivery(host.agent.id, host.turn, [...host.restartConfirmedIds].filter(id => inputIds.has(id)), 'confirmed')
    }
  }

  private async sendPrompt(
    host: HostStep | undefined, run: ActiveTurn, request: GenerateOptions,
    { inputs, prompt }: Awaited<ReturnType<AcpAdapter['preparePrompt']>>,
  ) {
    const recovery = this.restartRecovery
    await this.recordRestart(host, run, run.session?.id)
    run.signal.throwIfAborted()
    const ids = inputs.flatMap(input => input.id && input.source?.kind !== 'acp-recovery' ? [input.id] : [])
    if (host && recovery) {
      // Persist before transport: a crash up to the ACP response leaves delivery unknown.
      await recovery.delivery(host.agent.id, host.turn, ids, 'unknown')
      if (run.signal.aborted) await recovery.delivery(host.agent.id, host.turn, ids, 'pending')
    }
    if (host) {
      const { provider, model } = run
      run.observeRequestUsage ??= observeLiveRequestUsage(this.ctx, host.agent.session, { provider, model },
        () => !run.signal.aborted && this.matchesActiveRoute(host, run))
      run.observeRequestUsage([])
    }
    run.prompt(request, inputs, prompt, permission => this.approve(host, permission, run.signal), async () => {
      if (host && recovery) await recovery.delivery(host.agent.id, host.turn, ids, 'confirmed')
    })
  }

  private logContinuationFallback(run: ActiveTurn, remoteSessionId: string, reason: string): void {
    this.ctx.logger.warn('dsh-acp: ACP 会话续接回退到新建流程', {
      sessionId: run.binding?.dshSessionId, provider: run.provider, remoteSessionId, reason,
    })
  }

  private async openSession(
    route: Route, host: HostStep | undefined, run: ActiveTurn, request: GenerateOptions,
    cwd: string, previous?: { id: string; model?: string; effort?: string }, existing?: BackendSession,
  ) {
    const session = existing ?? await route.backend.open({
      cwd, collectRequestUsage: host !== undefined, mcpServers: run.bridge ? [run.bridge.serverSpec] : [],
      permissions: this.permissions(host?.agent
        ?? (request.sessionId ? this.ctx.agents.get(request.sessionId) : undefined)),
      ...(previous && {
        previousSessionId: previous.id, previousModel: previous.model, previousEffort: previous.effort,
        onResumeFallback: (reason: string) => this.logContinuationFallback(run, previous.id, reason),
      }),
    }, run.signal)
    if (!existing && run.signal.aborted) await session.close()
    run.signal.throwIfAborted()
    run.session = session
    if (host && this.childSessionStore) {
      const owner = { provider: request.provider, backend: route.backend.fingerprint, parentId: session.id, cwd }
      session.observeChildSessions?.(this.childSessionStore.track(host.agent.id, owner))
    }
    await this.configureSession(session, host?.agent.id, request, run.signal)
    if (host && this.updateCommands) {
      await session.observeCommands(commands => {
        if (!run.signal.aborted && run.session === session && this.matchesActiveRoute(host, run)) {
          this.updateCommands?.(host.agent, run, commands)
        }
      }, run.signal)
    }
    return session
  }

  private async prepareFreshPrompt(
    host: HostStep | undefined, run: ActiveTurn, session: BackendSession, request: GenerateOptions,
    currentInputIds: ReadonlySet<string>, deliveredInputIds: ReadonlySet<string> | undefined,
    capacity: number | undefined, hasHistory: boolean,
  ) {
    const prepared = await this.preparePrompt(host, run, session, request, {
      kind: hasHistory ? 'handoff' : 'initial', after: 0, currentInputIds, deliveredInputIds,
    }, capacity)
    if (capacity !== undefined && estimatedInputTokens(prepared.prompt) > capacity) {
      throw new LlmError('ACP 当前输入超过目标模型的上下文预算', 'CONTEXT_WINDOW_EXCEEDED')
    }
    return prepared
  }

  private async preparePrompt(
    host: HostStep | undefined, run: ActiveTurn, session: BackendSession, request: GenerateOptions,
    policy: Continuation, capacity: number | undefined,
  ) {
    const originals = host?.recoveredInputs
    if (host && originals?.size) {
      const messages = request.messages.map(message => message.id ? originals.get(message.id) ?? message : message)
      const present = new Set(messages.map(message => message.id))
      const omitted = [...originals.values()].filter(message => !present.has(message.id))
      const index = messages.findIndex(message => message.id && host.currentInputs.has(message.id))
      const after = index < 0 ? messages.length : index
      request = { ...request, messages: [...messages.slice(0, after), ...omitted, ...messages.slice(after)] }
    }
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
    if (restart && inputs.some(input => input.id === restart.wakeId)) {
      restartInputIds = unknownRestartInputs(restart)
      for (const id of host.restartConfirmedIds ?? []) restartInputIds.delete(id)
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
    const prompt = await buildContinuationPrompt(request, {
      ...policy, ...context, injectDshPrompt: this.injectDshPrompt, restartInputIds, fits,
    }, session.image, this.readImage, run.signal, inputs)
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

  private async *streamOutput(blocks: TextBlocks, update: SessionUpdate): AsyncIterable<StreamChunk> {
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
  }

  override async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    const signal = request.signal ?? new AbortController().signal
    const host = this.hostStep(request)
    const id = host?.agent.id
    let run: ActiveTurn | undefined
    let paused = false
    let resumedReceipt: ActiveTurn['receipt']
    let settledUsage: TokenUsage | undefined
    let settledModel: string | undefined
    let stepResponseModel: string | undefined
    let emittedUsage: TokenUsage | undefined
    let logUsage: Awaited<ReturnType<typeof openRequestUsageLog>> | undefined
    const pendingUsage = () => run?.promptRequests.missedBridge ? undefined
      : run?.promptRequests.pending(run.promptUsage?.requests, logUsage)
    const blocks = new TextBlocks()
    const takeUsage = (promptUsage?: TokenUsage, responseModel?: string) => {
      stepResponseModel = !promptUsage ? settledModel
        : !settledUsage || settledModel === responseModel ? responseModel : undefined
      // A withdrawn sample must replace the last snapshot even when the step now has no usage.
      const usage = promptUsage ? combinePromptUsage(settledUsage, promptUsage)
        : settledUsage ?? (emittedUsage && { inputTokens: 0, outputTokens: 0, totalTokens: 0 })
      if (!usage || isDeepStrictEqual(usage, emittedUsage)) return
      emittedUsage = usage
      return { type: 'usage' as const, usage }
    }
    try {
      signal.throwIfAborted()
      this.validateControls(request)
      const previousTurn = this.router.get(id)
      run = this.runningTurn(id, host?.turn, request)
      if (previousTurn && previousTurn !== run) await this.router.release(id, previousTurn)
      // DSH can resume a tool step after its provider has been replaced or removed.
      const route = (run && this.turnRoutes.get(run)) ?? this.route(request.provider)
      if (host?.step !== undefined) {
        logUsage = await openRequestUsageLog(this.ctx, host.agent.session, request, host.turn, host.step)
        // DSH resolves a new request context on every step. The ACP session can
        // retain a more specific window, especially for its workspace default.
        if (run && this.matchesActiveRoute(host, run)) {
          const size = run.session?.contextUsage()?.size ?? run.session?.contextWindow()
          if (size !== undefined) this.publishContextWindow(route, run, size, host.agent.session)
        }
      }
      const accounted = new Set<string>()
      const flushRequestUsage = () => {
        if (paused) return
        for (const { request, usage } of pendingUsage()?.requests ?? []) {
          logUsage?.(request, usage, 'prompt', request.granularity)
        }
      }
      const settleStepUsage = (usage?: TokenUsage, responseModel?: string) => {
        if (!usage) return
        settledModel = !settledUsage || responseModel === settledModel ? responseModel : undefined
        settledUsage = combinePromptUsage(settledUsage, usage)
      }
      const accountCompaction = (response: BackendPromptResponse) => {
        if (response.requestId && (accounted.has(response.requestId) || logUsage?.recorded(response.requestId))) return
        const usage = turnUsage(response.usage)
        if (!usage) return
        if (response.requestId) accounted.add(response.requestId)
        const requests = reconciledRequests(response, usage)
        if (requests) {
          for (const { request, usage } of requests) logUsage?.(request, usage, 'compaction', request.granularity)
        } else {
          logUsage?.(response, usage, 'compaction')
        }
        settleStepUsage(usage, response.responseModel)
      }
      if (!run) {
        const cwd = host?.agent.session.header.cwd ?? route.config.cwd ?? process.cwd()
        const binding = id ? { dshSessionId: id, cwd, backend: route.backend.fingerprint } : undefined
        run = new ActiveTurn(request.provider, request.model, request.reasoningEffort, host?.turn, signal, this.config.turnTimeoutMs, binding)
        this.router.set(id, run)
        run.flushRequestUsage = flushRequestUsage
        this.turnRoutes.set(run, route)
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
        const wantsBridge = Boolean(host && tools.length)
        const active = run
        const dispatch = (name: string, args: Record<string, unknown>) => active.dispatch(name, args)
        let cached
        if (id !== undefined) {
          const options = this.optionStore?.read(id, request)
          active.connectionKey = JSON.stringify([
            request.provider, request.model, request.reasoningEffort, route.backend.fingerprint, cwd,
            permissions, options && [...options], wantsBridge,
          ])
          cached = await this.router.take(id, active, previous?.id)
        }
        active.signal.throwIfAborted()
        if (cached) {
          active.bridge?.update(tools)
          active.bridge?.setDispatch(dispatch)
        } else if (wantsBridge) {
          const bridge = await ToolBridge.open(tools, dispatch)
          if (active.signal.aborted) {
            await bridge.close()
            active.signal.throwIfAborted()
          }
          active.bridge = bridge
        }
        if (host) {
          active.toolActivity = await openToolActivityLog(this.ctx, host.agent.session, host.turn,
            active.bridge?.serverSpec.name, route.backend.toolCompatibility)
        }
        active.signal.throwIfAborted()

        // Carry command receipts across ACP sessions opened during the same DSH turn.
        for (const id of host?.confirmedCommandIds ?? []) active.deliveredInputs.add(id)
        let session = await this.openSession(route, host, active, request, cwd,
          previous && { id: previous.id, model: previousModel, effort: previousEffort }, cached?.session)
        let resumed = cached !== undefined || session.resumed
        const configuredWindow = host?.agent.session.requestContext()?.contextWindow
          ?? route.observedWindows.get(request.model)?.size ?? route.backend.cachedContextWindow(request.model)
          ?? route.config.contextWindows[request.model]
        const recoveryInputs = restart && new Set([...restart.inputIds, ...(host.recoveredInputs?.keys() ?? []), ...host.turnInputs])
        const restartExcluded = restart && new Set([...unknownRestartInputs(restart), ...(host.restartConfirmedIds ?? [])])
        const pending = {
          kind: 'resume' as const, after: previous?.after ?? 0,
          currentInputIds: host?.currentInputs ?? new Set<string>(), inputIds: recoveryInputs ?? host?.resumeInputIds,
          deliveredInputIds: host && new Set([...active.deliveredInputs, ...host.rejectedInputs, ...(restartExcluded ?? [])]),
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
          if (!prepared.explicitCompact && !await this.compactIfNeeded(route, host, active, sample?.size ?? configuredWindow,
            sample?.used ?? 0, estimatedInputTokens(prepared.prompt), accountCompaction)) {
            this.logContinuationFallback(run, session.id, '原生压缩无法为本轮输入腾出足够的上下文容量')
            await session.close()
            session = await this.openSession(route, host, active, request, cwd)
            resumed = false
            active.previousUsage = undefined
            active.compacted = false
            active.updates.length = 0
          }
        }
        for (const id of host?.restartConfirmedIds ?? []) {
          active.deliveredInputs.add(id)
          if (host?.recoveredInputs?.get(id)?.source?.kind === 'acp-command') active.confirmedCommandIds.add(id)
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
          prepared = await this.prepareFreshPrompt(host, active, session, request,
            currentInputIds, pending.deliveredInputIds, capacity, hasHistory)
        }
        if (!prepared?.prompt.length) throw new LlmError('ACP 请求没有尚未送达的输入', 'INVALID_REQUEST')
        if (host) active.observeUsage = await this.observeUsage(route, host, active, session, !resumed, cached?.session === session)
        const compactedUsage = takeUsage()
        if (compactedUsage) yield compactedUsage
        await this.sendPrompt(host, active, request, prepared)
      } else if (run.receipt) {
        resumedReceipt = run.receipt
        const { id } = resumedReceipt
        if (!request.messages.some(message => message.id === id && message.source?.kind === 'acp-tool-results')) {
          throw new Error('DSH 未接收本次 ACP 工具结果回执')
        }
        run.receipt = undefined
        run.bridge?.update(request.tools ?? [])
        run.flushRequestUsage = flushRequestUsage
      } else {
        const pending = run.waiting
        if (!pending) throw new Error('ACP 回合尚未交付原生工具续步')
        const result = request.messages.findLast(message => message.role === 'tool' && message.source.callId === pending.id)
        if (result?.role !== 'tool') throw new Error(`DSH 工具 ${pending.name} 缺少已提交结果`)
        run.bridge?.update(request.tools ?? [])
        run.flushRequestUsage = flushRequestUsage
        pending.resolve(await this.toolResult(result, run))
        run.waiting = undefined
        run.interruptIfReady()
      }

      for (;;) {
        const resumed = resumedReceipt !== undefined
        const event = resumedReceipt?.event ?? await run.next()
        resumedReceipt = undefined
        run.signal.throwIfAborted()
        if (event.type === 'error') throw event.error
        if (event.type === 'update') {
          const update = event.update
          if (persistentUpdates(update)) run.updates.push(update)
          yield* this.streamOutput(blocks, update)
          continue
        }

        const active = run
        const ledger = active.promptRequests
        const atBridge = (call: Extract<typeof event, { type: 'tool' }>['call']) => {
          const activityId = active.bridgeActivity(call, route.backend.toolCompatibility)
          return { ...ledger.atBridge(active.promptUsage?.requests ?? [], activityId, logUsage), activityId }
        }
        if (event.type === 'tool' && !resumed) {
          await active.session?.sampleRequestUsage?.(() => {
            const { handled, request, pending } = atBridge(event.call)
            // The MCP handoff and its ACP tool activity arrive on separate streams.
            return handled || (pending !== undefined && request !== undefined)
          })
          active.signal.throwIfAborted()
        }
        const bridge = event.type === 'tool' ? atBridge(event.call) : undefined
        const settlement = event.type === 'done' ? ledger.settle(event.response, active.promptUsage, logUsage) : undefined
        const pending = bridge ? bridge.pending : settlement ? settlement.requests : pendingUsage()
        const step = !ledger.missedBridge && (event.type !== 'done' || event.response.stopReason === 'end_turn')
          ? requestStep(pending, event.type === 'request-usage') : undefined
        if (step && host?.step !== undefined && this.matchesActiveRoute(host, active)) {
          yield* blocks.end()
          const usage = takeUsage(step.entry.usage, step.entry.request.responseModel)
          if (usage) yield usage
          active.signal.throwIfAborted()
          injectToolReceipt(host.agent, active, step, event)
          ledger.commit([step.entry], logUsage)
          paused = true
          yield {
            type: 'finish', reason: { kind: 'stop' },
            ...(stepResponseModel && { replayState: { response: { responseModel: stepResponseModel } } }),
          }
          return
        }
        if (event.type === 'request-usage') {
          const usage = takeUsage(pending?.total, pending?.responseModel)
          if (usage) yield usage
          if (resumed) active.interruptIfReady()
          continue
        }
        if (event.type === 'tool' && bridge) {
          const { call } = event
          const { activityId } = bridge
          active.useBridgeActivity(activityId)
          if (!pending && !bridge.handled) ledger.missedBridge = true
          if (pending) ledger.commit(pending.requests, logUsage)
          const usage = takeUsage(pending?.total, pending?.responseModel)
          if (usage) yield usage
          active.waiting = call
          active.toolActivity?.nativeCall(call.name, call.args)
          yield* blocks.block({
            type: 'tool-call', id: ToolCallId(call.id), name: call.name,
            arguments: JSON.stringify(call.args),
          })
          paused = true
          yield {
            type: 'finish', reason: { kind: 'tool-calls' },
            ...(stepResponseModel && { replayState: { response: { responseModel: stepResponseModel } } }),
          }
          return
        }

        if (event.type !== 'done' || !settlement) throw new Error('ACP 请求缺少结算数据')
        for (const update of event.output) yield* this.streamOutput(blocks, update)
        run.toolActivity?.finishPrompt()
        if (settlement.requests) {
          ledger.commit(settlement.requests.requests, logUsage)
          settleStepUsage(settlement.requests.total, event.response.responseModel ?? settlement.requests.responseModel)
        } else if (settlement.usage) {
          logUsage?.(event.response, settlement.usage, 'prompt')
          settleStepUsage(settlement.usage, event.response.responseModel)
        }
        run.promptUsage = undefined
        if (host && run.submitted) await this.checkpoint(host, run)
        yield* blocks.end()
        const promptUsage = takeUsage()
        if (promptUsage) yield promptUsage
        // Keep the original ACP prompt alive while a native tool is returning.
        // Once it completes, deliver messages that DSH admitted during the pause.
        const canContinue = event.response.stopReason === 'end_turn' || event.steered
        if (canContinue && host && run.session) {
          const active = run
          const session = run.session
          const sample = session.contextUsage() ?? (!run.compacted ? run.previousUsage : undefined)
          const capacity = sample?.size ?? session.contextWindow() ?? host.agent.session.requestContext()?.contextWindow
            ?? route.config.contextWindows[request.model]
          const delivered = new Set([...run.deliveredInputs, ...host.rejectedInputs])
          const currentInputIds = new Set([...host.turnInputs, ...run.remainingInputIds])
          let prepared = await this.preparePrompt(host, run, session, request, {
            kind: 'resume', after: 0, currentInputIds, deliveredInputIds: delivered,
            inputIds: run.remainingInputIds,
          }, capacity)
          if (prepared.prompt.length) {
            if (!prepared.explicitCompact && !await this.compactIfNeeded(
              route, host, run, capacity, sample?.used ?? 0, estimatedInputTokens(prepared.prompt), accountCompaction,
            )) {
              await session.close()
              const cwd = active.binding?.cwd ?? host.agent.session.header.cwd ?? route.config.cwd ?? process.cwd()
              const fresh = await this.openSession(route, host, active, request, cwd)
              active.submitted = undefined
              active.previousUsage = undefined
              active.compacted = false
              for (let index = active.updates.length - 1; index >= 0; index--) {
                if (active.updates[index].sessionUpdate === 'usage_update') active.updates.splice(index, 1)
              }
              prepared = await this.prepareFreshPrompt(host, active, fresh, request, currentInputIds, delivered,
                fresh.contextWindow() ?? capacity, true)
              active.observeUsage = await this.observeUsage(route, host, active, fresh, true)
            }
            const compactedUsage = takeUsage()
            if (compactedUsage) yield compactedUsage
            await this.sendPrompt(host, active, request, prepared)
            continue
          }
        }
        const trace = traceForReplay({
          kind: 'dsh-acp', version: 1,
          stopReason: event.response.stopReason,
          updates: run.updates,
          ...(run.toolActivity?.complete && { activitiesRecorded: true }),
          ...(event.response.usage != null && { usage: event.response.usage }),
          ...(stepResponseModel && { responseModel: stepResponseModel }),
          ...(run.binding && run.session && run.submitted && {
            binding: {
              ...run.binding, remoteSessionId: run.session.id, prefixKind: 'messages',
              prefix: this.requestPrefix(host, request, request.messages.length),
              ...(run.pendingContext && { pendingContext: run.pendingContext }),
              ...(run.confirmedCommandIds.size > 0 && { confirmedCommandIds: [...run.confirmedCommandIds] }),
            },
          }),
        })
        if (id !== undefined && run.submitted && event.response.stopReason === 'end_turn'
          && this.routes.get(request.provider) === route) this.router.keep(id, run)
        yield { type: 'finish', reason: finishReason(event.response, event.steered), replayState: { response: trace } }
        return
      }
    } catch (error) {
      run?.toolActivity?.finishPrompt()
      signal.throwIfAborted()
      yield* blocks.end()
      const pending = pendingUsage()
      const usage = takeUsage(pending?.total, pending?.responseModel)
      if (usage) yield usage
      const failure = error instanceof LlmError
        ? error.failure
        : new LlmError(error instanceof Error ? error.message : String(error), 'UNKNOWN').failure
      const trace = run?.updates.length
        ? traceForReplay({
          kind: 'dsh-acp', version: 1, updates: run.updates, stopReason: 'error',
          ...(run.toolActivity?.complete && { activitiesRecorded: true }),
          ...(stepResponseModel && { responseModel: stepResponseModel }),
        })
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
