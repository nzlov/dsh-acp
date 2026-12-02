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
    const noUsage = { provider: 'acp-late-usage', model: 'late-usage-model' }

    const boot = async () => {
      ctx = new Context()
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
      await ctx.plugin(ACP, { agents: ['codex', 'late-usage'].map(id => ({
        id, command: process.execPath, args: [fixture, id, directory], cwd: directory, tools: false,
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
    await meter.updateConfig({
      priceOverrides: { [route]: '__custom__' },
      prices: { custom: { [route]: { currency: 'USD', cacheMiss: 2, cacheHit: 1, output: 4 } } },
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

    const other = await ctx.agents.create({ meta: { cwd: directory }, agentOptions: noUsage })
    await prompt(other.agent, 'context usage and cumulative cost only')
    assert.equal((await meter.getSessionBilling({ sessionId: other.agent.session.id })).totalCalls, 0)
    const recordedUsage = other.agent.session.snapshotEvents().find(event => event.type === 'assistant/message')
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
