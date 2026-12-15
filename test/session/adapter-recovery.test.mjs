import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { AcpAdapter } from '../../lib/session/adapter.js'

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
  return { adapter, session, agent, request: { ...selection, sessionId }, warnings }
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
      assert.deepEqual(resumed.map(event => [event.method, event.sessionId, event.promptText]), [
        [method, original, undefined],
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

test('rebuilds a full ACP session to deliver a child notification admitted during a native tool', async () => {
  const prompts = []
  let compactions = 0
  const first = remote('previous-acp-session', async (prompt, callbacks) => {
    prompts.push(prompt)
    await adapter.router.get(agent.id).dispatch('fixture_native', {})
    first.contextUsage = () => ({ size: 2_048, used: 2_048 })
    callbacks.update({ sessionUpdate: 'usage_update', ...first.contextUsage() })
    return { stopReason: 'end_turn' }
  })
  first.compact = async () => { compactions++; return false }
  const fresh = remote('replacement-acp-session', async (prompt, callbacks) => {
    prompts.push(prompt)
    callbacks.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Child result received.' } })
    return { stopReason: 'end_turn' }
  })
  const opened = []
  const backend = { fingerprint: 'fixture', toolCompatibility: {}, cachedContextWindow: () => undefined,
    async open() {
      const session = opened.length ? fresh : first
      opened.push(session.id)
      return session
    },
  }
  const { adapter, session, agent, request } = fixture(backend)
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
  assert.equal(secondStep.at(-1).replayState.response.binding.remoteSessionId, fresh.id)
  assert.equal(compactions, 1)
  assert.deepEqual(opened, [first.id, fresh.id])
  assert.equal(prompts.length, 2)
  assert.deepEqual(prompts[1].slice(-1), notice.content)
  assert.ok(prompts[1][0].text.includes(input.content[0].text))
  assert.equal(prompts[1].filter(block => block.text === input.content[0].text).length, 0)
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
