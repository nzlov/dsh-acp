import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { peer } from '../fixtures/agy-headless-peer.mjs'
import { StdioBackend } from '../../lib/acp/stdio.js'

async function fixture(t, { mismatch = false, routeAllowsSkip = true, cancelled = false } = {}) {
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
    contextWindows: {},
    env: { AGY_TEST_TRACE: tracePath, AGY_TEST_MISMATCH: String(mismatch), AGY_TEST_CANCELLED: String(cancelled) },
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
  assert.equal(session.reuseScope, undefined)
})

test('AGY cancelled response retains only the two completed steps', {
  skip: process.platform === 'win32', timeout: 10_000,
}, async t => {
  const { result } = await fixture(t, { cancelled: true })
  assert.equal(result.stopReason, 'cancelled')
  assert.equal(result.usage.totalTokens, 32)
  assert.deepEqual(result.requests.map(({ usage }) => usage.totalTokens), [11, 21])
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
  const { trace, session } = await fixture(t, { routeAllowsSkip: false })
  assert.equal(session.reuseScope, 'idle')
  assert.deepEqual(trace.map(entry => entry.kind), ['acp'])
  assert.equal(trace[0].text, 'Send this once.')
})
