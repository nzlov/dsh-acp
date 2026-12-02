import type { SessionUpdate, Usage } from '@agentclientprotocol/sdk'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'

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
