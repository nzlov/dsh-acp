import assert from 'node:assert/strict'
import test from 'node:test'
import { fileHandleText, projectFilesToText } from '@deepseek-ai/dsh-llm'
import {
  buildContinuationPrompt, continuationInputs, HistoryPrefix, nextPromptInputs, prefixHash, resumeFrom, traceForReplay,
} from '../../lib/session/history.js'
import { HostHistory } from '../../lib/session/host-history.js'
import { turnUsage } from '../../lib/usage/tokens.js'

const text = value => [{ type: 'text', text: value }]
const user = (id, value) => ({ id, role: 'user', source: { kind: 'user' }, content: text(value) })

const command = (id, name, value = `/${name}`) => ({
  ...user(id, value), source: { kind: 'acp-command', name, provider: 'acp-codex', model: 'model' },
})

test('pending inputs retain their order and split ordinary messages from individual ACP commands', () => {
  const raw = '/review  "a b"'
  const plain = user('typed', raw)
  const child = { ...user('notice', '/result'), source: { kind: 'subagent-settled' } }
  const confirmed = command('done', 'compact')
  const first = command('c1', 'review', raw)
  const resent = command('c2', 'review', raw)
  const last = user('last', 'Continue with the review.')
  const request = {
    sessionId: 'session-fixture', provider: 'acp-codex', model: 'model',
    messages: [confirmed, plain, child, first, first, resent, last, confirmed],
  }
  const inputs = continuationInputs(request, {
    kind: 'resume', after: 0, currentInputIds: new Set(), confirmedInputIds: new Set([confirmed.id]),
  })

  assert.deepEqual(inputs, [plain, child, first, resent, last])
  assert.deepEqual(nextPromptInputs(inputs), [plain, child])
  assert.deepEqual(nextPromptInputs(inputs.slice(2)), [first])
  assert.deepEqual(nextPromptInputs(inputs.slice(3)), [resent])
  assert.deepEqual(nextPromptInputs(inputs.slice(4)), [last])
  assert.deepEqual(nextPromptInputs([]), [])
})

test('disabled DSH system prompt preserves the tool guide, restart evidence, handoff, and pending input', async () => {
  const previous = user('previous', 'Earlier user input')
  const recovery = {
    ...user('recovery', 'DSH restart instructions'),
    source: { kind: 'acp-recovery', interruptedTurn: 2 },
  }
  const current = user('current', 'Continue with this input.  ')
  const attachment = { attachmentId: 'sha256:' + 'a'.repeat(64), name: 'notes.txt', bytes: 5 }
  current.content.push({ type: 'file', attachment })
  const projectedSystem = { id: 'system', role: 'system', content: text('Projected DSH system prompt') }
  const request = {
    sessionId: 'session-fixture', tools: [{ name: 'run_code' }],
    messages: [projectedSystem, previous, recovery, current],
  }
  const policy = {
    after: 0, currentInputIds: new Set([recovery.id, current.id]), deliveredInputIds: new Set([previous.id]),
    restartInputIds: new Set([previous.id]),
    hasToolBridge: true, injectDshPrompt: false,
  }
  const signal = AbortSignal.timeout(100)
  const noImage = () => assert.fail('no image expected')
  const expected = [current.content[0], ...text(fileHandleText(attachment, undefined))]
  for (const system of ['Explicit DSH system prompt', undefined]) {
    const build = (kind, messages = request.messages) =>
      buildContinuationPrompt({ ...request, system, messages }, { ...policy, kind }, false, noImage, signal)
    const [guide, ...ordinary] = await build('initial', [projectedSystem, current])
    assert.match(guide.text, /^To delegate work/u)
    assert.deepEqual(ordinary, expected)

    const [evidence, ...resumed] = await build('resume', [projectedSystem, previous, recovery])
    assert.match(evidence.text, /投递结果未知[\s\S]*previous \(user\)\nEarlier user input/u)
    assert.doesNotMatch(evidence.text, /DSH system prompt/u)
    assert.deepEqual(resumed, recovery.content)

    const [handoffGuide, summary, ...rebuilt] = await build('handoff')
    assert.deepEqual(handoffGuide, guide)
    assert.match(summary.text, /^DSH 会话交接[\s\S]*投递结果未知[\s\S]*previous \(user\)\nEarlier user input/u)
    assert.doesNotMatch(summary.text, /当前 DSH 指引|DSH system prompt/u)
    assert.deepEqual(rebuilt, [...recovery.content, ...expected])
  }
})

