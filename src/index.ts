import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-user-approval'
import type { RequestPermissionRequest, RequestPermissionResponse } from '@agentclientprotocol/sdk'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import {
  LlmAdapter, LlmError, ReasoningEffortId, ToolCallId, fileHandleText, textOnlyImageText,
  type GenerateOptions, type LlmModelInfo, type LlmResolvedModelInfo, type StreamChunk,
  type ToolResultMessage,
} from '@deepseek-ai/dsh-llm'
import { StdioBackend } from './acp.js'
import type { AgentBackend } from './backend.js'
import { readCodexContextWindows } from './codex-catalog.js'
import { Config, type AgentConfig } from './config.js'
import { buildPrompt, latestContextUsage, prefixHash, resumeFrom, toAcpImage, traceOf, type AcpTrace, type ReadImage } from './history.js'
import { contextUsage, finishReason, persistentUpdates, TextBlocks, turnUsage } from './stream.js'
import { ToolBridge } from './tools.js'
import { ActiveTurn, SessionRouter } from './turn.js'
import { AcpOptionsController } from './options-controller.js'
import { optionRemote } from './options-remote.js'
import { openOptionStore, type OptionStore } from './option-store.js'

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
  previousAssistant?: string
}

const cancelled = { outcome: { outcome: 'cancelled' as const } }
const currentInputSources = new Set<string>(['user', 'agent-message', 'subagent-settled'])

class AcpAdapter extends LlmAdapter {
  readonly routes = new Map<string, Route>()
  readonly router = new SessionRouter()
  optionStore?: OptionStore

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

  private publishContextWindow(route: Route, request: GenerateOptions, size: number, host?: HostStep): void {
    if (!host) return
    const { session } = host.agent
    const context = session.requestContext()
    if (context?.provider !== request.provider || context.model !== request.model) return
    this.rememberContextWindow(route, request.model, size, Date.now())
    if (context.contextWindow !== size) session.append('request/context', { ...context, contextWindow: size })
  }

  private hostStep(request: GenerateOptions): HostStep | undefined {
    if (request.purpose || request.sessionId === undefined) return undefined
    const agent = this.ctx.agents.get(request.sessionId)
    if (!agent) return undefined
    const { lastTurn, openTurnStartSeq, lastStepStartSeq } = this.ctx.agents.turnBoundaryOf(agent.session)
    if (openTurnStartSeq === null) return undefined
    const currentInputs = new Set<string>()
    let previousAssistant: string | undefined
    const tail = agent.session.snapshotEvents()
    let previousTurnCompleted = false
    for (let index = tail.length - 1; index >= 0; index--) {
      const event = tail[index]
      if (event.seq >= openTurnStartSeq) {
        if (event.type === 'user/message' && currentInputSources.has(event.data.source.kind)
          && (lastStepStartSeq === null || event.seq >= lastStepStartSeq)) currentInputs.add(event.data.id)
      } else if (event.type === 'turn/end') {
        if (event.data.turn !== lastTurn - 1 || event.data.reason.kind !== 'completed') break
        previousTurnCompleted = true
      } else if (event.type === 'assistant/message' && previousTurnCompleted && event.data.turn === lastTurn - 1) {
        previousAssistant = event.data.message.id
        break
      } else if (event.type === 'turn/start') {
        break
      }
    }
    return { agent, turn: lastTurn, currentInputs, previousAssistant }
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
      if (run?.waiting && host && [...host.currentInputs].some(messageId => !run?.deliveredInputs.has(messageId))) {
        await this.router.release(id, run)
        run = undefined
      }
      if (!run) {
        const cwd = host?.agent.session.header.cwd ?? route.config.cwd ?? process.cwd()
        const options = id === undefined ? undefined : this.optionStore?.read(id, request)
        const binding = id ? { dshSessionId: id, cwd, backend: route.backend.fingerprint } : undefined
        run = new ActiveTurn(request.provider, request.model, request.reasoningEffort, host?.turn, signal, this.config.turnTimeoutMs, binding)
        this.router.set(id, run)
        if (host && route.config.tools && request.tools?.length) {
          const active = run
          const bridge = await ToolBridge.open(request.tools, (name, args) => active.dispatch(name, args))
          if (run.signal.aborted) await bridge.close()
          run.signal.throwIfAborted()
          run.bridge = bridge
        }
        const previous = binding ? resumeFrom(request, binding, host?.previousAssistant) : undefined
        const session = await route.backend.open({
          cwd,
          mcpServers: run.bridge ? [run.bridge.serverSpec] : [],
          previousSessionId: previous?.id,
        }, run.signal)
        if (run.signal.aborted) await session.close()
        run.signal.throwIfAborted()
        run.session = session
        await run.session.select(request.model, request.reasoningEffort, run.signal)
        if (options?.size) await run.session.applyOptions(options, run.signal)
        const initialWindow = session.contextWindow()
        if (initialWindow !== undefined) this.publishContextWindow(route, request, initialWindow, host)
        const prompt = await buildPrompt(request, run.session.resumed ? previous?.after ?? 0 : 0,
          host?.currentInputs ?? new Set(), run.session.image, this.readImage, run.signal, run.bridge !== undefined)
        for (const message of request.messages) if (message.id) run.deliveredInputs.add(message.id)
        const active = run
        run.prompt(prompt, permission => this.approve(host, permission, active.signal))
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
          const context = contextUsage(update)
          if (context) this.publishContextWindow(route, request, context.size, host)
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

        yield* blocks.end()
        const usage = turnUsage(event.response.usage)
        if (usage) yield { type: 'usage', usage }
        const trace: AcpTrace = {
          kind: 'dsh-acp', version: 1,
          stopReason: event.response.stopReason,
          updates: run.updates,
          ...(event.response.usage != null && { usage: event.response.usage }),
          ...(event.response._meta != null && { responseMeta: event.response._meta }),
          ...(run.binding && run.session && {
            binding: { ...run.binding, remoteSessionId: run.session.id, prefix: prefixHash(request) },
          }),
        }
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
  ctx.llm.registerAdapter([...adapter.routes.keys()], adapter)
  ctx.on('agent/created', ({ agent, source }) => {
    if (source !== 'startup') adapter.restoreContextWindows(agent)
    return undefined
  })
  ctx.inject(['storageDomain', 'typert', 'sessionController'], async scope => {
    const store = await openOptionStore(scope)
    scope.effect(() => {
      adapter.optionStore = store
      return () => { adapter.optionStore = undefined }
    }, 'dsh-acp: route option selections')
    scope.typert.remotes.register(optionRemote)
    scope.plugin(AcpOptionsController, {
      store,
      async inspect(selection, cwd, signal) {
        const route = adapter.routes.get(selection.provider)
        return route && (await route.backend.inspect(selection.model, signal, cwd)).options
      },
    })
  })
  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/end') void adapter.router.stop(session.id, event.data.turn)
  })
  ctx.on('session/disposed', session => {
    void adapter.router.stop(session.id)
  })
  ctx.effect(() => () => adapter.router.dispose(), 'dsh-acp: release active turns')
}
