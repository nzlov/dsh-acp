import assert from 'node:assert/strict'
import test from 'node:test'
import { AgyHeadlessTransport } from '../../lib/acp/agy-headless-transport.js'
import { createAgyHeadlessTurn } from '../../lib/acp/agy-headless.js'
import { promptAgyHeadless } from '../../lib/acp/agy-prompt.js'

const sessionId = '3bf86085-0956-4b5d-95d1-4b9c752692f7'
const init = { event: 'init', conversation_id: sessionId, init: { cwd: '/tmp/agy-work' } }

function step(step_index, step_type, state, fields = {}) {
  return { event: 'step_update', step_update: { conversation_id: sessionId, step_index, step_type, state, ...fields } }
}

function terminal(num_turns, usage, fields = {}) {
  return { event: 'result', result: { conversation_id: sessionId, status: 'SUCCESS', num_turns, usage, ...fields } }
}

function usage(input_tokens, output_tokens, cache_read_tokens = 0, thinking_tokens = 0) {
  return { input_tokens, output_tokens, cache_read_tokens, thinking_tokens, total_tokens: input_tokens + output_tokens }
}

function runTurn(parser, frames) {
  return frames.map(frame => parser.pushLine(JSON.stringify(frame))).filter(Boolean)
}

test('preserves delegated conversation references in the same AGY tool activity', () => {
  const parser = createAgyHeadlessTurn({ freshSession: true })
  const frames = runTurn(parser, [
    init,
    step(1, 'subagent', 'ACTIVE', { tool_name: 'invoke_subagent', subagent_info: { subagents: [{ type_name: 'reader' }] } }),
    step(1, 'subagent', 'DONE', { subagent_info: { subagents: [
      { conversation_id: 'child-a', type_name: 'reader', role: 'reviewer',
        log_uri: 'file:///fixture/child-a.jsonl', workspace_uris: ['file:///fixture', 'file:///fixture'] },
      { conversation_id: 'child-b', type_name: 'reader', role: 'reviewer' },
      { conversation_id: sessionId, type_name: 'self' },
      { type_name: 'without-id' },
    ] } }),
    step(2, 'agent_response', 'DONE', { text_delta: 'Completed', usage: usage(12, 3) }),
    terminal(1, usage(12, 3)),
  ])
  assert.equal(frames[1].toolActivity.id, frames[2].toolActivity.id)
  assert.deepEqual(frames[2].toolActivity.content, [
    { type: 'session', sessionId: 'child-a', name: 'reader', role: 'reviewer',
      logUri: 'file:///fixture/child-a.jsonl', workspaceUris: ['file:///fixture'] },
    { type: 'session', sessionId: 'child-b', name: 'reader', role: 'reviewer' },
  ])
  assert.equal(frames[4].result.usageSteps.length, 1)
  assert.equal(frames[4].result.reconciled, true)
})

