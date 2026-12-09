import assert from 'node:assert/strict'
import test from 'node:test'
import { StdioBackend } from '../../lib/acp/stdio.js'

function createBackend(continuation, permissionOptions) {
  return new StdioBackend({
    id: 'fixture',
    command: process.execPath,
    args: ['--input-type=module', '--eval', `await (${serve.toString()})('${continuation}')`],
    env: {}, contextWindows: {}, permissionOptions,
  }, 5_000, 'acp-fixture')
}

async function promptOptions(session, signal) {
  let response
  await session.prompt([{ type: 'text', text: 'Read effective options.' }], {
    update(event) {
      if (event.sessionUpdate === 'agent_message_chunk') response = JSON.parse(event.content.text)
    },
    approve: async () => ({ outcome: { outcome: 'cancelled' } }),
  }, signal)
  return response
}

for (const method of ['resume', 'load']) {
  test(`set the selected model's default reasoning effort after session/${method}`, async t => {
    const backend = createBackend(method)
    const signal = AbortSignal.timeout(10_000)
    const location = { cwd: process.cwd(), previousSessionId: 'saved', previousModel: 'secondary', previousEffort: 'high' }
    const session = await backend.open(location, signal)
    t.after(() => session.close())

    assert.equal(session.id, 'saved')
    assert.equal(session.resumed, true)
    await session.select('secondary', 'high', signal)
    assert.equal((await promptOptions(session, signal)).effort, 'high')
    await session.select('secondary', undefined, signal)
    assert.equal((await promptOptions(session, signal)).effort, 'low')
  })
}

test('generic options preserve advertised values and exclude explicitly mapped host permissions', async t => {
  const permissions = { sandbox: 'danger-full-access', approval: 'never' }
  const backend = createBackend('resume', { 'danger-full-access:never': { approval: 'skip' } })
  const signal = AbortSignal.timeout(10_000)
  const session = await backend.open({ cwd: process.cwd(), permissions }, signal)
  t.after(() => session.close())
  assert.deepEqual(session.options().map(({ id, currentValue }) => [id, currentValue]), [
    ['explain', false], ['style', 'short'], ['mode', 'review'],
  ])
  assert.deepEqual(session.options()[2].values.map(({ id }) => id), ['review', 'plan', 'execute'])
  await session.applyOptions(new Map([
    ['explain', true], ['style', 'expanded'], ['mode', 'execute'], ['approval', 'ask'],
  ]), signal)
  await session.syncPermissions(signal)
  assert.deepEqual(await promptOptions(session, signal), {
    model: 'primary', effort: 'normal', explain: true, style: 'expanded', mode: 'execute', approval: 'skip',
  })

  const unmapped = await createBackend('resume').open({ cwd: process.cwd(), permissions }, signal)
  t.after(() => unmapped.close())
  await unmapped.applyOptions(new Map([['mode', 'execute']]), signal)
  await unmapped.syncPermissions(signal)
  assert.equal((await promptOptions(unmapped, signal)).mode, 'execute')
})

test('concurrent model reads share a probe without sharing caller cancellation', async t => {
  const backend = createBackend('resume')
  const open = t.mock.method(backend, 'open')
  const controller = new AbortController()
  const cancelled = backend.inspect('primary', controller.signal)
  const needed = backend.inspect('primary')
  const reason = new Error('This session was closed')
  controller.abort(reason)

  await assert.rejects(cancelled, error => error === reason)
  const result = await needed
  assert.deepEqual(result.efforts.map(({ id }) => id), ['high', 'normal', 'low'])
  assert.equal(open.mock.callCount(), 1)
  assert.equal(await backend.inspect('primary'), result)

  await backend.inspect('primary', undefined, import.meta.dirname)
  assert.equal(open.mock.callCount(), 2)
})

test('a cancelled model probe stops when its last reader leaves and can be retried', async t => {
  const backend = createBackend('resume')
  const open = t.mock.method(backend, 'open')
  const controller = new AbortController()
  const cancelled = backend.inspect('primary', controller.signal)
  const probeSignal = open.mock.calls[0].arguments[1]
  controller.abort()

  await assert.rejects(cancelled, { name: 'AbortError' })
  assert.equal(probeSignal.aborted, true)
  const result = await backend.inspect('primary')
  assert.equal(open.mock.callCount(), 2)
  assert.equal(result.model.id, 'primary')
  assert.equal(await backend.inspect('primary'), result)
})

async function serve(continuation) {
  const { createInterface } = await import('node:readline')
  let sessionId
  const state = { model: 'primary', effort: 'normal', explain: false, style: 'short', mode: 'review', approval: 'ask' }
  const select = (id, category, values) => ({
    type: 'select', id, category, name: id, currentValue: state[id],
    options: values.map(value => ({ value, name: value })),
  })
  const configOptions = () => [
    select('model', 'model', ['primary', 'secondary']),
    select('effort', 'thought_level', ['high', 'normal', 'low']),
    { type: 'boolean', id: 'explain', name: 'Explain', currentValue: state.explain },
    select('style', '_style', ['short', 'expanded']),
    select('mode', 'mode', ['review', 'plan', 'execute']),
    select('approval', 'mode', ['ask', 'skip']),
  ]
  const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n')
  const update = update => send({ method: 'session/update', params: { sessionId, update } })
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line)
    let result = {}
    switch (method) {
      case 'initialize':
        result = { protocolVersion: 1, agentCapabilities: {
          sessionCapabilities: { close: {}, ...(continuation === 'resume' && { resume: {} }) },
          loadSession: continuation === 'load',
        } }
        break
      case 'session/new':
        sessionId = 'new'
        result = { sessionId, configOptions: configOptions() }
        break
      case 'session/load':
      case 'session/resume':
        if (method !== 'session/' + continuation) throw new Error('Unexpected continuation method')
        sessionId = params.sessionId
        state.model = 'secondary'
        state.effort = 'high'
        result = { configOptions: configOptions() }
        break
      case 'session/set_config_option':
        state[params.configId] = params.value
        if (params.configId === 'model') state.effort = state.model === 'primary' ? 'normal' : 'low'
        result = { configOptions: configOptions() }
        break
      case 'session/prompt':
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(state) } })
        result = { stopReason: 'end_turn' }
        break
      case 'session/close':
        break
      default:
        throw new Error('Unexpected method ' + method)
    }
    send({ id, result })
  }
}
