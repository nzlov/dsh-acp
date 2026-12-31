import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { createDshAgent, installDshSessions, loadAcp, useDshHost } from '../fixtures/dsh-host.mjs'

const hostLocation = process.env.DSH_ACP_TEST_HOST
const fixture = fileURLToPath(new URL('../fixtures/mock-acp.mjs', import.meta.url))
const hostTestOptions = {
  skip: !hostLocation && 'Set DSH_ACP_TEST_HOST to the absolute path to the installed DSH package.json',
  timeout: 30_000,
}

test('stock DSH dispatches quota requests only to the selected ACP provider', hostTestOptions, async t => {
  const stock = useDshHost(hostLocation)
  const ACP = await loadAcp(hostLocation)
  const { quotaSelectionChanged } = await import('../../lib/dsh/options-remote.js')
  const { Context } = await stock('cordis')
  const { createUserMessage } = await stock('dsh-llm')
  const directory = await mkdtemp(join(tmpdir(), 'dsh-acp-quota-integration-'))
  const readsPath = join(directory, 'quota-reads.jsonl')
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    await rm(directory, { force: true, recursive: true })
  })

  const install = async name => {
    const plugin = await stock(name)
    await ctx.plugin(plugin.default ?? plugin).await()
  }
  await installDshSessions(ctx, hostLocation, join(directory, 'sessions'))
  for (const name of [
    'dsh-system-prompt', 'dsh-llm',
    'dsh-tools', 'dsh-tool-executor-native', 'dsh-agent', 'dsh-agent-loop', 'dsh-typert-registry',
  ]) await install(name)
  ctx.provide('sessionController', {})
  ctx.provide('remoteAccess', {})
  await install('dsh-api-gateway')
  ctx.typert.lookups.configure('agent', id => ctx.agents.get(id))

  const agy = { provider: 'acp-agy', model: 'agy-model' }
  const secondary = { provider: 'acp-agy-secondary', model: 'agy-model' }
  const codex = { provider: 'acp-codex', model: 'codex-model' }
  const agents = [{ id: 'codex', command: process.execPath, args: [fixture, 'codex', directory] }]
  for (const [id, percent] of [['agy', 71], ['agy-secondary', 43]]) {
    const binDir = join(directory, id)
    await mkdir(binDir)
    const command = join(binDir, 'agy')
    const payload = { status: 'SUCCESS', command: { data: { groups: [{
      name: id, buckets: [{ id: '5h', name: 'Five-hour limit', window: '5h', remaining_fraction: percent / 100 }],
    }] } } }
    await writeFile(command, [
      '#!/usr/bin/env node',
      "import { appendFileSync } from 'node:fs'",
      "if (process.argv.slice(2).join(' ') === '--print /usage --output-format json') {",
      `  appendFileSync(${JSON.stringify(readsPath)}, ${JSON.stringify(id + '\n')})`,
      `  process.stdout.write(${JSON.stringify(JSON.stringify(payload))})`,
      "} else if (process.argv[2] === 'acp') {",
      `  process.argv.splice(2, Infinity, 'agy', ${JSON.stringify(directory)})`,
      `  await import(${JSON.stringify(fixture)})`,
      '} else { process.exitCode = 1 }',
      '',
    ].join('\n'), { mode: 0o755 })
    agents.push({ id, command, args: ['acp'], cwd: directory })
  }
  await ctx.plugin(ACP, { agents }).await()

  const { agent: unbound } = await createDshAgent(ctx, { meta: { cwd: directory } })
  const peer = { id: 'quota-test', ctx, principal: { kind: 'owner' }, signal: new AbortController().signal }
  const readQuota = (agent, args) => ctx.typertGateway.invoke({
    namespace: 'acpQuota', method: 'get', args: { agentId: agent.id, refresh: false, ...args }, peer,
  })
  const stale = { code: quotaSelectionChanged }
  assert.equal(unbound.model.current(), undefined)
  await assert.rejects(readQuota(unbound, { provider: agy.provider }), stale)

  const { default: AgentDefaultModel } = await stock('dsh-agent-default-model')
  await ctx.plugin(AgentDefaultModel, agy).await()
  const defaults = ctx.get('agentDefaultModel')
  const { agent } = await createDshAgent(ctx, {
    meta: { cwd: directory },
    // Web-created blank Agents get these live defaults through their Agent options.
    agentOptions: {
      get provider() { return defaults.currentSelection().provider },
      get model() { return defaults.currentSelection().model },
    },
  })
  const get = (args = {}) => readQuota(agent, args)
  const assertQuota = async (selection, percent) => {
    const quota = await get({ provider: selection.provider })
    assert.equal(quota?.provider, selection.provider)
    assert.equal(quota.groups[0].buckets[0].remainingPercent, percent)
    return quota
  }

  assert.deepEqual(agent.model.current(), agy)
  assert.equal(ctx.sessionProjections.snapshot(agent.session, ['modelSelection']).values.modelSelection.next, null)
  for (const provider of ['', '    ', 42, null]) {
    await assert.rejects(get({ provider }), { code: 'gateway/input-invalid' })
  }
  await assert.rejects(get({ provider: secondary.provider, refresh: true }), stale)
  const initial = await assertQuota(agy, 71)
  assert.deepEqual(await get(), initial)
  assert.deepEqual(await readQuota(unbound, { provider: agy.provider }), initial)
  await assert.rejects(readQuota(unbound, { provider: secondary.provider }), stale)

  agent.model.select(secondary)
  const other = await assertQuota(secondary, 43)
  agent.model.select(codex)
  assert.equal(await get({ provider: codex.provider }), null)
  await assert.rejects(get({ provider: agy.provider }), stale)
  assert.equal(await get(), null)

  agent.model.select(agy)
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Use AGY quota fixture' }] }))
  await agent.whenIdle()
  const end = agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')
  assert.equal(end?.data.reason.kind, 'completed')
  const updated = await assertQuota(agy, 71)
  assert.notEqual(updated.fetchedAt, initial.fetchedAt)

  agent.model.select(secondary)
  const rejectStep = agent.ctx.on('agent/pre-step', () => ({ kind: 'reject' }))
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Block before reaching ACP' }] }))
  await agent.whenIdle()
  rejectStep()
  const blocked = agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')
  assert.equal(blocked?.data.reason.kind, 'blocked')
  agent.model.select(agy)
  assert.deepEqual(await assertQuota(agy, 71), updated)

  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'cancel me' }] }))
  await t.waitFor(async () => {
    const requests = await readFile(join(directory, 'requests.jsonl'), 'utf8')
    assert.match(requests, /"cancel me"/)
  }, { timeout: 5_000 })
  agent.model.select(secondary)
  agent.cancel({ kind: 'user' })
  await agent.whenIdle()
  const interrupted = agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')
  assert.equal(interrupted?.data.reason.kind, 'aborted')
  assert.deepEqual(await assertQuota(secondary, 43), other)
  agent.model.select(agy)
  assert.notEqual((await assertQuota(agy, 71)).fetchedAt, updated.fetchedAt)

  agent.model.select({ provider: 'native-fixture', model: 'native-model' })
  assert.equal(await get(), null)
  await assert.rejects(get({ provider: secondary.provider }), stale)
  assert.deepEqual((await readFile(readsPath, 'utf8')).trim().split('\n'), ['agy', 'agy-secondary', 'agy', 'agy'])
})

