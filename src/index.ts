import type { Context } from '@deepseek-ai/cordis'
import type { AdapterRegistrationHandle } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import type { BackendQuota } from './acp/backend.js'
import { Config } from './config.js'
import { openAcpAgentConfigStore } from './dsh/agent-config-store.js'
import { installAcpCommands } from './dsh/commands.js'
import { AcpOptionsController } from './dsh/options-controller.js'
import { optionRemote } from './dsh/options-remote.js'
import { AcpQuotaController } from './dsh/quota-controller.js'
import { AcpSettingsController } from './dsh/settings-controller.js'
import { acpSettingsRemoteDescriptor } from './dsh/settings-remote.js'
import { AcpChildSessionController } from './dsh/child-session-controller.js'
import { childSessionRemote } from './dsh/child-session-remote.js'
import { installSubagentStop } from './dsh/subagent-stop.js'
import { openOptionStore } from './options/option-store.js'
import { installReasoningMemory } from './options/reasoning-memory.js'
import { AcpAdapter } from './session/adapter.js'
import { openChildSessionStore } from './session/child-sessions.js'
import { openContinuationStore } from './session/continuation-store.js'
import { openRestartRecovery, type RestartRecovery } from './session/restart-recovery.js'
import { installToolReceipts } from './session/tool-receipt.js'
import { installSteering } from './session/steering.js'
import { acpContextProjection } from './usage/context-projection.js'
import { acpCostProjection } from './usage/live-usage.js'

export { Config }
export const name = 'dsh-acp'
export const inject = ['llm', 'agents', 'sessions']