test('reconciles the two captured loopback turns without assigning model usage to adjacent tools', () => {
  const first = runTurn(createAgyHeadlessTurn({ freshSession: true }), [
    init,
    step(0, 'user_input', 'DONE'),
    step(1, 'agent_response', 'DONE', { usage: usage(88, 16, 13, 5) }),
    step(2, 'tool', 'ACTIVE', { tool_name: 'read_file', tool_info: { parameters: { Path: '/tmp/agy-work/probe.txt' } } }),
    step(2, 'tool', 'DONE', { tool_name: 'read_file', tool_info: { output: '1 lines, 24 bytes' } }),
    step(3, 'agent_response', 'DONE', { usage: usage(185, 28, 17, 6), text_delta: 'Fixture complete.\n' }),
    terminal(1, usage(273, 44, 30, 11), { response: 'Fixture complete.\n', finished_reason: 'fixture-end' }),
  ])
  assert.deepEqual(first[0], { kind: 'init', sessionId })
  assert.equal(first[1].toolActivity.status, 'in_progress')
  assert.equal(first[2].toolActivity.status, 'completed')
  assert.equal(first[1].toolActivity.id, first[2].toolActivity.id)
  assert.equal(first[2].toolActivity.inputDetails.filePath, '/tmp/agy-work/probe.txt')
  assert.deepEqual(first[2].toolActivity.outputDetails.text, ['1 lines, 24 bytes'])
  assert.equal(first[3].textDelta, 'Fixture complete.\n')
  const previous = first[4].result
  assert.equal(previous.reconciled, true)
  assert.equal(previous.response, first[3].textDelta)
  assert.equal(previous.finishedReason, 'fixture-end')
  assert.equal(previous.cursor.stepIndex, 3)
  assert.equal(previous.cursor.turnCount, 1)
  assert.deepEqual(previous.turnUsage, {
    inputTokens: 273, outputTokens: 44, reasoningTokens: 11, cacheReadTokens: 30, totalTokens: 347,
  })
  assert.deepEqual(previous.usageSteps.map(({ stepIndex, usage }) => [stepIndex, usage.totalTokens]), [[1, 117], [3, 230]])

  // The second turn starts in an already-open stream. It does not receive a new init.
  const parser = createAgyHeadlessTurn({ cursor: previous.cursor })
  const second = runTurn(parser, [
    terminal(1, usage(273, 44, 30, 11)), // stale result
    step(3, 'agent_response', 'DONE', { text_delta: 'old turn' }),
    step(4, 'user_input', 'DONE'),
    step(5, 'agent_response', 'DONE', { usage: usage(185, 28, 17, 6) }),
    step(6, 'tool', 'DONE', { tool_name: 'read_file', tool_info: { parameters: { Path: '/tmp/agy-work/probe.txt' } } }),
    step(7, 'tool', 'DONE', { tool_name: 'read_file', tool_info: { parameters: { Path: '/tmp/agy-work/probe-second.txt' } } }),
    step(8, 'agent_response', 'DONE', { usage: usage(185, 28, 17, 6), text_delta: 'Both fixtures read.\n' }),
    terminal(2, usage(643, 100, 64, 23)),
    terminal(2, usage(643, 100, 64, 23)), // repeated terminal frame
  ])
  assert.equal(second.length, 4)
  assert.notEqual(second[0].toolActivity.id, second[1].toolActivity.id)
  assert.equal(second[2].textDelta, 'Both fixtures read.\n')
  const result = second[3].result
  assert.equal(result.reconciled, true)
  assert.equal(result.cursor.stepIndex, 8)
  assert.equal(result.cursor.cumulativeUsage.totalTokens, 807)
  assert.equal(result.turnUsage.totalTokens, 460)
  assert.deepEqual(result.usageSteps.map(({ id, stepIndex, usage }) => [id, stepIndex, usage.totalTokens]), [
    [`agy-headless:${sessionId}:5`, 5, 230], [`agy-headless:${sessionId}:8`, 8, 230],
  ])
  assert.ok(result.usageSteps.every(item => !('tools' in item) && !('model' in item)))
})

test('first Headless turn on an existing conversation establishes the baseline for a reopened stream', () => {
  const first = runTurn(createAgyHeadlessTurn({ expectedSessionId: sessionId }), [
    init,
    step(2, 'system_message', 'DONE'),
    step(3, 'user_input', 'DONE'),
    step(4, 'agent_response', 'DONE', { usage: usage(123, 7) }),
    terminal(2, usage(246, 14)),
  ]).at(-1).result
  assert.equal(first.usageSteps[0].usage.totalTokens, 130)
  assert.equal(first.turnUsage, undefined)
  assert.equal(first.reconciled, false)
  assert.equal(first.cursor.cumulativeUsage.totalTokens, 260)

  const reopened = runTurn(createAgyHeadlessTurn({ expectedSessionId: sessionId, cursor: first.cursor }), [
    init,
    step(5, 'user_input', 'DONE'),
    step(7, 'agent_response', 'DONE', { usage: usage(123, 7) }),
    terminal(3, usage(369, 21)),
  ]).at(-1).result
  assert.equal(reopened.turnUsage.totalTokens, 130)
  assert.equal(reopened.reconciled, true)
  assert.equal(reopened.cursor.turnCount, 3)
})

