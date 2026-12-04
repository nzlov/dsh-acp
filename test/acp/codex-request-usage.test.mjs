import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { createCodexRequestUsage } from '../../lib/acp/codex-request-usage.js'

const threadId = 'codex-session'
const knownTurn = 'previous-turn'
const currentTurn = 'current-turn'
const signal = new AbortController().signal
const emptyState = (session, traceId = 'trace-id') => ({
  schema_version: 3,
  trace_id: traceId,
  root_thread_id: session,
  codex_turns: {},
  inference_calls: {},
  tool_calls: {},
})
const turn = (id, thread = threadId, status = 'completed') => ({
  codex_turn_id: id, thread_id: thread, execution: { status },
})
const inference = (id, codexTurn, seq, {
  thread = threadId, status = 'completed', tools = [], usage,
} = {}) => ({
  inference_call_id: id,
  thread_id: thread,
  codex_turn_id: codexTurn,
  execution: { started_seq: seq, status },
  model: 'gpt-5.4',
  tool_call_ids_started_by_response: tools,
  usage: usage === null ? null : {
    input_tokens: 100, cached_input_tokens: 20, cache_write_input_tokens: 5,
    output_tokens: 10, reasoning_output_tokens: 3, ...usage,
  },
})
const activity = (id, type, options = {}) => ({
  tool_call_id: id, thread_id: threadId, started_by_codex_turn_id: currentTurn, kind: { type }, ...options,
})

async function collectorFixture(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-acp-codex-test-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const reducer = join(cwd, 'mock-codex-acp.mjs')
  await writeFile(reducer, `
    import assert from 'node:assert/strict'
    import { copyFile } from 'node:fs/promises'
    import { join } from 'node:path'
    const args = process.argv.slice(2)
    assert.deepEqual(args.slice(0, 3), ['cli', 'debug', 'trace-reduce'])
    assert.equal(args[4], '-o')
    await copyFile(join(args[3], 'trace.jsonl'), args[5])
  `)
  const env = { ...process.env, CODEX_PATH: undefined, CODEX_ROLLOUT_TRACE_ROOT: undefined }
  const collector = await createCodexRequestUsage({ env, cwd, adapter: { command: process.execPath, args: [reducer] } })
  assert.ok(collector)
  assert.equal(env.CODEX_ROLLOUT_TRACE_ROOT, undefined)
  t.after(() => collector.close())
  const traceRoot = collector.env.CODEX_ROLLOUT_TRACE_ROOT
  return {
    collector,
    async save(state, reduced = state) {
      const { trace_id, root_thread_id, schema_version } = state
      const bundle = join(traceRoot, `trace-${trace_id}-${root_thread_id}`)
      await mkdir(bundle, { recursive: true })
      await writeFile(join(bundle, 'manifest.json'), JSON.stringify({ trace_id, root_thread_id, schema_version }))
      await writeFile(join(bundle, 'trace.jsonl'), JSON.stringify(reduced))
    },
  }
}

