import type { SessionUpdate, Usage } from '@agentclientprotocol/sdk'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import { z } from 'zod'
import type { BackendRequestUsage } from '../acp/backend.js'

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
    // DSH includes reasoning in the output count.
    ...(count(usage.thoughtTokens) ? { reasoningTokens: Math.min(usage.thoughtTokens, usage.outputTokens) } : {}),
  }
}

export function completedRequestUsage(observed: readonly BackendRequestUsage[]) {
  const ids = new Set<string>()
  const requests: Array<{ request: BackendRequestUsage; usage: TokenUsage }> = []
  let total: TokenUsage | undefined
  for (const request of observed) {
    const usage = turnUsage(request.usage)
    if (!request.requestId || ids.has(request.requestId) || usage?.totalTokens === undefined) return
    ids.add(request.requestId)
    total = combinePromptUsage(total, usage)
    requests.push({ request, usage })
  }
  if (total?.totalTokens === undefined || !Number.isSafeInteger(total.totalTokens)) return
  const { totalTokens } = total
  const model = requests[0].request.responseModel
  const responseModel = requests.every(({ request }) => request.responseModel === model) ? model : undefined
  return { requests, total: { ...total, totalTokens }, responseModel }
}

export function subtractPromptUsage(current?: TokenUsage, committed?: TokenUsage): TokenUsage | undefined {
  if (!current) return
  const outputTokens = Math.max(0, current.outputTokens - (committed?.outputTokens ?? 0))
  const reasoningDelta = (current.reasoningTokens ?? 0) - (committed?.reasoningTokens ?? 0)
  const reasoningTokens = Math.min(outputTokens, Math.max(0, reasoningDelta))
  if (!committed) return current.reasoningTokens === undefined ? current : { ...current, reasoningTokens }

  const input = current.inputTokens - committed.inputTokens
  const read = (current.cacheReadTokens ?? 0) - (committed.cacheReadTokens ?? 0)
  const write = (current.cacheWriteTokens ?? 0) - (committed.cacheWriteTokens ?? 0)

  // Settle input and output independently so corrections only affect their own group.
  const inputBudget = Math.max(0, input + read + write)
  const remainingTotal = inputBudget + outputTokens
  if (remainingTotal === 0) return

  const inputTokens = Math.min(Math.max(0, input), inputBudget)
  const cacheReadTokens = Math.min(Math.max(0, read), inputBudget - inputTokens)
  const cacheWriteTokens = Math.min(Math.max(0, write), inputBudget - inputTokens - cacheReadTokens)
  return {
    inputTokens, outputTokens,
    ...(current.totalTokens !== undefined && { totalTokens: remainingTotal }),
    ...(current.cacheReadTokens !== undefined && { cacheReadTokens }),
    ...(current.cacheWriteTokens !== undefined && { cacheWriteTokens }),
    ...(current.reasoningTokens !== undefined && { reasoningTokens }),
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
