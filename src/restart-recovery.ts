import { createHash, randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { MessageId, type UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionLogOffset, type TurnEndReason } from '@deepseek-ai/dsh-session/types'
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
  provider: z.string(),
  model: z.string(),
  effort: z.string().optional(),
  backend: z.string(),
  cwd: z.string(),
  remoteSessionId: z.string().min(1).optional(),
  inputIds: z.array(z.string()),
  attemptedInputIds: z.array(z.string()),
  wakeId: z.string().min(1).optional(),
})
export type RestartRecord = z.infer<typeof recordSchema>
type RequestRoute = Pick<RestartRecord, 'provider' | 'model' | 'effort' | 'backend' | 'cwd' | 'remoteSessionId'>
type ResolveAgent = (id: SessionId) => Promise<{ agent: Agent } | { error: { code?: string } }>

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

function recoveryMessage(turn: number, id: string): UserMessage {
  return Object.freeze({
    id: MessageId(id), role: 'user', source: { kind: 'acp-recovery' as const, interruptedTurn: turn },
    content: [{ type: 'text' as const, text: 'DSH 重启后自动继续第 ' + turn + ' 轮任务。请核对已启动的命令、文件修改和其他结果未知的操作，确认实际进度后继续未完成的工作。' }],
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

  async function note(
    agent: Agent, turn: number, route: RequestRoute, inputIds: ReadonlySet<string>,
    attemptedInputIds: readonly string[], signal: AbortSignal, predecessor?: RestartRecord,
  ) {
    // Continuable child Sessions are activated by DSH's subagent manager.
    if (agent.session.header.origin === 'subagent') return
    const current = read(agent.id, turn)
    const previous = current ?? predecessor
    if (!current && !await ctx.sessions.flush(agent.session)) return
    signal.throwIfAborted()
    await turns.put(key(agent.id, turn), {
      profile, owner, sessionId: agent.id, turn, ...route,
      inputIds: [...new Set([...(previous?.inputIds ?? []), ...inputIds])],
      attemptedInputIds: [...new Set([...(previous?.attemptedInputIds ?? []), ...attemptedInputIds])],
    })
    if (predecessor && predecessor.turn !== turn) await remove(agent.id, predecessor.turn)
  }

  async function wake(record: RestartRecord, resolveAgent: ResolveAgent, accepts: (provider: string) => boolean, signal: AbortSignal) {
    const { sessionId, turn } = record
    const id = SessionId(sessionId)
    const archived = () => (ctx.get('workspaceRegistry') as { archivedSessionIds: readonly SessionId[] } | undefined)
      ?.archivedSessionIds.includes(id)
    if (archived()) { await remove(id, turn); return }
    const result = await resolveAgent(id)
    if (signal.aborted) return
    if ('error' in result) {
      if (result.error.code === 'session/not-found') await remove(id, turn)
      else ctx.logger.warn('dsh-acp: 重启后无法打开会话 ' + id, result.error)
      return
    }
    const { agent } = result
    const { session } = agent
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
    const canWake = () => agent.status === 'idle' && !archived() && accepts(agent.model.current()?.provider ?? record.provider)
    if (!canWake()) return
    // An admitted recovery turn can itself be interrupted before its first ACP request.
    // A parked delivery instead keeps the same identity when waking the restored inbox.
    const wakeId = admitted ? randomUUID() : record.wakeId ?? randomUUID()
    if (wakeId !== record.wakeId) await turns.put(key(id, turn), { ...record, wakeId })
    if (signal.aborted || !canWake() || ctx.agents.turnBoundaryOf(session).lastTurn !== boundary.lastTurn) return
    const parked = parkedMessage(wakeId)
    if (parked) agent.inbox.remove(parked.id)
    const message = parked ?? recoveryMessage(turn, wakeId)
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
    read, note, recover,
    async end(sessionId: string, turn: number, reason: TurnEndReason) {
      if (!interruptedByHost(reason) && read(sessionId, turn)) await remove(sessionId, turn)
    },
  }
}

export type RestartRecovery = Awaited<ReturnType<typeof openRestartRecovery>>
