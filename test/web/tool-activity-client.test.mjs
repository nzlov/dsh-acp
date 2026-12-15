import assert from 'node:assert/strict'
import test from 'node:test'
import { toolActivityRecord } from '../../lib/tools/tool-activity-record.js'
import { registerToolActivity } from '../../lib/web/tool-activity-client.js'

const definitions = new Map()
registerToolActivity({ events: {
  register(definition) { definitions.set(definition.kind, definition) },
} })
const open = {
  kind: 'step',
  turn: { turn: 2, status: 'open', data: new Map() },
  step: { step: 1, status: 'open' },
}

function activityEvent(seq, activity, mirrored) {
  return {
    type: toolActivityRecord, ignorable: true, seq, time: seq * 10,
    data: { id: 'prompt:command', turn: 2, activity: { id: 'command', ...activity }, mirrored },
  }
}

function assemble(kind, events, location = open, current = new Map(), previous = () => undefined) {
  const definition = definitions.get(kind)
  const matches = events.map(event => {
    const match = definition.match[event.type]?.(event)
    assert.ok(match, event.type)
    return { ...match, event, location }
  })
  const [start, ...updates] = matches
  const context = { id: start.id, key: kind + ':' + start.id, start, matches, current }
  let state = definition.start(context, start, { previous })
  for (const update of updates) state = definition.update({ ...context, state }, update)
  return definition.buildViewNode ? definition.buildViewNode({ ...context, state }) : state
}

test('feeds the same ACP command lifecycle into native Chat and Trajectory tool rows', () => {
  const started = activityEvent(10, {
    kind: 'execute', status: 'in_progress', title: 'Verify the workspace',
    inputDetails: { command: 'printf fixture', workingDirectory: '/fixture' },
  })
  const finished = activityEvent(15, {
    status: 'completed', outputDetails: { text: ['fixture'], exitCode: 0 },
  })
  for (const target of ['chat', 'trajectory']) {
    const kind = 'dsh-acp-tool-activity-' + target
    const live = assemble(kind, [started])
    const settled = assemble(kind, [started, finished])
    assert.equal(live.target, target)
    assert.equal(live.key, settled.key)
    assert.equal(settled.location.step.step, 1)
    assert.equal(live.data.root.phase, 'start')
    assert.equal(settled.data.root.kind, 'tool-result')
    assert.equal(settled.data.root.callId, live.data.root.callId)
    assert.equal(settled.data.root.args.text('command'), 'printf fixture')
    assert.equal(settled.data.root.callTime, 100)
    assert.equal(settled.data.root.time, 150)
    assert.deepEqual(settled.data.root.content, [{ type: 'text', text: 'fixture\n[exit code: 0]' }])
    const unknownExit = assemble(kind, [started, activityEvent(15, {
      status: 'completed', output: 'fixture',
    })])
    assert.equal(unknownExit.data.root.name, 'bash')
    assert.deepEqual(unknownExit.data.root.content, [{ type: 'text', text: 'fixture\n[exit code: null]' }])
  }
})

test('withdraws a visible ACP tool row when a later patch identifies a native bridge echo', () => {
  const started = activityEvent(10, { title: 'Read a file', status: 'in_progress' })
  const mirrored = activityEvent(11, {}, true)
  const chatKey = 'dsh-acp-tool-activity-chat'
  const trajectoryKey = 'dsh-acp-tool-activity-trajectory'
  const chat = assemble(chatKey, [started])
  const trajectory = assemble(trajectoryKey, [started])
  const hiddenChat = assemble(chatKey, [started, mirrored], open, new Map([['chat', chat]]))
  const hiddenTrajectory = assemble(trajectoryKey, [started, mirrored], open, new Map([['trajectory', trajectory]]))
  assert.equal(hiddenChat.key, chat.key)
  assert.equal(hiddenChat.visibility, 'hidden')
  assert.equal(hiddenTrajectory.key, trajectory.key)
  assert.deepEqual(hiddenTrajectory.data, { kind: 'assistant', partial: null })
  assert.equal(assemble(trajectoryKey, [mirrored]), null)
})

test('replays old trace tool calls alongside native tools without showing the same bridge call twice', () => {
  const updates = [
    { sessionUpdate: 'tool_call', toolCallId: 'bridge', title: 'mcp.dsh.echo', status: 'in_progress',
      rawInput: { server: 'dsh', tool: 'echo', arguments: { value: 'fixture' } } },
    { sessionUpdate: 'tool_call_update', toolCallId: 'bridge', status: 'completed' },
    { sessionUpdate: 'tool_call', toolCallId: 'read', title: 'Read fixture', kind: 'read', status: 'completed',
      rawInput: { path: '/fixture/file' } },
  ]
  const trace = { kind: 'dsh-acp', version: 1, updates }
  const reply = {
    type: 'assistant/message', surfaceOp: 'append', seq: 20, time: 200,
    data: { turn: 2, step: 1, message: { source: { replayState: { response: trace } } } },
  }
  const call = {
    type: 'tool/call', seq: 10, time: 100,
    data: { turn: 2, step: 1, name: 'echo', arguments: '{"value":"fixture"}' },
  }
  const evidence = assemble('dsh-acp-tool-replay-evidence', [call, reply])
  const previous = kind => kind === 'dsh-acp-tool-replay-evidence' ? { state: evidence } : undefined
  const kind = 'dsh-acp-tool-activity-replay-trajectory'
  const projected = assemble(kind, [reply], open, new Map(), previous)
  assert.equal(projected.data.root.name, 'read')
  assert.equal(projected.data.root.args.text('file_path'), '/fixture/file')
  assert.equal(projected.data.root.subCalls.length, 0)
  assert.equal(definitions.get(kind).match['assistant/message']({
    ...reply, data: { ...reply.data, message: { source: { replayState: { response: { ...trace, activitiesRecorded: true } } } } },
  }), null)
})
