import assert from 'node:assert/strict'
import test from 'node:test'
import { observeCodexRequestUsage } from '../../lib/acp/codex-request-usage.js'
import { PromptRequestUsage, reconciledRequests } from '../../lib/usage/request-usage.js'
import { combinePromptUsage, completedRequestUsage, subtractPromptUsage, turnUsage } from '../../lib/usage/tokens.js'

const first = {
  requestId: 'first',
  granularity: 'request',
  usage: { inputTokens: 80, cachedReadTokens: 20, outputTokens: 10, thoughtTokens: 3, totalTokens: 110 },
  tools: [{ id: 'operation', name: 'exec_command', kind: 'execute' }],
}
const second = {
  requestId: 'second',
  granularity: 'request',
  usage: { inputTokens: 80, cachedReadTokens: 40, outputTokens: 15, thoughtTokens: 4, totalTokens: 135 },
}
const summary = turnUsage({
  inputTokens: 160, cachedReadTokens: 60, cachedWriteTokens: 0, outputTokens: 25, thoughtTokens: 7, totalTokens: 245,
})

test('admit complete usage records with distinct identities and preserve tool attribution', () => {
  const requests = reconciledRequests({ stopReason: 'end_turn', requests: [first, second] }, summary)
  assert.deepEqual(requests.map(({ request, usage }) => [request.requestId, usage.totalTokens]), [['first', 110], ['second', 135]])
  assert.deepEqual(requests[0].request.tools, first.tools)
  const repeatedUsage = { ...first, requestId: second.requestId }
  const repeatedSummary = turnUsage({
    inputTokens: 160, cachedReadTokens: 40, outputTokens: 20, thoughtTokens: 6, totalTokens: 220,
  })
  assert.equal(reconciledRequests({ stopReason: 'end_turn', requests: [first, repeatedUsage] }, repeatedSummary).length, 2)
})

test('fall back to the turn summary when IDs repeat or individual buckets disagree', () => {
  const reconcile = requests => reconciledRequests({ stopReason: 'end_turn', requests }, summary)
  assert.equal(reconcile([first]), undefined)
  assert.equal(reconcile([first, { ...second, requestId: first.requestId }]), undefined)
  assert.equal(reconcile([first, { ...second, usage: { ...second.usage, thoughtTokens: 5 } }]), undefined)
  assert.equal(reconcile([first, { ...second, usage: { ...second.usage, inputTokens: 81, cachedReadTokens: 39 } }]), undefined)
})

test('each step bills only its share of a cumulative prompt, including cache and reasoning', () => {
  const committed = completedRequestUsage([first]).total
  const remaining = subtractPromptUsage(summary, committed)
  assert.deepEqual(remaining, { ...turnUsage(second.usage), cacheWriteTokens: 0 })
  assert.deepEqual(combinePromptUsage(committed, remaining), summary)
})

test('withdrawn, duplicate and lower usage samples cannot produce negative increments', () => {
  const committed = completedRequestUsage([first, second]).total
  for (const observed of [[], [first, first], [first]]) {
    assert.equal(subtractPromptUsage(completedRequestUsage(observed)?.total, committed), undefined)
  }
  assert.equal(subtractPromptUsage({ inputTokens: 4, outputTokens: 20, totalTokens: 24 }, committed), undefined)
})

test('reclassified cached inputs are bounded by the net input increment', () => {
  const committed = { inputTokens: 100, outputTokens: 0, totalTokens: 100 }
  const reclassified = { inputTokens: 40, cacheReadTokens: 60, outputTokens: 0, totalTokens: 100 }
  assert.equal(subtractPromptUsage(reclassified, committed), undefined)
  const withGrowth = { ...reclassified, inputTokens: 90, totalTokens: 150 }
  assert.deepEqual(subtractPromptUsage(withGrowth, committed), {
    inputTokens: 0, cacheReadTokens: 50, outputTokens: 0, totalTokens: 50,
  })

  const cached = { ...committed, inputTokens: 0, cacheReadTokens: 100 }
  const withWrite = { inputTokens: 20, cacheReadTokens: 50, cacheWriteTokens: 80, outputTokens: 0, totalTokens: 150 }
  assert.deepEqual(subtractPromptUsage(withWrite, cached), {
    inputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 30, outputTokens: 0, totalTokens: 50,
  })
})

