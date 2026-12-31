import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { AcpAdapter } from '../../lib/session/adapter.js'
import { ToolBridge } from '../../lib/tools/mcp-bridge.js'
import { ActiveTurn } from '../../lib/session/turn.js'
import { installSteering } from '../../lib/session/steering.js'

const provider = 'acp-fixture'
const model = 'fixture'
const mockAcp = fileURLToPath(new URL('../fixtures/mock-acp.mjs', import.meta.url))
const user = (id, text, kind = 'user') => ({ id, role: 'user', source: { kind }, content: [{ type: 'text', text }] })
const collect = async stream => {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

function agentConfig(id = 'fixture', overrides = {}) {
  return { id, command: process.execPath, args: [], env: {}, contextWindows: {}, ...overrides }
}

function fixture(backend, { modelId = model, config = agentConfig() } = {}) {
  const selection = { provider, model: modelId }
  const sessionId = 'dsh-session'
  const events = []
  const warnings = []
  let lastTurn = 0
  let openTurnStartSeq = null
  let lastStepStartSeq = null
  const session = {
    id: sessionId,
    header: { cwd: process.cwd() },
    get seq() { return events.length },
    snapshotEvents: (start, end) => events.slice(start, end),
    isOwnSeq: () => true,
    requestContext: () => ({ ...selection, contextWindow: 2_048 }),
    deriveMessages: () => events.flatMap(event => event.type === 'user/message' ? [event.data] : []),
    append(type, data) {
      const seq = events.length
      events.push({ seq, type, data })
      if (type === 'turn/start') {
        lastTurn = data.turn
        openTurnStartSeq = seq
        lastStepStartSeq = null
      }
      if (type === 'step/start') lastStepStartSeq = seq
      if (type === 'turn/end') openTurnStartSeq = null
    },
  }
  const agent = { id: sessionId, session, ctx: { get: () => undefined }, model: { current: () => selection } }
  const context = {
    logger: { warn: (...args) => warnings.push(args) },
    get: () => undefined,
    agents: {
      get: () => agent,
      turnBoundaryOf: () => ({ lastTurn, openTurnStartSeq, lastStepStartSeq }),
    },
  }
  const adapter = new AcpAdapter(context, {
    agents: [config], startupTimeoutMs: 30_000,
  })
  if (backend) adapter.routes.get(provider).backend = backend
  return { adapter, session, agent, context, request: { ...selection, sessionId }, warnings }
}

function remote(id, prompt) {
  return {
    id, prompt, image: false, resumed: false,
    contextWindow: () => 2_048, contextUsage: () => undefined, reportedSessionCost: () => undefined,
    promptRequestSize: () => ({ bytes: 0, textCharacters: 0 }),
    async select() {}, async syncPermissions() {}, async close() {},
  }
}

for (const [label, backend, method, missing] of [
  ['resumes the original Codex thread', 'codex', 'session/resume', false],
  ['loads the original thread when only load is supported', 'load-only', 'session/load', false],
  ['rebuilds with a handoff when the original Codex thread is missing', 'codex', 'session/resume', true],
]) {
  test(label + ' after the user cancels a turn', { timeout: 20_000 }, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-acp-user-cancel-'))
    const { adapter, session, request, warnings } = fixture(undefined, {
      modelId: backend === 'codex' ? 'codex-model' : 'default',
      config: agentConfig('fixture', { args: [mockAcp, backend, directory, 'trace-continuation'] }),
    })
    t.after(async () => {
      await adapter.router.dispose()
      await rm(directory, { recursive: true, force: true })
    })
    const wire = async () => (await readFile(join(directory, 'requests.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse)
    const admit = (turn, input) => {
      session.append('turn/start', { turn })
      session.append('step/start', {})
      session.append('user/message', input)
    }
    const first = user('first', 'Review the first fixture item.')
    admit(1, first)
    const firstChunks = await collect(adapter.stream({ ...request, messages: [first] }))
    const firstFinish = firstChunks.at(-1)
    assert.equal(firstFinish.reason.kind, 'stop', JSON.stringify(firstFinish))
    const original = firstFinish.replayState.response.binding.remoteSessionId
    const answer = {
      id: 'answer', role: 'assistant', source: { provider, model: request.model, replayState: firstFinish.replayState },
      content: [firstChunks.find(chunk => chunk.type === 'block-end' && chunk.block.type === 'text').block],
    }
    session.append('assistant/message', { message: answer })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const cancelledInput = user('cancelled', 'cancel me')
    admit(2, cancelledInput)
    const controller = new AbortController()
    const pending = collect(adapter.stream({ ...request, messages: [first, answer, cancelledInput], signal: controller.signal }))
      .catch(error => error)
    try {
      await t.waitFor(async () => {
        const dispatched = (await wire()).find(event => event.method === 'session/prompt'
          && event.promptText.at(-1) === 'cancel me')
        assert.equal(dispatched?.sessionId, original)
      }, { timeout: 5_000 })
    } finally {
      controller.abort()
      assert.equal((await pending).name, 'AbortError')
    }
    session.append('turn/end', { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } })
    const before = await wire()
    assert.ok(before.some(event => event.method === 'session/cancel' && event.sessionId === original))
    if (missing) {
      assert.match(original, /^[a-f0-9-]{36}$/u)
      await unlink(join(directory, original))
    }

    const next = user('next', 'Continue with the next item.')
    admit(3, next)
    const third = await collect(adapter.stream({ ...request, messages: [first, answer, cancelledInput, next] }))
    assert.equal(third.at(-1).reason.kind, 'stop', JSON.stringify(third.at(-1)))
    const resumed = (await wire()).slice(before.length)
    if (!missing) {
      // The first cold Codex resume also probes the default effort on a separate session.
      if (backend === 'codex') {
        assert.equal(resumed[1].method, 'session/new')
        assert.notEqual(resumed[1].sessionId, original)
      }
      assert.deepEqual(resumed.map(event => [event.method, event.sessionId, event.promptText]), [
        [method, original, undefined],
        ...(backend === 'codex' ? [['session/new', resumed[1].sessionId, undefined]] : []),
        ['session/prompt', original, [next.content[0].text]],
      ])
      return
    }

    assert.deepEqual(resumed.map(event => event.method), ['session/resume', 'session/load', 'session/new', 'session/prompt'])
    assert.deepEqual(resumed.slice(0, 2).map(event => event.sessionId), [original, original])
    const replacement = resumed[2].sessionId
    assert.notEqual(replacement, original)
    assert.equal(resumed[3].sessionId, replacement)
    assert.match(resumed[3].promptText[0], /^DSH 会话交接/u)
    assert.deepEqual(resumed[3].promptText.slice(1), [next.content[0].text])
    assert.ok(warnings.some(([, details]) => details?.remoteSessionId === original
      && details.reason.includes('session/resume') && details.reason.includes('-32002')))
  })
}

for (const resumed of [true, false]) {
  const path = resumed ? 'resumed' : 'rebuilt'
  test(`preserves restart evidence and the wake in a ${path} ACP session with the DSH system prompt disabled`, async t => {
    const original = 'previous-acp-session'
    const prompts = []
    const peer = remote(resumed ? original : 'replacement-acp-session', async prompt => {
      prompts.push(prompt)
      return { stopReason: 'end_turn' }
    })
    peer.resumed = resumed
    const backend = {
      fingerprint: 'fixture', toolCompatibility: {}, cachedContextWindow: () => undefined,
      async open({ previousSessionId }) {
        assert.equal(previousSessionId, original)
        return peer
      },
    }
    const { adapter, session, request } = fixture(backend)
    t.after(() => adapter.router.dispose())
    adapter.promptInjectionOverride = false
    const confirmed = user('confirmed', 'The backend acknowledged this action.')
    const unknown = user('unknown', 'This action was sent before DSH stopped.')
    const auxiliary = [
      user('ptc', 'Auxiliary PTC mode instructions.', 'ptc-mode'),
      user('time', 'Auxiliary clock information.', 'time-context'),
      user('receipt', 'Auxiliary tool result receipt.', 'acp-tool-results'),
    ]
    const wake = {
      ...user('wake', 'DSH restart wake.'), source: { kind: 'acp-recovery', interruptedTurn: 1 },
    }
    const restart = {
      turn: 1, provider, model, backend: backend.fingerprint, cwd: session.header.cwd, remoteSessionId: original,
      inputIds: [confirmed.id, unknown.id], confirmedInputIds: [confirmed.id], unknownInputIds: [unknown.id], wakeId: wake.id,
    }
    adapter.restartRecovery = {
      read: (id, turn) => id === session.id && turn === restart.turn ? restart : undefined,
      async note() {}, async delivery() {},
    }
    session.append('turn/start', { turn: 1 })
    session.append('user/message', confirmed)
    session.append('user/message', unknown)
    for (const message of auxiliary) session.append('user/message', message)
    session.append('turn/end', { turn: 1, reason: { kind: 'interrupted' } })
    session.append('turn/start', { turn: 2 })
    session.append('step/start', {})
    session.append('user/message', wake)

    const chunks = await collect(adapter.stream({
      ...request, system: 'DSH system instructions', messages: [confirmed, unknown, wake, ...auxiliary],
    }))
    assert.equal(chunks.at(-1).reason.kind, 'stop', JSON.stringify(chunks.at(-1)))
    assert.equal(chunks.at(-1).replayState.response.binding.remoteSessionId, peer.id)
    assert.equal(prompts.length, 1)
    const [context, ...input] = prompts[0]
    assert.match(context.text, /投递结果未知[\s\S]*unknown \(user\)\nThis action was sent before DSH stopped\./u)
    assert.doesNotMatch(context.text, /DSH system instructions|Auxiliary |confirmed \(user\)/u)
    assert.deepEqual(input, wake.content)
    if (resumed) {
      assert.doesNotMatch(context.text, /DSH 会话交接|The backend acknowledged this action\./u)
    } else {
      assert.match(context.text, /^DSH 会话交接\n[\s\S]*第 1 轮执行结果未知/u)
      assert.match(context.text, /用户原话[^\n]*\nThe backend acknowledged this action\./u)
    }
  })
}

function installInbox({ context, agent, adapter }) {
  let inserted
  agent.status = 'running'
  agent.inbox = { nextStep: [] }
  agent.inject = message => {
    agent.inbox.nextStep.push(message)
    inserted({ agent, message })
  }
  installSteering({ ...context, on(name, listener) {
    assert.equal(name, 'agent/inbox/inserted')
    inserted = listener
  } }, adapter.router)
  return message => inserted({ agent, message })
}

test('only current next-step steer IDs can interrupt, and queued tool calls postpone cancellation', async t => {
  const ready = Promise.withResolvers()
  const peer = remote('filter', async (prompt, callbacks, signal, promptSignal) => {
    ready.resolve(promptSignal)
    await new Promise(resolve => promptSignal.addEventListener('abort', resolve))
    return { stopReason: 'cancelled' }
  })
  const host = fixture({ fingerprint: 'fixture', toolCompatibility: {}, cachedContextWindow: () => undefined, open: async () => peer })
  const { adapter, agent, session, request } = host
  t.after(() => adapter.router.dispose())
  const insert = installInbox(host)
  const original = user('one', 'Same text')
  session.append('turn/start', { turn: 1 })
  session.append('step/start', {})
  session.append('user/message', original)
  const stream = collect(adapter.stream({ ...request, messages: [original] }))
  const signal = await ready.promise
  const run = adapter.router.get(agent.id)
  run.deliveredInputs.add('old')
  agent.inject(user('old', 'Old'))
  agent.inject(original)
  insert(user('next-turn', 'Later'))
  for (const source of ['acp-tool-results', 'schedule', 'acp-recovery', 'goal', 'acp-command']) {
    agent.inject(user(source, source, source))
  }
  agent.inject(user('removed', 'Stopped child', 'subagent-settled'))
  agent.inbox.nextStep.pop()
  await Promise.resolve()
  assert.equal(signal.aborted, false)
  agent.model.current().reasoningEffort = 'high'
  agent.inject(user('wrong-route', 'Another route'))
  await Promise.resolve()
  assert.equal(signal.aborted, false)
  delete agent.model.current().reasoningEffort
  agent.inject(user('two', 'Same text', 'user-question-reply'))
  const result = run.dispatch('queued', {})
  await Promise.resolve()
  assert.equal(signal.aborted, false)
  const chunks = await stream
  assert.equal(chunks.at(-1).reason.kind, 'tool-calls')
  const tool = { role: 'tool', source: { kind: 'tool', callId: run.waiting.id }, content: [{ type: 'text', text: 'ok' }] }
  session.append('step/start', {})
  const finish = (await collect(adapter.stream({ ...request, messages: [original, tool] }))).at(-1)
  assert.equal((await result).content[0].text, 'ok')
  assert.equal(signal.aborted, true)
  assert.equal(finish.reason.kind, 'stop')
  assert.equal(finish.replayState.response.stopReason, 'cancelled')
  assert.ok(run.deliveredInputs.has(original.id))
})

test('steer between prompts interrupts only if the next prompt omits the new message', async t => {
  const run = new ActiveTurn(provider, model, undefined, 1, new AbortController().signal)
  t.after(() => run.close())
  const signals = []
  run.session = remote('between', async (_, callbacks, signal, promptSignal) => {
    signals.push(promptSignal)
    return { stopReason: 'end_turn' }
  })
  const send = async id => {
    const input = user(id, id)
    run.prompt({}, [input], input.content, undefined, async () => {})
    assert.equal((await run.next()).type, 'done')
  }
  await send('first')
  run.steer('included')
  await send('included')
  run.steer('queued')
  await send('already-prepared')
  await send('queued')
  assert.deepEqual(signals.map(signal => signal.aborted), [false, false, true, false])
})

test('steer during startup waits for prompt dispatch and cannot confirm a failed transport', async t => {
  const peer = remote('failure', async (prompt, callbacks, signal, promptSignal) => {
    assert.equal(promptSignal.aborted, false)
    await new Promise(resolve => promptSignal.addEventListener('abort', resolve))
    throw new Error('transport disconnected')
  })
  const host = fixture({
    fingerprint: 'fixture', toolCompatibility: {}, cachedContextWindow: () => undefined,
    async open() {
      agent.inject(user('early', 'Change course'))
      return peer
    },
  })
  const { adapter, agent, session, request } = host
  t.after(() => adapter.router.dispose())
  installInbox(host)
  const input = user('one', 'First')
  session.append('turn/start', { turn: 1 })
  session.append('step/start', {})
  session.append('user/message', input)
  const stream = collect(adapter.stream({ ...request, messages: [input] }))
  const run = adapter.router.get(agent.id)
  const finish = (await stream).at(-1)
  assert.equal(finish.reason.kind, 'error')
  assert.match(JSON.stringify(finish.reason), /transport disconnected/)
  assert.equal(run.submitted, undefined)
  assert.equal(run.deliveredInputs.size, 0)
})

test('a user stop racing steer sends one stdio cancellation and leaves delivery unconfirmed', { timeout: 10000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-acp-steer-cancel-'))
  const host = fixture(undefined, {
    modelId: 'codex-model', config: agentConfig('fixture', { args: [mockAcp, 'codex', directory, 'trace-continuation'] }),
  })
  const { adapter, session, agent, request } = host
  t.after(async () => {
    await adapter.router.dispose()
    await rm(directory, { recursive: true, force: true })
  })
  installInbox(host)
  const input = user('one', 'cancel me')
  const controller = new AbortController()
  session.append('turn/start', { turn: 1 })
  session.append('step/start', {})
  session.append('user/message', input)
  const wire = async () => (await readFile(join(directory, 'requests.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse)
  const stream = collect(adapter.stream({ ...request, messages: [input], signal: controller.signal }))
  await t.waitFor(async () => assert.equal((await wire()).at(-1).method, 'session/prompt'))
  const run = adapter.router.get(agent.id)
  agent.inject(user('two', 'Interrupt', 'subagent-settled'))
  await Promise.resolve()
  controller.abort()
  await assert.rejects(stream, { name: 'AbortError' })
  assert.equal((await wire()).filter(item => item.method === 'session/cancel').length, 1)
  assert.equal(run.submitted, undefined)
  assert.equal(run.deliveredInputs.size, 0)
})

for (const pause of ['waiting', 'tool', 'request-usage', 'done']) {
  test(`steer during ${pause} preserves the handoff and submits only new inputs`, { timeout: 5000 }, async t => {
    const prompts = []
    const order = []
    const requests = ['a', 'b'].map(requestId => ({
      requestId, granularity: 'request', usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 },
      ...(requestId === 'a' && { continuation: { nextRequestId: 'b', toolCallIds: ['external'] } }),
    }))
    const peer = remote('steer', async (prompt, callbacks, signal, promptSignal) => {
      prompts.push(prompt)
      assert.equal(promptSignal.aborted, false)
      if (prompts.length > 1) return { stopReason: 'end_turn' }
      const cancelled = Promise.withResolvers()
      promptSignal.addEventListener('abort', () => {
        order.push('cancel')
        cancelled.resolve({ stopReason: 'cancelled' })
      })
      if (pause === 'done') return { stopReason: 'end_turn', requests }
      if (pause !== 'request-usage') {
        const result = adapter.router.get(agent.id).dispatch('fixture_native', {})
        if (pause === 'tool') callbacks.requestUsage(requests)
        assert.equal((await result).content[0].text, 'success')
      } else callbacks.requestUsage(requests)
      return cancelled.promise
    })
    const host = fixture({ fingerprint: 'fixture', toolCompatibility: {}, cachedContextWindow: () => undefined, open: async () => peer })
    const { adapter, session, agent, request } = host
    t.after(() => adapter.router.dispose())
    installInbox(host)
    const input = user('original', 'Initial request')
    const steer = user('more', 'Change course', 'agent-message')
    const messages = [input]
    let step = 0
    const advance = async () => {
      session.append('step/start', { step: ++step })
      for (const message of agent.inbox.nextStep.splice(0)) {
        messages.push(message)
        session.append('user/message', message)
      }
      return collect(adapter.stream({ ...request, messages: [...messages] }))
    }
    session.append('turn/start', { turn: 1 })
    session.append('user/message', input)
    let chunks = await advance()
    const run = adapter.router.get(agent.id)
    assert.ok(run, JSON.stringify(chunks))
    if (pause !== 'waiting') assert.equal(run.receipt?.event.type, pause)
    agent.inject(steer)
    agent.inject(steer)
    await Promise.resolve()
    assert.deepEqual(order, [])
    if (pause !== 'waiting') chunks = await advance()
    if (pause === 'waiting' || pause === 'tool') {
      assert.equal(chunks.at(-1).reason.kind, 'tool-calls')
      assert.deepEqual(order, [])
      const resolve = run.waiting.resolve
      run.waiting.resolve = result => {
        resolve(result)
        order.push('resolve')
      }
      messages.push({ id: 'result', role: 'tool', source: { kind: 'tool', callId: run.waiting.id },
        content: [{ type: 'text', text: 'success' }] })
      chunks = await advance()
    }
    assert.equal(chunks.at(-1).reason.kind, 'stop', JSON.stringify(chunks))
    assert.deepEqual(order, pause === 'done' ? [] : pause === 'request-usage' ? ['cancel'] : ['resolve', 'cancel'])
    assert.deepEqual(prompts, [input.content, steer.content])
  })
}

test('rejects host compaction with maxTokens before opening an ACP session', async () => {
  let opened = false
  const { adapter, request } = fixture({ async open() { opened = true } })
  const chunks = await collect(adapter.stream({ ...request, purpose: 'compaction', maxTokens: 512, messages: [] }))
  assert.equal(chunks.at(-1).reason.failure.code, 'UNSUPPORTED_OPTION')
  assert.equal(opened, false)
})

test('rejects oversized input on resume without sending it or opening a replacement', async t => {
  const prompts = []
  const session = remote('original', async prompt => {
    prompts.push(prompt)
    return { stopReason: 'end_turn' }
  })
  session.resumed = true
  let opened = 0
  const { adapter, session: host, request } = fixture({
    fingerprint: 'fixture', toolCompatibility: {}, cachedContextWindow: () => undefined,
    async open() { opened++; return session },
  })
  t.after(() => adapter.router.dispose())
  const input = user('large', 'x'.repeat(8_192))
  host.append('turn/start', { turn: 1 })
  host.append('step/start', {})
  host.append('user/message', input)
  const chunks = await collect(adapter.stream({ ...request, messages: [input] }))
  assert.equal(chunks.at(-1).reason.failure.code, 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(opened, 1)
  assert.deepEqual(prompts, [])
})

test('reuses a full ACP session to deliver a child notification once after a native tool', async t => {
  const prompts = []
  const first = remote('previous-acp-session', async (prompt, callbacks) => {
    prompts.push(prompt)
    if (prompts.length === 1) {
      await adapter.router.get(agent.id).dispatch('fixture_native', {})
      first.contextUsage = () => ({ size: 2_048, used: 2_048 })
      callbacks.update({ sessionUpdate: 'usage_update', ...first.contextUsage() })
    } else {
      callbacks.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Child result received.' } })
    }
    return { stopReason: 'end_turn' }
  })
  const opened = []
  const backend = { fingerprint: 'fixture', toolCompatibility: {}, cachedContextWindow: () => undefined,
    async open() {
      opened.push(first.id)
      return first
    },
  }
  const { adapter, session, agent, request } = fixture(backend)
  t.after(() => adapter.router.dispose())
  const input = user('first', 'Inspect the fixture before making changes.')
  const notice = user('notice', 'Child completed the inspection and verified the pending change.', 'subagent-settled')
  session.append('turn/start', { turn: 1 })
  session.append('step/start', {})
  session.append('user/message', input)
  const firstStep = await collect(adapter.stream({ ...request, messages: [input] }))
  const call = firstStep.find(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call')?.block
  assert.ok(call)
  assert.equal(firstStep.at(-1).reason.kind, 'tool-calls')

  const tool = { id: 'result', role: 'tool', source: { kind: 'tool', callId: call.id }, content: [{ type: 'text', text: 'Native tool completed.' }] }
  session.append('step/start', {})
  session.append('user/message', notice)
  const secondStep = await collect(adapter.stream({ ...request, messages: [input, tool, notice, notice] }))
  assert.equal(secondStep.at(-1).reason.kind, 'stop', JSON.stringify(secondStep.at(-1)))
  assert.equal(secondStep.at(-1).replayState.response.binding.remoteSessionId, first.id)
  assert.deepEqual(opened, [first.id])
  assert.equal(prompts.length, 2)
  assert.deepEqual(prompts[1], notice.content)
})

test('registers routes from an empty adapter and replaces only changed configurations', async () => {
  const adapter = new AcpAdapter({}, { agents: [], startupTimeoutMs: 30_000 })
  assert.equal(adapter.routes.size, 0)
  await assert.rejects(adapter.listModels(provider), /未知 ACP 路由/)
  const original = agentConfig()
  assert.deepEqual(await adapter.updateAgents([original]), [provider])
  const first = adapter.routes.get(provider)
  first.observedWindows.set(model, { size: 4_096, time: 1 })

  assert.deepEqual(await adapter.updateAgents([agentConfig('fixture', { cwd: undefined }), agentConfig('second')]), [provider, 'acp-second'])
  assert.equal(adapter.routes.get(provider), first)
  await assert.rejects(adapter.updateAgents([original, original]), /重复的 ACP 路由/)
  assert.equal(adapter.routes.size, 2)

  const edited = agentConfig('fixture', { args: ['--different'] })
  assert.deepEqual(await adapter.updateAgents([edited]), [provider])
  const replacement = adapter.routes.get(provider)
  assert.notEqual(replacement.backend, first.backend)
  assert.equal(replacement.observedWindows.size, 0)
  replacement.backend.models = async () => [{ id: 'new-model' }]
  assert.deepEqual(await adapter.listModels(provider), [{ provider, id: 'new-model' }])
  assert.deepEqual(await adapter.updateAgents([]), [])
  await assert.rejects(adapter.listModels(provider), /未知 ACP 路由/)
})

test('invalidation while recording restart prevents caching after the connection key is assigned', async t => {
  const peer = remote('invalidated', async () => ({ stopReason: 'end_turn' }))
  peer.reuseScope = 'idle'
  peer.clearCommandObserver = () => {}
  const close = t.mock.method(peer, 'close')
  const { adapter, session, request } = fixture({
    fingerprint: 'fixture', toolCompatibility: {}, cachedContextWindow: () => undefined,
    async open() { return peer },
  })
  t.after(() => adapter.router.dispose())
  const input = user('first', 'Finish this turn.')
  session.append('turn/start', { turn: 1 })
  session.append('user/message', input)
  t.mock.method(adapter, 'recordRestart', async () => {
    assert.ok(adapter.router.get(session.id))
    await adapter.router.invalidate(session.id)
  }, { times: 1 })
  const chunks = await collect(adapter.stream({ ...request, messages: [input] }))
  assert.equal(chunks.at(-1).reason.kind, 'stop')
  assert.equal(close.mock.callCount(), 1)
  assert.equal(adapter.router.backendSession(session.id, provider, peer.id), undefined)
})

for (const resource of ['session', 'bridge']) {
  test('closes a late ' + resource + ' without attaching it after router stop', { timeout: 5_000 }, async t => {
    const started = Promise.withResolvers()
    const opened = Promise.withResolvers()
    const open = () => {
      started.resolve()
      return opened.promise
    }
    const { adapter, session, request } = fixture({
      fingerprint: 'fixture', toolCompatibility: {}, cachedContextWindow: () => undefined,
      open: resource === 'session' ? open : assert.fail,
    })
    t.after(() => adapter.router.dispose())
    const tools = []
    if (resource === 'bridge') {
      t.mock.method(ToolBridge, 'open', open)
      tools.push({ name: 'fixture_native', parameters: {} })
    }
    const input = user('first', 'Stop during open.')
    session.append('turn/start', { turn: 1 })
    session.append('user/message', input)
    const pending = collect(adapter.stream({ ...request, tools, messages: [input] }))
    await started.promise
    const run = adapter.router.get(session.id)
    await adapter.router.stop(session.id)
    const close = t.mock.fn(async () => {})
    opened.resolve({ close })
    assert.equal((await pending).at(-1).reason.kind, 'error')
    assert.equal(close.mock.callCount(), 1)
    assert.equal(run[resource], undefined)
    assert.equal(adapter.router.get(session.id), undefined)
  })
}

test('closes idle sessions of retired routes and leaves unchanged route sessions available', async () => {
  let closed = 0
  const peer = remote('idle-acp-session', async () => ({ stopReason: 'end_turn' }))
  peer.reuseScope = 'idle'
  peer.clearCommandObserver = () => {}
  peer.close = async () => { closed++ }
  const { adapter, session, request } = fixture({
    fingerprint: 'fixture', toolCompatibility: {}, cachedContextWindow: () => undefined,
    async open() { return peer },
  })
  const input = user('first', 'Keep the session available.')
  session.append('turn/start', { turn: 1 })
  session.append('user/message', input)
  try {
    const chunks = await collect(adapter.stream({ ...request, messages: [input] }))
    assert.equal(chunks.at(-1).reason.kind, 'stop')
    assert.equal(adapter.router.backendSession(session.id, provider, peer.id), peer)
    await adapter.updateAgents([agentConfig(), agentConfig('second')])
    assert.equal(closed, 0)
    await adapter.updateAgents([agentConfig('fixture', { contextWindows: { fixture: 8_192 } })])
    assert.equal(closed, 1)
    assert.equal(adapter.router.backendSession(session.id, provider, peer.id), undefined)
  } finally {
    await adapter.router.dispose()
  }
})

for (const [label, agents] of [
  ['replaced', [agentConfig('fixture', { args: ['--new'] })]],
  ['removed', []],
]) {
  test(`finishes a running tool step after its route is ${label}`, async () => {
    let closed = 0
    const peer = remote('running-acp-session', async () => {
      const result = await adapter.router.get(session.id).dispatch('fixture_native', {})
      assert.deepEqual(result.content, [{ type: 'text', text: 'finished' }])
      return { stopReason: 'end_turn' }
    })
    peer.reuseScope = 'idle'
    peer.clearCommandObserver = () => {}
    peer.close = async () => { closed++ }
    const { adapter, session, request } = fixture({
      fingerprint: 'fixture', toolCompatibility: {}, cachedContextWindow: () => undefined,
      async open(location) {
        assert.equal(location.mcpServers[0].name, 'dsh')
        return peer
      },
    })
    const input = user('first', 'Call the native tool.')
    const tools = [{ name: 'fixture_native', parameters: {} }]
    session.append('turn/start', { turn: 1 })
    session.append('user/message', input)
    try {
      const first = await collect(adapter.stream({ ...request, tools, messages: [input] }))
      assert.equal(first.at(-1).reason.kind, 'tool-calls')
      const call = first.find(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call').block
      await adapter.updateAgents(agents)
      assert.equal(closed, 0)
      const tool = {
        id: 'result', role: 'tool', source: { kind: 'tool', callId: call.id },
        content: [{ type: 'text', text: 'finished' }],
      }
      const second = await collect(adapter.stream({ ...request, tools, messages: [input, tool] }))
      assert.equal(second.at(-1).reason.kind, 'stop', JSON.stringify(second.at(-1)))
      assert.equal(second.at(-1).replayState.response.binding.remoteSessionId, peer.id)
      assert.equal(closed, 1)
      assert.equal(adapter.router.backendSession(session.id, provider, peer.id), undefined)
    } finally {
      await adapter.router.dispose()
    }
  })
}

for (const backend of ['agy', 'load-only', 'codex', 'claude', 'gemini', 'custom']) {
  test(backend + ' reuses a healthy process for five idle minutes and cold restores after expiry', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-acp-idle-'))
    const { adapter, session, request } = fixture(undefined, {
      modelId: backend === 'load-only' ? 'default' : backend + '-model',
      config: agentConfig('fixture', { args: [mockAcp, backend, directory, 'keepalive'] }),
    })
    t.after(async () => {
      await adapter.router.dispose()
      await rm(directory, { recursive: true, force: true })
    })
    const wire = async () => (await readFile(join(directory, 'requests.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse)
    const messages = []
    const run = async (turn, text) => {
      const input = user(String(turn), text)
      session.append('turn/start', { turn })
      session.append('step/start', {})
      session.append('user/message', input)
      messages.push(input)
      const chunks = await collect(adapter.stream({ ...request, messages: [...messages] }))
      const finish = chunks.at(-1)
      assert.equal(finish.reason.kind, 'stop', JSON.stringify(finish))
      session.append('turn/end', { turn, reason: { kind: 'completed' } })
      await adapter.router.endTurn(session.id, turn, true)
      return finish.replayState.response.binding.remoteSessionId
    }
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const id = await run(1, 'First')
    const cached = () => adapter.router.backendSession(session.id, provider, id)
    const first = cached()
    assert.ok(first)
    t.mock.timers.tick(299_999)
    assert.equal(await run(2, 'Second'), id)
    t.mock.timers.tick(299_999)
    assert.equal(cached(), first)
    t.mock.timers.tick(1)
    assert.equal(cached(), undefined)
    t.mock.timers.reset()
    const [{ pid }] = await wire()
    assert.ok(Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid)
    await t.waitFor(() => assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }), { timeout: 5_000 })
    assert.equal(await run(3, 'Third'), id)
    const events = (await wire()).filter(event => event.sessionId === id)
    assert.deepEqual(events.map(event => event.method), [
      'session/prompt', 'session/prompt', 'session/close',
      backend === 'load-only' ? 'session/load' : 'session/resume', 'session/prompt',
    ])
    const [start, second, close, resume, third] = events
    assert.equal(start.pid, second.pid)
    assert.equal(start.pid, close.pid)
    assert.notEqual(start.pid, third.pid)
    assert.equal(resume.pid, third.pid)
    assert.deepEqual(second.promptText, ['Second'])
    assert.deepEqual(third.promptText, ['Third'])
    if (backend === 'codex') {
      assert.ok(Number.isSafeInteger(third.pid) && third.pid > 0 && third.pid !== process.pid)
      assert.ok(cached())
      process.kill(third.pid)
      await t.waitFor(() => assert.equal(cached(), undefined), { timeout: 5_000 })
      assert.equal(await run(4, 'After exit'), id)
      const retry = (await wire()).slice(-2)
      assert.deepEqual(retry.map(event => event.method), ['session/resume', 'session/prompt'])
      assert.notEqual(retry.at(-1).pid, third.pid)
      assert.deepEqual(retry.at(-1).promptText, ['After exit'])
    }
    if (backend === 'agy') {
      const healthy = cached()
      assert.ok(healthy)
      assert.equal(await run(4, 'Explain executor startup'), id)
      assert.equal(cached(), healthy)
      assert.equal(await run(5, 'Explain executor startup in one line'), id)
      assert.equal(cached(), healthy)
      assert.equal(await run(6, 'Fail executor startup'), id)
      assert.equal(cached(), undefined)
      assert.throws(() => process.kill(third.pid, 0), { code: 'ESRCH' })
      assert.equal(await run(7, 'Retry'), id)
      const retry = (await wire()).slice(-4)
      assert.deepEqual(retry.map(event => event.method), ['session/prompt', 'session/close', 'session/resume', 'session/prompt'])
      assert.notEqual(retry.at(-1).pid, third.pid)
      assert.deepEqual(retry.at(-1).promptText, ['Retry'])
    }
  })
}
