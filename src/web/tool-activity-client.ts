import type {
  ConversationContextReader, ConversationLocation, ConversationMatch, ConversationNodeContext, ConversationNodeDefinitionInput,
  ConversationViewNode, SessionEventLike, ToolCallBlock,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { PartialArguments } from '@deepseek-ai/dsh-util-values'
import { childHistoryKeySchema } from '../acp/child-session.js'
import { acpToolCompatibility, collectAcpToolActivities } from '../acp/tool-compat.js'
import { toolActivityRecord } from '../tools/tool-activity-record.js'
import type { BackendToolActivity } from '../tools/tool-activity.js'

const unresolved = { kind: 'unresolved' } as const
const replayEvidenceKind = 'dsh-acp-tool-replay-evidence'
export const childSessionToolName = 'dsh-acp-child-session'

interface EventStamp {
  seq: number
  time: number
}

interface LiveActivity {
  activity: BackendToolActivity
  turn: number
  first: EventStamp
  latest: EventStamp
  mirrored: boolean
}

type TextBlock = { type: 'text'; text: string }
type DiffBlock = Extract<NonNullable<BackendToolActivity['content']>[number], { type: 'diff' }>

export interface ChildSessionLink {
  key: string
  label: string
}

function childSessionLinks(activity: BackendToolActivity): ChildSessionLink[] {
  const links = new Map<string, ChildSessionLink>()
  for (const block of activity.content ?? []) {
    if (block.type !== 'session' || !text(block.sessionId)) continue
    const key = childHistoryKeySchema.safeParse(block.historyKey).data
    if (!key) continue
    const label = [text(block.name) ?? block.sessionId, text(block.role)].filter(Boolean).join(' · ')
    links.set(key, { key, label })
  }
  return [...links.values()]
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

function print(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2) ?? ''
}

function recordedActivity(event: SessionEventLike) {
  const data = object(event.data)
  const id = text(data?.id)
  const turn = data?.turn
  const activity = object(data?.activity)
  if (!id || typeof turn !== 'number' || !Number.isSafeInteger(turn) || turn < 0 || !activity || !text(activity.id)) return
  return { id, turn, activity: activity as Record<string, unknown> & BackendToolActivity, mirrored: data?.mirrored === true }
}

function replayUpdates(event: SessionEventLike): readonly unknown[] | undefined {
  if (event.surfaceOp !== 'append') return
  const message = object(object(event.data)?.message)
  const source = object(message?.source)
  const response = object(object(source?.replayState)?.response)
  if (response?.kind !== 'dsh-acp' || response.version !== 1 || response.activitiesRecorded === true) return
  return Array.isArray(response.updates) && response.updates.length > 0 ? response.updates : undefined
}

function locationOf(context: ConversationNodeContext<unknown>): ConversationLocation {
  return context.start?.location ?? context.matches[0]?.location ?? unresolved
}

function closedAt(location: ConversationLocation): EventStamp | undefined {
  // A bridge call can close the DSH step while the same ACP prompt is running.
  if ((location.kind === 'step' || location.kind === 'turn') && location.turn.status === 'closed') return location.turn.end
  return undefined
}

function toolNode<State>(
  context: ConversationNodeContext<State>, anchorSeq: number, root: ToolCallBlock,
): ConversationViewNode {
  return {
    key: context.key, id: context.id, target: 'chat', kind: 'tool-call',
    anchorSeq, location: locationOf(context), visibility: 'visible', data: { root },
  }
}

function exitMarker(details: BackendToolActivity['outputDetails']): string | undefined {
  const signal = text(details?.signal)
  if (signal && !/[\]\n\r]/.test(signal)) return `\n[killed by signal: ${signal}]`
  const code = details?.exitCode
  return typeof code === 'number' && Number.isSafeInteger(code) ? `\n[exit code: ${code}]` : undefined
}

function outputOf(activity: BackendToolActivity, diffs: readonly DiffBlock[], interrupted: boolean, command: boolean): string {
  const parts = new Set(activity.content?.flatMap(block => {
    if (block.type === 'text') return [block.text]
    if (block.type === 'session') {
      const label = [block.name, block.role, block.sessionId, block.status].map(text).filter(Boolean).join(' · ')
      const locations = Array.isArray(block.workspaceUris) ? block.workspaceUris : []
      return [label, ...[block.logUri, ...locations].flatMap(location => text(location) ?? [])]
    }
    return []
  }))
  if (activity.locations?.length) {
    parts.add(activity.locations.map(({ path, line }) => line === undefined ? path : `${path}:${line}`).join('\n'))
  }
  if (command && activity.outputDetails?.text?.length) {
    for (const chunk of activity.outputDetails.text) parts.add(chunk)
  } else if (activity.output !== undefined) {
    parts.add(print(activity.output))
  }
  if (interrupted || activity.status === 'failed') {
    for (const diff of diffs) parts.add(print(diff))
  }
  parts.delete('')
  return [...parts].join('\n')
}

