import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import { wrappedMcpArguments } from '../acp/tool-compat.js'
import { resolvePluginRecords } from '../dsh/plugin-records.js'
import { toolActivityRecord, type DshToolActivityRecord } from './tool-activity-record.js'
import { trackToolActivity, type BackendToolCompatibility } from './tool-activity.js'

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    [toolActivityRecord]: DshToolActivityRecord
  }
}

export async function openToolActivityLog(
  ctx: Context, session: Session, turn: number, bridge: string | undefined, compatibility: BackendToolCompatibility,
) {
  const { appendPluginRecord } = await resolvePluginRecords(ctx)
  const prefix = randomUUID()
  let prompt = 0
  let failed = false
  const observer = trackToolActivity(compatibility, bridge, (activity, mirrored) => {
    try {
      const content = activity.content?.map(block => {
        if (block.type !== 'session') return block
        const { logUri: _logUri, workspaceUris: _workspaceUris, ...reference } = block
        return reference
      })
      const bridgeMirror = mirrored ?? (wrappedMcpArguments(activity, bridge ?? 'dsh') ? false : undefined)
      appendPluginRecord(session, toolActivityRecord, {
        id: `${prefix}:${prompt}:${activity.id}`, turn, activity: { ...activity, ...(content && { content }) },
        ...(bridgeMirror !== undefined && { mirrored: bridgeMirror }),
      })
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
