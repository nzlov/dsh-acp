import type { AvailableCommand } from '@agentclientprotocol/sdk'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import type { CommandRuntime } from '@deepseek-ai/dsh-commands'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import { matchesRoute, type Route } from '../options/options.js'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'acp-command': { kind: 'acp-command'; provider: string; model: string; name: string }
  }
}

type InspectCommands = (
  agent: Agent, route: Route, signal: AbortSignal,
) => Promise<readonly AvailableCommand[] | undefined> | undefined

interface MenuCommand {
  original: string
  description: string
  hint?: string
}

interface Binding {
  agent: Agent
  route: Route
  probe: AbortController
  snapshot: readonly AvailableCommand[]
  registered: Map<string, MenuCommand & { remove(): void }>
  registry?: CommandRuntime
  fiber?: Fiber
}

const legalName = /^[a-z][a-z0-9_-]*$/u
// The Web composer owns /model and /file and attaches a picker to /permission by name.
const webNames = ['model', 'file', 'permission']

function menuCommands(binding: Binding, registry: CommandRuntime): Map<string, MenuCommand> {
  const taken = new Set(webNames)
  for (const command of registry.list(binding.agent)) {
    if (!binding.registered.has(command.name)) taken.add(command.name)
  }
  const pending = new Map<string, MenuCommand>()
  for (const command of binding.snapshot) {
    if (!command.name.trim() || pending.has(command.name)) continue
    pending.set(command.name, {
      original: command.name,
      description: command.description.trim() ? command.description : `/${command.name}`,
      ...(command.input != null && { hint: command.input.hint.trim() ? command.input.hint : '参数' }),
    })
  }

  const desired = new Map<string, MenuCommand>()
  // Reserve available native spellings before assigning aliases, including an advertised /acp-compact.
  for (const [name, command] of pending) {
    if (legalName.test(name) && !taken.has(name)) {
      desired.set(name, command)
      taken.add(name)
      pending.delete(name)
    }
  }
  // Keep an existing alias when another command with the same normalized spelling disappears.
  for (const [alias, old] of binding.registered) {
    const command = pending.get(old.original)
    if (!command || taken.has(alias)) continue
    desired.set(alias, command)
    taken.add(alias)
    pending.delete(old.original)
  }
  for (const name of [...pending.keys()].sort()) {
    const slug = name.toLowerCase().replace(/[^a-z0-9_-]+/gu, '-').replace(/^-+|-+$/gu, '')
    const base = `acp-${slug || 'command'}`
    let alias = base
    for (let i = 2; taken.has(alias); i++) alias = `${base}-${i}`
    desired.set(alias, pending.get(name)!)
    taken.add(alias)
  }
  return desired
}

