import assert from 'node:assert/strict'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { AgyHeadlessTransport } from '../../lib/acp/agy-headless-transport.js'

const timeout = 5_000
const conversationId = '00000000-0000-4000-8000-000000000001'
const ignore = () => {}

async function fixture(t, mode) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'dsh-agy-transport-')))
  const log = join(cwd, 'wire.ndjson')
  await writeFile(log, '')
  const trace = async () => (await readFile(log, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line))
  let transport
  t.after(async () => {
    try {
      for (const { pid } of await trace()) {
        if (pid && processExists(pid)) process.kill(pid, 'SIGKILL')
      }
      await transport?.close()
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })
  const args = ['--input-type=module', '--eval', 'await (' + serve.toString() + ')(' + JSON.stringify(mode) + ')']
  return {
    cwd,
    trace,
    async open(signal = t.signal, command = process.execPath) {
      transport = await AgyHeadlessTransport.open(command, args, cwd, {
        AGY_TEST_LOG: log,
        AGY_TEST_CONVERSATION: conversationId,
      }, signal)
      return transport
    },
    async inputs() {
      return (await trace()).slice(1).map(({ line }) => JSON.parse(line))
    },
  }
}

function processExists(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error.code === 'ESRCH') return false
    throw error
  }
}

async function assertReaped(fixture) {
  const [started] = await fixture.trace()
  assert.ok(started?.pid)
  const deadline = AbortSignal.timeout(2_000)
  while (processExists(started.pid) && !deadline.aborted) await delay(10)
  assert.equal(processExists(started.pid), false, 'the fixture child was reaped')
}

function userMessage(content) {
  return { event: 'user', message: { content } }
}

test('streams two isolated turns in one AGY process, preserving wire fields', { timeout }, async t => {
  const mock = await fixture(t, 'success')
  const transport = await mock.open()
  assert.equal(transport.id, conversationId)
  assert.equal(transport.alive, true)

  const firstText = '读 🧪\n第二行 "引号"'
  const firstEvents = []
  const first = await transport.prompt(firstText, event => firstEvents.push(event), t.signal)
  assert.deepEqual(firstEvents.map(({ event, step_update: step }) => [event, step.step_index, step.state, step.step_type]), [
    ['step_update', 1, 'ACTIVE', 'agent_response'],
    ['step_update', 2, 'DONE', 'tool'],
    ['step_update', 3, 'DONE', 'agent_response'],
  ])
  assert.equal(firstEvents[0].step_update.text_delta, '答🧪')
  assert.equal(firstEvents[2].step_update.text_delta, '\n')
  assert.equal(firstEvents[2].step_update.usage.total_tokens, 12)
  assert.equal(firstEvents[1].step_update.tool_name, 'read_file')
  assert.deepEqual(firstEvents[1].step_update.tool_info, {
    name: 'read_file',
    parameters: { path: 'fixture.txt' },
    output: 'fixture',
  })
  assert.equal(first.conversation_id, transport.id)
  assert.equal(first.status, 'SUCCESS')
  assert.equal(first.response, '答🧪\n')
  assert.equal(first.num_turns, 1)
  assert.equal(first.usage.total_tokens, 12)

  const secondText = '第二次请求'
  const secondEvents = []
  const second = await transport.prompt(secondText, event => secondEvents.push(event), t.signal)
  assert.deepEqual(secondEvents.map(({ step_update: step }) => step.step_index), [4, 5, 6])
  assert.equal(secondEvents[2].step_update.usage.total_tokens, 12)
  assert.equal(second.status, 'SUCCESS')
  assert.equal(second.response, '答🧪\n')
  assert.equal(second.num_turns, 2)
  assert.equal(second.usage.total_tokens, 24)
  assert.equal(firstEvents.length, 3)
  assert.deepEqual(await mock.inputs(), [userMessage(firstText), userMessage(secondText)])
  assert.equal((await mock.trace())[0].cwd, mock.cwd)

  await Promise.all([transport.close(), transport.close()])
  assert.equal(transport.alive, false)
  await assertReaped(mock)
})

