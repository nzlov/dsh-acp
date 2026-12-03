import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import { z } from 'zod'

export interface BackendChildSessionReference {
  sessionId: string
  name?: string
  role?: string
  status?: string
  logUri?: string
  workspaceUris?: string[]
}

export interface BackendChildHistoryEntry {
  id: string
  kind: string
  data: Record<string, unknown>
}

export interface BackendChildRequestUsage extends TokenUsage {
  id: string
  model?: string
  tools?: readonly { id: string; name?: string; kind?: string }[]
}

export interface BackendChildSessionData {
  sessionId: string
  entries: readonly BackendChildHistoryEntry[]
  usages: readonly BackendChildRequestUsage[]
  historyComplete?: boolean
}

const identity = z.string().min(1).max(1024)
const count = z.number().int().nonnegative()
export const childHistoryKeySchema = z.string().regex(/^[0-9a-f]{64}$/)
export const childReferenceSchema = z.object({
  sessionId: identity,
  name: z.string().optional(),
  role: z.string().optional(),
  status: z.string().optional(),
  logUri: z.string().optional(),
  workspaceUris: z.array(z.string()).optional(),
})
export const childHistoryEntrySchema = z.object({
  id: identity,
  kind: identity,
  data: z.record(z.string(), z.json()),
})
export const childRequestUsageSchema = z.object({
  id: identity, model: z.string().optional(), inputTokens: count, outputTokens: count,
  cacheReadTokens: count.optional(), cacheWriteTokens: count.optional(), reasoningTokens: count.optional(),
  totalTokens: count.optional(),
  tools: z.array(z.object({ id: identity, name: z.string().optional(), kind: z.string().optional() })).optional(),
}).refine(usage => {
  const total = usage.inputTokens + usage.outputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
  return Number.isSafeInteger(total)
    && (usage.totalTokens === undefined || usage.totalTokens === total)
    && (usage.reasoningTokens ?? 0) <= usage.outputTokens
})

export const childSessionQuerySchema = z.object({
  key: childHistoryKeySchema,
  kind: z.enum(['history', 'usage']),
  offset: count,
  refresh: z.boolean().optional(),
}).strict()

export const childSessionPageSchema = z.object({
  reference: childReferenceSchema,
  entries: z.array(childHistoryEntrySchema),
  usages: z.array(childRequestUsageSchema),
  total: count,
  nextOffset: count.nullable(),
  sourceAvailable: z.boolean().optional(),
})

export const childSessionSummarySchema = z.object({ key: childHistoryKeySchema, reference: childReferenceSchema })

const childSessionViewReferenceSchema = childReferenceSchema.pick({ sessionId: true, name: true, role: true, status: true })
const childHistoryViewEntrySchema = childHistoryEntrySchema.pick({ id: true, kind: true }).extend({
  role: z.enum(['user', 'assistant', 'tool']).optional(),
  tool: z.string().optional(),
  text: z.string(),
})
export const childSessionViewPageSchema = childSessionPageSchema.extend({
  reference: childSessionViewReferenceSchema,
  entries: z.array(childHistoryViewEntrySchema),
})
export const childSessionViewSummarySchema = childSessionSummarySchema.extend({
  reference: childSessionViewReferenceSchema,
})

export type ChildSessionViewPage = z.infer<typeof childSessionViewPageSchema>
export type ChildSessionViewSummary = z.infer<typeof childSessionViewSummarySchema>

export type ChildSessionQuery = z.infer<typeof childSessionQuerySchema>
export type ChildSessionPage = z.infer<typeof childSessionPageSchema>
export type ChildSessionSummary = z.infer<typeof childSessionSummarySchema>