export function installAcpCommands(
  ctx: Context, inspect: InspectCommands,
): (agent: Agent, route: Route, commands: readonly AvailableCommand[]) => void {
  const bindings = new Map<Agent, Binding>()
  let closed = false

  function isCurrent(binding: Binding): boolean {
    const { agent, route } = binding
    return bindings.get(agent) === binding && ctx.agents.get(agent.id) === agent && matchesRoute(agent.model.current(), route)
  }

  function publish(binding: Binding): void {
    const { registry, registered, route } = binding
    if (!registry || !isCurrent(binding)) return
    const desired = menuCommands(binding, registry)
    for (const [name, old] of registered) {
      const next = desired.get(name)
      if (next?.original === old.original && next.description === old.description && next.hint === old.hint) continue
      registered.delete(name)
      old.remove()
    }
    for (const [name, command] of desired) {
      if (registered.has(name)) continue
      const remove = registry.register({
        name, description: command.description,
        ...(command.hint !== undefined && { input: { hint: command.hint, attachments: true } }),
        handler: ({ agent, rawInput, attachments, signal }) => {
          signal.throwIfAborted()
          if (agent !== binding.agent || !isCurrent(binding) || registered.get(name)?.original !== command.original) {
            return { kind: 'error', text: `当前会话不再提供 /${name}` }
          }
          agent.followup(createUserMessage({
            source: { kind: 'acp-command', provider: route.provider, model: route.model, name: command.original },
            content: [{ type: 'text', text: `/${command.original}${rawInput}` }, ...attachments],
          }))
          return { kind: 'success' }
        },
      })
      registered.set(name, { ...command, remove })
    }
  }

  function release(agent: Agent): void {
    const binding = bindings.get(agent)
    if (!binding) return
    bindings.delete(agent)
    binding.probe.abort()
    for (const command of binding.registered.values()) command.remove()
    binding.registered.clear()
    if (binding.fiber) {
      void Promise.resolve(binding.fiber.dispose()).catch(error => ctx.logger.warn('dsh-acp: command scope disposal failed', error))
    }
  }

  async function discover(binding: Binding): Promise<void> {
    const { signal } = binding.probe
    try {
      // Even a synchronous inspect implementation stays outside the creation or selection callback.
      await Promise.resolve()
      if (signal.aborted || !isCurrent(binding)) return
      const commands = await inspect(binding.agent, binding.route, signal)
      if (commands === undefined || signal.aborted || !isCurrent(binding)) return
      binding.snapshot = commands
      publish(binding)
    } catch (error) {
      if (!signal.aborted) ctx.logger.debug('dsh-acp: command discovery failed', error)
    }
  }

  function select(agent: Agent, route: Route | undefined, probe = true): Binding | undefined {
    const previous = bindings.get(agent)
    if (previous && route && matchesRoute(previous.route, route)) return previous
    release(agent)
    if (closed || !route?.provider.startsWith('acp-')) return
    const binding: Binding = {
      agent, route: { provider: route.provider, model: route.model },
      probe: new AbortController(), snapshot: [], registered: new Map(),
    }
    bindings.set(agent, binding)
    // commands.register derives scope from its caller. An injected child preserves this agent's scope.
    const fiber = agent.ctx.inject(['commands'], scoped => {
      if (bindings.get(agent) !== binding) return
      binding.registry = scoped.commands
      scoped.effect(() => () => {
        binding.registry = undefined
        binding.registered.clear()
      }, 'dsh-acp: detach command registry')
      publish(binding)
    })
    binding.fiber = fiber
    void Promise.resolve(fiber).catch(error => ctx.logger.warn('dsh-acp: command scope unavailable', error))
    if (probe) void discover(binding)
    return binding
  }

  function followSelection(agent: Agent, route?: Route): void {
    try {
      select(agent, route ?? agent.model.current())
    } catch (error) {
      ctx.logger.warn('dsh-acp: could not install commands for agent', error)
    }
  }

  function followLiveAgents(): void {
    for (const agent of ctx.agents.list()) followSelection(agent)
  }

  ctx.on('agent/created', ({ agent }) => {
    followSelection(agent)
    return undefined
  })
  ctx.on('agent/disposed', ({ agent }) => release(agent))
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'model/selection' && event.type !== 'request/header') return
    const agent = ctx.agents.get(session.id)
    if (agent?.session === session) followSelection(agent, event.type === 'model/selection' ? event.data : undefined)
  })
  // A blank Web session follows changes to the profile default without appending a local model/selection.
  ctx.events.on('settings/document-updated', followLiveAgents)
  ctx.on('agent/pre-step', async ({ messages, modelSelection }, next): Promise<PreStepDecision> => {
    const stale = (message: UserMessage) => message.source.kind === 'acp-command' && !matchesRoute(message.source, modelSelection)
    if (!messages.some(stale)) return next()
    if (messages.every(stale)) return { kind: 'reject' }
    // A queued command may share admission with unrelated steering. Preserve the other messages.
    const decision = await next()
    return decision.kind === 'reject' ? decision : { ...decision, messages: decision.messages.filter(message => !stale(message)) }
  }, { prepend: true })
  ctx.effect(() => () => {
    closed = true
    for (const agent of bindings.keys()) release(agent)
  }, 'dsh-acp: release command scopes')
  followLiveAgents()

  return (agent, route, commands) => {
    if (closed || ctx.agents.get(agent.id) !== agent || !matchesRoute(agent.model.current(), route)) return
    try {
      const binding = select(agent, route, false)
      if (!binding) return
      binding.probe.abort()
      binding.snapshot = commands
      publish(binding)
    } catch (error) {
      ctx.logger.warn('dsh-acp: could not publish session commands', error)
    }
  }
}