test('rejects overlapping and already-aborted prompts before writing them', { timeout }, async t => {
  const mock = await fixture(t, 'success')
  const transport = await mock.open()
  const reason = new Error('aborted before sending')
  await assert.rejects(transport.prompt('skip', ignore, AbortSignal.abort(reason)), reason)
  const result = transport.prompt('first', ignore, t.signal)
  await assert.rejects(transport.prompt('overlap', ignore, t.signal))
  assert.equal((await result).status, 'SUCCESS')
  assert.equal((await transport.prompt('first', ignore, t.signal)).num_turns, 2)
  assert.deepEqual(await mock.inputs(), [userMessage('first'), userMessage('first')])
})

test('preserves step text and tool events when optional usage is unreliable', { timeout }, async t => {
  const mock = await fixture(t, 'unreliable usage')
  const transport = await mock.open()
  const steps = []
  const result = await transport.prompt('send once', event => steps.push(event.step_update), t.signal)
  assert.equal(result.status, 'SUCCESS')
  assert.equal(steps[0].text_delta, '答🧪')
  assert.equal(steps[0].usage, null)
  assert.equal(steps[1].tool_name, 'read_file')
  assert.deepEqual(steps[2].usage, { input_tokens: 9, output_tokens: 'unavailable' })
})

test('returns a terminal canceled status unchanged', { timeout }, async t => {
  const mock = await fixture(t, 'canceled')
  const transport = await mock.open()
  const result = await transport.prompt('cancel remotely', ignore, t.signal)
  assert.equal(result.status, 'CANCELED')
  assert.equal(result.finished_reason, 'canceled')
})

for (const [mode, expectedError] of [
  ['remote error', /fixture request failed/],
  ['invalid JSON', undefined],
  ['invalid result', undefined],
  ['abnormal exit', undefined],
  ['stdout EOF', undefined],
]) {
  test('fails and reaps after ' + mode + ' without resending a prompt', { timeout }, async t => {
    const mock = await fixture(t, mode)
    const transport = await mock.open()
    await assert.rejects(transport.prompt('send once', ignore, t.signal), expectedError)
    assert.equal(transport.alive, false)
    await assertReaped(mock)
    await assert.rejects(transport.prompt('after failure', ignore, t.signal))
    assert.deepEqual(await mock.inputs(), [userMessage('send once')])
  })
}

test('an active abort rejects the prompt and reaps the process', { timeout }, async t => {
  const mock = await fixture(t, 'stall')
  const transport = await mock.open()
  const controller = new AbortController()
  const reason = new Error('abort after the child confirms receipt')
  await assert.rejects(transport.prompt('send once', () => controller.abort(reason),
    AbortSignal.any([controller.signal, t.signal])), reason)
  assert.equal(transport.alive, false)
  await assertReaped(mock)
  assert.deepEqual(await mock.inputs(), [userMessage('send once')])
})

test('open reports a startup error and reaps the process', { timeout }, async t => {
  const mock = await fixture(t, 'startup error')
  await assert.rejects(mock.open(), /fixture authentication failed/)
  await assertReaped(mock)
  assert.deepEqual(await mock.inputs(), [])
})

test('aborting while open waits for init reaps the child', { timeout }, async t => {
  const mock = await fixture(t, 'no init')
  const controller = new AbortController()
  const reason = new Error('abort while waiting for init')
  const signal = AbortSignal.any([controller.signal, t.signal])
  const rejected = assert.rejects(mock.open(signal), reason)
  try {
    while (!(await mock.trace()).length) await delay(10, undefined, { signal: t.signal })
  } finally {
    controller.abort(reason)
    await rejected
  }
  await assertReaped(mock)
  assert.deepEqual(await mock.inputs(), [])
})

