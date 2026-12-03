import type { BackendToolActivity } from './tool-activity.js'

export const toolActivityRecord = 'plugin:dsh-acp/tool-activity'

export interface DshToolActivityRecord {
  id: string
  turn: number
  activity: BackendToolActivity
  /** False retains a wrapped MCP activity emitted by the current observer. */
  mirrored?: boolean
}