test('reads completed Codex requests in order and assigns only verified tool IDs', async t => {
  const { collector, save } = await collectorFixture(t)
  const state = emptyState(threadId)
  state.codex_turns[knownTurn] = turn(knownTurn)
  state.inference_calls.old = inference('old', knownTurn, 5)
  await save(state)
  const round = await collector.begin(threadId, signal)
  assert.ok(round)

  const foreign = emptyState('foreign-session')
  foreign.codex_turns[currentTurn] = turn(currentTurn, foreign.root_thread_id)
  foreign.inference_calls.unrelated = inference('unrelated', currentTurn, 0, { thread: foreign.root_thread_id })
  await save(foreign)
  state.codex_turns[currentTurn] = turn(currentTurn, threadId, 'running')
  state.codex_turns.childTurn = turn('childTurn', 'child')
  state.inference_calls.second = inference('second', currentTurn, 20, { status: 'running', usage: null })
  state.inference_calls.first = inference('first', currentTurn, 10, { tools: ['exec', 'edit', 'foreign', 'absent'] })
  state.inference_calls.child = inference('child', currentTurn, 15, { thread: 'child' })
  state.tool_calls.exec = activity('exec', 'exec_command', { model_visible_call_id: 'confirmed-exec' })
  state.tool_calls.edit = activity('edit', 'apply_patch')
  state.tool_calls.foreign = activity('foreign', 'apply_patch', { started_by_codex_turn_id: knownTurn })
  await save(state)

  const observed = [
    { id: 'confirmed-exec', name: 'exec_command', kind: 'execute' },
    { id: 'another-id', name: 'exec_command', kind: 'execute' },
    { id: 'foreign', name: 'wrong-turn', kind: 'edit' },
    { id: 'absent', name: 'unverified-name', kind: 'edit' },
  ]
  const first = {
    requestId: `codex:${threadId}:first`,
    granularity: 'request',
    responseModel: 'gpt-5.4',
    usage: { inputTokens: 75, cachedReadTokens: 20, cachedWriteTokens: 5, outputTokens: 10, thoughtTokens: 3, totalTokens: 110 },
    tools: [observed[0], { id: 'edit', name: 'apply_patch', kind: 'edit' }],
  }
  assert.equal(await round.read(observed, signal), undefined)
  let currentTools = []
  const liveRead = round.read(() => currentTools, signal, false)
  currentTools = observed
  assert.deepEqual(await liveRead, [first])

  state.codex_turns[currentTurn] = turn(currentTurn)
  state.inference_calls.second = inference('second', currentTurn, 20, {
    usage: { input_tokens: 120, cached_input_tokens: 40, cache_write_input_tokens: 0, output_tokens: 15, reasoning_output_tokens: 4 },
  })
  await save(state)
  assert.deepEqual(await round.read(observed, signal), [
    first,
    {
      requestId: `codex:${threadId}:second`,
      granularity: 'request',
      responseModel: 'gpt-5.4',
      usage: { inputTokens: 80, cachedReadTokens: 40, cachedWriteTokens: 0, outputTokens: 15, thoughtTokens: 4, totalTokens: 135 },
    },
  ])
  assert.equal(await (await collector.begin(threadId, signal)).read(observed, signal), undefined)

  const traceRoot = collector.env.CODEX_ROLLOUT_TRACE_ROOT
  assert.deepEqual(await readdir(dirname(traceRoot)), ['trace'])
  await collector.close()
  await collector.close()
  await assert.rejects(access(dirname(traceRoot)), { code: 'ENOENT' })
  assert.equal(await collector.begin(threadId, signal), undefined)
})

test('drops unsupported, inconsistent, interrupted, and ambiguous Codex snapshots', async t => {
  const { collector, save } = await collectorFixture(t)
  const round = await collector.begin(threadId, signal)
  const state = emptyState(threadId)
  state.codex_turns[currentTurn] = turn(currentTurn)
  state.inference_calls.first = inference('first', currentTurn, 10, { usage: { cached_input_tokens: 101 } })
  await save(state)
  assert.equal(await round.read(undefined, signal), undefined)

  state.inference_calls.first = inference('first', currentTurn, 10)
  await save(state, { ...state, schema_version: 4 })
  assert.equal(await round.read(undefined, signal), undefined)
  assert.equal(await collector.begin(threadId, signal), undefined)

  await save(state, { ...state, root_thread_id: 'other' })
  assert.equal(await round.read(undefined, signal), undefined)

  await save(state, { ...state, trace_id: 'unverified' })
  assert.equal(await round.read(undefined, signal), undefined)

  state.inference_calls.first = inference('first', currentTurn, 10, { status: 'failed', usage: null })
  await save(state)
  assert.equal(await round.read(undefined, signal), undefined)

  state.inference_calls.first = inference('first', currentTurn, 10)
  await save(state)
  assert.equal(await round.read(undefined, AbortSignal.abort()), undefined)
  assert.equal((await round.read(undefined, signal)).length, 1)

  const ambiguous = emptyState(threadId, 'new-trace')
  ambiguous.codex_turns[currentTurn] = turn(currentTurn)
  ambiguous.inference_calls.first = inference('first', currentTurn, 10)
  await save(ambiguous)
  assert.equal(await round.read(undefined, signal), undefined)
})

