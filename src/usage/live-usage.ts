import type { Session } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-agent'
import { z } from 'zod'
import { matchesRoute, routeSchema, type Route } from '../options/options.js'
import { reportedCostSchema as costSchema, type ReportedCost } from './tokens.js'

export const usageRecord = 'plugin:dsh-acp/usage'
const contextSchema = z.object({ used: z.int().nonnegative(), size: z.int().positive() })
const liveRequestsSchema = z.object({
  calls: z.int().positive(), tokens: z.int().nonnegative(), estimatedCost: costSchema.optional(),
})
type LiveRequests = z.infer<typeof liveRequestsSchema>
const usageSchema = z.object({
  context: contextSchema.optional(),
  contextReset: z.literal(true).optional(),
  cost: costSchema.optional(),
  newSession: z.literal(true).optional(),
  liveRequests: liveRequestsSchema.nullable().optional(),
})
type Usage = z.infer<typeof usageSchema>
type UsageRecord = Route & Usage

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    [usageRecord]: UsageRecord
  }
  interface RequestContext {
    acpUsage?: Usage
  }
}

export interface AcpCostView { cost?: ReportedCost; liveRequests?: LiveRequests }
type CostState = AcpCostView & { route?: Route; selected?: Route }

declare module '@deepseek-ai/dsh-session-projection' {
  interface SessionProjectionMap {
    acpReportedCost: AcpCostView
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
  // Late idle samples and older deployments use ignorable plugin records.
  if (event.ignorable === true && String(event.type) === usageRecord) {
    return routeSchema.extend(usageSchema.shape).safeParse(event.data).data
  }
  return undefined
}

export const acpCostProjection = {
  key: 'acpReportedCost',
  stateVersion: 3,
  stateSchema: z.object({
    route: routeSchema.optional(), selected: routeSchema.optional(),
    cost: costSchema.optional(), liveRequests: liveRequestsSchema.optional(),
  }),
  init: () => ({}),
  apply(state: CostState, event: SessionEvent): CostState {
    if (event.type === 'turn/start' || event.type === 'turn/end' || event.type === 'session/end-seed') {
      if (!state.liveRequests) return state
      const { liveRequests, ...rest } = state
      return rest
    }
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
    if (usage.newSession || usage.liveRequests === null) {
      const { liveRequests, ...rest } = state
      state = rest
    }
    if (usage.cost && (state.cost?.amount !== usage.cost.amount || state.cost.currency !== usage.cost.currency)) {
      state = { ...state, cost: usage.cost }
    } else if (!usage.cost && usage.newSession && state.cost) {
      const { cost, ...rest } = state
      state = rest
    }
    return usage.liveRequests ? { ...state, liveRequests: usage.liveRequests } : state
  },
  wire: {
    viewSchema: z.object({ cost: costSchema.optional(), liveRequests: liveRequestsSchema.optional() }),
    view: ({ cost, liveRequests }: CostState): AcpCostView => cost || liveRequests
      ? { ...(cost && { cost }), ...(liveRequests && { liveRequests }) } : emptyCost,
    summary: false,
  },
} as const

const emptyCost = {}
