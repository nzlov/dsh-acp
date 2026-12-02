import type { AcpOption } from '../options/options.js'

export function agyPlanOption(
  category: string | null | undefined, option: AcpOption,
): Extract<AcpOption, { type: 'select' }> | undefined {
  if (option.type !== 'select' || (category !== 'mode' && option.id !== 'mode')) return
  const plan = option.values.find(value => value.id === 'plan')
  if (!plan) return
  const baseline = option.values.find(value => value.id === 'default') ?? { id: 'default', name: 'Default' }
  return {
    ...option,
    currentValue: option.currentValue === 'plan' ? 'plan' : 'default',
    values: [baseline, plan],
  }
}
