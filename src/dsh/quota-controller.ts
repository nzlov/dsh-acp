import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { BackendQuota } from '../acp/backend.js'
import type { QuotaView } from '../usage/quota.js'
import { quotaSelectionChanged } from './options-remote.js'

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
  async get(agent: Agent, refresh: boolean, provider: string | undefined, signal: AbortSignal): Promise<QuotaView | null> {
    const targetProvider = this.selectedProvider(agent)
    if (!targetProvider || (provider !== undefined && provider !== targetProvider)) throw this.selectionChanged()
    const quota = this.config.quotaFor(targetProvider)
    if (!quota) return null

    let view: QuotaView
    try {
      view = await quota.read(refresh, signal)
    } catch {
      signal.throwIfAborted()
      if (this.selectedProvider(agent) !== targetProvider) throw this.selectionChanged()
      throw new RemoteError('dsh-acp/quota-unavailable', 'Quota service unavailable', undefined)
    }
    signal.throwIfAborted()
    if (view.provider !== targetProvider || this.selectedProvider(agent) !== targetProvider) throw this.selectionChanged()
    return view
  }

  private selectedProvider(agent: Agent): string | undefined {
    const current = agent.model.current()
    if (current) return current.provider
    // The Web session controller uses this same default for blank Agents and the catalog.
    const defaults = this.ctx.get('agentDefaultModel') as { currentSelection(): { provider: string } | undefined } | undefined
    return defaults?.currentSelection()?.provider
  }

  private selectionChanged() {
    return new RemoteError(quotaSelectionChanged, 'The current ACP provider could not be confirmed', undefined)
  }
}
