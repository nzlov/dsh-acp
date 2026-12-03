import type { Usage } from '@agentclientprotocol/sdk'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import type { AgentConfig } from '../config.js'
import { combinePromptUsage, completedRequestUsage } from '../usage/tokens.js'
import { AgyHeadlessTransport } from './agy-headless-transport.js'
import { createAgyHeadlessTurn, type AgyHeadlessCursor, type AgyHeadlessUsageStep } from './agy-headless.js'
import type { BackendPromptResponse, BackendRequestUsage, TurnCallbacks } from './backend.js'
import { isAgyPermissionFlag } from './permissions.js'
import { acpProcessEnv } from './process-env.js'

export function agyHeadlessArgs(
  acpArgs: readonly string[], id: string, model: string | undefined, effort: string | undefined, mode: string | boolean | undefined,
): string[] | undefined {
  const shared = acpArgs.slice(1)
  if (shared.some(argument => !isAgyPermissionFlag(argument) && !argument.startsWith('--add-dir='))) return
  if (effort !== undefined && !['low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) return
  if (mode !== undefined && mode !== 'default' && mode !== 'plan' && mode !== 'accept-edits') return
  return [
    ...shared, '--conversation', id, '--input-format', 'stream-json', '--output-format', 'stream-json',
    ...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : []),
    ...(mode && mode !== 'default' ? ['--mode', mode] : []),
  ]
}

export async function openAgyHeadless(
  config: AgentConfig, cwd: string, args: string[], id: string, signal: AbortSignal,
): Promise<AgyHeadlessTransport | undefined> {
  let transport: AgyHeadlessTransport
  try {
    transport = await AgyHeadlessTransport.open(config.command, args, cwd, acpProcessEnv(config.env), signal)
  } catch {
    return
  }
  if (transport.id === id) return transport
  await transport.close()
}

function acpUsage(usage: TokenUsage | undefined): Usage | undefined {
  if (usage?.totalTokens === undefined) return
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    ...(usage.cacheReadTokens !== undefined && { cachedReadTokens: usage.cacheReadTokens }),
    ...(usage.cacheWriteTokens !== undefined && { cachedWriteTokens: usage.cacheWriteTokens }),
    ...(usage.reasoningTokens !== undefined && { thoughtTokens: usage.reasoningTokens }),
    totalTokens: usage.totalTokens,
  }
}

function requestUsage(step: AgyHeadlessUsageStep): BackendRequestUsage | undefined {
  const usage = acpUsage(step.usage)
  return usage && { requestId: step.id, usage, granularity: 'step' }
}

export async function promptAgyHeadless(
  transport: AgyHeadlessTransport, text: string, callbacks: TurnCallbacks, signal: AbortSignal,
  freshSession: boolean, cursor?: AgyHeadlessCursor,
): Promise<{ response: BackendPromptResponse; cursor?: AgyHeadlessCursor }> {
  const completed: BackendRequestUsage[] = []
  const turn = createAgyHeadlessTurn({
    expectedSessionId: transport.id, freshSession, cursor,
    onUsageStep: step => {
      if (!step) {
        completed.length = 0
        callbacks.requestUsage?.([])
        return
      }
      const request = requestUsage(step)
      if (request) {
        completed.push(request)
        callbacks.requestUsage?.([...completed])
      }
    },
  })
  const observed = new Set<'agent_message_chunk' | 'agent_thought_chunk'>()
  const emit = (sessionUpdate: 'agent_message_chunk' | 'agent_thought_chunk', text: string | undefined) => {
    if (!text) return
    observed.add(sessionUpdate)
    callbacks.update({ sessionUpdate, content: { type: 'text', text } })
  }
  const result = await transport.prompt(text, event => {
    const update = turn.push(event)
    if (update?.kind !== 'step') return
    if (update.toolActivity) callbacks.toolActivity?.(update.toolActivity)
    emit('agent_message_chunk', update.textDelta)
    emit('agent_thought_chunk', update.thoughtDelta)
  }, signal)
  const update = turn.push({ event: 'result', result })
  if (update?.kind !== 'result') throw new Error('AGY Headless 未返回当前回合结果')
  const settled = update.result
  if (settled.status === 'error') throw new Error(settled.error ?? 'AGY Headless 执行失败')
  if (settled.status === 'cancelled') {
    return { response: { stopReason: 'cancelled', usage: acpUsage(completedRequestUsage(completed)?.total), requests: completed } }
  }
  if (!observed.has('agent_message_chunk')) emit('agent_message_chunk', settled.response)
  const observedUsage = settled.completeSteps ? settled.usageSteps.reduce<TokenUsage | undefined>(
    (total, step) => combinePromptUsage(total, step.usage), undefined,
  ) : undefined
  const usage = acpUsage(settled.turnUsage ?? observedUsage)
  const requests = settled.reconciled || (!settled.turnUsage && observedUsage)
    ? settled.usageSteps.flatMap(step => requestUsage(step) ?? []) : undefined
  const requestId = settled.cursor?.stepIndex === undefined ? undefined
    : `agy-headless:${transport.id}:turn:${settled.cursor.stepIndex}`
  return {
    cursor: settled.cursor,
    response: { stopReason: 'end_turn', usage, requestId, requests },
  }
}
