import type { Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import { matchesRoute } from '../options/options.js'
import type { requestStep } from '../usage/request-usage.js'
import type { ActiveTurn, SessionRouter } from './turn.js'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'acp-tool-results': {
      kind: 'acp-tool-results'
      form: 'notice'
      summary: string
      requestId: string
      nextRequestId: string
      toolCallIds: string[]
    }
  }
}

// The backend already executed the tools and consumed their results. Tell the
// host about that handoff without scheduling those tools for a second execution.
export function injectToolReceipt(
  agent: Agent, run: ActiveTurn, { entry, link }: NonNullable<ReturnType<typeof requestStep>>,
  event: NonNullable<ActiveTurn['receipt']>['event'],
) {
  const summary = `ACP 下一次模型请求已收到 ${link.toolCallIds.length} 项工具结果。`
  const message = createUserMessage({
    source: {
      kind: 'acp-tool-results', form: 'notice', summary, requestId: entry.request.requestId,
      nextRequestId: link.nextRequestId, toolCallIds: [...link.toolCallIds],
    },
    content: [{ type: 'text', text: summary }],
  })
  agent.inject(message)
  run.receipt = {
    id: message.id, event,
    remove() {
      if (agent.inbox.nextStep.some(item => item.id === message.id)) agent.inbox.remove(message.id)
    },
  }
}

export function installToolReceipts(ctx: Context, router: SessionRouter) {
  ctx.on('agent/pre-step', async ({ agent, messages, modelSelection, turn }, next): Promise<PreStepDecision> => {
    if (!messages.some(message => message.source.kind === 'acp-tool-results')) return next()
    const run = router.get(agent.id)
    const expected = run && !run.signal.aborted && run.number === turn && matchesRoute(run, modelSelection)
      && run.effort === modelSelection.reasoningEffort ? run.receipt?.id : undefined
    const stale = (message: UserMessage) => message.source.kind === 'acp-tool-results' && message.id !== expected
    if (messages.every(stale)) return { kind: 'enter', messages: [] }
    const decision = await next()
    if (decision.kind === 'reject') return decision
    return { ...decision, messages: decision.messages.filter(message => !stale(message)) }
  }, { prepend: true })
}
