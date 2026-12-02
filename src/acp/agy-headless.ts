import { isDeepStrictEqual } from 'node:util'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import type { BackendToolActivity, ToolActivityContent } from '../tools/tool-activity.js'
import { combinePromptUsage } from '../usage/tokens.js'
import { createAcpToolActivityNormalizer } from './tool-compat.js'

export interface AgyHeadlessCursor {
  sessionId: string
  stepIndex?: number
  turnCount?: number
  cumulativeUsage?: TokenUsage
}

export interface AgyHeadlessTurnOptions {
  /** The transport's conversation ID after validating init. */
  expectedSessionId?: string
  cursor?: AgyHeadlessCursor
  /** The caller has confirmed that the conversation has no previous turns. */
  freshSession?: boolean
  /** An undefined sample invalidates earlier observations for this prompt. */
  onUsageStep?(step: AgyHeadlessUsageStep | undefined): void
}

type UsageStepType = 'agent_response' | 'checkpoint'

export interface AgyHeadlessUsageStep {
  id: string
  stepIndex: number
  stepType: UsageStepType
  usage: TokenUsage
}

export interface AgyHeadlessTurnResult {
  sessionId?: string
  status: 'success' | 'error' | 'cancelled'
  error?: string
  response?: string
  finishedReason?: string
  cursor?: AgyHeadlessCursor
  turnUsage?: TokenUsage
  usageSteps: readonly AgyHeadlessUsageStep[]
  /** Every reported model step has one unambiguous final usage sample. */
  completeSteps: boolean
  /** True when the completed steps account for the entire verified turn usage. */
  reconciled: boolean
}

export type AgyHeadlessUpdate =
  | { kind: 'init'; sessionId: string }
  | { kind: 'step'; sessionId: string; stepIndex: number; textDelta?: string; thoughtDelta?: string; toolActivity?: BackendToolActivity }
  | { kind: 'result'; result: AgyHeadlessTurnResult }

type Fields = Record<string, unknown>
type StepState = {
  type: string
  terminal?: string
  usage?: TokenUsage
  activity?: BackendToolActivity
}

function record(value: unknown): Fields | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Fields : undefined
}

function string(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

const usageCounters = {
  cacheReadTokens: 'cache_read_tokens',
  cacheWriteTokens: 'cache_write_tokens',
  reasoningTokens: 'thinking_tokens',
} as const

function headlessUsage(value: unknown): TokenUsage | undefined {
  const fields = record(value)
  if (!fields) return
  const inputTokens = count(fields.input_tokens)
  const outputTokens = count(fields.output_tokens)
  if (inputTokens === undefined || outputTokens === undefined) return
  // AGY reports uncached input and output (including thinking). Its total omits cache.
  const subtotal = inputTokens + outputTokens
  if (fields.total_tokens !== undefined && count(fields.total_tokens) !== subtotal) return
  const usage: TokenUsage = { inputTokens, outputTokens }
  for (const key of Object.keys(usageCounters) as (keyof typeof usageCounters)[]) {
    const raw = fields[usageCounters[key]]
    if (raw === undefined) continue
    const tokens = count(raw)
    if (tokens === undefined) return
    usage[key] = tokens
  }
  const totalTokens = subtotal + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
  if (!Number.isSafeInteger(totalTokens) || (usage.reasoningTokens ?? 0) > outputTokens) return
  return { ...usage, totalTokens }
}

const optionalCounters = ['cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'] as const
const tokenCounters = ['inputTokens', 'outputTokens', 'totalTokens', ...optionalCounters] as const
const zeroUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 } satisfies TokenUsage

function usageStep(sessionId: string, stepIndex: number, stepType: UsageStepType, usage: TokenUsage): AgyHeadlessUsageStep {
  return { id: `agy-headless:${sessionId}:${stepIndex}`, stepIndex, stepType, usage }
}

function usageDifference(previous: TokenUsage, current: TokenUsage): TokenUsage | undefined {
  const inputTokens = current.inputTokens - previous.inputTokens
  const outputTokens = current.outputTokens - previous.outputTokens
  if (count(inputTokens) === undefined || count(outputTokens) === undefined) return
  const difference: TokenUsage = { inputTokens, outputTokens }
  for (const key of optionalCounters) {
    if (current[key] === undefined && previous[key] === undefined) continue
    const tokens = (current[key] ?? 0) - (previous[key] ?? 0)
    if (count(tokens) === undefined) return
    difference[key] = tokens
  }
  const totalTokens = inputTokens + outputTokens + (difference.cacheReadTokens ?? 0) + (difference.cacheWriteTokens ?? 0)
  if (current.totalTokens === undefined || previous.totalTokens === undefined
    || current.totalTokens - previous.totalTokens !== totalTokens
    || (difference.reasoningTokens ?? 0) > outputTokens) return
  return { ...difference, totalTokens }
}