test('checkpoint usage is counted once and stream text preserves identical active deltas', () => {
  const observed = []
  const tool = step(2, 'tool', 'ACTIVE', { tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'pwd', Cwd: '/tmp' } } })
  const done = step(2, 'tool', 'DONE', { tool_info: { output: 'Command exited with code 1.\n' } })
  const answer = step(3, 'agent_response', 'ACTIVE', { text_delta: 'ha' })
  const finalAnswer = step(3, 'agent_response', 'DONE', { text_delta: '!', usage: usage(20, 4) })
  const updates = runTurn(createAgyHeadlessTurn({ freshSession: true, onUsageStep: step => observed.push(step) }), [
    init, init, tool, tool, step(2, 'tool', 'PENDING'), done, done, tool, answer, answer, finalAnswer, finalAnswer,
    step(4, 'checkpoint', 'DONE', { usage: usage(3, 1) }),
    terminal(1, usage(23, 5)),
  ])
  assert.equal(updates.length, 7)
  assert.equal(updates[1].toolActivity.status, 'in_progress')
  assert.deepEqual(updates[1].toolActivity.inputDetails, { command: 'pwd', workingDirectory: '/tmp' })
  const completed = updates[2].toolActivity
  assert.equal(completed.status, 'completed')
  assert.equal(completed.outputDetails.exitCode, 1)
  assert.equal(updates.map(item => item.textDelta ?? '').join(''), 'haha!')
  assert.deepEqual(updates.at(-1).result.usageSteps.map(item => item.stepType), ['agent_response', 'checkpoint'])
  assert.deepEqual(observed, updates.at(-1).result.usageSteps)
  assert.equal(updates.at(-1).result.reconciled, true)
})

test('withdraws the live usage snapshot when a completed step conflicts', () => {
  const observed = []
  const updates = runTurn(createAgyHeadlessTurn({ freshSession: true, onUsageStep: step => observed.push(step) }), [
    init,
    step(1, 'agent_response', 'ACTIVE', { usage: usage(1, 1) }),
    step(1, 'agent_response', 'DONE', { usage: usage(4, 2) }),
    step(1, 'agent_response', 'DONE', { usage: usage(3, 3) }),
    step(2, 'checkpoint', 'DONE', { usage: usage(2, 1) }),
    terminal(1, usage(5, 4)),
  ])
  assert.deepEqual(observed.map(step => step?.usage.totalTokens), [6, undefined])
  assert.equal(updates.at(-1).result.reconciled, false)
  assert.equal(updates.at(-1).result.turnUsage.totalTokens, 9)
})

test('reports tool errors and terminal failure without committing a billing baseline', () => {
  const parser = createAgyHeadlessTurn({ expectedSessionId: sessionId })
  const updates = runTurn(parser, [
    init,
    step(1, 'agent_response', 'ACTIVE', { usage: usage(1, 1), thinking_delta: 'reasoning' }),
    step(2, 'tool', 'DONE', { tool_info: { name: 'read_file', error: { message: 'file denied' } } }),
    terminal(1, usage(1, 1), { status: 'ERROR', error: 'execution failed' }),
    step(1, 'agent_response', 'DONE', { usage: usage(1, 1) }),
  ])
  assert.equal(updates[1].thoughtDelta, 'reasoning')
  assert.equal(updates[2].toolActivity.status, 'failed')
  assert.deepEqual(updates[2].toolActivity.outputDetails.text, ['file denied'])
  assert.equal(updates.length, 4)
  const { result } = updates[3]
  assert.equal(result.status, 'error')
  assert.equal(result.error, 'execution failed')
  assert.deepEqual(result.usageSteps, [])
  assert.equal(result.cursor.cumulativeUsage, undefined)
  assert.equal(result.turnUsage, undefined)
  assert.equal(result.reconciled, false)

  const cancelled = createAgyHeadlessTurn().push(terminal(undefined, undefined, {
    status: 'CANCELLED', conversation_id: '', error: 'cancelled',
  })).result
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(cancelled.sessionId, undefined)
  assert.equal(cancelled.cursor, undefined)
})

test('rejects conflicting, incomplete, or malformed step usage while preserving verified turn totals', () => {
  for (const steps of [
    [step(0, 'agent_response', 'DONE', { usage: usage(3, 2) }), step(0, 'agent_response', 'DONE', { usage: usage(4, 2) })],
    [step(0, 'agent_response', 'DONE', { usage: usage(3, 2) }), step(1, 'checkpoint', 'ACTIVE')],
    [step(0, 'agent_response', 'DONE', { usage: { ...usage(3, 2), total_tokens: 50 } })],
    [step(0, 'agent_response', 'DONE', { usage: usage(2, 2) })],
    [step(0, 'agent_response', 'DONE', { usage: usage(3, 2) }), step(1, 'unrecognized', 'DONE', { usage: usage(1, 1) })],
  ]) {
    const result = runTurn(createAgyHeadlessTurn({ freshSession: true }), [init, ...steps, terminal(1, usage(3, 2))]).at(-1).result
    assert.equal(result.turnUsage.totalTokens, 5)
    assert.equal(result.reconciled, false)
  }
})

