import assert from 'node:assert/strict'
import test from 'node:test'
import { liveToolActivityDefinition, replayToolActivityDefinition, replayToolEvidenceDefinition } from '../../lib/web/tool-activity-client.js'
import { toolActivityRecord } from '../../lib/tools/tool-activity-record.js'

const turn = { turn: 2, status: 'open' }
const step = { step: 1, status: 'open' }
const open = { kind: 'step', turn, step }
const closed = { kind: 'step', turn, step: { ...step, status: 'closed', end: { seq: 30, time: 300 } } }
const closedTurn = { ...closed, turn: { ...turn, status: 'closed', end: { seq: 40, time: 400 } } }

function record(seq, id, activity) {
  return {
    type: toolActivityRecord, seq, time: seq * 10,
    data: { id, turn: 2, activity: { id, ...activity } },
  }
}

function replay(seq, updates, activitiesRecorded = false) {
  return {
    type: 'assistant/message', surfaceOp: 'append', seq, time: seq * 10,
    data: { turn: 2, step: 1, message: { source: {
      replayState: { response: { kind: 'dsh-acp', version: 1, updates, activitiesRecorded } },
    } } },
  }
}

function contextFor(definition, events, location = open, reader = { previous: () => undefined }, current = new Map()) {
  const matches = events.map(event => {
    const match = definition.match[event.type]?.(event)
    assert.ok(match, `expected match for ${event.type}`)
    return { event, location, ...match }
  })
  const start = matches[0]
  assert.ok(matches.every(match => match.id === start.id))
  const context = { id: start.id, key: `test:${start.id}`, start, matches, current }
  let state = definition.start(context, start, reader)
  for (const match of matches.slice(1)) state = definition.update({ ...context, state }, match)
  return { ...context, state }
}

function project(definition, events, location, reader, current) {
  return definition.buildViewNode(contextFor(definition, events, location, reader, current))
}

function nativeCall(seq, name, args, step = 0) {
  return { type: 'tool/call', seq, time: seq * 10, data: { turn: 2, step, name, arguments: JSON.stringify(args) } }
}

function withEvidence(...events) {
  const { state } = contextFor(replayToolEvidenceDefinition, events)
  return { previous: kind => kind === replayToolEvidenceDefinition.kind ? { state } : undefined }
}

test('updates a native shell card in place using journal order and event time', () => {
  const start = record(10, 'terminal', {
    status: 'pending', kind: 'execute', title: 'List the workspace',
    input: { command: 'raw command', cwd: '/raw' },
    inputDetails: { command: 'ls', workingDirectory: '/workspace' },
  })
  const running = record(11, 'terminal', { status: 'in_progress' })
  const done = record(12, 'terminal', {
    status: 'completed', output: { stdout: 'raw output', exitCode: 99 },
    outputDetails: { text: ['<b>file</b>', '<b>file</b>', 'stderr'], exitCode: 3 },
  })
  const first = project(liveToolActivityDefinition, [start])
  assert.equal(first.kind, 'tool-call')
  assert.equal(first.target, 'chat')
  assert.equal(first.data.root.phase, 'preparing')
  assert.equal(first.data.root.args.text('description'), 'List the workspace')

  const second = project(liveToolActivityDefinition, [start, running])
  const final = project(liveToolActivityDefinition, [start, running, done])
  assert.equal(second.data.root.phase, 'start')
  assert.equal(final.key, first.key)
  assert.equal(final.anchorSeq, start.seq)
  assert.equal(final.data.root.callId, first.data.root.callId)
  assert.equal(final.data.root.name, 'bash')
  assert.equal(final.data.root.callTime, start.time)
  assert.equal(final.data.root.time, done.time)
  assert.deepEqual(final.data.root.content, [{ type: 'text', text: '<b>file</b>\nstderr\n[exit code: 3]' }])
  assert.equal(final.data.root.args.text('command'), 'ls')
  assert.equal(final.data.root.args.text('workdir'), '/workspace')
  assert.equal(final.data.root.args.text('cwd'), '/raw')
})

