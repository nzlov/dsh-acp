import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { codexChildSessionId, readCodexChildHistory } from '../../lib/acp/codex-child-history.js'

const signal = new AbortController().signal
const root = 'root-session'
const child = 'child:session'
const sessionId = codexChildSessionId(root, child)

async function appServer(t, mode = 'paginated') {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-acp-codex-app-test-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const script = join(cwd, 'app.mjs')
  const log = join(cwd, 'requests.jsonl')
  await writeFile(log, '')
  await writeFile(script, `
    import assert from 'node:assert/strict'
    import { createInterface } from 'node:readline'
    import { appendFileSync } from 'node:fs'
    const [log, mode, ...args] = process.argv.slice(2)
    assert.deepEqual(args.slice(0, 2), ['app-server', '--stdio'])
    assert.equal(process.env.CODEX_ROLLOUT_TRACE_ROOT, undefined)
    const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n')
    const fail = id => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601 } }) + '\\n')
    const child = ${JSON.stringify(child)}
    const root = ${JSON.stringify(root)}
    const msg = { id: 'reply', type: 'agentMessage', text: 'Saved reply' }
    const exec = { id: 'exec', type: 'commandExecution', command: 'printf probe', aggregatedOutput: 'probe', exitCode: 0 }
    const turn = (id, items) => ({ id, status: 'completed', items })
    let initialized = false
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line)
      appendFileSync(log, JSON.stringify({ method, params }) + '\\n')
      if (method === 'initialize') send(id, { userAgent: 'mock codex' })
      else if (method === 'initialized') initialized = true
      else {
        assert.equal(initialized, true)
        const threadId = params.threadId
        if (method === 'thread/read') {
          const parents = { [child]: 'parent', parent: root, [root]: null }
          if (mode === 'cycle') parents.parent = child
          if (mode === 'foreign') parents.parent = 'foreign'
          if (threadId === 'foreign') {
            send(id, { thread: { id: threadId, turns: [], parentThreadId: null } })
            continue
          }
          assert.ok(Object.hasOwn(parents, threadId))
          const turns = params.includeTurns ? [{ ...turn('first', [exec, msg]), itemsView: 'full' }] : []
          send(id, { thread: {
            id: mode === 'wrong-identity' && threadId === root ? 'foreign' : threadId,
            parentThreadId: parents[threadId], historyMode: mode === 'legacy' ? 'legacy' : 'paginated', turns,
          } })
        } else if (method === 'thread/turns/list') {
          assert.equal(threadId, child)
          assert.equal(params.itemsView, 'notLoaded')
          assert.equal(params.sortDirection, 'asc')
          if (mode === 'unsupported') fail(id)
          else if (!params.cursor) send(id, { data: [turn('first', [])], nextCursor: 'turn-cursor' })
          else if (mode === 'cursor-loop') send(id, { data: [], nextCursor: params.cursor })
          else send(id, { data: [turn('second', [])], nextCursor: null })
        } else if (method === 'thread/items/list') {
          assert.equal(threadId, child)
          assert.equal(params.sortDirection, 'asc')
          if (!params.cursor) send(id, { data: [{ item: exec, turnId: 'first' }], nextCursor: 'item-cursor' })
          else send(id, { data: [
            { item: exec, turnId: 'first' },
            { item: msg, turnId: mode === 'foreign-item' ? 'unverified-turn' : 'second' },
          ], nextCursor: null })
        } else assert.fail(method)
      }
    }
  `)
  return {
    options: { cwd, command: process.execPath, args: [script, log, mode], env: { ...process.env, CODEX_ROLLOUT_TRACE_ROOT: 'unused' } },
    async requests() {
      return (await readFile(log, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line))
    },
  }
}

test('cold reads every saved page for native IDs and aliases after validating the parent chain', async t => {
  const { options, requests } = await appServer(t)
  assert.equal(sessionId, 'root-session:subagent:child%3Asession')
  assert.equal(await readCodexChildHistory(options, root, 'root-session:subagent:child%3asession', signal), undefined)
  assert.equal(await readCodexChildHistory(options, root, 'some text containing child:session', signal), undefined)
  assert.equal(await readCodexChildHistory(options, root, codexChildSessionId(root, root), signal), undefined)
  assert.equal(await readCodexChildHistory(options, root, root, signal), undefined)
  assert.equal(await readCodexChildHistory(options, root, 'foreign:subagent:child%3Asession', signal), undefined)
  assert.equal(await readCodexChildHistory(options, root, sessionId, AbortSignal.abort()), undefined)
  assert.deepEqual(await requests(), [])

  const data = await readCodexChildHistory(options, root, sessionId, signal)
  assert.equal(data.sessionId, sessionId)
  assert.equal(data.historyComplete, true)
  assert.deepEqual(data.usages, [])
  assert.deepEqual(data.entries.map(entry => [entry.id, entry.kind]), [
    ['codex:turn:first', 'turn'],
    ['codex:item:first:exec', 'commandExecution'],
    ['codex:turn:second', 'turn'],
    ['codex:item:second:reply', 'agentMessage'],
  ])
  assert.equal(data.entries[1].data.aggregatedOutput, 'probe')
  assert.equal(data.entries[1].data.exitCode, 0)
  const called = await requests()
  assert.deepEqual(called.map(request => request.method), [
    'initialize', 'initialized', 'thread/read', 'thread/read', 'thread/read',
    'thread/turns/list', 'thread/turns/list', 'thread/items/list', 'thread/items/list',
  ])
  assert.deepEqual(called.filter(({ method }) => method === 'thread/read').map(({ params }) => params), [
    { threadId: child, includeTurns: false }, { threadId: 'parent', includeTurns: false }, { threadId: root, includeTurns: false },
  ])
  assert.deepEqual(await readCodexChildHistory(options, root, child, signal), { ...data, sessionId: child })
  assert.deepEqual(await readCodexChildHistory(options, root, sessionId, signal), data)
})

test('rejects foreign or cyclic parent claims before fetching saved turns', async t => {
  for (const mode of ['foreign', 'cycle', 'wrong-identity']) {
    const { options, requests } = await appServer(t, mode)
    assert.equal(await readCodexChildHistory(options, root, child, signal), undefined, mode)
    assert.ok((await requests()).slice(2).every(request => request.method === 'thread/read' && !request.params.includeTurns), mode)
  }
})

test('rejects repeated cursors and items assigned to an unknown turn', async t => {
  for (const mode of ['cursor-loop', 'foreign-item']) {
    const { options, requests } = await appServer(t, mode)
    assert.equal(await readCodexChildHistory(options, root, sessionId, signal), undefined, mode)
    assert.ok((await requests()).every(request => !request.params?.includeTurns), mode)
  }
})

test('hydrates full saved turns from older protocols without loading the thread', async t => {
  for (const mode of ['legacy', 'unsupported']) {
    const { options, requests } = await appServer(t, mode)
    const data = await readCodexChildHistory(options, root, sessionId, signal)
    assert.equal(data.historyComplete, true)
    assert.deepEqual(data.entries.map(entry => entry.kind), ['turn', 'commandExecution', 'agentMessage'])
    assert.equal(data.entries.find(entry => entry.kind === 'commandExecution').data.exitCode, 0)
    assert.deepEqual((await requests()).at(-1), { method: 'thread/read', params: { threadId: child, includeTurns: true } })
  }
})
