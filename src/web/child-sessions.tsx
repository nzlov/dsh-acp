import type { Context } from '@deepseek-ai/cordis'
import type { ToolCallBlock } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { Button, SegmentedTabs } from '@deepseek-ai/dsh-client-ui-primitives'
import type { TypertClientRemote } from '@deepseek-ai/dsh-typert-protocol'
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type ComponentType } from 'react'
import type { ChildSessionPage, ChildSessionQuery } from '../acp/child-session.js'
import { childSessionRemote } from '../dsh/child-session-remote.js'
import { childSessionToolName, type ChildSessionLink } from './tool-activity-client.js'
import styles from './child-sessions.css'

const namespace = 'dsh-acp.child-sessions'
const tabKind = 'acp-child-session'
const tabId = 'dsh-acp/child-session'
const addressPrefix = 'dsh-resource://acp-child-session/'
const readMethod = 'acpChildSession/read'
const toolSlot = 'tool.call.toolview'
const paneSlot = 'sidebar.right.pane.tab'

const en = {
  title: 'Child session', open: 'View child session', unavailable: 'Child session unavailable',
  history: 'History', usage: 'Request usage', raw: 'Raw JSON', refresh: 'Refresh',
  loading: 'Loading…', loadError: 'Could not read the child session.', sourceUnavailable: 'The source is currently unavailable. Showing saved data.',
  emptyHistory: 'No history records.', emptyUsage: 'No request usage records.',
  previous: 'Previous', next: 'Next', user: 'User', assistant: 'Assistant', tool: 'Tool',
  input: 'Input tokens', output: 'Output tokens', cacheRead: 'Cache read tokens', cacheWrite: 'Cache write tokens',
  reasoning: 'Reasoning tokens', total: 'Total tokens', model: 'Model', fee: 'Cost', currency: 'Currency',
  unknownCurrency: 'Unverified', unknown: 'Unknown', completed: 'Completed', failed: 'Failed', interrupted: 'Interrupted',
  inspect: 'Inspect tool call', relatedTools: 'Related tools',
}
const zh: typeof en = {
  title: '子会话', open: '查看子会话', unavailable: '子会话不可用',
  history: '历史', usage: '逐笔用量', raw: '原始 JSON', refresh: '刷新',
  loading: '加载中…', loadError: '无法读取子会话。', sourceUnavailable: '底座来源当前不可用，显示已保存的数据。',
  emptyHistory: '暂无历史记录。', emptyUsage: '暂无逐笔用量。',
  previous: '上一页', next: '下一页', user: '用户', assistant: '助手', tool: '工具',
  input: '输入 Token', output: '输出 Token', cacheRead: '缓存读取 Token', cacheWrite: '缓存写入 Token',
  reasoning: '推理 Token', total: '总 Token', model: '模型', fee: '费用', currency: '币种',
  unknownCurrency: '未核实', unknown: '未知', completed: '已完成', failed: '失败', interrupted: '已中断',
  inspect: '检查工具调用', relatedTools: '关联工具',
}

type Translate = (key: keyof typeof en) => string
type SessionProps = { sessionId: string; useAccess(action: string): boolean | undefined; t: Translate }
type ReadPage = (query: ChildSessionQuery, signal: AbortSignal) => Promise<ChildSessionPage | null>

interface ChildActions {
  openChild(key: string): void
  useIsMounted(): boolean
}

interface ToolViewProps extends SessionProps, ChildActions {
  phase: 'preparing' | 'start' | 'result'
  block: ToolCallBlock
  useDisclosure(): { expanded: boolean; toggle(): void }
  inspect?: () => void
}

interface PaneProps extends SessionProps {
  useTabInfo(): { tab: { contentId: string } }
  readPage: ReadPage
}

interface ChildSessionContext extends Context {
  remote: TypertClientRemote
  locale: {
    register(name: string, dictionaries: { en: typeof en; zh: typeof en }): () => void
    bind(name: string): Translate
  }
  slots: {
    inject(name: typeof toolSlot | typeof paneSlot, register: () => (() => void)): () => void
    register(entry: {
      name: typeof toolSlot; key: string; locale: string
      inject(sessionId: string): ChildActions
    }, component: ComponentType<ToolViewProps>): () => void
    register(entry: {
      name: typeof paneSlot; key: string; locale: string
      inject(sessionId: string): Pick<PaneProps, 'readPage'>
    }, component: ComponentType<PaneProps>): () => void
  }
  sidebarRight: {
    mounted: { getSnapshot(): string | undefined; subscribe(listener: () => void): () => void }
    openResource(address: string, options: { kind: string }): void
  }
  sidebarRightTabs: {
    register(definition: {
      id: string; kind: string; patterns: string[]
      canOpen(address: string): boolean; title(address: string): string
    }): () => void
  }
}