test('an ACP command is the sole verbatim text block on initial, handoff and resumed prompts', async () => {
  const first = command('c1', 'review', '/review  "a b"\t中文\n第二行  ')
  const second = command('c2', 'compact')
  const request = {
    sessionId: 'session-fixture', provider: 'acp-codex', model: 'model',
    system: 'Model instructions.', tools: [{ name: 'run_code' }],
    messages: [first, second, user('next', 'Follow up afterwards.')],
  }
  const policy = { after: 0, currentInputIds: new Set(request.messages.map(message => message.id)), hasToolBridge: true }
  const noImage = () => assert.fail('no image expected')
  const signal = AbortSignal.timeout(100)
  for (const kind of ['initial', 'handoff', 'resume']) {
    assert.deepEqual(await buildContinuationPrompt(request, { ...policy, kind }, false, noImage, signal), first.content)
  }
  const resumed = { ...policy, kind: 'resume', contextKind: 'handoff' }
  assert.deepEqual(await buildContinuationPrompt(request, resumed, false, noImage, signal, [second]), second.content)
  const complete = { ...resumed, confirmedInputIds: new Set(request.messages.map(message => message.id)) }
  assert.deepEqual(await buildContinuationPrompt(request, complete, false, noImage, signal), [])
})

test('an ACP command sends its own image and projected file after the verbatim command text', async () => {
  const raw = '/review  "screenshot and notes"\t'
  const base64 = 'R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAkQBADs='
  const data = Buffer.from(base64, 'base64')
  const image = { attachmentId: 'image-current', name: 'current.gif', mediaType: 'image/gif', width: 1, height: 1, bytes: data.length }
  const file = { attachmentId: `sha256:${'b'.repeat(64)}`, name: 'notes.txt', bytes: 5 }
  const path = '/work/notes.txt'
  const review = command('c1', 'review', raw)
  review.content.push({ type: 'image', attachment: image }, { type: 'file', attachment: file })
  const messages = projectFilesToText([review, user('next', 'Follow up afterwards.')], () => path)
  const request = { sessionId: 'session-fixture', system: 'Model instructions.', tools: [{ name: 'run_code' }], messages }
  const policy = { after: 0, currentInputIds: new Set(messages.map(message => message.id)), hasToolBridge: true }
  const readImage = async ref => {
    assert.deepEqual(ref, image)
    return { ref, data }
  }
  const expected = [...text(raw), { type: 'image', mimeType: 'image/gif', data: base64 }, ...text(fileHandleText(file, path))]
  for (const kind of ['initial', 'handoff', 'resume']) {
    const blocks = await buildContinuationPrompt(request, { ...policy, kind }, true, readImage, AbortSignal.timeout(100))
    assert.deepEqual(blocks, expected, kind)
  }
})

test('resuming after a command can supply the deferred prefix on the next ordinary batch', async () => {
  const previous = user('old', 'Do not overwrite the draft.')
  const delivered = command('done', 'review')
  const plain = user('typed', '/review  written as ordinary user input')
  const laterCommand = command('queued', 'compact')
  const laterInput = user('future', 'This input must wait for its turn.')
  const request = {
    sessionId: 'session-fixture', provider: 'acp-codex', model: 'model',
    system: 'Model instructions.', tools: [{ name: 'run_code' }],
    messages: [previous, delivered, plain, laterCommand, laterInput],
  }
  const policy = {
    kind: 'resume', after: 1, currentInputIds: new Set(), confirmedInputIds: new Set([delivered.id]), hasToolBridge: true,
  }
  const build = options => buildContinuationPrompt(request, { ...policy, ...options }, false,
    () => assert.fail('no image expected'), AbortSignal.timeout(100))

  assert.deepEqual(await build(), plain.content)
  const [system, guide, ...initial] = await build({ contextKind: 'initial' })
  assert.equal(system.text, request.system)
  assert.match(guide.text, /run_code/)
  assert.deepEqual(initial, plain.content)
  const [handoffGuide, summary, ...handoffInput] = await build({ contextKind: 'handoff' })
  assert.deepEqual(handoffGuide, guide)
  assert.match(summary.text, /^DSH 会话交接/)
  assert.ok(summary.text.includes(previous.content[0].text))
  assert.ok(summary.text.includes(request.system))
  assert.ok(!summary.text.includes(laterInput.content[0].text))
  assert.deepEqual(handoffInput, plain.content)

  const currentInputIds = new Set([plain.id, laterCommand.id, laterInput.id])
  assert.deepEqual(await build({ kind: 'initial', currentInputIds }), [system, guide, ...plain.content])
  assert.deepEqual(await build({ kind: 'handoff', currentInputIds }), [handoffGuide, summary, ...plain.content])
})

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

