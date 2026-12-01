import assert from 'node:assert/strict'
import test from 'node:test'
import { fileHandleText } from '@deepseek-ai/dsh-llm'
import { buildContinuationPrompt, prefixHash, resumeFrom } from '../lib/history.js'
import { turnUsage } from '../lib/stream.js'

const text = value => [{ type: 'text', text: value }]
const user = (id, value) => ({ id, role: 'user', source: { kind: 'user' }, content: text(value) })

test('handoff preserves user quotes by ID and keeps the current inputs intact', async () => {
  const repeated = 'Keep the existing API.'
  const declined = 'Do not change the deployment configuration.'
  const pending = 'Approval of the release remains pending.'
  const from = (id, kind, value) => ({ ...user(id, value), source: { kind } })
  const childResult = from('child', 'subagent-settled', 'The fixture passed the local check.')
  const current = user('new', 'Continue with the original request.')
  const request = {
    sessionId: 'session-fixture', provider: 'acp-agy', model: 'model',
    messages: [
      user('u1', repeated), user('u2', repeated), user('u2', repeated), user('u3', declined),
      { id: 't1', role: 'tool', source: { kind: 'tool', name: 'fixture_echo', callId: 'native-call-id' },
        content: text('previous-tool-result'.repeat(60_000)) },
      { id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'acp-codex', model: 'model' },
        content: text(pending + ' See reports/build.txt.') },
      from('i1', 'runtime-context', 'old runtime context'),
      from('i2', 'subagent-settled', 'old completion notice'),
      childResult, childResult, current,
    ],
  }
  const noImage = () => assert.fail('no image expected')
  const policy = { kind: 'handoff', after: 0, currentInputIds: new Set([childResult.id, current.id]) }
  const build = (options = policy) => buildContinuationPrompt(request, options, false, noImage, AbortSignal.timeout(100))
  const [handoff, ...input] = await build()
  assert.match(handoff.text, /^DSH 会话交接/)
  assert.match(handoff.text, /session-fixture/)
  assert.equal(handoff.text.split(repeated).length - 1, 2)
  assert.ok(handoff.text.includes(declined))
  assert.ok(handoff.text.includes(pending))
  assert.ok(handoff.text.includes('reports/build.txt'))
  assert.doesNotMatch(handoff.text, /previous-tool-result|old runtime context|old completion notice/)
  assert.deepEqual(input, [...childResult.content, ...current.content])
  assert.deepEqual(await build({ ...policy, fits: blocks => blocks.length <= input.length }), input)
})

test('handoff preserves key constraints from a native DSH compact checkpoint', async () => {
  const pending = '签收仍待值班同意。'
  const declined = '不要切换存储后端。'
  const checkpoint = {
    id: 'checkpoint', role: 'user', source: { kind: 'compact-checkpoint', compactionId: 'compaction-fixture' },
    content: [
      ...text('This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. Treat the captured context as established background and build on it without restating it. Continue the task directly from the messages that follow, without acknowledging this checkpoint.\n\n<compacted-summary>'),
      ...text(`## Pending Jobs\n- ${pending}\n\n## Critical Context\n- ${declined}`),
      ...text('</compacted-summary>'),
    ],
  }
  const current = user('new', '继续完成本地检查。')
  const request = {
    sessionId: 'session-fixture', provider: 'acp-agy', model: 'model', messages: [checkpoint, current],
  }
  const [handoff, ...input] = await buildContinuationPrompt(request,
    { kind: 'handoff', after: 0, currentInputIds: new Set([current.id]) }, false,
    () => assert.fail('no image expected'), AbortSignal.timeout(100))

  assert.ok(handoff.text.includes(pending))
  assert.ok(handoff.text.includes(declined))
  assert.deepEqual(input, current.content)
})

test('handoff keeps older constraints and open work through longer, newer history', async () => {
  const constraints = '发布仍待用户审批。不要回滚。'
  const pending = '兼容性验收仍待业务方确认。'
  const suggestion = '考虑先回滚。'
  const current = user('new', '继续验收。\n保留原来的输出格式。')
  const reply = (id, value) => ({
    id, role: 'assistant', source: { kind: 'model', provider: 'acp-codex', model: 'model' }, content: text(value),
  })
  const request = {
    sessionId: 'session-fixture', provider: 'acp-agy', model: 'model',
    messages: [
      user('constraints', constraints),
      reply('pending', pending),
      user('details', '近期检查记录。'.repeat(380)),
      ...Array.from({ length: 8 }, (_, index) => reply(`update-${index}`, `已检查第 ${index + 1} 项。`)),
      reply('suggestion', suggestion),
      current,
    ],
  }
  const [handoff, ...input] = await buildContinuationPrompt(request,
    { kind: 'handoff', after: 0, currentInputIds: new Set([current.id]) }, false,
    () => assert.fail('no image expected'), AbortSignal.timeout(100))

  assert.ok(handoff.text.includes(constraints))
  assert.ok(handoff.text.includes(pending))
  assert.ok(!handoff.text.includes(suggestion))
  assert.deepEqual(input, current.content)
})

