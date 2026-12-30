import * as primitives from '@deepseek-ai/dsh-client-ui-primitives'
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { ComponentType, CSSProperties, FormEvent, ReactNode } from 'react'
import {
  acpAgentIdSchema, acpManagedAgentViewSchema,
  type AcpManagedAgentSaveInput, type AcpManagedAgentView, type AcpSettingsListResponse,
} from '../dsh/settings-remote.js'

// DSH supplies Modal through its shared browser module.
const { Button, IconRefreshOutlineRegular, Modal, Switch } = primitives as typeof primitives & {
  Modal: ComponentType<{
    open: boolean
    onClose(): void
    title: string
    closeLabel: string
    description?: string
    children?: ReactNode
    footer?: ReactNode
  }>
}

export interface AcpSettingsActions {
  list(signal: AbortSignal): Promise<AcpSettingsListResponse>
  refreshModels(id: string, signal: AbortSignal): Promise<number>
  rescan(signal: AbortSignal): Promise<AcpSettingsListResponse>
  setPromptInjection(enabled: boolean, signal: AbortSignal): Promise<AcpSettingsListResponse>
  save(input: AcpManagedAgentSaveInput, signal: AbortSignal): Promise<AcpSettingsListResponse>
  remove(id: string, signal: AbortSignal): Promise<AcpSettingsListResponse>
}

type Agent = AcpManagedAgentView
type Snapshot = AcpSettingsListResponse
type Operation = { kind: 'load' | 'rescan' | 'toggle' | 'prompt-injection' | 'save' | 'remove'; id?: string }
type Dialog = { kind: 'edit'; agent?: Agent } | { kind: 'delete'; agent: Agent }

const stack: CSSProperties = { display: 'grid', gap: 12, minWidth: 0 }
const actionsRow: CSSProperties = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }
const card: CSSProperties = {
  ...stack, gap: 8, padding: '12px 14px', border: '1px solid var(--dsw-alias-settings-card-stroke)',
  borderRadius: 'var(--dsw-radius-xl)', background: 'var(--dsw-alias-settings-card-fill)',
}
const secondary: CSSProperties = { margin: 0, color: 'var(--dsw-alias-label-secondary)', fontSize: 13, overflowWrap: 'anywhere' }
const errorStyle: CSSProperties = { ...secondary, color: 'var(--dsw-alias-state-error-primary)' }
const heading: CSSProperties = { margin: 0, fontSize: 16, fontWeight: 500 }
const subheading: CSSProperties = { ...heading, fontSize: 14 }
const control: CSSProperties = {
  boxSizing: 'border-box', minWidth: 0, width: '100%', padding: '6px 8px', font: 'inherit',
  border: '1px solid var(--dsw-alias-border-l3)', borderRadius: 'var(--dsw-radius-xs)',
  background: 'var(--dsw-alias-settings-card-fill)', color: 'var(--dsw-alias-label-primary)',
}
const sourceLabels = { builtin: '内置扫描', config: '配置文件', custom: '自定义' }

function parameters({ command, args, cwd, env, permissionOptions, contextWindows, maxPromptRequestBytes, maxPromptTextCharacters }: Agent) {
  return { command, args, cwd, env, permissionOptions, contextWindows, maxPromptRequestBytes, maxPromptTextCharacters }
}

function toggleInput(agent: Agent, enabled: boolean): AcpManagedAgentSaveInput {
  const identity = { id: agent.id, enabled }
  if (agent.source === 'custom') return { ...parameters(agent), ...identity, source: 'custom' }
  // The server replaces an override. Keep existing parameters on an overridden row.
  return { ...(agent.hasOverride ? parameters(agent) : {}), ...identity, source: agent.source }
}

