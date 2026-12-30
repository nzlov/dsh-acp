import { isDeepStrictEqual } from 'node:util'
import { Service, type Context } from '@deepseek-ai/cordis'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { discoverBuiltinAcpAgents, type DiscoveredAcpAgent } from '../acp/discovery.js'
import type { AgentConfig } from '../config.js'
import type { AcpAdapter } from '../session/adapter.js'
import {
  resolveManagedAcpAgents, type AcpAgentConfigStore, type AcpAgentSources, type StoredAcpAgentConfigState,
} from './agent-config-store.js'
import { ACP_SETTINGS_REMOTE_NAME, type AcpManagedAgentSaveInput, type AcpSettingsListResponse } from './settings-remote.js'

interface Config {
  configAgents: readonly AgentConfig[]
  store: AcpAgentConfigStore
  adapter: AcpAdapter
  syncLlmProviders(providers: string[]): void
}

export class AcpSettingsController extends TypertRemoteService {
  // Remote invocations get their own service view. They share this queue and discovery state.
  private readonly state = {
    pending: Promise.resolve(),
    discoveredAgents: undefined as DiscoveredAcpAgent[] | undefined,
    closed: false,
  }

  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, ACP_SETTINGS_REMOTE_NAME)
    ctx.effect(() => () => {
      this.state.closed = true
      return this.state.pending
    }, 'dsh-acp: drain settings updates')
  }

  async [Service.init](): Promise<void> {
    await this.scan()
  }

  @Remote
  list(signal: AbortSignal): Promise<AcpSettingsListResponse> {
    return this.enqueue(signal, () => this.resolve(this.config.store.getState(), this.state.discoveredAgents ?? []))
  }

  @Remote
  async refreshModels(id: string, signal: AbortSignal): Promise<number> {
    const provider = 'acp-' + id
    const { routes } = this.config.adapter
    const route = routes.get(provider)
    if (!route) throw new Error('ACP 程序未启用：' + id)
    const models = await route.backend.models(signal, true)
    signal.throwIfAborted()
    if (this.state.closed || route !== routes.get(provider)) throw new Error('ACP 程序配置已变更：' + id)
    this.ctx.emit('llm/models-updated', provider)
    return models.length
  }

  @Remote
  rescan(signal: AbortSignal): Promise<AcpSettingsListResponse> {
    return this.scan(signal)
  }

  @Remote
  setPromptInjection(enabled: boolean, signal: AbortSignal): Promise<AcpSettingsListResponse> {
    return this.enqueue(signal, async () => {
      const stored = await this.config.store.setPromptInjection(enabled)
      return this.resolve(stored, this.state.discoveredAgents ?? [])
    })
  }

  @Remote
  save(input: AcpManagedAgentSaveInput, signal: AbortSignal): Promise<AcpSettingsListResponse> {
    return this.mutate(input.id, signal, sources => this.config.store.saveAgent(input, sources))
  }

  @Remote
  remove(id: string, signal: AbortSignal): Promise<AcpSettingsListResponse> {
    return this.mutate(id, signal, sources => this.config.store.removeAgent(id, sources))
  }

  private scan(signal?: AbortSignal): Promise<AcpSettingsListResponse> {
    return this.enqueue(signal, async () => {
      const discoveredAgents = discoverBuiltinAcpAgents()
      const sync = !isDeepStrictEqual(this.state.discoveredAgents, discoveredAgents)
      const view = await this.resolve(this.config.store.getState(), discoveredAgents, sync)
      this.state.discoveredAgents = discoveredAgents
      return view
    })
  }

  private mutate(
    id: string, signal: AbortSignal, update: (sources: AcpAgentSources) => Promise<StoredAcpAgentConfigState>,
  ): Promise<AcpSettingsListResponse> {
    return this.enqueue(signal, async () => {
      const { store } = this.config
      const discoveredAgents = this.state.discoveredAgents ?? []
      const sources = this.sources(discoveredAgents)
      const previous = store.getState()
      const stored = await update(sources)
      try {
        return await this.resolve(stored, discoveredAgents, true)
      } catch (error) {
        // A rejected LLM registration leaves the old providers live. Restore the saved entry too.
        if (Object.hasOwn(previous.customAgents, id)) {
          await store.saveAgent({ source: 'custom', ...previous.customAgents[id] }, sources)
        } else if (Object.hasOwn(previous.overrides, id)) {
          const source = sources.configAgents.some(agent => agent.id === id) ? 'config' : 'builtin'
          await store.saveAgent({ source, id, ...previous.overrides[id] }, sources)
        } else {
          await store.removeAgent(id, sources)
        }
        throw error
      }
    })
  }

  private sources(discoveredAgents: readonly DiscoveredAcpAgent[]): AcpAgentSources {
    return { configAgents: this.config.configAgents, discoveredAgents }
  }

  private async resolve(
    state: StoredAcpAgentConfigState, discoveredAgents: readonly DiscoveredAcpAgent[], sync = false,
  ): Promise<AcpSettingsListResponse> {
    const { activeAgents, ...view } = resolveManagedAcpAgents({ ...this.sources(discoveredAgents), state })
    const { adapter, syncLlmProviders } = this.config
    adapter.promptInjectionOverride = state.injectDshPrompt
    if (sync) {
      const previous = Array.from(adapter.routes.values(), route => route.config)
      try {
        syncLlmProviders(await adapter.updateAgents(activeAgents))
      } catch (error) {
        await adapter.updateAgents(previous)
        throw error
      }
    }
    return { ...view, injectDshPrompt: adapter.injectDshPrompt }
  }

  private enqueue<T>(signal: AbortSignal | undefined, operation: () => Promise<T>): Promise<T> {
    const result = this.state.pending.then(() => {
      if (this.state.closed) throw new Error('ACP 设置服务已关闭')
      signal?.throwIfAborted()
      return operation()
    })
    this.state.pending = result.then(() => {}, () => {})
    return result
  }
}