test('stock DSH commits native tool events and preserves one session through ACP switches and restart', hostTestOptions, async t => {
  const stock = useDshHost(hostLocation)
  const ACP = await loadAcp(hostLocation)
  const { Context, symbols } = await stock('cordis')
  const { createUserMessage, LlmAdapter } = await stock('dsh-llm')
  const { defineTool } = await stock('dsh-tools')
  const directory = await mkdtemp(join(tmpdir(), 'dsh-acp-integration-'))
  const sessionId = 'session-acp-integration-fixture'
  const lateSessionId = 'session-acp-late-context-fixture'
  const codex = { provider: 'acp-codex', model: 'codex-model', reasoningEffort: 'high' }
  const agy = { provider: 'acp-agy', model: 'agy-model' }
  const late = { provider: 'acp-late-usage', model: 'late-usage-model' }
  const unknown = { provider: 'acp-without-usage', model: 'without-usage-model' }
  const loadOnly = { provider: 'acp-load-only', model: 'default' }
  const native = { provider: 'native-fixture', model: 'native-model' }
  const nativeWindow = 128_000
  const nativeUsage = { inputTokens: 8_000, cacheReadTokens: 2_000, outputTokens: 40 }
  const liveToolRelease = Promise.withResolvers()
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
    await installDshSessions(ctx, hostLocation, join(directory, 'sessions'))
    await install('dsh-system-prompt', { personaPrefix: 'Fixture system prompt' })
    await install('dsh-llm')
    await install('dsh-tools')
    await install('dsh-tool-executor-native')
    await install('dsh-agent')
    await install('dsh-agent-loop')
    await install('dsh-token-meter')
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
          async execute({ value }) {
            if (value === 'hold for live usage') {
              await writeFile(join(directory, 'live-usage-tool-started'), '')
              await liveToolRelease.promise
              return value
            }
            executions++
            const session = ctx.agents.get(sessionId).session
            contextWhileUsingTool = ctx.sessionProjections.snapshot(session, ['acpContextUsage']).values.acpContextUsage
            return value
          },
        }))
      },
    }).await()
    const { sessions, tokenMeter } = ctx
    await ctx.plugin(ACP, { agents: ['codex', 'agy', 'late-usage', 'without-usage', 'load-only'].map(id => ({
      id, command: process.execPath, args: [fixture, id, directory], cwd: directory,
    })) }).await()
    assert.equal(ctx.sessions[symbols.original], sessions[symbols.original])
    assert.equal(ctx.tokenMeter[symbols.original], tokenMeter[symbols.original])
    return ctx
  }

  const followup = (agent, input, source = { kind: 'user' }) => {
    const message = typeof input === 'string' ? createUserMessage({ source, content: [{ type: 'text', text: input }] }) : input
    agent.followup(message)
  }
  const assertCompleted = agent => {
    const end = agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')
    assert.equal(end?.data.reason.kind, 'completed', JSON.stringify(end?.data.reason))
  }
  const run = async (agent, input, source) => {
    followup(agent, input, source)
    await agent.whenIdle()
    assertCompleted(agent)
  }
  const readRequests = async () => (await readFile(join(directory, 'requests.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse)
  const assertContext = (ctx, session, contextWindow, used) => {
    const { acpContextUsage } = ctx.sessionProjections.snapshot(session, ['acpContextUsage']).values
    assert.equal(acpContextUsage.contextWindow, contextWindow)
    assert.equal(acpContextUsage.pressureTokens, used)
  }
  const reportedCost = (ctx, session) =>
    ctx.sessionProjections.snapshot(session, ['acpReportedCost']).values.acpReportedCost
  try {
    const first = await boot()
    assert.deepEqual((await first.llm.listModels('acp-codex')).map(model => model.id), ['codex-model'])
    assert.equal((await first.llm.resolveModelInfo(codex.provider, codex.model)).context?.contextWindow, 500_000)
    assert.equal((await first.llm.resolveModelInfo(agy.provider, 'agy-initial-model')).context?.contextWindow, 350_000)
    assert.equal((await first.llm.resolveModelInfo(agy.provider, agy.model)).context?.contextWindow, 200_000)
    assert.equal((await first.llm.resolveModelInfo(agy.provider, 'agy-reset-on-resume-model')).context, undefined)
    assert.equal((await first.llm.resolveModelInfo(unknown.provider, unknown.model)).context, undefined)
    const handle = await createDshAgent(first, { sessionId, meta: { cwd: directory }, agentOptions: codex })
    const signal = new AbortController().signal
    const options = first.get('acpOptions')
    const initial = await options.list(handle.agent, signal)
    assert.deepEqual(initial.options.map(option => [option.id, option.currentValue]), [
      ['fast-mode', false], ['collaboration_mode', 'default'], ['mode', 'ask'],
    ])
    const route = { provider: codex.provider, model: codex.model }
    await assert.rejects(options.select(handle.agent, { ...route, id: 'fast-mode', value: 'invalid' }, signal),
      error => error.code === 'dsh-acp/option-unavailable')
    await options.select(handle.agent, { ...route, id: 'fast-mode', value: true }, signal)
    await options.select(handle.agent, { ...route, id: 'collaboration_mode', value: 'plan' }, signal)
    const priorInput = 'Keep the release review pending. Do not deploy the fixture.'
    await run(handle.agent, priorInput)
    assertContext(first, handle.agent.session, 500_000, 157_000)
    await run(handle.agent, 'use the native tool')
    assert.equal(handle.agent.session.requestContext()?.contextWindow, 500_000)
    assert.equal(contextWhileUsingTool.contextWindow, 500_000)
    assert.equal(contextWhileUsingTool.pressureTokens, 157_000)
    assertContext(first, handle.agent.session, 500_000, 157_000)
    handle.agent.model.select(agy)
    assertContext(first, handle.agent.session, undefined, undefined)
    assert.deepEqual((await options.list(handle.agent, signal)).options, [])
    await assert.rejects(options.select(handle.agent, { ...route, id: 'fast-mode', value: false }, signal),
      error => error.code === 'dsh-acp/option-unavailable')
    const scheduledInput = 'run the scheduled task on Antigravity'
    const injectedSchedule = 'schedule metadata injected alongside the task'
    const beforeSchedule = handle.agent.session.seq
    handle.agent.inject(createUserMessage({
      source: { kind: 'schedule' }, content: [{ type: 'text', text: injectedSchedule }],
    }))
    await run(handle.agent, scheduledInput, { kind: 'schedule' })
    const scheduledEvents = handle.agent.session.snapshotEvents(beforeSchedule)
    assert.equal(scheduledEvents.filter(event => event.type === 'step/start').length, 1)
    assert.deepEqual(scheduledEvents
      .filter(event => event.type === 'user/message' && event.data.source.kind === 'schedule')
      .map(event => event.data.content[0].text), [injectedSchedule, scheduledInput])
    assert.equal(handle.agent.session.requestContext()?.contextWindow, 250_000)
    assertContext(first, handle.agent.session, 250_000, 92_000)
    assert.equal((await first.llm.resolveModelInfo(agy.provider, agy.model)).context?.contextWindow, 250_000)
    assert.equal((await first.llm.resolveModelInfo(agy.provider, 'agy-initial-model')).context?.contextWindow, 350_000)
    await first.llm.resolveCallConfig(route)
    handle.agent.model.select(route)
    await Promise.resolve()
    assert.deepEqual(handle.agent.model.current(), codex)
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
    assert.ok(outcomes.every(event => event.data.message.source.replayState.response.activitiesRecorded))
    const externalActivities = events.filter(event => event.type === 'plugin:dsh-acp/tool-activity'
      && event.data.activity.id === 'external-call')
    assert.equal(externalActivities.length, outcomes.length)
    assert.ok(externalActivities.every(event => event.data.activity.status === 'completed'))

    assert.equal((await first.llm.resolveModelInfo(late.provider, late.model)).context, undefined)
    const lateHandle = await createDshAgent(first, { sessionId: lateSessionId, meta: { cwd: directory }, agentOptions: late })
    const lateAgent = lateHandle.agent
    const lateSession = lateAgent.session
    const finalCost = { amount: 0.045, currency: 'USD' }
    const liveContextUpdates = []
    const liveCostUpdates = []
    const liveUsage = Promise.withResolvers()
    const deadline = new AbortController()
    const stopObserving = first.sessionProjections.onChanged((session, key, value) => {
      if (session !== lateSession) return
      if (key === 'acpContextUsage' && value.pressureTokens !== undefined) liveContextUpdates.push(value.pressureTokens)
      if (key === 'acpReportedCost' && value.cost) liveCostUpdates.push(value.cost)
      if (liveContextUpdates.at(-1) === 40_000 && liveCostUpdates.at(-1)?.amount === finalCost.amount) liveUsage.resolve()
    })
    try {
      followup(lateAgent, 'report live usage during a native tool')
      const result = await Promise.race([
        liveUsage.promise.then(() => 'reported'),
        lateAgent.whenIdle().then(() => 'turn ended'),
        delay(5_000, 'timed out', { signal: deadline.signal }),
      ])
      assert.equal(result, 'reported', JSON.stringify({ liveContextUpdates, liveCostUpdates }))
      assert.equal(lateAgent.status, 'running')
      const liveEvents = lateSession.snapshotEvents()
      assert.ok(liveEvents.some(event => event.type === 'tool/call'))
      assert.ok(!liveEvents.some(event => event.type === 'tool/result' || event.type === 'turn/end'))
      assert.deepEqual(liveContextUpdates, [28_000, 40_000])
      assert.deepEqual(liveCostUpdates, [{ amount: 0.03, currency: 'USD' }, finalCost])
      assertContext(first, lateSession, 160_000, 40_000)
      assert.deepEqual(reportedCost(first, lateSession), { cost: finalCost })
    } finally {
      deadline.abort()
      stopObserving()
      liveToolRelease.resolve()
      await lateAgent.whenIdle()
    }
    assertCompleted(lateAgent)
    assert.ok(lateSession.snapshotEvents().some(event => event.type === 'tool/result'))
    assert.equal(lateSession.requestContext()?.contextWindow, 160_000)
    assert.equal((await first.llm.resolveModelInfo(late.provider, late.model)).context?.contextWindow, 160_000)
    assertContext(first, lateSession, 160_000, 40_000)
    assert.deepEqual(reportedCost(first, lateSession), { cost: finalCost })
    assert.deepEqual(first.sessionProjections.snapshot(lateSession, ['tokenUsage']).values, {
      tokenUsage: { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    })
    await first.sessions.flush(lateSession)
    await lateHandle.dispose()

    const unknownHandle = await createDshAgent(first, { meta: { cwd: directory }, agentOptions: unknown })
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
    assert.deepEqual(reportedCost(restarted, restoredLateSession), { cost: finalCost })
    restoredLate.agent.model.select(native)
    assertContext(restarted, restoredLateSession, undefined, undefined)
    assert.equal(reportedCost(restarted, restoredLateSession).cost, undefined)
    await run(restoredLate.agent, 'switch to a native provider')
    const { contextPressure } = restarted.sessionProjections.snapshot(restoredLateSession, ['contextPressure']).values
    assert.equal(contextPressure.contextWindow, nativeWindow)
    assert.equal(contextPressure.pressureTokens, nativeUsage.inputTokens + nativeUsage.cacheReadTokens)
    assertContext(restarted, restoredLateSession, undefined, undefined)
    assert.deepEqual(reportedCost(restarted, restoredLateSession), {})
    await restoredLate.dispose()
    const restored = await restarted.agents.resume({ resumeSessionId: sessionId })
    assert.equal(restored.agent.session.id, sessionId)
    assert.equal(restored.agent.session.snapshotEvents().filter(event => event.type === 'tool/result').length, 1)
    const restoredOptions = await restarted.get('acpOptions').list(restored.agent, signal)
    assert.deepEqual(restoredOptions.options.map(option => option.currentValue), [true, 'plan', 'ask'])
    await run(restored.agent, 'continue after restart')
    assertContext(restarted, restored.agent.session, 500_000, 157_000)
    const wire = await readRequests()
    const prompts = wire.filter(event => event.method === 'session/prompt' && ['codex', 'agy'].includes(event.backend))
    assert.equal(prompts.length, 5)
    assert.equal(prompts[0].sessionId, prompts[1].sessionId)
    assert.notEqual(prompts[0].sessionId, prompts[3].sessionId)
    assert.equal(prompts[3].sessionId, prompts[4].sessionId)
    assert.equal(prompts[0].effort, 'high')
    assert.ok(prompts.filter(prompt => prompt.backend === 'codex')
      .every(prompt => prompt.fast === true && prompt.collaborationMode === 'plan'))
    assert.equal(prompts[2].fast, undefined)
    assert.match(prompts[0].promptText[0], /Fixture system prompt/)
    assert.deepEqual(prompts[1].promptText, ['use the native tool'])
    assert.ok(!wire.some(event => event.method === 'session/resume' && event.sessionId === prompts[1].sessionId))
    assert.equal(prompts[2].promptText.at(-1), scheduledInput)
    const handoff = prompts[2].promptText.slice(0, -1).join('\n')
    assert.match(handoff, /^DSH 会话交接/m)
    assert.ok(handoff.includes(priorInput))
    assert.ok(handoff.includes('The native inspection completed.'))
    assert.doesNotMatch(handoff, /committed native result|codex thought/)
    assert.ok(!prompts[2].promptText.join('\n').includes(injectedSchedule))
    assert.ok(!prompts[3].promptText.join('\n').includes(scheduledInput))
    assert.deepEqual(prompts[4].promptText, ['continue after restart'])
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
    assert.deepEqual(cancellation.data.reason, { kind: 'aborted', reason: { kind: 'user' } })
    assertContext(restarted, restored.agent.session, 500_000, 157_000)
    const beforeContinuation = await readRequests()
    const originalThread = prompts[4].sessionId
    assert.ok(beforeContinuation.some(event => event.method === 'session/cancel' && event.sessionId === originalThread))
    await run(restored.agent, 'recover after cancellation')
    const continuation = (await readRequests()).slice(beforeContinuation.length)
    assert.deepEqual(continuation.map(event => [event.method, event.sessionId, event.promptText]), [
      ['session/resume', originalThread, undefined],
      ['session/prompt', originalThread, ['recover after cancellation']],
    ])
    const prompt = continuation.at(-1)

    const parentEvents = restored.agent.session.snapshotEvents()
    const forkSeq = parentEvents.findLast(event => event.type === 'turn/end').seq
    const inheritedEventCount = forkSeq + 1
    const forkMeta = { cwd: directory, parentSession: sessionId, isSeeded: true, origin: 'subagent', delegationDepth: 1 }
    const child = typeof restarted.agents.createFromData === 'function'
      ? await restarted.agents.createFromData(
        await restored.agent.session.readonlyView().fork('session-acp-fork-fixture', {
          at: forkSeq,
          meta: forkMeta,
        }),
        { agentOptions: codex },
      )
      : await createDshAgent(restarted, {
        sessionId: 'session-acp-fork-fixture',
        meta: forkMeta,
        seed: parentEvents.slice(0, inheritedEventCount),
        inheritedEventCount,
        agentOptions: codex,
      })
    // DSH enqueues the initial delegation with the same source as direct user input.
    const delegation = 'perform the initial delegated task in the forked child'
    await run(child.agent, delegation)
    const childPrompt = (await readRequests()).findLast(event => event.method === 'session/prompt')
    assert.notEqual(childPrompt.sessionId, prompt.sessionId)
    const inheritedHandoff = childPrompt.promptText.find(block => block.startsWith('DSH 会话交接'))
    assert.ok(inheritedHandoff)
    assert.ok(inheritedHandoff.includes(priorInput))
    assert.ok(inheritedHandoff.includes('Inspection finished. The release review is pending.'))
    assert.doesNotMatch(childPrompt.promptText.join('\n'), /committed native result|codex thought/)
    assert.equal(childPrompt.promptText.at(-1), delegation)

    const childUserInput = 'continue in the forked child'
    await run(child.agent, childUserInput)
    child.agent.model.select(agy)
    const childSwitchInput = 'continue after switching the forked child to Antigravity'
    await run(child.agent, childSwitchInput)
    const rebuiltChildPrompt = (await readRequests()).findLast(event => event.method === 'session/prompt')
    assert.equal(rebuiltChildPrompt.backend, 'agy')
    assert.notEqual(rebuiltChildPrompt.sessionId, childPrompt.sessionId)
    const childHandoff = rebuiltChildPrompt.promptText.slice(0, -1).join('\n')
    assert.match(childHandoff, /^DSH 会话交接/m)
    assert.ok(childHandoff.includes(childUserInput))
    assert.doesNotMatch(childHandoff, /committed native result|codex thought/)
    assert.ok(!childHandoff.includes(delegation))
    assert.equal(rebuiltChildPrompt.promptText.at(-1), childSwitchInput)
    await child.dispose()
    await restored.dispose()

    const loadHandle = await createDshAgent(restarted, {
      sessionId: 'session-acp-load-only-fixture', meta: { cwd: directory }, agentOptions: loadOnly,
    })
    const repeatedInput = 'Verify the open review item.'
    const original = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: repeatedInput }] })
    const resend = createUserMessage({ source: original.source, content: original.content })
    await run(loadHandle.agent, original)
    await run(loadHandle.agent, resend)
    // DSH accepts a repeated ID after the first delivery leaves its inbox.
    const nextInput = createUserMessage({ source: original.source, content: [{ type: 'text', text: 'Check the review deadline.' }] })
    loadHandle.agent.inject(resend)
    await run(loadHandle.agent, nextInput)
    const repeatedMessages = loadHandle.agent.session.snapshotEvents()
      .filter(event => event.type === 'user/message' && event.data.source.kind === 'user')
      .map(event => event.data.id)
    assert.deepEqual(repeatedMessages, [original.id, resend.id, resend.id, nextInput.id])
    const loadWire = (await readRequests()).filter(event => event.backend === 'load-only')
    assert.deepEqual(loadWire.map(event => event.method), ['session/prompt', 'session/prompt', 'session/prompt'])
    assert.equal(new Set(loadWire.map(event => [event.sessionId, event.pid].join(':'))).size, 1)
    assert.match(loadWire[0].promptText[0], /Fixture system prompt/)
    assert.doesNotMatch(loadWire[0].promptText.join('\n'), /^DSH 会话交接/m)
    assert.equal(loadWire[0].promptText.at(-1), repeatedInput)
    assert.deepEqual(loadWire[1].promptText, [repeatedInput])
    assert.deepEqual(loadWire.at(-1).promptText, [nextInput.content[0].text])

    loadHandle.agent.model.select(agy)
    await t.waitFor(() => assert.throws(() => process.kill(loadWire[0].pid, 0), { code: 'ESRCH' }))
    const switchInput = 'Continue the review on Antigravity.'
    await run(loadHandle.agent, switchInput)
    const switched = (await readRequests()).findLast(event => event.method === 'session/prompt')
    assert.equal(switched.backend, 'agy')
    assert.notEqual(switched.sessionId, loadWire[0].sessionId)
    assert.equal(switched.promptText.at(-1), switchInput)
    assert.equal(switched.promptText.slice(0, -1).join('\n').split(repeatedInput).length - 1, 2)
    await loadHandle.dispose()
  } finally {
    if (context) await context.fiber.dispose()
    await rm(directory, { force: true, recursive: true })
  }
})