test('hides the existing ACP card when late identity proves it mirrors a native call', () => {
  const start = record(10, 'bridge', { title: 'Inspect', status: 'in_progress' })
  const mirror = record(12, 'bridge', {})
  mirror.data.mirrored = true
  const visible = project(liveToolActivityDefinition, [start])
  assert.equal(visible.visibility, 'visible')
  const hidden = project(liveToolActivityDefinition, [start, mirror], open, undefined, new Map([['chat', visible]]))
  assert.equal(hidden.key, visible.key)
  assert.equal(hidden.visibility, 'hidden')
  assert.equal(project(liveToolActivityDefinition, [start, mirror]), null)
  assert.equal(project(liveToolActivityDefinition, [mirror]), null)
})

test('reconciles old wrapped MCP activity records against preceding native calls once each', () => {
  const args = { code: 'return await tools.read({ file_path: "notes.md" })', description: 'Read notes' }
  const call = nativeCall(10, 'run_code', args)
  const duplicate = (seq, id, overrides = {}) => record(seq, id, {
    title: 'mcp.dsh.run_code', kind: 'execute', status: 'completed',
    input: { server: 'dsh', tool: 'run_code', arguments: args, ...overrides },
  })
  const first = duplicate(12, 'first')
  const patch = duplicate(13, 'first')
  const secondCall = nativeCall(14, 'run_code', args)
  const second = duplicate(15, 'second')
  const extra = duplicate(16, 'extra')
  const evidence = withEvidence(call, first, patch, secondCall, second, extra)

  const withoutNativeEvidence = project(liveToolActivityDefinition, [first])
  assert.equal(withoutNativeEvidence.visibility, 'visible')
  const current = new Map([['chat', withoutNativeEvidence]])
  assert.equal(project(liveToolActivityDefinition, [first, patch], open, evidence, current).visibility, 'hidden')
  assert.equal(project(liveToolActivityDefinition, [second], open, evidence), null)
  assert.equal(project(liveToolActivityDefinition, [extra], open, evidence).visibility, 'visible')

  const otherArgs = duplicate(12, 'other-args', { arguments: { ...args, code: 'return 0' } })
  const otherTurn = nativeCall(10, 'run_code', args)
  otherTurn.data.turn = 1
  const futureCall = nativeCall(18, 'run_code', args)
  const checked = duplicate(12, 'checked')
  checked.data.mirrored = false
  assert.equal(project(liveToolActivityDefinition, [otherArgs], open, withEvidence(call, otherArgs)).visibility, 'visible')
  assert.equal(project(liveToolActivityDefinition, [first], open, withEvidence(otherTurn)).visibility, 'visible')
  assert.equal(project(liveToolActivityDefinition, [first], open, withEvidence(first, futureCall)).visibility, 'visible')
  assert.equal(project(liveToolActivityDefinition, [checked], open, withEvidence(call)).visibility, 'visible')
})

test('refolds a visible old activity when later patches identify its bridged call', () => {
  const args = { code: 'return 1', description: 'Return a number' }
  const start = record(10, 'old-bridge', { title: 'Running tool', status: 'in_progress' })
  const call = nativeCall(11, 'run_code', args)
  const identity = record(12, 'old-bridge', { title: 'mcp.dsh.run_code' })
  const done = record(13, 'old-bridge', {
    input: { server: 'dsh', tool: 'run_code', arguments: args }, status: 'completed',
  })
  const visible = project(liveToolActivityDefinition, [start, identity], open, withEvidence(call, identity))
  assert.equal(visible.visibility, 'visible')
  const current = new Map([['chat', visible]])
  const evidence = withEvidence(call, identity, done)
  assert.equal(project(liveToolActivityDefinition, [start, identity, done], open, evidence, current).visibility, 'hidden')
  assert.equal(project(liveToolActivityDefinition, [identity, done], open, evidence), null)

  const location = { ...open, turn: { ...turn, data: { get: key => evidence.previous(key)?.state } } }
  assert.equal(project(liveToolActivityDefinition, [start, identity, done], location, undefined, current).visibility, 'hidden')
})