test('open rejects a missing executable or a pre-aborted launch', { timeout }, async t => {
  const mock = await fixture(t, 'success')
  await assert.rejects(mock.open(t.signal, join(mock.cwd, 'missing-agy')), /ENOENT/)
  const reason = new Error('aborted before spawning')
  await assert.rejects(mock.open(AbortSignal.abort(reason)), reason)
  assert.deepEqual(await mock.trace(), [])
})

async function serve(mode) {
  const { appendFileSync } = await import('node:fs')
  const { createInterface } = await import('node:readline')
  const { setTimeout: delay } = await import('node:timers/promises')
  const { AGY_TEST_LOG: log, AGY_TEST_CONVERSATION: id } = process.env
  const record = entry => appendFileSync(log, JSON.stringify(entry) + '\n')
  const send = (...frames) => process.stdout.write(frames.map(frame => JSON.stringify(frame) + '\n').join(''))
  const step = fields => ({ event: 'step_update', step_update: { conversation_id: id, ...fields } })
  const result = fields => ({ event: 'result', result: { conversation_id: id, ...fields } })
  record({ pid: process.pid, cwd: process.cwd() })

  // Force termination to be observable even if EOF or an error leaves the child running.
  if (mode === 'stdout EOF') {
    process.on('SIGTERM', () => {})
    setInterval(() => {}, 1_000)
  }
  if (mode === 'startup error') {
    send(result({ conversation_id: '', status: 'ERROR', response: '', error: 'fixture authentication failed' }))
  } else if (mode !== 'no init') {
    send({ event: 'future_event' }, {
      event: 'init',
      conversation_id: id,
      init: { cwd: process.cwd(), tools: ['read_file'], permission_mode: 'request-review' },
    })
  }

  let turn = 0
  const usage = { input_tokens: 9, output_tokens: 3, thinking_tokens: 1, cache_read_tokens: 2, total_tokens: 12 }
  for await (const line of createInterface({ input: process.stdin })) {
    record({ line })
    turn++
    const text = '答🧪'
    const active = step({
      step_index: 3 * turn - 2, state: 'ACTIVE', step_type: 'agent_response', text_delta: text,
      ...(mode === 'unreliable usage' && { usage: null }),
    })

    switch (mode) {
      case 'canceled':
        send(result({ status: 'CANCELED', response: '', finished_reason: 'canceled' }))
        continue
      case 'remote error':
        send(result({ status: 'ERROR', error: 'fixture request failed' }))
        continue
      case 'invalid JSON':
        process.stdout.write('{"event":\n')
        continue
      case 'invalid result':
        send({ event: 'result', result: { status: 23 } })
        continue
      case 'abnormal exit':
        process.exit(7)
        break
      case 'stdout EOF':
        process.stdout.end()
        continue
      case 'stall':
        send(active)
        continue
    }

    const bytes = Buffer.from(JSON.stringify(active) + '\r\n')
    const split = bytes.indexOf(Buffer.from('🧪')) + 2
    process.stdout.write(bytes.subarray(0, split))
    await delay(15)
    process.stdout.write(bytes.subarray(split))
    send({ event: 'future_event' },
      step({
        step_index: 3 * turn - 1, state: 'DONE', step_type: 'tool',
        tool_name: 'read_file', tool_info: { name: 'read_file', parameters: { path: 'fixture.txt' }, output: 'fixture' },
      }),
      step({
        step_index: 3 * turn, state: 'DONE', step_type: 'agent_response', text_delta: '\n',
        usage: mode === 'unreliable usage' ? { input_tokens: 9, output_tokens: 'unavailable' } : usage,
      }),
      result({
        status: 'SUCCESS', response: text + '\n', num_turns: turn,
        usage: Object.fromEntries(Object.entries(usage).map(([key, value]) => [key, value * turn])),
      }),
      { event: 'future_event' })
  }
}
