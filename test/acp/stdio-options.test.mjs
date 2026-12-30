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

test('matching sandbox and approval options follow DSH automatically', async t => {
  const backend = createBackend('permissions')
  const permissions = { sandbox: 'workspace-write', approval: 'ask' }
  const session = await backend.open({ cwd: process.cwd(), permissions }, t.signal)
  t.after(() => session.close())
  assert.ok(!session.options().some(({ id }) => id === 'sandbox' || id === 'approval'))
  await session.syncPermissions(t.signal)
  const result = await promptOptions(session, t.signal)
  assert.equal(result.sandbox, 'workspace-write')
  assert.equal(result.approval, 'ask')
})

test('catalog and inspection caches last until successful refresh of that CLI or restart', async t => {
  const backend = createBackend('resume')
  const other = createBackend('resume')
  const models = await backend.models()
  const facts = await backend.inspect('primary')
  const otherModels = await other.models()
  const otherFacts = await other.inspect('primary')
  const later = Date.now() + 86_400_000
  t.mock.method(Date, 'now', () => later)
  assert.equal(await backend.models(), models)
  assert.equal(await backend.inspect('primary'), facts)

  const open = t.mock.method(backend, 'open')
  open.mock.mockImplementationOnce(async () => { throw new Error('refresh failed') })
  await assert.rejects(backend.models(t.signal, true), /refresh failed/)
  assert.equal(await backend.models(), models)
  assert.equal(await backend.inspect('primary'), facts)

  const refreshing = backend.models(t.signal, true)
  assert.equal(await backend.models(), models)
  const updated = await refreshing
  assert.notEqual(updated, models)
  assert.equal(await backend.models(), updated)
  assert.notEqual(await backend.inspect('primary'), facts)
  assert.equal(open.mock.callCount(), 3)
  assert.equal(await other.models(), otherModels)
  assert.equal(await other.inspect('primary'), otherFacts)
  assert.notEqual(await createBackend('resume').models(), updated)
})

test('concurrent catalog readers share one session and cancel independently', async t => {
  const backend = createBackend('resume')
  const open = t.mock.method(backend, 'open')
  const controller = new AbortController()
  const cancelled = backend.models(controller.signal)
  const readers = Promise.all(Array.from({ length: 7 }, () => backend.models()))
  controller.abort()
  await assert.rejects(cancelled, { name: 'AbortError' })
  const results = await readers
  assert.equal(open.mock.callCount(), 1)
  assert.ok(results.every(models => models === results[0]))
  assert.equal(results[0][0].id, 'primary')
  assert.equal(await backend.models(), results[0])
})

test('catalog retries after cancellation and startup failure', async t => {
  const backend = createBackend('resume')
  const open = t.mock.method(backend, 'open')
  const controller = new AbortController()
  const cancelled = backend.models(controller.signal)
  controller.abort()
  await assert.rejects(cancelled, { name: 'AbortError' })
  assert.equal(open.mock.calls[0].arguments[1].aborted, true)
  open.mock.mockImplementationOnce(async () => { throw new Error('startup failed') })
  await assert.rejects(backend.models(), /startup failed/)
  assert.equal((await backend.models())[0].id, 'primary')
  assert.equal(open.mock.callCount(), 3)
})

test('agy serializes model inspections while catalog reads stay independent', async t => {
  const backend = new StdioBackend({ id: 'agy', command: 'agy', args: ['acp'], env: {} }, 5000, 'acp-agy')
  const fixture = createBackend('resume')
  const gate = Promise.withResolvers()
  const calls = []
  t.mock.method(backend, 'open', async (location, signal) => {
    calls.push(location.cwd)
    if (location.cwd === 'first') {
      await gate.promise
      throw new Error('first failed')
    }
    return fixture.open({ ...location, cwd: process.cwd() }, signal)
  })
  const first = backend.inspect('primary', undefined, 'first')
  const controller = new AbortController()
  const cancelled = backend.inspect('primary', controller.signal, 'cancelled')
  const next = backend.inspect('secondary', undefined, 'next')
  controller.abort()
  await assert.rejects(cancelled, { name: 'AbortError' })
  assert.equal((await backend.models())[0].id, 'primary')
  const beforeRelease = [...calls]
  gate.resolve()
  await assert.rejects(first, /first failed/)
  assert.equal((await next).model.id, 'secondary')
  assert.deepEqual(beforeRelease, ['first', process.cwd()])
  assert.deepEqual(calls, ['first', process.cwd(), 'next'])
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
  if (continuation === 'permissions') Object.assign(state, { sandbox: 'read-only', approval: 'never' })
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
    ...continuation === 'permissions' ? [
      select('sandbox', 'mode', ['read-only', 'workspace-write']),
      select('approval', 'mode', ['ask', 'never']),
    ] : [select('approval', 'mode', ['ask', 'skip'])],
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
