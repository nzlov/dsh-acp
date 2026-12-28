import { randomUUID } from 'node:crypto'
import { createRequire, registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'

const toolRegistryPackages = {
  'dsh-tool-executor-native': 'dsh-tool-registry-native',
  'dsh-tool-executor-ptc': 'dsh-tool-registry-ptc',
}

export function useDshHost(hostLocation) {
  const requireHost = createRequire(hostLocation)
  return name => {
    const mapped = toolRegistryPackages[name]
    if (mapped) {
      try {
        return import(pathToFileURL(requireHost.resolve('@deepseek-ai/' + mapped)).href)
      } catch (error) {
        if (error?.code !== 'MODULE_NOT_FOUND') throw error
      }
    }
    return import(pathToFileURL(requireHost.resolve('@deepseek-ai/' + name)).href)
  }
}

export async function loadAcp(hostLocation, entry = 'index.js') {
  const requireHost = createRequire(hostLocation)
  const lib = new URL('../../lib/', import.meta.url)
  // Match the launcher: plugin peers come from the running host even when tests use a separate install.
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL?.startsWith(lib.href) && specifier.startsWith('@deepseek-ai/')) {
        return nextResolve(pathToFileURL(requireHost.resolve(specifier)).href, context)
      }
      return nextResolve(specifier, context)
    },
  })
  try {
    return await import(new URL(entry, lib).href)
  } finally {
    hooks.deregister()
  }
}

export function createDshAgent(ctx, options) {
  return ctx.agents.create({ sessionId: 'session-' + randomUUID(), ...options })
}

export async function installDshSessions(ctx, hostLocation, root) {
  const stock = useDshHost(hostLocation)
  const session = await stock('dsh-session')
  const persistence = await stock('dsh-session-persistence-jsonl')
  ctx.provide('profileContext', { installAnchor: hostLocation })
  if (session.default) {
    await ctx.plugin(session.default).await()
    await ctx.plugin(persistence, { root, compression: 'none' }).await()
  } else {
    const store = await stock('dsh-session-store')
    const data = await stock('dsh-session-data-persisted')
    await ctx.plugin(persistence, { root, compression: 'none' }).await()
    await ctx.plugin(data.default).await()
    await ctx.plugin(store.default).await()
  }
  const projections = await stock('dsh-session-projection')
  await ctx.plugin(projections.default).await()
}
