import { randomUUID } from 'node:crypto'
import type { ContentBlock, SessionUpdate } from '@agentclientprotocol/sdk'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { BackendPromptResponse, BackendSession, TurnCallbacks } from '../acp/backend.js'
import type { Binding } from './history.js'
import type { GenerateOptions, RequestMessage, UserMessage } from '@deepseek-ai/dsh-llm'
import type { ToolBridge } from '../tools/mcp-bridge.js'
import type { BackendToolActivity, BackendToolCompatibility, ToolActivityObserver } from '../tools/tool-activity.js'
import { PromptRequestUsage } from '../usage/request-usage.js'
import { completedRequestUsage } from '../usage/tokens.js'

export interface PendingTool {
  id: string
  name: string
  args: Record<string, unknown>
  resolve(result: CallToolResult): void
}

export type TurnEvent =
  | { type: 'update'; update: SessionUpdate }
  | { type: 'tool'; call: PendingTool }
  | { type: 'request-usage' }
  | { type: 'done'; response: BackendPromptResponse; output: SessionUpdate[]; steered: boolean }
  | { type: 'error'; error: unknown }

class Mailbox {
  private readonly queued: TurnEvent[] = []
  private reader?: (event: TurnEvent) => void

  send(event: TurnEvent): void {
    if (!this.reader) {
      this.queued.push(event)
      return
    }
    const deliver = this.reader
    this.reader = undefined
    deliver(event)
  }

  receive(): Promise<TurnEvent> {
    const event = this.queued.shift()
    if (event) return Promise.resolve(event)
    return new Promise(resolve => { this.reader = resolve })
  }
}

export class ActiveTurn {
  readonly signal: AbortSignal
  readonly updates: SessionUpdate[] = []
  readonly deliveredInputs = new Set<string>()
  readonly confirmedCommandIds = new Set<string>()
  remainingInputIds = new Set<string>()
  pendingContext?: Binding['pendingContext']
  connectionKey?: string
  reuseInvalidated = false
  readonly binding?: Omit<Binding, 'prefix' | 'remoteSessionId'>
  submitted?: GenerateOptions
  compacted = false
  previousUsage?: ReturnType<BackendSession['contextUsage']>
  session?: BackendSession
  bridge?: ToolBridge
  toolActivity?: ToolActivityObserver & { readonly complete: boolean }
  observeUsage?: (contextReset?: boolean) => void
  observeRequestUsage?: TurnCallbacks['requestUsage']
  promptUsage?: ReturnType<typeof completedRequestUsage>
  promptRequests = new PromptRequestUsage()
  private readonly bridgeActivities = new Map<string, BackendToolActivity>()
  private readonly usedBridgeActivities = new Set<string>()
  flushRequestUsage?: () => void
  waiting?: PendingTool
  receipt?: {
    id: UserMessage['id']
    event: Extract<TurnEvent, { type: 'request-usage' | 'tool' | 'done' }>
    remove(): void
  }
  private closing?: Promise<void>
  private readonly abort = new AbortController()
  private readonly events = new Mailbox()
  private usageQueued = false
  private readonly pending = new Set<PendingTool>()
  private currentPrompt?: {
    controller: AbortController
    inputIds: Set<string>
    steerIds: Set<string>
  }
  private readonly earlySteers = new Set<string>()

  constructor(
    readonly provider: string,
    readonly model: string,
    readonly effort: string | undefined,
    readonly number: number | undefined,
    signal: AbortSignal,
    timeoutMs: number | undefined,
    binding?: Omit<Binding, 'prefix' | 'remoteSessionId'>,
  ) {
    this.binding = binding
    this.signal = AbortSignal.any([
      signal, this.abort.signal, ...(timeoutMs === undefined ? [] : [AbortSignal.timeout(timeoutMs)]),
    ])
    this.signal.addEventListener('abort', () => {
      // DSH can cancel while a native tool owns the turn and no stream is waiting.
      this.flushRequestUsage?.()
      this.events.send({ type: 'error', error: this.signal.reason })
    }, { once: true })
  }

  dispatch(name: string, args: Record<string, unknown>): Promise<CallToolResult> {
    this.signal.throwIfAborted()
    return new Promise(resolve => {
      const call: PendingTool = {
        id: randomUUID(),
        name,
        args,
        resolve: result => {
          if (this.pending.delete(call)) resolve(result)
        },
      }
      this.pending.add(call)
      this.events.send({ type: 'tool', call })
    })
  }

  steer(id: string): void {
    const prompt = this.currentPrompt
    if (this.signal.aborted || this.deliveredInputs.has(id) || prompt?.inputIds.has(id)) return
    if (!prompt) {
      this.earlySteers.add(id)
      return
    }
    if (prompt.steerIds.has(id)) return
    prompt.steerIds.add(id)
    this.interruptIfReady()
  }

