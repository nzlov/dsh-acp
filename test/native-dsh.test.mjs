import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import * as ACP from '../lib/index.js'

const hostLocation = process.env.DSH_ACP_TEST_HOST
const fixture = fileURLToPath(new URL('./mock-acp.mjs', import.meta.url))

test('stock DSH commits native tool events and preserves one session through ACP switches and restart', {
  skip: !hostLocation && 'Set DSH_ACP_TEST_HOST to the absolute path to the installed DSH package.json',
  timeout: 30_000,
}, async () => {
  const requireHost = createRequire(hostLocation)
  const stock = packageName => import(pathToFileURL(requireHost.resolve('@deepseek-ai/' + packageName)).href)
  const { Context } = await stock('cordis')
  const { createUserMessage, LlmAdapter } = await stock('dsh-llm')
  const { defineTool } = await stock('dsh-tools')
  const meter = await import('../lib/token-meter.js')
  const directory = await mkdtemp(join(tmpdir(), 'dsh-acp-integration-'))
  const sessionId = 'session-acp-integration-fixture'
  const lateSessionId = 'session-acp-late-context-fixture'
  const codex = { provider: 'acp-codex', model: 'codex-model', reasoningEffort: 'high' }
  const agy = { provider: 'acp-agy', model: 'agy-model' }
  const late = { provider: 'acp-late-usage', model: 'late-usage-model' }
  const unknown = { provider: 'acp-without-usage', model: 'without-usage-model' }
  const native = { provider: 'native-fixture', model: 'native-model' }
  const nativeWindow = 128_000
  const nativeUsage = { inputTokens: 8_000, cacheReadTokens: 2_000, outputTokens: 40 }
  let executions = 0
  let contextWhileUsingTool
  let context

  class NativeFixture extends LlmAdapter {
    async resolveModel(provider, model) {
      return { provider, id: model, name: model, context: { contextWindow: nativeWindow } }
    }

    async *stream() {
      yield { type: 'block-start', blockType: 'text', index: 0 }
      yield { type: 'text-delta', index: 0, text: 'Native fixture reply' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Native fixture reply' } }
      yield { type: 'usage', usage: nativeUsage }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }

  const boot = async () => {
    const ctx = new Context()
    context = ctx
    const install = async (name, config = {}) => {
      const module = await stock(name)
      await ctx.plugin(module.default ?? module, config).await()
    }
    await install('dsh-session')
    await install('dsh-session-projection')
    await install('dsh-session-persistence-jsonl', { root: join(directory, 'sessions'), compression: 'none' })
    await install('dsh-system-prompt', { personaPrefix: 'Fixture system prompt' })
    await install('dsh-llm')
    await install('dsh-tools')
    await install('dsh-tool-executor-native')
    await install('dsh-agent')
    await install('dsh-agent-loop')
    await ctx.plugin(meter, { hostPackage: hostLocation }).await()
    await install('dsh-compaction-basic')
    await install('dsh-user-approval')
    await install('dsh-storage')
    await install('dsh-storage-json', { root: join(directory, 'storages') })
    await install('dsh-storage-domain', { backend: 'json' })
    await install('dsh-typert-registry')
    ctx.provide('sessionController', {})
    ctx.on('approval/request', request => request.toolName === 'Fixture external permission' ? 'allowed-once' : 'rejected')
    await ctx.plugin({
      inject: ['tools', 'llm'],
      apply(scoped) {
        scoped.llm.registerAdapter([native.provider], new NativeFixture())
        scoped.tools.register(defineTool({
          name: 'fixture_echo',
          description: 'Echo the fixture value.',
          parameters: { value: { type: 'string', required: true } },
          output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
          execute({ value }) {
            executions++
            const session = ctx.agents.get(sessionId).session
            contextWhileUsingTool = ctx.sessionProjections.snapshot(session, ['contextPressure']).values.contextPressure
            return value
          },
        }))
      },
    }).await()
    await ctx.plugin(ACP, { agents: ['codex', 'agy', 'late-usage', 'without-usage'].map(id => ({
      id, command: process.execPath, args: [fixture, id, directory], cwd: directory,
    })) }).await()
    return ctx
  }

  const run = async (agent, text) => {
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
    await agent.whenIdle()
    const end = agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')
    assert.equal(end?.data.reason.kind, 'completed', JSON.stringify(end?.data.reason))
  }
  const assertContext = (ctx, session, contextWindow, used) => {
    const { contextPressure } = ctx.sessionProjections.snapshot(session, ['contextPressure']).values
    assert.equal(contextPressure.contextWindow, contextWindow)
    assert.equal(contextPressure.projectedTokens ?? contextPressure.pressureTokens, used)
  }
  try {
    const first = await boot()
    assert.deepEqual((await first.llm.listModels('acp-codex')).map(model => model.id), ['codex-model'])
    assert.equal((await first.llm.resolveModelInfo(codex.provider, codex.model)).context?.contextWindow, 500_000)
    assert.equal((await first.llm.resolveModelInfo(agy.provider, 'agy-initial-model')).context?.contextWindow, 350_000)
    assert.equal((await first.llm.resolveModelInfo(agy.provider, agy.model)).context?.contextWindow, 200_000)
    assert.equal((await first.llm.resolveModelInfo(agy.provider, 'agy-reset-on-resume-model')).context, undefined)
    assert.equal((await first.llm.resolveModelInfo(unknown.provider, unknown.model)).context, undefined)
    const handle = await first.agents.create({ sessionId, meta: { cwd: directory }, agentOptions: codex })
    const signal = new AbortController().signal
    const options = first.get('acpOptions')
    const initial = await options.list(handle.agent, signal)
    assert.deepEqual(initial.options.map(option => [option.id, option.currentValue]), [
      ['fast-mode', false], ['collaboration_mode', 'default'],
    ])
    const route = { provider: codex.provider, model: codex.model }
    await assert.rejects(options.select(handle.agent, { ...route, id: 'fast-mode', value: 'invalid' }, signal),
      error => error.code === 'dsh-acp/option-unavailable')
    await options.select(handle.agent, { ...route, id: 'fast-mode', value: true }, signal)
    await options.select(handle.agent, { ...route, id: 'collaboration_mode', value: 'plan' }, signal)
    await run(handle.agent, 'start with Codex')
    assertContext(first, handle.agent.session, 500_000, 157_000)
    await run(handle.agent, 'use the native tool')
    assert.equal(handle.agent.session.requestContext()?.contextWindow, 500_000)
    assert.equal(contextWhileUsingTool.contextWindow, 500_000)
    assert.equal(contextWhileUsingTool.pressureTokens, 157_000)
    assertContext(first, handle.agent.session, 500_000, 157_000)
    handle.agent.model.select(agy)
    assert.deepEqual((await options.list(handle.agent, signal)).options, [])
    await assert.rejects(options.select(handle.agent, { ...route, id: 'fast-mode', value: false }, signal),
      error => error.code === 'dsh-acp/option-unavailable')
    await run(handle.agent, 'switch to Antigravity')
    assert.equal(handle.agent.session.requestContext()?.contextWindow, 250_000)
    assertContext(first, handle.agent.session, 250_000, 92_000)
    assert.equal((await first.llm.resolveModelInfo(agy.provider, agy.model)).context?.contextWindow, 250_000)
    assert.equal((await first.llm.resolveModelInfo(agy.provider, 'agy-initial-model')).context?.contextWindow, 350_000)
    handle.agent.model.select(codex)
    await run(handle.agent, 'return to Codex')
    assertContext(first, handle.agent.session, 500_000, 157_000)
    assert.equal(executions, 1)
    const events = handle.agent.session.snapshotEvents()
    assert.equal(events.filter(event => event.type === 'tool/call').length, 1)
    assert.equal(events.filter(event => event.type === 'approval/asked').length, 1)
    assert.equal(events.find(event => event.type === 'approval/decided')?.data.outcome, 'allowed-once')
    assert.equal(events.filter(event => event.type === 'tool/result').length, 1)
    const outcomes = events.filter(event => event.type === 'assistant/message' && event.data.usage)
    assert.deepEqual(outcomes.map(event => event.data.message.source.provider), ['acp-codex', 'acp-codex', 'acp-agy', 'acp-codex'])
    assert.ok(outcomes.every(event => event.data.usage.inputTokens === 20 && event.data.usage.cacheReadTokens === 100))
    assert.ok(outcomes.every(event => event.data.message.source.replayState.response.updates
      .some(update => update.sessionUpdate === 'tool_call' && update.toolCallId === 'external-call')))

    assert.equal((await first.llm.resolveModelInfo(late.provider, late.model)).context, undefined)
    const lateHandle = await first.agents.create({ sessionId: lateSessionId, meta: { cwd: directory }, agentOptions: late })
    await run(lateHandle.agent, 'first context report during prompt')
    const lateSession = lateHandle.agent.session
    assert.equal(lateSession.requestContext()?.contextWindow, 160_000)
    assert.equal((await first.llm.resolveModelInfo(late.provider, late.model)).context?.contextWindow, 160_000)
    assertContext(first, lateSession, 160_000, 40_000)
    assert.deepEqual(first.sessionProjections.snapshot(lateSession, ['tokenUsage']).values, {
      tokenUsage: { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    })
    await first.sessions.flush(lateSession)
    await lateHandle.dispose()

    const unknownHandle = await first.agents.create({ meta: { cwd: directory }, agentOptions: unknown })
    await run(unknownHandle.agent, 'backend only reports billed tokens')
    assertContext(first, unknownHandle.agent.session, undefined, undefined)
    assert.deepEqual(first.sessionProjections.snapshot(unknownHandle.agent.session, ['tokenUsage']).values, {
      tokenUsage: { uncachedInputTokens: 20, outputTokens: 40, cacheReadTokens: 100, cacheWriteTokens: 0 },
    })
    await unknownHandle.dispose()

    await first.sessions.flush(handle.agent.session)
    await handle.dispose()
    await first.fiber.dispose()
    context = undefined

    const restarted = await boot()
    const restoredLate = await restarted.agents.resume({ resumeSessionId: lateSessionId })
    const restoredLateSession = restoredLate.agent.session
    assert.equal(restoredLateSession.requestContext()?.contextWindow, 160_000)
    assertContext(restarted, restoredLateSession, 160_000, 40_000)
    restoredLate.agent.model.select(native)
    await run(restoredLate.agent, 'switch to a native provider')
    const { contextPressure } = restarted.sessionProjections.snapshot(restoredLateSession, ['contextPressure']).values
    assert.equal(contextPressure.contextWindow, nativeWindow)
    assert.equal(contextPressure.pressureTokens, nativeUsage.inputTokens + nativeUsage.cacheReadTokens)
    await restoredLate.dispose()
    const restored = await restarted.agents.resume({ resumeSessionId: sessionId })
    assert.equal(restored.agent.session.id, sessionId)
    assert.equal(restored.agent.session.snapshotEvents().filter(event => event.type === 'tool/result').length, 1)
    const restoredOptions = await restarted.get('acpOptions').list(restored.agent, signal)
    assert.deepEqual(restoredOptions.options.map(option => option.currentValue), [true, 'plan'])
    await run(restored.agent, 'continue after restart')
    assertContext(restarted, restored.agent.session, 500_000, 157_000)
    const wire = (await readFile(join(directory, 'requests.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse)
    const prompts = wire.filter(event => event.method === 'session/prompt' && ['codex', 'agy'].includes(event.backend))
    assert.equal(prompts.length, 5)
    assert.equal(prompts[0].sessionId, prompts[1].sessionId)
    assert.notEqual(prompts[0].sessionId, prompts[3].sessionId)
    assert.equal(prompts[3].sessionId, prompts[4].sessionId)
    assert.equal(prompts[0].effort, 'high')
    assert.ok(prompts.filter(prompt => prompt.backend === 'codex')
      .every(prompt => prompt.fast === true && prompt.collaborationMode === 'plan'))
    assert.equal(prompts[2].fast, undefined)
    assert.match(prompts[2].promptText[0], /committed native result/)
    assert.doesNotMatch(prompts[1].promptText.join(' '), /start with Codex/)
    assert.equal(executions, 1)

    restored.agent.followup(createUserMessage({
      source: { kind: 'user' }, content: [{ type: 'text', text: 'cancel me' }],
    }))
    for (let attempt = 0; attempt < 150; attempt++) {
      const requests = await readFile(join(directory, 'requests.jsonl'), 'utf8')
      if (requests.includes('"cancel me"')) break
      await delay(20)
    }
    restored.agent.cancel({ kind: 'user' })
    await restored.agent.whenIdle()
    const cancellation = restored.agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')
    assert.equal(cancellation.data.reason.kind, 'aborted')
    await run(restored.agent, 'recover after cancellation')
    const afterCancel = (await readFile(join(directory, 'requests.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse)
    const prompt = afterCancel.filter(event => event.method === 'session/prompt').at(-1)
    assert.ok(afterCancel.some(event => event.method === 'session/cancel'))
    assert.notEqual(prompt.sessionId, prompts[4].sessionId)
    await restored.dispose()
  } finally {
    if (context) await context.fiber.dispose()
    await rm(directory, { force: true, recursive: true })
  }
})
