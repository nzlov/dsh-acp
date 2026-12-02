import { createHash, randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { MessageId, type UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionLogOffset, type SessionEvent, type TurnEndReason } from '@deepseek-ai/dsh-session/types'
import { inputSources } from './history.js'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'acp-recovery': { kind: 'acp-recovery'; interruptedTurn: number }
  }
}

const recordSchema = z.object({
  profile: z.string(),
  owner: z.string(),
  sessionId: z.string().min(1),
  turn: z.number().int().positive(),
  firstTurn: z.number().int().positive().optional(),
  provider: z.string(),
  model: z.string(),
  effort: z.string().optional(),
  backend: z.string(),
  cwd: z.string(),
  remoteSessionId: z.string().min(1).optional(),
  inputIds: z.array(z.string()),
  // Version 1 records used attemptedInputIds without proof of dispatch.
  attemptedInputIds: z.array(z.string()).optional(),
  unknownInputIds: z.array(z.string()).optional(),
  confirmedInputIds: z.array(z.string()).optional(),
  wakeId: z.string().min(1).optional(),
})
export type RestartRecord = z.infer<typeof recordSchema>
type RequestRoute = Pick<RestartRecord, 'provider' | 'model' | 'effort' | 'backend' | 'cwd' | 'remoteSessionId'>
type ResolveAgent = (id: SessionId) => Promise<{ agent: Agent } | { error: { code?: string } }>

// Subset of DSH's optional SessionPersistence service used for background inspection.
interface Persistence {
  list(options: { signal: AbortSignal }): Promise<readonly { header: Agent['session']['header'] }[]>
  open(id: SessionId, access: 'read', options: { signal: AbortSignal }): Promise<{
    inheritedEventCount: number
    read(offset: number, length: undefined, options: { signal: AbortSignal }): Promise<{ events: readonly SessionEvent[] }>
    close(): Promise<void>
  }>
}

export function restartInputs(events: readonly SessionEvent[], firstTurn: number, lastTurn: number, own: (event: SessionEvent) => boolean) {
  const scheduled = new Set<string>()
  for (const event of events) {
    if (event.type !== 'agent/inbox/spliced') continue
    for (const input of event.data.inserted) if (String(input.source.kind) === 'schedule') scheduled.add(input.id)
  }
  const inputs = new Map<string, UserMessage>()
  let turn: number | undefined
  for (const event of events) {
    if (!own(event)) continue
    if (event.type === 'turn/start') turn = event.data.turn
    if (event.type === 'turn/end') turn = undefined
    if (event.type !== 'user/message' || turn === undefined || turn < firstTurn || turn > lastTurn) continue
    const { id, source } = event.data
    if (source.kind !== 'acp-recovery' && (inputSources.has(source.kind) || scheduled.has(id))) inputs.set(id, event.data)
  }
  return inputs
}

export function unknownRestartInputs(record: RestartRecord): Set<string> {
  return new Set(record.unknownInputIds ?? record.attemptedInputIds)
}

function interruptedCandidate(events: readonly SessionEvent[], inherited: number) {
  const boundary = events.findLast(event => event.seq >= inherited && (event.type === 'turn/start' || event.type === 'turn/end'))
  if (!boundary || (boundary.type !== 'turn/start' && boundary.type !== 'turn/end')) return
  if (boundary.type === 'turn/end' && !interruptedByHost(boundary.data.reason)) return
  const { turn } = boundary.data
  const start = events.findLast(event => event.type === 'turn/start' && event.seq >= inherited && event.data.turn === turn)
  if (!start) return
  const inputIds = [...restartInputs(events, turn, turn, event => event.seq >= inherited).keys()]
  if (!inputIds.length) return
  const route = events.findLast(event => (boundary.type === 'turn/start' || event.seq <= boundary.seq)
    && (event.type === 'model/selection' || event.type === 'request/context' || event.type === 'request/header'))
  const selection = route?.type === 'request/header' ? route.data.header.config
    : route?.type === 'model/selection' || route?.type === 'request/context' ? route.data : undefined
  return selection && { turn, inputIds, provider: selection.provider, model: selection.model }
}

const spec = defineDomain({
  name: 'dsh_acp_restart_recovery',
  version: 1,
  layout: 'per-record',
  tables: { turns: domainTable<string, RestartRecord>(recordSchema) },
})

// Both values stay fixed when Cordis reloads the plugin inside the same host.
const owner = String(process.pid) + ':' + String(performance.timeOrigin)