function usageStepType(type: string): type is UsageStepType {
  return type === 'agent_response' || type === 'checkpoint'
}

const agyToolKinds: ReadonlyMap<string, string> = new Map([
  ['run_command', 'execute'], ['send_command_input', 'execute'], ['command_status', 'execute'],
  ['read_file', 'read'], ['view_file', 'read'], ['list_dir', 'read'],
  ['grep_search', 'search'], ['find_by_name', 'search'], ['search_web', 'search'],
  ['write_to_file', 'edit'], ['replace_file_content', 'edit'], ['multi_replace_file_content', 'edit'], ['sed_file', 'edit'],
  ['read_url_content', 'fetch'],
])

function subagentReferences(value: unknown, parentId: string | undefined): ToolActivityContent[] | undefined {
  const children = record(value)?.subagents
  if (!Array.isArray(children)) return
  const byId = new Map<string, ToolActivityContent>()
  for (const child of children) {
    const info = record(child)
    const sessionId = string(info?.conversation_id)
    if (!sessionId?.trim() || sessionId === parentId) continue
    const name = string(info?.type_name)
    const role = string(info?.role)
    const logUri = string(info?.log_uri)
    const workspaceUris = Array.isArray(info?.workspace_uris)
      ? [...new Set(info.workspace_uris.flatMap(value => string(value) ?? []))] : []
    byId.set(sessionId, {
      type: 'session', sessionId, ...(name && { name }), ...(role && { role }),
      ...(logUri && { logUri }), ...(workspaceUris.length && { workspaceUris }),
    })
  }
  return [...byId.values()]
}

function errorMessage(value: unknown): string | undefined {
  return string(value) ?? string(record(value)?.message)
}

function terminalStatus(value: unknown): AgyHeadlessTurnResult['status'] | undefined {
  if (value === 'SUCCESS') return 'success'
  if (value === 'CANCELLED' || value === 'CANCELED' || value === 'ABORTED') return 'cancelled'
  if (value === 'ERROR' || value === 'FAILED') return 'error'
}

