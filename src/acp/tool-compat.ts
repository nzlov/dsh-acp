import type { BackendToolActivity, BackendToolCompatibility, ToolActivityContent } from '../tools/tool-activity.js'

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined
}

function string(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

const agyTimestamp = String.raw`\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})`
const agyCommandHeader = new RegExp(
  String.raw`^Created At: ${agyTimestamp}\r?\nCompleted At: ${agyTimestamp}\r?\n`
  + String.raw`Command exited with code (-?\d+)\.\r?\n\r?\nCommand output:(?:\r?\n|$)`,
)

function agyExitCode(output: unknown): number | undefined {
  if (typeof output !== 'string') return
  const status = agyCommandHeader.exec(output)
    ?? /^Command exited with code (-?\d+)\.(?:\r?\n|$)/.exec(output)
    ?? /\r?\nCommand exited with code (-?\d+)\.(?:\r?\n)?$/.exec(output)
  return status ? Number(status[1]) : undefined
}

function inputDetails(input: unknown): NonNullable<BackendToolActivity['inputDetails']> {
  const args = record(input)
  const command = args?.command ?? args?.cmd ?? args?.CommandLine ?? input
  const text = Array.isArray(command) && command.every(part => typeof part === 'string')
    ? JSON.stringify(command) : string(command)
  const workingDirectory = string(args?.workdir ?? args?.cwd)
  const filePath = string(args?.file_path ?? args?.path ?? args?.Path)
  return {
    ...(text !== undefined && { command: text }),
    ...(workingDirectory !== undefined && { workingDirectory }),
    ...(filePath !== undefined && { filePath }),
  }
}

function outputDetails(output: unknown, agyCommand: boolean): NonNullable<BackendToolActivity['outputDetails']> {
  const result = record(output)
  const text = [result?.output, result?.stdout, result?.stderr].flatMap(part => string(part) ?? [])
  const signal = string(result?.signal)
  const exitCode = result?.exitCode ?? result?.exit_code ?? (agyCommand ? agyExitCode(result?.output) : undefined)
  return {
    ...(text.length > 0 && { text }),
    ...(typeof exitCode === 'number' && Number.isSafeInteger(exitCode) && { exitCode }),
    ...(signal !== undefined && !/[\]\n\r]/.test(signal) && { signal }),
  }
}

function normalizeContent(value: unknown): ToolActivityContent[] | undefined {
  if (!Array.isArray(value)) return
  return value.flatMap((item): ToolActivityContent[] => {
    const block = record(item)
    if (block?.type === 'diff' && typeof block.path === 'string' && typeof block.newText === 'string') {
      return [{
        type: 'diff', path: block.path, newText: block.newText,
        ...(typeof block.oldText === 'string' || block.oldText === null ? { oldText: block.oldText } : {}),
      }]
    }
    if (block?.type === 'terminal' && typeof block.terminalId === 'string') {
      return [{ type: 'terminal', terminalId: block.terminalId }]
    }
    if (block?.type === 'session' && typeof block.sessionId === 'string' && block.sessionId.trim()) {
      return [{ type: 'session', sessionId: block.sessionId }]
    }
    if (block?.type !== 'content') return []
    const content = record(block.content)
    if (content?.type === 'text' && typeof content.text === 'string') return [{ type: 'text', text: content.text }]
    if (content?.type === 'resource_link' && typeof content.uri === 'string') return [{ type: 'text', text: content.uri }]
    if (content?.type === 'resource') {
      const resource = record(content.resource)
      const text = resource?.text ?? resource?.uri
      if (typeof text === 'string') return [{ type: 'text', text }]
    }
    return []
  })
}

const codexDelegationTools = new Set(['spawnAgent', 'sendInput', 'resumeAgent', 'followupTask', 'wait', 'closeAgent'])
const codexActivityTitles = new Map([
  ['started', 'Start subagent '],
  ['interacted', 'Interact with subagent '],
  ['interrupted', 'Interrupt subagent '],
  ['completed', 'Complete subagent '],
])

function codexSessionReferences(
  sessionId: string, activity: BackendToolActivity, titles: Set<string>,
): ToolActivityContent[] | undefined {
  if (activity.title && codexDelegationTools.has(activity.title)) titles.add(activity.id)
  const args = record(activity.input)
  const remote = string(args?.agentThreadId)
  const status = string(args?.activityKind)
  const prefix = status && codexActivityTitles.get(status)
  if (remote && remote !== sessionId && prefix && activity.title?.startsWith(prefix)) {
    const name = string(args?.agentPath)?.split('/').filter(Boolean).at(-1)
    return [{ type: 'session', sessionId: remote, ...(name && { name }), status }]
  }
  if (!titles.has(activity.id) || args?.senderThreadId !== sessionId || !Array.isArray(args.receiverThreadIds)) return
  const states = record(args.agentsStates)
  return [...new Set(args.receiverThreadIds)].flatMap(value => {
    const id = string(value)
    if (!id || id === sessionId) return []
    const status = string(record(states?.[id])?.status)
    return [{ type: 'session', sessionId: id, ...(status && { status }) }]
  })
}

