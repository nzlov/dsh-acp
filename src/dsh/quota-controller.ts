import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { BackendQuota } from '../acp/backend.js'
import type { QuotaView } from '../usage/quota.js'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    'dsh-acp/quota-unavailable': undefined
  }
}

interface Config {
  quotaFor(provider: string): BackendQuota | undefined
}

export class AcpQuotaController extends TypertRemoteService {
  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'acpQuota')
  }

  @Remote
  async get(agent: Agent, refresh: boolean, signal: AbortSignal): Promise<QuotaView | null> {
    const route = agent.model.current()
    if (!route) return null
    const quota = this.config.quotaFor(route.provider)
    if (!quota) return null
    try {
      return await quota.read(refresh, signal)
    } catch (error) {
      signal.throwIfAborted()
      const message = error instanceof Error ? error.message : String(error)
      throw new RemoteError('dsh-acp/quota-unavailable', message, undefined)
    }
  }
}
