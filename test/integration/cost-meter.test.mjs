import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire, registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import { setImmediate as nextTick, setTimeout as delay } from 'node:timers/promises'
import { peer as agyPeer } from '../fixtures/agy-headless-peer.mjs'
import { useDshHost } from '../fixtures/dsh-host.mjs'

const hostLocation = process.env.DSH_ACP_TEST_HOST
const costMeterLocation = process.env.DSH_ACP_TEST_COST_METER
const fixture = fileURLToPath(new URL('../fixtures/mock-acp.mjs', import.meta.url))

test('DSH cost details account for each reported ACP turn once', {
  skip: (!hostLocation || !costMeterLocation) && 'Set DSH_ACP_TEST_HOST and DSH_ACP_TEST_COST_METER to the installed package.json paths',
  timeout: 60_000,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-acp-cost-meter-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = directory
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Network disabled for billing test') })
  let ctx
  try {
    const requireCostMeter = createRequire(costMeterLocation)
    const costMeterRoot = pathToFileURL(dirname(requireCostMeter.resolve('dsh-cost-meter/package.json')) + sep).href
    const requireHost = createRequire(hostLocation)
    // DSH resolves a profile plugin's host peers from its own installation.
    const costMeterPeers = registerHooks({
      resolve(specifier, context, nextResolve) {
        if (context.parentURL?.startsWith(costMeterRoot) && specifier.startsWith('@deepseek-ai/')) {
          return nextResolve(pathToFileURL(requireHost.resolve(specifier)).href, context)
        }
        return nextResolve(specifier, context)
      },
    })
    t.after(() => costMeterPeers.deregister())
    const stock = useDshHost(hostLocation)
    const ACP = await import('../../lib/index.js')
    const { Context } = await stock('cordis')
    const { createUserMessage } = await stock('dsh-llm')
    const { defineTool } = await stock('dsh-tools')
    const costMeter = await import(pathToFileURL(requireCostMeter.resolve('dsh-cost-meter')).href)
    const model = { provider: 'acp-codex', model: 'codex-model' }
    const alias = { provider: 'acp-codex-alias', model: 'codex-model' }
    const noUsage = { provider: 'acp-late-usage', model: 'late-usage-model' }
    const live = { provider: 'acp-codex-live', model: 'default' }
    const agy = { provider: 'acp-agy-headless', model: 'default' }
    let nativeTool
    const agyAgent = process.platform === 'win32' ? undefined : {
      id: 'agy-headless', command: join(directory, 'agy'), args: ['acp', '--dangerously-skip-permissions'],
      cwd: directory,
      env: { AGY_TEST_TRACE: join(directory, 'agy-trace') },
    }
    if (agyAgent) {
      await writeFile(agyAgent.command, '#!' + process.execPath + '\nvoid (' + agyPeer.toString() + ')()\n', { mode: 0o700 })
    }
    const liveAgent = process.platform === 'win32' ? undefined : {
      id: 'codex-live', command: join(directory, 'codex-acp'), args: [], cwd: directory,
      env: { CODEX_PATH: '', CODEX_ROLLOUT_TRACE_ROOT: '', ACP_TEST_LIVE_TRACE: '1' },
    }
    if (liveAgent) {
      const peer = new URL('../fixtures/codex-child-acp.mjs', import.meta.url)
      await writeFile(liveAgent.command, '#!' + process.execPath + '\nvoid import(' + JSON.stringify(peer.href) + ')\n', { mode: 0o700 })
    }

    const boot = async () => {
      ctx = new Context()
      ctx.provide('profileContext', { installAnchor: hostLocation })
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
      await ctx.plugin(costMeter).await()
      const agents = ['codex', 'codex-alias', 'late-usage'].map(id => ({
        id, command: process.execPath, args: [fixture, id === 'codex-alias' ? 'codex' : id, directory, 'billing'],
        cwd: directory,
      }))
      await ctx.plugin(ACP, { agents: [...agents, ...[liveAgent, agyAgent].filter(Boolean)] }).await()
      return ctx.get('costMeter')
    }

    const prompt = async (agent, text) => {
      agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
      await agent.whenIdle()
      const end = agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')
      assert.equal(end?.data.reason.kind, 'completed', JSON.stringify(end?.data.reason))
    }

    const meter = await boot()
    const route = `${model.provider}:${model.model}`
    const aliasRate = `${alias.provider}:resolved-codex-model`
    const extraRates = [`${live.provider}:${live.model}`, `${live.provider}:gpt-5.4`, `${agy.provider}:${agy.model}`]
    const price = { currency: 'USD', cacheMiss: 2, cacheHit: 1, output: 4 }
    const routes = [route, aliasRate, ...extraRates]
    await meter.updateConfig({
      priceOverrides: Object.fromEntries(routes.map(key => [key, '__custom__'])),
      prices: { custom: Object.fromEntries(routes.map(key => [key, price])) },
    })
    const handle = await ctx.agents.create({ meta: { cwd: directory }, agentOptions: model })
    const sessionId = handle.agent.session.id
    const assertDetails = async (service, count) => {
      const details = await service.getSessionBilling({ sessionId, displayCurrency: 'USD' })
      const { own } = await service.getSessionCost(sessionId)
      assert.equal(details.totalCalls, count)
      assert.equal(own.calls, count)
      assert.equal(own.input + own.output + own.cacheRead, count * 160)
      for (const call of details.calls) {
        assert.equal(call.provider, model.provider)
        assert.equal(call.model, model.model)
        assert.equal(call.priced, true)
        assert.deepEqual(Object.fromEntries(call.rows.map(row => [row.bucket, row.tokens])), {
          input: 20, output: 40, cacheRead: 100,
        })
      }
      assert.ok(Math.abs(details.cost - count * 0.0003) < 1e-10, `Unexpected cost: ${details.cost}`)
    }
    await prompt(handle.agent, 'first billed turn')
    await assertDetails(meter, 1)
    await prompt(handle.agent, 'second billed turn')
    await assertDetails(meter, 2)

    const batched = await ctx.agents.create({ meta: { cwd: directory }, agentOptions: alias })
    const { agent: reviewAgent } = batched
    reviewAgent.inject(createUserMessage({
      source: { kind: 'acp-command', ...alias, name: 'review' }, content: [{ type: 'text', text: '/review' }],
    }))
    await prompt(reviewAgent, 'review billed output')
    const reviewSession = reviewAgent.session
    const reviewEvents = reviewSession.snapshotEvents()
    assert.equal(reviewEvents.filter(event => event.type === 'step/start').length, 1)
    const repeatedSnapshot = reviewEvents.filter(event => event.type === 'request/context' && event.data.acpUsage?.context?.used === 1_000)
    assert.equal(repeatedSnapshot.length, 1)
    assert.deepEqual(repeatedSnapshot[0].data.acpUsage.cost, { amount: 0.02, currency: 'credits' })
    const activities = reviewEvents.filter(event => event.type === 'plugin:dsh-acp/tool-activity').map(event => event.data)
    assert.deepEqual(activities.map(({ activity }) => activity.kind), ['read', undefined, 'edit', undefined])
    assert.equal(activities[0].id, activities[1].id)
    assert.equal(activities[2].id, activities[3].id)
    assert.notEqual(activities[0].id, activities[2].id)
    assert.equal(reviewEvents.filter(event => event.type === 'tool/call').length, 0)
    const reviewReply = reviewEvents.find(event => event.type === 'assistant/message')
    assert.equal(reviewReply?.data.message.source.replayState.response.responseModel, 'resolved-codex-model')
    assert.equal(reviewReply?.data.usage.totalTokens, 270)
    const requests = reviewEvents.filter(event => event.type === 'plugin:dsh-acp/request-usage').map(event => event.data)
    assert.equal(new Set(requests.map(({ requestId }) => requestId)).size, 2)
    assert.deepEqual(requests.map(({ granularity }) => granularity), ['prompt', 'prompt'])
    assert.deepEqual(requests.map(({ usage, responseModel, tools }) => [usage.totalTokens, responseModel, tools]), [
      [160, 'resolved-codex-model', [{ id: 'review-operation', kind: 'read' }]],
      [110, 'resolved-codex-model', [{ id: 'review-operation', kind: 'edit' }]],
    ])
    assert.equal(requests.reduce((total, request) => total + request.usage.totalTokens, 0), reviewReply.data.usage.totalTokens)
    const reviewBilling = await meter.getSessionBilling({ sessionId: reviewSession.id, displayCurrency: 'USD' })
    assert.equal(reviewBilling.totalCalls, 1)
    assert.equal(reviewBilling.calls[0].model, 'resolved-codex-model')
    assert.deepEqual(Object.fromEntries(reviewBilling.calls[0].rows.map(row => [row.bucket, row.tokens])), {
      input: 40, output: 70, cacheRead: 150, cacheWrite: 10, reasoning: 10,
    })
    assert.ok(Math.abs(reviewBilling.cost - 0.00052) < 1e-10, `Unexpected cost: ${reviewBilling.cost}`)
    const trajectory = await meter.getSessionTrajectory({ sessionId: reviewSession.id, displayCurrency: 'USD' })
    assert.deepEqual(trajectory.steps.map(({ operationKey, tools, calls }) => [operationKey, tools, calls]), [
      ['model', [], 1],
    ])
    await ctx.sessions.flush(reviewSession)
    await batched.dispose()

    const other = await ctx.agents.create({ meta: { cwd: directory }, agentOptions: noUsage })
    await prompt(other.agent, 'context usage and cumulative cost only')
    assert.equal((await meter.getSessionBilling({ sessionId: other.agent.session.id })).totalCalls, 0)
    const events = other.agent.session.snapshotEvents()
    assert.ok(!events.some(event => event.type === 'plugin:dsh-acp/request-usage'))
    const initialUsage = events.find(event => event.type === 'request/context' && event.data.acpUsage?.newSession)
    const firstReply = events.find(event => event.type === 'assistant/message')
    assert.ok(initialUsage && firstReply && initialUsage.seq < firstReply.seq)
    assert.deepEqual(initialUsage.data.acpUsage, {
      newSession: true, context: { used: 9_000, size: 160_000 }, cost: { amount: 0.01, currency: 'credits' },
    })
    const recordedUsage = firstReply
      ?.data.message.source.replayState.response.updates.find(update => update.sessionUpdate === 'usage_update')
    assert.deepEqual(recordedUsage?.cost, { amount: 0.045, currency: 'USD' })
    await other.dispose()

    const submit = (agent, text) => agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
    const waitForProjection = async (agent, select, start) => {
      const visible = Promise.withResolvers()
      const stop = ctx.sessionProjections.onChanged((session, key, value) => {
        if (session !== agent.session || key !== 'acpReportedCost') return
        const sample = select(value)
        if (sample) visible.resolve(sample)
      })
      const deadline = new AbortController()
      try {
        start()
        return await Promise.race([
          visible.promise,
          agent.whenIdle().then(() => {
            const reason = agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')?.data.reason
            throw new Error('ACP ended before the expected usage arrived: ' + JSON.stringify(reason))
          }),
          delay(8_000, undefined, { signal: deadline.signal }).then(() => { throw new Error('ACP usage did not arrive') }),
        ])
      } finally {
        deadline.abort()
        stop()
      }
    }
    const waitForRequests = (agent, tokens, start) => waitForProjection(agent,
      value => value.liveRequests?.tokens === tokens && value.liveRequests.estimatedCost && value.liveRequests, start)
    const usageRecords = session => session.snapshotEvents()
      .filter(event => event.type === 'plugin:dsh-acp/request-usage').map(event => event.data)
    const billedTokens = rows => ['input', 'output', 'cacheRead']
      .map(bucket => rows.find(row => row.bucket === bucket)?.tokens ?? 0)
    const assertBilling = async (service, sessionId, expected) => {
      const details = await service.getSessionBilling({ sessionId, displayCurrency: 'USD' })
      const { own } = await service.getSessionCost(sessionId)
      assert.equal(details.totalCalls, expected.length)
      assert.equal(own.calls, expected.length)
      assert.deepEqual(details.calls.map(({ rows }) => billedTokens(rows))
        .sort((left, right) => left[0] - right[0]), expected.map(([input, output, cacheRead = 0]) => [input, output, cacheRead]))
      assert.equal(own.input, expected.reduce((sum, [input]) => sum + input, 0))
      assert.equal(own.output, expected.reduce((sum, [, output]) => sum + output, 0))
      assert.equal(own.cacheRead, expected.reduce((sum, [, , cacheRead = 0]) => sum + cacheRead, 0))
      const cost = (own.input * price.cacheMiss + own.output * price.output + own.cacheRead * price.cacheHit) / 1_000_000
      assert.ok(Math.abs(details.cost - cost) < 1e-10, `Unexpected cost: ${details.cost}`)
      return cost
    }
    const assertTrajectory = async (service, session, expected) => {
      const query = { sessionId: session.id, displayCurrency: 'USD' }
      const details = await service.getSessionBilling(query)
      const trajectory = await service.getSessionTrajectory(query)
      assert.equal(details.totalCalls, expected.length)
      assert.equal(trajectory.totalSteps, expected.length)
      assert.ok(Math.abs(trajectory.cost - details.cost) < 1e-10)
      assert.deepEqual(trajectory.steps.map(({ turn, step, operationKey, tools, calls, rows }) =>
        [turn, step, operationKey, tools, calls, billedTokens(rows)]), expected)
      const byStep = (a, b) => a.turn - b.turn || a.step - b.step
      assert.deepEqual(details.calls.toSorted(byStep).map(({ turn, step, rows }) => [turn, step, billedTokens(rows)]),
        expected.map(([turn, step, , , , tokens]) => [turn, step, tokens]))
    }
    const registerFixtureTool = (name, parameter) => ctx.tools.register(defineTool({
      name,
      description: 'Return the argument from the billing fixture.',
      parameters: { [parameter]: { type: 'string' } },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute(args) { return args[parameter] },
    }))
    const attemptUsage = event => event.data.stream?.findLast(frame => frame.chunk?.type === 'usage')?.chunk.usage
    const restoredBilling = []
    const recordTurnBilling = async (session, end, expected, cost, resumed = false) => {
      const start = session.snapshotEvents().find(event => event.type === 'turn/start' && event.data.turn === end.data.turn)
      const turnCost = await meter.getTurnCost(session.id, start.seq, end.seq, 'USD')
      assert.equal(turnCost.found, true, JSON.stringify(turnCost))
      assert.equal(turnCost.calls.length, expected.length)
      assert.equal(turnCost.rows.reduce((sum, row) => sum + row.tokens, 0),
        expected.reduce((sum, [input, output, cacheRead = 0]) => sum + input + output + cacheRead, 0))
      assert.ok(Math.abs(turnCost.cost - cost) < 1e-10)
      restoredBilling.push({ sessionId: session.id, expected: resumed ? [...expected, ...expected] : expected,
        startSeq: start.seq, endSeq: end.seq, turnCost })
    }
    const firstRequest = [93, 17]
    const secondRequest = [120, 40]
    if (liveAgent) {
      const unregisterNativeTool = ctx.tools.register(defineTool({
        name: 'fixture_wait_billing',
        description: 'Hold a native tool while ACP reports model usage.',
        parameters: {},
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        async execute() {
          const gate = nativeTool
          assert.ok(gate)
          gate.started.resolve()
          await gate.release.promise
          return 'Done.'
        },
      }))
      await t.test('Codex read, command and final reply are billed on separate steps', async () => {
        const unregisterRead = registerFixtureTool('read', 'file_path')
        const unregisterBash = registerFixtureTool('bash', 'command')
        const running = await ctx.agents.create({ meta: { cwd: directory }, agentOptions: live })
        const { session } = running.agent
        try {
          await prompt(running.agent, 'Bill read, command and final reply.')
          await assertBilling(meter, session.id, [[10, 2], [20, 4], [30, 6]])
          await assertTrajectory(meter, session, [
            [1, 1, 'read', ['read'], 1, [10, 2, 0]],
            [1, 2, 'command', ['bash'], 1, [20, 4, 0]],
            [1, 3, 'model', [], 1, [30, 6, 0]],
          ])
          assert.deepEqual(usageRecords(session).map(({ turn, step, requestId, tools, usage }) =>
            [turn, step, requestId, tools, usage.totalTokens]), [
            [1, 1, 'codex:codex-parent:bridge-1', [{ id: 'bridge-1', kind: 'read' }], 12],
            [1, 2, 'codex:codex-parent:bridge-2', [{ id: 'bridge-2', kind: 'execute' }], 24],
            [1, 3, 'codex:codex-parent:reply', undefined, 36],
          ])
          const events = session.snapshotEvents()
          const calls = events.filter(event => event.type === 'tool/call').map(event => event.data)
          assert.deepEqual(calls.map(({ step, name }) => [step, name]), [[1, 'read'], [2, 'bash']])
          const mirrors = events.filter(event => event.type === 'plugin:dsh-acp/tool-activity'
            && ['bridge-1', 'bridge-2'].includes(event.data.activity.id))
          assert.deepEqual(mirrors, [])
        } finally {
          unregisterRead()
          unregisterBash()
          await running.dispose()
        }
      })
      for (const [text, abortAt] of [
        ['Use the native tool.', undefined],
        ['Abort Codex while the native tool waits.', 'tool'],
        ['Abort Codex after the native tool.', 'step2'],
        ['Abort Codex before a native tool.', 'step1'],
      ]) {
        const running = await ctx.agents.create({ meta: { cwd: directory }, agentOptions: live })
        const { agent } = running
        const { session } = agent
        const usesTool = abortAt !== 'step1'
        nativeTool = { started: Promise.withResolvers(), release: Promise.withResolvers() }
        try {
          const preview = await waitForRequests(agent, 110, () => submit(agent, text))
          assert.deepEqual(preview, { calls: 1, tokens: 110, estimatedCost: { amount: 0.000254, currency: 'USD' } })
          if (usesTool) {
            await nativeTool.started.promise
            assert.equal(session.snapshotEvents().some(event => event.type === 'tool/result' || event.type === 'turn/end'), false)
            const cumulative = ctx.sessionProjections.snapshot(session, ['acpReportedCost']).values.acpReportedCost
            assert.deepEqual(cumulative.cost, { amount: 12, currency: 'USD' })
            await assertBilling(meter, session.id, [firstRequest])
          }
          if (abortAt === 'step2') {
            await waitForRequests(agent, 270, () => nativeTool.release.resolve())
          }
          if (abortAt) {
            // Let the stream consumer handle the usage emitted alongside the projection.
            await nextTick()
            agent.cancel({ kind: 'user' })
          }
        } finally {
          nativeTool.release.resolve()
        }
        await agent.whenIdle()
        const events = session.snapshotEvents()
        const end = events.findLast(event => event.type === 'turn/end')
        assert.equal(end?.data.reason.kind, abortAt ? 'aborted' : 'completed')
        assert.equal(ctx.sessionProjections.snapshot(session, ['acpReportedCost']).values.acpReportedCost.liveRequests, undefined)
        const samples = events.filter(event => event.type === 'assistant/message' || event.type === 'assistant/attempt')
        const expected = abortAt === 'tool' || abortAt === 'step1' ? [firstRequest] : [firstRequest, secondRequest]
        assert.deepEqual(samples.map(event => event.data.usage ?? attemptUsage(event)).filter(Boolean).map(usage => usage.totalTokens),
          expected.map(pair => pair[0] + pair[1]))
        if (abortAt === 'step1' || abortAt === 'step2') {
          assert.ok(samples.some(event => event.type === 'assistant/message' && event.data.interrupted && event.data.usage))
        }
        const ids = expected.map((_, index) => 'codex:codex-parent:' + (index === 0 ? 'parent' : 'followup'))
        const requestIds = () => session.snapshotEvents().filter(event => event.type === 'plugin:dsh-acp/request-usage')
          .map(event => event.data.requestId)
        assert.deepEqual(requestIds(), ids)
        const amount = await assertBilling(meter, session.id, expected)
        await recordTurnBilling(session, end, expected, amount, abortAt === 'step1')
        if (abortAt === 'step1') {
          await prompt(agent, 'Bill Codex after abort.')
          await assertBilling(meter, session.id, [firstRequest, firstRequest])
          assert.deepEqual(requestIds(), [...ids, 'codex:codex-parent:resumed'])
          await assertTrajectory(meter, session, [
            [1, 1, 'model', [], 1, [93, 17, 0]],
            [2, 1, 'model', [], 1, [93, 17, 0]],
          ])
        }
        await ctx.sessions.flush(session)
        await running.dispose()
      }

      for (const [text, remainder] of [
        ['Correct usage to 40 input, 60 cached and 0 output.', undefined],
        ['Correct usage to 90 input, 60 cached and 0 output.', [0, 0, 50]],
        ['Correct usage to 20 input, 50 cached and 10 output.', [0, 10]],
      ]) {
        const running = await ctx.agents.create({ meta: { cwd: directory }, agentOptions: live })
        const { agent } = running
        const { session } = agent
        const committed = [100, 0]
        nativeTool = { started: Promise.withResolvers(), release: Promise.withResolvers() }
        try {
          await waitForRequests(agent, 100, () => submit(agent, text))
          await nativeTool.started.promise
          await assertBilling(meter, session.id, [committed])
        } finally {
          nativeTool.release.resolve()
        }
        await agent.whenIdle()
        const events = session.snapshotEvents()
        const end = events.findLast(event => event.type === 'turn/end')
        assert.equal(end?.data.reason.kind, 'completed', text)
        assert.deepEqual(events.filter(event => event.type === 'step/start').map(event => event.data.step), [1, 2])
        const expectedRemainder = remainder?.reduce((sum, tokens) => sum + tokens, 0) ?? 0
        assert.deepEqual(events.filter(event => event.type === 'assistant/message')
          .map(event => event.data.usage?.totalTokens ?? 0), [100, expectedRemainder], text)
        const expected = remainder ? [remainder, committed] : [committed]
        const amount = await assertBilling(meter, session.id, expected)
        assert.deepEqual(usageRecords(session).map(({ step, granularity, usage }) =>
          [step, granularity, usage.totalTokens]), [
          [1, 'request', 100],
          ...(remainder ? [[2, 'prompt', expectedRemainder]] : []),
        ])
        await assertTrajectory(meter, session, [
          [1, 1, 'tool', ['fixture_wait_billing'], 1, [100, 0, 0]],
          ...(remainder ? [[1, 2, 'model', [], 1, [remainder[0], remainder[1], remainder[2] ?? 0]]] : []),
        ])
        await recordTurnBilling(session, end, expected, amount)
        await ctx.sessions.flush(session)
        await running.dispose()
      }
      unregisterNativeTool()
    }

    if (agyAgent) {
      const running = await ctx.agents.create({ meta: { cwd: directory }, agentOptions: agy })
      const { agent } = running
      const { session } = agent
      await waitForRequests(agent, 32, () => submit(agent, 'Abort AGY after two requests.'))
      await nextTick()
      agent.cancel({ kind: 'user' })
      await agent.whenIdle()
      const events = session.snapshotEvents()
      const end = events.findLast(event => event.type === 'turn/end')
      assert.equal(end?.data.reason.kind, 'aborted')
      const attempt = events.find(event => event.type === 'assistant/attempt')
      assert.ok(attempt)
      assert.equal(attemptUsage(attempt)?.totalTokens, 32)
      assert.deepEqual(events.filter(event => event.type === 'plugin:dsh-acp/request-usage')
        .map(({ data }) => [data.requestId, data.usage.totalTokens]), [
        ['agy-headless:same-conversation:1', 11], ['agy-headless:same-conversation:3', 21],
      ])
      const expected = [[30, 2]]
      const amount = await assertBilling(meter, session.id, expected)
      await recordTurnBilling(session, end, expected, amount)
      await ctx.sessions.flush(session)
      await running.dispose()
    }

    if (agyAgent) {
      const running = await ctx.agents.create({ meta: { cwd: directory }, agentOptions: agy })
      const { agent } = running
      await waitForRequests(agent, 11, () => submit(agent, 'Withdraw AGY request usage.'))
      const cleared = waitForProjection(agent, value => !value.liveRequests, () => {})
      await writeFile(join(directory, 'withdraw-agy-usage'), '')
      await cleared
      await nextTick()
      agent.cancel({ kind: 'user' })
      await agent.whenIdle()
      const events = agent.session.snapshotEvents()
      assert.equal(events.findLast(event => event.type === 'turn/end')?.data.reason.kind, 'aborted')
      const attempt = events.find(event => event.type === 'assistant/attempt')
      assert.ok(attempt)
      assert.equal(attemptUsage(attempt)?.totalTokens, 0)
      assert.equal(events.some(event => event.type === 'plugin:dsh-acp/request-usage'), false)
      await running.dispose()
    }

    const contextOnly = await ctx.agents.create({ meta: { cwd: directory }, agentOptions: noUsage })
    const beforeAbort = await waitForProjection(contextOnly.agent, value => value.cost?.amount === 0.045 && value.cost,
      () => submit(contextOnly.agent, 'Abort with cumulative usage only.'))
    assert.deepEqual(beforeAbort, { amount: 0.045, currency: 'USD' })
    contextOnly.agent.cancel({ kind: 'user' })
    await contextOnly.agent.whenIdle()
    const contextEvents = contextOnly.agent.session.snapshotEvents()
    const contextEnd = contextEvents.findLast(event => event.type === 'turn/end')
    assert.equal(contextEnd?.data.reason.kind, 'aborted')
    assert.equal(contextEvents.some(event => event.type === 'plugin:dsh-acp/request-usage'
      || (event.type === 'assistant/message' && event.data.usage)
      || (event.type === 'assistant/attempt' && attemptUsage(event))), false)
    await assertBilling(meter, contextOnly.agent.session.id, [])
    await contextOnly.dispose()

    await ctx.sessions.flush(handle.agent.session)
    await handle.dispose()
    await ctx.fiber.dispose()
    ctx = undefined
    const restarted = await boot()
    const restored = await ctx.agents.resume({ resumeSessionId: sessionId })
    await assertDetails(restarted, 2)
    await restored.dispose()
    const restoredReview = await ctx.agents.resume({ resumeSessionId: reviewSession.id })
    assert.deepEqual(restoredReview.agent.session.snapshotEvents()
      .filter(event => event.type === 'plugin:dsh-acp/request-usage').map(event => event.data), requests)
    await restoredReview.dispose()
    for (const { sessionId, expected, startSeq, endSeq, turnCost } of restoredBilling) {
      const replayed = await ctx.agents.resume({ resumeSessionId: sessionId })
      await assertBilling(restarted, sessionId, expected)
      assert.deepEqual(await restarted.getTurnCost(sessionId, startSeq, endSeq, 'USD'), turnCost)
      await replayed.dispose()
    }
  } finally {
    try {
      if (ctx) await ctx.fiber.dispose()
    } finally {
      if (previousHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previousHome
      await rm(directory, { recursive: true, force: true })
    }
  }
})
