import assert from 'node:assert/strict'
import test from 'node:test'
import {
  acpToolCompatibility, collectAcpToolActivities, createAcpToolActivityNormalizer,
} from '../../lib/acp/tool-compat.js'

const toolCall = (toolCallId, fields) => ({ sessionUpdate: 'tool_call', toolCallId, ...fields })
const toolPatch = (toolCallId, fields) => ({ sessionUpdate: 'tool_call_update', toolCallId, ...fields })

const filePath = '/workspace/notes.md'
const agyCommand = toolCall('agy-command', {
  title: 'Run pwd', kind: 'execute', status: 'in_progress', rawInput: { CommandLine: 'pwd' },
})
const agyOutput = Object.freeze({
  output: [
    'Created At: 2026-12-02T06:10:39.123Z',
    'Completed At: 2026-12-02T14:10:40+08:00',
    'Command exited with code 0.',
    '',
    'Command output:',
    '/workspace',
    'Command exited with code 9.',
    'More stdout',
  ].join('\n'),
})
const agyDone = toolPatch(agyCommand.toolCallId, { status: 'completed', rawOutput: agyOutput })

test('normalizes standard ACP tool calls and preserves their typed content and locations', () => {
  const normalize = createAcpToolActivityNormalizer()
  const rawInput = { path: filePath, line: 2 }
  const locations = [{ path: filePath, line: 2 }]
  assert.deepEqual(normalize(toolCall('edit', {
    title: 'Edit notes', kind: 'edit', rawInput, locations,
  })), {
    id: 'edit', title: 'Edit notes', kind: 'edit', status: 'pending',
    input: rawInput, inputDetails: { filePath }, locations,
  })

  const rawOutput = { updated: true }
  const diff = { type: 'diff', path: filePath, oldText: null, newText: 'Hello' }
  const terminal = { type: 'terminal', terminalId: 'terminal-1' }
  const patched = normalize(toolPatch('edit', {
    status: 'completed', rawOutput, content: [
      diff, terminal, { type: 'content', content: { type: 'text', text: 'Saved notes' } },
    ],
  }))
  assert.deepEqual([patched.id, patched.status, patched.output, patched.content], [
    'edit', 'completed', rawOutput, [diff, terminal, { type: 'text', text: 'Saved notes' }],
  ])
  assert.equal(normalize({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Saved notes' } }), undefined)
  assert.equal(normalize(toolPatch('', { status: 'completed' })), undefined)
})

test('normalizes Codex command arguments, working directory, streams and zero exit code', () => {
  const normalize = createAcpToolActivityNormalizer()
  const command = ['/bin/bash', '-lc', 'printf activity']
  const cwd = '/workspace'
  const rawInput = { command, cwd, parsed_cmd: [] }
  const started = normalize(toolCall('codex-command', { title: 'Run printf', kind: 'execute', rawInput }))
  assert.deepEqual(started.inputDetails, { command: JSON.stringify(command), workingDirectory: cwd })
  assert.deepEqual(started.input, rawInput)

  const rawOutput = Object.freeze({ exit_code: 0, stdout: 'activity\n', stderr: 'diagnostic\n', duration: { secs: 0, nanos: 25 } })
  const done = normalize(toolPatch('codex-command', { status: 'completed', rawOutput }))
  assert.deepEqual(done.outputDetails, { text: ['activity\n', 'diagnostic\n'], exitCode: 0 })
  assert.deepEqual(done.output, rawOutput)

  const stopped = normalize(toolPatch('codex-command', { status: 'failed', rawOutput: { signal: 'SIGTERM' } }))
  assert.equal(stopped.outputDetails.signal, 'SIGTERM')

  const [streamed] = collectAcpToolActivities([
    toolCall('terminal', { kind: 'execute', rawInput }),
    toolPatch('terminal', { _meta: { terminal_output_delta: { terminal_id: 'terminal', data: 'par' } } }),
    toolPatch('terminal', { _meta: { terminal_output_delta: { terminal_id: 'terminal', data: 'tial\n' } } }),
    toolPatch('terminal', { _meta: { terminal_output_delta: { terminal_id: 'other', data: 'unrelated' } } }),
    toolPatch('terminal', {
      status: 'completed', _meta: { terminal_exit: { terminal_id: 'terminal', exit_code: 0 } },
    }),
  ])
  assert.deepEqual(streamed.outputDetails, { text: ['partial\n'], exitCode: 0 })
})

test('derives AGY exit status when only the first update contains the command', () => {
  const normalize = createAcpToolActivityNormalizer()
  assert.deepEqual(normalize(agyCommand).inputDetails, { command: 'pwd' })
  assert.deepEqual(normalize(agyDone), {
    id: 'agy-command', status: 'completed', output: agyOutput,
    outputDetails: { text: [agyOutput.output], exitCode: 0 },
  })
  const ambiguous = 'stdout before\nCommand exited with code 2.\nstdout after'
  assert.deepEqual(normalize(toolPatch(agyCommand.toolCallId, { rawOutput: { output: ambiguous } })).outputDetails,
    { text: [ambiguous] })
  const unrelated = createAcpToolActivityNormalizer()(agyDone)
  assert.equal(unrelated.outputDetails?.exitCode, undefined)
})

test('replays old ACP updates in call order using the same normalization as live updates', () => {
  const normalize = createAcpToolActivityNormalizer()
  const file = toolCall('agy-file', { title: 'Read notes', kind: 'read', status: 'completed', rawInput: { Path: filePath } })
  const normalizedFile = normalize(file)
  assert.deepEqual(normalizedFile.inputDetails, { filePath })
  const started = normalize(agyCommand)
  const finished = normalize(agyDone)
  assert.deepEqual(collectAcpToolActivities([
    agyCommand, { sessionUpdate: 'agent_message_chunk' }, file, agyDone,
  ]), [{ ...started, ...finished }, normalizedFile])
})

test('matches Codex and AGY bridge activities by exact server, tool and arguments', () => {
  const normalize = createAcpToolActivityNormalizer()
  const { isMcpToolActivity, matchesMcpToolCall } = acpToolCompatibility
  const args = { value: ['fixture', { a: 1, b: true }] }
  const reorderedArgs = { value: ['fixture', { b: true, a: 1 }] }
  const codex = normalize(toolCall('codex-mcp', { title: 'mcp.dsh.fixture_echo', rawInput: args }))
  const agy = normalize(toolCall('agy-mcp', {
    name: 'mcp_dsh_fixture_echo', title: 'Echo fixture', rawInput: { ...args, toolSummary: 'Display only' },
  }))
  for (const activity of [codex, agy]) {
    assert.equal(isMcpToolActivity(activity, 'dsh'), true)
    assert.equal(isMcpToolActivity(activity, 'other'), false)
    assert.equal(matchesMcpToolCall(activity, 'dsh', 'fixture_echo', reorderedArgs), true)
    assert.equal(matchesMcpToolCall(activity, 'dsh', 'fixture_echo', { value: ['other'] }), false)
    assert.equal(matchesMcpToolCall(activity, 'dsh', 'echo', args), false)
  }
})
