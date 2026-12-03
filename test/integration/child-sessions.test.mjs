import assert from 'node:assert/strict'
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { useDshHost } from '../fixtures/dsh-host.mjs'

const hostLocation = process.env.DSH_ACP_TEST_HOST
const options = {
  skip: process.platform === 'win32' || !hostLocation && 'Set DSH_ACP_TEST_HOST to the installed DSH package.json',
  timeout: 30_000,
}

test('AGY child history and charges are durable, separate from the parent, and scoped to its owner', options, async t => {
  const stock = useDshHost(hostLocation)
  const { Context } = await stock('cordis')
  const { createUserMessage } = await stock('dsh-llm')
  const ACP = await import('../../lib/index.js')
  const directory = await mkdtemp(join(tmpdir(), 'dsh-acp-child-'))
  const binary = join(directory, 'agy')
  const peer = new URL('../fixtures/agy-child-acp.mjs', import.meta.url)
  await writeFile(binary, '#!' + process.execPath + '\nvoid import(' + JSON.stringify(peer.href) + ')\n', { mode: 0o700 })

  const route = { provider: 'acp-agy', model: 'default' }
  let ctx
  t.after(async () => {
    await ctx?.fiber.dispose()
    await rm(directory, { force: true, recursive: true })
  })

  async function boot(withAdapter) {
    ctx = new Context()
    ctx.provide('profileContext', { installAnchor: hostLocation })
    const install = async (name, config = {}) => {
      const module = await stock(name)
      await ctx.plugin(module.default ?? module, config).await()
    }
    await install('dsh-storage')
    await install('dsh-storage-json', { root: join(directory, 'storage') })
    await install('dsh-storage-domain', { backend: 'json' })
    await install('dsh-session')
    await install('dsh-session-projection')
    await install('dsh-session-persistence-jsonl', { root: join(directory, 'sessions'), compression: 'none' })
    await install('dsh-system-prompt')
    await install('dsh-llm')
    await install('dsh-tools')
    await install('dsh-agent')
    await install('dsh-agent-loop')
    await install('dsh-fs-local')
    await install('dsh-working-directory', { defaultDirectory: directory })
    await install('dsh-tool-executor-native')
    if (withAdapter) {
      await ctx.plugin(ACP, { agents: [{ id: 'agy', command: binary, args: ['acp', '--dangerously-skip-permissions'],
        env: { HOME: directory }, cwd: directory, tools: false }] }).await()
    }
  }

  await boot(true)
  const { agent } = await ctx.agents.create({ meta: { cwd: directory }, agentOptions: route })
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Delegate.' }] }))
  await agent.whenIdle()
  const events = agent.session.snapshotEvents()
  assert.equal(events.findLast(event => event.type === 'turn/end')?.data.reason.kind, 'completed',
    JSON.stringify(events.findLast(event => event.type === 'turn/end')?.data.reason))
  assert.deepEqual(events.filter(event => event.type === 'assistant/message' && event.data.usage?.totalTokens)
    .map(event => event.data.usage.totalTokens), [110], JSON.stringify(events.filter(event => event.type === 'assistant/message').map(event => event.data.usage)))
  const activity = events
    .find(event => event.type === 'plugin:dsh-acp/tool-activity' && event.data.activity.content?.some(block => block.historyKey))
  const reference = activity?.data.activity.content.find(block => block.type === 'session')
  assert.match(reference?.historyKey, /^[a-f0-9]{64}$/)
  assert.equal(reference.name, 'reader')
  assert.equal(agent.session.snapshotEvents().some(event => JSON.stringify(event).includes('Final child response.')), false)
  const agentId = agent.id
  await ctx.fiber.dispose()

  await boot(false)
  const { openChildSessionStore } = await import('../../lib/session/child-sessions.js')
  // Read through a fresh store owner after the original plugin and storage facility have closed.
  const { AcpChildSessionController } = await import('../../lib/dsh/child-session-controller.js')
  const { childSessionRemote } = await import('../../lib/dsh/child-session-remote.js')
  const { StdioBackend } = await import('../../lib/acp/stdio.js')
  const backend = new StdioBackend({
    id: 'agy', command: binary, args: ['acp', '--dangerously-skip-permissions'], env: { HOME: directory },
    cwd: directory, tools: false, contextWindows: {},
  }, 3_000, route.provider)
  // Typert is optional in this harness, so mount the production store and query the service directly.
  let service
  let store
  await ctx.plugin({
    inject: ['storageDomain'],
    async apply(scope) {
      store = await openChildSessionStore(scope)
      service = new AcpChildSessionController(scope, { store, backendFor: () => backend })
    },
  }).await()
  const read = (kind, refresh = false, id = agentId, offset = 0) =>
    service.read(id, { key: reference.historyKey, kind, offset, refresh }, t.signal)

  assert.equal(ctx.agents.get(agentId), undefined)
  assert.deepEqual(service.list('session-other', t.signal), [])
  const publicReference = { sessionId: reference.sessionId, name: 'reader', role: 'Reader' }
  const summaries = service.list(agentId, t.signal)
  assert.deepEqual(summaries, [{ key: reference.historyKey, reference: publicReference }])
  assert.deepEqual(childSessionRemote.methods['acpChildSession/list'].result.create().parse(summaries), summaries)
  assert.equal(await read('history', true, 'session-other'), null)
  const history = await read('history')
  assert.deepEqual(history.entries.map(item => item.kind), ['USER_INPUT', 'PLANNER_RESPONSE', 'READ_FILE', 'PLANNER_RESPONSE'])
  assert.deepEqual(history.reference, publicReference)
  assert.deepEqual(childSessionRemote.methods['acpChildSession/read'].result.create().parse(history), history)
  assert.deepEqual(history.entries.map(({ role, text }) => [role, text]), [
    ['user', 'Read the child fixture.'],
    ['assistant', 'First child response.'],
    [undefined, 'The child read this file.'],
    ['assistant', 'Final child response.'],
  ])
  assert.deepEqual(history.entries[2], { id: 'step:2', kind: 'READ_FILE', text: 'The child read this file.' })
  assert.deepEqual((await read('usage')).usages.map(item => [item.id, item.inputTokens, item.outputTokens, item.cacheReadTokens]),
    [['step:1', 160, 15, 5], ['step:3', 84, 16, undefined]])
  const path = fileURLToPath(store.list(agentId)[0].reference.logUri)
  await appendFile(path, JSON.stringify({ step_index: 4, status: 'DONE', source: 'MODEL', type: 'PLANNER_RESPONSE',
    input_tokens: 20, output_tokens: 5, content: 'Later child response.',
    workspace_uris: ['file:///private/history-workspace'],
    tool_calls: [{ name: 'read', args: { token: 'test-history-secret' } }],
  }) + '\n')
  const [refreshOne, refreshTwo] = await Promise.all([read('usage', true), read('usage', true)])
  assert.equal(refreshOne.sourceAvailable, true)
  assert.deepEqual(refreshOne, refreshTwo)
  assert.equal(refreshOne.usages.length, 3)
  await rm(path)
  assert.equal((await read('history', true)).sourceAvailable, false)
  const saved = await read('history')
  assert.deepEqual(saved.entries[4], {
    id: 'step:4', kind: 'PLANNER_RESPONSE', role: 'assistant', text: 'Later child response.\nread',
  })
  assert.doesNotMatch(JSON.stringify(saved), /history-workspace|test-history-secret|transcript\.jsonl/)
  const privateHistory = await store.read(agentId, { key: reference.historyKey, kind: 'history', offset: 4 }, t.signal,
    () => assert.fail('Cold history should use saved records'))
  assert.deepEqual(privateHistory.entries[0].data.workspace_uris, ['file:///private/history-workspace'])
  assert.equal((await read('usage')).usages.length, 3)
})

