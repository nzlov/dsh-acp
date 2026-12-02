import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire, registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import { useDshHost } from '../fixtures/dsh-host.mjs'

const hostLocation = process.env.DSH_ACP_TEST_HOST
const costMeterLocation = process.env.DSH_ACP_TEST_COST_METER
const fixture = fileURLToPath(new URL('../fixtures/mock-acp.mjs', import.meta.url))

test('DSH cost details account for each reported ACP turn once', {
  skip: (!hostLocation || !costMeterLocation) && 'Set DSH_ACP_TEST_HOST and DSH_ACP_TEST_COST_METER to the installed package.json paths',
  timeout: 30_000,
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
    const costMeter = await import(pathToFileURL(requireCostMeter.resolve('dsh-cost-meter')).href)
    const model = { provider: 'acp-codex', model: 'codex-model' }
    const alias = { provider: 'acp-codex-alias', model: 'codex-model' }
    const noUsage = { provider: 'acp-late-usage', model: 'late-usage-model' }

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
      await ctx.plugin(ACP, { agents: ['codex', 'codex-alias', 'late-usage'].map(id => ({
        id, command: process.execPath, args: [fixture, id === 'codex-alias' ? 'codex' : id, directory, 'billing'],
        cwd: directory, tools: false,
      })) }).await()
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
    const price = { currency: 'USD', cacheMiss: 2, cacheHit: 1, output: 4 }
    await meter.updateConfig({
      priceOverrides: { [route]: '__custom__', [aliasRate]: '__custom__' },
      prices: { custom: { [route]: price, [aliasRate]: price } },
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