/** Parse the output of one newly submitted Headless prompt on an exclusively owned stream. */
export function createAgyHeadlessTurn(options: AgyHeadlessTurnOptions = {}): {
  pushLine(line: string): AgyHeadlessUpdate | undefined
  push(event: unknown): AgyHeadlessUpdate | undefined
} {
  const { cursor, freshSession, onUsageStep } = options
  const expectedSessionId = options.expectedSessionId ?? cursor?.sessionId
  if (cursor && expectedSessionId !== cursor.sessionId) {
    throw new Error('AGY Headless cursor belongs to a different conversation')
  }
  let sessionId = expectedSessionId
  let stepIndex = cursor?.stepIndex
  let initialized = false
  let finished = false
  let conflictingSteps = false
  const steps = new Map<number, StepState>()
  const normalizeTool = createAcpToolActivityNormalizer()

  function markConflict(): void {
    if (!conflictingSteps) onUsageStep?.(undefined)
    conflictingSteps = true
  }

  function checkSession(value: unknown): string | undefined {
    const id = string(value)
    if (!id?.trim()) return
    if (sessionId && id !== sessionId) {
      throw new Error('AGY Headless changed the conversation ID')
    }
    sessionId = id
    return id
  }

  function updateTool(data: Fields, id: string, state: string, previous: BackendToolActivity | undefined) {
    const info = record(data.tool_info)
    const name = string(data.tool_name) ?? string(info?.name) ?? previous?.name
    if (!name) return
    const error = errorMessage(info?.error) ?? errorMessage(data.error)
    const output = info?.output ?? error
    const status = state === 'DONE' && !error ? 'completed'
      : state === 'ACTIVE' ? 'in_progress'
      : state === 'PENDING' ? previous?.status ?? 'pending' : 'failed'
    const normalized = normalizeTool({
      sessionUpdate: 'tool_call_update',
      toolCallId: id,
      name,
      kind: agyToolKinds.get(name),
      status,
      rawInput: info?.parameters,
      rawOutput: typeof output === 'string' ? { output } : output,
    })
    if (!normalized) return
    const references = subagentReferences(data.subagent_info, sessionId)
    if (references?.length) normalized.content = references
    if (output !== undefined) normalized.output = output
    const input = record(info?.parameters)
    const workingDirectory = string(input?.Cwd ?? input?.WorkingDirectory)
    if (workingDirectory) normalized.inputDetails = { ...normalized.inputDetails, workingDirectory }
    const activity = { ...previous, ...normalized }
    if (!isDeepStrictEqual(previous, activity)) return activity
  }

  function step(data: Fields): AgyHeadlessUpdate | undefined {
    const id = checkSession(data.conversation_id) ?? sessionId
    const index = count(data.step_index)
    const type = string(data.step_type)
    const state = string(data.state)
    if (!id || index === undefined || !type || !state
      || (cursor?.stepIndex !== undefined && index <= cursor.stepIndex)) return
    const terminal = state === 'DONE' || terminalStatus(state) !== undefined
    if (!terminal && state !== 'ACTIVE' && state !== 'PENDING') return
    stepIndex = Math.max(stepIndex ?? index, index)
    const previous = steps.get(index)
    const usage = state === 'DONE' && usageStepType(type) ? headlessUsage(data.usage) : undefined
    if (state === 'DONE' && !usageStepType(type) && data.usage != null) markConflict()
    if (previous && (previous.type !== type || previous.terminal)) {
      if (previous.type !== type
        || (terminal && (previous.terminal !== state || !isDeepStrictEqual(previous.usage, usage)))) markConflict()
      return
    }
    const toolActivity = type === 'tool' || type === 'subagent'
      ? updateTool(data, `agy-headless:${id}:tool:${index}`, state, previous?.activity) : undefined
    steps.set(index, { type, terminal: terminal ? state : undefined, usage, activity: toolActivity ?? previous?.activity })
    if (!conflictingSteps && usage && usageStepType(type)) onUsageStep?.(usageStep(id, index, type, usage))
    const textDelta = type === 'agent_response' ? string(data.text_delta) : undefined
    const thoughtDelta = type === 'agent_response' ? string(data.thinking_delta ?? data.thought_delta) : undefined
    if (textDelta || thoughtDelta || toolActivity) {
      return { kind: 'step', sessionId: id, stepIndex: index,
        ...(textDelta && { textDelta }), ...(thoughtDelta && { thoughtDelta }), ...(toolActivity && { toolActivity }) }
    }
  }

  function finish(data: Fields): AgyHeadlessUpdate | undefined {
    const status = terminalStatus(data.status)
    if (!status) return
    checkSession(data.conversation_id)
    const turnCount = count(data.num_turns)
    if (status === 'success') {
      if (!sessionId) throw new Error('AGY Headless success has no conversation ID')
      if (cursor?.turnCount !== undefined && turnCount !== undefined && turnCount <= cursor.turnCount) return
    }

    finished = true
    const cumulativeUsage = status === 'success' ? headlessUsage(data.usage) : undefined
    const compatibleCount = cursor?.turnCount === undefined || turnCount === undefined || turnCount === cursor.turnCount + 1
    const previousUsage = cursor?.cumulativeUsage ?? (freshSession && !cursor && (turnCount === undefined || turnCount === 1) ? zeroUsage : undefined)
    const turnUsage = compatibleCount && previousUsage && cumulativeUsage ? usageDifference(previousUsage, cumulativeUsage) : undefined
    const usageSteps: AgyHeadlessUsageStep[] = []
    let complete = !conflictingSteps
    let stepTotal: TokenUsage = zeroUsage
    if (sessionId) {
      for (const [index, { type, usage }] of [...steps].sort(([left], [right]) => left - right)) {
        if (!usageStepType(type)) continue
        if (!usage) {
          complete = false
          continue
        }
        usageSteps.push(usageStep(sessionId, index, type, usage))
        stepTotal = combinePromptUsage(stepTotal, usage)
      }
    }
    const reconciled = complete && turnUsage !== undefined
      && tokenCounters.every(key => (stepTotal[key] ?? 0) === (turnUsage[key] ?? 0))
    const error = errorMessage(data.error)
    const response = string(data.response)
    const finishedReason = string(data.finished_reason)
    const nextCursor = sessionId ? {
      sessionId, stepIndex,
      turnCount: status === 'success' ? turnCount : Math.max(turnCount ?? 0, cursor?.turnCount ?? 0) || undefined,
      cumulativeUsage,
    } : undefined
    return {
      kind: 'result',
      result: {
        ...(nextCursor && { sessionId: nextCursor.sessionId, cursor: nextCursor }),
        status,
        ...(error && { error }),
        ...(response && { response }),
        ...(finishedReason && { finishedReason }),
        ...(turnUsage && { turnUsage }),
        usageSteps,
        completeSteps: complete,
        reconciled,
      },
    }
  }

  function push(event: unknown): AgyHeadlessUpdate | undefined {
    if (finished) return
    const fields = record(event)
    if (!fields) return
    if (fields.event === 'init') {
      const id = checkSession(fields.conversation_id)
      if (!id || initialized) return
      initialized = true
      return { kind: 'init', sessionId: id }
    }
    if (fields.event === 'step_update') {
      const data = record(fields.step_update)
      if (data) return step(data)
    }
    if (fields.event === 'result') {
      const data = record(fields.result)
      if (data) return finish(data)
    }
  }

  return {
    push,
    pushLine(line) {
      if (finished || !line.trim()) return
      return push(JSON.parse(line))
    },
  }
}
