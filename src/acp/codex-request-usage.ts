import { mkdir, mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import type { BackendToolActivity } from '../tools/tool-activity.js'
import type { BackendRequestUsage } from './backend.js'
import type { BackendChildHistoryEntry, BackendChildRequestUsage, BackendChildSessionData } from './child-session.js'
import {
  codexChildThreadId, codexItemEntry, codexTurnEntry, readCodexChildHistory,
} from './codex-child-history.js'
import { execFileCommand } from './command-launch.js'

const reduceTimeout = 2_000
// Full reductions at prompt boundaries can exceed the live polling budget.
const settlementReduceTimeout = 8_000
const liveReadInterval = 1_000
const maxTraceBytes = 32 * 1024 * 1024
const identity = z.string().min(1).max(512)
const tokenCount = z.number().int().nonnegative()
const traceIdentity = {
  trace_id: identity,
  root_thread_id: identity,
}
const manifest = z.object({ ...traceIdentity, schema_version: z.literal(3) })
const traceExecution = z.object({
  status: z.string(),
  started_seq: tokenCount.optional(),
  started_at_unix_ms: tokenCount.nullish(),
  ended_at_unix_ms: tokenCount.nullish(),
})
const traceTurn = z.object({
  codex_turn_id: identity,
  thread_id: identity,
  execution: traceExecution,
  input_item_ids: z.array(identity).optional(),
})
const traceInference = z.object({
  inference_call_id: identity,
  thread_id: identity,
  codex_turn_id: identity.nullable(),
  execution: z.object({ started_seq: tokenCount, status: z.string() }),
  model: identity,
  tool_call_ids_started_by_response: z.array(identity),
  request_item_ids: z.unknown().optional(),
  usage: z.object({
    input_tokens: tokenCount,
    cached_input_tokens: tokenCount,
    cache_write_input_tokens: tokenCount,
    output_tokens: tokenCount,
    reasoning_output_tokens: tokenCount,
  }).nullable(),
})
const records = z.record(z.string(), z.unknown())
const trace = z.object({
  ...traceIdentity,
  // Codex 0.177.3 emits v4 reduced state for a v3 manifest.
  schema_version: z.literal([3, 4]),
  codex_turns: records,
  inference_calls: records,
  tool_calls: records,
  threads: z.unknown().optional(),
  conversation_items: z.unknown().optional(),
  interaction_edges: z.unknown().optional(),
})

const traceTool = z.object({
  tool_call_id: identity,
  thread_id: identity,
  started_by_codex_turn_id: identity,
  model_visible_call_id: identity.nullish(),
  kind: z.object({ type: identity }),
  execution: traceExecution.optional(),
  model_visible_call_item_ids: z.array(identity).optional(),
  model_visible_output_item_ids: z.array(identity).optional(),
})
const traceContinuingTool = traceTool.extend({
  execution: traceExecution.extend({ status: z.literal('completed'), ended_seq: tokenCount }),
  model_visible_call_id: identity,
  model_visible_output_item_ids: z.array(identity).min(1),
})

const traceThread = z.object({
  thread_id: identity,
  origin: z.discriminatedUnion('type', [
    z.object({ type: z.literal('root') }),
    z.object({ type: z.literal('spawned'), parent_thread_id: identity, spawn_edge_id: identity }),
  ]),
  conversation_item_ids: z.array(identity).optional(),
})
const traceItem = z.object({
  item_id: identity,
  thread_id: identity,
  codex_turn_id: identity.nullish(),
  responses_item_id: identity.nullish(),
  call_id: identity.nullish(),
  agent_message: z.unknown().optional(),
  role: z.string().nullish(),
  channel: z.string().nullish(),
  kind: z.string(),
  first_seen_at_unix_ms: tokenCount.optional(),
  body: z.object({ parts: z.array(z.object({ type: z.string(), text: z.string().optional(), summary: z.string().optional() })) }),
})
const traceItemIdentity = traceItem.pick({ item_id: true, thread_id: true })
const traceOutputIdentity = traceItemIdentity.extend({ call_id: identity, codex_turn_id: identity })
const traceRequestItems = z.array(identity)
const spawnEdge = z.object({
  edge_id: identity,
  kind: z.literal('spawn_agent'),
  source: z.object({ type: z.literal('tool_call'), tool_call_id: identity }),
  target: z.discriminatedUnion('type', [
    z.object({ type: z.literal('thread'), thread_id: identity }),
    z.object({ type: z.literal('conversation_item'), item_id: identity }),
  ]),
})

type ReducedTrace = z.infer<typeof trace>
type TraceInference = z.infer<typeof traceInference>
type TurnInference = { call: TraceInference; request?: BackendRequestUsage }
type UsageTools = NonNullable<BackendRequestUsage['tools']>
type ReadUsageTools = () => UsageTools | undefined

export interface CodexRequestUsageTurn {
  read(tools: UsageTools | ReadUsageTools | undefined, signal: AbortSignal, settled?: boolean): Promise<readonly BackendRequestUsage[] | undefined>
}

export function observeCodexRequestUsage(
  turn: CodexRequestUsageTurn, tools: ReadUsageTools,
  publish: (requests: readonly BackendRequestUsage[]) => void, signal: AbortSignal,
) {
  const stop = new AbortController()
  const running = AbortSignal.any([signal, stop.signal])
  let reading: Promise<void> | undefined
  const sample = (deadline = running) => {
    if (deadline.aborted) return
    return reading ??= turn.read(tools, deadline, false).then(requests => {
      if (requests && !running.aborted) publish(requests)
    }).catch(() => {}).finally(() => { reading = undefined })
  }
  // Poll even when the peer is quiet. Updates and tool handoffs can also request a scan.
  const timer = setInterval(() => { void sample() }, liveReadInterval)
  timer.unref()
  return {
    sample,
    async sampleForTool(ready?: () => boolean) {
      // A scan can start before the handoff or race the trace writer.
      const deadline = AbortSignal.any([running, AbortSignal.timeout(reduceTimeout)])
      await reading
      await sample(deadline)
      for (const ms of [50, 150]) {
        if (!ready || ready() || deadline.aborted) break
        await delay(ms, undefined, { signal: deadline }).catch(() => {})
        await sample(deadline)
      }
    },
    close() {
      clearInterval(timer)
      stop.abort()
      return reading
    },
  }
}

export interface CodexTracedChildSession extends BackendChildSessionData {
  delegation: {
    toolId: string
    rootChildId: string
    status?: BackendToolActivity['status']
  }
}

export interface CodexRequestUsageCollector {
  readonly env: NodeJS.ProcessEnv
  begin(sessionId: string, signal: AbortSignal): Promise<CodexRequestUsageTurn | undefined>
  readChildren(rootSessionId: string, signal: AbortSignal): Promise<readonly CodexTracedChildSession[]>
  readChild(rootSessionId: string, sessionId: string, signal: AbortSignal): Promise<BackendChildSessionData | undefined>
  close(): Promise<void>
}

interface Launch {
  command: string
  args: readonly string[]
}

interface CollectorOptions {
  env: NodeJS.ProcessEnv
  cwd: string
  adapter?: Launch
}

const nativeToolKinds = new Map([
  ['exec_command', 'execute'],
  ['write_stdin', 'execute'],
  ['apply_patch', 'edit'],
  ['web_search', 'search'],
])

function requestTools(
  reduced: ReducedTrace, threadId: string, turnId: string, ids: readonly string[], observed?: UsageTools,
): UsageTools[number][] {
  const tools = new Map<string, UsageTools[number]>()
  for (const id of ids) {
    const tool = traceTool.safeParse(reduced.tool_calls[id]).data
    if (!tool || tool.tool_call_id !== id || tool.thread_id !== threadId
      || tool.started_by_codex_turn_id !== turnId) continue
    const matching = observed?.filter(candidate => candidate.id === id || candidate.id === tool.model_visible_call_id) ?? []
    if (matching.length > 1) continue
    const activity = matching[0]
    const kind = nativeToolKinds.get(tool.kind.type)
    const name = activity?.name ?? (kind ? tool.kind.type : undefined)
    const activityKind = activity?.kind ?? kind
    // Without ACP observations, use the same tool ID as the Trace child history.
    const activityId = activity?.id ?? (observed ? id : tool.model_visible_call_id ?? id)
    tools.set(activityId, {
      id: activityId,
      ...(name && { name }),
      ...(activityKind && { kind: activityKind }),
    })
  }
  return [...tools.values()]
}

const threadScope = z.object({ thread_id: identity })

function validateRootRecords(state: ReducedTrace) {
  for (const value of Object.values(state.codex_turns)) {
    const scope = threadScope.safeParse(value).data
    if (!scope || scope.thread_id === state.root_thread_id) traceTurn.parse(value)
  }
  for (const value of Object.values(state.inference_calls)) {
    const scope = threadScope.safeParse(value).data
    if (!scope || scope.thread_id === state.root_thread_id) traceInference.parse(value)
  }
}

function inferenceUsage(call: TraceInference) {
  if (call.execution.status !== 'completed' || !call.usage) return
  const {
    input_tokens: input, cached_input_tokens: read, cache_write_input_tokens: write,
    output_tokens: output, reasoning_output_tokens: reasoning,
  } = call.usage
  const total = input + output
  if (read + write > input || reasoning > output || !Number.isSafeInteger(total)) return
  return {
    inputTokens: input - read - write,
    cachedReadTokens: read,
    cachedWriteTokens: write,
    outputTokens: output,
    thoughtTokens: reasoning,
    totalTokens: total,
  }
}

function provesToolContinuation(
  tools: Record<string, unknown>, items: Record<string, unknown>,
  from: TraceInference, next: TraceInference, ambiguousTools: ReadonlySet<string>,
): boolean {
  const received = traceRequestItems.safeParse(next.request_item_ids).data
  if (!received) return false
  const receivedIds = new Set(received)
  if (receivedIds.size !== received.length) return false

  const callIds = new Set<string>()
  const outputIds = new Set<string>()
  for (const id of from.tool_call_ids_started_by_response) {
    const tool = traceContinuingTool.safeParse(tools[id]).data
    if (!tool || ambiguousTools.has(id) || tool.tool_call_id !== id || tool.thread_id !== from.thread_id
      || tool.started_by_codex_turn_id !== from.codex_turn_id || callIds.has(tool.model_visible_call_id)
      || tool.execution.ended_seq < from.execution.started_seq || tool.execution.ended_seq > next.execution.started_seq) return false
    callIds.add(tool.model_visible_call_id)
    for (const itemId of tool.model_visible_output_item_ids) {
      if (!receivedIds.has(itemId) || outputIds.has(itemId)) return false
      const item = traceOutputIdentity.safeParse(items[itemId]).data
      if (item?.item_id !== itemId || item.call_id !== tool.model_visible_call_id
        || item.thread_id !== from.thread_id || item.codex_turn_id !== from.codex_turn_id) return false
      outputIds.add(itemId)
    }
  }
  return true
}

function addRequestContinuations(reduced: ReducedTrace, inferences: readonly TurnInference[]) {
  const items = reduced.conversation_items
  if (inferences.length < 2 || !items || typeof items !== 'object' || Array.isArray(items)) return

  const claimedTools = new Set<string>()
  const ambiguousTools = new Set<string>()
  for (const { call } of inferences) {
    for (const id of call.tool_call_ids_started_by_response) {
      if (claimedTools.has(id)) ambiguousTools.add(id)
      claimedTools.add(id)
    }
  }

  for (let index = 0; index < inferences.length - 1; index++) {
    const { call, request } = inferences[index]
    const { call: next } = inferences[index + 1]
    if (!request || !call.tool_call_ids_started_by_response.length
      || (next.execution.status !== 'completed' && next.execution.status !== 'running')) continue
    const start = call.execution.started_seq
    const nextStart = next.execution.started_seq
    if (start === nextStart || start === inferences[index - 1]?.call.execution.started_seq
      || nextStart === inferences[index + 2]?.call.execution.started_seq) continue

    if (provesToolContinuation(reduced.tool_calls, items as Record<string, unknown>, call, next, ambiguousTools)) {
      request.continuation = {
        nextRequestId: `codex:${next.thread_id}:${next.inference_call_id}`,
        toolCallIds: call.tool_call_ids_started_by_response,
      }
    }
  }
}

function turnRequests(
  reduced: ReducedTrace, turnId: string, observed: UsageTools, settled: boolean,
): readonly BackendRequestUsage[] | undefined {
  const threadId = reduced.root_thread_id
  const inferences: TurnInference[] = []
  for (const [id, value] of Object.entries(reduced.inference_calls)) {
    const scope = threadScope.safeParse(value).data
    if (scope?.thread_id !== threadId) continue
    const call = traceInference.safeParse(value).data
    if (call?.codex_turn_id !== turnId) continue
    if (call.inference_call_id !== id) return
    // In-flight calls still determine which requests are adjacent.
    const inference: TurnInference = { call }
    inferences.push(inference)
    if (call.execution.status !== 'completed' || !call.usage) {
      if (settled) return
      continue
    }
    const usage = inferenceUsage(call)
    if (!usage) return
    const tools = requestTools(reduced, threadId, turnId, call.tool_call_ids_started_by_response, observed)
    inference.request = {
      requestId: `codex:${threadId}:${id}`,
      granularity: 'request',
      responseModel: call.model,
      usage,
      ...(tools.length > 0 && { tools }),
    }
  }
  inferences.sort((a, b) => a.call.execution.started_seq - b.call.execution.started_seq)
  addRequestContinuations(reduced, inferences)
  const requests = inferences.flatMap(({ request }) => request ? [request] : [])
  return requests.length > 0 ? requests : undefined
}

function verifiedTurns(snapshot: ReducedTrace) {
  const turns = new Map<string, z.infer<typeof traceTurn>>()
  for (const [id, value] of Object.entries(snapshot.codex_turns)) {
    const turn = traceTurn.safeParse(value).data
    if (turn?.codex_turn_id === id) turns.set(id, turn)
  }
  return turns
}

function sessionTurns(snapshots: readonly ReducedTrace[]) {
  return snapshots.flatMap(snapshot => [...verifiedTurns(snapshot)]
    .filter(([, turn]) => turn.thread_id === snapshot.root_thread_id)
    .map(([id, turn]) => ({ id, status: turn.execution.status, snapshot })))
}

function verifiedSpawnTool(
  child: z.infer<typeof traceThread>,
  edges: Record<string, unknown>,
  items: Record<string, unknown>,
  tools: Record<string, unknown>,
  turns: ReturnType<typeof verifiedTurns>,
) {
  if (child.origin.type !== 'spawned') return
  const { parent_thread_id: parentId, spawn_edge_id: edgeId } = child.origin
  const edge = spawnEdge.safeParse(edges[edgeId]).data
  if (!edge || edge.edge_id !== edgeId) return
  const tool = traceTool.safeParse(tools[edge.source.tool_call_id]).data
  if (tool?.tool_call_id !== edge.source.tool_call_id || tool.thread_id !== parentId
    || turns.get(tool.started_by_codex_turn_id)?.thread_id !== parentId) return
  if (edge.target.type === 'thread') return edge.target.thread_id === child.thread_id ? tool : undefined
  const target = traceItemIdentity.safeParse(items[edge.target.item_id]).data
  if (target?.item_id === edge.target.item_id && target.thread_id === child.thread_id) return tool
}

function spawnStatus(status: string | undefined): BackendToolActivity['status'] {
  if (status === 'running') return 'in_progress'
  if (status === 'pending' || status === 'in_progress' || status === 'completed' || status === 'failed') return status
}

function childThreads(
  snapshot: ReducedTrace,
  items: Record<string, unknown>,
  turns: ReturnType<typeof verifiedTurns>,
) {
  const values = records.safeParse(snapshot.threads).data ?? {}
  const edges = records.safeParse(snapshot.interaction_edges).data ?? {}
  const root = traceThread.safeParse(values[snapshot.root_thread_id]).data
  if (root?.thread_id !== snapshot.root_thread_id || root.origin.type !== 'root') return []
  const byParent = new Map<string, { thread: z.infer<typeof traceThread>; tool: z.infer<typeof traceTool> }[]>()
  for (const [id, value] of Object.entries(values)) {
    const thread = traceThread.safeParse(value).data
    if (thread?.thread_id !== id || thread.origin.type !== 'spawned') continue
    const tool = verifiedSpawnTool(thread, edges, items, snapshot.tool_calls, turns)
    if (!tool) continue
    const parentId = thread.origin.parent_thread_id
    const children = byParent.get(parentId) ?? []
    children.push({ thread, tool })
    byParent.set(parentId, children)
  }
  const descendants = (byParent.get(root.thread_id) ?? []).map(({ thread, tool }) => {
    const status = spawnStatus(tool.execution?.status)
    const delegation: CodexTracedChildSession['delegation'] = {
      toolId: tool.model_visible_call_id ?? tool.tool_call_id,
      rootChildId: thread.thread_id,
      ...(status && { status }),
    }
    return { thread, delegation }
  })
  for (const { thread: parent, delegation } of descendants) {
    for (const { thread } of byParent.get(parent.thread_id) ?? []) descendants.push({ thread, delegation })
  }
  return descendants
}

function textFromItem(item: z.infer<typeof traceItem>) {
  return item.body.parts.filter(part => part.type === 'text').map(part => part.text ?? '').join('')
}

const commandArgs = z.object({ cmd: z.string().optional(), workdir: z.string().optional() })

function commandFields(call: z.infer<typeof traceItem> | undefined) {
  const summary = call?.body.parts.find(part => part.type === 'json')?.summary
  if (!summary) return
  try {
    const args = commandArgs.safeParse(JSON.parse(summary)).data
    if (args) return {
      ...(args.cmd !== undefined && { command: args.cmd }),
      ...(args.workdir !== undefined && { cwd: args.workdir }),
    }
  } catch {
    // Trace summaries can be truncated. The tool identity is still usable.
  }
}

function traceChildHistory(
  thread: z.infer<typeof traceThread>,
  items: Record<string, unknown>,
  tools: readonly z.infer<typeof traceTool>[],
  turns: readonly z.infer<typeof traceTurn>[],
): BackendChildHistoryEntry[] {
  const verified = new Map<string, z.infer<typeof traceItem>>()
  const entries = new Map<string, BackendChildHistoryEntry>()
  const turnById = new Map(turns.map(turn => [turn.codex_turn_id, turn]))
  for (const turn of turns) {
    const entry = codexTurnEntry({ id: turn.codex_turn_id, status: turn.execution.status }, {
      ...(turn.execution.started_at_unix_ms != null && { startedAtMs: turn.execution.started_at_unix_ms }),
      ...(turn.execution.ended_at_unix_ms != null && { completedAtMs: turn.execution.ended_at_unix_ms }),
    })
    entries.set(entry.id, entry)
  }
  for (const id of thread.conversation_item_ids ?? []) {
    const item = traceItem.safeParse(items[id]).data
    if (item?.item_id !== id || item.thread_id !== thread.thread_id || !item.codex_turn_id
      || !turnById.has(item.codex_turn_id)) continue
    verified.set(id, item)
    if (!item.responses_item_id || item.agent_message != null) continue
    const text = textFromItem(item)
    if (!text) continue
    const turn = turnById.get(item.codex_turn_id)
    const type = item.role === 'user' && item.kind === 'message' && turn?.input_item_ids?.includes(id) ? 'userMessage'
      : item.role === 'assistant' && item.kind === 'message' ? 'agentMessage'
      : item.role === 'assistant' && item.kind === 'reasoning' ? 'reasoning' : undefined
    if (!type) continue
    const content = type === 'userMessage' ? [{ type: 'text', text }] : type === 'reasoning' ? [text] : undefined
    const entry = codexItemEntry(item.codex_turn_id, { id: item.responses_item_id, type }, {
      ...(content ? { content } : { text }),
      ...(item.first_seen_at_unix_ms !== undefined && { startedAtMs: item.first_seen_at_unix_ms }),
    })
    entries.set(entry.id, entry)
  }
  for (const tool of tools) {
    const turnId = tool.started_by_codex_turn_id
    const id = tool.model_visible_call_id ?? tool.tool_call_id
    const execution = tool.execution
    const findItems = (ids: readonly string[] | undefined) => (ids ?? [])
      .map(itemId => verified.get(itemId))
      .filter(item => item?.codex_turn_id === turnId && (item.call_id === id || item.call_id === tool.tool_call_id))
    const [call] = findItems(tool.model_visible_call_item_ids)
    const output = findItems(tool.model_visible_output_item_ids).map(item => item && textFromItem(item)).filter(Boolean).join('\n')
    const type = tool.kind.type === 'exec_command' ? 'commandExecution' : 'toolCall'
    const entry = codexItemEntry(turnId, { id, type }, {
      tool: tool.kind.type,
      ...(execution && { status: execution.status }),
      ...(execution?.started_at_unix_ms != null && { startedAtMs: execution.started_at_unix_ms }),
      ...(execution?.ended_at_unix_ms != null && { completedAtMs: execution.ended_at_unix_ms }),
      ...(type === 'commandExecution' && commandFields(call)),
      ...(output && { aggregatedOutput: output }),
    })
    entries.set(entry.id, entry)
  }
  return [...entries.values()].sort((a, b) => Number(a.data.startedAtMs ?? 0) - Number(b.data.startedAtMs ?? 0))
}

function childrenInSnapshot(snapshot: ReducedTrace): CodexTracedChildSession[] {
  const items = records.safeParse(snapshot.conversation_items).data ?? {}
  const turns = verifiedTurns(snapshot)
  const threads = childThreads(snapshot, items, turns)
  const data = new Map(threads.map(({ thread }) => [thread.thread_id, {
    turns: [] as z.infer<typeof traceTurn>[],
    tools: [] as z.infer<typeof traceTool>[],
    usages: [] as { order: number; usage: BackendChildRequestUsage }[],
  }]))
  for (const turn of turns.values()) data.get(turn.thread_id)?.turns.push(turn)
  for (const [id, value] of Object.entries(snapshot.tool_calls)) {
    const tool = traceTool.safeParse(value).data
    if (tool?.tool_call_id === id && turns.get(tool.started_by_codex_turn_id)?.thread_id === tool.thread_id) {
      data.get(tool.thread_id)?.tools.push(tool)
    }
  }
  for (const [id, value] of Object.entries(snapshot.inference_calls)) {
    const call = traceInference.safeParse(value).data
    if (call?.inference_call_id !== id || !call.codex_turn_id
      || turns.get(call.codex_turn_id)?.thread_id !== call.thread_id) continue
    const child = data.get(call.thread_id)
    const usage = child && inferenceUsage(call)
    if (!usage) continue
    const tools = requestTools(snapshot, call.thread_id, call.codex_turn_id, call.tool_call_ids_started_by_response)
    child.usages.push({
      order: call.execution.started_seq,
      usage: {
        id: `codex:${call.thread_id}:${id}`,
        model: call.model,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cachedReadTokens,
        cacheWriteTokens: usage.cachedWriteTokens,
        reasoningTokens: usage.thoughtTokens,
        totalTokens: usage.totalTokens,
        ...(tools.length > 0 && { tools }),
      },
    })
  }
  return threads.map(({ thread, delegation }) => {
    const { turns, tools, usages } = data.get(thread.thread_id)!
    return {
      sessionId: thread.thread_id,
      delegation,
      entries: traceChildHistory(thread, items, tools, turns),
      usages: usages.sort((a, b) => a.order - b.order).map(({ usage }) => usage),
    }
  })
}

function mergeChildData(
  sessionId: string, data: readonly BackendChildSessionData[],
): BackendChildSessionData {
  const entries = new Map<string, BackendChildHistoryEntry>()
  const usages = new Map<string, BackendChildRequestUsage>()
  for (const snapshot of data) {
    for (const entry of snapshot.entries) {
      const previous = entries.get(entry.id)
      entries.set(entry.id, previous ? { ...entry, data: { ...previous.data, ...entry.data } } : entry)
    }
    for (const usage of snapshot.usages) usages.set(usage.id, usage)
  }
  return { sessionId, entries: [...entries.values()], usages: [...usages.values()] }
}

class TraceCollector implements CodexRequestUsageCollector {
  private readonly stop = new AbortController()
  private readonly scans = new Set<Promise<ReducedTrace[]>>()
  private readonly cache = new Map<string, { size: number; mtime: number; state: ReducedTrace }>()
  private nextOutput = 0
  private closed?: Promise<void>

  constructor(
    readonly env: NodeJS.ProcessEnv,
    private readonly root: string,
    private readonly traceRoot: string,
    private readonly cwd: string,
    private readonly reducer: Launch,
  ) {}

  private async reduce(bundle: string, sessionId: string, signal: AbortSignal, timeout: number): Promise<ReducedTrace> {
    const meta = manifest.parse(JSON.parse(await readFile(join(bundle, 'manifest.json'), 'utf8')))
    const log = await stat(join(bundle, 'trace.jsonl'))
    if (meta.root_thread_id !== sessionId || !log.isFile() || log.size > maxTraceBytes) {
      throw new Error('Unsupported Codex trace bundle')
    }
    const cached = this.cache.get(bundle)
    if (cached?.size === log.size && cached.mtime === log.mtimeMs && cached.state.trace_id === meta.trace_id) {
      return cached.state
    }

    const output = join(this.root, `state-${++this.nextOutput}.json`)
    try {
      await execFileCommand(this.reducer.command, [...this.reducer.args, 'debug', 'trace-reduce', bundle, '-o', output], {
        cwd: this.cwd, env: this.env, signal, timeout, maxBuffer: 128 * 1024, windowsHide: true,
      })
      if ((await stat(output)).size > maxTraceBytes) throw new Error('Codex trace state is too large')
      const state = trace.parse(JSON.parse(await readFile(output, 'utf8')))
      if (state.root_thread_id !== sessionId || state.trace_id !== meta.trace_id) {
        throw new Error('Codex trace identity changed')
      }
      validateRootRecords(state)
      this.cache.set(bundle, { size: log.size, mtime: log.mtimeMs, state })
      return state
    } finally {
      await rm(output, { force: true })
    }
  }

  private async sessionSnapshot(sessionId: string, signal: AbortSignal, timeout: number): Promise<ReducedTrace[]> {
    const snapshots: ReducedTrace[] = []
    const entries = await readdir(this.traceRoot, { withFileTypes: true })
    for (const entry of entries) {
      signal.throwIfAborted()
      // Schema 3 names the bundle trace-<trace_id>-<rollout_id>. Verify both identities after reduction.
      if (!entry.isDirectory() || !entry.name.startsWith('trace-') || !entry.name.endsWith(`-${sessionId}`)) continue
      snapshots.push(await this.reduce(join(this.traceRoot, entry.name), sessionId, signal, timeout))
    }
    return snapshots
  }

  private async snapshot(sessionId: string, signal: AbortSignal, timeout = reduceTimeout): Promise<ReducedTrace[] | undefined> {
    if (signal.aborted || this.stop.signal.aborted) return
    const work = this.sessionSnapshot(sessionId, AbortSignal.any([signal, this.stop.signal]), timeout)
    this.scans.add(work)
    try {
      return await work
    } catch {
      // Trace support is optional. ACP still provides its own turn usage.
      return undefined
    } finally {
      this.scans.delete(work)
    }
  }

  async begin(sessionId: string, signal: AbortSignal): Promise<CodexRequestUsageTurn | undefined> {
    const baseline = await this.snapshot(sessionId, signal, settlementReduceTimeout)
    if (!baseline) return
    const known = new Set(sessionTurns(baseline).map(({ id }) => id))
    return {
      read: async (tools, signal, settled = true) => {
        const current = await this.snapshot(sessionId, signal, settled ? settlementReduceTimeout : reduceTimeout)
        if (!current) return
        const fresh = sessionTurns(current).filter(({ id }) => !known.has(id))
        if (fresh.length !== 1 || (settled && fresh[0].status !== 'completed')) return
        const [{ snapshot, id }] = fresh
        // ACP activity can arrive while the trace reducer is reading the inference.
        const observed = typeof tools === 'function' ? tools() : tools
        return turnRequests(snapshot, id, observed ?? [], settled)
      },
    }
  }

  async readChildren(rootSessionId: string, signal: AbortSignal): Promise<readonly CodexTracedChildSession[]> {
    const current = await this.snapshot(rootSessionId, signal)
    const bySession = new Map<string, CodexTracedChildSession[]>()
    const delegations = new Map<string, CodexTracedChildSession['delegation']>()
    for (const child of current?.flatMap(childrenInSnapshot) ?? []) {
      const history = bySession.get(child.sessionId) ?? []
      history.push(child)
      bySession.set(child.sessionId, history)
      if (child.sessionId === child.delegation.rootChildId) delegations.set(child.sessionId, child.delegation)
    }
    return [...bySession].map(([id, data]) => ({
      ...mergeChildData(id, data),
      delegation: delegations.get(data.at(-1)!.delegation.rootChildId)!,
    }))
  }

  async readChild(rootSessionId: string, sessionId: string, signal: AbortSignal): Promise<BackendChildSessionData | undefined> {
    const threadId = codexChildThreadId(rootSessionId, sessionId)
    if (!threadId || this.stop.signal.aborted || signal.aborted) return
    const [children, history] = await Promise.all([
      this.readChildren(rootSessionId, signal),
      readCodexChildHistory({ ...this.reducer, cwd: this.cwd, env: this.env }, rootSessionId, sessionId,
        AbortSignal.any([signal, this.stop.signal])),
    ])
    const trace = children.find(child => child.sessionId === threadId)
    if (history) return { ...history, usages: trace?.usages ?? history.usages }
    if (trace) {
      const { delegation: _delegation, ...data } = trace
      return { ...data, sessionId }
    }
  }

  close(): Promise<void> {
    this.stop.abort()
    return this.closed ??= Promise.allSettled(this.scans)
      .then(() => rm(this.root, { recursive: true, force: true }))
      .catch(() => {})
  }
}

/** Use the adapter's CLI passthrough when it runs its bundled Codex dependency. */
export async function createCodexRequestUsage(options: CollectorOptions): Promise<CodexRequestUsageCollector | undefined> {
  const { env, cwd, adapter } = options
  if (env.CODEX_ROLLOUT_TRACE_ROOT) return
  const reducer = env.CODEX_PATH
    ? { command: env.CODEX_PATH, args: [] }
    : adapter && { command: adapter.command, args: [...adapter.args, 'cli'] }
  if (!reducer) return
  let root: string | undefined
  try {
    root = await mkdtemp(join(tmpdir(), 'dsh-acp-codex-'))
    const traceRoot = join(root, 'trace')
    await mkdir(traceRoot, { mode: 0o700 })
    return new TraceCollector({ ...env, CODEX_ROLLOUT_TRACE_ROOT: traceRoot }, root, traceRoot, cwd, reducer)
  } catch {
    if (root) await rm(root, { recursive: true, force: true }).catch(() => {})
    return undefined
  }
}
