import assert from 'node:assert/strict'
import test from 'node:test'
import { reconciledRequests } from '../../lib/usage/request-usage.js'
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
