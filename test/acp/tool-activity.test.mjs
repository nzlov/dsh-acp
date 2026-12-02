import assert from 'node:assert/strict'
import test from 'node:test'
import { acpToolCompatibility, createAcpToolActivityNormalizer } from '../../lib/acp/tool-compat.js'
import { trackToolActivity } from '../../lib/tools/tool-activity.js'

const args = { file_path: 'activity.txt' }
const identified = { id: 'bridge', name: 'mcp__dsh__read', input: args }

for (const nativeFirst of [true, false]) {
  test(`reconcile a published tool when ${nativeFirst ? 'native dispatch precedes' : 'ACP identification precedes'} its counterpart`, () => {
    const events = []
    const observer = trackToolActivity(acpToolCompatibility, 'dsh', (activity, mirrored) => events.push({ activity, mirrored }))
    const start = { id: 'bridge', title: 'Inspect', status: 'in_progress' }
    observer.update(start)
    assert.deepEqual(events, [{ activity: start, mirrored: undefined }])
    if (nativeFirst) {
      observer.nativeCall('read', args)
      observer.update(identified)
    } else {
      observer.update(identified)
      observer.nativeCall('read', args)
    }
    assert.deepEqual(events.at(-1), { activity: { id: 'bridge' }, mirrored: true })
    const count = events.length
    observer.update({ id: 'bridge', status: 'completed', output: 'result' })
    observer.finishPrompt()
    assert.equal(events.length, count)
  })
}

test('one native dispatch suppresses one exact echo and keeps unmatched tools', () => {
  const events = []
  const observer = trackToolActivity(acpToolCompatibility, 'dsh', (activity, mirrored) => events.push({ activity, mirrored }))
  observer.update(identified)
  observer.nativeCall('read', args)
  observer.update({ ...identified, id: 'second' })
  observer.update({ id: 'second', status: 'completed' })
  const local = { id: 'local', title: 'Read locally', status: 'in_progress' }
  observer.update(local)
  assert.deepEqual(events, [{ activity: local, mirrored: undefined }])
  observer.finishPrompt()
  assert.deepEqual(events.at(-1), { activity: { ...identified, id: 'second', status: 'completed' }, mirrored: undefined })
})

test('reads Codex collaboration references from the verified root tool and preserves their IDs', () => {
  const normalize = createAcpToolActivityNormalizer('parent')
  const started = {
    sessionUpdate: 'tool_call', toolCallId: 'delegation', title: 'spawnAgent', status: 'in_progress',
    rawInput: { senderThreadId: 'parent', receiverThreadIds: [] },
  }
  const done = {
    sessionUpdate: 'tool_call_update', toolCallId: 'delegation', status: 'completed',
    rawInput: { senderThreadId: 'parent', receiverThreadIds: ['child', 'child', 'parent'],
      agentsStates: { child: { status: 'running', message: 'private child payload' } } },
  }
  assert.equal(normalize(started).content, undefined)
  assert.deepEqual(normalize(done).content, [{ type: 'session', sessionId: 'child', status: 'running' }])
  assert.equal(normalize({ ...done, rawInput: { ...done.rawInput, senderThreadId: 'foreign' } }).content, undefined)
  assert.equal(createAcpToolActivityNormalizer()({ ...done, title: 'spawnAgent' }).content, undefined)
})

test('reads the child identity and lifecycle from Codex legacy subagent activity', () => {
  const normalize = createAcpToolActivityNormalizer('parent')
  const completed = {
    sessionUpdate: 'tool_call', toolCallId: 'subagent-completed-child', title: 'Complete subagent reader',
    status: 'in_progress', rawInput: { agentThreadId: 'child', agentPath: 'root/reader', activityKind: 'completed' },
  }
  assert.deepEqual(normalize(completed).content, [{ type: 'session', sessionId: 'child', name: 'reader', status: 'completed' }])
  assert.equal(normalize({ ...completed, title: 'Unrelated call' }).content, undefined)
})
