import type { Context } from '@deepseek-ai/cordis'
import type { ModelSelectionProjection } from '@deepseek-ai/dsh-agent/types'
import {
  Button, IconChevronDownOutlineRegular, IconGaugeOutlineRegular, IconRefreshOutlineRegular,
  MenuSurface, Switch, Tooltip, useDismissOnOutsidePointer,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { TypertClientRemote } from '@deepseek-ai/dsh-typert-protocol'
import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ComponentType } from 'react'
import { createPortal } from 'react-dom'
import type { AcpCostView } from '../usage/live-usage.js'
import type { AcpOption, OptionChange, OptionValue, OptionView } from '../options/options.js'
import { optionRemote, quotaSelectionChanged } from '../dsh/options-remote.js'
import { ACP_SETTINGS_REMOTE_NAME, acpSettingsListResponseSchema, acpSettingsRemoteDescriptor } from '../dsh/settings-remote.js'
import type { AcpSettingsActions } from './settings-section.js'
import {
  findGeminiSummary, isFiveHourBucket, isGeminiQuotaGroup, isWeeklyBucket, quotaTone,
  type QuotaBucket, type QuotaTone, type QuotaView,
} from '../usage/quota.js'
import menuStyles from './options-menu.css'

// The DSH bundle factory resolves package-local browser chunks.
declare const require: {
  async(specifier: './client.settings.js'): Promise<typeof import('./settings-section.js')>
}

const slot = 'conversation.input.right'
const costSlot = 'conversation.composer.dock'
const settingsSlot = 'settings.section'
const settingsIconSlot = 'settings.section.icon'
const settingsRemoveEndpoint = 'acpSettings/remove'
const namespace = 'dsh-acp.options'
const quotaRefreshAgeMs = 60_000
const quotaSelectionRetryDelays = [200, 600, 1500]
interface QuotaCacheEntry {
  request: number
  view: QuotaView | null
}

const lastQuotaByProvider = new Map<string, QuotaCacheEntry>()
// Keep unresolved sessions gated when their quota slot is recreated.
const unconfirmedQuotaSessionLimit = 128
const unconfirmedQuotaSessions = new Set<string>()
let hasEvictedQuotaSession = false
const quotaCacheListeners = new Set<() => void>()
let quotaRequest = 0

function markQuotaUnconfirmed(quotaKey: string): void {
  unconfirmedQuotaSessions.delete(quotaKey)
  unconfirmedQuotaSessions.add(quotaKey)
  if (unconfirmedQuotaSessions.size > unconfirmedQuotaSessionLimit) {
    unconfirmedQuotaSessions.delete(unconfirmedQuotaSessions.values().next().value!)
    hasEvictedQuotaSession = true
  }
}

function subscribeQuotaCache(listener: () => void): () => void {
  quotaCacheListeners.add(listener)
  return () => { quotaCacheListeners.delete(listener) }
}

function storeQuota(provider: string, request: number, view: QuotaView | null): void {
  const cached = lastQuotaByProvider.get(provider)
  if (cached && cached.request > request) return
  const previous = cached?.view
  const freshest = view && previous?.provider === provider && previous.fetchedAt >= view.fetchedAt ? previous : view
  // Retain the request number for null results so older reads cannot repopulate a cleared entry.
  lastQuotaByProvider.set(provider, { request, view: freshest })
  for (const listener of quotaCacheListeners) listener()
}

