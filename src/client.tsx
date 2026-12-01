import type { Context } from '@deepseek-ai/cordis'
import type { ModelSelectionProjection } from '@deepseek-ai/dsh-agent/types'
import { IconChevronDownOutlineRegular, MenuSurface, Switch, useDismissOnOutsidePointer } from '@deepseek-ai/dsh-client-ui-primitives'
import type { RemoteResult, TypertClientRemote } from '@deepseek-ai/dsh-typert-protocol'
import { useEffect, useId, useRef, useState, type ComponentType } from 'react'
import { createPortal } from 'react-dom'
import type { ReportedCost } from './live-usage.js'
import type { AcpOption, OptionChange, OptionValue, OptionView } from './options.js'
import { optionRemote } from './options-remote.js'
import menuStyles from './options-menu.css'

const slot = 'conversation.input.right'
const costSlot = 'conversation.composer.dock'
const namespace = 'dsh-acp.options'
const en = {
  settings: 'Options', retry: 'Retry',
  normal: 'Normal', fast: 'Fast', enabled: 'On', disabled: 'Off',
  default: 'Default', plan: 'Plan',
  reportedCost: 'Agent-reported session cost',
}
const zh: typeof en = {
  settings: '选项', retry: '重试',
  normal: '普通', fast: '快速', enabled: '开启', disabled: '关闭',
  default: '默认', plan: '计划',
  reportedCost: '底座上报的累计费用',
}

interface ConfigActions {
  list(signal: AbortSignal): Promise<OptionView | null>
  select(change: OptionChange, signal: AbortSignal): Promise<OptionView | null>
}

interface SlotProps extends ConfigActions {
  sessionId: string
  useProjection(key: 'modelSelection'): ModelSelectionProjection | undefined
  useAccess(action: string): boolean | undefined
  t(key: keyof typeof en): string
}

interface CostSlotProps {
  useProjection(key: 'acpReportedCost'): { cost?: ReportedCost } | undefined
  t(key: keyof typeof en): string
}

interface ClientContext extends Context {
  remote: TypertClientRemote
  locale: { register(name: string, dictionaries: Record<string, typeof en>): () => void }
  slots: {
    inject(name: typeof slot | typeof costSlot, register: () => (() => void)): () => void
    register(entry: {
      name: typeof slot
      id: string
      locale: string
      inject(sessionId: string): ConfigActions
    }, component: ComponentType<SlotProps>): () => void
    register(entry: {
      name: typeof costSlot
      id: string
      locale: string
      order: number
    }, component: ComponentType<CostSlotProps>): () => void
  }
}

export const inject = ['slots', 'locale', 'remote']

export async function apply(ctx: ClientContext): Promise<void> {
  const dispose = await ctx.remote.$mount(optionRemote)
  ctx.effect(() => dispose, 'dsh-acp: browser remote')
  ctx.effect(() => ctx.locale.register(namespace, { en, zh }), 'dsh-acp: options labels')
  ctx.effect(() => {
    const style = document.createElement('style')
    style.textContent = menuStyles
    document.head.append(style)
    return () => style.remove()
  }, 'dsh-acp: options menu styles')
  ctx.inject(['remote.acpOptions'], scope => registerOptions(scope as ClientContext))
  ctx.slots.inject(costSlot, () => ctx.slots.register({
    name: costSlot, id: 'dsh-acp-reported-cost', locale: namespace, order: 10,
  }, ReportedCostSlot))
}

function ReportedCostSlot({ useProjection, t }: CostSlotProps) {
  const cost = useProjection('acpReportedCost')?.cost
  if (!cost) return null
  const value = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 8 }).format(cost.amount)
  const label = `${t('reportedCost')} ${value} ${cost.currency}`
  return <span className="dsh-acp-reported-cost" title={label}>{label}</span>
}

function registerOptions(ctx: ClientContext): void {
  ctx.slots.inject(slot, () => ctx.slots.register({
    name: slot, id: 'dsh-acp', locale: namespace,
    inject(sessionId) {
      const unwrap = async (response: Promise<RemoteResult<OptionView | null>>) => {
        const result = await response
        if (!result.ok) throw new Error(result.error.message)
        return result.value
      }
      return {
        list: async signal => unwrap(optionRemote.methods['acpOptions/list'].invoke(ctx.remote, { agentId: sessionId }, signal)),
        select: async (change, signal) => unwrap(optionRemote.methods['acpOptions/select'].invoke(ctx.remote, { agentId: sessionId, change }, signal)),
      }
    },
  }, OptionsSlot))
}

function OptionsSlot({ sessionId, useProjection, useAccess, t, list, select }: SlotProps) {
  const selected = useProjection('modelSelection')?.next
  const readable = useAccess('acpOptions/list') !== false
  const selectable = useAccess('acpOptions/select') !== false
  const canPrompt = useAccess('session/prompt') !== false
  if (!readable || (selected && !selected.provider.startsWith('acp-'))) return null
  return <OptionsControls key={JSON.stringify([sessionId, selected?.provider, selected?.model])}
    t={t} list={list} select={select} writable={selectable && canPrompt} />
}

