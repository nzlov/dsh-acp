import type { Context } from '@deepseek-ai/cordis'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import type { BackendPromptResponse } from '../acp/backend.js'
import { resolvePluginRecords } from '../dsh/plugin-records.js'
import type { Route } from '../options/options.js'
import { combinePromptUsage, completedRequestUsage, subtractPromptUsage, turnUsage } from './tokens.js'

const requestUsageRecord = 'plugin:dsh-acp/request-usage'

type RequestUsage = Route & {
  requestId: string
  turn: number
  step: number
  purpose: 'prompt' | 'compaction'
  granularity: 'request' | 'step' | 'prompt'
  usage: TokenUsage
  responseModel?: string
  tools?: BackendPromptResponse['tools']
}

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    [requestUsageRecord]: RequestUsage
  }
}

type ObservedUsage = NonNullable<ReturnType<typeof completedRequestUsage>>
type UsageEntry = ObservedUsage['requests'][number]

export async function openRequestUsageLog(ctx: Context, session: Session, route: Route, turn: number, step: number) {
  const { appendPluginRecord, pluginRecordOf } = await resolvePluginRecords(ctx)
  const recorded = new Map<string, TokenUsage>()
  for (const event of session.snapshotEvents()) {
    const entry = pluginRecordOf(event)
    if (entry?.type !== requestUsageRecord || !entry.data || typeof entry.data !== 'object') continue
    if ('provider' in entry.data && entry.data.provider === route.provider
      && 'requestId' in entry.data && typeof entry.data.requestId === 'string'
      && 'usage' in entry.data && entry.data.usage && typeof entry.data.usage === 'object'
      && 'inputTokens' in entry.data.usage && typeof entry.data.usage.inputTokens === 'number'
      && 'outputTokens' in entry.data.usage && typeof entry.data.usage.outputTokens === 'number') {
      if (!recorded.has(entry.data.requestId)) recorded.set(entry.data.requestId, entry.data.usage as TokenUsage)
    }
  }
  const record = (
    response: Pick<BackendPromptResponse, 'requestId' | 'responseModel' | 'tools'>, usage: TokenUsage, purpose: RequestUsage['purpose'],
    granularity: RequestUsage['granularity'] = 'prompt',
  ): void => {
    const { requestId, responseModel, tools } = response
    if (!requestId || recorded.has(requestId)) return
    try {
      const { provider, model } = route
      appendPluginRecord(session, requestUsageRecord, {
        provider, model, requestId, turn, step, purpose, granularity, usage,
        ...(responseModel && { responseModel }),
        ...(tools?.length && { tools }),
      })
      recorded.set(requestId, usage)
    } catch (error) {
      ctx.logger.warn('dsh-acp: 无法记录 ACP 请求用量', error)
    }
  }
  return Object.assign(record, { recorded: (requestId: string) => recorded.get(requestId) })
}

const usageFields = [
  'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens', 'totalTokens',
] as const

export function reconciledRequests(response: BackendPromptResponse, summary: TokenUsage) {
  const observed = completedRequestUsage(response.requests ?? [])
  if (!observed || summary.totalTokens === undefined || !sameUsage(observed.total, summary)) return
  return observed.requests
}

function sameUsage(left: TokenUsage, right: TokenUsage): boolean {
  return usageFields.every(field => (left[field] ?? 0) === (right[field] ?? 0))
}

type RequestUsageLog = Awaited<ReturnType<typeof openRequestUsageLog>>

// Only a consumed tool result establishes an external step. A completed batch
// must also account for the receiving request, including at a native handoff.
export function requestStep(pending: ObservedUsage | undefined, live: boolean) {
  const [entry, next] = pending?.requests ?? []
  const link = entry?.request.continuation
  if (!link || entry.request.granularity !== 'request' || !link.nextRequestId
    || link.nextRequestId === entry.request.requestId || !link.toolCallIds.length
    || (next ? next.request.requestId !== link.nextRequestId : !live)) return
  return { entry, link }
}

export class PromptRequestUsage {
  private readonly committed = new Map<string, TokenUsage>()
  private committedUsage?: TokenUsage
  missedBridge = false

  private has(requestId: string, log?: RequestUsageLog): boolean {
    return this.committed.has(requestId) || log?.recorded(requestId) !== undefined
  }

  pending(entries: readonly UsageEntry[] = [], log?: RequestUsageLog): ObservedUsage | undefined {
    return completedRequestUsage(entries.flatMap(({ request }) => this.has(request.requestId, log) ? [] : [request]))
  }

  atBridge(entries: readonly UsageEntry[], activityId?: string, log?: RequestUsageLog) {
    const links = activityId ? entries.filter(({ request }) => request.tools?.some(tool => tool.id === activityId)) : []
    const linked = links.length === 1 ? entries.indexOf(links[0]) : -1
    const request = entries[linked]?.request
    const handled = request !== undefined && this.has(request.requestId, log)
    // A late request can cross a host boundary. After a missed sample, require the ACP tool ID.
    const eligible = handled ? [] : linked >= 0
      ? (this.missedBridge ? [entries[linked]] : entries.slice(0, linked + 1))
      : activityId || this.missedBridge ? [] : entries
    return { handled, request, pending: this.pending(eligible, log) }
  }

  commit(entries: readonly UsageEntry[], log?: RequestUsageLog): void {
    for (const { request, usage } of entries) {
      if (this.has(request.requestId, log)) continue
      this.committed.set(request.requestId, usage)
      this.committedUsage = combinePromptUsage(this.committedUsage, usage)
      log?.(request, usage, 'prompt', request.granularity)
    }
  }

  settle(response: BackendPromptResponse, live?: ObservedUsage, log?: RequestUsageLog) {
    const observed = completedRequestUsage(response.requests ?? []) ?? live
    const summary = turnUsage(response.usage)
    const requests = summary ? reconciledRequests(response, summary) : observed?.requests
    if (requests && (!summary || requests.every(({ request, usage }) => {
      const previous = this.committed.get(request.requestId) ?? log?.recorded(request.requestId)
      return !previous || sameUsage(previous, usage)
    }))) {
      return { requests: this.pending(requests, log) }
    }
    let committed = this.committedUsage
    const observedIds = new Set([
      ...(response.requests?.map(request => request.requestId) ?? []),
      ...(live?.requests.map(({ request }) => request.requestId) ?? []),
    ])
    for (const id of observedIds) {
      const previouslyRecorded = log?.recorded(id)
      if (previouslyRecorded && !this.committed.has(id)) committed = combinePromptUsage(committed, previouslyRecorded)
    }
    const usage = subtractPromptUsage(summary, committed)
    return { usage: response.requestId && log?.recorded(response.requestId) ? undefined : usage }
  }
}