const en = {
  settings: 'Options', retry: 'Retry',
  normal: 'Normal', fast: 'Fast', enabled: 'On', disabled: 'Off',
  default: 'Default', plan: 'Plan',
  reportedCost: 'Agent-reported session cost',
  quotaTitle: 'Subscription Quota',
  quotaUnavailable: 'Quota unavailable',
  quotaLoading: 'Refreshing…',
  quotaShort5h: '5h',
  quotaShortWeekly: 'Wk',
  quotaWindow5h: '5h',
  quotaWindowWeekly: 'Weekly',
  quotaTooltipPrefix: 'Gemini quota',
  quotaResetSoon: 'Resets soon',
  quotaResetIn: 'Resets in',
  quotaUpdatedAt: 'Updated',
  quotaUnitDay: 'd',
  quotaUnitHour: 'h',
  quotaUnitMinute: 'm',
  quotaUnitMinuteShort: 'm',
  quotaGroupGemini: 'Gemini',
  quotaGroupThirdParty: 'Claude / GPT',
  refresh: 'Refresh',
}
const zh: typeof en = {
  settings: '选项', retry: '重试',
  normal: '普通', fast: '快速', enabled: '开启', disabled: '关闭',
  default: '默认', plan: '计划',
  reportedCost: '底座上报的累计费用',
  quotaTitle: '订阅额度',
  quotaUnavailable: '额度不可用',
  quotaLoading: '刷新中…',
  quotaShort5h: '5h',
  quotaShortWeekly: '周',
  quotaWindow5h: '5小时',
  quotaWindowWeekly: '每周',
  quotaTooltipPrefix: 'Gemini 额度',
  quotaResetSoon: '即将重置',
  quotaResetIn: '后重置',
  quotaUpdatedAt: '更新于',
  quotaUnitDay: '天',
  quotaUnitHour: '小时',
  quotaUnitMinute: '分钟',
  quotaUnitMinuteShort: '分',
  quotaGroupGemini: 'Gemini',
  quotaGroupThirdParty: 'Claude / GPT',
  refresh: '刷新',
}

type LabelKey = keyof typeof en
type Translator = (key: LabelKey) => string

interface ConfigActions {
  list(signal: AbortSignal): Promise<OptionView | null>
  select(change: OptionChange, signal: AbortSignal): Promise<OptionView | null>
}

interface QuotaActions {
  get(provider: string, refresh: boolean, signal: AbortSignal): Promise<QuotaView | null | typeof quotaSelectionChanged>
}

interface ModelDirectoryState {
  current: { provider: string; model: string } | null
  pending: { provider: string } | null
}

interface ObservableSnapshot<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

type ModelDirectoryStore = ObservableSnapshot<ModelDirectoryState>

interface ModelDirectories {
  directoryFor(sessionId: string): { store: ModelDirectoryStore }
}

