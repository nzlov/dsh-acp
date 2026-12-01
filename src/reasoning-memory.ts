import type { Context } from '@deepseek-ai/cordis'
import { modelSelectionProjectionDefinition, type Agent } from '@deepseek-ai/dsh-agent'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { z } from 'zod'
import type { ModelInspection } from './backend.js'
import { matchesRoute, routeSchema, type Route } from './options.js'

const native = modelSelectionProjectionDefinition
const stateSchema = z.object({
  selection: native.stateSchema,
  efforts: z.record(z.string(), z.string().nullable()),
  restore: routeSchema.extend({ seq: z.int(), effort: z.string() }).nullable(),
})
type ReasoningMemory = z.infer<typeof stateSchema>

function routeKey({ provider, model }: Route): string {
  return JSON.stringify([provider, model])
}

const reasoningMemory: ProjectionDefinition<'acpReasoningMemory', ReasoningMemory> = {
  key: 'acpReasoningMemory',
  stateVersion: 2,
  stateSchema,
  init: (header, inheritedEventCount) => ({
    selection: native.init(header, inheritedEventCount), efforts: {}, restore: null,
  }),
  apply(state, event) {
    if (event.type === 'request/header') {
      const { config, adapterDefaults } = event.data.header
      const { reasoningEffort } = config
      const key = routeKey(config)
      // Initial Agent options can reach a request before any model/selection event.
      const efforts = config.provider.startsWith('acp-') && state.efforts[key] === undefined
        && reasoningEffort !== undefined && adapterDefaults?.reasoningEffort !== true
        ? { ...state.efforts, [key]: reasoningEffort }
        : state.efforts
      return { ...state, selection: native.apply(state.selection, event), efforts }
    }
    if (event.type !== 'model/selection') return state
    const selection = native.apply(state.selection, event)
    if (!event.data.provider.startsWith('acp-')) return { ...state, selection, restore: null }

    const key = routeKey(event.data)
    const previous = state.selection.pending ?? state.selection.lastUsed
    const { reasoningEffort } = event.data
    if (reasoningEffort !== undefined || matchesRoute(previous ?? undefined, event.data)) {
      // With the model already selected, omitting its effort is the native Default action.
      return { selection, efforts: { ...state.efforts, [key]: reasoningEffort ?? null }, restore: null }
    }
    const effort = state.efforts[key]
    return { ...state, selection, restore: effort ? { ...event.data, seq: event.seq, effort } : null }
  },
}

export async function installReasoningMemory(
  ctx: Context,
  inspect: (route: Route, signal: AbortSignal) => Promise<ModelInspection> | undefined,
): Promise<void> {
  const memory = await ctx.sessionProjections.register(reasoningMemory)
  const lifetime = new AbortController()
  ctx.effect(() => () => lifetime.abort(), 'dsh-acp: cancel reasoning effort lookups')
  async function restoreEffort(
    agent: Agent, pending: NonNullable<ReasoningMemory['restore']>, signal: AbortSignal,
  ): Promise<void> {
    const { session } = agent
    const { provider, model, effort, seq } = pending
    const route = { provider, model }
    try {
      // The native selector has already resolved the model, so live switches normally use the catalog cache.
      // Awaiting the lookup also lets the original selection finish publishing before the new append.
      const info = await inspect(route, signal)
      if (signal.aborted || ctx.agents.get(session.id) !== agent || memory.stateOf(session).restore?.seq !== seq
        || !info?.efforts.some(level => level.id === effort)) return
      const current = agent.model.current()
      if (!matchesRoute(current, route) || current?.reasoningEffort !== undefined) return
      agent.model.select({ ...route, reasoningEffort: ReasoningEffortId(effort) })
    } catch (error) {
      if (!signal.aborted) ctx.logger.debug('dsh-acp: could not restore reasoning effort', error)
    }
  }

  ctx.on('session/event', (session, event) => {
    if (event.type !== 'model/selection' || event.data.reasoningEffort !== undefined) return
    const pending = memory.stateOf(session).restore
    if (pending?.seq !== event.seq) return
    const agent = ctx.agents.get(session.id)
    if (agent?.session === session) void restoreEffort(agent, pending, lifetime.signal)
  })
  ctx.on('agent/created', async ({ agent, source, signal }) => {
    if (source !== 'resume') return undefined
    const pending = memory.stateOf(agent.session).restore
    if (pending) {
      await restoreEffort(agent, pending, signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal)
    }
    return undefined
  })
}
