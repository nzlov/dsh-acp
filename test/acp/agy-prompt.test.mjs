import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { StdioBackend } from '../../lib/acp/stdio.js'

async function fixture(t, { mismatch = false, routeAllowsSkip = true } = {}) {
  const previousSecret = process.env.DSH_ACP_TEST_SECRET
  process.env.DSH_ACP_TEST_SECRET = 'ambient'
  t.after(() => {
    if (previousSecret === undefined) delete process.env.DSH_ACP_TEST_SECRET
    else process.env.DSH_ACP_TEST_SECRET = previousSecret
  })
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-acp-agy-switch-'))
  const command = join(cwd, 'agy')
  const tracePath = join(cwd, 'trace')
  await writeFile(command, '#!' + process.execPath + '\nvoid (' + peer.toString() + ')()', { mode: 0o700 })
  const backend = new StdioBackend({
    id: 'agy', command, args: routeAllowsSkip ? ['acp', '--dangerously-skip-permissions'] : ['acp'],
    tools: false, contextWindows: {},
    env: { AGY_TEST_TRACE: tracePath, AGY_TEST_MISMATCH: String(mismatch) },
  }, 3_000, 'acp-agy')
  const session = await backend.open({ cwd, collectRequestUsage: true }, t.signal)
  t.after(async () => {
    await session.close()
    await rm(cwd, { force: true, recursive: true })
  })
  const updates = [], activities = [], liveUsage = []
  const result = await session.prompt([{ type: 'text', text: 'Send this once.' }], {
    update: update => updates.push(update),
    toolActivity: activity => activities.push(activity),
    requestUsage: requests => liveUsage.push([activities.length, requests.map(({ requestId, usage }) => [requestId, usage.totalTokens])]),
    approve: async () => ({ outcome: { outcome: 'cancelled' } }),
  }, t.signal)
  const trace = (await readFile(tracePath, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  return { result, updates, activities, trace, session, liveUsage }
}

test('AGY closes ACP before sending Headless, then reloads the same conversation', {
  skip: process.platform === 'win32', timeout: 10_000,
}, async t => {
  const { result, updates, trace, activities, session, liveUsage } = await fixture(t)
  assert.deepEqual(trace.map(entry => entry.kind), ['close', 'headless', 'resume'])
  assert.deepEqual(trace.map(entry => entry.sessionId), [session.id, session.id, session.id])
  assert.equal(trace[1].text, 'Send this once.')
  assert.deepEqual(result.requests?.map(({ usage }) => usage.totalTokens), [11, 21])
  assert.deepEqual(result.requests?.map(({ granularity }) => granularity), ['step', 'step'])
  assert.equal(result.usage?.totalTokens, 32)
  const first = [`agy-headless:${session.id}:1`, 11]
  assert.deepEqual(liveUsage, [
    [0, [first]],
    [1, [first, [`agy-headless:${session.id}:3`, 21]]],
  ])
  assert.deepEqual(activities.map(({ name, status }) => [name, status]), [['read_file', 'completed']])
  assert.deepEqual(updates.filter(update => update.sessionUpdate === 'agent_message_chunk').map(update => update.content.text), ['reply'])
  assert.equal(session.contextUsage().used, 104)
})

test('AGY resumes ACP before sending user input if Headless opens a different conversation', {
  skip: process.platform === 'win32', timeout: 10_000,
}, async t => {
  const { result, trace } = await fixture(t, { mismatch: true })
  assert.deepEqual(trace.map(entry => entry.kind), ['close', 'resume', 'acp'])
  assert.equal(trace[2].text, 'Send this once.')
  assert.equal(result.requests, undefined)
})

test('AGY stays on ACP when neither host nor route enables skipped approvals', {
  skip: process.platform === 'win32', timeout: 10_000,
}, async t => {
  const { trace } = await fixture(t, { routeAllowsSkip: false })
  assert.deepEqual(trace.map(entry => entry.kind), ['acp'])
  assert.equal(trace[0].text, 'Send this once.')
})

async function peer() {
  const { default: assert } = await import('node:assert/strict')
  assert.equal(process.env.DSH_ACP_TEST_SECRET, undefined)
  const { appendFileSync } = await import('node:fs')
  const { createInterface } = await import('node:readline')
  const lines = createInterface({ input: process.stdin })
  const send = frame => process.stdout.write(JSON.stringify(frame) + '\n')
  const record = (kind, sessionId, text) =>
    appendFileSync(process.env.AGY_TEST_TRACE, JSON.stringify({ kind, sessionId, text }) + '\n')
  let sessionId = 'same-conversation'
  if (process.argv[2] === 'acp') {
    for await (const line of lines) {
      const { id, method, params } = JSON.parse(line)
      let result = {}
      if (method === 'initialize') result = {
        protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.21' },
        agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } },
      }
      if (method === 'session/new') result = { sessionId }
      if (method === 'session/close') record('close', params.sessionId)
      if (method === 'session/resume') {
        record('resume', params.sessionId)
        send({ jsonrpc: '2.0', method: 'session/update', params: {
          sessionId, update: { sessionUpdate: 'usage_update', used: 104, size: 1000 },
        } })
      }
      if (method === 'session/prompt') {
        record('acp', params.sessionId, params.prompt[0].text)
        result = { stopReason: 'end_turn' }
      }
      send({ jsonrpc: '2.0', id, result })
    }
    return
  }
  const arg = process.argv.indexOf('--conversation')
  sessionId = process.env.AGY_TEST_MISMATCH === 'true' ? 'wrong-conversation' : process.argv[arg + 1]
  send({ event: 'init', conversation_id: sessionId })
  const usage = input_tokens => ({ input_tokens, output_tokens: 1, total_tokens: input_tokens + 1 })
  for await (const line of lines) {
    const { message } = JSON.parse(line)
    record('headless', sessionId, message.content)
    const step = body => send({ event: 'step_update', step_update: { conversation_id: sessionId, state: 'DONE', ...body } })
    step({ step_index: 1, step_type: 'agent_response', usage: usage(10) })
    step({ step_index: 2, step_type: 'tool', tool_name: 'read_file', tool_info: { output: 'fixture' } })
    step({ step_index: 3, step_type: 'agent_response', usage: usage(20), text_delta: 'reply' })
    send({ event: 'result', result: {
      status: 'SUCCESS', conversation_id: sessionId, response: 'reply', num_turns: 1,
      usage: { input_tokens: 30, output_tokens: 2, total_tokens: 32 },
    } })
  }
}