test('matches settled legacy arguments and releases the native call when the record is corrected', () => {
  const args = { code: 'return 1' }
  const input = { server: 'dsh', tool: 'run_code', arguments: args }
  const start = record(10, 'bridge', { title: 'mcp.dsh.run_code', input, status: 'in_progress' })
  const call = nativeCall(11, 'run_code', args)
  const done = record(12, 'bridge', { status: 'completed' })
  assert.equal(project(liveToolActivityDefinition, [start, done], open, withEvidence(start, call, done)), null)

  const correction = record(13, 'bridge', { input: { ...input, arguments: { code: 'return 2' } } })
  const keep = record(13, 'bridge', {})
  keep.data.mirrored = false
  const renamed = record(13, 'bridge', { title: 'Another tool' })
  const next = record(14, 'next', { title: start.data.activity.title, input, status: 'completed' })
  for (const patch of [correction, keep, renamed]) {
    const evidence = withEvidence(start, call, done, patch, next)
    assert.equal(project(liveToolActivityDefinition, [start, done, patch], open, evidence).visibility, 'visible')
    assert.equal(project(liveToolActivityDefinition, [next], open, evidence), null)
  }
})

test('omits Codex subagent lifecycle events from the live conversation', () => {
  for (const [activityKind, title] of [
    ['started', 'Start subagent Reader'],
    ['interacted', 'Interact with subagent Reader'],
    ['interrupted', 'Interrupt subagent Reader'],
    ['completed', 'Complete subagent Reader'],
  ]) {
    const id = 'event-' + activityKind
    const input = { agentThreadId: 'child', agentPath: '/root/Reader', activityKind }
    const start = record(10, id, { title, input, kind: 'other', status: 'in_progress' })
    const done = record(11, id, {
      input, status: 'completed',
      content: [{ type: 'session', sessionId: 'child', historyKey: 'a'.repeat(64) }],
    })
    assert.equal(project(liveToolActivityDefinition, [start]), null)
    assert.equal(project(liveToolActivityDefinition, [start, done]), null)
    assert.equal(project(liveToolActivityDefinition, [done]), null)
  }

  const start = record(10, 'late-event', { title: 'Start subagent Reader', status: 'in_progress' })
  const visible = project(liveToolActivityDefinition, [start])
  assert.equal(visible.visibility, 'visible')
  const identified = record(11, 'late-event', {
    input: { agentThreadId: 'child', agentPath: '/root/Reader', activityKind: 'started' },
  })
  const hidden = project(liveToolActivityDefinition, [start, identified], open, undefined, new Map([['chat', visible]]))
  assert.equal(hidden.key, visible.key)
  assert.equal(hidden.visibility, 'hidden')
})

test('shows backend-owned session references inside the existing delegation card', () => {
  const start = record(10, 'delegation', { name: 'invoke_subagent', status: 'in_progress' })
  const done = record(11, 'delegation', {
    status: 'completed', content: [{
      type: 'session', sessionId: 'remote-child', name: 'reader', role: 'reviewer',
      logUri: 'file:///fixture/child.jsonl', workspaceUris: ['file:///fixture/workspace'],
    }],
  })
  const projectedStart = project(liveToolActivityDefinition, [start])
  const projectedDone = project(liveToolActivityDefinition, [start, done])
  assert.equal(projectedDone.data.root.callId, projectedStart.data.root.callId)
  assert.deepEqual(projectedDone.data.root.content, [{ type: 'text', text: 'reader · reviewer · remote-child' }])
})

test('dispatches one keyed tool view for persisted child references only', () => {
  const key = 'a'.repeat(64)
  const start = record(10, 'parent-tool', { name: 'invoke_subagent', status: 'in_progress' })
  const done = record(11, 'parent-tool', {
    status: 'completed', content: [
      { type: 'session', sessionId: 'real-child', historyKey: key, name: 'Reader', role: 'Reviewer' },
      { type: 'session', sessionId: 'real-child', historyKey: key, name: 'Reader', role: 'Reviewer' },
      { type: 'session', sessionId: 'legacy-child' },
      { type: 'session', sessionId: 'invalid-child', historyKey: 'invalid' },
    ],
  })
  const before = project(liveToolActivityDefinition, [start])
  const after = project(liveToolActivityDefinition, [start, done])
  assert.equal(after.key, before.key)
  assert.equal(after.data.root.callId, before.data.root.callId)
  assert.equal(after.data.root.name, 'dsh-acp-child-session')
  assert.equal(after.data.root.call.name, 'dsh-acp-child-session')
  assert.deepEqual(after.data.root.meta.childSessions, [{ key, label: 'Reader · Reviewer' }])
  assert.deepEqual(after.data.root.content, [{ type: 'text', text: 'Reader · Reviewer · real-child\nlegacy-child\ninvalid-child' }])
})