function childAddress(sessionId: string, key: string) {
  return addressPrefix + encodeURIComponent(sessionId) + '/' + key
}

function parseAddress(address: string) {
  if (!address.startsWith(addressPrefix)) return
  const match = /^([^/]+)\/([0-9a-f]{64})$/.exec(address.slice(addressPrefix.length))
  if (!match) return
  try {
    const sessionId = decodeURIComponent(match[1])
    if (address === childAddress(sessionId, match[2])) return { sessionId, key: match[2] }
  } catch {
    return undefined
  }
}

export function registerChildSessions(context: Context): void {
  const ctx = context as ChildSessionContext
  ctx.effect(() => ctx.locale.register(namespace, { en, zh }), 'dsh-acp: child session labels')
  ctx.effect(() => {
    const style = document.createElement('style')
    style.textContent = styles
    document.head.append(style)
    return () => style.remove()
  }, 'dsh-acp: child session styles')
  const t = ctx.locale.bind(namespace)
  ctx.effect(() => ctx.sidebarRightTabs.register({
    id: tabId, kind: tabKind, patterns: [addressPrefix + '**'],
    canOpen: address => parseAddress(address) !== undefined,
    title: () => t('title'),
  }), 'dsh-acp: child session sidebar type')
  const { mounted } = ctx.sidebarRight
  const subscribe = (listener: () => void) => mounted.subscribe(listener)
  const getSnapshot = () => mounted.getSnapshot()
  const childActions = (sessionId: string): ChildActions => ({
    useIsMounted: () => useSyncExternalStore(subscribe, getSnapshot) === sessionId,
    openChild(key) {
      if (getSnapshot() === sessionId) ctx.sidebarRight.openResource(childAddress(sessionId, key), { kind: tabKind })
    },
  })
  ctx.effect(() => ctx.slots.inject(toolSlot, () => ctx.slots.register({
    name: toolSlot, key: childSessionToolName, locale: namespace, inject: childActions,
  }, ChildSessionToolView)), 'dsh-acp: child session tool view')
  ctx.effect(() => ctx.slots.inject(paneSlot, () => ctx.slots.register({
    name: paneSlot, key: tabId, locale: namespace,
    inject: sessionId => ({
      async readPage(query, signal) {
        const result = await childSessionRemote.methods[readMethod].invoke(ctx.remote, { sessionId, query }, signal)
        if (!result.ok) throw new Error(result.error.message)
        return result.value
      },
    }),
  }, ChildSessionPane)), 'dsh-acp: child session sidebar body')
}

function ChildSessionToolView({ phase, block, useDisclosure, useAccess, t, openChild, useIsMounted, inspect }: ToolViewProps) {
  const { expanded, toggle } = useDisclosure()
  const mounted = useIsMounted()
  const readable = useAccess(readMethod) !== false
  const resultId = useId()
  if (phase !== 'result' || !('kind' in block)) return null
  const { content, call, error, isError } = block
  const meta = block.meta as { childSessions?: readonly ChildSessionLink[] } | undefined
  const status = error?.code === 'interrupted' ? 'interrupted' : isError ? 'failed' : 'completed'
  const title = block.args.text('description') ?? t('title')
  return <div className="dsh-acp-child-tool">
    <div className="dsh-acp-child-toolbar">
      <Button size="sm" aria-expanded={expanded} aria-controls={resultId} onClick={toggle}>
        {title}
      </Button>
      <span>{t(status)}</span>
      {readable && mounted && meta?.childSessions?.map(({ key, label }) =>
        <Button key={key} size="sm" variant="outline" title={label} onClick={() => openChild(key)}>
          {t('open')} · {label}
        </Button>)}
      {inspect && <Button size="sm" onClick={inspect}>{t('inspect')}</Button>}
    </div>
    <div id={resultId} hidden={!expanded}>
      {expanded && <>
        {call?.argsRaw && <pre>{call.argsRaw}</pre>}
        {content.map((part, index) => part.type === 'text' && <pre key={index}>{part.text}</pre>)}
      </>}
    </div>
  </div>
}

