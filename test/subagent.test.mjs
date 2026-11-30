import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import * as ACP from '../lib/index.js'

const hostLocation = process.env.DSH_ACP_TEST_HOST
const fixture = fileURLToPath(new URL('./fixtures/subagent-acp.mjs', import.meta.url))

const testOptions = {
  skip: !hostLocation && 'Set DSH_ACP_TEST_HOST to the absolute path to the installed DSH package.json',
  timeout: 30_000,
}

test('ACP tools create a native DSH child session on an ACP route', testOptions, () => verifySubagent(false))
test('ACP run_code creates a native DSH child session through PTC', testOptions, () => verifySubagent(true))

async function verifySubagent(ptc) {
  const requireHost = createRequire(hostLocation)
  const stock = name => import(pathToFileURL(requireHost.resolve('@deepseek-ai/' + name)).href)
  const { Context } = await stock('cordis')
  const { createUserMessage } = await stock('dsh-llm')
  const directory = await mkdtemp(join(tmpdir(), 'dsh-acp-subagent-'))
  const ctx = new Context()
  const route = { provider: 'acp-child-fixture', model: 'default' }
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
      await install('dsh-ptc-runtime-node')
      await install('dsh-tool-executor-ptc')
    } else {
      await install('dsh-tool-executor-native')
    }
    await ctx.plugin(ACP, { agents: [{
      id: 'child-fixture', command: process.execPath, args: ptc ? [fixture, 'ptc'] : [fixture], cwd: directory,
    }] }).await()

    const { agent } = await ctx.agents.create({ meta: { cwd: directory }, agentOptions: route })
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Delegate via DSH' }] }))
    await agent.whenIdle()
    const firstTurn = agent.session.snapshotEvents().find(event => event.type === 'turn/end')
    assert.equal(firstTurn?.data.reason.kind, 'completed', JSON.stringify(firstTurn?.data.reason))

    const { subagentCatalog } = ctx.sessionProjections.snapshot(agent.session, ['subagentCatalog']).values
    assert.equal(subagentCatalog.length, 1)
    const [entry] = subagentCatalog
    assert.equal(entry.name, 'investigator')
    assert.equal(entry.label, 'Check the fixture')
    assert.equal(entry.mode, 'continuable')
    const child = ctx.agents.get(entry.id)
    assert.ok(child)
    await ctx.subagents.waitForTreeWork(agent)
    await agent.whenIdle()

    const parentEvents = agent.session.snapshotEvents()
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
  } finally {
    await ctx.fiber.dispose()
    await rm(directory, { recursive: true, force: true })
  }
}
