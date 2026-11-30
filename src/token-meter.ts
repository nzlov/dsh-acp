import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import type { RequestContext, SessionEvent } from '@deepseek-ai/dsh-session/types'
import Schema from '@deepseek-ai/schemastery'
import type { z } from 'zod'
import { latestContextUsage, traceOf } from './history.js'
import { routeSchema, type Route } from './options.js'

interface PressureState {
  acpRoute?: Route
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

function matchesRoute(route: Route | undefined, { provider, model }: RequestContext): boolean {
  return route?.provider === provider && route.model === model
}

function clearSample(state: PressureState): PressureState {
  const { pressureTokens: _used, sampledSurfaceTokens: _surface, ...rest } = state
  return rest
}

function withAcpUsage(definition: PressureDefinition): PressureDefinition {
  return {
    ...definition,
    stateVersion: definition.stateVersion + 2,
    stateSchema: definition.stateSchema.extend({ acpRoute: routeSchema.optional() }),
    apply(state, event) {
      const next = definition.apply(state, event)
      if (event.type === 'request/context') {
        const { provider, model } = event.data
        if (provider.startsWith('acp-')) {
          return matchesRoute(state.acpRoute, event.data) ? next : { ...clearSample(next), acpRoute: { provider, model } }
        }
        if (state.acpRoute) {
          const { acpRoute: _previous, ...rest } = clearSample(next)
          return rest
        }
      }
      if (!state.acpRoute) return next

      if (event.type === 'assistant/message' && matchesRoute(state.acpRoute, event.data.message.source)) {
        const trace = traceOf(event.data.message)
        const sample = trace && latestContextUsage(trace)
        if (sample) {
          // ACP reports occupancy at the end of the turn. Anchor it after the committed reply.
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
