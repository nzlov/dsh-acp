import { z } from 'zod'

export const routeSchema = z.object({ provider: z.string().min(1), model: z.string().min(1) })
export const optionValueSchema = z.union([z.string(), z.boolean()])
export const optionChangeSchema = routeSchema.extend({ id: z.string().min(1), value: optionValueSchema })
const optionLabelSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
})
const optionSchema = z.discriminatedUnion('type', [
  optionLabelSchema.extend({ type: z.literal('boolean'), currentValue: z.boolean() }),
  optionLabelSchema.extend({
    type: z.literal('select'), currentValue: z.string(), values: z.array(optionLabelSchema),
  }),
])
export const optionViewSchema = routeSchema.extend({ options: z.array(optionSchema) })

export type Route = z.infer<typeof routeSchema>
export type OptionValue = z.infer<typeof optionValueSchema>
export type OptionChange = z.infer<typeof optionChangeSchema>
export type AcpOption = z.infer<typeof optionSchema>
export type OptionView = z.infer<typeof optionViewSchema>

export function modelKey({ provider, model }: Route): string {
  return JSON.stringify([provider, model])
}

export function matchesRoute(route: Route | undefined, { provider, model }: Route): boolean {
  return route?.provider === provider && route.model === model
}

export function acceptsOptionValue(option: AcpOption, value: OptionValue): boolean {
  return option.type === 'boolean'
    ? typeof value === 'boolean'
    : option.values.some(choice => choice.id === value)
}

export function optionView(route: Route, options: readonly AcpOption[], saved: ReadonlyMap<string, OptionValue>): OptionView {
  return {
    provider: route.provider,
    model: route.model,
    options: options.map(option => {
      const value = saved.get(option.id)
      if (option.type === 'boolean') return { ...option, currentValue: typeof value === 'boolean' ? value : option.currentValue }
      return { ...option, currentValue: typeof value === 'string' && acceptsOptionValue(option, value) ? value : option.currentValue }
    }),
  }
}