test('reads completed descendant requests and verified history without affecting the root turn', async t => {
  const { collector, save } = await collectorFixture(t)
  const round = await collector.begin(threadId, signal)
  const state = emptyState(threadId)
  state.codex_turns = {
    [currentTurn]: turn(currentTurn),
    childTurn: turn('childTurn', 'child', 'running'),
    secondChildTurn: turn('secondChildTurn', 'child'),
    grandchildTurn: turn('grandchildTurn', 'grandchild'),
    externalTurn: turn('externalTurn', 'external'),
  }
  state.threads = {
    [threadId]: { thread_id: threadId, origin: { type: 'root' } },
  }
  state.conversation_items = {}
  state.interaction_edges = {}
  const spawn = (id, parent, parentTurn, target = { type: 'thread', thread_id: id }) => {
    const spawnId = 'spawn-' + id
    const edgeId = 'edge-' + id
    state.threads[id] = {
      thread_id: id,
      origin: { type: 'spawned', parent_thread_id: parent, spawn_edge_id: edgeId },
    }
    state.interaction_edges[edgeId] = {
      edge_id: edgeId, kind: 'spawn_agent', source: { type: 'tool_call', tool_call_id: spawnId }, target,
    }
    state.tool_calls[spawnId] = activity(spawnId, 'spawn_agent', {
      thread_id: parent, started_by_codex_turn_id: parentTurn,
    })
  }
  spawn('child', threadId, currentTurn)
  Object.assign(state.tool_calls['spawn-child'], {
    model_visible_call_id: 'visible-spawn-child',
    execution: { status: 'running' },
  })
  spawn('grandchild', 'child', 'childTurn', { type: 'conversation_item', item_id: 'grandchildMessage' })
  state.tool_calls['spawn-grandchild'].execution = { status: 'completed' }
  spawn('rawChild', threadId, currentTurn)
  state.tool_calls['spawn-rawChild'].execution = { status: 'unknown' }
  spawn('noStatusChild', threadId, currentTurn)
  spawn('external', threadId, currentTurn, { type: 'thread', thread_id: 'other' })
  spawn('wrongParentTurn', 'child', currentTurn)
  state.conversation_items.grandchildMessage = {
    item_id: 'grandchildMessage', thread_id: 'grandchild', codex_turn_id: 'grandchildTurn', role: 'assistant',
    responses_item_id: 'grandchild-reply', kind: 'message', body: { parts: [{ type: 'text', text: 'Nested reply' }] },
  }
  state.conversation_items.answer = {
    item_id: 'answer', thread_id: 'child', codex_turn_id: 'childTurn', role: 'assistant',
    responses_item_id: 'child-reply', kind: 'message', body: { parts: [{ type: 'text', text: 'Child reply' }] },
  }
  state.conversation_items.call = {
    item_id: 'call', thread_id: 'child', codex_turn_id: 'childTurn', role: 'assistant',
    kind: 'function_call', call_id: 'child-exec', body: { parts: [{ type: 'json', summary: '{"cmd":"printf probe"}' }] },
  }
  state.conversation_items.output = {
    item_id: 'output', thread_id: 'child', codex_turn_id: 'childTurn', role: 'tool',
    kind: 'function_call_output', call_id: 'child-exec', body: { parts: [{ type: 'text', text: 'probe' }] },
  }
  state.threads.child.conversation_item_ids = ['answer', 'call', 'output', 'grandchildMessage']
  state.threads.grandchild.conversation_item_ids = ['grandchildMessage']
  state.tool_calls.exec = activity('exec', 'exec_command', {
    thread_id: 'child',
    started_by_codex_turn_id: 'childTurn',
    model_visible_call_id: 'child-exec',
    model_visible_call_item_ids: ['call'],
    model_visible_output_item_ids: ['output'],
    execution: { status: 'completed' },
  })
  state.tool_calls.otherTurn = activity('otherTurn', 'apply_patch', {
    thread_id: 'child', started_by_codex_turn_id: 'secondChildTurn',
  })
  state.tool_calls.wrongKey = activity('other-id', 'exec_command', {
    thread_id: 'child', started_by_codex_turn_id: 'childTurn',
  })
  state.inference_calls = {
    parent: inference('parent', currentTurn, 1, { tools: ['exec'] }),
    second: inference('second', 'secondChildTurn', 9, { thread: 'child', tools: ['exec'] }),
    first: inference('first', 'childTurn', 4, {
      thread: 'child', tools: ['exec', 'spawn-child', 'otherTurn', 'wrongKey', 'missing', 'exec'],
    }),
    pending: inference('pending', 'childTurn', 8, { thread: 'child', status: 'running', usage: null }),
    badTokens: inference('badTokens', 'childTurn', 7, { thread: 'child', usage: { cached_input_tokens: 109 } }),
    badId: inference('some-other-id', 'childTurn', 6, { thread: 'child' }),
    badTurn: inference('badTurn', currentTurn, 10, { thread: 'child' }),
    malformed: { thread_id: 'child', codex_turn_id: 'childTurn' },
    nested: inference('nested', 'grandchildTurn', 5, { thread: 'grandchild' }),
    external: inference('external', 'externalTurn', 3, { thread: 'external' }),
  }
  await save(state)
  const root = await round.read(undefined, signal)
  assert.deepEqual(root.map(request => request.requestId), ['codex:codex-session:parent'])
  assert.equal(root[0].usage.totalTokens, 110)
  assert.equal(root[0].tools, undefined)

  const children = await collector.readChildren(threadId, signal)
  const rootDelegation = { toolId: 'visible-spawn-child', rootChildId: 'child', status: 'in_progress' }
  assert.deepEqual(children.map(({ sessionId, delegation }) => ({ sessionId, delegation })), [
    { sessionId: 'child', delegation: rootDelegation },
    { sessionId: 'rawChild', delegation: { toolId: 'spawn-rawChild', rootChildId: 'rawChild' } },
    { sessionId: 'noStatusChild', delegation: { toolId: 'spawn-noStatusChild', rootChildId: 'noStatusChild' } },
    { sessionId: 'grandchild', delegation: rootDelegation },
  ])
  const [child, , , grandchild] = children
  assert.ok(children.every(child => !Object.hasOwn(child, 'historyComplete')))
  assert.deepEqual(child.usages.map(usage => usage.id), ['codex:child:first', 'codex:child:second'])
  assert.deepEqual(child.usages[0], {
    id: 'codex:child:first', model: 'gpt-5.4', inputTokens: 75, outputTokens: 10,
    cacheReadTokens: 20, cacheWriteTokens: 5, reasoningTokens: 3, totalTokens: 110,
    tools: [{ id: 'child-exec', name: 'exec_command', kind: 'execute' }],
  })
  assert.equal(child.usages[1].tools, undefined)
  assert.equal(child.entries.find(entry => entry.kind === 'agentMessage').data.text, 'Child reply')
  assert.deepEqual(child.entries.find(entry => entry.kind === 'commandExecution'), {
    id: 'codex:item:childTurn:child-exec',
    kind: 'commandExecution',
    data: { turnId: 'childTurn', itemId: 'child-exec', tool: 'exec_command', status: 'completed', command: 'printf probe', aggregatedOutput: 'probe' },
  })
  assert.equal(grandchild.usages[0].id, 'codex:grandchild:nested')
  assert.equal(grandchild.entries.find(entry => entry.kind === 'agentMessage').data.text, 'Nested reply')
  assert.deepEqual(JSON.parse(JSON.stringify(children)), children)

  await save({ ...state, trace_id: 'second-observation' })
  assert.deepEqual(await collector.readChildren(threadId, signal), children)
  assert.deepEqual(await collector.readChildren(threadId, AbortSignal.abort()), [])
  const { delegation: _delegation, ...childData } = child
  assert.deepEqual(await collector.readChild(threadId, 'child', signal), childData)
  const alias = 'codex-session:subagent:child'
  assert.deepEqual(await collector.readChild(threadId, alias, signal), { ...childData, sessionId: alias })
  assert.equal(await collector.readChild(threadId, 'foreign:subagent:child', signal), undefined)
  assert.equal(await collector.readChild(threadId, threadId, signal), undefined)
})

test('uses the ACP aggregate when no collector can own its Codex trace', async () => {
  const cwd = process.cwd()
  assert.equal(await createCodexRequestUsage({ env: {}, cwd }), undefined)
  assert.equal(await createCodexRequestUsage({
    env: { CODEX_PATH: 'codex', CODEX_ROLLOUT_TRACE_ROOT: '/existing/trace' }, cwd,
  }), undefined)
})
