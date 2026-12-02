import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import { z } from 'zod'
import type { TurnCallbacks } from '../acp/backend.js'
import type { Route } from '../options/options.js'
import { appendUsage, type AcpCostView } from './live-usage.js'
import { combinePromptUsage, turnUsage } from './tokens.js'

const rate = z.number().nonnegative()
const fixedPrice = z.strictObject({
  currency: z.enum(['USD', 'CNY']),
  billingMode: z.literal('flat').optional(),
  cacheMiss: rate, cacheHit: rate, output: rate,
  cacheWrite: rate.optional(), reasoning: rate.optional(),
})
const costConfig = z.object({
  config: z.object({
    priceOverrides: z.record(z.string(), z.string()),
    prices: z.object({ custom: z.record(z.string(), z.unknown()) }),
  }),
})

async function readFixedPrice(ctx: Context, route: Route): Promise<z.infer<typeof fixedPrice> | undefined> {
  const meter = ctx.get('costMeter') as { getLocalState?(): Promise<unknown> } | undefined
  const data = costConfig.safeParse(await meter?.getLocalState?.()).data?.config
  const key = `${route.provider}:${route.model}`
  if (data?.priceOverrides[key] === '__custom__') return fixedPrice.safeParse(data.prices.custom[key]).data
}

export function observeLiveRequestUsage(
  ctx: Context, session: Session, route: Route, isCurrent: () => boolean,
): NonNullable<TurnCallbacks['requestUsage']> {
  let current: AcpCostView['liveRequests']
  let observed: { calls: number; usage: TokenUsage } | undefined
  let price: ReturnType<typeof readFixedPrice> | undefined

  const publish = (sample: AcpCostView['liveRequests']) => {
    if (!isCurrent()) return false
    if (isDeepStrictEqual(sample, current)) return true
    try {
      appendUsage(session, { ...route, liveRequests: sample ?? null })
      current = sample
      return true
    } catch (error) {
      ctx.logger.warn('dsh-acp: 无法刷新 ACP 实时请求用量', error)
      return false
    }
  }
  const clear = () => {
    observed = undefined
    publish(undefined)
  }

  return requests => {
    if (!isCurrent()) return
    const ids = new Set<string>()
    let total
    for (const request of requests) {
      const usage = turnUsage(request.usage)
      if (!request.requestId || ids.has(request.requestId) || usage?.totalTokens === undefined) {
        clear()
        return
      }
      ids.add(request.requestId)
      total = combinePromptUsage(total, usage)
    }
    if (total?.totalTokens === undefined || !Number.isSafeInteger(total.totalTokens)) {
      clear()
      return
    }
    const sample = { calls: ids.size, tokens: total.totalTokens }
    const counters = { calls: sample.calls, usage: total }
    if (isDeepStrictEqual(observed, counters) || !publish(sample)) return
    observed = counters
    price ??= readFixedPrice(ctx, route).catch(() => undefined)
    void price.then(value => {
      if (!value || observed !== counters) return
      const amount = (total.inputTokens * value.cacheMiss + total.outputTokens * value.output
        + (total.cacheReadTokens ?? 0) * value.cacheHit
        + (total.cacheWriteTokens ?? 0) * (value.cacheWrite ?? value.cacheHit)
        + (total.reasoningTokens ?? 0) * (value.reasoning ?? 0)) / 1_000_000
      if (Number.isFinite(amount)) publish({ ...sample, estimatedCost: { amount, currency: value.currency } })
    })
  }
}