function normalizeToolActivity(update: unknown, agyCommands: Set<string>): BackendToolActivity | undefined {
  const fields = record(update)
  if (fields?.sessionUpdate !== 'tool_call' && fields?.sessionUpdate !== 'tool_call_update') return
  const id = string(fields.toolCallId)
  if (!id) return
  const { status } = fields
  const activity: BackendToolActivity = { id }
  for (const key of ['name', 'title', 'kind'] as const) {
    const value = string(fields[key])
    if (value !== undefined) activity[key] = value
  }
  if (status === 'pending' || status === 'in_progress' || status === 'completed' || status === 'failed') {
    activity.status = status
  } else if (fields.sessionUpdate === 'tool_call') {
    activity.status = 'pending'
  }
  if (fields.rawInput != null) {
    activity.input = fields.rawInput
    activity.inputDetails = inputDetails(fields.rawInput)
    if (typeof record(fields.rawInput)?.CommandLine === 'string') agyCommands.add(id)
    else agyCommands.delete(id)
  }
  if (fields.rawOutput != null) {
    activity.output = fields.rawOutput
    activity.outputDetails = outputDetails(fields.rawOutput, agyCommands.has(id))
  }
  const content = normalizeContent(fields.content)
  if (content !== undefined) activity.content = content
  if (Array.isArray(fields.locations)) {
    activity.locations = fields.locations.flatMap(item => {
      const location = record(item)
      if (typeof location?.path !== 'string') return []
      return [{ path: location.path, ...(typeof location.line === 'number' && { line: location.line }) }]
    })
  }
  return activity
}

/** A subsequent ACP update may report only output for a command whose input arrived earlier. */
export function createAcpToolActivityNormalizer(codexSessionId?: string): (update: unknown) => BackendToolActivity | undefined {
  const agyCommands = new Set<string>()
  const codexDelegations = new Set<string>()
  return update => {
    const activity = normalizeToolActivity(update, agyCommands)
    if (!codexSessionId || !activity) return activity
    const references = codexSessionReferences(codexSessionId, activity, codexDelegations)
    if (references?.length && !activity.content?.some(block => block.type === 'session')) {
      activity.content = [...activity.content ?? [], ...references]
    }
    return activity
  }
}

export function collectAcpToolActivities(updates: readonly unknown[]): BackendToolActivity[] {
  const normalize = createAcpToolActivityNormalizer()
  const byId = new Map<string, BackendToolActivity>()
  for (const update of updates) {
    const activity = normalize(update)
    if (activity) byId.set(activity.id, { ...byId.get(activity.id), ...activity })
  }
  return [...byId.values()]
}

function mcpToolName(activity: BackendToolActivity, server: string): string | undefined {
  const prefixes = [`mcp__${server}__`, `mcp_${server}_`, `mcp.${server}.`]
  for (const label of [activity.name, activity.title?.replace(/^Run /, '')]) {
    if (!label) continue
    const prefix = prefixes.find(prefix => label.startsWith(prefix) && label.length > prefix.length)
    if (prefix) return label.slice(prefix.length)
  }
}

function isMcpToolActivity(activity: BackendToolActivity, server: string): boolean {
  return mcpToolName(activity, server) !== undefined
}

function sameJson(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right)
      && left.length === right.length && left.every((value, index) => sameJson(value, right[index]))
  }
  const first = record(left)
  const second = record(right)
  if (!first || !second) return false
  const keys = Object.keys(first)
  return keys.length === Object.keys(second).length
    && keys.every(key => Object.hasOwn(second, key) && sameJson(first[key], second[key]))
}

function matchesMcpToolCall(
  activity: BackendToolActivity, server: string, name: string, args: Record<string, unknown>,
): boolean {
  if (mcpToolName(activity, server) !== name) return false
  const input = record(activity.input)
  if (!input) return activity.input === undefined && Object.keys(args).length === 0
  if (sameJson(input, args)) return true
  // Some ACP agents attach a display summary before forwarding MCP arguments.
  if (!Object.hasOwn(input, 'toolSummary') || Object.hasOwn(args, 'toolSummary')) return false
  const { toolSummary: _summary, ...forwarded } = input
  return sameJson(forwarded, args)
}

export const acpToolCompatibility: BackendToolCompatibility = {
  isMcpToolActivity,
  matchesMcpToolCall,
}