test('handoff quotes exact restrictions embedded in an unbroken long user paragraph', async () => {
  const restriction = '禁止发布到生产，审批仍然未决。'
  const declined = 'Do not switch storage backends.'
  const input = user('current', 'Continue the offline checks.\nKeep the current output format.')
  const request = {
    sessionId: 'session-fixture', provider: 'acp-agy', model: 'model',
    messages: [user('old', '旧工作记录'.repeat(800) + restriction + 'More details '.repeat(410) + declined), input],
  }
  const [handoff, ...current] = await buildContinuationPrompt(request, {
    kind: 'handoff', after: 0, currentInputIds: new Set([input.id]),
    fits: prompt => prompt.reduce((length, block) => length + block.text.length, 0) < 1_000,
  }, false, () => assert.fail('no image expected'), AbortSignal.timeout(100))
  assert.ok(handoff.text.includes(restriction))
  assert.ok(handoff.text.includes(declined))
  assert.ok(handoff.text.includes(request.sessionId))
  assert.deepEqual(current, input.content)
})

test('an unknown restart delivery keeps long input and attachment references without replaying their messages', async () => {
  const original = user('original-message', '原任务很长'.repeat(1_024))
  const notice = { ...user('notice-message', 'The child verified the change.'), source: { kind: 'subagent-settled' } }
  notice.content.push({ type: 'file', attachment: { name: 'report.txt', attachmentId: 'attachment-report' } })
  const wake = user('wake', 'DSH restart recovery', 'acp-recovery')
  const request = { sessionId: 'restarted-session', provider: 'acp-agy', model: 'model', messages: [original, notice, wake] }
  const [references, ...input] = await buildContinuationPrompt(request, {
    kind: 'resume', after: 0, currentInputIds: new Set([wake.id]), inputIds: new Set([wake.id]),
    restartInputIds: new Set([original.id, notice.id]),
  }, false, () => assert.fail('no image expected'), AbortSignal.timeout(100))
  assert.match(references.text, /restarted-session[\s\S]*original-message[\s\S]*notice-message[\s\S]*attachment-report/u)
  assert.ok(references.text.includes(notice.content[0].text))
  assert.ok(!references.text.includes(original.content[0].text))
  assert.deepEqual(input, wake.content)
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

test('handoff keeps the order of tool SDK declarations in the current DSH guide', async () => {
  const sdk = [
    'interface DshTools {',
    ...Array.from({ length: 24 }, (_, index) => `  fixture${index}(request: FixtureRequest): Promise<FixtureResult>`),
    '  subagent(request: DelegationRequest): Promise<DelegationResult>',
    '}',
  ].join('\n')
  const input = user('current', 'Check the delegated result.')
  const [handoff, ...blocks] = await buildContinuationPrompt({
    sessionId: 'session-fixture', provider: 'acp-codex', model: 'model', system: sdk, messages: [input],
  }, {
    kind: 'handoff', after: 0, currentInputIds: new Set([input.id]),
  }, false, () => assert.fail('no image expected'), AbortSignal.timeout(100))
  assert.ok(handoff.text.endsWith('当前 DSH 指引\n' + sdk))
  assert.deepEqual(blocks, input.content)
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

test('incremental history reuses its old scan and preserves a schedule splice and interruption', () => {
  const events = []
  const ranges = []
  const session = {
    id: 'session-fixture',
    get seq() { return events.length },
    isOwnSeq: seq => seq >= 1,
    snapshotEvents(from, until) {
      ranges.push([from, until])
      return events.slice(from, until)
    },
  }
  const append = (type, data) => events.push({ type, data, seq: events.length })
  const saved = { nextSeq: 2, confirmedInputIds: ['command'] }
  append('turn/end', { turn: 1, reason: { kind: 'interrupted' } })
  append('user/message', { ...user('scheduled', 'deferred schedule'), source: { kind: 'schedule' } })
  const index = new HostHistory(session, new Map())
  const first = index.read(1, 1, saved)
  assert.equal(first.checkpoint, saved)
  assert.equal(first.interruptedTurn, undefined)

  append('agent/inbox/spliced', { target: 'next-turn', inserted: [{ id: 'scheduled', source: { kind: 'schedule' } }] })
  append('user/message', command('command', 'review'))
  append('turn/end', { turn: 2, reason: { kind: 'interrupted' } })
  ranges.length = 0
  const next = index.read(3, 3, saved)
  assert.deepEqual(ranges, [[2, 5], [3, 5]])
  assert.deepEqual([...next.inputIds.keys()], ['scheduled', 'command'])
  assert.deepEqual([...next.currentInputs], ['command'])
  assert.deepEqual([...next.confirmedCommandIds], ['command'])
  assert.equal(next.checkpoint, undefined)
  assert.equal(next.interruptedTurn, 2)
})

test('manual cancellation preserves confirmed history and excludes earlier admissions by ID', () => {
  const events = []
  const session = {
    id: 'session-fixture',
    get seq() { return events.length },
    isOwnSeq: () => true,
    snapshotEvents: (from, until) => events.slice(from, until),
  }
  const append = (type, data) => events.push({ seq: events.length, type, data })
  const cancelled = user('cancelled', 'Same request text')
  const scheduled = { ...user('scheduled', 'Scheduled before the cancel'), source: { kind: 'schedule' } }
  const resent = user('resent', cancelled.content[0].text)
  const reply = {
    id: 'reply', role: 'assistant', content: text('First reply'),
    source: { provider: 'acp-codex', replayState: { response: {
      kind: 'dsh-acp', version: 1, updates: [], binding: { dshSessionId: session.id, remoteSessionId: 'thread' },
    } } },
  }
  append('assistant/message', { message: reply })
  append('user/message', cancelled)
  append('user/message', scheduled)
  const index = new HostHistory(session, new Map([['acp-codex', {}]]))
  const saved = { nextSeq: 1, confirmedInputIds: ['first'] }
  assert.equal(index.read(1, 1, saved).resumeInputIds.has(cancelled.id), true)

  append('turn/end', { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } })
  append('agent/inbox/spliced', { target: 'next-turn', inserted: [scheduled] })
  append('turn/start', { turn: 3 })
  append('user/message', resent)
  const resumed = index.read(5, null, saved)
  assert.equal(resumed.checkpoint, saved)
  assert.ok(resumed.committed.has(reply.id))
  for (const input of [cancelled, scheduled]) {
    assert.ok(resumed.inputIds.has(input.id))
    assert.equal(resumed.resumeInputIds.has(input.id), false)
  }
  assert.ok(resumed.resumeInputIds.has(resent.id))
})

test('the incremental DSH prefix preserves historical checkpoint hashes and detects edits', () => {
  const index = new HistoryPrefix()
  const makeRequest = (messages, system) => Object.freeze({
    messages: Object.freeze(messages), system, tools: [{ name: 'tool' }],
  })
  const original = Object.freeze(user('old', 'older text with Unicode and "quotes": 你好'))
  const next = Object.freeze(user('new', 'next input'))
  const verify = (request, after) => {
    const actual = index.get(request, after)
    assert.equal(actual, prefixHash(request, after, 'messages'))
    return actual
  }
  verify(makeRequest([], undefined), 0)
  const prior = verify(makeRequest([original], undefined), 1)
  const grown = makeRequest([original, next], undefined)
  assert.equal(verify(grown, 1), prior)
  verify(grown, 2)
  const replaced = makeRequest([Object.freeze(user('old', 'changed history')), next], undefined)
  assert.notEqual(verify(replaced, 1), prior)
  verify(replaced, 2)
  verify(makeRequest([original, next], 'Changed system instructions'), 2)

  const mutable = { messages: [user('old', 'mutable')] }
  const before = verify(mutable, 1)
  mutable.messages[0].content[0].text = 'modified'
  assert.notEqual(verify(mutable, 1), before)
})

test('tool replay keeps legacy prefix hashes and fingerprints fully recorded tool updates', () => {
  const tool = { sessionUpdate: 'tool_call_update', toolCallId: 'read', status: 'completed', rawOutput: { text: 'example' } }
  const usage = { sessionUpdate: 'usage_update', used: 12, size: 1000 }
  const trace = { kind: 'dsh-acp', version: 1, stopReason: 'end_turn', updates: [tool, usage] }
  const recorded = { ...trace, activitiesRecorded: true }
  const prefixOf = response => prefixHash({
    system: 'fixture system',
    messages: [{
      id: 'a1', role: 'assistant', content: text('old reply'),
      source: { kind: 'model', provider: 'acp-codex', model: 'model', replayState: { response } },
    }],
  }, 1, 'messages')

  assert.equal(prefixOf(recorded), 'e44c7d120171f733c444b4eaa7305ae7ae78f6e751c2a980aac11751d07fbb82')
  assert.equal(traceForReplay(trace), trace)

  const replay = traceForReplay(recorded)
  assert.deepEqual(replay.updates, [usage])
  assert.deepEqual(recorded.updates, [tool, usage])
  assert.equal(prefixOf(JSON.parse(JSON.stringify(replay))), prefixOf(replay))
  const changed = traceForReplay({ ...recorded, updates: [{ ...tool, rawOutput: { text: 'edited' } }, usage] })
  assert.notEqual(prefixOf(changed), prefixOf(replay))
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
  for (const pendingContext of ['initial', 'handoff']) {
    previousAssistant.source.replayState.response.binding.pendingContext = pendingContext
    assert.deepEqual(resumeFrom(next, key, new Set(['a1'])), { id: 'remote-id', after: 2, pendingContext })
  }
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
