import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { useDshHost } from './fixtures/dsh-host.mjs'

const hostLocation = process.env.DSH_ACP_TEST_HOST
const fixture = fileURLToPath(new URL('./fixtures/subagent-acp.mjs', import.meta.url))

const testOptions = {
  skip: !hostLocation && 'Set DSH_ACP_TEST_HOST to the absolute path to the installed DSH package.json',
  timeout: 30_000,
}

test('ACP tools create a native DSH child and resume its parent in the same turn', testOptions, () => verifySubagent())
test('ACP run_code creates a native DSH child and resumes its parent through PTC', testOptions, () => verifySubagent({ ptc: true }))
test('switching ACP agents in the same DSH turn carries the child result and original user input', testOptions,
  () => verifySubagent({ switchBackend: true }))

async function verifySubagent({ ptc = false, switchBackend = false } = {}) {
  const stock = useDshHost(hostLocation)
  const ACP = await import('../lib/index.js')
  const { Context } = await stock('cordis')
  const { createUserMessage } = await stock('dsh-llm')
  const directory = await mkdtemp(join(tmpdir(), 'dsh-acp-subagent-'))
  const ctx = new Context()
  const route = { provider: 'acp-child-fixture', model: 'default' }
  const replacement = { provider: 'acp-replacement', model: 'default' }
  try {
    const install = async (name, config = {}) => {
      const module = await stock(name)
      await ctx.plugin(module.default ?? module, config).await()
    }
    await install('dsh-session')
    await install('dsh-session-projection')
    await install('dsh-session-persistence-jsonl', { root: join(directory, 'sessions'), compression: 'none' })
    await install('dsh-system-prompt', { personaPrefix: 'Fixture system prompt' })
    await install('dsh-llm')
    await install('dsh-tools')
    await install('dsh-agent')
    await install('dsh-agent-loop')
    await install('dsh-fs-local')
    await install('dsh-working-directory', { defaultDirectory: directory })
    await install('dsh-subagent')
    await install('dsh-subagent-spawn-in-process', { providerName: 'spawn' })
    await install('dsh-tool-subagent', { provider: 'spawn', maxDepth: 1 })
    if (ptc) {
      await install('dsh-subprocess-local')
      await install('dsh-sandbox-local')
      await install('dsh-sandbox-policy', { mode: 'workspace-write', workspaceRoot: directory })
      await install('dsh-user-approval')
      await install('dsh-ptc-runtime-node')
      await install('dsh-tool-executor-ptc')
    } else {
      await install('dsh-tool-executor-native')
    }
    await ctx.plugin(ACP, { agents: (switchBackend ? ['child-fixture', 'replacement'] : ['child-fixture']).map(id => ({
      id, command: process.execPath, args: [fixture, directory, id, ptc ? 'ptc' : 'native'], cwd: directory,
      ...(ptc && { permissionOptions: {
        'workspace-write:ask': { mode: 'workspace-ask' },
        'workspace-write:never': { mode: 'workspace-never' },
      } }),
    })) }).await()

    const { agent } = await ctx.agents.create({ meta: { cwd: directory }, agentOptions: route })
    let child
    ctx.on('agent/turn-stopping', async ({ agent: stopping }) => {
      if (stopping !== agent || child) return
      const { subagentCatalog } = ctx.sessionProjections.snapshot(agent.session, ['subagentCatalog']).values
      assert.equal(subagentCatalog.length, 1)
      child = ctx.agents.get(subagentCatalog[0].id)
      assert.ok(child)
      if (switchBackend) agent.model.select(replacement)
      // Release the fixture only after the parent's first reply has committed.
      await writeFile(join(directory, 'parent-stopping'), '')
      await ctx.subagents.waitForTreeWork(agent)
    })
    const input = 'Delegate via DSH'
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: input }] }))
    await agent.whenIdle()
    const parentEvents = agent.session.snapshotEvents()
    const firstTurn = parentEvents.find(event => event.type === 'turn/end')
    assert.equal(firstTurn?.data.reason.kind, 'completed', JSON.stringify(firstTurn?.data.reason))
    assert.equal(parentEvents.filter(event => event.type === 'turn/start').length, 1)

    const { subagentCatalog } = ctx.sessionProjections.snapshot(agent.session, ['subagentCatalog']).values
    assert.equal(subagentCatalog.length, 1)
    const [entry] = subagentCatalog
    assert.equal(entry.name, 'investigator')
    assert.equal(entry.label, 'Check the fixture')
    assert.equal(entry.mode, 'continuable')
    const toolName = ptc ? 'run_code' : 'subagent'
    const spawn = parentEvents.find(event => event.type === 'tool/call' && event.data.name === toolName)
    assert.ok(spawn)
    const toolResult = parentEvents.find(event => event.type === 'tool/result' && event.data.message.source.callId === spawn.data.callId)
    assert.ok(toolResult && !toolResult.data.message.isError)
    if (ptc) {
      const dispatch = parentEvents.find(event => event.type === 'tool/ptc-dispatch' && event.data.name === 'subagent')
      assert.equal(dispatch?.data.rootCallId, spawn.data.callId)
      assert.equal(dispatch.data.isError, false)
    }
    const notice = parentEvents.find(event => event.type === 'user/message' && event.data.source.kind === 'subagent-settled')
    assert.equal(notice?.data.source.senderSessionId, entry.id)
    assert.ok(notice.seq > toolResult.seq && notice.seq < firstTurn.seq)
    const childEvents = child.session.snapshotEvents()
    const childEnd = childEvents.find(event => event.type === 'turn/end')
    assert.equal(notice.data.source.stopReason, 'completed', JSON.stringify(childEnd?.data.reason))
    assert.equal(child.session.header.origin, 'subagent')
    assert.equal(child.session.header.parentSession, agent.id)
    assert.equal(child.session.requestContext()?.provider, route.provider)
    assert.equal(child.session.requestContext()?.model, route.model)

    const reply = childEvents.find(event => event.type === 'assistant/message')?.data.message
    assert.ok(reply?.content.some(block => block.type === 'text' && block.text === 'ACP child completed the task'))
    const parentReply = parentEvents.findLast(event => event.type === 'assistant/message')?.data.message
    assert.ok(parentReply?.content.some(block => block.type === 'text' && block.text === 'Parent received the result'))
    const parentBinding = parentReply.source.replayState.response.binding
    const childBinding = reply.source.replayState.response.binding
    assert.equal(childBinding.dshSessionId, entry.id)
    assert.equal(parentBinding.dshSessionId, agent.id)
    assert.notEqual(childBinding.remoteSessionId, parentBinding.remoteSessionId)

    const wire = (await readFile(join(directory, 'subagent-requests.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse)
    const parentPrompt = wire.find(event => event.method === 'session/prompt' && event.textBlocks.includes(input))
    const continuation = wire.filter(event => event.method === 'session/prompt').at(-1)
    const continuationText = continuation.textBlocks.filter(block => !block.startsWith('To delegate work to a child session visible in DSH,'))
    const noticeText = notice.data.content.map(block => block.text)
    assert.equal(parentPrompt.backend, 'child-fixture')
    if (ptc) {
      assert.equal(parentPrompt.mode, 'workspace-ask')
      assert.equal(wire.find(event => event.method === 'session/prompt' && event.sessionId === childBinding.remoteSessionId)?.mode,
        'workspace-never')
    }
    assert.equal(continuation.sessionId, parentBinding.remoteSessionId)
    assert.doesNotMatch(continuationText.join('\n'), /started subagent investigator|Complete the delegated task/)
    if (switchBackend) {
      assert.equal(continuation.backend, 'replacement')
      assert.notEqual(continuation.sessionId, parentPrompt.sessionId)
      assert.ok(continuationText.some(block => block.startsWith('DSH 会话交接')
        && block.includes('The parent delegated the fixture inspection.')))
      assert.deepEqual(continuationText.slice(-noticeText.length - 1), [input, ...noticeText])
      assert.equal(continuationText.join('\n').split('ACP child completed the task').length - 1, 1)
    } else {
      assert.equal(continuation.backend, 'child-fixture')
      assert.equal(continuation.sessionId, parentPrompt.sessionId)
      assert.ok(wire.some(event => event.method === 'session/resume' && event.sessionId === parentPrompt.sessionId))
      assert.deepEqual(continuation.textBlocks, noticeText)
    }
  } finally {
    await ctx.fiber.dispose()
    await rm(directory, { recursive: true, force: true })
  }
}