export function AcpSettingsSection({ actions }: { actions: AcpSettingsActions }) {
  const [snapshot, setSnapshot] = useState<Snapshot>()
  const [pending, setPending] = useState<Operation | undefined>({ kind: 'load' })
  const [failure, setFailure] = useState<(Operation & { message: string })>()
  const [dialog, setDialog] = useState<Dialog>()
  const current = useRef<AbortController>()

  const refreshing = useRef(new Map<string, AbortController>())
  const [results, setResults] = useState(new Map<string, { pending?: boolean; count?: number; error?: string }>())

  async function refreshModels(id: string) {
    if (refreshing.current.has(id)) return
    const controller = new AbortController()
    refreshing.current.set(id, controller)
    setResults(previous => new Map(previous).set(id, { pending: true }))
    try {
      const count = await actions.refreshModels(id, controller.signal)
      if (!controller.signal.aborted) setResults(previous => new Map(previous).set(id, { count }))
    } catch (reason) {
      const error = reason instanceof Error ? reason.message : String(reason)
      if (!controller.signal.aborted) setResults(previous => new Map(previous).set(id, { error }))
    } finally {
      refreshing.current.delete(id)
    }
  }

  const run = useCallback(async (operation: Operation, request: (signal: AbortSignal) => Promise<Snapshot>) => {
    if (current.current) return false
    const controller = new AbortController()
    current.current = controller
    setPending(operation)
    setFailure(undefined)
    try {
      const view = await request(controller.signal)
      if (controller.signal.aborted) return false
      const { id } = operation
      if (id) {
        refreshing.current.get(id)?.abort()
        setResults(previous => {
          const next = new Map(previous)
          next.delete(id)
          return next
        })
      }
      setSnapshot(view)
      return true
    } catch (reason) {
      if (!controller.signal.aborted) {
        setFailure({ ...operation, message: reason instanceof Error ? reason.message : String(reason) })
      }
      return false
    } finally {
      if (current.current === controller) {
        current.current = undefined
        setPending(undefined)
      }
    }
  }, [])

  useEffect(() => {
    void run({ kind: 'load' }, actions.list)
    return () => {
      for (const controller of refreshing.current.values()) controller.abort()
      refreshing.current.clear()
      current.current?.abort()
      current.current = undefined
    }
  }, [actions, run])

  const busy = pending !== undefined
  const closeDialog = () => {
    if (current.current) return
    setDialog(undefined)
    setFailure(undefined)
  }
  const remove = (agent: Agent) => run({ kind: 'remove', id: agent.id }, signal => actions.remove(agent.id, signal))

  function refreshButton(agent: Agent) {
    const result = results.get(agent.id)
    return <>
      <Button type="button" variant="outline" size="sm" disabled={busy || !agent.enabled || !!result?.pending}
        icon={<IconRefreshOutlineRegular size={16} aria-hidden />}
        onClick={() => { void refreshModels(agent.id) }}>{result?.pending ? '刷新中…' : '刷新模型'}</Button>
      {result?.count !== undefined && <span role="status" style={secondary}>已刷新 {result.count} 个模型</span>}
      {result?.error && <span role="alert" style={errorStyle}>{result.error}</span>}
    </>
  }

  function renderAgents(items: Agent[], empty: string) {
    if (items.length === 0) return <p style={secondary}>{empty}</p>
    return <ul style={{ ...stack, gap: 8, listStyle: 'none', padding: 0, margin: 0 }}>
      {items.map(agent => (
        <li key={agent.id} style={card} aria-label={agent.displayName + '（' + agent.id + '）'}>
          <div style={{ ...actionsRow, justifyContent: 'space-between' }}>
            <div style={actionsRow}>
              <strong>{agent.displayName}</strong>
              <code>{agent.id}</code>
              <span style={secondary}>{sourceLabels[agent.source]}</span>
            </div>
            <Switch label={'启用 ' + agent.displayName} checked={agent.enabled} disabled={busy}
              onChange={enabled => { void run({ kind: 'toggle', id: agent.id }, signal => actions.save(toggleInput(agent, enabled), signal)) }} />
          </div>
          <p style={secondary}>
            {agent.detected === true
              ? <>已检测到{agent.resolvedPath && <> · <code>{agent.resolvedPath}</code></>}</>
              : agent.detected === false ? '未检测到' : '未参与自动检测'}
          </p>
          <div style={secondary}>
            <div>命令 <code>{agent.command || '—'}</code></div>
            <div>参数 <code>{JSON.stringify(agent.args)}</code></div>
          </div>
          <div style={actionsRow}>
            {refreshButton(agent)}
            <Button type="button" variant="outline" size="sm" disabled={busy}
              onClick={() => { setFailure(undefined); setDialog({ kind: 'edit', agent }) }}>编辑参数</Button>
            {agent.source === 'custom'
              ? <Button type="button" variant="outline" size="sm" disabled={busy}
                onClick={() => { setFailure(undefined); setDialog({ kind: 'delete', agent }) }}>删除</Button>
              : agent.hasOverride && <Button type="button" variant="outline" size="sm" disabled={busy}
                onClick={() => { void remove(agent) }}>恢复默认</Button>}
            {pending?.id === agent.id && !dialog && <span role="status" style={secondary}>保存中…</span>}
          </div>
          {failure?.id === agent.id && !dialog && <p role="alert" style={errorStyle}>{failure.message}</p>}
        </li>
      ))}
    </ul>
  }

  return <section aria-label="ACP" style={{ ...stack, maxWidth: 720, color: 'var(--dsw-alias-label-primary)' }}>
    <h2 style={heading}>ACP</h2>
    {snapshot && <p style={secondary}>{snapshot.autoDiscoveryActive
      ? '配置未指定 agents 时自动扫描本机程序'
      : '当前由配置文件指定种子，可在此调整或添加自定义程序'}</p>}
    <div style={actionsRow}>
      <Button type="button" variant="outline" disabled={busy} icon={<IconRefreshOutlineRegular size={16} aria-hidden />}
        onClick={() => { void run({ kind: 'rescan' }, actions.rescan) }}>
        {pending?.kind === 'rescan' ? '扫描中…' : '重新扫描'}
      </Button>
      <Button type="button" variant="primary" disabled={busy || !snapshot}
        onClick={() => { setFailure(undefined); setDialog({ kind: 'edit' }) }}>添加自定义 ACP</Button>
      {pending?.kind === 'load' && <span role="status" style={secondary}>正在读取 ACP 配置…</span>}
    </div>
    {failure && !failure.id && failure.kind !== 'save' && <p style={errorStyle} role="alert">
      {failure.message}{failure.kind === 'load' && <> <Button type="button" variant="outline" size="sm"
        onClick={() => { void run({ kind: 'load' }, actions.list) }}>重试</Button></>}
    </p>}
    {snapshot && <>
      <div style={card}>
        <div style={{ ...actionsRow, justifyContent: 'space-between' }}>
          <strong>注入 DSH 提示词</strong>
          <Switch label="注入 DSH 提示词" checked={snapshot.injectDshPrompt} disabled={busy}
            onChange={enabled => { void run({ kind: 'prompt-injection' }, signal => actions.setPromptInjection(enabled, signal)) }} />
        </div>
        <p style={secondary}>此开关仅控制是否注入 DSH 原有系统提示词。新会话交接摘要、重启恢复证据和唤醒消息仍会按需发送。</p>
        {pending?.kind === 'prompt-injection' && <span role="status" style={secondary}>保存中…</span>}
      </div>
      <h3 style={subheading}>扫描与配置的程序</h3>
      {renderAgents(
        snapshot.items.filter(item => item.source === 'config'
          || (item.source === 'builtin' && (item.detected === true || item.hasOverride === true))),
        '未检测到已安装的内置 ACP 程序。可重新扫描或添加自定义 ACP 程序。',
      )}
      <h3 style={subheading}>自定义 ACP 程序</h3>
      {renderAgents(snapshot.items.filter(item => item.source === 'custom'), '暂无自定义 ACP 程序。')}
    </>}
    {dialog?.kind === 'edit' && <AgentEditor agent={dialog.agent} existingIds={snapshot?.items.map(item => item.id) ?? []}
      busy={busy} error={failure?.kind === 'save' ? failure.message : undefined} onClose={closeDialog}
      onSave={async input => {
        if (await run({ kind: 'save', id: input.id }, signal => actions.save(input, signal))) setDialog(undefined)
      }} />}
    {dialog?.kind === 'delete' && <Modal open onClose={closeDialog} closeLabel="关闭"
      title={'删除 ' + dialog.agent.displayName} description="删除后，该程序将从 ACP 配置中移除。"
      footer={<>
        <Button type="button" variant="outline" data-modal-autofocus disabled={busy} onClick={closeDialog}>取消</Button>
        <Button type="button" variant="outline" disabled={busy} onClick={async () => {
          if (await remove(dialog.agent)) setDialog(undefined)
        }}>{busy ? '删除中…' : '确认删除'}</Button>
      </>}>
      {failure?.kind === 'remove' && <p role="alert" style={errorStyle}>{failure.message}</p>}
    </Modal>}
  </section>
}

