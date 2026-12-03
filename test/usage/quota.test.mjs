import assert from 'node:assert/strict'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AgyQuotaCache, readAgyQuota } from '../../lib/acp/agy-quota.js'
import { findGeminiSummary, parseAgyUsageOutput, quotaTone } from '../../lib/usage/quota.js'
import { useDshHost } from '../fixtures/dsh-host.mjs'

const hostLocation = process.env.DSH_ACP_TEST_HOST

const sampleAgyJson = JSON.stringify({
  conversation_id: '',
  status: 'SUCCESS',
  response: 'Gemini Models\tWeekly Limit Remaining\t79%\t2026-12-08T06:09:34Z\n',
  duration_seconds: 0,
  num_turns: 0,
  command: {
    name: 'usage',
    data: {
      description: 'Within each group, models share a weekly limit and a 5-hour limit.',
      groups: [
        {
          name: 'Gemini Models',
          description: 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen',
          buckets: [
            {
              id: 'gemini-weekly',
              name: 'Weekly Limit Remaining',
              description: 'You have used some of your weekly limit, it will fully refresh in 6 days, 4 hours.',
              window: 'weekly',
              remaining_fraction: 0.7947192192077637,
              reset_time: '2026-12-08T06:09:34Z',
            },
            {
              id: 'gemini-5h',
              name: 'Five Hour Limit Remaining',
              description: 'You have used some of your 5-hour limit, it will fully refresh in 3 hours, 16 minutes.',
              window: '5h',
              remaining_fraction: 0.7078819870948792,
              reset_time: '2026-12-02T05:24:15Z',
            },
          ],
        },
        {
          name: 'Claude and GPT models',
          description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
          buckets: [
            {
              id: '3p-weekly',
              name: 'Weekly Limit Remaining',
              description: 'You have used some of your weekly limit, it will fully refresh in 5 days, 5 hours.',
              window: 'weekly',
              remaining_fraction: 0.5,
              reset_time: '2026-12-07T07:31:32Z',
            },
            {
              id: '3p-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 1,
              reset_time: '1970-01-01T00:00:00Z',
            },
          ],
        },
      ],
    },
  },
})

test('parseAgyUsageOutput normalizes buckets, orders 5h before weekly, strips epoch reset_time, and extracts Gemini summary', () => {
  const view = parseAgyUsageOutput(sampleAgyJson, 'acp-agy', 1_764_640_000_000)
  assert.equal(view.provider, 'acp-agy')
  assert.equal(view.fetchedAt, 1_764_640_000_000)
  assert.equal(view.groups.length, 2)
  assert.deepEqual(view.groups[0].models, ['Gemini 4 Neon', 'Gemini 4 Carbon', 'Gemini 4 Hydrogen'])
  assert.deepEqual(view.groups[0].buckets.map(b => b.id), ['gemini-5h', 'gemini-weekly'])
  assert.equal(view.groups[0].buckets[0].remainingPercent, 71)
  assert.equal(view.groups[0].buckets[1].remainingPercent, 79)
  assert.equal(view.groups[0].buckets[0].resetTime, '2026-12-02T05:24:15.000Z')

  assert.deepEqual(view.groups[1].models, ['Claude Opus 5.5', 'Claude Sonnet 5.5'])
  assert.deepEqual(view.groups[1].buckets.map(b => b.id), ['3p-5h', '3p-weekly'])
  assert.equal(view.groups[1].buckets[0].remainingPercent, 100)
  assert.equal(view.groups[1].buckets[0].resetTime, undefined)
  assert.equal(view.groups[1].buckets[1].remainingPercent, 50)

  const summary = findGeminiSummary(view)
  assert.equal(summary.group?.name, 'Gemini Models')
  assert.equal(summary.fiveHour?.remainingPercent, 71)
  assert.equal(summary.weekly?.remainingPercent, 79)

  assert.equal(quotaTone(5), 'critical')
  assert.equal(quotaTone(0), 'critical')
  assert.equal(quotaTone(6), 'warning')
  assert.equal(quotaTone(20), 'warning')
  assert.equal(quotaTone(21), 'normal')

  assert.throws(() => parseAgyUsageOutput(JSON.stringify({ status: 'ERROR', error: 'not logged in' }), 'acp-agy'), /not logged in/)
})

test('AgyQuotaCache coalesces concurrent fetches, respects TTL, refresh, and in-flight invalidation', async () => {
  let clock = 10_000
  let calls = 0
  let releaseFirst
  const firstPending = new Promise(resolve => { releaseFirst = resolve })
  const makeView = percent => ({
    provider: 'acp-agy',
    fetchedAt: clock,
    groups: [{
      name: 'Gemini Models',
      buckets: [{ id: 'gemini-5h', name: 'Five Hour', window: '5h', remainingFraction: percent / 100, remainingPercent: percent }],
    }],
  })
  const cache = new AgyQuotaCache(5_000, async () => {
    calls += 1
    const current = calls
    if (current === 1) await firstPending
    return makeView(100 - current * 10)
  }, 60_000, () => clock)

  const config = { id: 'agy', command: 'agy', args: ['acp'], env: {}, tools: true, contextWindows: {} }
  const p1 = cache.get('acp-agy', config)
  const p2 = cache.get('acp-agy', config)
  releaseFirst()
  const [v1, v2] = await Promise.all([p1, p2])
  assert.equal(calls, 1)
  assert.equal(v1.groups[0].buckets[0].remainingPercent, 90)
  assert.equal(v2.groups[0].buckets[0].remainingPercent, 90)

  // Cached hit within TTL.
  clock += 30_000
  const v3 = await cache.get('acp-agy', config)
  assert.equal(calls, 1)
  assert.equal(v3.groups[0].buckets[0].remainingPercent, 90)

  // Explicit refresh bypasses cache.
  const v4 = await cache.get('acp-agy', config, { refresh: true })
  assert.equal(calls, 2)
  assert.equal(v4.groups[0].buckets[0].remainingPercent, 80)

  // Invalidate forces next non-refresh read to refetch.
  cache.invalidate('acp-agy')
  const v5 = await cache.get('acp-agy', config)
  assert.equal(calls, 3)
  assert.equal(v5.groups[0].buckets[0].remainingPercent, 70)

  // TTL expiry forces refetch.
  clock += 61_000
  const v6 = await cache.get('acp-agy', config)
  assert.equal(calls, 4)
  assert.equal(v6.groups[0].buckets[0].remainingPercent, 60)
})

