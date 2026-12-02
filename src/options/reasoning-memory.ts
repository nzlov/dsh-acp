import type { Context } from '@deepseek-ai/cordis'
import { modelSelectionProjectionDefinition, type Agent } from '@deepseek-ai/dsh-agent'
import type { ModelSelection } from '@deepseek-ai/dsh-agent/types'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { z } from 'zod'
import type { AgentBackend } from '../acp/backend.js'
import type { OptionStore } from './option-store.js'
import { matchesRoute, modelKey, type Route } from './options.js'

const native = modelSelectionProjectionDefinition
const stateSchema = z.object({
  selection: native.stateSchema,
  efforts: z.record(z.string(), z.string().nullable()),
  switchSeq: z.int().nullable(),
})
type ReasoningMemory = z.infer<typeof stateSchema>

const reasoningMemory: ProjectionDefinition<'acpReasoningMemory', ReasoningMemory> = {
  key: 'acpReasoningMemory',
  stateVersion: 3,
  stateSchema,
  init: (header, inheritedEventCount) => ({
    selection: native.init(header, inheritedEventCount), efforts: {}, switchSeq: null,
  }),
  apply(state, event) {
    if (event.type === 'request/header') {
      const { config, adapterDefaults } = event.data.header
      const { reasoningEffort } = config
      const key = modelKey(config)
      // Initial Agent options can reach a request before any model/selection event.
      const efforts = config.provider.startsWith('acp-') && state.efforts[key] === undefined
        && reasoningEffort !== undefined && adapterDefaults?.reasoningEffort !== true
        ? { ...state.efforts, [key]: reasoningEffort }
        : state.efforts
      return { ...state, selection: native.apply(state.selection, event), efforts }
    }
    if (event.type !== 'model/selection') return state
    const selection = native.apply(state.selection, event)
    if (!event.data.provider.startsWith('acp-')) return { ...state, selection, switchSeq: null }

    const key = modelKey(event.data)
    const previous = state.selection.pending ?? state.selection.lastUsed
    const { reasoningEffort } = event.data
    if (reasoningEffort !== undefined || matchesRoute(previous ?? undefined, event.data)) {
      // With the model already selected, omitting its effort is the native Default action.
      return { selection, efforts: { ...state.efforts, [key]: reasoningEffort ?? null }, switchSeq: null }
    }
    return { ...state, selection, switchSeq: event.seq }
  },
}

export async function installReasoningMemory(
  ctx: Context,
  backendFor: (provider: string) => AgentBackend | undefined,
  store: () => OptionStore | undefined,
): Promise<void> {
  const memory = await ctx.sessionProjections.register(reasoningMemory)
  const lifetime = new AbortController()
  const restoring = new WeakSet<Agent['session']>()
  ctx.effect(() => () => lifetime.abort(), 'dsh-acp: cancel reasoning effort lookups')

  function selectRestored(agent: Agent, selection: ModelSelection): void {
    // Publish the restored choice to the native UI without making it the latest user choice.
    restoring.add(agent.session)
    try {
      agent.model.select(selection)
    } finally {
      restoring.delete(agent.session)
    }
  }

  function rememberedEffort(route: Route, state: ReasoningMemory): string | null | undefined {
    const local = state.efforts[modelKey(route)]
    return local === undefined ? store()?.readReasoningEffort(route) : local
  }

  async function restoreEffort(agent: Agent, route: Route, state: ReasoningMemory, signal: AbortSignal): Promise<void> {
    const { session } = agent
    const backend = backendFor(route.provider)
    if (!backend || !rememberedEffort(route, state)) return
    try {
      // The native selector has warmed the catalog on a model switch. Await the lookup before appending.
      const info = await backend.inspect(route.model, signal)
      if (signal.aborted || ctx.agents.get(session.id) !== agent || memory.stateOf(session) !== state) return
      const current = agent.model.current()
      const effort = rememberedEffort(route, state)
      if (!matchesRoute(current, route) || current?.reasoningEffort !== undefined
        || !effort || !info.efforts.some(level => level.id === effort)) return
      selectRestored(agent, { provider: route.provider, model: route.model, reasoningEffort: ReasoningEffortId(effort) })
    } catch (error) {
      if (!signal.aborted) ctx.logger.debug('dsh-acp: could not restore reasoning effort', error)
    }
  }

  ctx.on('session/event', (session, event) => {
    if (event.type !== 'model/selection' || restoring.has(session) || !backendFor(event.data.provider)) return
    const agent = ctx.agents.get(session.id)
    if (agent?.session !== session) return
    const state = memory.stateOf(session)
    if (state.switchSeq === event.seq) {
      void restoreEffort(agent, event.data, state, lifetime.signal)
    } else {
      void store()?.saveReasoningEffort(event.data, event.data.reasoningEffort ?? null).catch(error => {
        ctx.logger.warn('dsh-acp: could not save reasoning effort', error)
      })
    }
  })
  ctx.on('agent/created', async ({ agent, signal }) => {
    const current = agent.model.current()
    if (!current || !backendFor(current.provider) || signal?.aborted) return undefined
    const state = memory.stateOf(agent.session)
    if (current.reasoningEffort === undefined) {
      await restoreEffort(agent, current, state, signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal)
    } else if (state.selection.pending === null && state.selection.lastUsed === null) {
      // Record the initial Agent option so a switch or Default works before the first request.
      selectRestored(agent, current)
    }
    return undefined
  })
}