function observeModelDirectories(ctx: Context): ObservableSnapshot<ModelDirectories | undefined> {
  let directories: ModelDirectories | undefined
  const listeners = new Set<() => void>()
  function set(next: ModelDirectories | undefined) {
    directories = next
    for (const listener of listeners) listener()
  }
  ctx.inject(['modelDirectories'], scope => {
    const service = scope.get('modelDirectories') as ModelDirectories
    scope.effect(() => {
      set(service)
      return () => { if (directories === service) set(undefined) }
    }, 'dsh-acp: observe model directories')
  })
  return {
    getSnapshot: () => directories,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

interface SessionStateSlice {
  openState?: 'cold' | 'loading' | 'open' | 'error'
  running?: boolean
}

type UseSessionHook = <T>(selector: (state: SessionStateSlice) => T) => T

interface SlotProps extends ConfigActions {
  sessionId: string
  useProjection(key: 'modelSelection'): ModelSelectionProjection | undefined
  useAccess(action: string): boolean | undefined
  useSession?: UseSessionHook
  t: Translator
}

interface QuotaSlotProps extends QuotaActions {
  modelDirectories: ObservableSnapshot<ModelDirectories | undefined>
  sessionId: string
  useProjection(key: 'modelSelection'): ModelSelectionProjection | undefined
  useAccess(action: string): boolean | undefined
  useSession?: UseSessionHook
  t: Translator
}

interface CostSlotProps {
  useProjection(key: 'acpReportedCost'): AcpCostView | undefined
  t: Translator
}

type ClientResult<T> = { ok: true; value: T } | { ok: false; error: { message: string } }

interface ClientContext extends Context {
  remote: TypertClientRemote
  connection: {
    rpc: {
      call(channel: '/api', endpoint: string, payload: { args: { id: string } }, signal: AbortSignal): Promise<ClientResult<unknown>>
    }
  }
  locale: { register(name: string, dictionaries: Record<string, typeof en>): () => void }
  slots: {
    inject(name: typeof slot | typeof costSlot | typeof settingsSlot | typeof settingsIconSlot, register: () => (() => void)): () => void
    register(entry: {
      name: typeof settingsSlot
      id: string
      order: number
      label(): string
      inject(): { actions: AcpSettingsActions }
    }, component: ComponentType<{ actions: AcpSettingsActions }>): () => void
    register(entry: { name: typeof settingsIconSlot; id: string }, component: ComponentType<{ size: number }>): () => void
    register(entry: {
      name: typeof slot
      id: string
      order?: number
      locale: string
      inject(sessionId: string): ConfigActions
    }, component: ComponentType<SlotProps>): () => void
    register(entry: {
      name: typeof slot
      id: string
      order?: number
      locale: string
      inject(sessionId: string): QuotaActions & Pick<QuotaSlotProps, 'modelDirectories'>
    }, component: ComponentType<QuotaSlotProps>): () => void
    register(entry: {
      name: typeof costSlot
      id: string
      locale: string
      order: number
    }, component: ComponentType<CostSlotProps>): () => void
  }
}

export const inject = ['slots', 'locale', 'remote', 'connection']

export async function apply(context: Context): Promise<void> {
  const ctx = context as ClientContext
  // DSH 0.2.2-rc.5 reserves remove on its Remote namespace service. Use the Connection RPC for that endpoint.
  const settingsRemove = acpSettingsRemoteDescriptor.methods[settingsRemoveEndpoint]
  const dispose = await ctx.remote.$mount({
    package: optionRemote.package,
    descriptors: [
      ...optionRemote.descriptors,
      ...acpSettingsRemoteDescriptor.descriptors.filter(descriptor => descriptor !== settingsRemove),
    ],
  })
  ctx.effect(() => dispose, 'dsh-acp: browser remote')
  ctx.effect(() => ctx.locale.register(namespace, { en, zh }), 'dsh-acp: options labels')
  ctx.effect(() => {
    const style = document.createElement('style')
    style.textContent = menuStyles
    document.head.append(style)
    return () => style.remove()
  }, 'dsh-acp: options menu styles')
  ctx.inject(['remote.acpOptions'], scope => registerOptions(scope as ClientContext))
  const modelDirectories = observeModelDirectories(ctx)
  ctx.inject(['remote.acpQuota'], scope => registerQuota(scope as ClientContext, modelDirectories))
  ctx.inject([`remote.${ACP_SETTINGS_REMOTE_NAME}`], scope => registerAcpSettings(scope as ClientContext))
  ctx.slots.inject(costSlot, () => ctx.slots.register({
    name: costSlot, id: 'dsh-acp-reported-cost', locale: namespace, order: 10,
  }, ReportedCostSlot))
}

function registerAcpSettings(ctx: ClientContext): void {
  const methods = acpSettingsRemoteDescriptor.methods
  const actions: AcpSettingsActions = {
    list: signal => unwrapRemote(methods['acpSettings/list'].invoke(ctx.remote, {}, signal)),
    rescan: signal => unwrapRemote(methods['acpSettings/rescan'].invoke(ctx.remote, {}, signal)),
    setPromptInjection: (enabled, signal) =>
      unwrapRemote(methods['acpSettings/setPromptInjection'].invoke(ctx.remote, { enabled }, signal)),
    save: (input, signal) => unwrapRemote(methods['acpSettings/save'].invoke(ctx.remote, { input }, signal)),
    remove: async (id, signal) => {
      const result = await unwrapRemote(ctx.connection.rpc.call('/api', settingsRemoveEndpoint, { args: { id } }, signal))
      return acpSettingsListResponseSchema.parse(result)
    },
  }
  ctx.slots.inject(settingsSlot, () => ctx.slots.register({
    name: settingsSlot, id: 'acp', order: 15, label: () => 'ACP', inject: () => ({ actions }),
  }, SettingsSlot))
  ctx.slots.inject(settingsIconSlot, () => ctx.slots.register({ name: settingsIconSlot, id: 'acp' },
    ({ size }) => <IconGaugeOutlineRegular size={size} aria-hidden />))
}

function SettingsSlot({ actions }: { actions: AcpSettingsActions }) {
  const [section, setSection] = useState<ComponentType<{ actions: AcpSettingsActions }> | 'error'>()
  useEffect(() => {
    if (section !== undefined) return
    let mounted = true
    void require.async('./client.settings.js').then(
      ({ AcpSettingsSection }) => { if (mounted) setSection(() => AcpSettingsSection) },
      () => { if (mounted) setSection('error') },
    )
    return () => { mounted = false }
  }, [section])

  if (section === 'error') {
    return <p role="alert">无法加载 ACP 设置。 <Button type="button" variant="outline" size="sm"
      onClick={() => setSection(undefined)}>重试</Button></p>
  }
  if (section === undefined) return <p role="status">正在加载 ACP 设置…</p>
  const Section = section
  return <Section actions={actions} />
}

async function unwrapRemote<T>(response: Promise<ClientResult<T>>): Promise<T> {
  const result = await response
  if (!result.ok) throw new Error(result.error.message)
  return result.value
}

function ReportedCostSlot({ useProjection, t }: CostSlotProps) {
  const cost = useProjection('acpReportedCost')?.cost
  if (!cost) return null
  const format = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 8 })
  const label = `${t('reportedCost')} ${format.format(cost.amount)} ${cost.currency}`
  return <span className="dsh-acp-reported-cost" title={label}>{label}</span>
}