  interruptIfReady(): void {
    const prompt = this.currentPrompt
    // pending also covers calls in the mailbox before stream() exposes them to DSH.
    if (!prompt || prompt.controller.signal.aborted || !prompt.steerIds.size
      || this.signal.aborted || this.waiting || this.receipt || this.pending.size) return
    prompt.controller.abort()
  }

  prompt(
    request: GenerateOptions, messages: readonly RequestMessage[], input: ContentBlock[],
    approve: TurnCallbacks['approve'], confirm: () => Promise<void>,
  ): void {
    this.signal.throwIfAborted()
    if (!this.session) throw new Error('ACP 会话未建立')
    const prompt: NonNullable<ActiveTurn['currentPrompt']> = {
      controller: new AbortController(),
      inputIds: new Set(messages.flatMap(message => message.id ? [message.id] : [])),
      steerIds: new Set(),
    }
    this.currentPrompt = prompt
    this.promptUsage = undefined
    this.promptRequests = new PromptRequestUsage()
    this.bridgeActivities.clear()
    this.usedBridgeActivities.clear()
    // A fast reply can overtake the trace sample that establishes its step.
    // Wait at most one sampling interval, and never delay usage or tool updates.
    let afterTool = false
    let output: SessionUpdate[] = []
    let timer: ReturnType<typeof setTimeout> | undefined
    const flush = () => {
      clearTimeout(timer)
      timer = undefined
      for (const update of output) this.events.send({ type: 'update', update })
      output = []
      afterTool = false
    }
    void this.session.prompt(input, {
      approve,
      requestUsage: this.observeRequestUsage && (requests => {
        if (this.signal.aborted) return
        this.promptUsage = completedRequestUsage(requests)
        if (!this.usageQueued) {
          this.usageQueued = true
          this.events.send({ type: 'request-usage' })
        }
        this.observeRequestUsage?.(requests)
        if (output.length) flush()
      }),
      toolActivity: activity => {
        if (this.signal.aborted) return
        if (this.bridge) this.bridgeActivities.set(activity.id, { ...this.bridgeActivities.get(activity.id), ...activity })
        if (this.session?.sampleRequestUsage) {
          flush()
          afterTool = activity.status === 'completed' || activity.status === 'failed'
        }
        this.toolActivity?.update(activity)
      },
      update: update => {
        if (this.signal.aborted) return
        // The ACP prompt can report usage while the DSH stream is paused for a native tool.
        try {
          if (update.sessionUpdate === 'usage_update') this.observeUsage?.()
          if (afterTool && (update.sessionUpdate === 'agent_message_chunk' || update.sessionUpdate === 'agent_thought_chunk')) {
            output.push(update)
            timer ??= setTimeout(flush, 1_000)
          } else {
            this.events.send({ type: 'update', update })
          }
        } catch (error) {
          this.events.send({ type: 'error', error })
        }
      },
    }, this.signal, prompt.controller.signal).then(async response => {
      this.currentPrompt = undefined
      this.signal.throwIfAborted()
      const steered = prompt.controller.signal.aborted && response.stopReason === 'cancelled'
      if (response.stopReason !== 'cancelled' || steered) {
        this.submitted = request
        for (const message of messages) {
          if (!message.id) continue
          this.deliveredInputs.add(message.id)
          if (message.source?.kind === 'acp-command') this.confirmedCommandIds.add(message.id)
        }
        await confirm()
      }
      clearTimeout(timer)
      this.events.send({ type: 'done', response, output, steered })
    }).catch(error => {
      this.currentPrompt = undefined
      flush()
      this.events.send({ type: 'error', error })
    })
    for (const id of this.earlySteers) this.steer(id)
    this.earlySteers.clear()
  }

  bridgeActivity(
    call: PendingTool, compatibility: BackendToolCompatibility,
  ): string | undefined {
    const server = this.bridge?.serverSpec.name
    if (!server) return
    const matches = [...this.bridgeActivities.values()].filter(activity => !this.usedBridgeActivities.has(activity.id)
      && compatibility.matchesMcpToolCall(activity, server, call.name, call.args))
    if (matches.length === 1) return matches[0].id
  }

  useBridgeActivity(id: string | undefined): void {
    if (id !== undefined) this.usedBridgeActivities.add(id)
  }

  async next(): Promise<TurnEvent> {
    this.signal.throwIfAborted()
    const event = await this.events.receive()
    if (event.type === 'request-usage') this.usageQueued = false
    return event
  }

  close(): Promise<void> {
    return this.closing ??= this.release()
  }

  private async release(): Promise<void> {
    this.abort.abort()
    this.receipt?.remove()
    this.receipt = undefined
    this.toolActivity?.finishPrompt()
    for (const call of this.pending) {
      call.resolve({ isError: true, content: [{ type: 'text', text: 'DSH 回合已结束' }] })
    }
    await Promise.allSettled([this.session?.close(), this.bridge?.close()])
  }
}

