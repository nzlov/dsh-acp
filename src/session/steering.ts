import type { Context } from '@deepseek-ai/cordis'
import { matchesRoute } from '../options/options.js'
import type { SessionRouter } from './turn.js'

const steerSources = new Set(['user', 'user-question-reply', 'agent-message', 'subagent-settled'])

export function installSteering(ctx: Context, router: SessionRouter) {
  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    if (!steerSources.has(message.source.kind)) return
    const run = router.get(agent.id)
    const queued = () => agent.inbox.nextStep.some(item => item.id === message.id)
    if (!run || !queued()) return
    // Other inbox listeners can remove a stopped child's settlement synchronously.
    queueMicrotask(() => {
      if (ctx.agents.get(agent.id) !== agent || agent.status !== 'running' || !queued()
        || router.get(agent.id) !== run || run.signal.aborted) return
      const boundary = ctx.agents.turnBoundaryOf(agent.session)
      if (boundary.openTurnStartSeq === null || boundary.lastTurn !== run.number) return
      const selection = agent.model.current()
      if (!matchesRoute(agent.session.requestContext(), run) || !matchesRoute(selection, run)
        || selection?.reasoningEffort !== run.effort) return
      run.steer(message.id)
    })
  })
}
