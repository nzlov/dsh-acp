import assert from 'node:assert/strict'
import test from 'node:test'
import { buildPrompt, prefixHash, resumeFrom } from '../lib/history.js'
import { turnUsage } from '../lib/stream.js'

const text = value => [{ type: 'text', text: value }]
const user = (id, value) => ({ id, role: 'user', source: { kind: 'user' }, content: text(value) })

test('handoff keeps old tool results as context and submits the current input once', async () => {
  const previousTool = {
    id: 't1', role: 'tool', source: { kind: 'tool', name: 'fixture_echo', callId: 'native-call-id' },
    content: text('previous-tool-result'),
  }
  const request = {
    sessionId: 'session-fixture', provider: 'acp-agy', model: 'model',
    system: 'fixture system',
    messages: [user('u1', 'old user turn'), previousTool, user('u2', 'current user turn')],
  }
  const noImage = () => assert.fail('no image expected')
  const prompt = await buildPrompt(request, 0, new Set(['u2']), false, noImage, AbortSignal.timeout(100))
  assert.deepEqual(prompt.at(-1), { type: 'text', text: 'current user turn' })
  assert.match(prompt[0].text, /previous-tool-result/)
  assert.match(prompt[0].text, /native-call-id/)
  assert.match(prompt[0].text, /fixture system/)
  assert.doesNotMatch(prompt[0].text, /current user turn/)
})

test('a binding only resumes a matching committed DSH prefix in its original session', () => {
  const key = { dshSessionId: 'session-fixture', cwd: '/tmp', backend: 'fingerprint' }
  const request = { provider: 'acp-codex', model: 'model', messages: [user('u1', 'old input')] }
  const prefix = prefixHash(request)
  const previousAssistant = {
    id: 'a1', role: 'assistant', content: text('old reply'),
    source: { kind: 'model', provider: 'acp-codex', model: 'model', replayState: { response: {
      kind: 'dsh-acp', version: 1, stopReason: 'end_turn', updates: [],
      binding: { ...key, remoteSessionId: 'remote-id', prefix },
    } } },
  }
  const next = { ...request, messages: [...request.messages, previousAssistant, user('u2', 'next')] }
  assert.deepEqual(resumeFrom(next, key, 'a1'), { id: 'remote-id', after: 2 })
  assert.equal(resumeFrom(next, { ...key, dshSessionId: 'fork' }, 'a1'), undefined)
  assert.equal(resumeFrom(next, key, undefined), undefined)
  assert.equal(resumeFrom({ ...next, provider: 'acp-agy' }, key, 'a1'), undefined)
  assert.equal(resumeFrom({ ...next, messages: [user('u1', 'rewritten'), ...next.messages.slice(1)] }, key, 'a1'), undefined)
})

test('use reported turn tokens without double counting cached tokens or fabricating absent usage', () => {
  assert.deepEqual(turnUsage({
    inputTokens: 120, cachedReadTokens: 100, cachedWriteTokens: 5, outputTokens: 40, thoughtTokens: 30, totalTokens: 160,
  }), { inputTokens: 15, cacheReadTokens: 100, cacheWriteTokens: 5, outputTokens: 40, reasoningTokens: 30, totalTokens: 160 })
  assert.deepEqual(turnUsage({
    inputTokens: 40, cachedReadTokens: 200, cachedWriteTokens: 0, outputTokens: 80, thoughtTokens: 24, totalTokens: 320,
  }), { inputTokens: 40, cacheReadTokens: 200, cacheWriteTokens: 0, outputTokens: 80, reasoningTokens: 24, totalTokens: 320 })
  assert.equal(turnUsage(undefined), undefined)
  assert.equal(turnUsage({ inputTokens: 2, cachedReadTokens: 10, outputTokens: 1 }), undefined)
})