function jsonDraft(value: object | undefined) {
  return value && Object.keys(value).length ? JSON.stringify(value, null, 2) : ''
}

function createDraft(agent?: Agent) {
  return {
    id: agent?.id ?? '',
    command: agent?.command ?? '',
    args: agent?.args.join('\n') ?? '',
    cwd: agent?.cwd ?? '',
    env: Object.entries(agent?.env ?? {}).map(([key, value]) => key + '=' + value).join('\n'),
    permissionOptions: jsonDraft(agent?.permissionOptions),
    contextWindows: jsonDraft(agent?.contextWindows),
    maxPromptRequestBytes: String(agent?.maxPromptRequestBytes ?? ''),
    maxPromptTextCharacters: String(agent?.maxPromptTextCharacters ?? ''),
  }
}

type Draft = ReturnType<typeof createDraft>
type Field = keyof Draft

class FieldError extends Error {
  constructor(readonly field: Field, message: string) { super(message) }
}

function parseJson(text: string, field: 'permissionOptions' | 'contextWindows'): unknown {
  try {
    return text.trim() ? JSON.parse(text) : {}
  } catch {
    throw new FieldError(field, '请输入有效的 JSON 对象。')
  }
}

function parseEnv(text: string): Record<string, string> {
  const entries = new Map<string, string>()
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    const separator = line.indexOf('=')
    const key = line.slice(0, separator).trim()
    if (separator <= 0 || !key || /[\s\x00]/.test(key) || entries.has(key)) {
      throw new FieldError('env', '每行填写一个 KEY=VALUE，变量名不能包含空白或重复。')
    }
    entries.set(key, line.slice(separator + 1))
  }
  return Object.fromEntries(entries)
}

