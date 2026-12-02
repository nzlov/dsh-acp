import assert from 'node:assert/strict'
import test from 'node:test'
import { reconciledRequests } from '../../lib/usage/request-usage.js'
import { turnUsage } from '../../lib/usage/tokens.js'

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
