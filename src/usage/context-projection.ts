import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { z } from 'zod'
import { matchesRoute, routeSchema } from '../options/options.js'
import { latestContextUsage, traceOf } from '../session/history.js'
import { readUsage } from './live-usage.js'

const viewSchema = z.object({
  contextWindow: z.int().positive().optional(),
  pressureTokens: z.int().nonnegative().optional(),
})
const stateSchema = viewSchema.extend({
  route: routeSchema.optional(),
  selected: routeSchema.optional(),
})

export type AcpContextUsage = z.infer<typeof viewSchema>
type ContextState = z.infer<typeof stateSchema>

declare module '@deepseek-ai/dsh-session-projection' {
  interface SessionProjectionMap {
    acpContextUsage: AcpContextUsage
  }
}

function withSample(state: ContextState, { used, size }: { used: number; size: number }): ContextState {
  if (state.contextWindow === size && state.pressureTokens === used) return state
  return { ...state, contextWindow: size, pressureTokens: used }
}

const emptyUsage = {}

export const acpContextProjection = {
  key: 'acpContextUsage',
  stateVersion: 1,
  stateSchema,
  init: () => emptyUsage,
  apply(state, event) {
    if (event.type === 'model/selection') {
      if (matchesRoute(state.route ?? state.selected, event.data)) return state
      const { provider, model } = event.data
      // Hold the new selection until a matching request arrives; the old turn may still emit samples.
      return { selected: { provider, model } }
    }
    if (event.type === 'request/context') {
      if (state.selected && !matchesRoute(state.selected, event.data)) return state
      const { provider, model, contextWindow } = event.data
      if (!provider.startsWith('acp-')) return emptyUsage
      if (!matchesRoute(state.route, event.data)) state = { route: { provider, model } }
      if (contextWindow !== undefined && state.contextWindow !== contextWindow) state = { ...state, contextWindow }
    }
    if (!state.route) return state

    const usage = readUsage(event)
    if (usage && matchesRoute(state.route, usage)) {
      if (usage.context) return withSample(state, usage.context)
      if (usage.newSession || usage.contextReset) {
        const { pressureTokens, ...rest } = state
        return pressureTokens === undefined ? state : rest
      }
    }
    if (event.type === 'assistant/message' && matchesRoute(state.route, event.data.message.source)) {
      const trace = traceOf(event.data.message)
      const sample = trace && latestContextUsage(trace)
      if (sample) return withSample(state, sample)
    }
    return state
  },
  wire: {
    viewSchema,
    view: ({ contextWindow, pressureTokens }) => contextWindow === undefined ? emptyUsage : {
      contextWindow, ...(pressureTokens !== undefined && { pressureTokens }),
    },
    summary: false,
  },
} satisfies ProjectionDefinition<'acpContextUsage', ContextState>
