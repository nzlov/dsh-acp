import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import Schema from '@deepseek-ai/schemastery'
import type { z } from 'zod'
import { latestContextUsage, traceOf } from '../session/history.js'
import { readUsage } from './live-usage.js'
import { matchesRoute, routeSchema, type Route } from '../options/options.js'

interface PressureState {
  route?: Route
  selected?: Route
  contextWindow?: number
  pressureTokens?: number
  sampledSurfaceTokens?: number
  surfaceTokens: number
}

interface PressureDefinition {
  key: 'contextPressure'
  stateVersion: number
  stateSchema: z.ZodObject
  apply(state: PressureState, event: SessionEvent): PressureState
}

export const name = 'token-meter'
export const inject = ['sessionProjections']
export const Config = Schema.object({ hostPackage: Schema.string() })

export async function apply(ctx: Context, config: { hostPackage?: string }): Promise<void> {
  const profile = ctx.get('profileContext') as { installAnchor?: string } | undefined
  const hostPackage = profile?.installAnchor ?? config.hostPackage
  if (!hostPackage) throw new Error('缺少 DSH 安装路径，请将 hostPackage 设置为 DSH package.json 的绝对路径')
  const resolveHost = createRequire(hostPackage)
  const meter = await import(pathToFileURL(resolveHost.resolve('@deepseek-ai/dsh-token-meter')).href)

  // Only the native meter's registrations pass through this scoped service.
  const host = ctx.sessionProjections
  const sessionProjections = {
    register(definition: { key: string }) {
      return (host.register as (definition: unknown) => unknown)(
        definition.key === 'contextPressure' ? withAcpUsage(definition as PressureDefinition) : definition,
      )
    },
  }
  await ctx.extend({ sessionProjections }).plugin(meter.default).await()
}

function clearSample(state: PressureState): PressureState {
  const { pressureTokens: _used, sampledSurfaceTokens: _surface, ...rest } = state
  return rest
}

function clearRouteUsage(state: PressureState): PressureState {
  const { contextWindow: _window, ...rest } = clearSample(state)
  return rest
}

function withAcpUsage(definition: PressureDefinition): PressureDefinition {
  return {
    ...definition,
    stateVersion: definition.stateVersion + 6,
    stateSchema: definition.stateSchema.extend({ route: routeSchema.optional(), selected: routeSchema.optional() }),
    apply(state, event) {
      if (state.selected && event.type === 'request/context' && !matchesRoute(state.selected, event.data)) return state
      let next = definition.apply(state, event)
      const acp = state.route?.provider.startsWith('acp-')
      if (event.type === 'model/selection') {
        const { provider, model } = event.data
        if (matchesRoute(state.route, event.data)) {
          const { selected: _selected, ...rest } = next
          return state.selected ? rest : next
        }
        if (!acp && !state.selected && !provider.startsWith('acp-')) return next
        return { ...clearRouteUsage(next), selected: { provider, model } }
      }
      if (event.type === 'request/context') {
        const { provider, model } = event.data
        if (state.selected || !matchesRoute(state.route, event.data)) {
          const { selected: _selected, ...rest } = next
          next = acp || provider.startsWith('acp-') ? clearSample(rest) : rest
          next = { ...next, route: { provider, model } }
        }
      }
      // A previous request can settle while the next model is already selected.
      if (next.selected) return clearRouteUsage(next)
      if (!next.route?.provider.startsWith('acp-')) return next

      const usage = readUsage(event)
      if (usage && matchesRoute(next.route, usage)) {
        if (usage.context) {
          return { ...next, contextWindow: usage.context.size, pressureTokens: usage.context.used, sampledSurfaceTokens: next.surfaceTokens }
        }
        if (usage.contextReset || usage.newSession) return clearSample(next)
      }

      if (event.type === 'assistant/message' && matchesRoute(state.route, event.data.message.source)) {
        const trace = traceOf(event.data.message)
        const sample = trace && latestContextUsage(trace)
        if (sample) {
          // The streamed reply now belongs to the retained surface.
          return { ...next, contextWindow: sample.size, pressureTokens: sample.used, sampledSurfaceTokens: next.surfaceTokens }
        }
      }
      if (event.type === 'assistant/attempt' || event.type === 'assistant/message') {
        // Native tool steps and attempts still contribute surface changes between ACP samples.
        if (next.pressureTokens === state.pressureTokens && next.sampledSurfaceTokens === state.sampledSurfaceTokens) return next
        return state.pressureTokens === undefined ? clearSample(next) : {
          ...next, pressureTokens: state.pressureTokens, sampledSurfaceTokens: state.sampledSurfaceTokens,
        }
      }
      return next
    },
  }
}