function toolName(activity: BackendToolActivity, terminalCard: boolean, diffs: readonly DiffBlock[]): string {
  if (activity.kind === 'execute') {
    // This native activity name uses the generic card. The terminal card
    // reports unmarked output as exit code zero and hides interrupted output.
    if (!terminalCard) return 'exec_command'
    return activity.name === 'pwsh' ? 'pwsh' : 'bash'
  }
  if (activity.kind === 'read') return 'read'
  if (activity.kind === 'fetch') return 'web_fetch'
  if (activity.kind === 'search') return activity.name === 'glob' ? 'glob' : 'grep'
  if (diffs.length || activity.kind === 'edit' || activity.kind === 'delete' || activity.kind === 'move') {
    return activity.name === 'write' ? 'write' : 'edit'
  }
  // Arbitrary backend names must fall through to DSH's generic card. Some
  // native keyed tool views own interactive questions or other host actions.
  return `${activity.name ?? activity.title ?? activity.kind ?? activity.id} (ACP)`
}

function projectActivity(
  activity: BackendToolActivity, callId: string, turn: number, step: number,
  first: EventStamp, latest: EventStamp, boundary?: EventStamp, links: readonly ChildSessionLink[] = [],
): ToolCallBlock {
  const done = activity.status === 'completed' || activity.status === 'failed'
  const interrupted = !done && boundary !== undefined
  const input = object(activity.input)
  const diffs = activity.content?.filter((block): block is DiffBlock => block.type === 'diff') ?? []
  const command = activity.kind === 'execute' ? activity.inputDetails?.command : undefined
  const label = activity.title ?? activity.name
  const location = activity.locations?.[0]
  const path = location?.path ?? diffs[0]?.path ?? activity.inputDetails?.filePath
  const outputMarker = command && done ? exitMarker(activity.outputDetails) : undefined
  const nativeName = toolName(activity, command !== undefined && !interrupted && (!done || outputMarker !== undefined), diffs)
  const name = (done || interrupted) && links.length ? childSessionToolName : nativeName
  const workdir = command === undefined ? undefined : activity.inputDetails?.workingDirectory
  const argsObject = {
    ...(label === undefined ? {} : { description: label }),
    ...(input ?? (activity.input === undefined ? {} : { input: activity.input })),
    ...(path === undefined ? {} : { file_path: path }),
    ...(location?.line === undefined ? {} : { offset: location.line }),
    ...(command === undefined ? {} : { command, description: label ?? command }),
    ...(workdir === undefined ? {} : { workdir }),
  }
  const argsRaw = JSON.stringify(argsObject)
  const args = PartialArguments.fromObject(argsObject)
  const head = { callId, name, args, subCalls: [] }
  if (!done && !interrupted) {
    const running = { ...head, time: first.time, turn, step }
    return activity.status === 'pending' ? { ...running, phase: 'preparing' }
      : { ...running, phase: 'start', argsRaw }
  }

  const output = outputOf(activity, diffs, interrupted, command !== undefined) + (outputMarker ?? '')
  const content: TextBlock[] = output === '' ? [] : [{ type: 'text', text: output }]
  const end = interrupted ? boundary : latest
  return {
    ...head, kind: 'tool-result', seq: end.seq, time: end.time,
    call: { name, argsRaw }, callTime: first.seq === end.seq ? null : first.time,
    content, isError: activity.status === 'failed' || interrupted,
    ...(interrupted ? { error: { name: 'Interrupted', code: 'interrupted' } } : {}),
    meta: {
      ...(links.length ? { childSessions: links } : {}),
      ...(path === undefined ? {} : { path }),
      ...(diffs.length ? { diffs: diffs.map(({ path, oldText, newText }) => ({ path, oldText: oldText ?? null, newText })) } : {}),
    },
  }
}

function stamp(match: ConversationMatch): EventStamp {
  return { seq: match.event.seq, time: match.event.time }
}

export const liveToolActivityDefinition: ConversationNodeDefinitionInput<LiveActivity | undefined> = {
  kind: 'dsh-acp-tool-activity',
  target: 'chat',
  match: {
    [toolActivityRecord](event) {
      const record = recordedActivity(event)
      // A patch may be the first in a paginated window. It can start the same
      // identity until prepending the earlier start lets the engine refold it.
      return record ? { id: record.id, role: 'start' } : null
    },
  },
  start(_context, match) {
    const record = recordedActivity(match.event)
    if (!record) return undefined
    const first = stamp(match)
    return { activity: record.activity, turn: record.turn, first, latest: first, mirrored: record.mirrored }
  },
  update({ state }, match) {
    const record = recordedActivity(match.event)
    if (!record) return state
    const latest = stamp(match)
    return {
      turn: record.turn, first: state?.first ?? latest, latest,
      activity: { ...state?.activity, ...record.activity },
      mirrored: record.mirrored || state?.mirrored === true,
    }
  },
  buildViewNode(context) {
    const state = context.state
    if (!state) return null
    if (state.mirrored) {
      const previous = context.current.get('chat')
      return previous ? { ...previous, visibility: 'hidden' } : null
    }
    const location = locationOf(context)
    const root = projectActivity(
      state.activity, `dsh-acp:${context.id}`, state.turn,
      location.kind === 'step' ? location.step.step : 0, state.first, state.latest, closedAt(location),
      childSessionLinks(state.activity),
    )
    return toolNode(context, state.first.seq, root)
  },
}