test('handoff uses the native and PTC delegation receipts and original tool attachments', async () => {
  const tool = (callId, value, isError = false) => ({
    id: `result-${callId}`, role: 'tool', toolCallId: callId, source: { kind: 'tool', callId }, content: text(value), isError,
  })
  const direct = tool('direct', 'started subagent reviewer')
  const hidden = tool('hidden', 'started subagent shadowed')
  const rejected = tool('rejected', 'failed to start another agent', true)
  const ptc = tool('ptc', 'raw program output')
  const report = { name: 'inspection-report.txt', attachmentId: `sha256:${'a'.repeat(64)}`, bytes: 512 }
  const projected = tool('artifact', fileHandleText(report, '/work/inspection-report.txt'))
  const result = { ...projected, content: [{ type: 'file', attachment: report }] }
  const childResult = {
    ...user('settled', 'Inspection confirmed; release remains pending.'), source: { kind: 'subagent-settled' },
  }
  const sessionEvents = [
    ...[direct, hidden, rejected].flatMap((message, index) => [
      { type: 'tool/call', data: { callId: message.toolCallId, name: 'subagent' } },
      { type: 'tool/result', data: { message, meta: { kind: 'activation', name: ['reviewer', 'shadowed', 'failed-child'][index] } } },
    ]),
    { type: 'tool/ptc-dispatch', data: { rootCallId: ptc.toolCallId, name: 'subagent_fork', isError: false,
      meta: { kind: 'activation', name: 'investigator' }, arguments: { prompt: 'private delegation body' } } },
    { type: 'tool/ptc-dispatch', data: { rootCallId: ptc.toolCallId, name: 'subagent', isError: true,
      meta: { kind: 'activation', name: 'failed-ptc-child' } } },
  ]
  const request = {
    sessionId: 'session-fixture', provider: 'acp-agy', model: 'model', messages: [direct, rejected, ptc, projected, childResult],
  }
  const [handoff, ...input] = await buildContinuationPrompt(request, {
    kind: 'handoff', after: 0, currentInputIds: new Set([childResult.id]), interruptedTurn: 17,
    originalMessages: [result, hidden], sessionEvents,
  }, false, () => assert.fail('no image expected'), AbortSignal.timeout(100))

  assert.match(handoff.text, /第 17 轮执行结果未知。继续前先核对原 DSH 会话记录。/)
  assert.match(handoff.text, /DSH 已启动子代理 reviewer。/)
  assert.match(handoff.text, /DSH 已启动子代理 investigator。/)
  assert.ok(handoff.text.includes(`产物 ${report.name} (${report.attachmentId})`))
  assert.doesNotMatch(handoff.text, /shadowed|failed-child|failed-ptc-child|started subagent|private delegation body|raw program output|verbatim read-only copy/)
  assert.deepEqual(input, childResult.content)
})

test('native continuation sends each unconfirmed input once, including current attachments', async () => {
  const attachment = { attachmentId: 'image-current', name: 'current.png', mediaType: 'image/png', width: 1, height: 1, bytes: 1 }
  const acknowledged = user('u1', 'Verify the current result.')
  const resent = user('u2', acknowledged.content[0].text)
  const current = { ...user('u3', 'Describe this image.'), content: [...text('Describe this image.'), { type: 'image', attachment }] }
  const request = {
    sessionId: 'session-fixture', provider: 'acp-codex', model: 'model',
    messages: [acknowledged, acknowledged, resent, resent, current],
  }
  const reads = []
  const blocks = await buildContinuationPrompt(request, { kind: 'resume', after: 1, currentInputIds: new Set([current.id]) }, true,
    async ref => { reads.push(ref); return { ref, data: Buffer.from([0]) } }, AbortSignal.timeout(100))
  assert.deepEqual(reads, [attachment])
  assert.deepEqual(blocks, [...resent.content, current.content[0], { type: 'image', mimeType: 'image/png', data: 'AA==' }])
})

test('native continuation filters explicit confirmations independently of the history offset', async () => {
  const priorOnly = user('prior-only', 'Before the continuation offset.')
  const unconfirmed = user('unconfirmed', 'An input that was never submitted.')
  const confirmed = user('confirmed', 'An input acknowledged outside the prefix.')
  const resent = user('resent', confirmed.content[0].text)
  const request = {
    sessionId: 'session-fixture', provider: 'acp-codex', model: 'model',
    messages: [priorOnly, unconfirmed, unconfirmed, confirmed, resent, resent],
  }
  const blocks = await buildContinuationPrompt(request, {
    kind: 'resume', after: 2, currentInputIds: new Set([unconfirmed.id, confirmed.id, resent.id]),
    confirmedInputIds: new Set([confirmed.id]),
  }, false, () => assert.fail('no image expected'), AbortSignal.timeout(100))

  assert.deepEqual(blocks, [...unconfirmed.content, ...resent.content])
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
