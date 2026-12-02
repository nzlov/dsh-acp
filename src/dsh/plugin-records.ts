import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import { appendPluginRecord, Session } from '@deepseek-ai/dsh-session'

export async function resolvePluginRecordWriter(ctx: Context, session: Session): Promise<typeof appendPluginRecord> {
  if (session instanceof Session) return appendPluginRecord
  // A linked plugin can resolve a different module instance from the host's Session class.
  const profile = ctx.get('profileContext') as { installAnchor?: string } | undefined
  if (profile?.installAnchor) {
    try {
      const resolveHost = createRequire(profile.installAnchor)
      const url = pathToFileURL(resolveHost.resolve('@deepseek-ai/dsh-session'))
      const host = await import(url.href) as typeof import('@deepseek-ai/dsh-session')
      return host.appendPluginRecord
    } catch {
      // The caller reports failures if the local record writer cannot open this session.
    }
  }
  return appendPluginRecord
}