function registerOptions(ctx: ClientContext): void {
  ctx.slots.inject(slot, () => ctx.slots.register({
    name: slot, id: 'dsh-acp', order: 0, locale: namespace,
    inject(sessionId) {
      return {
        list: async signal => unwrapRemote(optionRemote.methods['acpOptions/list'].invoke(ctx.remote, { agentId: sessionId }, signal)),
        select: async (change, signal) => unwrapRemote(optionRemote.methods['acpOptions/select'].invoke(ctx.remote, { agentId: sessionId, change }, signal)),
      }
    },
  }, OptionsSlot))
}

function registerQuota(ctx: ClientContext, modelDirectories: QuotaSlotProps['modelDirectories']): void {
  ctx.slots.inject(slot, () => ctx.slots.register({
    name: slot, id: 'dsh-acp-quota', order: -10, locale: namespace,
    inject(sessionId) {
      return {
        modelDirectories,
        get: async (provider, refresh, signal) => {
          const result = await optionRemote.methods['acpQuota/get'].invoke(ctx.remote, { agentId: sessionId, refresh, provider }, signal)
          if (!result.ok) {
            if (result.error.code === quotaSelectionChanged) return quotaSelectionChanged
            throw new Error(result.error.message)
          }
          return result.value
        },
      }
    },
  }, QuotaSlot))
}

function OptionsSlot({ sessionId, useProjection, useAccess, useSession, t, list, select }: SlotProps) {
  const selected = useProjection('modelSelection')?.next
  const readable = useAccess('acpOptions/list') !== false
  const selectable = useAccess('acpOptions/select') !== false
  const canPrompt = useAccess('session/prompt') !== false
  const ready = useSession?.(state => state.openState === undefined || state.openState === 'open') ?? true
  if (!ready || !readable || !selected || !selected.provider.startsWith('acp-')) return null
  return <OptionsControls key={JSON.stringify([sessionId, selected.provider, selected.model])}
    t={t} list={list} select={select} writable={selectable && canPrompt} />
}

function QuotaSlot({ sessionId, modelDirectories, useProjection, useAccess, useSession, t, get }: QuotaSlotProps) {
  const ready = useSession?.(state => state.openState === undefined || state.openState === 'open') ?? true
  const directories = useSyncExternalStore(modelDirectories.subscribe, modelDirectories.getSnapshot)
  const directory = useMemo(() => ready ? directories?.directoryFor(sessionId).store : undefined, [directories, ready, sessionId])
  const projected = useProjection('modelSelection')?.next
  const projectedProvider = projected?.provider
  const model = useSyncExternalStore(
    useCallback(listener => directory?.subscribe(listener) ?? (() => {}), [directory]),
    useCallback(() => directory?.getSnapshot(), [directory]),
  )
  const provider = directory ? model?.current?.provider : projectedProvider
  const readable = useAccess('acpQuota/get') !== false
  const running = useSession?.(state => state.running) ?? false
  if (!ready || !readable || !provider?.startsWith('acp-')) return null
  if (model?.pending && model.pending.provider !== provider) return null
  if (projectedProvider !== undefined && projectedProvider !== provider) return null
  const selectionKey = JSON.stringify([projectedProvider, projected?.model, model?.current?.model, Boolean(model?.pending)])
  const quotaKey = JSON.stringify([sessionId, provider])
  return <QuotaControls key={quotaKey}
    provider={provider} quotaKey={quotaKey} selectionKey={selectionKey} directory={directory}
    running={running} t={t} get={get} />
}

export function choiceName(optionId: string, { id, name }: { id: string; name: string }, t: Translator): string {
  if (optionId === 'fast-mode' && (id === 'on' || id === 'off')) return t(id === 'on' ? 'fast' : 'normal')
  if (optionId === 'collaboration_mode' || optionId === 'mode') {
    if (id === 'default' && name === 'Default') return t('default')
    if (id === 'plan' && name === 'Plan') return t('plan')
  }
  return name
}