test('stock DSH records ACP tool activity and bridges native calls with legacy configuration', hostTestOptions, async t => {
  const stock = useDshHost(hostLocation)
  const ACP = await loadAcp(hostLocation)
  const { Context } = await stock('cordis')
  const { createUserMessage } = await stock('dsh-llm')
  const { defineTool } = await stock('dsh-tools')
  const directory = await mkdtemp(join(tmpdir(), 'dsh-acp-tool-activity-'))
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    await rm(directory, { force: true, recursive: true })
  })
  const install = async (name, config = {}) => {
    const plugin = await stock(name)
    await ctx.plugin(plugin.default ?? plugin, config).await()
  }
  await installDshSessions(ctx, hostLocation, join(directory, 'sessions'))
  for (const name of [
    'dsh-system-prompt', 'dsh-llm',
    'dsh-tools', 'dsh-tool-executor-native', 'dsh-agent', 'dsh-agent-loop', 'dsh-session-stats',
  ]) await install(name)

  const cases = [
    { id: 'codex', backend: 'codex', bridge: true },
    { id: 'codex-unbridged', backend: 'codex', bridge: false },
    { id: 'agy', backend: 'agy', bridge: true },
    { id: 'agy-unbridged', backend: 'agy', bridge: false },
    { id: 'agy-legacy', backend: 'agy', bridge: true, legacy: { tools: false } },
  ]
  const executions = []
  let releaseEcho
  const nativeTools = [defineTool({
    name: 'fixture_echo',
    description: 'Echo the fixture value after the live log is observed.',
    parameters: { value: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute({ value }) {
      executions.push(value)
      await releaseEcho.promise
      return value
    },
  })]
  for (const [name, args] of [['bash', ['command']], ['edit', ['path', 'oldText', 'newText']]]) {
    nativeTools.push(defineTool({
      name,
      description: 'Detect ACP tool activity incorrectly routed to a DSH tool.',
      parameters: Object.fromEntries(args.map(arg => [arg, { type: 'string', required: true }])),
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute() {
        executions.push(name)
        return name
      },
    }))
  }
  await ctx.plugin(ACP, { agents: cases.map(({ id, backend, legacy }) => ({
    id, command: process.execPath, args: [fixture, backend, directory], cwd: directory, ...legacy,
  })) }).await()

  const readActivity = events => events.filter(event => event.type === 'plugin:dsh-acp/tool-activity')
  const path = join(directory, 'activity.txt')
  for (const { id, backend, bridge } of cases) {
    await t.test(id, async subtest => {
      releaseEcho = Promise.withResolvers()
      if (bridge) {
        for (const tool of nativeTools) subtest.after(ctx.tools.register(tool))
      }
      const handle = await createDshAgent(ctx, {
        meta: { cwd: directory }, agentOptions: { provider: 'acp-' + id, model: backend + '-model' },
      })
      subtest.after(() => handle.dispose())
      const { agent } = handle
      const { session } = agent
      const start = session.seq
      const beforeExecution = executions.length
      const readEvents = () => session.snapshotEvents(start)
      const isReply = event => event.type === 'assistant/message' &&
        event.data.message.content.some(block => block.type === 'text' && block.text === 'Tool activity fixture reply: ' + backend)
      agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Report tool activity.' }] }))
      try {
        if (bridge) {
          await subtest.waitFor(() => {
            assert.deepEqual(executions.slice(beforeExecution), [backend])
            assert.equal(readActivity(readEvents()).length, 6)
          }, { timeout: 5_000 })
          assert.equal(agent.status, 'running')
          const live = readEvents()
          assert.equal(live.filter(event => event.type === 'tool/call').length, 1)
          assert.ok(!live.some(event => isReply(event) || event.type === 'tool/result' || event.type === 'turn/end'))
        }
      } finally {
        releaseEcho.resolve()
        await agent.whenIdle()
      }

      const events = readEvents()
      assert.equal(events.findLast(event => event.type === 'turn/end')?.data.reason.kind, 'completed')
      const completedSteps = events.filter(event => event.type === 'step/end').map(event => event.data.step)
      assert.deepEqual(completedSteps, bridge ? [1, 2] : [1])
      const { sessionStats } = ctx.sessionProjections.snapshot(session, ['sessionStats']).values
      assert.equal(sessionStats.turns, 1)
      assert.equal(sessionStats.steps, completedSteps.length)
      assert.deepEqual(executions.slice(beforeExecution), bridge ? [backend] : [])
      const calls = events.filter(event => event.type === 'tool/call')
      const results = events.filter(event => event.type === 'tool/result')
      assert.deepEqual(calls.map(event => event.data.name), bridge ? ['fixture_echo'] : [])
      assert.deepEqual(results.map(event => event.data.message.source.callId), calls.map(event => event.data.callId))
      if (bridge) assert.equal(results[0].data.message.isError, false)

      const activity = readActivity(events)
      const reply = events.find(isReply)
      assert.ok(reply)
      const trace = reply.data.message.source.replayState.response
      assert.equal(trace.activitiesRecorded, true)
      assert.match(trace.toolUpdatesHash, /^[a-f0-9]{64}$/)
      assert.ok(trace.updates.every(update => update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update'))
      const turn = events.find(event => event.type === 'turn/start').data.turn
      assert.ok(activity.every(record => record.ignorable === true && record.data.turn === turn && record.seq < reply.seq))
      assert.deepEqual(activity.map(record => record.data.activity.id), [
        'read-file', 'read-file', 'run-command', 'run-command', 'edit-file', 'edit-file',
        ...(!bridge ? ['bridged-echo', 'bridged-echo'] : []),
      ])
      for (let index = 0; index < activity.length; index += 2) {
        assert.equal(typeof activity[index].data.id, 'string')
        assert.equal(activity[index].data.id, activity[index + 1].data.id)
      }
      assert.equal(new Set(activity.map(record => record.data.id)).size, activity.length / 2)

      const [read, readDone, command, commandDone, edit, editFailed, echo, echoDone] = activity.map(record => record.data.activity)
      assert.deepEqual([read.title, read.kind, read.status, read.locations], [
        'Read activity.txt', 'read', 'in_progress', [{ path, line: 1 }],
      ])
      assert.deepEqual([readDone.status, readDone.output], ['completed', { text: 'before' }])
      assert.deepEqual([command.title, command.name, command.kind, command.status, command.input], [
        'Run fixture command', 'bash', 'execute', 'in_progress', { command: 'printf activity', cwd: directory },
      ])
      assert.deepEqual(command.inputDetails, { command: 'printf activity', workingDirectory: directory })
      assert.deepEqual([commandDone.status, commandDone.output, commandDone.content], [
        'completed', { exitCode: 0, stdout: 'activity' }, [{ type: 'text', text: 'activity' }],
      ])
      assert.deepEqual(commandDone.outputDetails, { text: ['activity'], exitCode: 0 })
      assert.deepEqual([edit.title, edit.name, edit.kind, edit.status, edit.input, edit.locations], [
        'Edit activity.txt', 'edit', 'edit', 'pending', { path, oldText: 'before', newText: 'after' }, [{ path, line: 1 }],
      ])
      assert.equal(edit.inputDetails?.filePath, path)
      assert.deepEqual([editFailed.status, editFailed.output], ['failed', { error: 'Fixture edit was rejected' }])
      if (!bridge) {
        const expectedTool = backend === 'codex' ? 'mcp.dsh.fixture_echo' : 'mcp_dsh_fixture_echo'
        assert.deepEqual([echo.name ?? echo.title, echo.status, echoDone.status], [expectedTool, 'in_progress', 'completed'])
        assert.equal(activity[6].data.mirrored, backend === 'codex' ? false : undefined)
      }

      await ctx.sessions.flush(session)
      const persisted = await ctx.sessionPersistence.open(session.id, 'read')
      try {
        assert.deepEqual(readActivity((await persisted.read(start)).events), activity)
      } finally {
        await persisted.close()
      }
    })
  }
})

test('stock DSH restores ACP reasoning by backend and model across sessions and restart', hostTestOptions, async t => {
  const stock = useDshHost(hostLocation)
  const ACP = await loadAcp(hostLocation)
  const { Context } = await stock('cordis')
  const { createUserMessage } = await stock('dsh-llm')
  const directory = await mkdtemp(join(tmpdir(), 'dsh-acp-reasoning-'))
  const modelA = { provider: 'acp-agy', model: 'agy-initial-model' }
  const modelB = { provider: 'acp-agy', model: 'agy-model' }
  const highA = { ...modelA, reasoningEffort: 'high' }
  const lowA = { ...modelA, reasoningEffort: 'low' }
  const lowB = { ...modelB, reasoningEffort: 'low' }
  const otherBackend = { ...modelA, provider: 'acp-other' }
  let ctx
  let nextSession = 0
  const create = agentOptions => createDshAgent(ctx, {
    sessionId: `session-reasoning-${++nextSession}`, meta: { cwd: directory }, agentOptions,
  })
  t.after(async () => {
    try {
      await ctx?.fiber.dispose()
    } finally {
      await rm(directory, { force: true, recursive: true })
    }
  })

  const boot = async () => {
    ctx = new Context()
    await installDshSessions(ctx, hostLocation, join(directory, 'sessions'))
    for (const [name, config] of [
      ['dsh-system-prompt'],
      ['dsh-llm'],
      ['dsh-tools'],
      ['dsh-tool-executor-native'],
      ['dsh-agent'],
      ['dsh-agent-loop'],
      ['dsh-storage'],
      ['dsh-storage-json', { root: join(directory, 'storages') }],
      ['dsh-storage-domain', { backend: 'json' }],
    ]) {
      const plugin = await stock(name)
      await ctx.plugin(plugin.default ?? plugin, config ?? {}).await()
    }
    const acpFiber = ctx.plugin(ACP, { agents: ['agy', 'other'].map(id => ({
      id, command: process.execPath, args: [fixture, 'agy', directory], cwd: directory,
    })) })
    await acpFiber.await()
    return acpFiber
  }
  const select = async (agent, selection) => {
    await ctx.llm.resolveCallConfig(selection)
    agent.model.select(selection)
    await Promise.resolve()
  }
  const assertNext = (agent, expected) => {
    const { modelSelection } = ctx.sessionProjections.snapshot(agent.session, ['modelSelection']).values
    assert.deepEqual(modelSelection.next, expected)
  }
  const run = async (agent, input, expectedSelection, wireEffort) => {
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: input }] }))
    await agent.whenIdle()
    const events = agent.session.snapshotEvents()
    const end = events.findLast(event => event.type === 'turn/end')
    assert.equal(end?.data.reason.kind, 'completed', JSON.stringify(end?.data.reason))
    const { config } = events.findLast(event => event.type === 'request/header').data.header
    assert.equal(config.provider, expectedSelection.provider)
    assert.equal(config.model, expectedSelection.model)
    assert.equal(config.reasoningEffort, expectedSelection.reasoningEffort)
    const wire = (await readFile(join(directory, 'requests.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse)
    const prompts = wire.filter(event => event.method === 'session/prompt' && event.promptText.at(-1) === input)
    assert.equal(prompts.length, 1)
    assert.equal(prompts[0].effort, wireEffort)
  }

  await boot()
  const handle = await create(modelA)
  const { agent } = handle
  const sessionId = agent.session.id
  await select(agent, highA)
  const beforePrompt = await create(modelA)
  assertNext(beforePrompt.agent, highA)
  await beforePrompt.dispose()
  await run(agent, 'Set the first model to high.', highA, 'high')
  await select(agent, lowB)
  await run(agent, 'Set the second model to low.', lowB, 'low')
  await select(agent, modelA)
  assertNext(agent, highA)
  await run(agent, 'Return to the first model.', highA, 'high')
  const fresh = await create(modelB)
  assertNext(fresh.agent, lowB)
  await select(fresh.agent, modelA)
  assertNext(fresh.agent, highA)
  await run(fresh.agent, 'Use the first model in a new session.', highA, 'high')
  await select(fresh.agent, lowA)
  await fresh.dispose()

  await select(agent, modelB)
  await select(agent, modelA)
  assertNext(agent, highA)
  await select(agent, modelB)
  assertNext(agent, lowB)
  await run(agent, 'Leave the second model selected before restart.', lowB, 'low')

  await handle.dispose()
  await ctx.fiber.dispose()
  const acpFiber = await boot()
  const restarted = await create(modelA)
  assertNext(restarted.agent, lowA)
  await restarted.dispose()
  const separate = await create(otherBackend)
  assert.deepEqual(separate.agent.model.current(), otherBackend)
  await separate.dispose()

  const resumedHandle = await ctx.agents.resume({ resumeSessionId: sessionId })
  const { agent: resumed } = resumedHandle
  assertNext(resumed, lowB)
  await ctx.llm.resolveCallConfig(modelA)
  await ctx.llm.resolveCallConfig(lowB)
  resumed.model.select(modelA)
  resumed.model.select(lowB)
  await Promise.resolve()
  assertNext(resumed, lowB)

  await select(resumed, modelA)
  assertNext(resumed, highA)
  await run(resumed, 'Restore the first model after restart.', highA, 'high')

  await select(resumed, modelB)
  assertNext(resumed, lowB)
  // Keep the native selection event without giving ACP a chance to restore the effort.
  await acpFiber.dispose()
  resumed.model.select(modelA)
  assertNext(resumed, modelA)
  await ctx.sessions.flush(resumed.session)
  await resumedHandle.dispose()
  await ctx.fiber.dispose()

  await boot()
  const { agent: reopened } = await ctx.agents.resume({ resumeSessionId: sessionId })
  assertNext(reopened, highA)
  await run(reopened, 'Use the restored effort after an interrupted switch.', highA, 'high')

  await select(reopened, modelA)
  assertNext(reopened, modelA)
  await select(reopened, modelB)
  assertNext(reopened, lowB)
  await select(reopened, modelA)
  assertNext(reopened, modelA)
  await run(reopened, 'Keep the first model at its default.', modelA, 'low')

  const afterDefault = await create(modelA)
  assert.deepEqual(afterDefault.agent.model.current(), modelA)
  await run(afterDefault.agent, 'Use the explicit default in another session.', modelA, 'low')
  await afterDefault.dispose()
})