test('projects a live ACP fetch as web_fetch throughout the call', () => {
  const url = 'https://example.com/docs'
  const start = record(10, 'fetch', {
    kind: 'fetch', status: 'in_progress', title: 'Fetch documentation', input: { url },
  })
  const done = record(11, 'fetch', { status: 'completed', output: 'Page contents' })
  const running = project(liveToolActivityDefinition, [start]).data.root
  assert.equal(running.name, 'web_fetch')
  assert.equal(running.args.text('url'), url)

  const result = project(liveToolActivityDefinition, [start, done]).data.root
  assert.equal(result.name, 'web_fetch')
  assert.equal(result.call.name, 'web_fetch')
  assert.deepEqual(result.content, [{ type: 'text', text: 'Page contents' }])
})

test('keeps an unknown command exit status unknown while retaining its output', () => {
  const event = record(11, 'command-output', {
    kind: 'execute', status: 'completed', input: { command: ['sh', '-lc', 'ls'] },
    inputDetails: { command: '["sh","-lc","ls"]' }, output: 'output without a status',
  })
  const { root } = project(liveToolActivityDefinition, [event]).data
  assert.equal(root.name, 'exec_command')
  assert.equal(root.args.text('command'), '["sh","-lc","ls"]')
  assert.deepEqual(root.content, [{ type: 'text', text: 'output without a status' }])
})

test('retains raw arguments and output on the generic card when details are absent', () => {
  const output = { stdout: 'original output', exitCode: 0 }
  const event = record(11, 'raw-command', {
    kind: 'execute', status: 'completed', input: { CommandLine: 'pwd' }, output,
  })
  const { root } = project(liveToolActivityDefinition, [event]).data
  assert.equal(root.name, 'exec_command')
  assert.equal(root.args.text('command'), undefined)
  assert.equal(root.args.text('CommandLine'), 'pwd')
  assert.deepEqual(root.content, [{ type: 'text', text: JSON.stringify(output, null, 2) }])
})

test('a result at the start of a page is rendered and refolds when older events are loaded', () => {
  const start = record(10, 'edit', { status: 'in_progress', kind: 'edit', title: 'Change text' })
  const result = record(20, 'edit', {
    status: 'completed', locations: [{ path: '/workspace/file', line: 2 }],
    content: [{ type: 'diff', path: '/workspace/file', oldText: '<old>', newText: '<new>' }],
  })
  const paginated = project(liveToolActivityDefinition, [result])
  const full = project(liveToolActivityDefinition, [start, result])
  assert.equal(paginated.key, full.key)
  assert.equal(paginated.anchorSeq, result.seq)
  assert.equal(paginated.data.root.callTime, null)
  assert.equal(full.anchorSeq, start.seq)
  assert.equal(full.data.root.callTime, start.time)
  assert.equal(full.data.root.name, 'edit')
  assert.equal(full.data.root.args.text('file_path'), '/workspace/file')
  assert.deepEqual(full.data.root.meta.diffs, [{ path: '/workspace/file', oldText: '<old>', newText: '<new>' }])
  assert.deepEqual(full.data.root.content, [{ type: 'text', text: '/workspace/file:2' }])
})

test('a tool from a closed step stays active until its ACP update or the end of the DSH turn', () => {
  const pending = record(10, 'unfinished', { status: 'in_progress', title: 'Still working' })
  const live = project(liveToolActivityDefinition, [pending])
  assert.equal(live.data.root.phase, 'start')

  assert.equal(project(liveToolActivityDefinition, [pending], closed).data.root.phase, 'start')
  const stopped = project(liveToolActivityDefinition, [pending], closedTurn)
  assert.equal(stopped.data.root.error.code, 'interrupted')
  assert.equal(stopped.data.root.time, closedTurn.turn.end.time)
  assert.equal(stopped.data.root.callTime, pending.time)
  assert.equal(stopped.anchorSeq, pending.seq)

  const completed = record(31, 'unfinished', { status: 'completed' })
  assert.equal(project(liveToolActivityDefinition, [pending, completed], closedTurn).data.root.isError, false)
  const failed = record(12, 'unfinished', { status: 'failed', output: '<script>error</script>' })
  const { root } = project(liveToolActivityDefinition, [pending, failed], closedTurn).data
  assert.equal(root.isError, true)
  assert.equal(root.error, undefined)
  assert.deepEqual(root.content, [{ type: 'text', text: '<script>error</script>' }])
})