function ChildSessionPane({ sessionId, useTabInfo, useAccess, readPage, t }: PaneProps) {
  const address = parseAddress(useTabInfo().tab.contentId)
  const readable = useAccess(readMethod) !== false
  if (!readable || address?.sessionId !== sessionId) return <p className="dsh-acp-child-pane">{t('unavailable')}</p>
  return <ChildSessionBrowser key={address.key} historyKey={address.key} readPage={readPage} t={t} />
}

function ChildSessionBrowser({ historyKey, readPage, t }: { historyKey: string; readPage: ReadPage; t: Translate }) {
  const [kind, setKind] = useState<ChildSessionQuery['kind']>('history')
  const [reference, setReference] = useState<ChildSessionPage['reference']>()
  const id = useId()
  const items = [
    { value: 'history', label: t('history'), id: id + '-history', panelId: id + '-panel' },
    { value: 'usage', label: t('usage'), id: id + '-usage', panelId: id + '-panel' },
  ] as const
  return <div className="dsh-acp-child-pane">
    <header>
      <strong>{reference?.name || t('title')}</strong>
      {reference && <div className="dsh-acp-child-muted">{[reference.role, reference.status, reference.sessionId].filter(Boolean).join(' · ')}</div>}
    </header>
    <SegmentedTabs<ChildSessionQuery['kind']> items={items} value={kind} onChange={setKind} label={t('title')} size="sm" />
    <div id={id + '-panel'} role="tabpanel" aria-labelledby={id + '-' + kind}>
      <ChildSessionRecords key={kind} historyKey={historyKey} kind={kind} readPage={readPage} onReference={setReference} t={t} />
    </div>
  </div>
}

function ChildSessionRecords({ historyKey, kind, readPage, onReference, t }: {
  historyKey: string
  kind: ChildSessionQuery['kind']
  readPage: ReadPage
  onReference(reference: ChildSessionPage['reference'] | undefined): void
  t: Translate
}) {
  const [page, setPage] = useState<ChildSessionPage | null>()
  const [offsets, setOffsets] = useState([0])
  const [pending, setPending] = useState(true)
  const [error, setError] = useState(false)
  const request = useRef<AbortController>()
  const load = useCallback(async (positions: number[], refresh = false) => {
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    setError(false)
    setPending(true)
    try {
      const response = await readPage({ key: historyKey, kind, offset: positions.at(-1) ?? 0, ...(refresh && { refresh }) }, controller.signal)
      if (controller.signal.aborted) return
      setOffsets(positions)
      setPage(response)
      onReference(response?.reference)
    } catch {
      if (!controller.signal.aborted) setError(true)
    } finally {
      if (!controller.signal.aborted) setPending(false)
    }
  }, [historyKey, kind, onReference, readPage])
  useEffect(() => {
    void load([0])
    return () => request.current?.abort()
  }, [load])

  const offset = offsets.at(-1) ?? 0
  const next = page?.nextOffset ?? null
  const count = kind === 'history' ? page?.entries.length ?? 0 : page?.usages.length ?? 0
  return <>
    <div className="dsh-acp-child-toolbar">
      <Button size="sm" onClick={() => { void load([0], true) }} disabled={pending}>{t('refresh')}</Button>
      {pending && <span role="status">{t('loading')}</span>}
      {count > 0 && <span className="dsh-acp-child-muted">{offset + 1}–{offset + count} / {page?.total}</span>}
    </div>
    {error && <p role="alert">{t('loadError')}</p>}
    {page === null && <p>{t('unavailable')}</p>}
    {page?.sourceAvailable === false && <p className="dsh-acp-child-muted">{t('sourceUnavailable')}</p>}
    {page && count === 0 && <p>{t(kind === 'history' ? 'emptyHistory' : 'emptyUsage')}</p>}
    {kind === 'history'
      ? page?.entries.map(entry => <HistoryEntry key={entry.id} entry={entry} t={t} />)
      : page?.usages.map(usage => <UsageEntry key={usage.id} usage={usage} t={t} />)}
    {(offsets.length > 1 || next !== null) && <div className="dsh-acp-child-toolbar">
      <Button size="sm" onClick={() => { void load(offsets.slice(0, -1)) }} disabled={pending || offsets.length < 2}>{t('previous')}</Button>
      <Button size="sm" onClick={() => { if (next !== null && next > offset) void load([...offsets, next]) }}
        disabled={pending || next === null || next <= offset}>{t('next')}</Button>
    </div>}
  </>
}

