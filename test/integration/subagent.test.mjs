import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { createDshAgent, installDshSessions, loadAcp, useDshHost } from '../fixtures/dsh-host.mjs'

const hostLocation = process.env.DSH_ACP_TEST_HOST
const fixture = fileURLToPath(new URL('../fixtures/subagent-acp.mjs', import.meta.url))

const testOptions = {
  skip: !hostLocation && 'Set DSH_ACP_TEST_HOST to the absolute path to the installed DSH package.json',
  timeout: 30_000,
}

test('ACP tools create a native DSH child and restore isolated ACP sessions', testOptions,
  t => verifySubagent(t, { restore: true }))
test('ACP run_code creates a native DSH child and restores isolated ACP sessions through PTC', testOptions,
  t => verifySubagent(t, { ptc: true, restore: true }))
test('ACP run_code forks a native DSH child with completed history and an independent ACP session', testOptions,
  t => verifySubagent(t, { ptc: true, fork: true, restore: true }))
test('Codex reuses the ACP connection for a child result and the next DSH turn until plugin disposal', testOptions,
  t => verifySubagent(t, { codex: true, ptc: true }))
test('Codex resumes the original thread if the ACP connection exits before the child result', testOptions,
  t => verifySubagent(t, { codex: true, disconnectBeforeNotice: true }))
test('switching ACP agents in the same DSH turn carries the child result and original user input', testOptions,
  t => verifySubagent(t, { switchBackend: true }))
test('a confirmed slash command does not block its child result on another ACP backend', testOptions,
  t => verifySubagent(t, { slash: true, switchBackend: true }))
test('a CLI without resume or load delivers a child result on the live session', testOptions,
  t => verifySubagent(t, { slash: true, newOnly: true }))
test('a confirmed slash command runs once when its child result opens a fresh session on the same backend', testOptions,
  t => verifySubagent(t, { slash: true, newOnly: true, disconnectBeforeNotice: true }))
test('cancelling an ACP parent stops its native child without prompting ACP again', testOptions,
  t => verifySubagent(t, { cancel: true }))
test('a follow-up queued behind a child cancellation runs as soon as the ACP parent stops', testOptions,
  t => verifySubagent(t, { cancel: true, followupWhileStopping: true }))
test('a child cancellation leaves older next-turn input queued until a new user message wakes ACP', testOptions,
  t => verifySubagent(t, { cancel: true, queueBeforeStopping: true }))
test('a real follow-up during cancellation runs after older queued input in FIFO order', testOptions,
  t => verifySubagent(t, { cancel: true, queueBeforeStopping: true, followupWhileStopping: true }))
test('steering queued input during cancellation runs it with its original message ID', testOptions,
  t => verifySubagent(t, { cancel: true, queueBeforeStopping: true, steerWhileStopping: true }))
test('a child cancellation received after the parent is idle leaves older input queued', testOptions,
  t => verifySubagent(t, { cancel: true, queueBeforeStopping: true, lateSettlement: true }))
test('the DSH session log preserves a slash command receipt across an ACP plugin reload', testOptions,
  t => verifySubagent(t, { slash: true, newOnly: true, reload: true }))

