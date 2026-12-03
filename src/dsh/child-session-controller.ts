import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { AgentBackend, BackendSession } from '../acp/backend.js'
import {
  childSessionViewPageSchema, childSessionViewSummarySchema, type BackendChildHistoryEntry,
  type ChildSessionQuery, type ChildSessionViewPage, type ChildSessionViewSummary,
} from '../acp/child-session.js'
import type { ChildSessionStore } from '../session/child-sessions.js'

interface Config {
  store: ChildSessionStore
  backendFor(provider: string): AgentBackend | undefined
  activeSession?(hostId: string, provider: string, sessionId: string): BackendSession | undefined
}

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

function historyView({ id, kind, data }: BackendChildHistoryEntry): ChildSessionViewPage['entries'][number] {
  const role = data.role === 'user' || userKinds.has(kind) ? 'user'
    : data.role === 'assistant' || assistantKinds.has(kind) ? 'assistant'
    : data.role === 'tool' || toolKinds.has(kind) ? 'tool' : undefined
  const calls = Array.isArray(data.tool_calls) ? data.tool_calls : []
  const fragments = [data.text, data.content, data.message, data.command, data.aggregatedOutput, data.output, data.result]
    .map(contentText)
  for (const value of calls) {
    const name = object(value)?.name
    if (typeof name === 'string') fragments.push(name)
  }
  const tool = role === 'tool' ? contentText(data.tool ?? data.name) : ''
  return { id, kind, ...(role && { role }), ...(tool && { tool }), text: [...new Set(fragments.filter(Boolean))].join('\n') }
}

export class AcpChildSessionController extends TypertRemoteService {
  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'acpChildSession')
  }

  @Remote({ resources: { session: (sessionId: SessionId) => sessionId } })
  list(sessionId: SessionId, signal: AbortSignal): ChildSessionViewSummary[] {
    signal.throwIfAborted()
    return this.config.store.list(sessionId).map(summary => childSessionViewSummarySchema.parse(summary))
  }

  @Remote({ resources: { session: (sessionId: SessionId) => sessionId } })
  async read(sessionId: SessionId, query: ChildSessionQuery, signal: AbortSignal): Promise<ChildSessionViewPage | null> {
    const page = await this.config.store.read(sessionId, query, signal, async ({ owner, reference }) => {
      const backend = this.config.backendFor(owner.provider)
      if (backend?.fingerprint !== owner.backend) return
      const active = this.config.activeSession?.(sessionId, owner.provider, owner.parentId)
      const snapshot = await active?.readChildSession?.(reference, signal)
      if (snapshot) return snapshot
      return backend.readChildSession?.(owner.parentId, reference, owner.cwd, signal)
    })
    return page && childSessionViewPageSchema.parse({ ...page, entries: page.entries.map(historyView) })
  }
}