type Entry = ChildSessionPage['entries'][number]
type Usage = ChildSessionPage['usages'][number]

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function contentText(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(contentText).filter(Boolean).join('\n')
  const block = object(value)
  if (typeof block?.text === 'string') return block.text
  return block ? contentText(block.content) : ''
}

const userKinds = new Set(['userMessage', 'USER_INPUT', 'USER_MESSAGE'])
const assistantKinds = new Set(['agentMessage', 'assistantMessage', 'PLANNER_RESPONSE', 'ASSISTANT_MESSAGE', 'reasoning'])
const toolKinds = new Set(['commandExecution', 'toolCall', 'function_call', 'function_call_output', 'mcpToolCall', 'dynamicToolCall', 'customToolCall', 'TOOL_CALL', 'TOOL_RESULT', 'TOOL_RESPONSE'])

function preview(entry: Entry) {
  const { kind, data } = entry
  const role: 'user' | 'assistant' | 'tool' | undefined = data.role === 'user' || userKinds.has(kind) ? 'user'
    : data.role === 'assistant' || assistantKinds.has(kind) ? 'assistant'
    : data.role === 'tool' || toolKinds.has(kind) ? 'tool' : undefined
  const calls = Array.isArray(data.tool_calls) ? data.tool_calls : []
  const fragments = [data.text, data.content, data.message, data.command, data.aggregatedOutput, data.output, data.result]
    .map(contentText).filter(Boolean)
  for (const value of calls) {
    const call = object(value)
    const name = contentText(call?.name)
    if (!name) continue
    const args = call?.args ?? call?.arguments
    fragments.push(args === undefined ? name : name + '\n' + (contentText(args) || JSON.stringify(args, null, 2)))
  }
  const tool = role === 'tool' ? contentText(data.tool ?? data.name) : ''
  return { role, tool, text: [...new Set(fragments)].join('\n') }
}

function HistoryEntry({ entry, t }: { entry: Entry; t: Translate }) {
  const summary = preview(entry)
  return <article className="dsh-acp-child-record">
    <strong>{summary.role ? t(summary.role) : entry.kind}{summary.tool && ' · ' + summary.tool}</strong>
    {summary.text && <pre>{summary.text}</pre>}
    <details>
      <summary>{t('raw')}</summary>
      <pre>{JSON.stringify(entry, null, 2)}</pre>
    </details>
  </article>
}

function UsageEntry({ usage, t }: { usage: Usage; t: Translate }) {
  const format = new Intl.NumberFormat()
  const tokens = [
    ['input', usage.inputTokens], ['output', usage.outputTokens],
    ['cacheRead', usage.cacheReadTokens], ['cacheWrite', usage.cacheWriteTokens],
    ['reasoning', usage.reasoningTokens], ['total', usage.totalTokens],
  ] as const
  return <article className="dsh-acp-child-record">
    <strong>{usage.id}</strong>
    <dl className="dsh-acp-child-usage">
      <div><dt>{t('model')}</dt><dd>{usage.model ?? t('unknown')}</dd></div>
      {tokens.map(([label, value]) => <div key={label}>
        <dt>{t(label)}</dt><dd>{value === undefined ? '—' : format.format(value)}</dd>
      </div>)}
      <div><dt>{t('fee')}</dt><dd>{t('unknown')}</dd></div>
      <div><dt>{t('currency')}</dt><dd>{t('unknownCurrency')}</dd></div>
      {!!usage.tools?.length && <div className="dsh-acp-child-usage-tools">
        <dt>{t('relatedTools')}</dt>
        <dd><ul>{usage.tools.map(({ id, name, kind }) => {
          const label = name || kind
          return <li key={id}>{label && label !== id && <>{label} · </>}<code>{id}</code></li>
        })}</ul></dd>
      </div>}
    </dl>
  </article>
}
