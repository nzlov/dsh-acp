import type { SessionUpdate, Usage } from '@agentclientprotocol/sdk'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import { z } from 'zod'

export const reportedCostSchema = z.object({ amount: z.number().nonnegative(), currency: z.string().min(1) })
export type ReportedCost = z.infer<typeof reportedCostSchema>

export function reportedCost(value: unknown): ReportedCost | undefined {
  return reportedCostSchema.safeParse(value).data
}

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

export function combinePromptUsage(previous: TokenUsage | undefined, current: TokenUsage): TokenUsage {
  if (!previous) return current
  const { totalTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens } = previous
  return {
    inputTokens: previous.inputTokens + current.inputTokens,
    outputTokens: previous.outputTokens + current.outputTokens,
    ...(totalTokens !== undefined && current.totalTokens !== undefined && { totalTokens: totalTokens + current.totalTokens }),
    ...(cacheReadTokens !== undefined || current.cacheReadTokens !== undefined) && {
      cacheReadTokens: (cacheReadTokens ?? 0) + (current.cacheReadTokens ?? 0),
    },
    ...(cacheWriteTokens !== undefined || current.cacheWriteTokens !== undefined) && {
      cacheWriteTokens: (cacheWriteTokens ?? 0) + (current.cacheWriteTokens ?? 0),
    },
    ...(reasoningTokens !== undefined || current.reasoningTokens !== undefined) && {
      reasoningTokens: (reasoningTokens ?? 0) + (current.reasoningTokens ?? 0),
    },
  }
}