export async function apply(ctx: Context, config: Config): Promise<void> {
  const hasStorage = ctx.get('storageDomain') !== undefined
  const adapter = new AcpAdapter(ctx, hasStorage ? { ...config, agents: [] } : config)
  installToolReceipts(ctx, adapter.router)
  installSteering(ctx, adapter.router)
  let registrationHandle: AdapterRegistrationHandle | undefined
  function syncLlmProviders(activeProviders: string[]) {
    if (registrationHandle) registrationHandle.replace(activeProviders)
    else if (activeProviders.length > 0) registrationHandle = ctx.llm.registerAdapter(activeProviders, adapter)
  }
  ctx.effect(() => async () => {
    registrationHandle?.()
    await adapter.router.dispose()
  }, 'dsh-acp: release providers and active turns')
  if (!hasStorage) syncLlmProviders([...adapter.routes.keys()])
  ctx.inject(['subagents'], scope => {
    installSubagentStop(scope, provider => adapter.routes.has(provider))
  })
  ctx.inject(['commands'], scope => {
    const update = installAcpCommands(scope, (agent, route, signal) => adapter.discoverCommands(agent, route, signal))
    scope.effect(() => {
      adapter.updateCommands = update
      return () => { adapter.updateCommands = undefined }
    }, 'dsh-acp: publish session commands')
  })
  ctx.inject(['sessionProjections'], async scope => {
    await scope.sessionProjections.register(acpContextProjection)
    await scope.sessionProjections.register(acpCostProjection)
    await installReasoningMemory(scope, provider => adapter.routes.get(provider)?.backend, () => adapter.optionStore)
  })
  ctx.on('agent/created', ({ agent, source }) => {
    if (source !== 'startup') adapter.restoreContextWindows(agent)
    return undefined
  })
  const managed = ctx.inject(['storageDomain'], async scope => {
    const agentConfigStore = await openAcpAgentConfigStore(scope)
    await scope.plugin(AcpSettingsController, {
      configAgents: config.agents, store: agentConfigStore, adapter, syncLlmProviders,
    }).await()
    const store = await openContinuationStore(scope)
    scope.effect(() => {
      adapter.continuationStore = store
      return () => { adapter.continuationStore = undefined }
    }, 'dsh-acp: persist continuation checkpoints')
    const recovery = await openRestartRecovery(scope)
    scope.effect(() => {
      adapter.restartRecovery = recovery
      return () => { adapter.restartRecovery = undefined }
    }, 'dsh-acp: persist interrupted ACP turns')
    scope.inject(['sessionController', 'agentLoop'], web => {
      const controller = web.get('sessionController') as { resolveAgent?: Parameters<RestartRecovery['recover']>[0] } | undefined
      const resolveAgent = controller?.resolveAgent?.bind(controller)
      if (!resolveAgent) return
      web.effect(() => {
        const stop = new AbortController()
        void recovery.recover(resolveAgent, provider => adapter.routes.has(provider), stop.signal)
          .catch(error => web.logger.warn('dsh-acp: 无法读取重启恢复记录', error))
        return () => stop.abort()
      }, 'dsh-acp: recover ACP turns after restart')
    })
  })
  ctx.inject(['storageDomain'], async scope => {
    const store = await openOptionStore(scope)
    scope.effect(() => {
      adapter.optionStore = store
      return () => { adapter.optionStore = undefined }
    }, 'dsh-acp: route option selections')
    scope.inject(['typert', 'sessionController'], remoteScope => {
      remoteScope.plugin(AcpOptionsController, {
        store,
        async inspect(selection, cwd, signal) {
          const route = adapter.routes.get(selection.provider)
          return route && (await route.backend.inspect(selection.model, signal, cwd)).options
        },
      })
    })
  })
  ctx.inject(['storageDomain'], async scope => {
    const store = await openChildSessionStore(scope)
    scope.effect(() => {
      adapter.childSessionStore = store
      return () => { adapter.childSessionStore = undefined }
    }, 'dsh-acp: persist ACP child sessions')
    scope.inject(['typert', 'sessionController'], remoteScope => {
      remoteScope.plugin(AcpChildSessionController, {
        store, backendFor: provider => adapter.routes.get(provider)?.backend,
        activeSession: (hostId, provider, sessionId) => adapter.router.backendSession(hostId, provider, sessionId),
      })
    })
  })
  ctx.inject(['typert'], remoteScope => {
    const manifest = {
      package: 'dsh-acp', face: 'host' as const, schemas: [], model: { services: [], events: [], objects: [] },
      invocations: [...optionRemote.descriptors, ...childSessionRemote.descriptors, ...acpSettingsRemoteDescriptor.descriptors],
    }
    const registry = remoteScope.typert as typeof remoteScope.typert & { register(contribution: typeof manifest): void }
    registry.register(manifest)
    remoteScope.plugin(AcpQuotaController, {
      quotaFor: provider => adapter.routes.get(provider)?.backend.quota,
    })
  })
  const turnQuotas = new WeakMap<Session, Set<BackendQuota>>()
  ctx.on('session/event', (session, event) => {
    if (event.type === 'assistant/message' || event.type === 'assistant/attempt') {
      // Request context is retained across turns, so only sample it when a request settles.
      const provider = session.requestContext()?.provider
      const quota = provider && adapter.routes.get(provider)?.backend.quota
      if (quota) {
        const quotas = turnQuotas.get(session) ?? new Set<BackendQuota>()
        quotas.add(quota)
        turnQuotas.set(session, quotas)
      }
      return
    }
    if (event.type === 'model/selection' || event.type === 'approval/policy' || String(event.type) === 'permission/preset') {
      void adapter.router.discardIdle(session.id)
      return
    }
    if (event.type !== 'turn/end') return
    for (const quota of turnQuotas.get(session) ?? []) quota.invalidate()
    turnQuotas.delete(session)
    void adapter.restartRecovery?.end(session.id, event.data.turn, event.data.reason)
      .catch(error => ctx.logger.warn('dsh-acp: 无法清理重启恢复记录', error))
    void adapter.router.endTurn(session.id, event.data.turn, event.data.reason.kind === 'completed')
  })
  ctx.on('session/disposed', session => {
    void adapter.router.discardIdle(session.id)
    void adapter.router.stop(session.id)
  })
  if (hasStorage) await managed.await()
}
