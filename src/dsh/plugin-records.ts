import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import * as sessionTypes from '@deepseek-ai/dsh-session'
import type * as sessionStore from '@deepseek-ai/dsh-session-store'

type PluginRecords = Pick<typeof sessionStore, 'appendPluginRecord' | 'pluginRecordOf'>

export async function resolvePluginRecords(ctx: Context): Promise<PluginRecords> {
  const { installAnchor } = (ctx.get('profileContext') as { installAnchor?: string } | undefined) ?? {}
  // A linked plugin may have a second copy of the store. The writer belongs to the host's Session class.
  const resolveHost = createRequire(installAnchor ?? import.meta.url)
  const session = (installAnchor
    ? await import(pathToFileURL(resolveHost.resolve('@deepseek-ai/dsh-session')).href)
    : sessionTypes) as Partial<PluginRecords>
  if (session.appendPluginRecord && session.pluginRecordOf) {
    return { appendPluginRecord: session.appendPluginRecord, pluginRecordOf: session.pluginRecordOf }
  }
  // DSH 0.3.x moved both functions to its native Session Store package.
  return installAnchor
    ? import(pathToFileURL(resolveHost.resolve('@deepseek-ai/dsh-session-store')).href)
    : import('@deepseek-ai/dsh-session-store')
}