interface NativeCall {
  name: string
  args: Record<string, unknown>
  seq: number
}

interface ReplayReply {
  seq: number
  activities: BackendToolActivity[]
}

interface ReplayEvidence {
  turn: number
  calls: readonly NativeCall[]
  replies: readonly ReplayReply[]
}

function eventCoordinate(event: SessionEventLike, key: 'turn' | 'step'): number | undefined {
  const value = object(event.data)?.[key]
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function readNativeCall(event: SessionEventLike): NativeCall | undefined {
  const data = object(event.data)
  const name = text(data?.name)
  if (!name || typeof data?.arguments !== 'string') return
  try {
    const args = object(JSON.parse(data.arguments))
    return args ? { name, args, seq: event.seq } : undefined
  } catch {
    return undefined
  }
}

function readReplayReply(event: SessionEventLike): ReplayReply {
  return { seq: event.seq, activities: collectAcpToolActivities(replayUpdates(event) ?? []) }
}

function updateReplayEvidence(state: ReplayEvidence, event: SessionEventLike): ReplayEvidence {
  if (event.type === 'assistant/message') return { ...state, replies: [...state.replies, readReplayReply(event)] }
  if (event.type !== 'tool/call') return state
  const call = readNativeCall(event)
  return call ? { ...state, calls: [...state.calls, call] } : state
}

function matchReplayEvidence(event: SessionEventLike) {
  const turn = eventCoordinate(event, 'turn')
  return turn === undefined ? null : { id: String(turn), role: 'start' as const }
}

export const replayToolEvidenceDefinition: ConversationNodeDefinitionInput<ReplayEvidence> = {
  kind: replayEvidenceKind,
  match: {
    'turn/start': matchReplayEvidence,
    'tool/call': matchReplayEvidence,
    'assistant/message': event => replayUpdates(event) ? matchReplayEvidence(event) : null,
  },
  start(context, { event }) {
    return updateReplayEvidence({ turn: Number(context.id), calls: [], replies: [] }, event)
  },
  update: ({ state }, { event }) => updateReplayEvidence(state, event),
}

function unmatchedActivities(event: SessionEventLike, reader: ConversationContextReader): BackendToolActivity[] {
  const evidence = reader.previous<ReplayEvidence>(replayEvidenceKind)?.state
  const reply = evidence?.replies.find(reply => reply.seq === event.seq) ?? readReplayReply(event)
  if (!evidence || evidence.turn !== eventCoordinate(event, 'turn') || !evidence.calls.length) return reply.activities

  // The ACP reply can include calls dispatched in its earlier DSH steps.
  // Consume each recorded native call at most once across this Turn.
  const calls = [...evidence.calls]
  const unmatched = (reply: ReplayReply) => reply.activities.filter(activity => {
    const index = calls.findIndex(call =>
      call.seq < reply.seq && acpToolCompatibility.matchesMcpToolCall(activity, 'dsh', call.name, call.args),
    )
    if (index < 0) return true
    calls.splice(index, 1)
    return false
  })
  for (const earlier of evidence.replies) {
    if (earlier.seq >= reply.seq) break
    unmatched(earlier)
  }
  return unmatched(reply)
}

function historicalToolTree(
  context: ConversationNodeContext<unknown>, match: ConversationMatch, reader: ConversationContextReader,
): ToolCallBlock | null {
  const event = stamp(match)
  const turn = eventCoordinate(match.event, 'turn') ?? 0
  const step = eventCoordinate(match.event, 'step') ?? 0
  const subCalls = unmatchedActivities(match.event, reader)
    .map(activity => projectActivity(activity, `dsh-acp:${context.id}:${activity.id}`, turn, step, event, event, event))
  if (subCalls.length === 1) return subCalls[0]
  if (subCalls.length === 0) return null
  return {
    kind: 'tool-result', ...event, callId: `dsh-acp:${context.id}`, name: 'ACP',
    args: PartialArguments.fromObject({ description: 'ACP' }), call: null, callTime: null,
    content: [], isError: subCalls.some(call => 'kind' in call && call.isError), subCalls,
  }
}

export const replayToolActivityDefinition: ConversationNodeDefinitionInput<ToolCallBlock | null> = {
  kind: 'dsh-acp-tool-activity-replay',
  target: 'chat',
  match: {
    'assistant/message'(event) {
      return replayUpdates(event) ? { id: `replay:${event.seq}`, role: 'start' } : null
    },
  },
  start: historicalToolTree,
  update: ({ state }) => state,
  buildViewNode(context) {
    const root = context.state
    const start = context.start
    if (root && start) {
      // History has the final message's sequence but no per-tool sequence.
      return toolNode(context, start.event.seq - 0.1, root)
    }
    const previous = context.current.get('chat')
    return previous ? { ...previous, visibility: 'hidden' } : null
  },
}
