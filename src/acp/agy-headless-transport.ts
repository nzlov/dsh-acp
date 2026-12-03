import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface } from 'node:readline'
import { z } from 'zod'
import { spawnCommand } from './command-launch.js'

const closeGraceMs = 250
const nonempty = z.string().min(1)
const tokenCount = z.number().int().nonnegative()
const duration = z.number().nonnegative()

const usage = z.looseObject({
  input_tokens: tokenCount.optional(),
  output_tokens: tokenCount.optional(),
  thinking_tokens: tokenCount.optional(),
  cache_read_tokens: tokenCount.optional(),
  total_tokens: tokenCount.optional(),
})

const stepUpdate = z.looseObject({
  conversation_id: nonempty.optional(),
  step_index: tokenCount,
  state: nonempty,
  step_type: nonempty,
  text_delta: z.string().optional(),
  duration_seconds: duration.optional(),
  usage: z.unknown().optional(),
  tool_name: nonempty.optional(),
  tool_info: z.looseObject({
    name: nonempty.optional(),
    parameters: z.unknown().optional(),
    output: z.unknown().optional(),
    error: z.looseObject({ type: z.string(), message: z.string() }).optional(),
  }).optional(),
  subagent_info: z.unknown().optional(),
})

const result = z.looseObject({
  status: nonempty,
  conversation_id: z.string().optional(),
  response: z.string().optional(),
  error: z.string().optional(),
  duration_seconds: duration.optional(),
  num_turns: tokenCount.optional(),
  usage: usage.optional(),
  finished_reason: z.string().optional(),
  structured_output: z.unknown().optional(),
  json_schema: z.unknown().optional(),
})

export type AgyHeadlessUsage = z.infer<typeof usage>
export type AgyHeadlessStepUpdate = z.infer<typeof stepUpdate>
export interface AgyHeadlessEvent {
  event: 'step_update'
  step_update: AgyHeadlessStepUpdate
}
export type AgyHeadlessResult = z.infer<typeof result>

interface Pending<T> {
  resolve(value: T): void
  reject(reason: unknown): void
}

interface Turn extends Pending<AgyHeadlessResult> {
  onEvent(event: AgyHeadlessEvent): void
}

export class AgyHeadlessTransport {
  private conversationId = ''
  private readonly ready: Promise<void>
  private startup?: Pending<void>
  private turn?: Turn
  private readonly exited: Promise<void>
  private closing?: Promise<void>
  private failure: unknown

  private constructor(private readonly child: ChildProcessWithoutNullStreams) {
    this.ready = new Promise((resolve, reject) => {
      this.startup = { resolve, reject }
    })
    this.exited = new Promise(resolve => {
      let exitTimer: NodeJS.Timeout | undefined
      const exitError = (code: number | null, signal: NodeJS.Signals | null) =>
        new Error(`AGY Headless exited (${signal ?? code ?? 'unknown'})`)
      child.once('exit', (code, signal) => {
        // Let buffered frames arrive, even if another process inherited the pipes.
        exitTimer = setTimeout(() => { void this.stop(exitError(code, signal)) }, closeGraceMs)
      })
      child.once('close', (code, signal) => {
        clearTimeout(exitTimer)
        resolve()
        void this.stop(exitError(code, signal))
      })
    })

    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    lines.on('line', line => this.receive(line))
    child.stdout.once('close', () => lines.close())
    lines.on('error', error => { void this.stop(error) })
    lines.once('close', () => {
      const status = child.signalCode ?? child.exitCode
      const detail = status === null ? '' : ` (exit: ${status})`
      void this.stop(new Error(`AGY Headless stdout reached EOF${detail}`))
    })
    child.on('error', error => { void this.stop(error) })
    child.stdin.on('error', error => { void this.stop(error) })
    child.stderr.on('error', error => { void this.stop(error) })
    child.stderr.resume()
  }