async function createCompactFixture(t, { persist = false, usageOnlyOnFill = false } = {}) {
  const stock = useDshHost(hostLocation)
  const ACP = await loadAcp(hostLocation)
  const { Context } = await stock('cordis')
  const { createUserMessage } = await stock('dsh-llm')
  const directory = await mkdtemp(join(tmpdir(), 'dsh-acp-compact-'))
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    await rm(directory, { force: true, recursive: true })
  })
  const install = async (name, config = {}) => {
    const plugin = await stock(name)
    await ctx.plugin(plugin.default ?? plugin, config).await()
  }
  await installDshSessions(ctx, hostLocation, join(directory, 'sessions'))
  for (const name of [
    'dsh-system-prompt', 'dsh-llm',
    'dsh-tools', 'dsh-tool-executor-native', 'dsh-agent', 'dsh-agent-loop',
  ]) await install(name)
  if (persist) {
    await install('dsh-storage')
    await install('dsh-storage-json', { root: join(directory, 'storages') })
    await install('dsh-storage-domain', { backend: 'json' })
  }
  await ctx.plugin(ACP, { agents: [
    {
      id: 'compact', command: process.execPath, cwd: directory,
      args: [fixture, 'compact', directory, ...(usageOnlyOnFill ? ['usage-only-on-fill'] : [])],
      maxPromptTextCharacters: 1_024, maxPromptRequestBytes: 2_048,
    },
    { id: 'agy', command: process.execPath, args: [fixture, 'agy', directory], cwd: directory },
  ] }).await()
  const handle = await createDshAgent(ctx, {
    meta: { cwd: directory }, agentOptions: { provider: 'acp-compact', model: 'compact-model' },
  })
  const { agent } = handle
  const message = text => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
  const run = async (input, target = agent) => {
    target.followup(typeof input === 'string' ? message(input) : input)
    await target.whenIdle()
    return target.session.snapshotEvents().findLast(event => event.type === 'turn/end')?.data.reason
  }
  const readRequests = async () => (await readFile(join(directory, 'requests.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse)
  const readPressure = (target = agent) =>
    ctx.sessionProjections.snapshot(target.session, ['acpContextUsage']).values.acpContextUsage
  return { ctx, handle, agent, message, run, readRequests, readPressure, stock }
}

for (const reason of ['cancelled', 'end_turn']) {
  test(`stock DSH delivers queued steer once after ACP returns ${reason}`, hostTestOptions, async t => {
    const { agent, message, run, readRequests, stock } = await createCompactFixture(t)
    const { createUserMessage } = await stock('dsh-llm')
    const original = message('Wait for steer: ' + reason)
    const pending = run(original)
    try {
      await t.waitFor(async () => assert.equal((await readRequests()).at(-1).promptText.at(-1), original.content[0].text))
      const relay = () => createUserMessage({
        source: { kind: 'agent-message', form: 'relay', senderSessionId: 'session-parent' },
        content: [{ type: 'text', text: '禁止停止' }],
      })
      agent.steer(relay())
      agent.steer(relay())
      agent.inject(message('Change direction.'))
      await t.waitFor(async () => assert.equal((await readRequests()).filter(item => item.method === 'session/prompt').length, 2))
      assert.equal((await pending).kind, 'completed')
      const wire = await readRequests()
      const prompts = wire.filter(item => item.method === 'session/prompt')
      assert.equal(wire.filter(item => item.method === 'session/cancel').length, 1)
      assert.equal(prompts[1].sessionId, prompts[0].sessionId)
      assert.deepEqual(prompts[1].promptText, ['禁止停止', '禁止停止', 'Change direction.'])
      assert.equal(agent.session.snapshotEvents().filter(event => event.type === 'turn/start').length, 1)
    } finally {
      if (agent.status === 'running') agent.cancel({ kind: 'user' })
      await pending
    }
  })
}

test('stock DSH compacts ACP context before sending the next input and enforces request limits', hostTestOptions, async t => {
  const { agent, run, readRequests } = await createCompactFixture(t)
  const readPrompts = async () => (await readRequests()).filter(event => event.method === 'session/prompt')
  const fill = 'Fill the fixture context.'
  const afterCompaction = 'Continue from the compacted session.'
  const withRoom = 'Continue with room left in context.'
  for (const input of [fill, afterCompaction, withRoom]) {
    const reason = await run(input)
    assert.equal(reason?.kind, 'completed', JSON.stringify(reason))
  }
  const events = agent.session.snapshotEvents()
  const replies = events.filter(event => event.type === 'assistant/message').map(event => event.data.message)
  assert.equal(replies.length, 3)
  assert.ok(replies.every(message => message.content.some(block => block.text === 'Compact fixture reply')))
  const billed = events.filter(event => event.type === 'assistant/message' && event.data.usage).map(event => event.data.usage)
  assert.deepEqual(billed, [{ inputTokens: 7, outputTokens: 3, totalTokens: 10 }])
  const compactions = events.filter(event => event.type === 'plugin:dsh-acp/request-usage' && event.data.purpose === 'compaction')
  assert.deepEqual(compactions.map(event => event.data.usage), billed)
  const prompts = await readPrompts()
  assert.equal(prompts[0].promptText.at(-1), fill)
  assert.equal(new Set(prompts.map(event => event.sessionId)).size, 1)
  assert.deepEqual(prompts.slice(1).map(event => event.promptText), [['/compact'], [afterCompaction], [withRoom]])
  const usage = replies.map(message => message.source.replayState.response.updates
    .findLast(update => update.sessionUpdate === 'usage_update')?.used)
  assert.deepEqual(usage, [2_048, 64, 64])

  const tooManyCharacters = await run('x'.repeat(1_025))
  assert.equal(tooManyCharacters?.kind, 'error', JSON.stringify(tooManyCharacters))
  assert.match(tooManyCharacters.error.message, /1[,_]?024.*字符|字符.*1[,_]?024/)
  const tooManyBytes = await run('界'.repeat(800))
  assert.equal(tooManyBytes?.kind, 'error', JSON.stringify(tooManyBytes))
  assert.match(tooManyBytes.error.message, /2[,_]?048.*字节|字节.*2[,_]?048/)
  assert.deepEqual(await readPrompts(), prompts)

  const retry = 'Continue with a shorter request.'
  const recovered = await run(retry)
  assert.equal(recovered?.kind, 'completed', JSON.stringify(recovered))
  const afterRetry = await readPrompts()
  assert.equal(afterRetry.length, prompts.length + 1)
  assert.equal(afterRetry.at(-1).promptText.at(-1), retry)
})

test('stock DSH clears the previous ACP occupancy after compaction without a new sample', hostTestOptions, async t => {
  const { run, readRequests, readPressure } = await createCompactFixture(t, { usageOnlyOnFill: true })
  const fill = 'Fill the fixture context.'
  const afterCompaction = 'Continue after compaction without an occupancy sample.'
  const next = 'Continue the fixture review.'
  const filled = await run(fill)
  assert.equal(filled?.kind, 'completed', JSON.stringify(filled))
  assert.equal(readPressure().pressureTokens, 2_048)

  for (const input of [afterCompaction, next]) {
    const reason = await run(input)
    assert.equal(reason?.kind, 'completed', JSON.stringify(reason))
    assert.deepEqual(readPressure(), { contextWindow: 2_048 })
  }
  const prompts = (await readRequests()).filter(event => event.method === 'session/prompt')
  assert.equal(prompts[0].promptText.at(-1), fill)
  assert.equal(new Set(prompts.map(event => event.sessionId)).size, 1)
  assert.deepEqual(prompts.slice(1).map(event => event.promptText), [['/compact'], [afterCompaction], [next]])
})

test('stock DSH resumes the last confirmed ACP prompt after a later step fails in the same turn', hostTestOptions, async t => {
  const { ctx, agent, message, run, readRequests } = await createCompactFixture(t)
  const stop = ctx.on('agent/turn-stopping', ({ agent: stopping }) => {
    if (stopping !== agent) return
    stop()
    agent.inject(message('x'.repeat(1_025)))
  })

  const firstInput = 'Review the first fixture item.'
  const failed = await run(firstInput)
  assert.equal(failed?.kind, 'error', JSON.stringify(failed))
  assert.match(failed.error.message, /1[,_]?024.*字符|字符.*1[,_]?024/)
  const events = agent.session.snapshotEvents()
  const turns = events.filter(event => event.type === 'turn/start')
  assert.equal(turns.length, 1)
  const steps = events.filter(event => event.type === 'step/start')
  assert.deepEqual(steps.map(event => [event.data.turn, event.data.step]), [
    [turns[0].data.turn, 1], [turns[0].data.turn, 2],
  ])
  assert.ok(events.some(event => event.type === 'assistant/message'
    && event.data.message.content.some(block => block.text === 'Compact fixture reply')))
  const beforeRetry = await readRequests()
  const firstPrompts = beforeRetry.filter(event => event.method === 'session/prompt')
  assert.equal(firstPrompts.length, 1)
  assert.equal(firstPrompts[0].promptText.at(-1), firstInput)

  const retry = 'Review the next fixture item.'
  const recovered = await run(retry)
  assert.equal(recovered?.kind, 'completed', JSON.stringify(recovered))
  const retryWire = (await readRequests()).slice(beforeRetry.length)
  assert.deepEqual(retryWire.map(event => [event.method, event.sessionId, event.promptText]), [
    ['session/resume', firstPrompts[0].sessionId, undefined],
    ['session/prompt', firstPrompts[0].sessionId, [retry]],
  ])
})

test('stock DSH recovers a small input from a rejected ACP batch and can resend the large input on another route', hostTestOptions, async t => {
  const { agent, message, run, readRequests } = await createCompactFixture(t)
  assert.equal((await run('Start the fixture review.'))?.kind, 'completed')
  const firstPrompts = (await readRequests()).filter(event => event.method === 'session/prompt')
  assert.equal(firstPrompts.length, 1)

  const smallText = 'Review the small item.'
  const largeText = 'x'.repeat(1_025)
  const small = message(smallText)
  const large = message(largeText)
  agent.inject(small)
  const failed = await run(large)
  assert.equal(failed?.kind, 'error', JSON.stringify(failed))
  assert.match(failed.error.message, /1[,_]?024.*字符|字符.*1[,_]?024/)
  const admitted = agent.session.snapshotEvents().filter(event => event.type === 'user/message' && event.data.source.kind === 'user')
  assert.deepEqual(admitted.slice(-2).map(event => event.data.id), [small.id, large.id])
  const rejectedWire = await readRequests()
  assert.deepEqual(rejectedWire.filter(event => event.method === 'session/prompt'), firstPrompts)

  const retry = 'Continue the review.'
  const recovered = await run(retry)
  assert.equal(recovered?.kind, 'completed', JSON.stringify(recovered))
  const recoveredWire = await readRequests()
  const remoteId = firstPrompts[0].sessionId
  assert.deepEqual(recoveredWire.slice(rejectedWire.length).map(event => [event.method, event.sessionId, event.promptText]), [
    ['session/resume', remoteId, undefined],
    ['session/prompt', remoteId, [smallText, retry]],
  ])

  agent.model.select({ provider: 'acp-agy', model: 'agy-model' })
  const switched = await run(large)
  assert.equal(switched?.kind, 'completed', JSON.stringify(switched))
  const replacementPrompts = (await readRequests()).slice(recoveredWire.length).filter(event => event.method === 'session/prompt')
  assert.equal(replacementPrompts.length, 1)
  const replacement = replacementPrompts[0]
  assert.equal(replacement.backend, 'agy')
  assert.notEqual(replacement.sessionId, remoteId)
  assert.equal(replacement.promptText.at(-1), largeText)
  assert.ok(replacement.promptText.slice(0, -1).every(block => !block.includes(largeText)))
})

test('stock DSH clears ACP occupancy when cold recovery creates a new session on the same route', hostTestOptions, async t => {
  const { ctx, handle, agent, message, run, readRequests, readPressure } =
    await createCompactFixture(t, { persist: true, usageOnlyOnFill: true })
  const filled = await run('Fill the fixture context.')
  assert.equal(filled?.kind, 'completed', JSON.stringify(filled))
  assert.equal(readPressure().pressureTokens, 2_048)
  const previousWire = await readRequests()
  const previousPrompt = previousWire.findLast(event => event.method === 'session/prompt')
  assert.ok(previousPrompt)

  const { session } = agent
  const lastTurn = session.snapshotEvents().findLast(event => event.type === 'turn/end')
  const turn = lastTurn.data.turn + 1
  session.append('turn/start', { turn })
  session.append('step/start', { turn, step: 1 })
  const interruptedInput = 'Check the deployment decision.'
  session.append('user/message', message(interruptedInput), { surfaceOp: 'append' })
  await ctx.sessions.flush(session)
  await handle.dispose()

  const restored = await ctx.agents.resume({ resumeSessionId: session.id })
  const closer = restored.agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')
  assert.deepEqual(closer.data, { turn, reason: { kind: 'interrupted' } })
  assert.equal(readPressure(restored.agent).pressureTokens, 2_048)

  const current = 'Resume release verification.'
  const recovered = await run(current, restored.agent)
  assert.equal(recovered?.kind, 'completed', JSON.stringify(recovered))
  const recoveryWire = (await readRequests()).slice(previousWire.length)
  assert.deepEqual(recoveryWire.map(event => event.method), ['session/prompt'])
  const [replacement] = recoveryWire
  assert.equal(replacement.backend, previousPrompt.backend)
  assert.notEqual(replacement.sessionId, previousPrompt.sessionId)
  const handoff = replacement.promptText.find(block => block.startsWith('DSH 会话交接'))
  assert.ok(handoff?.includes(`第 ${turn} 轮执行结果未知`))
  assert.ok(handoff.includes(interruptedInput))
  assert.equal(replacement.promptText.at(-1), current)
  assert.deepEqual(readPressure(restored.agent), { contextWindow: 2_048 })
})

test('stock DSH reuses a load-only ACP tool bridge and cold-loads after the ACP process exits', hostTestOptions, async t => {
  const stock = useDshHost(hostLocation)
  const ACP = await loadAcp(hostLocation)
  const { Context } = await stock('cordis')
  const { createUserMessage } = await stock('dsh-llm')
  const { defineTool } = await stock('dsh-tools')
  const directory = await mkdtemp(join(tmpdir(), 'dsh-acp-load-only-'))
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    await rm(directory, { force: true, recursive: true })
  })
  const install = async (name, config = {}) => {
    const plugin = await stock(name)
    await ctx.plugin(plugin.default ?? plugin, config).await()
  }
  await installDshSessions(ctx, hostLocation, join(directory, 'sessions'))
  for (const name of [
    'dsh-system-prompt', 'dsh-llm', 'dsh-tools',
    'dsh-tool-executor-native', 'dsh-agent', 'dsh-agent-loop', 'dsh-storage',
  ]) await install(name)
  await install('dsh-storage-json', { root: join(directory, 'storages') })
  await install('dsh-storage-domain', { backend: 'json' })
  await ctx.plugin(ACP, { agents: [
    { id: 'load-only', command: process.execPath, args: [fixture, 'load-only', directory], cwd: directory },
  ] }).await()

  const calls = []
  const registerTool = name => ctx.tools.register(defineTool({
    name,
    description: 'Echo the value from the current ACP prompt.',
    parameters: { value: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute({ value }) {
      calls.push([name, value])
      return value
    },
  }))
  const handle = await createDshAgent(ctx, {
    meta: { cwd: directory }, agentOptions: { provider: 'acp-load-only', model: 'default' },
  })
  const { agent } = handle
  const message = text => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
  const run = async (target, input) => {
    const offset = target.session.seq
    target.followup(input)
    await target.whenIdle()
    const events = target.session.snapshotEvents(offset)
    const end = events.findLast(event => event.type === 'turn/end')
    assert.equal(end?.data.reason.kind, 'completed', JSON.stringify(end?.data.reason))
    return events
  }
  const readWire = async () => (await readFile(join(directory, 'requests.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse)
  const first = message('Use native tool fixture_first to echo first value')
  const second = message('Use native tool fixture_second to echo second value')
  let unregister = registerTool('fixture_first')
  for (const [input, name, value] of [[first, 'fixture_first', 'first value'], [second, 'fixture_second', 'second value']]) {
    const events = await run(agent, input)
    const call = events.find(event => event.type === 'tool/call')
    const result = events.find(event => event.type === 'tool/result')
    const reply = events.findLast(event => event.type === 'assistant/message')
    assert.equal(events.filter(event => event.type === 'turn/start').length, 1)
    assert.equal(events.filter(event => event.type === 'step/start').length, 2)
    assert.equal(call?.data.name, name)
    assert.equal(result?.data.message.source.callId, call.data.callId)
    assert.equal(result.data.message.isError, false)
    assert.ok(call.seq < result.seq && result.seq < reply.seq)
    assert.ok(reply.data.message.content.some(block => block.type === 'text' && block.text === 'DSH tool echoed ' + value))
    if (input === first) {
      unregister()
      unregister = registerTool('fixture_second')
    }
  }
  assert.deepEqual(calls, [['fixture_first', 'first value'], ['fixture_second', 'second value']])
  const warmWire = await readWire()
  assert.deepEqual(warmWire.map(event => event.method), ['session/prompt', 'bridge/connect', 'session/prompt'])
  const [{ sessionId, pid }] = warmWire
  assert.ok(Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid)
  assert.ok(warmWire.every(event => event.sessionId === sessionId && event.pid === pid))
  assert.deepEqual(warmWire.at(-1).promptText, [second.content[0].text])

  process.kill(pid)
  await t.waitFor(() => assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }), { timeout: 5_000 })
  agent.inject(second)
  const afterExitInput = message('Continue after the ACP process exits.')
  const afterExit = await run(agent, afterExitInput)
  assert.deepEqual(afterExit.filter(event => event.type === 'user/message').map(event => event.data.id), [second.id, afterExitInput.id])
  const afterExitWire = await readWire()
  const recovered = afterExitWire.slice(warmWire.length)
  assert.deepEqual(recovered.map(event => [event.method, event.sessionId, event.promptText]), [
    ['session/load', sessionId, undefined],
    ['session/prompt', sessionId, [afterExitInput.content[0].text]],
  ])
  assert.notEqual(recovered[0].pid, pid)
  assert.equal(recovered[1].pid, recovered[0].pid)

  await ctx.sessions.flush(agent.session)
  await handle.dispose()
  await t.waitFor(() => assert.throws(() => process.kill(recovered[0].pid, 0), { code: 'ESRCH' }))
  const restored = await ctx.agents.resume({ resumeSessionId: agent.id })
  restored.agent.inject(afterExitInput)
  const afterReopen = message('Continue from the persisted DSH session.')
  await run(restored.agent, afterReopen)
  const reopened = (await readWire()).slice(afterExitWire.length)
  assert.deepEqual(reopened.map(event => [event.method, event.sessionId, event.promptText]), [
    ['session/load', sessionId, undefined],
    ['session/prompt', sessionId, [afterReopen.content[0].text]],
  ])
  assert.notEqual(reopened[0].pid, recovered[0].pid)
  assert.equal(reopened[1].pid, reopened[0].pid)
  const readUsage = () => ctx.sessionProjections.snapshot(
    restored.agent.session, ['acpContextUsage', 'acpReportedCost'],
  ).values
  await run(restored.agent, message('Report usage after the DSH turn.'))
  assert.equal(restored.agent.status, 'idle')
  assert.equal(readUsage().acpContextUsage.pressureTokens, 10)
  assert.deepEqual(readUsage().acpReportedCost.cost, { amount: 0.01, currency: 'credits' })
  await writeFile(join(directory, 'report-late-usage'), '')
  await t.waitFor(() => {
    const { acpContextUsage, acpReportedCost } = readUsage()
    assert.equal(acpContextUsage.contextWindow, 110_000)
    assert.equal(acpContextUsage.pressureTokens, 992)
    assert.deepEqual(acpReportedCost.cost, { amount: 0.09, currency: 'credits' })
  }, { timeout: 5_000 })
  await ctx.sessions.flush(restored.agent.session)
  await restored.dispose()
  const replay = await ctx.agents.resume({ resumeSessionId: agent.id })
  const usage = ctx.sessionProjections.snapshot(replay.agent.session, ['acpContextUsage', 'acpReportedCost']).values
  assert.equal(usage.acpContextUsage.pressureTokens, 992)
  assert.deepEqual(usage.acpReportedCost.cost, { amount: 0.09, currency: 'credits' })
  await replay.dispose()
  unregister()
})

test('stock DSH rebuilds from a history whose only visible turn is a compaction checkpoint', hostTestOptions, async t => {
  const { agent, run, readRequests, stock } = await createCompactFixture(t)
  const { createUserMessage } = await stock('dsh-llm')
  const { CompactionId, compactCheckpointSource } = await stock('dsh-compaction')
  assert.equal((await run('Review the release fixture.'))?.kind, 'completed')

  const { session } = agent
  const startSeq = session.snapshotEvents().find(event => event.type === 'user/message' && event.data.source.kind === 'user').seq
  const endSeq = session.snapshotEvents().findLast(event => event.type === 'assistant/message').seq
  const nodes = session.surface.nodes
  const sourceEventSeqs = nodes.slice(nodes.indexOf(startSeq), nodes.indexOf(endSeq) + 1)
  const constraint = 'Release approval is still pending. Do not deploy.'
  session.append('user/message', createUserMessage({
    source: compactCheckpointSource(CompactionId('compaction-acp-fixture')),
    content: [{ type: 'text', text: `<compacted-summary>\n## Pending Jobs\n- ${constraint}\n</compacted-summary>` }],
  }), { surfaceOp: { op: 'replace', startSeq, endSeq }, sourceEventSeqs })
  const current = 'Continue the checks.'
  const reason = await run(current)
  assert.equal(reason?.kind, 'completed', JSON.stringify(reason))
  const prompts = (await readRequests()).filter(event => event.method === 'session/prompt')
  assert.notEqual(prompts[1].sessionId, prompts[0].sessionId)
  assert.ok(prompts[1].promptText.some(block => block.startsWith('DSH 会话交接') && block.includes(constraint)))
  assert.equal(prompts[1].promptText.at(-1), current)
})
