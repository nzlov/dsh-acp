import type { BackendChildSessionReference } from '../acp/child-session.js'

export type ToolActivityContent =
  | { type: 'text'; text: string }
  | { type: 'diff'; path: string; oldText?: string | null; newText: string }
  | { type: 'terminal'; terminalId: string }
  | ({ type: 'session'; historyKey?: string } & BackendChildSessionReference)

/** An activity patch. An omitted field keeps the last reported value. */
export interface BackendToolActivity {
  id: string
  name?: string
  title?: string
  kind?: string
  status?: 'pending' | 'in_progress' | 'completed' | 'failed'
  input?: unknown
  output?: unknown
  outputDelta?: string
  inputDetails?: { command?: string; workingDirectory?: string; filePath?: string }
  outputDetails?: { text?: string[]; exitCode?: number; signal?: string }
  content?: ToolActivityContent[]
  locations?: { path: string; line?: number }[]
}

export function mergeToolActivity(previous: BackendToolActivity | undefined, patch: BackendToolActivity): BackendToolActivity {
  const { outputDelta, ...fields } = patch
  const activity = { ...previous, ...fields }
  if (previous?.outputDetails || patch.outputDetails || outputDelta !== undefined) {
    activity.outputDetails = { ...previous?.outputDetails, ...patch.outputDetails }
    if (outputDelta !== undefined) {
      activity.outputDetails.text = [(previous?.outputDetails?.text?.join('') ?? '') + outputDelta]
    }
  }
  return activity
}

type NativeCall = { name: string; args: Record<string, unknown> }

export interface BackendToolCompatibility {
  isMcpToolActivity(activity: BackendToolActivity, server: string): boolean
  matchesMcpToolCall(activity: BackendToolActivity, server: string, name: string, args: Record<string, unknown>): boolean
  findMcpToolCall(activity: BackendToolActivity, server: string, calls: readonly NativeCall[]): number
}

export interface ToolActivityObserver {
  update(activity: BackendToolActivity): void
  nativeCall(name: string, args: Record<string, unknown>): void
  finishPrompt(): void
}

export function trackToolActivity(
  compatibility: BackendToolCompatibility, bridge: string | undefined,
  publish: (activity: BackendToolActivity, mirrored?: true) => void,
): ToolActivityObserver {
  const activities = new Map<string, BackendToolActivity>()
  const published = new Set<string>()
  const mirrored = new Set<string>()
  const nativeCalls: NativeCall[] = []

  const match = (activity: BackendToolActivity) => {
    if (!bridge) return false
    const index = compatibility.findMcpToolCall(activity, bridge, nativeCalls)
    if (index < 0) return false
    nativeCalls.splice(index, 1)
    activities.delete(activity.id)
    mirrored.add(activity.id)
    if (published.delete(activity.id)) publish({ id: activity.id }, true)
    return true
  }

  const emit = (activity: BackendToolActivity) => {
    publish(activity)
    published.add(activity.id)
  }

  return {
    update(activity) {
      if (!bridge) {
        publish(activity)
        return
      }
      if (mirrored.has(activity.id)) return
      const merged = mergeToolActivity(activities.get(activity.id), activity)
      activities.set(activity.id, merged)
      if (compatibility.isMcpToolActivity(merged, bridge)) {
        if (match(merged)) return
        // Keep a known bridge echo pending until its native call can be verified.
        if (!published.has(activity.id)) return
      }
      emit(activity)
    },
    nativeCall(name, args) {
      if (!bridge) return
      nativeCalls.push({ name, args })
      for (const activity of activities.values()) {
        if (match(activity)) break
      }
    },
    finishPrompt() {
      for (const activity of activities.values()) {
        if (!published.has(activity.id)) publish(activity)
      }
      activities.clear()
      published.clear()
      mirrored.clear()
      nativeCalls.length = 0
    },
  }
}
