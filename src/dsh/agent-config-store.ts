import type { Context } from '@deepseek-ai/cordis'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import { normalizeAgentConfig, type AgentConfig } from '../config.js'
import {
  acpAgentIdSchema, acpAgentOverrideSchema, acpCustomAgentSchema, acpManagedAgentSaveInputSchema,
  type AcpManagedAgentSaveInput, type AcpManagedAgentView, type AcpSettingsListResponse,
} from './settings-remote.js'

export interface DiscoveredAcpAgentLike {
  id: string
  displayName: string
  detected: boolean
  command: string
  resolvedPath?: string
  args: readonly string[]
  candidateCommands: readonly string[]
  needsPermissionMappingHint: boolean
}

export interface AcpAgentSources {
  configAgents: readonly AgentConfig[]
  discoveredAgents: readonly DiscoveredAcpAgentLike[]
}

export type StoredAcpAgentOverride = z.infer<typeof acpAgentOverrideSchema>
export type StoredCustomAcpAgent = z.infer<typeof acpCustomAgentSchema>

const stateSchema = z.strictObject({
  overrides: z.record(acpAgentIdSchema, acpAgentOverrideSchema),
  customAgents: z.record(acpAgentIdSchema, acpCustomAgentSchema),
  injectDshPrompt: z.boolean().optional(),
}).refine(state => Object.entries(state.customAgents).every(([id, agent]) => id === agent.id), {
  path: ['customAgents'],
  message: '自定义 ACP 程序的记录键必须与 ID 一致',
})
export type StoredAcpAgentConfigState = z.infer<typeof stateSchema>

const spec = defineDomain({
  name: 'dsh_acp_agent_config',
  version: 1,
  layout: 'per-record',
  tables: { settings: domainTable<string, StoredAcpAgentConfigState>(stateSchema) },
})

export function resolveManagedAcpAgents({
  configAgents, discoveredAgents, state,
}: AcpAgentSources & { state: StoredAcpAgentConfigState }): Pick<AcpSettingsListResponse, 'autoDiscoveryActive' | 'items'> & {
  activeAgents: AgentConfig[]
} {
  const autoDiscoveryActive = configAgents.length === 0
  const configured = new Map(configAgents.map(agent => [agent.id, agent]))
  const items: AcpManagedAgentView[] = []
  const activeAgents: AgentConfig[] = []

  function add(base: AgentConfig, source: AcpManagedAgentView['source'], enabled: boolean, discovered?: DiscoveredAcpAgentLike) {
    const { id } = base
    const override = source !== 'custom' && Object.hasOwn(state.overrides, id) ? state.overrides[id] : undefined
    const overridden = Object.fromEntries(Object.entries(override ?? {}).filter(([, value]) => value !== undefined))
    const config = normalizeAgentConfig({ ...base, ...overridden })
    enabled = override?.enabled ?? enabled
    const hasPermissionOptions = Object.keys(config.permissionOptions ?? {}).length > 0
    items.push({
      ...config, source, enabled,
      displayName: discovered?.displayName ?? id,
      ...(discovered && { detected: discovered.detected }),
      ...(discovered?.resolvedPath !== undefined && { resolvedPath: discovered.resolvedPath }),
      candidateCommands: [...(discovered?.candidateCommands ?? [])],
      needsPermissionMappingHint: !hasPermissionOptions && (discovered?.needsPermissionMappingHint ?? true),
      hasOverride: override !== undefined,
    })
    if (enabled && config.command.trim()) activeAgents.push(config)
  }

  const builtins = new Set<string>()
  for (const discovered of discoveredAgents) {
    const { id, command, args, detected } = discovered
    builtins.add(id)
    const agent = configured.get(id)
    if (agent) add(agent, 'config', true, discovered)
    else add({ id, command, args: [...args], env: {}, contextWindows: {} }, 'builtin', autoDiscoveryActive && detected, discovered)
  }
  for (const agent of configAgents) {
    if (!builtins.has(agent.id)) add(agent, 'config', true)
  }
  for (const agent of Object.values(state.customAgents)) {
    if (!builtins.has(agent.id) && !configured.has(agent.id)) add(agent, 'custom', agent.enabled)
  }
  return { autoDiscoveryActive, items, activeAgents }
}

function managedSource(id: string, { configAgents, discoveredAgents }: AcpAgentSources): 'config' | 'builtin' | undefined {
  if (configAgents.some(agent => agent.id === id)) return 'config'
  if (discoveredAgents.some(agent => agent.id === id)) return 'builtin'
}

export async function openAcpAgentConfigStore(ctx: Context) {
  const domain = await ctx.storageDomain.open(spec)
  const settings = domain.table('settings')
  const key = 'agents'
  let pending = Promise.resolve()
  let closing: Promise<void> | undefined

  function getState(): StoredAcpAgentConfigState {
    return stateSchema.parse(settings.get(key) ?? { overrides: {}, customAgents: {} })
  }

  function write(update: (state: StoredAcpAgentConfigState) => void): Promise<StoredAcpAgentConfigState> {
    if (closing) return Promise.reject(new Error('ACP 配置存储已关闭'))
    const operation = pending.then(async () => {
      const state = getState()
      update(state)
      const validated = stateSchema.parse(state)
      await settings.put(key, validated)
      return getState()
    })
    pending = operation.then(() => {}, () => {})
    return operation
  }

  function close(): Promise<void> {
    return closing ??= pending.then(() => domain.close())
  }
  ctx.effect(() => close, 'dsh-acp: close agent config store')

  return {
    getState,
    setPromptInjection(enabled: boolean): Promise<StoredAcpAgentConfigState> {
      return write(state => { state.injectDshPrompt = enabled })
    },
    // Save the complete override or custom record. Missing override fields inherit the base config.
    saveAgent(input: AcpManagedAgentSaveInput, sources: AcpAgentSources): Promise<StoredAcpAgentConfigState> {
      return write(state => {
        const entry = acpManagedAgentSaveInputSchema.parse(input)
        const managed = managedSource(entry.id, sources)
        if (entry.source === 'custom') {
          if (managed) throw new Error(`ACP 程序 ID ${entry.id} 已由插件配置或扫描项使用`)
          const { source: _source, ...agent } = entry
          state.customAgents[entry.id] = acpCustomAgentSchema.parse({
            ...agent, args: agent.args ?? [], env: agent.env ?? {}, contextWindows: agent.contextWindows ?? {},
          })
        } else {
          const { id, source, ...override } = entry
          if (managed !== source) throw new Error(`ACP 程序 ${id} 的配置来源已变更，请刷新列表`)
          state.overrides[id] = override
        }
      })
    },
    // Removing a built-in or configured entry clears its override.
    removeAgent(id: string, sources: AcpAgentSources): Promise<StoredAcpAgentConfigState> {
      return write(state => {
        acpAgentIdSchema.parse(id)
        if (managedSource(id, sources)) delete state.overrides[id]
        else {
          delete state.customAgents[id]
          delete state.overrides[id]
        }
      })
    },
    close,
  }
}

export type AcpAgentConfigStore = Awaited<ReturnType<typeof openAcpAgentConfigStore>>