export function currentOptionName(option: AcpOption, t: Translator): string {
  if (option.type === 'boolean') {
    if (option.id === 'fast-mode') return t(option.currentValue ? 'fast' : 'normal')
    return `${option.name} ${t(option.currentValue ? 'enabled' : 'disabled')}`
  }
  const current = option.values.find(choice => choice.id === option.currentValue)
  return current ? choiceName(option.id, current, t) : option.currentValue
}

export function quotaGroupName(name: string, t: Translator): string {
  if (/^gemini\s+models$/i.test(name.trim())) return t('quotaGroupGemini')
  if (/^claude\s+and\s+gpt\s+models$/i.test(name.trim())) return t('quotaGroupThirdParty')
  return name
}

export function quotaWindowName(bucket: Pick<QuotaBucket, 'id' | 'window' | 'name'>, t: Translator): string {
  if (isFiveHourBucket(bucket)) return t('quotaWindow5h')
  if (isWeeklyBucket(bucket)) return t('quotaWindowWeekly')
  return bucket.name
}

export function formatQuotaSummary(view: QuotaView, t: Translator): string {
  const { group, fiveHour, weekly } = findGeminiSummary(view)
  const parts: string[] = []
  if (fiveHour) parts.push(`${t('quotaShort5h')} ${fiveHour.remainingPercent}%`)
  if (weekly) parts.push(`${t('quotaShortWeekly')} ${weekly.remainingPercent}%`)
  if (parts.length > 0) return parts.join(' / ')
  const fallback = group?.buckets[0]
  return fallback ? `${fallback.remainingPercent}%` : t('quotaTitle')
}

export function formatQuotaTooltip(view: QuotaView, t: Translator): string {
  const { group } = findGeminiSummary(view)
  if (!group) return t('quotaTitle')
  const label = isGeminiQuotaGroup(group) ? t('quotaTooltipPrefix') : quotaGroupName(group.name, t)
  return group.buckets.length > 0 ? `${label} · ${formatQuotaSummary(view, t)}` : label
}

export function formatQuotaReset(resetTime: string, now: number, t: Translator): string {
  const target = Date.parse(resetTime)
  if (!Number.isFinite(target) || target <= 0) return ''
  const diffMs = target - now
  const isZh = t('quotaResetIn') === zh.quotaResetIn
  if (diffMs <= 0) return t('quotaResetSoon')
  const totalMinutes = Math.max(1, Math.ceil(diffMs / 60_000))
  const days = Math.floor(totalMinutes / 1440)
  const hours = Math.floor((totalMinutes % 1440) / 60)
  const minutes = totalMinutes % 60
  let duration: string
  if (days > 0) {
    duration = hours > 0
      ? isZh ? `${days}${t('quotaUnitDay')}${hours}${t('quotaUnitHour')}` : `${days}${t('quotaUnitDay')} ${hours}${t('quotaUnitHour')}`
      : `${days}${t('quotaUnitDay')}`
  } else if (hours > 0) {
    duration = minutes > 0
      ? isZh ? `${hours}${t('quotaUnitHour')}${minutes}${t('quotaUnitMinuteShort')}` : `${hours}${t('quotaUnitHour')} ${minutes}${t('quotaUnitMinute')}`
      : `${hours}${t('quotaUnitHour')}`
  } else {
    duration = `${minutes}${t('quotaUnitMinute')}`
  }
  return isZh ? `${duration}${t('quotaResetIn')}` : `${t('quotaResetIn')} ${duration}`
}