export function choiceName(optionId: string, { id, name }: { id: string; name: string }, t: (key: keyof typeof en) => string): string {
  if (optionId === 'fast-mode' && (id === 'on' || id === 'off')) return t(id === 'on' ? 'fast' : 'normal')
  return (optionId === 'collaboration_mode' || optionId === 'mode') && (id === 'default' || id === 'plan') ? t(id) : name
}

export function currentOptionName(option: AcpOption, t: (key: keyof typeof en) => string): string {
  if (option.type === 'boolean') {
    if (option.id === 'fast-mode') return t(option.currentValue ? 'fast' : 'normal')
    return `${option.name} ${t(option.currentValue ? 'enabled' : 'disabled')}`
  }
  const current = option.values.find(choice => choice.id === option.currentValue)
  return current ? choiceName(option.id, current, t) : option.currentValue
}

function OptionsControls({ list, select, t, writable }: ConfigActions & Pick<SlotProps, 't'> & { writable: boolean }) {
  const [view, setView] = useState<OptionView | null>(null)
  const [error, setError] = useState<string>()
  const [retry, setRetry] = useState(0)
  const [saving, setSaving] = useState(false)
  const [open, setOpen] = useState(false)
  const write = useRef<AbortController>()
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const menuId = useId()
  const anchorName = `--dsh-acp-${menuId.replaceAll(':', '')}`
  useDismissOnOutsidePointer(root, open, setOpen, menu)

  useEffect(() => {
    const controller = new AbortController()
    void list(controller.signal).then(
      value => { if (!controller.signal.aborted) setView(value) },
      reason => { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason)) },
    )
    return () => controller.abort()
  }, [list, retry])
  useEffect(() => () => write.current?.abort(), [])
  useEffect(() => { if (open) menu.current?.focus() }, [open])

  const options = view?.options.filter(option => option.type === 'boolean' || option.values.length > 1) ?? []
  if (options.length === 0 && !error) return null
  const summary = options.map(option => currentOptionName(option, t)).join('/') || t('retry')

  async function change(id: string, value: OptionValue) {
    if (!view || !writable || write.current) return
    const controller = new AbortController()
    write.current = controller
    menu.current?.focus()
    setSaving(true)
    setError(undefined)
    try {
      const result = await select({ provider: view.provider, model: view.model, id, value }, controller.signal)
      if (!controller.signal.aborted) setView(result)
    } catch (reason) {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      write.current = undefined
      if (!controller.signal.aborted) setSaving(false)
    }
  }

  const disabled = !writable || saving
  return <div ref={root} data-acp-options
    onKeyDown={event => {
      if (event.key !== 'Escape' || !open) return
      event.preventDefault()
      event.stopPropagation()
      setOpen(false)
      trigger.current?.focus()
    }}
    onBlur={({ relatedTarget }) => {
      if (open && relatedTarget && !root.current?.contains(relatedTarget) && !menu.current?.contains(relatedTarget)) {
        setOpen(false)
      }
    }}>
    <button ref={trigger} type="button" className="dsh-acp-trigger" style={{ anchorName }} title={summary}
      aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? menuId : undefined}
      onClick={() => setOpen(value => !value)}>
      <span>{summary}</span>
      <IconChevronDownOutlineRegular size={14} aria-hidden />
    </button>
    {open && createPortal(
      <MenuSurface ref={menu} id={menuId} className="dsh-acp-menu" style={{ positionAnchor: anchorName }}
        role="dialog" tabIndex={-1} aria-label={t('settings')} aria-busy={saving}>
        {options.map(option => option.type === 'boolean'
          ? <div key={option.id} className="dsh-acp-option" data-acp-option={option.id} title={option.description}>
            <span>{option.name}</span>
            <Switch label={option.name} disabled={disabled} checked={option.currentValue}
              onChange={checked => { void change(option.id, checked) }} />
          </div>
          : <label key={option.id} className="dsh-acp-option" data-acp-option={option.id} title={option.description}>
            <span>{option.name}</span>
            <select disabled={disabled} value={option.currentValue}
              onChange={event => { void change(option.id, event.currentTarget.value) }}>
              {option.values.map(choice => <option key={choice.id} value={choice.id}>{choiceName(option.id, choice, t)}</option>)}
            </select>
          </label>)}
        {error && <div className="dsh-acp-error" role="alert">
          <span>{error}</span>
          <button type="button" onClick={() => { setError(undefined); setRetry(count => count + 1) }}>
            {t('retry')}
          </button>
        </div>}
      </MenuSurface>,
      document.body,
    )}
  </div>
}
