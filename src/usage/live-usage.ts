import type { Session } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-agent'
import { z } from 'zod'
import { matchesRoute, routeSchema, type Route } from '../options/options.js'

const usageRecord = 'plugin:dsh-acp/usage'
const costSchema = z.object({ amount: z.number().nonnegative(), currency: z.string().min(1) })
const contextSchema = z.object({ used: z.int().nonnegative(), size: z.int().positive() })
const usageSchema = z.object({
  context: contextSchema.optional(),
  contextReset: z.literal(true).optional(),
  cost: costSchema.optional(),
  newSession: z.literal(true).optional(),
})
type Usage = z.infer<typeof usageSchema>
type UsageRecord = Route & Usage
export type ReportedCost = z.infer<typeof costSchema>

declare module '@deepseek-ai/dsh-session/types' {
  interface RequestContext {
    acpUsage?: Usage
  }
}

declare module '@deepseek-ai/dsh-session-projection' {
  interface SessionProjectionMap {
    acpReportedCost: { cost?: ReportedCost }
  }
}

export function appendUsage(session: Session, { provider, model, ...usage }: UsageRecord): void {
  const context = session.requestContext()
  if (!matchesRoute(context, { provider, model })) return
  // Request metadata can be committed while the assistant is waiting on a tool.
  session.append('request/context', {
    ...context, provider, model, acpUsage: usage,
    ...(usage.context && { contextWindow: usage.context.size }),
  })
}

export function readUsage(event: SessionEvent): UsageRecord | undefined {
  if (event.type === 'request/context') {
    const { provider, model, acpUsage } = event.data
    const usage = usageSchema.safeParse(acpUsage).data
    return usage && { provider, model, ...usage }
  }
  // Older deployments stored these samples as ignorable plugin records.
  if (event.ignorable === true && String(event.type) === usageRecord) {
    return routeSchema.extend(usageSchema.shape).safeParse(event.data).data
  }
  return undefined
}

export function reportedCost(value: unknown): ReportedCost | undefined {
  return costSchema.safeParse(value).data
}

export const acpCostProjection = {
  key: 'acpReportedCost',
  stateVersion: 2,
  stateSchema: z.object({ route: routeSchema.optional(), selected: routeSchema.optional(), cost: costSchema.optional() }),
  init: () => ({}),
  apply(state: { route?: Route; selected?: Route; cost?: ReportedCost }, event: SessionEvent) {
    if (event.type === 'model/selection') {
      const { provider, model } = event.data
      const { route, selected, cost } = state
      if (matchesRoute(route, event.data)) return selected ? { route } : state
      return matchesRoute(selected, event.data) && !cost ? state : { route, selected: { provider, model } }
    }
    if (event.type === 'request/context') {
      const { provider, model } = event.data
      if (state.selected && !matchesRoute(state.selected, event.data)) return state
      if (state.selected || !matchesRoute(state.route, event.data)) state = { route: { provider, model } }
    }
    const usage = readUsage(event)
    if (state.selected || !usage || !matchesRoute(state.route, usage)) return state
    if (usage.cost) {
      return state.cost?.amount === usage.cost.amount && state.cost.currency === usage.cost.currency
        ? state : { ...state, cost: usage.cost }
    }
    return usage.newSession && state.cost ? { route: state.route } : state
  },
  wire: {
    viewSchema: z.object({ cost: costSchema.optional() }),
    view: ({ cost }: { cost?: ReportedCost }) => cost ? { cost } : emptyCost,
    summary: false,
  },
} as const

const emptyCost = {}
