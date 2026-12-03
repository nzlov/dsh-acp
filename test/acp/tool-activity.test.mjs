import assert from 'node:assert/strict'
import test from 'node:test'
import { acpToolCompatibility, createAcpToolActivityNormalizer, wrappedMcpArguments } from '../../lib/acp/tool-compat.js'
import { trackToolActivity } from '../../lib/tools/tool-activity.js'

const args = { file_path: 'activity.txt' }
const identified = { id: 'bridge', name: 'mcp__dsh__read', input: args }

for (const nativeFirst of [true, false]) {
  test(`reconcile a published tool when ${nativeFirst ? 'native dispatch precedes' : 'ACP identification precedes'} its counterpart`, () => {
    const events = []
    const observer = trackToolActivity(acpToolCompatibility, 'dsh', (activity, mirrored) => events.push({ activity, mirrored }))
    const start = { id: 'bridge', title: 'Inspect', status: 'in_progress' }
    observer.update(start)
    assert.deepEqual(events, [{ activity: start, mirrored: undefined }])
    if (nativeFirst) {
      observer.nativeCall('read', args)
      observer.update(identified)
    } else {
      observer.update(identified)
      observer.nativeCall('read', args)
    }
    assert.deepEqual(events.at(-1), { activity: { id: 'bridge' }, mirrored: true })
    const count = events.length
    observer.update({ id: 'bridge', status: 'completed', output: 'result' })
    observer.finishPrompt()
    assert.equal(events.length, count)
  })
}

test('matches direct MCP parameters named server, tool and arguments', () => {
  const args = { server: 'destination', tool: 'query', arguments: { id: 1 } }
  const input = { ...args, arguments: { id: 1 } }
  const direct = { id: 'direct', name: 'mcp__dsh__dispatch', input }
  const agy = { id: 'agy', name: 'mcp_dsh_dispatch', input: { ...input, toolSummary: 'Display only' } }
  for (const activity of [direct, agy]) {
    assert.equal(wrappedMcpArguments(activity, 'dsh'), undefined)
    assert.equal(acpToolCompatibility.matchesMcpToolCall(activity, 'dsh', 'dispatch', args), true)
  }
})

const wrappedArgs = { code: 'return 1', description: 'Return a number' }
const envelope = { server: 'dsh', tool: 'run_code', arguments: wrappedArgs }
const wrapped = { id: 'bridge', title: 'mcp.dsh.run_code', input: envelope }

test('unwraps only MCP input with matching identity and object arguments', () => {
  assert.deepEqual(wrappedMcpArguments(wrapped, 'dsh'), wrappedArgs)
  const invalid = [
    { ...wrapped, title: 'mcp.dsh.read' },
    { ...wrapped, input: { ...envelope, server: 'other' } },
    { ...wrapped, input: { ...envelope, tool: 'read' } },
    { ...wrapped, input: { ...envelope, arguments: JSON.stringify(wrappedArgs) } },
    { ...wrapped, input: { ...envelope, arguments: [] } },
    { ...wrapped, input: { ...envelope, arguments: null } },
  ]
  for (const activity of invalid) {
    assert.equal(wrappedMcpArguments(activity, 'dsh'), undefined)
    assert.equal(acpToolCompatibility.matchesMcpToolCall(activity, 'dsh', 'run_code', wrappedArgs), false)
  }
})

test('prefers exact arguments across same-name MCP calls before compatibility fallbacks', () => {
  const summarized = { ...wrapped, input: { ...wrappedArgs, toolSummary: 'Display only' } }
  for (const activity of [wrapped, summarized]) {
    const compatible = { name: 'run_code', args: wrappedArgs }
    const exact = { name: 'run_code', args: structuredClone(activity.input) }
    const differentTool = { ...exact, name: 'read' }
    assert.equal(acpToolCompatibility.findMcpToolCall(activity, 'dsh', [differentTool, compatible, exact]), 2)
    assert.equal(acpToolCompatibility.findMcpToolCall(activity, 'dsh', [differentTool, compatible]), 1)
    assert.equal(acpToolCompatibility.findMcpToolCall(activity, 'dsh', [differentTool]), -1)
  }
})

test('reconciles same-name native dispatches when their ACP echoes arrive in reverse order', () => {
  const events = []
  const observer = trackToolActivity(acpToolCompatibility, 'dsh', activity => events.push(activity))
  observer.nativeCall('run_code', wrappedArgs)
  observer.nativeCall('run_code', envelope)
  observer.update(wrapped)
  observer.update({ ...wrapped, id: 'direct', input: wrappedArgs })
  observer.finishPrompt()
  assert.deepEqual(events, [])
})

test('one native dispatch suppresses one exact wrapped echo and keeps unmatched tools', () => {
  const events = []
  const observer = trackToolActivity(acpToolCompatibility, 'dsh', (activity, mirrored) => events.push({ activity, mirrored }))
  const differentArgs = { ...wrapped, id: 'different-args', input: { ...envelope, arguments: { ...wrappedArgs, code: 'return 2' } } }
  const differentTool = { ...wrapped, id: 'different-tool', input: { ...envelope, tool: 'read' } }
  const repeated = { ...wrapped, id: 'second' }
  observer.update(differentArgs)
  observer.nativeCall('run_code', wrappedArgs)
  observer.update(differentTool)
  observer.update(wrapped)
  observer.update(repeated)
  observer.update({ id: repeated.id, status: 'completed' })
  const local = { id: 'local', title: 'Read locally', status: 'in_progress' }
  observer.update(local)
  assert.deepEqual(events, [{ activity: local, mirrored: undefined }])
  observer.finishPrompt()
  assert.deepEqual(events.map(({ activity }) => activity), [local, differentArgs, differentTool, { ...repeated, status: 'completed' }])
})

test('reads Codex collaboration references from the verified root tool and preserves their IDs', () => {
  const normalize = createAcpToolActivityNormalizer('parent')
  const started = {
    sessionUpdate: 'tool_call', toolCallId: 'delegation', title: 'spawnAgent', status: 'in_progress',
    rawInput: { senderThreadId: 'parent', receiverThreadIds: [] },
  }
  const done = {
    sessionUpdate: 'tool_call_update', toolCallId: 'delegation', status: 'completed',
    rawInput: { senderThreadId: 'parent', receiverThreadIds: ['child', 'child', 'parent'],
      agentsStates: { child: { status: 'running', message: 'private child payload' } } },
  }
  assert.equal(normalize(started).content, undefined)
  assert.deepEqual(normalize(done).content, [{ type: 'session', sessionId: 'child', status: 'running' }])
  assert.equal(normalize({ ...done, rawInput: { ...done.rawInput, senderThreadId: 'foreign' } }).content, undefined)
  assert.equal(createAcpToolActivityNormalizer()({ ...done, title: 'spawnAgent' }).content, undefined)
})

test('reads the child identity and lifecycle from Codex legacy subagent activity', () => {
  const normalize = createAcpToolActivityNormalizer('parent')
  const completed = {
    sessionUpdate: 'tool_call', toolCallId: 'subagent-completed-child', title: 'Complete subagent reader',
    status: 'in_progress', rawInput: { agentThreadId: 'child', agentPath: 'root/reader', activityKind: 'completed' },
  }
  assert.deepEqual(normalize(completed).content, [{ type: 'session', sessionId: 'child', name: 'reader', status: 'completed' }])
  assert.equal(normalize({ ...completed, title: 'Unrelated call' }).content, undefined)
})