test('input and output increments settle independently', () => {
  const lowerInput = { inputTokens: 70, outputTokens: 50, reasoningTokens: 30, totalTokens: 120 }
  assert.deepEqual(subtractPromptUsage(lowerInput, { inputTokens: 100, outputTokens: 0, totalTokens: 100 }), {
    inputTokens: 0, outputTokens: 50, reasoningTokens: 30, totalTokens: 50,
  })
  const committed = { inputTokens: 100, outputTokens: 30, reasoningTokens: 10, totalTokens: 130 }
  const lowerOutput = { inputTokens: 120, outputTokens: 20, reasoningTokens: 10, totalTokens: 140 }
  assert.deepEqual(subtractPromptUsage(lowerOutput, committed), {
    inputTokens: 20, outputTokens: 0, reasoningTokens: 0, totalTokens: 20,
  })
})

test('reasoning is bounded by output even before any usage has been committed', () => {
  const usage = { inputTokens: 10, outputTokens: 2, totalTokens: 12 }
  const expected = { ...usage, reasoningTokens: 2 }
  assert.deepEqual(turnUsage({ ...usage, thoughtTokens: 5 }), expected)
  assert.deepEqual(subtractPromptUsage({ ...usage, reasoningTokens: 5 }), expected)
})

test('reclassified reasoning is bounded by the remaining output tokens', () => {
  const committed = { inputTokens: 80, outputTokens: 20, reasoningTokens: 0, totalTokens: 100 }
  const reclassified = { ...committed, reasoningTokens: 10 }
  assert.equal(subtractPromptUsage(reclassified, committed), undefined)
  assert.deepEqual(subtractPromptUsage({ ...reclassified, outputTokens: 25, totalTokens: 105 }, committed), {
    inputTokens: 0, outputTokens: 5, reasoningTokens: 5, totalTokens: 5,
  })
})

const readRequest = { ...first, tools: [{ id: 'acp-read', kind: 'read' }] }
const bashRequest = { ...second, tools: [{ id: 'acp-bash', kind: 'execute' }] }
const reply = { requestId: 'reply', granularity: 'request', usage: { inputTokens: 20, outputTokens: 6, totalTokens: 26 } }
const all = [readRequest, bashRequest, reply]
const turnSummary = {
  inputTokens: 180, cachedReadTokens: 60, cachedWriteTokens: 0, outputTokens: 31, thoughtTokens: 7, totalTokens: 271,
}
const entries = requests => completedRequestUsage(requests).requests

function recording() {
  const records = new Map()
  const forStep = step => Object.assign((request, usage) => {
    assert.equal(records.has(request.requestId), false)
    records.set(request.requestId, { step, usage })
  }, { recorded: requestId => records.get(requestId)?.usage })
  return { records, forStep }
}

test('each bridge handoff commits its request IDs to the step, and final settlement bills the reply', () => {
  const ledger = new PromptRequestUsage()
  const { records, forStep } = recording()
  const step1 = ledger.atBridge(entries([readRequest]), 'acp-read', forStep(1))
  assert.equal(step1.pending.total.totalTokens, 110)
  ledger.commit(step1.pending.requests, forStep(1))
  const step2 = ledger.atBridge(entries([readRequest, bashRequest]), 'acp-bash', forStep(2))
  assert.equal(step2.pending.total.totalTokens, 135)
  ledger.commit(step2.pending.requests, forStep(2))
  assert.equal(ledger.atBridge(entries(all), 'acp-bash', forStep(3)).handled, true)
  assert.equal(ledger.atBridge(entries(all), 'acp-bash', forStep(3)).pending, undefined)
  const { requests } = ledger.settle({ stopReason: 'end_turn', requests: all, usage: turnSummary }, undefined, forStep(3))
  assert.equal(requests.total.totalTokens, 26)
  ledger.commit(requests.requests, forStep(3))
  assert.deepEqual([...records].map(([id, { step, usage }]) => [id, step, usage.totalTokens]), [
    ['first', 1, 110], ['second', 2, 135], ['reply', 3, 26],
  ])
})

