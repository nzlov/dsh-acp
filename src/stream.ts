import type { PromptResponse, SessionUpdate, Usage } from '@agentclientprotocol/sdk'
import { LlmError, type FinishReason, type StreamChunk, type TokenUsage } from '@deepseek-ai/dsh-llm'

function count(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function contextUsage(update: SessionUpdate | null | undefined): { used: number; size: number } | undefined {
  if (update?.sessionUpdate !== 'usage_update'
    || !count(update.used) || !count(update.size) || update.size === 0) return undefined
  return { used: update.used, size: update.size }
}

/** Resolve whether the reported input includes cache tokens using the total. */
export function turnUsage(usage: Usage | null | undefined): TokenUsage | undefined {
  if (!usage || !count(usage.inputTokens) || !count(usage.outputTokens)) return undefined
  const reads = count(usage.cachedReadTokens) ? usage.cachedReadTokens : 0
  const writes = count(usage.cachedWriteTokens) ? usage.cachedWriteTokens : 0
  const cached = reads + writes
  const inputAndOutput = usage.inputTokens + usage.outputTokens
  let inputTokens = usage.inputTokens
  if (cached > 0 && usage.totalTokens !== inputAndOutput + cached) {
    if (usage.totalTokens !== inputAndOutput || cached > inputTokens) return undefined
    inputTokens -= cached
  }
  const total = inputTokens + cached + usage.outputTokens
  return {
    inputTokens,
    outputTokens: usage.outputTokens,
    ...(usage.totalTokens === total ? { totalTokens: total } : {}),
    ...(count(usage.cachedReadTokens) ? { cacheReadTokens: reads } : {}),
    ...(count(usage.cachedWriteTokens) ? { cacheWriteTokens: writes } : {}),
    ...(count(usage.thoughtTokens) ? { reasoningTokens: usage.thoughtTokens } : {}),
  }
}

export function finishReason(response: PromptResponse): FinishReason {
  switch (response.stopReason) {
    case 'end_turn':
    case 'refusal':
      return { kind: 'stop' }
    case 'max_tokens':
      return { kind: 'max-tokens' }
    case 'cancelled':
      return { kind: 'aborted', failure: new LlmError('ACP 回合已取消', 'UNKNOWN').failure }
    case 'max_turn_requests':
      return { kind: 'error', failure: new LlmError('ACP 底座达到本轮请求次数上限', 'UNKNOWN').failure }
  }
}

export function persistentUpdates(update: SessionUpdate): boolean {
  return update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update'
    || update.sessionUpdate === 'plan' || update.sessionUpdate === 'usage_update'
    || update.sessionUpdate === 'session_info_update'
}

export class TextBlocks {
  private nextIndex = 0
  private current?: { index: number; type: 'text' | 'reasoning'; text: string }

  *delta(type: 'text' | 'reasoning', text: string): Generator<StreamChunk> {
    if (!text) return
    if (this.current?.type !== type) {
      yield* this.end()
      this.current = { index: this.nextIndex++, type, text: '' }
      yield { type: 'block-start', blockType: type, index: this.current.index }
    }
    this.current.text += text
    yield { type: type === 'text' ? 'text-delta' : 'reasoning-delta', index: this.current.index, text }
  }

  *end(): Generator<StreamChunk> {
    const current = this.current
    if (!current) return
    this.current = undefined
    const { index, type, text } = current
    yield { type: 'block-end', index, block: { type, text } }
  }

  *block(block: Extract<StreamChunk, { type: 'block-end' }>['block']): Generator<StreamChunk> {
    yield* this.end()
    const index = this.nextIndex++
    yield { type: 'block-start', index, blockType: block.type }
    if (block.type === 'tool-call') {
      yield { type: 'tool-call-delta', index, id: block.id, name: block.name, argumentsDelta: block.arguments }
    }
    yield { type: 'block-end', index, block }
  }
}
