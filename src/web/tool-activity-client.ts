import type {
  ConversationContextReader, ConversationLocation, ConversationMatch, ConversationNodeContext, ConversationNodeDefinitionInput,
  ConversationViewNode, ToolCallBlock, UiConversation,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { TrajectoryConversationViewNode } from '@deepseek-ai/dsh-client-ui-trajectory/client'
import { PartialArguments } from '@deepseek-ai/dsh-util-values'
import { acpToolCompatibility, codexSubagentEventReference, collectAcpToolActivities, sameJson, wrappedMcpArguments } from '../acp/tool-compat.js'
import { toolActivityRecord } from '../tools/tool-activity-record.js'
import { mergeToolActivity, type BackendToolActivity } from '../tools/tool-activity.js'

const unresolved = { kind: 'unresolved' } as const
const replayEvidenceKind = 'dsh-acp-tool-replay-evidence'
type SessionEventLike = ConversationMatch['event']
type ToolActivityTarget = 'chat' | 'trajectory'

interface EventStamp {
  seq: number
  time: number
}

interface LiveActivity {
  activity: BackendToolActivity
  turn: number
  first: EventStamp
  latest: EventStamp
  mirrored?: boolean
  evidence?: Readonly<ReplayEvidence>
}

type TextBlock = { type: 'text'; text: string }
type DiffBlock = Extract<NonNullable<BackendToolActivity['content']>[number], { type: 'diff' }>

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
  if (!('ignorable' in event) || event.ignorable !== true) return
  const data = object(event.data)
  const id = text(data?.id)
  const turn = data?.turn
  const activity = object(data?.activity)
  if (!id || typeof turn !== 'number' || !Number.isSafeInteger(turn) || turn < 0 || !activity || !text(activity.id)) return
  const mirrored = typeof data?.mirrored === 'boolean' ? data.mirrored : undefined
  return { id, turn, activity: activity as Record<string, unknown> & BackendToolActivity, mirrored }
}

