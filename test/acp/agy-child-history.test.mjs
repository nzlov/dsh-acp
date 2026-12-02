import assert from 'node:assert/strict'
import { link, mkdir, mkdtemp, rm, symlink, writeFile, appendFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { readAgyChildHistory } from '../../lib/acp/agy-child-history.js'

const sessionId = 'bf98e19f-2599-4231-8bb1-bb340744ddfd'
const otherId = 'fc3364c6-1467-487f-a6a2-a19699123484'
const homeVar = process.platform === 'win32' ? 'USERPROFILE' : 'HOME'

function transcript(home, id = sessionId) {
  return join(home, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', 'logs', 'transcript.jsonl')
}

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-acp-agy-child-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const path = transcript(home)
  await mkdir(dirname(path), { recursive: true })
  return { home, path, env: { [homeVar]: home }, signal: new AbortController().signal }
}

function jsonl(...records) {
  return records.map(record => `${JSON.stringify(record)}\n`).join('')
}

const capturedUsage = {
  step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
  created_at: '2026-12-02T08:09:35Z', model: 'gemini-3.7-flash-low',
  input_tokens: 188, cache_read_tokens: 23, output_tokens: 74, content: 'AGY_CHILD_ANSWER_7f32',
}

test('preserves AGY transcript records and imports only exact completed model usage', async (t) => {
  const { path, env, signal } = await fixture(t)
  const records = [
    { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: '任务正文' },
    capturedUsage,
    { ...capturedUsage, step_index: 2, type: 'GENERIC', tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Reader' } }] },
    { ...capturedUsage, step_index: 3, status: 'ACTIVE' },
    { ...capturedUsage, step_index: 4, status: 'ERROR' },
    { ...capturedUsage, step_index: 5, input_tokens: undefined },
    { ...capturedUsage, step_index: 6, output_tokens: '3' },
    { ...capturedUsage, step_index: 7, input_tokens: -1 },
    { ...capturedUsage, step_index: 8, output_tokens: 1.5 },
    { ...capturedUsage, step_index: 9, input_tokens: Number.MAX_SAFE_INTEGER + 1 },
    { ...capturedUsage, step_index: 10, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0,
      cache_write_tokens: 0, thinking_tokens: 0, total_tokens: 0 },
    { ...capturedUsage, step_index: 11, source: 'SYSTEM' },
    { ...capturedUsage, step_index: undefined, extension: { items: [{ unrecognized: true }] } },
    { event: 'future-record', nested: ['raw', 3] },
  ]
  await writeFile(path, jsonl(...records))
  const result = await readAgyChildHistory({ sessionId, logUri: pathToFileURL(path).href }, env, signal)

  assert.equal(result.sessionId, sessionId)
  assert.deepEqual(result.entries.map(entry => entry.id), [
    ...Array.from({ length: 12 }, (_, index) => `step:${index}`), 'line:13', 'line:14',
  ])
  assert.deepEqual(result.entries.map(({ data }) => data), JSON.parse(JSON.stringify(records)))
  assert.deepEqual(result.entries.map(entry => entry.kind), [...records.slice(0, -1).map(record => record.type), 'unknown'])
  assert.deepEqual(result.usages, [
    { id: 'step:1', model: 'gemini-3.7-flash-low', inputTokens: 188, outputTokens: 74, cacheReadTokens: 23 },
    { id: 'step:10', model: 'gemini-3.7-flash-low', inputTokens: 0, outputTokens: 0,
      cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 0 },
  ])
})

test('keeps stable identities across appends and retries an incomplete final record', async (t) => {
  const { path, env, signal } = await fixture(t)
  const reference = { sessionId }
  const active = { ...capturedUsage, status: 'ACTIVE' }
  const completed = JSON.stringify(capturedUsage)
  await writeFile(path, jsonl(active) + 'invalid-record\n' + completed.slice(0, -1))
  const first = await readAgyChildHistory(reference, env, signal)
  assert.deepEqual(first.entries.map(entry => entry.id), ['step:1'])
  assert.deepEqual(first.usages, [])

  await appendFile(path, '}\n' + jsonl(capturedUsage) + JSON.stringify({ step_index: 4, type: 'USER_INPUT' }))
  const next = await readAgyChildHistory(reference, env, signal)
  assert.deepEqual(next.entries.slice(0, first.entries.length), first.entries)
  assert.deepEqual(next.entries.map(entry => entry.id), ['step:1', 'line:3', 'line:4', 'step:4'])
  assert.deepEqual(next.usages.map(usage => usage.id), ['step:1'])
})

test('resolves the effective AGY home and rejects a mismatched session or URI', async (t) => {
  const { home, path, env, signal } = await fixture(t)
  await writeFile(path, jsonl(capturedUsage))
  const otherPath = transcript(home, otherId)
  await mkdir(dirname(otherPath), { recursive: true })
  await writeFile(otherPath, jsonl({ ...capturedUsage, input_tokens: 99 }))
  const fullPath = join(dirname(path), 'transcript_full.jsonl')
  await writeFile(fullPath, jsonl({ ...capturedUsage, input_tokens: 99 }))

  const override = join(home, 'override')
  const overridePath = join(override, 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl')
  await mkdir(dirname(overridePath), { recursive: true })
  await writeFile(overridePath, jsonl({ ...capturedUsage, input_tokens: 99 }))

  const ignoredOverrides = { ...env, AGY_APP_DATA_DIR: override, ANTIGRAVITY_APP_DATA_DIR: override, XDG_DATA_HOME: override }
  assert.equal((await readAgyChildHistory({ sessionId }, ignoredOverrides, signal)).usages[0].inputTokens, 188)
  assert.equal(await readAgyChildHistory({ sessionId }, { AGY_APP_DATA_DIR: override }, signal), undefined)
  assert.equal(await readAgyChildHistory({
    sessionId, logUri: pathToFileURL(overridePath).href,
  }, ignoredOverrides, signal), undefined)
  for (const logUri of [
    path, pathToFileURL(otherPath).href, pathToFileURL(fullPath).href, pathToFileURL(path).href + '?query',
    pathToFileURL(path).href + '#fragment', 'https://example.invalid/transcript.jsonl', 'file://example.invalid/transcript.jsonl',
  ]) {
    assert.equal(await readAgyChildHistory({ sessionId, logUri }, env, signal), undefined, logUri)
  }
  assert.equal(await readAgyChildHistory({ sessionId: '../' + sessionId }, env, signal), undefined)
  assert.equal(await readAgyChildHistory({ sessionId }, { [homeVar]: 'relative-home' }, signal), undefined)
  assert.equal(await readAgyChildHistory({ sessionId }, {}, signal), undefined)
})

test('rejects missing files, nonfiles, links and symlinked transcript directories', async (t) => {
  const { home, path, env, signal } = await fixture(t)
  const reference = { sessionId, logUri: pathToFileURL(path).href }
  assert.equal(await readAgyChildHistory(reference, env, signal), undefined)

  await mkdir(path)
  assert.equal(await readAgyChildHistory(reference, env, signal), undefined)
  await rm(path, { recursive: true })

  const otherFile = join(home, 'external.jsonl')
  await writeFile(otherFile, jsonl(capturedUsage))
  await link(otherFile, path)
  assert.equal(await readAgyChildHistory(reference, env, signal), undefined)
  await rm(path)

  if (process.platform === 'win32') return
  await symlink(otherFile, path)
  assert.equal(await readAgyChildHistory(reference, env, signal), undefined)
  await rm(dirname(path), { recursive: true })
  const outside = join(home, 'outside')
  await mkdir(outside)
  await writeFile(join(outside, 'transcript.jsonl'), jsonl(capturedUsage))
  await symlink(outside, dirname(path), 'dir')
  assert.equal(await readAgyChildHistory(reference, env, signal), undefined)
})

test('honors cancellation before reading transcript data', async (t) => {
  const { env } = await fixture(t)
  const reason = new Error('Stopped')
  await assert.rejects(readAgyChildHistory({ sessionId }, env, AbortSignal.abort(reason)), error => error === reason)
})