test('keeps a realtime activity that the host recorded after checking native duplicates', () => {
  const event = record(12, 'unmatched', {
    name: 'mcp__dsh__read', status: 'completed', output: 'Unmatched bridge activity',
  })
  const { root } = project(liveToolActivityDefinition, [event]).data
  assert.equal(root.name, 'mcp__dsh__read (ACP)')
  assert.deepEqual(root.content, [{ type: 'text', text: 'Unmatched bridge activity' }])
})

test('an old assistant reply recovers one native tree and does not route arbitrary tool names to native actions', () => {
  const event = replay(40, [
    { sessionUpdate: 'tool_call', toolCallId: 'dsh-call', title: 'Run mcp__dsh__read', status: 'completed' },
    { sessionUpdate: 'tool_call', toolCallId: 'first', title: 'Open file', kind: 'read', status: 'in_progress' },
    { sessionUpdate: 'tool_call_update', toolCallId: 'first', status: 'completed',
      locations: [{ path: '/workspace/readme' }], rawOutput: 'File contents' },
    { sessionUpdate: 'tool_call', toolCallId: 'second', title: 'ask_user_question', status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: '<button>Plain text</button>' } }] },
  ])
  const reader = withEvidence(nativeCall(25, 'read', {}), event)
  const node = project(replayToolActivityDefinition, [event], open, reader)
  assert.equal(node.data.root.subCalls.length, 2)
  assert.equal(node.data.root.call, null)
  assert.deepEqual(node.data.root.subCalls.map(call => call.name), ['read', 'ask_user_question (ACP)'])
  assert.ok(node.anchorSeq < event.seq && node.anchorSeq > event.seq - 1)
  assert.equal(node.data.root.subCalls[0].args.text('file_path'), '/workspace/readme')
  assert.deepEqual(node.data.root.subCalls[1].content, [{ type: 'text', text: '<button>Plain text</button>' }])
  assert.equal(replayToolActivityDefinition.match['assistant/message'](
    { ...event, surfaceOp: 'replace' },
  ), null)
  assert.equal(replayToolActivityDefinition.match['assistant/message'](
    replay(40, event.data.message.source.replayState.response.updates, true),
  ), null)
})

test('projects normalized file paths and signals through native cards', () => {
  const command = record(21, 'terminated-command', {
    kind: 'execute', status: 'failed', inputDetails: { command: 'pwd' },
    outputDetails: { text: ['/workspace'], signal: 'SIGTERM', exitCode: 143 },
  })
  const shell = project(liveToolActivityDefinition, [command]).data.root
  assert.equal(shell.name, 'bash')
  assert.equal(shell.args.text('command'), 'pwd')
  assert.equal(shell.isError, true)
  assert.deepEqual(shell.content, [{ type: 'text', text: '/workspace\n[killed by signal: SIGTERM]' }])

  const event = record(31, 'read-file', {
    kind: 'read', status: 'completed', input: { Path: '/raw/notes.md' },
    inputDetails: { filePath: '/workspace/notes.md' },
  })
  const read = project(liveToolActivityDefinition, [event]).data.root
  assert.equal(read.name, 'read')
  assert.equal(read.args.text('file_path'), '/workspace/notes.md')
  assert.equal(read.args.text('Path'), '/raw/notes.md')
})

test('replays legacy file paths through the ACP compatibility layer', () => {
  const event = replay(31, [{
    sessionUpdate: 'tool_call', toolCallId: 'agy-file', status: 'completed',
    kind: 'read', rawInput: { Path: '/workspace/notes.md' },
  }])
  const read = project(replayToolActivityDefinition, [event]).data.root
  assert.equal(read.name, 'read')
  assert.equal(read.args.text('file_path'), '/workspace/notes.md')
})