function replayUpdates(event: SessionEventLike): readonly unknown[] | undefined {
  if (event.type !== 'assistant/message' || event.surfaceOp !== 'append') return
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

function toolNode(
  context: ConversationNodeContext, target: ToolActivityTarget, anchorSeq: number, root: ToolCallBlock,
): ConversationViewNode {
  const node = {
    key: context.key, id: context.id, kind: 'tool-call', anchorSeq, location: locationOf(context),
  }
  if (target === 'trajectory') {
    return { ...node, target, data: { kind: 'tool', root } } satisfies TrajectoryConversationViewNode
  }
  const chat = { ...node, target, visibility: 'visible', data: { root } }
  return chat
}

function hideToolNode(context: ConversationNodeContext, target: ToolActivityTarget): ConversationViewNode | null {
  const previous = context.current.get(target)
  if (!previous) return null
  if (target === 'trajectory') {
    // Trajectory upserts retain the key. A contribution with no node, partial, or request clears its rows.
    return { ...previous, data: { kind: 'assistant', partial: null } }
  }
  const hidden = { ...previous, visibility: 'hidden' }
  return hidden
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
      return [[block.name, block.role, block.sessionId, block.status].map(text).filter(Boolean).join(' · ')]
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
    // needs command arguments and hides interrupted output.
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
  first: EventStamp, latest: EventStamp, boundary?: EventStamp,
): ToolCallBlock {
  const done = activity.status === 'completed' || activity.status === 'failed'
  const interrupted = !done && boundary !== undefined
  const input = object(activity.input)
  const diffs = activity.content?.filter((block): block is DiffBlock => block.type === 'diff') ?? []
  const command = activity.kind === 'execute' ? activity.inputDetails?.command : undefined
  const label = activity.title ?? activity.name
  const location = activity.locations?.[0]
  const path = location?.path ?? diffs[0]?.path ?? activity.inputDetails?.filePath
  const terminalCard = command !== undefined && !interrupted
  const outputMarker = terminalCard && done ? exitMarker(activity.outputDetails) ?? '\n[exit code: null]' : ''
  const name = toolName(activity, terminalCard, diffs)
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

  const output = outputOf(activity, diffs, interrupted, command !== undefined) + outputMarker
  const content: TextBlock[] = output === '' ? [] : [{ type: 'text', text: output }]
  const end = interrupted ? boundary : latest
  return {
    ...head, kind: 'tool-result', seq: end.seq, time: end.time,
    call: { name, argsRaw }, callTime: first.seq === end.seq ? null : first.time,
    content, isError: activity.status === 'failed' || interrupted,
    ...(interrupted ? { error: { name: 'Interrupted', code: 'interrupted' } } : {}),
    meta: {
      ...(path === undefined ? {} : { path }),
      ...(diffs.length ? { diffs: diffs.map(({ path, oldText, newText }) => ({ path, oldText: oldText ?? null, newText })) } : {}),
    },
  }
}

function stamp(match: ConversationMatch): EventStamp {
  return { seq: match.event.seq, time: match.event.time }
}

function liveToolActivityDefinition(target: ToolActivityTarget): ConversationNodeDefinitionInput<LiveActivity | undefined> {
  return {
    kind: `dsh-acp-tool-activity-${target}`,
    target,
    match: {
      [toolActivityRecord](event) {
        const record = recordedActivity(event)
        // A patch may be the first in a paginated window. It can start the same
        // identity until prepending the earlier start lets the engine refold it.
        return record ? { id: record.id, role: 'start' } : null
      },
    },
    start(_context, match, reader) {
      const record = recordedActivity(match.event)
      if (!record) return undefined
      const first = stamp(match)
      return {
        activity: mergeToolActivity(undefined, record.activity), turn: record.turn, first, latest: first,
        mirrored: record.mirrored,
        evidence: record.mirrored === undefined ? reader.previous<ReplayEvidence>(replayEvidenceKind)?.state : undefined,
      }
    },
    update({ state }, match) {
      const record = recordedActivity(match.event)
      if (!record) return state
      const latest = stamp(match)
      return {
        turn: record.turn, first: state?.first ?? latest, latest,
        activity: mergeToolActivity(state?.activity, record.activity),
        mirrored: state?.mirrored === true ? true : record.mirrored ?? state?.mirrored,
        evidence: record.mirrored === undefined ? state?.evidence : undefined,
      }
    },
    buildViewNode(context) {
      const state = context.state
      if (!state) return null
      const location = locationOf(context)
      const evidence = state.mirrored === undefined ? evidenceForTurn(state.turn, state.evidence, location) : undefined
      const mirrorSeq = evidence && reconcileReplay(evidence).mirroredAt.get(context.id)
      if (codexSubagentEventReference(state.activity) || state.mirrored || (mirrorSeq !== undefined && mirrorSeq <= state.latest.seq)) {
        return hideToolNode(context, target)
      }
      const root = projectActivity(
        state.activity, `dsh-acp:${context.id}`, state.turn,
        location.kind === 'step' ? location.step.step : 0, state.first, state.latest, closedAt(location),
      )
      return toolNode(context, target, state.first.seq, root)
    },
  }
}

interface NativeCall {
  name: string
  args: Record<string, unknown>
  seq: number
}

interface ReplayRecord {
  activity: BackendToolActivity
  readyAt?: number
}

interface ReplayBatch {
  seq: number
  activities: BackendToolActivity[]
  recordId?: string
}

interface ReplayEvidence {
  turn: number
  calls: readonly NativeCall[]
  replies: readonly ReplayBatch[]
  records: ReadonlyMap<string, ReplayRecord | 'decided'>
}

declare module '@deepseek-ai/dsh-client-ui-conversation/client' {
  interface ConversationTurnDataMap {
    [replayEvidenceKind]: ReplayEvidence
  }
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

function takeNativeCall(activity: BackendToolActivity, calls: NativeCall[]): boolean {
  const index = acpToolCompatibility.findMcpToolCall(activity, 'dsh', calls)
  if (index < 0) return false
  calls.splice(index, 1)
  return true
}

function updateReplayEvidence(state: ReplayEvidence, event: SessionEventLike): ReplayEvidence {
  if (event.type === 'tool/call') {
    const call = readNativeCall(event)
    return call ? { ...state, calls: [...state.calls, call] } : state
  }
  if (event.type === 'assistant/message') {
    const activities = collectAcpToolActivities(replayUpdates(event) ?? [])
    return { ...state, replies: [...state.replies, { activities, seq: event.seq }] }
  }
  const record = String(event.type) === toolActivityRecord ? recordedActivity(event) : undefined
  if (!record) return state
  const previous = state.records.get(record.id)
  if (previous === 'decided') return state
  if (record.mirrored !== undefined) {
    return { ...state, records: new Map(state.records).set(record.id, 'decided') }
  }

  // Use the settled identity. A later correction can change which native call it matches.
  const { id, name, title, status, input } = { ...previous?.activity, ...record.activity }
  const sameInput = previous !== undefined && sameJson(previous.activity.input, input)
  if (sameInput && previous.activity.name === name && previous.activity.title === title
    && previous.activity.status === status) return state
  const activity = { id, name, title, status, input }
  const finished = status === 'completed' || status === 'failed'
  const readyAt = finished && wrappedMcpArguments(activity, 'dsh')
    ? (sameInput ? previous.readyAt ?? event.seq : event.seq)
    : undefined
  return { ...state, records: new Map(state.records).set(record.id, { activity, readyAt }) }
}

interface ReplayMatches {
  replies: ReadonlyMap<number, BackendToolActivity[]>
  mirroredAt: ReadonlyMap<string, number>
}

const replayMatches = new WeakMap<Readonly<ReplayEvidence>, ReplayMatches>()

function reconcileReplay(evidence: Readonly<ReplayEvidence>): ReplayMatches {
  const cached = replayMatches.get(evidence)
  if (cached) return cached

  const batches = [...evidence.replies]
  for (const [recordId, record] of evidence.records) {
    if (record !== 'decided' && record.readyAt !== undefined) {
      batches.push({ seq: record.readyAt, recordId, activities: [record.activity] })
    }
  }
  batches.sort((first, second) => first.seq - second.seq)
  const calls: NativeCall[] = []
  const replies = new Map<number, BackendToolActivity[]>()
  const mirroredAt = new Map<string, number>()
  // Both replay formats draw from the same preceding native calls.
  let next = 0
  for (const batch of batches) {
    while (next < evidence.calls.length && evidence.calls[next].seq < batch.seq) calls.push(evidence.calls[next++])
    const unmatched = batch.activities.filter(activity => !takeNativeCall(activity, calls))
    if (batch.recordId === undefined) replies.set(batch.seq, unmatched)
    else if (unmatched.length === 0) mirroredAt.set(batch.recordId, batch.seq)
  }
  const matches = { replies, mirroredAt }
  replayMatches.set(evidence, matches)
  return matches
}

function evidenceForTurn(
  turn: number, previous: Readonly<ReplayEvidence> | undefined, location: ConversationLocation,
): Readonly<ReplayEvidence> | undefined {
  if (previous?.turn === turn) return previous
  // Prepending the initial activity can put its start before the first loaded evidence.
  if ((location.kind === 'turn' || location.kind === 'step') && location.turn.turn === turn) {
    return location.turn.data.get(replayEvidenceKind)
  }
}

function matchReplayEvidence(event: SessionEventLike) {
  const turn = eventCoordinate(event, 'turn')
  return turn === undefined ? null : { id: String(turn), role: 'start' as const }
}

const replayToolEvidenceDefinition: ConversationNodeDefinitionInput<ReplayEvidence> = {
  kind: replayEvidenceKind,
  match: {
    'turn/start': matchReplayEvidence,
    'tool/call': matchReplayEvidence,
    'assistant/message': event => replayUpdates(event) ? matchReplayEvidence(event) : null,
    [toolActivityRecord]: event => recordedActivity(event) ? matchReplayEvidence(event) : null,
  },
  start(context, { event }) {
    return updateReplayEvidence({
      turn: Number(context.id), calls: [], replies: [], records: new Map(),
    }, event)
  },
  update: ({ state }, { event }) => updateReplayEvidence(state, event),
  buildLocationData({ state }, scope, previous) {
    if (scope !== 'turn' || !state) return null
    if (previous?.value === state) return previous
    return { kind: 'turn', turn: state.turn, key: replayEvidenceKind, value: state }
  },
}

function historicalToolTree(
  context: ConversationNodeContext<unknown>, match: ConversationMatch, reader: ConversationContextReader,
): ToolCallBlock | null {
  const event = stamp(match)
  const turn = eventCoordinate(match.event, 'turn') ?? 0
  const step = eventCoordinate(match.event, 'step') ?? 0
  const evidence = reader.previous<ReplayEvidence>(replayEvidenceKind)?.state
  const unmatched = evidence?.turn === turn ? reconcileReplay(evidence).replies.get(event.seq) : undefined
  const subCalls = (unmatched ?? collectAcpToolActivities(replayUpdates(match.event) ?? []))
    .filter(activity => !codexSubagentEventReference(activity))
    .map(activity => projectActivity(activity, `dsh-acp:${context.id}:${activity.id}`, turn, step, event, event, event))
  if (subCalls.length === 1) return subCalls[0]
  if (subCalls.length === 0) return null
  return {
    kind: 'tool-result', ...event, callId: `dsh-acp:${context.id}`, name: 'ACP',
    args: PartialArguments.fromObject({ description: 'ACP' }), call: null, callTime: null,
    content: [], isError: subCalls.some(call => 'kind' in call && call.isError), subCalls,
  }
}

function replayToolActivityDefinition(target: ToolActivityTarget): ConversationNodeDefinitionInput<ToolCallBlock | null> {
  return {
    kind: `dsh-acp-tool-activity-replay-${target}`,
    target,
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
        return toolNode(context, target, start.event.seq - 0.1, root)
      }
      return hideToolNode(context, target)
    },
  }
}

export function registerToolActivity(conversation: UiConversation): void {
  conversation.events.register(replayToolEvidenceDefinition)
  for (const target of ['chat', 'trajectory'] as const) {
    conversation.events.register(liveToolActivityDefinition(target))
    conversation.events.register(replayToolActivityDefinition(target))
  }
}
