import assert from 'node:assert/strict'
import test from 'node:test'
import { StdioBackend } from '../../lib/acp/stdio.js'

const sessionId = 'saved'
const codex = '@agentclientprotocol/codex-acp'
const writerConflict = {
  code: -32600,
  message: 'Invalid request: This Codex session is in use by another Codex client',
  data: { reason: 'thread_active_writer', threadId: sessionId },
}

async function open(t, { method = 'session/resume', agentName = codex, errors, onResumeFallback }) {
  const backend = new StdioBackend({
    id: 'fixture', command: process.execPath,
    args: ['--input-type=module', '--eval', `await (${serve.toString()})(${JSON.stringify({ method, agentName, errors, sessionId })})`],
    env: {}, contextWindows: {},
  }, 10_000, 'acp-fixture')
  const session = await backend.open({ cwd: process.cwd(), previousSessionId: sessionId, onResumeFallback }, t.signal)
  t.after(() => session.close())
  return session
}

test('Codex session/load retries the same thread after a writer conflict', async t => {
  const session = await open(t, { method: 'session/load', errors: [writerConflict] })
  assert.equal(session.resumed, true)
  assert.equal(session.id, sessionId)
})

test('a persistent Codex writer conflict returns the original error after five retries', async t => {
  const errors = Array.from({ length: 6 }, (_, attempt) => ({
    ...writerConflict, data: { ...writerConflict.data, details: 'Attempt ' + (attempt + 1) },
  }))
  await assert.rejects(open(t, { errors }), errors.at(-1))
})

test('other ACP request errors are returned immediately', async t => {
  const archived = { code: -32600, message: 'Session is archived', data: { reason: 'archived', sessionId } }
  await assert.rejects(open(t, { errors: [archived] }), archived)
  await assert.rejects(open(t, { agentName: 'fixture', errors: [writerConflict] }), writerConflict)
})

const missingPiSession = {
  code: -32602, message: 'Invalid params', data: 'Unknown sessionId: ' + sessionId,
}
const missingOpenmaSession = {
  code: -32602, message: 'Invalid params: unknown session: ' + sessionId,
}

for (const [agentName, method, error, detail] of [
  ['pi-acp', 'session/load', missingPiSession, missingPiSession.message + ': ' + missingPiSession.data],
  ['openma-pi-acp', 'session/resume', missingOpenmaSession, missingOpenmaSession.message],
]) {
  test(`${agentName} rebuilds when ${method} reports that the saved session is missing`, async t => {
    const reasons = []
    const session = await open(t, { agentName, method, errors: [error], onResumeFallback: reason => reasons.push(reason) })
    assert.equal(session.resumed, false)
    assert.equal(session.id, 'replacement')
    assert.deepEqual(reasons, [`${method} (-32602) ${detail}`])
  })
}

test('Pi continuation preserves invalid-parameter errors unrelated to the saved session', async t => {
  const wrongCwd = { code: -32602, message: 'Invalid params', data: 'cwd must be an absolute path: relative' }
  await assert.rejects(open(t, { agentName: 'pi-acp', method: 'session/load', errors: [wrongCwd] }), wrongCwd)
  await assert.rejects(open(t, { agentName: 'fixture', errors: [missingPiSession] }), missingPiSession)
})

async function serve({ method, agentName, errors, sessionId }) {
  const { createInterface } = await import('node:readline')
  const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n')
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method: request, params } = JSON.parse(line)
    let result = {}
    if (request === 'initialize') {
      result = { protocolVersion: 1, agentInfo: { name: agentName, version: '1' }, agentCapabilities: {
        ...(method === 'session/resume' ? { sessionCapabilities: { resume: {} } } : { loadSession: true }),
      } }
    } else if (request === method && params.sessionId === sessionId) {
      const error = errors.shift()
      if (error) {
        send({ id, error })
        continue
      }
    } else if (request === 'session/new') {
      result = { sessionId: 'replacement' }
    } else {
      throw new Error('Unexpected request ' + request)
    }
    send({ id, result })
  }
}