test('preserves AGY command output and projects an explicit exit status reported in it', () => {
  const command = output => replay(31, [{
    sessionUpdate: 'tool_call', toolCallId: 'agy-terminal', status: 'completed', kind: 'execute',
    rawInput: { CommandLine: 'pwd' }, rawOutput: { output },
  }])

  const metadata = [
    'Created At: 2026-12-02T06:10:39.123Z',
    'Completed At: 2026-12-02T14:10:40+08:00',
    'Command exited with code 0.',
    '',
    'Command output:',
    '/workspace',
    'Command exited with code 9.',
    'More stdout',
  ].join('\n')
  for (const [output, code] of [
    [metadata, 0],
    ['Command exited with code 0.\nOutput:\n/workspace', 0],
    ['permission denied\r\nCommand exited with code 13.\r\n', 13],
  ]) {
    const { root } = project(replayToolActivityDefinition, [command(output)]).data
    assert.equal(root.name, 'bash')
    assert.equal(root.args.text('command'), 'pwd')
    assert.deepEqual(root.content, [{ type: 'text', text: `${output}\n[exit code: ${code}]` }])
  }

  const ambiguous = 'stdout before\nCommand exited with code 2.\nstdout after'
  const { root } = project(replayToolActivityDefinition, [command(ambiguous)]).data
  assert.equal(root.name, 'exec_command')
  assert.deepEqual(root.content, [{ type: 'text', text: ambiguous }])
})

test('replays only unmatched bridge calls using same-turn native arguments and call count', () => {
  const bridge = (id, rawInput) => ({
    sessionUpdate: 'tool_call', toolCallId: id, name: 'mcp_dsh_run_code',
    status: 'completed', rawInput,
  })
  const first = replay(40, [bridge('matched', { code: '1', toolSummary: 'AGY summary' })])
  const second = replay(50, [bridge('same-args', { code: '1' }), bridge('different-args', { code: '2' })])
  const reader = withEvidence(
    nativeCall(38, 'run_code', { code: '1' }), first, second, nativeCall(55, 'run_code', { code: '2' }, 1),
  )
  const initial = project(replayToolActivityDefinition, [first])
  assert.equal(initial.visibility, 'visible')
  const current = new Map([['chat', initial]])
  const hidden = project(replayToolActivityDefinition, [first], open, reader, current)
  assert.equal(hidden.key, initial.key)
  assert.equal(hidden.visibility, 'hidden')

  const { root } = project(replayToolActivityDefinition, [second], open, reader).data
  assert.deepEqual(root.subCalls.map(call => call.args.text('code')), ['1', '2'])
})

test('omits subagent lifecycle events from old replies while replaying the actual delegation', () => {
  const notification = {
    sessionUpdate: 'tool_call', toolCallId: 'subagent-event', title: 'Start subagent Reader', kind: 'other',
    rawInput: { agentThreadId: 'child', agentPath: '/root/Reader', activityKind: 'started' },
  }
  const done = {
    sessionUpdate: 'tool_call_update', toolCallId: notification.toolCallId, rawInput: notification.rawInput, status: 'completed',
  }
  const delegation = {
    sessionUpdate: 'tool_call', toolCallId: 'delegation', title: 'spawnAgent', kind: 'other', status: 'completed',
    rawInput: { senderThreadId: 'parent', receiverThreadIds: ['child'] },
  }
  const events = replay(40, [notification, done])
  const mixed = replay(50, [notification, done, delegation])
  const paged = replay(60, [done])
  for (const reader of [undefined, withEvidence(events, mixed, paged)]) {
    assert.equal(project(replayToolActivityDefinition, [events], open, reader), null)
    assert.equal(project(replayToolActivityDefinition, [paged], open, reader), null)
    const { root } = project(replayToolActivityDefinition, [mixed], open, reader).data
    assert.equal(root.args.text('description'), 'spawnAgent')
  }
})

test('does not project an old reply containing only non-tool updates', () => {
  const event = replay(40, [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello' } }])
  assert.equal(project(replayToolActivityDefinition, [event]), null)
})
