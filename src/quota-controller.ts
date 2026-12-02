import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { AgentConfig } from './config.js'
import type { QuotaView } from './quota.js'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    'dsh-acp/quota-unavailable': undefined
  }
}

interface Config {
  resolveAgy(provider: string): AgentConfig | undefined
  read(provider: string, config: AgentConfig, refresh: boolean, signal: AbortSignal): Promise<QuotaView>
}

export class AcpQuotaController extends TypertRemoteService {
  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'acpQuota')
  }

  @Remote
  async get(agent: Agent, refresh: boolean, signal: AbortSignal): Promise<QuotaView | null> {
    const route = agent.model.current()
    if (!route) return null
    const agyConfig = this.config.resolveAgy(route.provider)
    if (!agyConfig) return null
    try {
      return await this.config.read(route.provider, agyConfig, refresh, signal)
    } catch (error) {
      signal.throwIfAborted()
      const message = error instanceof Error ? error.message : String(error)
      throw new RemoteError('dsh-acp/quota-unavailable', message, undefined)
    }
  }
}