function parseLimit(text: string, field: 'maxPromptRequestBytes' | 'maxPromptTextCharacters') {
  const value = text.trim()
  if (!value) return undefined
  const number = Number(value)
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number <= 0) {
    throw new FieldError(field, '请输入正整数。')
  }
  return number
}

function readInput(draft: Draft, agent: Agent | undefined, existingIds: readonly string[]): AcpManagedAgentSaveInput {
  const id = agent?.id ?? draft.id.trim()
  if (!acpAgentIdSchema.safeParse(id).success) throw new FieldError('id', 'ID 须以小写字母开头，只能包含小写字母、数字和连字符。')
  if (!agent && existingIds.includes(id)) throw new FieldError('id', '此 ID 已被使用。')
  const command = draft.command.trim()
  if (!command) throw new FieldError('command', '请输入命令。')
  const original = createDraft(agent)
  const args = agent && draft.args === original.args ? agent.args : draft.args ? draft.args.split('\n') : []
  const env = agent && draft.env === original.env ? agent.env : parseEnv(draft.env)
  const permission = acpManagedAgentViewSchema.shape.permissionOptions.safeParse(parseJson(draft.permissionOptions, 'permissionOptions'))
  if (!permission.success) throw new FieldError('permissionOptions', '请填写权限到选项的 JSON 映射，选项值须为字符串或布尔值。')
  const windows = acpManagedAgentViewSchema.shape.contextWindows.safeParse(parseJson(draft.contextWindows, 'contextWindows'))
  if (!windows.success) throw new FieldError('contextWindows', '请填写模型到上下文容量的 JSON 映射，容量须为正整数。')
  return {
    id, source: agent?.source ?? 'custom', enabled: agent?.enabled ?? true, command, args, env,
    cwd: draft.cwd.trim() || undefined,
    permissionOptions: draft.permissionOptions.trim() || agent?.permissionOptions ? permission.data : undefined,
    contextWindows: windows.data,
    maxPromptRequestBytes: parseLimit(draft.maxPromptRequestBytes, 'maxPromptRequestBytes'),
    maxPromptTextCharacters: parseLimit(draft.maxPromptTextCharacters, 'maxPromptTextCharacters'),
  }
}