function interruptedByHost(reason: TurnEndReason): boolean {
  return reason.kind === 'interrupted' || (reason.kind === 'aborted' && reason.reason.kind === 'disposed')
}

function recoveryMessage(record: RestartRecord, id: string): UserMessage {
  const { turn, firstTurn = turn, sessionId } = record
  const range = firstTurn === turn ? '第 ' + turn + ' 轮' : '第 ' + firstTurn + ' 至 ' + turn + ' 轮'
  return Object.freeze({
    id: MessageId(id), role: 'user', source: { kind: 'acp-recovery' as const, interruptedTurn: turn },
    content: [{ type: 'text' as const, text: 'DSH 重启后自动继续第 ' + turn + ' 轮任务。原消息及附件见 DSH 会话 '
      + sessionId + ' ' + range + '。请核对已启动的命令、文件修改和其他结果未知的操作，确认实际进度后继续未完成的工作。' }],
  })
}

export async function openRestartRecovery(ctx: Context) {
  const profile = (ctx.get('profileContext') as { dir: string } | undefined)?.dir ?? ''
  const domain = await ctx.storageDomain.open(spec)
  ctx.effect(() => () => domain.close(), 'dsh-acp: close restart recovery store')
  const turns = domain.table('turns')
  const key = (id: string, turn: number) => createHash('sha256').update(JSON.stringify([profile, id, turn])).digest('hex')
  const read = (id: string, turn: number) => turns.get(key(id, turn))
  const remove = (id: string, turn: number) => turns.delete(key(id, turn))
  const archived = (id: SessionId) => (ctx.get('workspaceRegistry') as { archivedSessionIds: readonly SessionId[] } | undefined)
    ?.archivedSessionIds.includes(id)

  async function note(
    agent: Agent, turn: number, route: RequestRoute, inputIds: ReadonlySet<string>,
    signal: AbortSignal, predecessor?: RestartRecord,
  ) {
    // Continuable child Sessions are activated by DSH's subagent manager.
    if (agent.session.header.origin === 'subagent') return
    const current = read(agent.id, turn)
    const previous = current ?? predecessor
    if ((!current || [...inputIds].some(id => !current.inputIds.includes(id))) && !await ctx.sessions.flush(agent.session)) return
    signal.throwIfAborted()
    await turns.put(key(agent.id, turn), {
      profile, owner, sessionId: agent.id, turn, firstTurn: previous?.firstTurn ?? previous?.turn, ...route,
      inputIds: [...new Set([...(previous?.inputIds ?? []), ...inputIds])],
      unknownInputIds: previous === undefined ? [] : [...unknownRestartInputs(previous)],
      confirmedInputIds: previous?.confirmedInputIds ?? [],
    })
    if (predecessor && predecessor.turn !== turn) await remove(agent.id, predecessor.turn)
  }

  async function delivery(id: string, turn: number, ids: readonly string[], status: 'pending' | 'unknown' | 'confirmed') {
    const record = read(id, turn)
    if (!record || !ids.length) return
    const inputIds = new Set(record.inputIds)
    const unknown = unknownRestartInputs(record)
    const confirmed = new Set(record.confirmedInputIds)
    for (const input of ids) {
      inputIds.add(input)
      if (status === 'unknown' && !confirmed.has(input)) unknown.add(input)
      else unknown.delete(input)
      if (status === 'confirmed') confirmed.add(input)
    }
    await turns.put(key(id, turn), {
      ...record, inputIds: [...inputIds], unknownInputIds: [...unknown], confirmedInputIds: [...confirmed],
    })
  }

  async function wake(record: RestartRecord, resolveAgent: ResolveAgent, accepts: (provider: string) => boolean, signal: AbortSignal) {
    const { sessionId, turn } = record
    const id = SessionId(sessionId)
    if (archived(id)) { await remove(id, turn); return }
    const result = await resolveAgent(id)
    if (signal.aborted) return
    if ('error' in result) {
      if (result.error.code === 'session/not-found') await remove(id, turn)
      else ctx.logger.warn('dsh-acp: 重启后无法打开会话 ' + id, result.error)
      return
    }
    const { agent } = result
    const { session } = agent
    if (session.header.origin === 'subagent') { await remove(id, turn); return }
    const boundary = ctx.agents.turnBoundaryOf(session)
    const events = session.snapshotEvents()
    const end = events.findLast(event => event.type === 'turn/end' && session.isOwnSeq(event.seq))
    if (end?.type !== 'turn/end' || end.data.turn !== boundary.lastTurn || agent.status !== 'idle') return
    const start = events.findLast(event => event.type === 'turn/start' && session.isOwnSeq(event.seq))
    const parkedMessage = (id: string | undefined) => [...agent.inbox.nextTurn, ...agent.inbox.nextStep].find(message => message.id === id)
    const admitted = record.wakeId !== undefined && start !== undefined && end.data.turn > turn
      && session.snapshotEvents(SessionLogOffset(start.seq)).some(event => event.type === 'user/message' && event.data.id === record.wakeId)
    if ((end.data.turn !== turn && !admitted && !parkedMessage(record.wakeId)) || !interruptedByHost(end.data.reason)) {
      await remove(id, turn)
      return
    }
    const canWake = () => agent.status === 'idle' && !archived(id) && accepts(agent.model.current()?.provider ?? record.provider)
    if (!canWake()) return
    // An admitted recovery turn can itself be interrupted before its first ACP request.
    // A parked delivery instead keeps the same identity when waking the restored inbox.
    const wakeId = admitted ? randomUUID() : record.wakeId ?? randomUUID()
    const admittedInputs = restartInputs(events, record.firstTurn ?? turn, end.data.turn, event => session.isOwnSeq(event.seq))
    const inputIds = [...new Set([...record.inputIds, ...admittedInputs.keys()])]
    if (wakeId !== record.wakeId || inputIds.length !== record.inputIds.length) {
      await turns.put(key(id, turn), { ...record, wakeId, inputIds })
    }
    if (signal.aborted || !canWake() || ctx.agents.turnBoundaryOf(session).lastTurn !== boundary.lastTurn) return
    const parked = parkedMessage(wakeId)
    if (parked) agent.inbox.remove(parked.id)
    const message = parked ?? recoveryMessage(record, wakeId)
    // Carry a queued user prompt into the same turn using DSH's normal steering boundary.
    if (agent.inbox.nextTurn.length) agent.steer(message)
    else agent.followup(message)
    await ctx.sessions.flush(session)
  }

  async function recover(resolveAgent: ResolveAgent, accepts: (provider: string) => boolean, signal: AbortSignal) {
    const latest = new Map<string, RestartRecord>()
    for (const [, record] of turns.entries()) {
      if (record.profile !== profile || record.turn <= (latest.get(record.sessionId)?.turn ?? 0)) continue
      latest.set(record.sessionId, record)
    }
    const persistence = ctx.get('sessionPersistence') as Persistence | undefined
    const active = (id: SessionId) => {
      const agent = ctx.agents.get(id)
      return agent !== undefined && agent.status !== 'idle'
    }
    if (persistence) {
      try {
        for (const { header } of await persistence.list({ signal })) {
          if (signal.aborted) return
          const existing = latest.get(header.id)
          if (existing?.wakeId || header.origin === 'subagent' || archived(header.id) || active(header.id)) continue
          try {
            const handle = await persistence.open(header.id, 'read', { signal })
            let candidate
            try {
              const { events } = await handle.read(handle.inheritedEventCount, undefined, { signal })
              candidate = interruptedCandidate(events, handle.inheritedEventCount)
            } finally {
              await handle.close()
            }
            if (!candidate || candidate.turn <= (existing?.turn ?? 0) || !accepts(candidate.provider)
              || signal.aborted || active(header.id)) continue
            const record = { profile, owner: '', sessionId: header.id, backend: '', cwd: header.cwd ?? '', ...candidate }
            await turns.put(key(header.id, record.turn), record)
            latest.set(header.id, record)
            if (existing) await remove(header.id, existing.turn)
          } catch (error) {
            if (!signal.aborted) ctx.logger.warn('dsh-acp: 无法检查落盘会话 ' + header.id, error)
          }
        }
      } catch (error) {
        if (!signal.aborted) ctx.logger.warn('dsh-acp: 无法枚举落盘会话', error)
      }
    }
    for (const record of latest.values()) {
      if (signal.aborted) return
      if (record.owner === owner || !accepts(record.provider)) continue
      try {
        await wake(record, resolveAgent, accepts, signal)
      } catch (error) {
        if (!signal.aborted) ctx.logger.warn('dsh-acp: 会话重启恢复失败 ' + record.sessionId, error)
      }
    }
  }

  return {
    read, note, delivery, recover,
    async end(sessionId: string, turn: number, reason: TurnEndReason) {
      if (!interruptedByHost(reason) && read(sessionId, turn)) await remove(sessionId, turn)
    },
  }
}

export type RestartRecovery = Awaited<ReturnType<typeof openRestartRecovery>>