test('after an unavailable bridge sample, late requests cannot be assigned to an unrelated handoff', () => {
  const ledger = new PromptRequestUsage()
  assert.equal(ledger.atBridge([], 'acp-read').pending, undefined)
  ledger.missedBridge = true
  assert.equal(ledger.atBridge(entries([readRequest]), 'acp-bash').pending, undefined)
  assert.equal(ledger.atBridge(entries([readRequest]), undefined).pending, undefined)
  assert.equal(ledger.atBridge(entries([readRequest, { ...bashRequest, tools: readRequest.tools }]), 'acp-read').pending, undefined)
  const bash = ledger.atBridge(entries([readRequest, bashRequest]), 'acp-bash')
  assert.deepEqual(bash.pending.requests.map(({ request }) => request.requestId), ['second'])
  ledger.commit(bash.pending.requests)
  assert.deepEqual(ledger.settle({ stopReason: 'end_turn', requests: all, usage: turnSummary }).requests.requests
    .map(({ request }) => request.requestId), ['first', 'reply'])
})

test('fallback bills only the uncommitted portion and rejects changed usage under a committed ID', () => {
  const ledger = new PromptRequestUsage()
  ledger.commit(entries([readRequest, bashRequest]))
  const settled = response => ledger.settle({ stopReason: 'end_turn', ...response })
  const remainder = turnUsage(reply.usage)
  assert.deepEqual(settled({
    requests: [readRequest, readRequest, reply], usage: turnSummary,
  }).usage, { ...remainder, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 })
  const correctedRead = { ...readRequest, usage: { ...readRequest.usage, inputTokens: 81, totalTokens: 111 } }
  const correctedReply = { ...reply, usage: { ...reply.usage, inputTokens: 19, totalTokens: 25 } }
  assert.deepEqual(settled({
    requests: [correctedRead, bashRequest, correctedReply], usage: turnSummary,
  }).usage, { ...remainder, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 })
  assert.equal(settled({
    requests: [readRequest], usage: { inputTokens: 60, outputTokens: 10, totalTokens: 70 },
  }).usage, undefined)
})

test('cancelled settlement and summary fallback on retry exclude already recorded request IDs', () => {
  const { records, forStep } = recording()
  new PromptRequestUsage().commit(entries([readRequest]), forStep(1))
  const retry = new PromptRequestUsage()
  const log = forStep(2)
  assert.equal(retry.pending(entries([readRequest]), log), undefined)
  const cancelled = retry.settle({ stopReason: 'cancelled', requests: [readRequest, bashRequest] }, undefined, log)
  assert.equal(cancelled.requests.total.totalTokens, 135)
  assert.deepEqual(cancelled.requests.requests.map(({ request }) => request.requestId), ['second'])
  const mismatch = retry.settle({
    stopReason: 'cancelled', requests: [readRequest, readRequest], usage: turnSummary,
  }, undefined, log)
  assert.equal(mismatch.usage.totalTokens, 161)
  assert.equal(records.get(readRequest.requestId).step, 1)
})

test('an ACP handoff resamples after a stale scan and waits for the completed bridge request', async t => {
  const beginning = Promise.withResolvers()
  const published = []
  const signal = new AbortController()
  let reads = 0
  const live = observeCodexRequestUsage({
    async read() {
      reads++
      if (reads === 1) return beginning.promise
      return reads === 2 ? [readRequest] : [readRequest, bashRequest]
    },
  }, () => undefined, requests => published.push(requests), signal.signal)
  t.after(() => live.close())
  void live.sample()
  const handoff = live.sampleForTool(() => published.at(-1)?.some(({ requestId }) => requestId === 'second'))
  beginning.resolve([readRequest])
  await handoff
  assert.equal(reads, 3)
  assert.deepEqual(published.at(-1), [readRequest, bashRequest])
  signal.abort()
  await live.sampleForTool(() => false)
  assert.equal(reads, 3)
})

test('cancelling before tool delivery suppresses the in-flight sample', async t => {
  const started = Promise.withResolvers()
  const result = Promise.withResolvers()
  const signal = new AbortController()
  const published = []
  const live = observeCodexRequestUsage({
    read: (_tools, sampleSignal) => {
      started.resolve(sampleSignal)
      return result.promise
    },
  }, () => undefined, requests => published.push(requests), signal.signal)
  t.after(() => live.close())
  const handoff = live.sampleForTool(() => false)
  const sampleSignal = await started.promise
  signal.abort()
  assert.equal(sampleSignal.aborted, true)
  result.resolve([readRequest])
  await handoff
  assert.deepEqual(published, [])
})