interface FieldDefinition {
  field: Field
  label: string
  rows?: number
  placeholder?: string
  numeric?: boolean
}

const fields: readonly FieldDefinition[] = [
  { field: 'id', label: '程序 ID', placeholder: 'my-agent' },
  { field: 'command', label: '命令（command）', placeholder: 'my-agent' },
  { field: 'args', label: '参数（args，每行一个参数）', rows: 3, placeholder: 'acp\n--verbose' },
  { field: 'cwd', label: '工作目录（cwd）' },
  { field: 'env', label: '环境变量（env，每行 KEY=VALUE）', rows: 3, placeholder: 'LOG_LEVEL=info' },
  { field: 'permissionOptions', label: '权限映射（permissionOptions，JSON）', rows: 4,
    placeholder: '{"workspace-write:on-request": {"mode": "workspace"}}' },
  { field: 'contextWindows', label: '模型上下文容量（contextWindows，JSON）', rows: 3,
    placeholder: '{"model-id": 128000}' },
  { field: 'maxPromptRequestBytes', label: '请求字节上限（maxPromptRequestBytes）', numeric: true },
  { field: 'maxPromptTextCharacters', label: '提示文本字符上限（maxPromptTextCharacters）', numeric: true },
]

function AgentEditor({ agent, existingIds, busy, error, onClose, onSave }: {
  agent?: Agent
  existingIds: readonly string[]
  busy: boolean
  error?: string
  onClose(): void
  onSave(input: AcpManagedAgentSaveInput): Promise<void>
}) {
  const formId = useId()
  const [draft, setDraft] = useState(() => createDraft(agent))
  const [invalid, setInvalid] = useState<FieldError>()

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    try {
      const input = readInput(draft, agent, existingIds)
      setInvalid(undefined)
      void onSave(input)
    } catch (reason) {
      if (!(reason instanceof FieldError)) throw reason
      setInvalid(reason)
      const control = event.currentTarget.elements.namedItem(reason.field) as HTMLInputElement | HTMLTextAreaElement | null
      control?.focus()
    }
  }

  return <Modal open onClose={onClose} title={agent ? '编辑 ' + agent.displayName : '添加自定义 ACP'} closeLabel="关闭"
    footer={<>
      <Button type="button" variant="outline" disabled={busy} onClick={onClose}>取消</Button>
      <Button type="submit" form={formId} variant="primary" disabled={busy}>{busy ? '保存中…' : '保存'}</Button>
    </>}>
    <form id={formId} noValidate onSubmit={submit}
      style={{ maxHeight: '60dvh', overflowY: 'auto', padding: 2 }}>
      <fieldset disabled={busy} style={{ ...stack, border: 0, margin: 0, padding: 0 }}>
        {fields.map(({ field, label, rows, placeholder, numeric }) => {
          const problem = invalid?.field === field ? invalid.message : undefined
          const errorId = formId + '-' + field + '-error'
          const props = {
            name: field, value: draft[field], placeholder, style: control,
            'aria-invalid': problem ? true : undefined,
            'aria-describedby': problem ? errorId : undefined,
            onChange: ({ currentTarget }: { currentTarget: { value: string } }) => {
              const { value } = currentTarget
              setDraft(current => ({ ...current, [field]: value }))
              if (problem) setInvalid(undefined)
            },
          }
          return <label key={field} style={{ ...stack, gap: 4 }}>
            <span>{label}</span>
            {rows ? <textarea {...props} rows={rows} spellCheck={false} />
              : <input {...props} readOnly={field === 'id' && Boolean(agent)} required={field === 'id' || field === 'command'}
                data-modal-autofocus={field === (agent ? 'command' : 'id') ? '' : undefined}
                inputMode={numeric ? 'numeric' : undefined} autoComplete="off" />}
            {problem && <span id={errorId} role="alert" style={errorStyle}>{problem}</span>}
          </label>
        })}
        {agent && agent.source !== 'custom' && <p style={secondary}>工作目录和请求上限留空时，沿用扫描或配置文件的默认值。</p>}
        {error && <p role="alert" style={errorStyle}>{error}</p>}
      </fieldset>
    </form>
  </Modal>
}