test('Codex imports child history and usage through the real delegation activity', options, async t => {
  await t.test('when ACP supplies the tool activity', t => verifyCodexChild(t, false))
  await t.test('when only Trace supplies the tool activity', t => verifyCodexChild(t, true))
})

async function verifyCodexChild(t, traceOnly) {
  const stock = useDshHost(hostLocation)
  const { Context } = await stock('cordis')
  const { openChildSessionStore } = await import('../../lib/session/child-sessions.js')
  const { StdioBackend } = await import('../../lib/acp/stdio.js')
  const directory = await mkdtemp(join(tmpdir(), 'dsh-acp-codex-child-'))
  const binary = join(directory, 'codex-acp')
  const peer = new URL('../fixtures/codex-child-acp.mjs', import.meta.url)
  await writeFile(binary, '#!' + process.execPath + '\nvoid import(' + JSON.stringify(peer.href) + ')\n', { mode: 0o700 })
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    await rm(directory, { recursive: true, force: true })
  })
  for (const [name, config] of [
    ['dsh-storage', {}],
    ['dsh-storage-json', { root: directory }],
    ['dsh-storage-domain', { backend: 'json' }],
  ]) {
    const module = await stock(name)
    await ctx.plugin(module.default ?? module, config).await()
  }
  let store
  await ctx.plugin({
    inject: ['storageDomain'],
    async apply(scope) { store = await openChildSessionStore(scope) },
  }).await()
  const backend = new StdioBackend({
    id: 'codex', command: binary, args: [], cwd: directory, tools: false, contextWindows: {},
    env: { CODEX_PATH: undefined, CODEX_ROLLOUT_TRACE_ROOT: undefined, ACP_TEST_TRACE_ONLY: traceOnly ? '1' : undefined },
  }, 3_000, 'acp-codex')
  const session = await backend.open({ cwd: directory, collectRequestUsage: true }, t.signal)
  const owner = { parentId: session.id, provider: 'acp-codex', backend: backend.fingerprint, cwd: directory }
  const host = 'dsh-parent'
  session.observeChildSessions(store.track(host, owner))
  const activities = []
  try {
    const response = await session.prompt([{ type: 'text', text: 'Delegate.' }], {
      toolActivity: activity => activities.push(activity), update() {},
      approve: async () => ({ outcome: { outcome: 'cancelled' } }),
    }, t.signal)
    assert.deepEqual(response.requests?.map(request => [request.requestId, request.usage.totalTokens]),
      [['codex:codex-parent:parent', 110]])
    assert.equal(response.usage.totalTokens, 110)
    const [summary] = store.list(host)
    const refreshed = await store.read(host, { key: summary.key, kind: 'usage', offset: 0, refresh: true }, t.signal,
      binding => session.readChildSession(binding.reference, t.signal))
    assert.equal(refreshed.sourceAvailable, true)
    assert.equal(refreshed.usages.length, 1)
  } finally {
    await session.close()
  }
  const [summary] = store.list(host)
  assert.equal(summary.reference.sessionId, 'codex-editor')
  assert.deepEqual(activities.map(activity => activity.id), ['spawn'])
  assert.equal(activities[0].content[0].historyKey, summary.key)
  const read = kind => store.read(host, { key: summary.key, kind, offset: 0 }, t.signal, () => assert.fail('cold read'))
  const usage = await read('usage')
  assert.deepEqual(usage.usages.map(request => [request.id, request.model, request.totalTokens]),
    [['codex:codex-editor:child', 'gpt-5.4', 70]])
  assert.deepEqual(usage.usages[0].tools, [{ id: 'child-command', name: 'exec_command', kind: 'execute' }])
  const history = await read('history')
  assert.deepEqual(history.entries.map(entry => entry.kind), ['turn', 'commandExecution', 'agentMessage'])
  assert.equal(history.entries[1].data.aggregatedOutput, 'probe')
  assert.equal(history.entries[2].data.text, 'Child task done.')

  const { AcpChildSessionController } = await import('../../lib/dsh/child-session-controller.js')
  const { childSessionRemote } = await import('../../lib/dsh/child-session-remote.js')
  const service = new AcpChildSessionController(ctx, { store, backendFor: () => backend })
  const page = await service.read(host, { key: summary.key, kind: 'history', offset: 0 }, t.signal)
  assert.deepEqual(childSessionRemote.methods['acpChildSession/read'].result.create().parse(page), page)
  assert.deepEqual(page.entries.map(({ kind, role, text }) => [kind, role, text]), [
    ['turn', undefined, ''],
    ['commandExecution', 'tool', 'printf probe\nprobe'],
    ['agentMessage', 'assistant', 'Child task done.'],
  ])
}
