import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { acceptsOptionValue, optionView, type AcpOption, type OptionChange, type OptionView, type Route } from '../options/options.js'
import type { OptionStore } from '../options/option-store.js'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    'dsh-acp/option-unavailable': undefined
  }
}

interface Config {
  store: OptionStore
  inspect(route: Route, cwd: string | undefined, signal: AbortSignal): Promise<readonly AcpOption[] | undefined>
}

export class AcpOptionsController extends TypertRemoteService {
  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'acpOptions')
  }

  @Remote
  async list(agent: Agent, signal: AbortSignal): Promise<OptionView | null> {
    const route = agent.model.current()
    if (!route) return null
    const options = await this.config.inspect(route, agent.session.header.cwd, signal)
    return options ? optionView(route, options, this.config.store.read(agent.session.id, route)) : null
  }

  @Remote
  async select(agent: Agent, change: OptionChange, signal: AbortSignal): Promise<OptionView> {
    this.assertCurrent(agent, change)
    const options = await this.config.inspect(change, agent.session.header.cwd, signal)
    const option = options?.find(candidate => candidate.id === change.id)
    if (!options || !option || !acceptsOptionValue(option, change.value)) {
      throw new RemoteError('dsh-acp/option-unavailable', '当前模型不支持这个 ACP 配置值', undefined)
    }
    await this.config.store.save(agent.session.id, change, () => {
      signal.throwIfAborted()
      this.assertCurrent(agent, change)
    })
    return optionView(change, options, this.config.store.read(agent.session.id, change))
  }

  private assertCurrent(agent: Agent, route: Route): void {
    const current = agent.model.current()
    if (current?.provider !== route.provider || current.model !== route.model) {
      throw new RemoteError('dsh-acp/option-unavailable', '模型已切换，请重新选择 ACP 配置', undefined)
    }
  }
}