test('skips a cumulative delta across a missing turn or regressing counters', () => {
  const cursor = { sessionId, stepIndex: 3, turnCount: 1, cumulativeUsage: {
    inputTokens: 273, outputTokens: 44, cacheReadTokens: 30, reasoningTokens: 11, totalTokens: 347,
  } }
  for (const [turnCount, total] of [[3, usage(500, 100, 40, 20)], [2, usage(274, 46, 29, 12)]]) {
    const result = runTurn(createAgyHeadlessTurn({ cursor }), [
      step(5, 'agent_response', 'DONE', { usage: usage(1, 2) }),
      terminal(turnCount, total),
    ]).at(-1).result
    assert.equal(result.reconciled, false)
    assert.equal(result.turnUsage, undefined)
    assert.equal(result.cursor.turnCount, turnCount)
  }
})

test('keeps live steps that omit the conversation ID after transport init', { timeout: 5_000 }, async t => {
  const frames = [
    [
      step(0, 'agent_response', 'ACTIVE', { text_delta: 'live first' }),
      step(0, 'agent_response', 'DONE', { usage: usage(8, 2) }),
      step(1, 'tool', 'DONE', { tool_name: 'read_file', tool_info: { parameters: { Path: '/fixture' } } }),
      step(2, 'agent_response', 'DONE', { usage: usage(6, 2) }),
      terminal(1, usage(14, 4), { response: 'final first' }),
    ],
    [
      step(3, 'agent_response', 'ACTIVE', { text_delta: 'live second' }),
      step(3, 'agent_response', 'DONE', { usage: { ...usage(14, 4), total_tokens: 99 } }),
      step(4, 'tool', 'DONE', { tool_name: 'read_file', tool_info: { parameters: { Path: '/second' } } }),
      terminal(2, usage(28, 8), { response: 'final second' }),
    ],
  ]
  for (const turn of frames) {
    for (const frame of turn) delete frame.step_update?.conversation_id
  }
  const script = `
    import { createInterface } from 'node:readline'
    const send = frame => process.stdout.write(JSON.stringify(frame) + '\\n')
    send(${JSON.stringify(init)})
    const turns = ${JSON.stringify(frames)}
    for await (const line of createInterface({ input: process.stdin })) {
      if (JSON.parse(line).event !== 'user') throw new Error('Expected a prompt')
      for (const frame of turns.shift()) send(frame)
    }
  `
  const transport = await AgyHeadlessTransport.open(
    process.execPath, ['--input-type=module', '--eval', script], process.cwd(), {}, t.signal,
  )
  t.after(() => transport.close())
  const texts = []
  const tools = []
  const callbacks = {
    update: update => texts.push(update.content.text),
    toolActivity: activity => tools.push(activity),
  }

  const first = await promptAgyHeadless(transport, 'first', callbacks, t.signal, true)
  assert.deepEqual(texts, ['live first'])
  assert.equal(tools[0].inputDetails.filePath, '/fixture')
  assert.equal(first.cursor.stepIndex, 2)
  assert.deepEqual(first.response.requests.map(request => request.usage.totalTokens), [10, 8])

  const second = await promptAgyHeadless(transport, 'second', callbacks, t.signal, false, first.cursor)
  assert.deepEqual(texts, ['live first', 'live second'])
  assert.equal(tools[1].inputDetails.filePath, '/second')
  assert.equal(second.cursor.stepIndex, 4)
  assert.equal(second.response.usage.totalTokens, 18)
  assert.equal(second.response.requests, undefined)
})

test('detects a mismatched session ID and supports a stream that only emits init', () => {
  const parser = createAgyHeadlessTurn({ expectedSessionId: sessionId })
  assert.equal(parser.pushLine('   '), undefined)
  assert.deepEqual(parser.push(init), { kind: 'init', sessionId })
  assert.equal(parser.push({ event: 'unknown' }), undefined)
  assert.throws(() => parser.push({ ...init, conversation_id: 'different' }), /conversation ID/)
  assert.throws(() => createAgyHeadlessTurn({ expectedSessionId: 'different', cursor: { sessionId } }), /different conversation/)
  assert.throws(() => createAgyHeadlessTurn().pushLine('{invalid'), SyntaxError)
})