function formatResetClock(resetTime: string, now: number): string | undefined {
  const target = Date.parse(resetTime)
  if (!Number.isFinite(target) || target <= 0) return undefined
  const nowDate = new Date(now)
  const targetDate = new Date(target)
  const sameDay = nowDate.getFullYear() === targetDate.getFullYear()
    && nowDate.getMonth() === targetDate.getMonth()
    && nowDate.getDate() === targetDate.getDate()
  return new Intl.DateTimeFormat(undefined, sameDay
    ? { hour: '2-digit', minute: '2-digit', hour12: false }
    : { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(targetDate)
}

function summaryTone(view: QuotaView): QuotaTone {
  const { fiveHour, weekly, group } = findGeminiSummary(view)
  const buckets = [fiveHour, weekly].filter((item): item is QuotaBucket => item !== undefined)
  const candidates = buckets.length > 0 ? buckets : (group?.buckets ?? [])
  if (candidates.length === 0) return 'normal'
  return quotaTone(Math.min(...candidates.map(item => item.remainingPercent)))
}

function formatUpdatedClock(timestamp: number): string {
  return new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(timestamp))
}

function QuotaControls({ provider, quotaKey, selectionKey, directory, running, t, get }: QuotaActions & {
  provider: string
  quotaKey: string
  selectionKey: string
  directory: ModelDirectoryStore | undefined
  running: boolean
  t: Translator
}) {
  const cached = useSyncExternalStore(subscribeQuotaCache, useCallback(() => lastQuotaByProvider.get(provider), [provider]))
  // Once unconfirmed entries have been evicted, new slots need their own RPC before showing cached quota.
  const [mismatched, setMismatched] = useState(() => hasEvictedQuotaSession || unconfirmedQuotaSessions.has(quotaKey))
  const view = !mismatched && cached?.view?.provider === provider ? cached.view : undefined
  const [loading, setLoading] = useState(false)
  const [failure, setFailure] = useState<{ request: number; message: string }>()
  const error = failure && failure.request > (cached?.request ?? 0) ? failure.message : undefined
  const [open, setOpen] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const inflight = useRef<AbortController>()
  const retryTimer = useRef<ReturnType<typeof setTimeout>>()
  const wasRunning = useRef(running)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const panelId = useId()
  const anchorName = `--dsh-acp-quota-${panelId.replaceAll(':', '')}`
  useDismissOnOutsidePointer(root, open, setOpen, panel)

  const load = useCallback(function loadQuota(refresh: boolean, attempt = 0) {
    clearTimeout(retryTimer.current)
    inflight.current?.abort()
    const controller = new AbortController()
    inflight.current = controller
    setLoading(true)
    if (refresh) setFailure(undefined)
    const request = ++quotaRequest
    void get(provider, refresh, controller.signal).then(
      next => {
        if (controller.signal.aborted || inflight.current !== controller) return
        setFailure(undefined)
        if (next === quotaSelectionChanged || (next && next.provider !== provider)) {
          markQuotaUnconfirmed(quotaKey)
          setMismatched(true)
          setOpen(false)
          const delay = quotaSelectionRetryDelays[attempt]
          if (delay !== undefined) retryTimer.current = setTimeout(() => loadQuota(false, attempt + 1), delay)
          return
        }
        unconfirmedQuotaSessions.delete(quotaKey)
        if (next !== null) setMismatched(false)
        storeQuota(provider, request, next)
        setNow(Date.now())
      },
      reason => {
        if (controller.signal.aborted || inflight.current !== controller) return
        setFailure({ request, message: reason instanceof Error ? reason.message : String(reason) })
      },
    ).finally(() => {
      if (inflight.current === controller) inflight.current = undefined
      if (!controller.signal.aborted) setLoading(false)
    })
  }, [get, provider, quotaKey])

  // Selection can settle on a different model of the same provider.
  useEffect(() => {
    load(false)
    return () => {
      clearTimeout(retryTimer.current)
      inflight.current?.abort()
    }
  }, [load, selectionKey, directory])

  useEffect(() => {
    if (wasRunning.current && !running && (cached?.view !== null || mismatched)) load(false)
    wasRunning.current = running
  }, [running, cached, mismatched, load])

  const visible = Boolean(view || error)
  useEffect(() => {
    if (!visible) setOpen(false)
  }, [visible])

  useEffect(() => {
    if (!open) return
    panel.current?.focus()
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(timer)
  }, [open])

  if (!visible) return null

  const summary = view ? formatQuotaSummary(view, t) : t('quotaUnavailable')
  const { fiveHour, weekly } = view ? findGeminiSummary(view) : {}
  const tone = view ? summaryTone(view) : 'warning'
  const description = view ? formatQuotaTooltip(view, t) : summary
  const tooltip = error ? `${description} · ${error}` : description
  const refreshLabel = loading
    ? t('quotaLoading')
    : view ? `${t('refresh')} · ${t('quotaUpdatedAt')} ${formatUpdatedClock(view.fetchedAt)}` : t('refresh')

  return <div
    ref={root}
    className="dsh-acp-quota-root"
    data-acp-quota
    onKeyDown={event => {
      if (event.key !== 'Escape' || !open) return
      event.preventDefault()
      event.stopPropagation()
      setOpen(false)
      trigger.current?.focus()
    }}
    onBlur={({ relatedTarget }) => {
      if (open && relatedTarget && !root.current?.contains(relatedTarget) && !panel.current?.contains(relatedTarget)) {
        setOpen(false)
      }
    }}
  >
    <Tooltip label={tooltip} side="top" delayMs={200} disabled={open} portal>
      <button
        ref={trigger}
        type="button"
        className="dsh-acp-quota-trigger"
        style={{ anchorName }}
        data-tone={tone}
        aria-label={tooltip}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => {
          if (!open && !loading && view && Date.now() - view.fetchedAt >= quotaRefreshAgeMs) load(false)
          setOpen(!open)
        }}
      >
        <IconGaugeOutlineRegular size={14} className="dsh-acp-quota-icon" aria-hidden />
        {fiveHour || weekly
          ? <span className="dsh-acp-quota-readings">
            {fiveHour && <span className="dsh-acp-quota-reading" data-tone={quotaTone(fiveHour.remainingPercent)}>
              <span className="dsh-acp-quota-unit">{t('quotaShort5h')}</span>
              <span>{fiveHour.remainingPercent}%</span>
            </span>}
            {fiveHour && weekly && <span className="dsh-acp-quota-sep" aria-hidden>/</span>}
            {weekly && <span className="dsh-acp-quota-reading" data-tone={quotaTone(weekly.remainingPercent)}>
              <span className="dsh-acp-quota-unit">{t('quotaShortWeekly')}</span>
              <span>{weekly.remainingPercent}%</span>
            </span>}
          </span>
          : <span className="dsh-acp-quota-fallback">{summary}</span>}
      </button>
    </Tooltip>
    {open && createPortal(
      <MenuSurface
        ref={panel}
        id={panelId}
        className="dsh-acp-quota-panel"
        style={{ positionAnchor: anchorName }}
        role="dialog"
        tabIndex={-1}
        aria-label={t('quotaTitle')}
        aria-busy={loading}
      >
        <div className="dsh-acp-quota-header">
          <span className="dsh-acp-quota-title">{t('quotaTitle')}</span>
          <button
            type="button"
            className="dsh-acp-quota-refresh"
            disabled={loading}
            title={refreshLabel}
            aria-label={refreshLabel}
            onClick={() => load(true)}
          >
            <IconRefreshOutlineRegular size={13} className={loading ? 'dsh-acp-spin' : undefined} aria-hidden />
          </button>
        </div>
        {error && <div className="dsh-acp-error dsh-acp-quota-error" role="alert">
          <span>{error}</span>
          <button type="button" onClick={() => load(true)}>{t('retry')}</button>
        </div>}
        {view?.groups.map(group => (
          <section key={group.name} className="dsh-acp-quota-group">
            <h3 className="dsh-acp-quota-group-title" title={group.models?.join(' · ')}>
              {quotaGroupName(group.name, t)}
            </h3>
            <div className="dsh-acp-quota-buckets">
              {group.buckets.map(bucket => {
                const bucketTone = quotaTone(bucket.remainingPercent)
                const resetText = bucket.resetTime ? formatQuotaReset(bucket.resetTime, now, t) : ''
                const resetClock = bucket.resetTime ? formatResetClock(bucket.resetTime, now) : undefined
                return <div key={bucket.id} className="dsh-acp-quota-bucket" data-quota-bucket={bucket.id}>
                  <div className="dsh-acp-quota-bucket-row">
                    <span className="dsh-acp-quota-bucket-label">{quotaWindowName(bucket, t)}</span>
                    <span className="dsh-acp-quota-bucket-right">
                      {resetText && <span className="dsh-acp-quota-bucket-reset" title={resetClock}>{resetText}</span>}
                      <span className="dsh-acp-quota-bucket-percent" data-tone={bucketTone}>
                        {bucket.remainingPercent}%
                      </span>
                    </span>
                  </div>
                  <div className="dsh-acp-quota-bar" role="progressbar"
                    aria-valuenow={bucket.remainingPercent} aria-valuemin={0} aria-valuemax={100}
                    aria-label={`${quotaGroupName(group.name, t)} ${quotaWindowName(bucket, t)}`}>
                    <div className="dsh-acp-quota-bar-fill" data-tone={bucketTone}
                      style={{ width: `${bucket.remainingPercent}%` }} />
                  </div>
                </div>
              })}
            </div>
          </section>
        ))}
      </MenuSurface>,
      document.body,
    )}
  </div>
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
