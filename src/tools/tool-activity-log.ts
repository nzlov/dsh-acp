import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import { appendPluginRecord, Session } from '@deepseek-ai/dsh-session'
import { toolActivityRecord, type DshToolActivityRecord } from './tool-activity-record.js'
import { trackToolActivity, type BackendToolCompatibility } from './tool-activity.js'

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    [toolActivityRecord]: DshToolActivityRecord
  }
}

async function toolActivityWriter(ctx: Context, session: Session): Promise<typeof appendPluginRecord> {
  if (session instanceof Session) return appendPluginRecord
  // Linked plugin worktrees may resolve their own copy of the Session class.
  // Its record writer can only access Session objects from the same module.
  const profile = ctx.get('profileContext') as { installAnchor?: string } | undefined
  if (profile?.installAnchor) {
    try {
      const resolveHost = createRequire(profile.installAnchor)
      const url = pathToFileURL(resolveHost.resolve('@deepseek-ai/dsh-session'))
      const host = await import(url.href) as typeof import('@deepseek-ai/dsh-session')
      return host.appendPluginRecord
    } catch {
      // The journal write will report its failure and the replay trace still records the tools.
    }
  }
  return appendPluginRecord
}

export async function openToolActivityLog(
  ctx: Context, session: Session, turn: number, bridge: string | undefined, compatibility: BackendToolCompatibility,
) {
  const append = await toolActivityWriter(ctx, session)
  const prefix = randomUUID()
  let prompt = 0
  let failed = false
  const observer = trackToolActivity(compatibility, bridge, activity => {
    try {
      append(session, toolActivityRecord, { id: `${prefix}:${prompt}:${activity.id}`, turn, activity })
    } catch (error) {
      if (!failed) ctx.logger.warn('dsh-acp: 无法记录 ACP 工具过程', error)
      failed = true
    }
  })
  return {
    ...observer,
    finishPrompt() {
      observer.finishPrompt()
      prompt++
    },
    get complete() { return !failed },
  }
}
