import { z } from 'zod'

export const quotaBucketSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  window: z.string().min(1),
  remainingFraction: z.number().min(0).max(1),
  remainingPercent: z.number().int().min(0).max(100),
  resetTime: z.string().optional(),
})

export const quotaGroupSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  models: z.array(z.string()).optional(),
  buckets: z.array(quotaBucketSchema),
})

export const quotaViewSchema = z.object({
  provider: z.string().min(1),
  fetchedAt: z.number().int().nonnegative(),
  description: z.string().optional(),
  groups: z.array(quotaGroupSchema),
})

export type QuotaBucket = z.infer<typeof quotaBucketSchema>
export type QuotaGroup = z.infer<typeof quotaGroupSchema>
export type QuotaView = z.infer<typeof quotaViewSchema>
export type QuotaTone = 'normal' | 'warning' | 'critical'

export interface GeminiQuotaSummary {
  group?: QuotaGroup
  fiveHour?: QuotaBucket
  weekly?: QuotaBucket
}

const rawBucketSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  window: z.string().min(1),
  remaining_fraction: z.number(),
  reset_time: z.string().optional(),
})

const rawGroupSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  buckets: z.array(rawBucketSchema).default([]),
})

const rawUsageResponseSchema = z.object({
  status: z.string().optional(),
  response: z.string().optional(),
  error: z.string().optional(),
  command: z.object({
    name: z.string().optional(),
    data: z.object({
      description: z.string().optional(),
      groups: z.array(rawGroupSchema).default([]),
    }).optional(),
  }).optional(),
})

export function isFiveHourBucket(bucket: Pick<QuotaBucket, 'id' | 'window'>): boolean {
  const window = bucket.window.trim().toLowerCase()
  return window === '5h' || /^5[\s-]?h(?:our)?s?$/i.test(window) || /(?:^|[-_])5h$/i.test(bucket.id)
}

export function isWeeklyBucket(bucket: Pick<QuotaBucket, 'id' | 'window'>): boolean {
  const window = bucket.window.trim().toLowerCase()
  return window === 'weekly' || window === 'week' || window === '7d' || /(?:^|[-_])weekly$/i.test(bucket.id)
}

function bucketOrder(bucket: Pick<QuotaBucket, 'id' | 'window'>): number {
  if (isFiveHourBucket(bucket)) return 0
  if (isWeeklyBucket(bucket)) return 1
  return 2
}

function normalizeResetTime(value: string | undefined): string | undefined {
  if (!value) return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  const parsed = Date.parse(trimmed)
  // AGY emits Unix epoch (1970-01-01T00:00:00Z) when a window has no active consumption.
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined
  return new Date(parsed).toISOString()
}

function parseGroupModels(description: string | undefined): string[] | undefined {
  if (!description) return undefined
  const match = /^Models within this group:\s*(.+)$/i.exec(description.trim())
  if (!match) return undefined
  const models = match[1].split(',').map(item => item.trim()).filter(Boolean)
  return models.length > 0 ? models : undefined
}

function parseJsonPayload(stdout: string): unknown {
  const trimmed = stdout.trim()
  if (!trimmed) throw new Error('AGY 未返回额度信息')
  try {
    return JSON.parse(trimmed)
  } catch {
    const start = trimmed.indexOf('{')
    const end = trimmed.lastIndexOf('}')
    if (start >= 0 && end > start) {
      return JSON.parse(trimmed.slice(start, end + 1))
    }
    throw new Error('AGY 返回的额度数据不是有效的 JSON')
  }
}

export function parseAgyUsageOutput(stdout: string, provider: string, now = Date.now()): QuotaView {
  const parsed = rawUsageResponseSchema.safeParse(parseJsonPayload(stdout))
  if (!parsed.success) {
    throw new Error('AGY 返回的额度数据结构无法识别')
  }
  const payload = parsed.data
  if (payload.status && payload.status.toUpperCase() !== 'SUCCESS') {
    const detail = payload.error || payload.response || payload.status
    throw new Error(`AGY 额度查询失败：${detail}`)
  }
  const data = payload.command?.data
  if (!data || !Array.isArray(data.groups)) {
    throw new Error('AGY 返回的额度数据缺少分组信息')
  }
  const groups: QuotaGroup[] = data.groups.map(group => {
    const buckets: QuotaBucket[] = group.buckets
      .map((bucket, index) => {
        const remainingFraction = Math.min(1, Math.max(0, Number.isFinite(bucket.remaining_fraction) ? bucket.remaining_fraction : 0))
        const resetTime = normalizeResetTime(bucket.reset_time)
        return {
          index,
          bucket: {
            id: bucket.id,
            name: bucket.name,
            ...(bucket.description ? { description: bucket.description } : {}),
            window: bucket.window,
            remainingFraction,
            remainingPercent: Math.round(remainingFraction * 100),
            ...(resetTime ? { resetTime } : {}),
          },
        }
      })
      .sort((a, b) => bucketOrder(a.bucket) - bucketOrder(b.bucket) || a.index - b.index)
      .map(entry => entry.bucket)
    const models = parseGroupModels(group.description)
    return {
      name: group.name,
      ...(group.description ? { description: group.description } : {}),
      ...(models ? { models } : {}),
      buckets,
    }
  })

  return {
    provider,
    fetchedAt: Math.max(0, Math.trunc(now)),
    ...(data.description ? { description: data.description } : {}),
    groups,
  }
}

function hasGeminiBucket(group: QuotaGroup): boolean {
  return group.buckets.some(bucket => /^gemini(?:[-_]|$)/i.test(bucket.id))
}

function hasGeminiName(group: QuotaGroup): boolean {
  return /gemini/i.test(group.name)
}

export function isGeminiQuotaGroup(group: QuotaGroup): boolean {
  return hasGeminiBucket(group) || hasGeminiName(group)
}

export function findGeminiSummary(view: QuotaView): GeminiQuotaSummary {
  const group = view.groups.find(hasGeminiBucket) ?? view.groups.find(hasGeminiName) ?? view.groups[0]
  if (!group) return {}
  return {
    group,
    fiveHour: group.buckets.find(isFiveHourBucket),
    weekly: group.buckets.find(isWeeklyBucket),
  }
}

export function quotaTone(percent: number): QuotaTone {
  if (percent <= 5) return 'critical'
  if (percent <= 20) return 'warning'
  return 'normal'
}