async function verifySubagent(t, {
  ptc = false, fork = false, restore = false, switchBackend = false, slash = false, newOnly = false, reload = false,
  codex = false, disconnectBeforeNotice = false,
  cancel = false, queueBeforeStopping = false, followupWhileStopping = false, steerWhileStopping = false, lateSettlement = false,
} = {}) {
  const stock = useDshHost(hostLocation)
  const ACP = await loadAcp(hostLocation)
  const { Context } = await stock('cordis')
  const { createUserMessage } = await stock('dsh-llm')
  const directory = await mkdtemp(join(tmpdir(), 'dsh-acp-subagent-'))
  const route = { provider: 'acp-child-fixture', model: 'default' }
  const childBackend = fork ? 'child-fixture' : 'worker'
  const childRoute = fork ? route : { provider: 'acp-worker', model: 'worker-model' }
  const replacement = { provider: 'acp-replacement', model: 'default' }
  const delegateTool = fork ? 'subagent_fork' : 'subagent'
  const agents = ['child-fixture', ...(!fork ? ['worker'] : []), ...(switchBackend ? ['replacement'] : [])].map(id => ({
    id, command: process.execPath,
    args: [fixture, directory, id, ptc ? 'ptc' : 'native', newOnly ? 'new-only' : 'resume', delegateTool,
      ...(codex && id === 'child-fixture' ? ['codex'] : [])],
    cwd: directory,
    ...(ptc && { permissionOptions: {
      'workspace-write:ask': { mode: 'workspace-ask' },
      'workspace-write:never': { mode: 'workspace-never' },
    } }),
  }))
  const followup = (agent, text) => {
    const message = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
    agent.followup(message)
    return message
  }
  const readWire = async () =>
    (await readFile(join(directory, 'subagent-requests.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse)
  let ctx
  let acp
  const boot = async () => {
    ctx = new Context()
    const install = async (name, config = {}) => {
      const module = await stock(name)
      await ctx.plugin(module.default ?? module, config).await()
    }
    await installDshSessions(ctx, hostLocation, join(directory, 'sessions'))
    await install('dsh-token-meter')
    if (restore) {
      if (ctx.get('sessionData')) await install('dsh-session-query-sqlite', { path: ':memory:', openAt: 'never' })
      else await install('dsh-session-query')
    }
    await install('dsh-system-prompt', { personaPrefix: 'Fixture system prompt' })
    await install('dsh-llm')
    await install('dsh-tools')
    await install('dsh-agent')
    await install('dsh-agent-loop')
    if (slash) await install('dsh-commands')
    await install('dsh-fs-local')
    await install('dsh-working-directory', { defaultDirectory: directory })
    await install('dsh-subagent')
    const provider = fork ? 'fork' : 'spawn'
    await install('dsh-subagent-' + provider + '-in-process', { providerName: provider })
    await install('dsh-tool-subagent', {
      provider, toolName: delegateTool, maxDepth: 1, ...(!fork && { agentOptions: childRoute }),
    })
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
    acp = ctx.plugin(ACP, { agents })
    await acp.await()
  }

  try {
    await boot()
    const parent = await createDshAgent(ctx, { meta: { cwd: directory }, agentOptions: route })
    const { agent } = parent
    const seedInput = 'Keep the inherited fixture decision.'
    if (fork) {
      followup(agent, seedInput)
      await agent.whenIdle()
      assertCompleted(agent.session.snapshotEvents())
    }
    const firstSeq = agent.session.seq
    let child
    let liveChildChecked = false
    const allowParentTurnEnd = cancel ? Promise.withResolvers() : undefined
    const allowChildTurnEnd = lateSettlement ? Promise.withResolvers() : undefined
    let childStoppingSignal
    const queuedInput = 'This user input was queued before stopping.'
    let queuedMessage
    const settlements = []
    if (cancel) ctx.on('agent/inbox/inserted', ({ agent: recipient, message }) => {
      if (recipient === agent && message.source.kind === 'subagent-settled') settlements.push(message.source)
    })
    ctx.on('agent/turn-stopping', async ({ agent: stopping, signal }) => {
      if (allowChildTurnEnd && stopping === child) {
        childStoppingSignal = signal
        await allowChildTurnEnd.promise
        return
      }
      if (stopping !== agent || child) return
      const { subagentCatalog } = ctx.sessionProjections.snapshot(agent.session, ['subagentCatalog']).values
      assert.equal(subagentCatalog.length, 1)
      child = ctx.agents.get(subagentCatalog[0].id)
      assert.ok(child)
      try {
        await t.waitFor(() => {
          const events = child.session.snapshotEvents()
          const end = events.findLast(event => event.type === 'turn/end')
          const [activity] = childActivity(events)
          assert.equal(activity?.data.activity.status, 'in_progress', JSON.stringify(end?.data.reason))
          assertContext(ctx, child.session, 12_345, 96_000, 0.025)
        }, { timeout: 5_000 })
        assert.equal(child.status, 'running')
        assert.deepEqual(ctx.sessionProjections.snapshot(agent.session, ['acpReportedCost']).values.acpReportedCost, {})
        assert.deepEqual(childActivity(agent.session.snapshotEvents()), [])
        liveChildChecked = true
        if (switchBackend) agent.model.select(replacement)
        if (disconnectBeforeNotice) {
          const prompt = (await readWire()).find(event => event.method === 'session/prompt' && event.backend === 'child-fixture')
          assert.ok(Number.isSafeInteger(prompt?.pid) && prompt.pid > 0 && prompt.pid !== process.pid)
          process.kill(prompt.pid)
          await t.waitFor(() => assert.throws(() => process.kill(prompt.pid, 0), { code: 'ESRCH' }), { timeout: 5_000 })
        }
        if (allowParentTurnEnd) {
          if (queueBeforeStopping) queuedMessage = followup(agent, queuedInput)
          if (allowChildTurnEnd) {
            // Let the child reach its own stopping hook, then hold it there until the parent is idle.
            await writeFile(join(directory, 'parent-stopping'), '')
            await t.waitFor(() => assert.ok(childStoppingSignal), { timeout: 5_000 })
          }
          agent.cancel({ kind: 'user' }, { keepInbox: true })
          // Keep the parent turn open while the test checks that its child was already aborted.
          await allowParentTurnEnd.promise
        }
      } finally {
        // Release the fixture after the parent's first reply and the child's live reports are visible.
        if (!allowChildTurnEnd) await writeFile(join(directory, 'parent-stopping'), '')
      }
      if (!allowChildTurnEnd) await ctx.subagents.waitForTreeWork(agent)
      if (reload) {
        // No continuation storage service is mounted in this fixture. Only the DSH session log survives.
        await acp.dispose()
        acp = ctx.plugin(ACP, { agents })
        await acp.await()
      }
    })
    const input = slash ? '/delegate' : 'Delegate via DSH'
    if (slash) {
      await t.waitFor(() => assert.ok(ctx.commands.list(agent).some(command => command.name === 'delegate')), { timeout: 5_000 })
      const execution = await ctx.commands.execute(agent, input, [], t.signal)
      assert.equal(execution?.result.kind, 'success')
    } else {
      followup(agent, input)
    }
    if (allowParentTurnEnd) {
      const nextInput = 'Continue after stopping the child.'
      let nextMessage
      const assertChildSettled = async () => {
        await ctx.subagents.waitForTreeWork(agent)
        assertAborted(child.session.snapshotEvents(), 'parent')
        assert.deepEqual(settlements.map(source => [source.senderSessionId, source.stopReason]), [[child.id, 'aborted']])
      }
      try {
        await t.waitFor(() => {
          assert.equal(liveChildChecked, true)
          if (allowChildTurnEnd) assert.equal(childStoppingSignal?.aborted, true)
          else assertAborted(child.session.snapshotEvents(), 'parent')
          assert.equal(agent.session.snapshotEvents().some(event => event.type === 'turn/end'), false)
        }, { timeout: 5_000 })
        if (!allowChildTurnEnd) await assertChildSettled()
        if (followupWhileStopping) nextMessage = followup(agent, nextInput)
        if (steerWhileStopping) {
          assert.ok(agent.inbox.remove(queuedMessage.id))
          agent.steer(queuedMessage)
        }
      } finally {
        allowParentTurnEnd.resolve()
        try {
          await agent.whenIdle()
          if (allowChildTurnEnd) {
            assert.equal(agent.status, 'idle')
            assert.deepEqual(settlements, [])
          }
        } finally {
          allowChildTurnEnd?.resolve()
        }
      }
      if (allowChildTurnEnd) {
        await assertChildSettled()
        await agent.whenIdle()
      }
      const stoppedEvents = agent.session.snapshotEvents()
      assertAborted(stoppedEvents, 'user')
      assert.ok(stoppedEvents.some(event => event.type === 'tool/call' && event.data.name === delegateTool))

      const wire = await readWire()
      const childPrompt = wire.find(event => event.method === 'session/prompt' && event.backend === childBackend)
      assert.ok(childPrompt)
      const childCancels = wire.filter(event => event.method === 'session/cancel' && event.backend === childBackend)
      if (!allowChildTurnEnd) assert.deepEqual(childCancels.map(event => event.sessionId), [childPrompt.sessionId])
      const parentPrompts = entries => entries.filter(event => event.method === 'session/prompt' && event.backend === 'child-fixture')
      if (!followupWhileStopping && !steerWhileStopping) {
        assert.equal(agent.status, 'idle')
        assert.deepEqual(parentPrompts(wire).map(event => event.textBlocks.at(-1)), [input])
        assert.equal(stoppedEvents.filter(event => event.type === 'turn/start').length, 1)
        assert.deepEqual(agent.inbox.nextTurn.map(message => message.id), queuedMessage ? [queuedMessage.id] : [])
        nextMessage = followup(agent, nextInput)
        await agent.whenIdle()
      }
      const stoppedTurnEnd = stoppedEvents.find(event => event.type === 'turn/end')
      const resumedEvents = agent.session.snapshotEvents().filter(event => event.seq > stoppedTurnEnd.seq)
      assertCompleted(resumedEvents)
      assert.deepEqual(notices(resumedEvents), [])
      const resumedUserMessages = resumedEvents.filter(event => event.type === 'user/message' && event.data.source.kind === 'user')
      const expectedMessages = [queuedMessage, nextMessage].filter(Boolean)
      assert.deepEqual(resumedUserMessages.map(event => event.data.id), expectedMessages.map(message => message.id))
      const reply = resumedEvents.findLast(event => event.type === 'assistant/message')?.data.message
      const expectedReply = steerWhileStopping ? 'Parent handled the queued user input' : 'Parent handled the new user input'
      assert.ok(reply?.content.some(block => block.type === 'text' && block.text === expectedReply))
      assert.deepEqual(parentPrompts(await readWire()).map(event => event.textBlocks.at(-1)),
        [input, ...expectedMessages.map(message => message.content[0].text)])
      return
    }
    await agent.whenIdle()
    const parentEvents = agent.session.snapshotEvents().filter(event => event.seq >= firstSeq)
    const firstTurn = assertCompleted(parentEvents)
    assert.equal(liveChildChecked, true)
    assert.equal(parentEvents.filter(event => event.type === 'turn/start').length, 1)

    const { subagentCatalog } = ctx.sessionProjections.snapshot(agent.session, ['subagentCatalog']).values
    assert.equal(subagentCatalog.length, 1)
    const [entry] = subagentCatalog
    assert.equal(entry.name, 'investigator')
    assert.equal(entry.label, 'Check the fixture')
    assert.equal(entry.mode, 'continuable')
    const toolName = ptc ? 'run_code' : delegateTool
    const spawn = parentEvents.find(event => event.type === 'tool/call' && event.data.name === toolName)
    assert.ok(spawn)
    const toolResult = parentEvents.find(event => event.type === 'tool/result' && event.data.message.source.callId === spawn.data.callId)
    assert.ok(toolResult && !toolResult.data.message.isError)
    if (ptc) {
      const dispatch = parentEvents.find(event => event.type === 'tool/ptc-dispatch' && event.data.name === delegateTool)
      assert.equal(dispatch?.data.rootCallId, spawn.data.callId)
      assert.equal(dispatch.data.isError, false)
    }
    const [notice] = notices(parentEvents)
    assert.equal(notices(parentEvents).length, 1)
    assert.equal(notice?.data.source.senderSessionId, entry.id)
    assert.ok(notice.seq > toolResult.seq && notice.seq < firstTurn.seq)
    const childEvents = child.session.snapshotEvents()
    const childEnd = assertCompleted(childEvents)
    assert.equal(notice.data.source.stopReason, 'completed', JSON.stringify(childEnd?.data.reason))
    assert.equal(child.session.header.origin, 'subagent')
    assert.equal(child.session.header.parentSession, agent.id)
    assert.equal(Boolean(child.session.header.isSeeded), fork)
    assert.equal(child.session.requestContext()?.provider, childRoute.provider)
    assert.equal(child.session.requestContext()?.model, childRoute.model)
    assertChildActivity(childEvents, ['child-read'])
    assert.deepEqual(childActivity(parentEvents), [])
    assertContext(ctx, child.session, 12_345, 96_000, 0.025)
    assertContext(ctx, agent.session, 2_400, 128_000, 0.01)
    assertTokens(ctx, child.session, 120, 20, 8)
    assertTokens(ctx, agent.session, 50, 0, 6)

    const reply = childEvents.findLast(event => event.type === 'assistant/message')?.data.message
    assert.ok(reply?.content.some(block => block.type === 'text' && block.text === 'ACP child completed the task'))
    const parentReply = parentEvents.findLast(event => event.type === 'assistant/message')?.data.message
    assert.ok(parentReply?.content.some(block => block.type === 'text' && block.text === 'Parent received the result'))
    const parentBinding = parentReply.source.replayState.response.binding
    const childBinding = reply.source.replayState.response.binding
    assert.equal(childBinding.dshSessionId, entry.id)
    assert.equal(parentBinding.dshSessionId, agent.id)
    assert.notEqual(childBinding.remoteSessionId, parentBinding.remoteSessionId)

    const wire = await readWire()
    const childPrompts = wire.filter(event => event.method === 'session/prompt' && event.sessionId === childBinding.remoteSessionId)
    assert.equal(childPrompts.length, 1)
    const [childPrompt] = childPrompts
    assert.equal(childPrompt.model, childRoute.model)
    assert.equal(childPrompt.backend, childBackend)
    assert.ok(childPrompt.textBlocks.includes('Complete the delegated task'))
    assert.equal(childPrompt.textBlocks.some(block => block.includes(seedInput)), fork)
    assert.ok(!childPrompt.textBlocks.includes(input))
    const parentPrompts = wire.filter(event => event.method === 'session/prompt' && event.textBlocks.includes(input))
    const [parentPrompt] = parentPrompts
    if (slash) {
      assert.equal(parentPrompts.length, 1, 'a confirmed slash command must only reach one ACP session')
      assert.deepEqual(parentPrompt.textBlocks, [input])
    }
    const continuation = wire.filter(event => event.method === 'session/prompt').at(-1)
    const continuationText = continuation.textBlocks.filter(block => !block.startsWith('To delegate work to a child session visible in DSH,'))
    const noticeText = notice.data.content.map(block => block.text)
    assert.equal(parentPrompt.backend, 'child-fixture')
    if (ptc) {
      assert.equal(parentPrompt.mode, 'workspace-ask')
      assert.equal(childPrompt.mode, 'workspace-never')
    }
    assert.equal(continuation.sessionId, parentBinding.remoteSessionId)
    assert.doesNotMatch(continuationText.join('\n'), /started subagent investigator|Complete the delegated task/)
    if (switchBackend || (newOnly && (disconnectBeforeNotice || reload))) {
      assert.equal(continuation.backend, switchBackend ? 'replacement' : 'child-fixture')
      assert.notEqual(continuation.sessionId, parentPrompt.sessionId)
      assert.ok(continuationText.some(block => block.startsWith('DSH 会话交接')
        && block.includes('The parent delegated the fixture inspection.')))
      const expected = slash ? noticeText : [input, ...noticeText]
      assert.deepEqual(continuationText.slice(-expected.length), expected)
      assert.equal(continuationText.join('\n').split('ACP child completed the task').length - 1, 1)
    } else {
      assert.equal(continuation.backend, 'child-fixture')
      assert.equal(continuation.sessionId, parentPrompt.sessionId)
      const resumes = wire.filter(event => event.method === 'session/resume' && event.sessionId === parentPrompt.sessionId)
      if (slash) {
        // The first ordinary input after a slash command also carries the deferred instructions.
        assert.match(continuation.textBlocks[0], /Fixture system prompt/)
        assert.match(continuation.textBlocks[1], /^To delegate work to a child session visible in DSH,/)
        assert.deepEqual(continuation.textBlocks.slice(2), noticeText)
      } else assert.deepEqual(continuation.textBlocks, noticeText)
      if (!codex) {
        assert.equal(continuation.pid, parentPrompt.pid)
        assert.deepEqual(resumes, [])
      } else {
        const prompts = wire.filter(event => event.method === 'session/prompt' && event.backend === 'child-fixture')
        assert.equal(prompts.length, 2)
        if (disconnectBeforeNotice) {
          assert.notEqual(continuation.pid, parentPrompt.pid)
          assert.deepEqual(resumes.map(event => event.pid), Array(3).fill(continuation.pid))
        } else {
          assert.equal(continuation.pid, parentPrompt.pid)
          assert.deepEqual(resumes, [])
          const afterTurn = await readWire()
          assert.ok(!afterTurn.some(event => event.method === 'session/close' && event.pid === parentPrompt.pid))

          const nextInput = 'Continue in the next DSH turn.'
          const nextSeq = agent.session.seq
          followup(agent, nextInput)
          await agent.whenIdle()
          assertCompleted(agent.session.snapshotEvents().filter(event => event.seq >= nextSeq))
          const nextRequests = (await readWire()).slice(afterTurn.length).filter(event =>
            event.backend === 'child-fixture' && ['session/resume', 'session/prompt'].includes(event.method))
          assert.deepEqual(nextRequests.map(event => event.method), ['session/prompt'])
          const nextPrompt = nextRequests.at(-1)
          assert.equal(nextPrompt.pid, parentPrompt.pid)
          assert.ok(nextRequests.every(event => event.pid === nextPrompt.pid && event.sessionId === parentPrompt.sessionId))
          assert.deepEqual(nextPrompt.textBlocks, [nextInput])
          await acp.dispose()
          await t.waitFor(() => assert.throws(() => process.kill(parentPrompt.pid, 0), { code: 'ESRCH' }), { timeout: 5_000 })
          assert.ok((await readWire()).some(event => event.method === 'session/close' && event.pid === parentPrompt.pid))
        }
      }
    }
    if (restore) {
      await ctx.sessions.flush(agent.session)
      await parent.dispose()
      await ctx.fiber.dispose()
      ctx = undefined

      await boot()
      const { agent: restoredParent } = await ctx.agents.resume({ resumeSessionId: agent.id })
      assert.equal(ctx.agents.get(entry.id), undefined)
      assert.deepEqual(ctx.sessionProjections.snapshot(restoredParent.session, ['subagentCatalog']).values.subagentCatalog, [entry])
      assertContext(ctx, restoredParent.session, 2_400, 128_000, 0.01)
      assertTokens(ctx, restoredParent.session, 50, 0, 6)
      const restored = await ctx.sessionQuery.observeSession(entry.id, { signal: t.signal })
      try {
        assert.equal(restored.header.parentSession, restoredParent.id)
        assertChildActivity(restored.events, ['child-read'])
        assertUsage(restored.projections.values, 12_345, 96_000, 0.025)
        assertTokenTotals(restored.projections.values.tokenUsage, 120, 20, 8)
      } finally {
        restored[Symbol.dispose]()
      }

      const recheck = 'Recheck the child fixture.'
      const messageId = await ctx.subagents.sendMessage(restoredParent, entry.id, [{ type: 'text', text: recheck }], { signal: t.signal })
      await ctx.subagents.waitForTreeWork(restoredParent)
      await restoredParent.whenIdle()
      let recheckText
      const rechecked = await ctx.sessionQuery.observeSession(entry.id, { signal: t.signal })
      try {
        assertCompleted(rechecked.events)
        const context = rechecked.events.findLast(event => event.type === 'request/context')?.data
        assert.equal(context?.provider, childRoute.provider)
        assert.equal(context?.model, childRoute.model)
        assertChildActivity(rechecked.events, ['child-read', 'child-recheck'])
        assertUsage(rechecked.projections.values, 20_000, 96_000, 0.04)
        assertTokenTotals(rechecked.projections.values.tokenUsage, 180, 30, 12)
        assert.deepEqual(notices(rechecked.events), [])
        const message = rechecked.events.find(event => event.type === 'user/message' && event.data.id === messageId)?.data
        assert.equal(message?.source.kind, 'agent-message')
        assert.equal(message.source.senderSessionId, restoredParent.id)
        recheckText = message.content.map(block => block.text)
        assert.ok(recheckText.some(block => block.includes(recheck)))
      } finally {
        rechecked[Symbol.dispose]()
      }
      assertCompleted(restoredParent.session.snapshotEvents())
      assert.deepEqual(childActivity(restoredParent.session.snapshotEvents()), [])
      assertContext(ctx, restoredParent.session, 3_200, 128_000, 0.02)
      assertTokens(ctx, restoredParent.session, 90, 0, 11)

      const restoredNotices = notices(restoredParent.session.snapshotEvents())
      assert.equal(restoredNotices.length, 2)
      const [, recheckNotice] = restoredNotices
      assert.equal(recheckNotice.data.source.senderSessionId, entry.id)
      assert.equal(recheckNotice.data.source.stopReason, 'completed')
      const resumedWire = (await readWire()).slice(wire.length)
      assert.deepEqual(resumedWire.map(({ method, backend, model, sessionId }) => [method, backend, model, sessionId]), [
        ['session/resume', childBackend, childRoute.model, childBinding.remoteSessionId],
        ['session/prompt', childBackend, childRoute.model, childBinding.remoteSessionId],
        ['session/resume', 'child-fixture', route.model, parentBinding.remoteSessionId],
        ['session/prompt', 'child-fixture', route.model, parentBinding.remoteSessionId],
      ])
      assert.deepEqual(resumedWire[1].textBlocks, recheckText)
      assert.deepEqual(resumedWire[3].textBlocks, recheckNotice.data.content.map(block => block.text))
    }
  } finally {
    await ctx?.fiber.dispose()
    await rm(directory, { recursive: true, force: true })
  }
}

function assertCompleted(events) {
  const end = events.findLast(event => event.type === 'turn/end')
  assert.equal(end?.data.reason.kind, 'completed', JSON.stringify(end?.data.reason))
  return end
}

function assertAborted(events, kind) {
  const end = events.find(event => event.type === 'turn/end')
  assert.deepEqual(end?.data.reason, { kind: 'aborted', reason: { kind } })
}

const notices = events => events.filter(event => event.type === 'user/message' && event.data.source.kind === 'subagent-settled')
const childActivity = events => events.filter(event =>
  event.type === 'plugin:dsh-acp/tool-activity' && event.data.activity.id.startsWith('child-'))

function assertChildActivity(events, ids) {
  const records = childActivity(events)
  assert.deepEqual(records.map(({ data: { activity } }) => [activity.id, activity.status]), ids.flatMap(id => [
    [id, 'in_progress'], [id, 'completed'],
  ]))
  assert.equal(new Set(records.map(record => record.data.id)).size, ids.length)
  for (let i = 0; i < records.length; i += 2) {
    const [start, end] = records.slice(i, i + 2)
    assert.equal(start.data.activity.kind, 'read')
    assert.equal(start.data.id, end.data.id)
    assert.equal(end.data.mirrored, undefined)
    assert.deepEqual(end.data.activity.output, { text: 'Child fixture data' })
  }
}

function assertContext(ctx, session, used, window, cost) {
  assertUsage(ctx.sessionProjections.snapshot(session, ['acpContextUsage', 'acpReportedCost']).values, used, window, cost)
}

function assertUsage({ acpContextUsage, acpReportedCost }, used, window, cost) {
  assert.equal(acpContextUsage.contextWindow, window)
  assert.equal(acpContextUsage.pressureTokens, used)
  assert.deepEqual(acpReportedCost, { cost: { amount: cost, currency: 'USD' } })
}

function assertTokens(ctx, session, uncachedInputTokens, cacheReadTokens, outputTokens) {
  assertTokenTotals(ctx.sessionProjections.snapshot(session, ['tokenUsage']).values.tokenUsage,
    uncachedInputTokens, cacheReadTokens, outputTokens)
}

function assertTokenTotals(usage, uncachedInputTokens, cacheReadTokens, outputTokens) {
  assert.deepEqual(usage, {
    uncachedInputTokens, cacheReadTokens, outputTokens, cacheWriteTokens: 0,
  })
}
