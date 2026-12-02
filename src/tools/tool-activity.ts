export type ToolActivityContent =
  | { type: 'text'; text: string }
  | { type: 'diff'; path: string; oldText?: string | null; newText: string }
  | { type: 'terminal'; terminalId: string }

/** An activity patch. An omitted field keeps the last reported value. */
export interface BackendToolActivity {
  id: string
  name?: string
  title?: string
  kind?: string
  status?: 'pending' | 'in_progress' | 'completed' | 'failed'
  input?: unknown
  output?: unknown
  inputDetails?: { command?: string; workingDirectory?: string; filePath?: string }
  outputDetails?: { text?: string[]; exitCode?: number; signal?: string }
  content?: ToolActivityContent[]
  locations?: { path: string; line?: number }[]
}

export interface BackendToolCompatibility {
  isMcpToolActivity(activity: BackendToolActivity, server: string): boolean
  matchesMcpToolCall(activity: BackendToolActivity, server: string, name: string, args: Record<string, unknown>): boolean
}

export interface ToolActivityObserver {
  update(activity: BackendToolActivity): void
  nativeCall(name: string, args: Record<string, unknown>): void
  finishPrompt(): void
}

type NativeCall = { name: string; args: Record<string, unknown> }

export function trackToolActivity(
  compatibility: BackendToolCompatibility, bridge: string | undefined,
  publish: (activity: BackendToolActivity) => void,
): ToolActivityObserver {
  const candidates = new Map<string, BackendToolActivity>()
  const published = new Set<string>()
  const mirrored = new Set<string>()
  const nativeCalls: NativeCall[] = []

  const match = (activity: BackendToolActivity) => {
    if (!bridge) return false
    const index = nativeCalls.findIndex(({ name, args }) => compatibility.matchesMcpToolCall(activity, bridge, name, args))
    if (index < 0) return false
    nativeCalls.splice(index, 1)
    candidates.delete(activity.id)
    mirrored.add(activity.id)
    return true
  }

  const emit = (activity: BackendToolActivity) => {
    publish(activity)
    published.add(activity.id)
  }

  return {
    update(activity) {
      if (mirrored.has(activity.id)) return
      const candidate = candidates.get(activity.id)
      if (!candidate && (!bridge || published.has(activity.id) || !compatibility.isMcpToolActivity(activity, bridge))) {
        emit(activity)
        return
      }
      // Only possible MCP echoes wait for evidence of an actual native call.
      const merged = { ...candidate, ...activity }
      candidates.set(activity.id, merged)
      match(merged)
    },
    nativeCall(name, args) {
      if (!bridge) return
      nativeCalls.push({ name, args })
      for (const activity of candidates.values()) {
        if (match(activity)) break
      }
    },
    finishPrompt() {
      for (const activity of candidates.values()) emit(activity)
      candidates.clear()
      published.clear()
      mirrored.clear()
      nativeCalls.length = 0
    },
  }
}
