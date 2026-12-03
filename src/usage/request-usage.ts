import type { Context } from '@deepseek-ai/cordis'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import { pluginRecordOf, type Session } from '@deepseek-ai/dsh-session'
import type { BackendPromptResponse } from '../acp/backend.js'
import { resolvePluginRecordWriter } from '../dsh/plugin-records.js'
import type { Route } from '../options/options.js'
import { completedRequestUsage } from './tokens.js'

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

export async function openRequestUsageLog(ctx: Context, session: Session, route: Route, turn: number, step: number) {
  const append = await resolvePluginRecordWriter(ctx, session)
  const recorded = new Set<string>()
  for (const event of session.snapshotEvents()) {
    const entry = pluginRecordOf(event)
    if (entry?.type !== requestUsageRecord || !entry.data || typeof entry.data !== 'object') continue
    if ('provider' in entry.data && entry.data.provider === route.provider
      && 'requestId' in entry.data && typeof entry.data.requestId === 'string') recorded.add(entry.data.requestId)
  }
  return (
    response: Pick<BackendPromptResponse, 'requestId' | 'responseModel' | 'tools'>, usage: TokenUsage, purpose: RequestUsage['purpose'],
    granularity: RequestUsage['granularity'] = 'prompt',
  ): void => {
    const { requestId, responseModel, tools } = response
    if (!requestId || recorded.has(requestId)) return
    try {
      const { provider, model } = route
      append(session, requestUsageRecord, {
        provider, model, requestId, turn, step, purpose, granularity, usage,
        ...(responseModel && { responseModel }),
        ...(tools?.length && { tools }),
      })
      recorded.add(requestId)
    } catch (error) {
      ctx.logger.warn('dsh-acp: 无法记录 ACP 请求用量', error)
    }
  }
}

const usageFields = [
  'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens', 'totalTokens',
] as const

export function reconciledRequests(response: BackendPromptResponse, summary: TokenUsage) {
  const observed = completedRequestUsage(response.requests ?? [])
  if (!observed || summary.totalTokens === undefined
    || usageFields.some(field => (observed.total[field] ?? 0) !== (summary[field] ?? 0))) return
  return observed.requests
}