type IdleConnection = {
  session: BackendSession
  provider: string
  bridge?: ToolBridge
  key: string
  turn: number | undefined
  scope: NonNullable<BackendSession['reuseScope']>
  discard: () => void
  timer?: ReturnType<typeof setTimeout>
}

const idleTimeoutMs = 300_000
const idleConnectionLimit = 8

/** One active ACP prompt per DSH session, including pauses while DSH runs tools. */
export class SessionRouter {
  private readonly active = new Map<string, ActiveTurn>()
  private readonly idle = new Map<string, IdleConnection>()
  private readonly retiring = new Map<string, Promise<void>>()

  async take(id: string, run: ActiveTurn, previousId: string | undefined): Promise<IdleConnection | undefined> {
    let closing = this.retiring.get(id)
    while (closing) {
      await closing
      closing = this.retiring.get(id)
    }
    run.signal.throwIfAborted()
    const cached = this.idle.get(id)
    if (!cached) return undefined
    if (run.reuseInvalidated || cached.key !== run.connectionKey || cached.session.id !== previousId || !cached.session.reuseScope
      || (cached.scope === 'turn' && cached.turn !== run.number)) {
      await this.discardIdle(id)
      return undefined
    }
    this.idle.delete(id)
    cached.session.connectionSignal?.removeEventListener('abort', cached.discard)
    clearTimeout(cached.timer)
    run.session = cached.session
    run.bridge = cached.bridge
    return cached
  }

  keep(id: string, run: ActiveTurn): void {
    const { session, bridge, connectionKey: key, number: turn } = run
    if (!session || key === undefined || run.reuseInvalidated || run.signal.aborted) return
    const scope = session.reuseScope
    if (!scope || (scope === 'turn' && turn === undefined)) return
    void this.discardIdle(id)
    session.clearCommandObserver()
    bridge?.setDispatch(undefined)
    run.session = undefined
    run.bridge = undefined
    const discard = () => { void this.discardIdle(id, turn) }
    session.connectionSignal?.addEventListener('abort', discard, { once: true })
    const timer = scope === 'idle' ? setTimeout(discard, idleTimeoutMs) : undefined
    timer?.unref()
    this.idle.set(id, { session, provider: run.provider, bridge, key, turn, scope, discard, timer })
    if (scope === 'idle') {
      const idle = [...this.idle].filter(([, connection]) => connection.scope === 'idle')
      if (idle.length > idleConnectionLimit) void this.discardIdle(idle[0][0])
    }
  }

  invalidate(id: string): Promise<void> {
    const run = this.active.get(id)
    if (run) run.reuseInvalidated = true
    return this.discardIdle(id)
  }

  async discardIdle(id: string, turn?: number): Promise<void> {
    const cached = this.idle.get(id)
    if (!cached || (turn !== undefined && cached.turn !== turn)) return
    this.idle.delete(id)
    cached.session.connectionSignal?.removeEventListener('abort', cached.discard)
    clearTimeout(cached.timer)
    const closed = Promise.allSettled([cached.session.close(), cached.bridge?.close()]).then(() => {
      if (this.retiring.get(id) === closed) this.retiring.delete(id)
    })
    this.retiring.set(id, closed)
    await closed
  }

  get(sessionId: string | undefined): ActiveTurn | undefined {
    return sessionId === undefined ? undefined : this.active.get(sessionId)
  }

  backendSession(hostId: string, provider: string, sessionId: string): BackendSession | undefined {
    const active = this.active.get(hostId)
    if (active?.provider === provider && active.session?.id === sessionId) return active.session
    const idle = this.idle.get(hostId)
    if (idle?.provider === provider && idle.session.id === sessionId) return idle.session
  }

  set(sessionId: string | undefined, run: ActiveTurn): void {
    if (sessionId === undefined) return
    if (this.active.has(sessionId)) throw new Error('该 DSH 会话已有一轮 ACP 请求')
    this.active.set(sessionId, run)
  }

  async release(sessionId: string | undefined, run: ActiveTurn): Promise<void> {
    await run.close()
    if (sessionId !== undefined && this.active.get(sessionId) === run) this.active.delete(sessionId)
  }

  async endTurn(id: string, turn: number, completed: boolean): Promise<void> {
    const closing = !completed || this.idle.get(id)?.scope === 'turn' ? this.discardIdle(id, turn) : undefined
    await Promise.all([closing, this.stop(id, turn)])
  }

  async stop(sessionId: string, turn?: number): Promise<void> {
    const run = this.active.get(sessionId)
    if (!run || (turn !== undefined && run.number !== turn)) return
    await this.release(sessionId, run)
  }

  async dispose(): Promise<void> {
    await Promise.all([
      ...[...this.active].map(([id, run]) => this.release(id, run)),
      ...this.retiring.values(),
      ...[...this.idle.keys()].map(id => this.discardIdle(id)),
    ])
  }
}
