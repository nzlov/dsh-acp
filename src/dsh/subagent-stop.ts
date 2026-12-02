import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SubagentRunInfo } from '@deepseek-ai/dsh-subagent'

interface ChildRun {
  root: Agent
  runId?: SubagentRunInfo['runId']
  stopped?: boolean
}

export function installSubagentStop(ctx: Context, accepts: (provider: string) => boolean): void {
  const children = new Map<SessionId, ChildRun>()
  const stoppedRoots = new WeakSet<Agent>()
  const notices = new WeakMap<Agent, Set<MessageId>>()
  const watching = new Map<Agent, { signal: AbortSignal; remove(): void }>()

  function rootOf(agent: Agent): Agent | undefined {
    try {
      return ctx.subagents.rootOf(agent)
    } catch {
      // A local Agent can be present during activation startup or teardown.
      return undefined
    }
  }

  function stopChild(id: SessionId, child: ChildRun): void {
    if (child.stopped) return
    child.stopped = true
    try {
      ctx.subagents.interrupt(id, { kind: 'ancestor', agent: child.root })
    } catch (error) {
      ctx.logger.warn('dsh-acp: 无法停止关联子会话 ' + id, error)
    }
  }

  function stopTree(root: Agent): void {
    if (stoppedRoots.has(root) || rootOf(root) !== root) return
    stoppedRoots.add(root)
    // The Agent registry also covers local children published before a plugin reload.
    for (const child of ctx.agents.list()) {
      if (child !== root && child.status === 'running' && !children.has(child.id) && rootOf(child) === root) {
        children.set(child.id, { root })
      }
    }
    for (const [id, child] of children) {
      if (child.root === root && ctx.agents.get(id)?.status !== 'idle') stopChild(id, child)
    }
  }

  function unwatch(agent: Agent): void {
    watching.get(agent)?.remove()
    watching.delete(agent)
  }

  ctx.on('subagent/start', info => {
    const agent = ctx.agents.get(info.local ? info.id : info.parentSessionId)
    const root = agent && rootOf(agent)
    if (!root) return
    const child: ChildRun = { root, runId: info.runId }
    children.set(info.id, child)
    if (!info.local && stoppedRoots.has(root)) stopChild(info.id, child)
  })
  ctx.on('subagent/end', info => {
    const child = children.get(info.id)
    if (child && (child.runId === undefined || child.runId === info.runId)) children.delete(info.id)
  })
  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    const source = message.source
    if (source.kind !== 'subagent-settled' || !children.get(source.senderSessionId)?.stopped) return
    // A settlement queued during cancellation could take the next turn ahead of user input.
    if (agent.status === 'running' && agent.inbox.remove(message.id)) return
    let pending = notices.get(agent)
    if (!pending) notices.set(agent, pending = new Set())
    pending.add(message.id)
  })
  ctx.on('agent/inbox/discarded', ({ agent, message }) => { notices.get(agent)?.delete(message.id) })

  ctx.on('agent/pre-step', async ({ agent, messages, signal, modelSelection }, next) => {
    if (agent.session.header.origin !== 'subagent' && accepts(modelSelection.provider)
      && watching.get(agent)?.signal !== signal) {
      unwatch(agent)
      const stop = () => { if (signal.reason?.kind === 'user') stopTree(agent) }
      watching.set(agent, { signal, remove: () => signal.removeEventListener('abort', stop) })
      signal.addEventListener('abort', stop, { once: true })
      if (signal.aborted) stop()
    }

    // A late settlement can already have reserved a wake for an idle recipient.
    const pending = notices.get(agent)
    const suppressed = messages.filter(message => pending?.delete(message.id))
    if (!suppressed.length) return next()
    if (suppressed.length === messages.length) return { kind: 'enter', messages: [] }
    const decision = await next()
    if (decision.kind === 'reject') return decision
    const ids = new Set(suppressed.map(message => message.id))
    return { ...decision, messages: decision.messages.filter(message => !ids.has(message.id)) }
  })

  ctx.on('session/event', (session, event) => {
    if (event.type !== 'turn/start' && event.type !== 'turn/end') return
    const agent = ctx.agents.get(session.id)
    if (!agent || agent.session !== session || session.header.origin === 'subagent') return
    if (event.type === 'turn/start') {
      stoppedRoots.delete(agent)
      return
    }
    const reason = event.data.reason
    const provider = agent.model.current()?.provider
    if (reason.kind === 'aborted' && reason.reason.kind === 'user'
      && (watching.has(agent) || (provider !== undefined && accepts(provider)))) stopTree(agent)
    unwatch(agent)
  })
  ctx.on('agent/disposed', ({ agent }) => { unwatch(agent) })
  ctx.effect(() => () => { for (const agent of watching.keys()) unwatch(agent) }, 'dsh-acp: release turn cancellation listeners')
}
