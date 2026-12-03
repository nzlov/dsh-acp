import assert from 'node:assert/strict'
import test from 'node:test'
import { AcpAdapter } from '../../lib/session/adapter.js'

const provider = 'acp-fixture'
const model = 'fixture'
const selection = { provider, model }
const user = (id, text, kind = 'user') => ({ id, role: 'user', source: { kind }, content: [{ type: 'text', text }] })
const collect = async stream => {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

function agentConfig(id = 'fixture', overrides = {}) {
  return { id, command: process.execPath, args: [], env: {}, contextWindows: {}, ...overrides }
}

function fixture(backend) {
  const sessionId = 'dsh-session'
  const events = []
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
      if (type === 'step/start') lastStepStartSeq = seq
    },
  }
  const agent = { id: sessionId, session, ctx: { get: () => undefined }, model: { current: () => selection } }
  const context = {
    logger: { warn() {} },
    get: () => undefined,
    agents: {
      get: () => agent,
      turnBoundaryOf: () => ({ lastTurn: 1, openTurnStartSeq: 0, lastStepStartSeq }),
    },
  }
  const adapter = new AcpAdapter(context, {
    agents: [agentConfig()], startupTimeoutMs: 30_000,
  })
  adapter.routes.get(provider).backend = backend
  return { adapter, session, agent, request: { ...selection, sessionId } }
}

function remote(id, prompt) {
  return {
    id, prompt, image: false, resumed: false, reusable: false,
    contextWindow: () => 2_048, contextUsage: () => undefined, reportedSessionCost: () => undefined,
    promptRequestSize: () => ({ bytes: 0, textCharacters: 0 }),
    async select() {}, async syncPermissions() {}, async close() {},
  }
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
  peer.reusable = true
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
    peer.reusable = true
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
