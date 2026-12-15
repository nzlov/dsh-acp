import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createDshAgent, installDshSessions, loadAcp, useDshHost } from '../fixtures/dsh-host.mjs'

const hostLocation = process.env.DSH_ACP_TEST_HOST
const model = { provider: 'acp-step', model: 'default' }
const native = { provider: 'native-step-fixture', model: 'fixture' }

test('DSH settles external tool steps once and retains the latest request pressure', {
  skip: (!hostLocation || process.platform === 'win32') && 'Requires DSH_ACP_TEST_HOST and an executable fixture',
  timeout: 45_000,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-acp-external-steps-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = directory
  let ctx
  t.after(async () => {
    await ctx?.fiber.dispose()
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(directory, { recursive: true, force: true })
  })
  const stock = useDshHost(hostLocation)
  const ACP = await loadAcp(hostLocation)
  const { Context } = await stock('cordis')
  const { LlmAdapter, createUserMessage } = await stock('dsh-llm')
  const command = join(directory, 'codex-acp')
  const log = join(directory, 'prompts.jsonl')
  const peer = new URL('../fixtures/codex-step-acp.mjs', import.meta.url)
  await writeFile(command, '#!' + process.execPath + '\nvoid import(' + JSON.stringify(peer.href) + ')\n', { mode: 0o700 })
  const boot = async () => {
    ctx = new Context()
    await installDshSessions(ctx, hostLocation, join(directory, 'sessions'))
    for (const name of ['dsh-system-prompt', 'dsh-llm', 'dsh-tools', 'dsh-tool-executor-native', 'dsh-agent',
      'dsh-agent-loop', 'dsh-token-meter']) {
      const module = await stock(name)
      await ctx.plugin(module.default ?? module).await()
    }
    await ctx.plugin(ACP, { agents: [{
      id: 'step', command, args: [], cwd: directory,
      env: { CODEX_PATH: '', CODEX_ROLLOUT_TRACE_ROOT: '', ACP_STEP_LOG: log },
    }] }).await()
    class NativeFixture extends LlmAdapter {
      async resolveModel(provider, id) {
        return { provider, id, name: id, context: { contextWindow: 10_000 } }
      }
      async *stream() {
        yield { type: 'usage', usage: { inputTokens: 25, outputTokens: 0 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    ctx.llm.registerAdapter([native.provider], new NativeFixture())
  }
  const create = async () => (await createDshAgent(ctx, { meta: { cwd: directory }, agentOptions: model })).agent
  const message = text => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
  const run = async (agent, text) => {
    agent.followup(message(text))
    await agent.whenIdle()
    const events = agent.session.snapshotEvents()
    const reason = events.findLast(event => event.type === 'turn/end')?.data.reason
    assert.equal(reason?.kind, 'completed', JSON.stringify(reason))
    return events
  }
  const snapshot = session => ctx.sessionProjections.snapshot(session, ['tokenUsage', 'contextPressure', 'acpContextUsage']).values
  const requests = events => events.filter(e => e.type === 'plugin:dsh-acp/request-usage').map(e => e.data)
  const receipts = events => events.filter(e => e.type === 'user/message' && e.data.source.kind === 'acp-tool-results')
  await boot()
  const agent = await create()
  const events = await run(agent, 'Run tools.')
  const measured = snapshot(agent.session)
  const steps = Array.from({ length: 16 }, (_, i) => i + 1)
  assert.deepEqual(events.filter(e => e.type === 'step/start').map(e => e.data.step), steps)
  assert.deepEqual(events.filter(e => e.type === 'step/end').map(e => e.data.step), steps)
  assert.deepEqual(requests(events).map(r => r.step), steps)
  assert.equal(new Set(requests(events).map(r => r.requestId)).size, steps.length)
  assert.equal(receipts(events).length, 15)
  assert.equal(receipts(events)[0].data.source.toolCallIds.length, 2)
  assert.equal(events.filter(e => e.type === 'tool/result').length, 0)
  assert.equal(events.filter(e => e.type === 'user/message' && e.data.source.kind === 'user').length, 1)
  assert.deepEqual(measured.tokenUsage, {
    uncachedInputTokens: 40_477, cacheReadTokens: 800_000, cacheWriteTokens: 0, outputTokens: 4_217,
  })
  assert.equal(measured.contextPressure.pressureTokens, 53_277)
  assert.equal(measured.contextPressure.contextWindow, 475_000)
  assert.deepEqual(measured.acpContextUsage, { pressureTokens: 53_594, contextWindow: 475_000 })
  const sessionId = agent.session.id
  await ctx.sessions.flush(agent.session)
  await ctx.fiber.dispose()
  await boot()
  const { agent: restored } = await ctx.agents.resume({ resumeSessionId: sessionId })
  assert.deepEqual(snapshot(restored.session), measured)
  await run(restored, 'Follow up.')
  const prompts = (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse)
  assert.equal(prompts.length, 2)
  assert.deepEqual(prompts[1], [{ type: 'text', text: 'Follow up.' }])
  for (const text of ['Missing evidence.', 'Mismatched total.']) {
    const other = await create()
    const fallback = await run(other, text)
    assert.equal(receipts(fallback).length, 0)
    assert.equal(fallback.filter(e => e.type === 'step/start').length, 1)
    assert.equal(requests(fallback).length, text === 'Missing evidence.' ? 16 : 1)
    assert.equal(snapshot(other.session).contextPressure.pressureTokens, text === 'Missing evidence.' ? 840_477 : 840_478)
  }

  const live = await create()
  try {
    live.followup(message('Wait for next request.'))
    const deadline = AbortSignal.timeout(8_000)
    while (!receipts(live.session.snapshotEvents()).length) await delay(25, undefined, { signal: deadline })
    const during = snapshot(live.session)
    assert.equal(during.contextPressure.pressureTokens, 52_480)
    assert.equal(during.contextPressure.contextWindow, 475_000)
    assert.equal(during.acpContextUsage.pressureTokens, 52_740)
    assert.equal(live.session.snapshotEvents().some(e => e.type === 'turn/end'), false)
  } finally {
    live.cancel({ kind: 'user' })
  }
  await live.whenIdle()
  const cancelled = live.session.snapshotEvents()
  assert.deepEqual(requests(cancelled).map(r => r.step), [1])
  assert.equal(cancelled.findLast(e => e.type === 'turn/end')?.data.reason.kind, 'aborted')
  assert.equal(live.inbox.nextStep.length, 0)

  const switched = await create()
  const stop = ctx.on('session/event', (session, event) => {
    if (session === switched.session && event.type === 'agent/inbox/spliced'
      && event.data.inserted.some(message => message.source.kind === 'acp-tool-results')) {
      queueMicrotask(() => switched.model.select(native))
    }
  })
  t.signal.addEventListener('abort', () => switched.cancel({ kind: 'user' }), { once: true })
  try {
    const afterSwitch = await run(switched, 'Wait for next request.')
    assert.deepEqual(requests(afterSwitch).map(r => r.step), [1])
    assert.equal(afterSwitch.filter(e => e.type === 'step/start').length, 1)
    assert.equal(receipts(afterSwitch).length, 0)
    assert.equal(switched.inbox.nextStep.length, 0)
  } finally {
    stop()
    if (switched.status === 'running') switched.cancel({ kind: 'user' })
  }
  await run(switched, 'Use native model.')
  assert.equal(snapshot(switched.session).contextPressure.pressureTokens, 25)
  assert.deepEqual(snapshot(switched.session).acpContextUsage, {})
})
