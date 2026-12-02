import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import { modelKey, optionValueSchema, routeSchema, type OptionChange, type OptionValue, type Route } from './options.js'

const choicesSchema = z.array(z.object({ id: z.string(), value: optionValueSchema }))
const preferenceSchema = z.object({
  route: routeSchema,
  revision: z.int().positive(),
  selections: choicesSchema,
  defaults: choicesSchema,
})
const reasoningSchema = z.object({ effort: z.string().min(1).nullable() })
type Choices = z.infer<typeof choicesSchema>
type Preference = z.infer<typeof preferenceSchema>

const spec = defineDomain({
  name: 'dsh_acp_options',
  version: 1,
  layout: 'per-record',
  tables: {
    selections: domainTable<string, Choices>(choicesSchema),
    preferences: domainTable<string, Preference>(preferenceSchema),
    reasoning: domainTable(reasoningSchema),
  },
})

function recordKey(key: string): string {
  return createHash('sha256').update(key).digest('hex')
}

function keyFor(sessionId: string, route: Route): string {
  return recordKey(JSON.stringify([sessionId, route.provider, route.model]))
}

function choiceMap(...groups: (Choices | undefined)[]): Map<string, OptionValue> {
  const values = new Map<string, OptionValue>()
  for (const group of groups) {
    for (const { id, value } of group ?? []) values.set(id, value)
  }
  return values
}

function choicesOf(values: ReadonlyMap<string, OptionValue>): Choices {
  return Array.from(values, ([id, value]) => ({ id, value }))
}

export async function openOptionStore(ctx: Context) {
  const domain = await ctx.storageDomain.open(spec)
  let pending: Promise<void> = Promise.resolve()
  ctx.effect(() => async () => {
    await pending
    await domain.close()
  }, 'dsh-acp: close option store')
  const legacySelections = domain.table('selections')
  const preferences = domain.table('preferences')
  const reasoning = domain.table('reasoning')
  const pendingReasoning = new Map<string, z.infer<typeof reasoningSchema>>()
  const latestByModel = new Map<string, Preference>()
  for (const [, preference] of preferences.entries()) {
    const key = modelKey(preference.route)
    const latest = latestByModel.get(key)
    if (!latest || preference.revision > latest.revision) latestByModel.set(key, preference)
  }

  function selections(key: string): Choices | undefined {
    return preferences.get(key)?.selections ?? legacySelections.get(key)
  }

  return {
    readReasoningEffort(route: Route): string | null | undefined {
      const key = recordKey(modelKey(route))
      return (pendingReasoning.get(key) ?? reasoning.get(key))?.effort
    },
    saveReasoningEffort(route: Route, effort: string | null): Promise<void> {
      const key = recordKey(modelKey(route))
      const choice = { effort }
      // A new session can start before the native selection's disk write settles.
      pendingReasoning.set(key, choice)
      const operation = pending.then(async () => {
        if (reasoning.get(key)?.effort !== effort) await reasoning.put(key, choice)
      }).finally(() => {
        if (pendingReasoning.get(key) === choice) pendingReasoning.delete(key)
      })
      pending = operation.catch(() => {})
      return operation
    },
    read(sessionId: string, route: Route): ReadonlyMap<string, OptionValue> {
      return choiceMap(latestByModel.get(modelKey(route))?.defaults, selections(keyFor(sessionId, route)))
    },
    save(sessionId: string, change: OptionChange, checkCurrent: () => void): Promise<void> {
      const operation = pending.then(async () => {
        checkCurrent()
        const { provider, model, id, value } = change
        const route = { provider, model }
        const key = keyFor(sessionId, route)
        const modelId = modelKey(route)
        const latest = latestByModel.get(modelId)
        const selection = choiceMap(selections(key))
        const defaults = choiceMap(latest?.defaults)
        if (selection.get(id) === value && defaults.get(id) === value) return
        selection.set(id, value)
        defaults.set(id, value)
        // Commit the session overrides and the next session's defaults together.
        const preference: Preference = {
          route,
          revision: (latest?.revision ?? 0) + 1,
          selections: choicesOf(selection),
          defaults: choicesOf(defaults),
        }
        await preferences.put(key, preference)
        latestByModel.set(modelId, preference)
      })
      pending = operation.catch(() => {})
      return operation
    },
  }
}

export type OptionStore = Awaited<ReturnType<typeof openOptionStore>>