  static async open(
    command: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal,
  ): Promise<AgyHeadlessTransport> {
    signal.throwIfAborted()
    const child = spawnCommand(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    const transport = new AgyHeadlessTransport(child)
    const abort = () => { void transport.stop(signal.reason) }
    signal.addEventListener('abort', abort, { once: true })
    try {
      await transport.ready
      signal.throwIfAborted()
      if (!transport.alive) throw transport.failure ?? new Error('AGY Headless exited during startup')
      return transport
    } catch (error) {
      await transport.stop(error)
      throw error
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }

  get id(): string { return this.conversationId }

  get alive(): boolean {
    return !this.closing && this.child.exitCode === null && this.child.signalCode === null
  }

  async prompt(
    text: string, onEvent: (event: AgyHeadlessEvent) => void, signal: AbortSignal,
  ): Promise<AgyHeadlessResult> {
    signal.throwIfAborted()
    if (!this.alive) throw this.failure ?? new Error('AGY Headless is closed')
    if (this.turn) throw new Error('An AGY Headless prompt is already in progress')

    const frame = JSON.stringify({ event: 'user', message: { content: text } }) + '\n'
    let pending: Turn | undefined
    const abort = () => {
      if (pending && this.turn === pending) void this.stop(signal.reason)
    }
    signal.addEventListener('abort', abort, { once: true })
    try {
      return await new Promise<AgyHeadlessResult>((resolve, reject) => {
        pending = { resolve, reject, onEvent }
        this.turn = pending
        this.child.stdin.write(frame, error => {
          if (error) void this.stop(error)
        })
      })
    } catch (error) {
      await this.stop(error)
      throw error
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }

  async close(): Promise<void> {
    await this.stop(new Error('AGY Headless is closed'), !this.turn)
  }

  private receive(line: string): void {
    if (this.closing || !line.trim()) return
    try {
      let frame: unknown
      try {
        frame = JSON.parse(line)
      } catch {
        throw new Error('Invalid AGY Headless JSON frame')
      }
      if (typeof frame !== 'object' || frame === null || !('event' in frame)) return

      if (frame.event === 'init' && this.startup) {
        const id = 'conversation_id' in frame && frame.conversation_id
        if (typeof id !== 'string' || !id.trim()) throw new Error('AGY Headless init has no conversation_id')
        this.conversationId = id
        const startup = this.startup
        this.startup = undefined
        startup.resolve()
      } else if (frame.event === 'step_update' && this.turn) {
        const step = stepUpdate.safeParse('step_update' in frame && frame.step_update)
        if (!step.success) throw new Error('Invalid AGY Headless step_update frame')
        if (step.data.conversation_id && step.data.conversation_id !== this.id) return
        this.turn.onEvent({ event: 'step_update', step_update: step.data })
      } else if (frame.event === 'result') {
        const finished = result.safeParse('result' in frame && frame.result)
        if (!finished.success) throw new Error('Invalid AGY Headless result frame')
        this.finishTurn(finished.data)
      }
    } catch (error) {
      void this.stop(error)
    }
  }

  private finishTurn(finished: AgyHeadlessResult): void {
    if (this.id && finished.conversation_id && finished.conversation_id !== this.id) return
    if (finished.status === 'ERROR') throw new Error(finished.error || 'AGY Headless returned ERROR')
    if (this.startup) throw new Error('AGY Headless emitted result before init')
    const turn = this.turn
    this.turn = undefined
    turn?.resolve(finished)
  }

  private stop(reason: unknown, graceful = false): Promise<void> {
    if (this.closing) return this.closing
    this.failure = reason
    const terminate = (signal: NodeJS.Signals) => {
      if (this.child.pid && this.child.exitCode === null && this.child.signalCode === null) this.child.kill(signal)
    }
    const destroyOutput = () => {
      this.child.stdout.destroy()
      this.child.stderr.destroy()
    }
    const termTimer = graceful ? setTimeout(() => terminate('SIGTERM'), closeGraceMs) : undefined
    const killTimer = setTimeout(() => {
      terminate('SIGKILL')
      destroyOutput()
    }, graceful ? 2 * closeGraceMs : closeGraceMs)
    this.closing = this.exited.finally(() => {
      clearTimeout(termTimer)
      clearTimeout(killTimer)
    })

    const startup = this.startup
    const turn = this.turn
    this.startup = undefined
    this.turn = undefined
    if (graceful) {
      this.child.stdin.end()
    } else {
      terminate('SIGTERM')
      this.child.stdin.destroy()
      destroyOutput()
    }
    startup?.reject(reason)
    turn?.reject(reason)
    return this.closing
  }
}