test('readAgyQuota runs the configured agy executable with --print /usage --output-format json', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-acp-agy-quota-'))
  try {
    const fakeAgy = join(dir, 'agy')
    await writeFile(fakeAgy, [
      '#!/usr/bin/env node',
      'const args = process.argv.slice(2);',
      'if (args.join(" ") !== "--print /usage --output-format json") {',
      '  console.error("unexpected args:", args);',
      '  process.exit(2);',
      '}',
      `process.stdout.write(${JSON.stringify(sampleAgyJson)});`,
      '',
    ].join('\n'))
    await chmod(fakeAgy, 0o755)
    const view = await readAgyQuota({
      id: 'agy',
      command: fakeAgy,
      args: ['acp', '--dangerously-skip-permissions'],
      env: {},
      tools: true,
      contextWindows: {},
    }, 'acp-agy', 10_000)
    assert.equal(view.groups.length, 2)
    assert.equal(findGeminiSummary(view).fiveHour?.remainingPercent, 71)
    assert.equal(findGeminiSummary(view).weekly?.remainingPercent, 79)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('AcpQuotaController uses the selected backend quota capability and preserves the remote response contract', {
  skip: !hostLocation && 'Set DSH_ACP_TEST_HOST to the absolute path to the installed DSH package.json',
}, async () => {
  const stock = useDshHost(hostLocation)
  const { Context } = await stock('cordis')
  const { AcpQuotaController } = await import('../../lib/dsh/quota-controller.js')
  const { optionRemote } = await import('../../lib/dsh/options-remote.js')

  const ctx = new Context()
  const agyConfig = { id: 'agy', command: '/usr/local/bin/agy', args: ['acp'], env: {}, tools: true, contextWindows: {} }
  const otherView = { provider: 'acp-other', fetchedAt: 1_764_640_000_000, groups: [] }
  let agyReads = 0
  const otherReads = []
  let currentModel = { provider: 'acp-agy', model: 'gemini-4-neon' }
  const fakeAgent = { model: { current: () => currentModel } }
  const cache = new AgyQuotaCache(5_000, async (_config, provider) => {
    agyReads += 1
    return parseAgyUsageOutput(sampleAgyJson, provider, 1_764_640_000_000 + agyReads)
  })
  const quotas = new Map([
    ['acp-agy', {
      read: (refresh, signal) => cache.get('acp-agy', agyConfig, { refresh }, signal),
      invalidate: () => cache.invalidate('acp-agy'),
    }],
    ['acp-other', {
      async read(refresh, signal) {
        signal.throwIfAborted()
        otherReads.push({ refresh, signal })
        if (refresh) throw new Error('Backend failed at file:///private/quota.log with token test-secret')
        return otherView
      },
      invalidate() {},
    }],
  ])

  try {
    const controller = new AcpQuotaController(ctx, {
      quotaFor: provider => quotas.get(provider),
    })

    const ac = new AbortController()
    const first = await controller.get(fakeAgent, false, ac.signal)
    assert.ok(first)
    assert.equal(first.provider, 'acp-agy')
    assert.equal(agyReads, 1)
    const resultCodec = optionRemote.methods['acpQuota/get'].result.create()
    assert.deepEqual(resultCodec.parse(first), first)

    const second = await controller.get(fakeAgent, false, ac.signal)
    assert.equal(agyReads, 1)
    assert.equal(second?.fetchedAt, first.fetchedAt)

    const refreshed = await controller.get(fakeAgent, true, ac.signal)
    assert.equal(agyReads, 2)
    assert.notEqual(refreshed?.fetchedAt, first.fetchedAt)

    currentModel = { provider: 'acp-other', model: 'other-model' }
    const other = await controller.get(fakeAgent, false, ac.signal)
    assert.deepEqual(other, otherView)
    assert.deepEqual(resultCodec.parse(other), otherView)
    await assert.rejects(controller.get(fakeAgent, true, ac.signal), {
      code: 'dsh-acp/quota-unavailable',
      message: 'Quota service unavailable',
    })
    assert.deepEqual(otherReads.map(read => read.refresh), [false, true])
    for (const { signal } of otherReads) assert.equal(signal, ac.signal)

    const abortReason = new Error('Quota request cancelled')
    await assert.rejects(
      controller.get(fakeAgent, false, AbortSignal.abort(abortReason)),
      error => error === abortReason,
    )

    currentModel = { provider: 'acp-codex', model: 'gpt-6.2-sol' }
    assert.equal(await controller.get(fakeAgent, false, ac.signal), null)
    currentModel = { provider: 'deepseek', model: 'deepseek-chat' }
    assert.equal(await controller.get(fakeAgent, false, ac.signal), null)
    currentModel = undefined
    assert.equal(await controller.get(fakeAgent, false, ac.signal), null)
    assert.equal(resultCodec.parse(null), null)
    assert.equal(agyReads, 2)
  } finally {
    await ctx.fiber.dispose()
  }
})
