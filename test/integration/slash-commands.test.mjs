import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createDshAgent, installDshSessions, loadAcp, useDshHost } from '../fixtures/dsh-host.mjs'

const hostLocation = process.env.DSH_ACP_TEST_HOST
const fixture = fileURLToPath(new URL('../fixtures/mock-acp.mjs', import.meta.url))

test('stock DSH discovers, updates and executes the current ACP session’s slash commands', {
  skip: !hostLocation && 'Set DSH_ACP_TEST_HOST to the absolute path to the installed DSH package.json',
  timeout: 30_000,
}, async t => {
  const stock = useDshHost(hostLocation)
  const { Context } = await stock('cordis')
  const { createUserMessage, fileHandleText, LlmAdapter } = await stock('dsh-llm')
  const ctx = new Context()
  const directory = await mkdtemp(join(tmpdir(), 'dsh-acp-slash-'))
  t.after(async () => {
    try {
      await ctx.fiber.dispose()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  const personaPrefix = 'Fixture instructions for reviewing ACP changes.'
  const configs = {
    'dsh-system-prompt': { personaPrefix },
    'dsh-fs-local': { cwd: directory },
    'dsh-attachment-local': { dshHome: directory },
  }
  await installDshSessions(ctx, hostLocation, join(directory, 'sessions'))
  for (const name of [
    'dsh-fs-local', 'dsh-attachment-local', 'dsh-system-prompt', 'dsh-llm',
    'dsh-tools', 'dsh-tool-executor-native', 'dsh-agent', 'dsh-agent-loop',
    'dsh-commands', 'dsh-token-meter', 'dsh-compaction-basic', 'dsh-command-compact',
  ]) {
    const plugin = await stock(name)
    await ctx.plugin(plugin.default ?? plugin, configs[name] ?? {}).await()
  }
  class NativeFixture extends LlmAdapter {
    async *stream() { assert.fail('the native model received an ACP command') }
  }
  const native = { provider: 'native-fixture', model: 'shared-model' }
  await ctx.plugin({
    inject: ['llm'],
    apply(scope) { scope.llm.registerAdapter([native.provider], new NativeFixture()) },
  }).await()
  const ACP = await loadAcp(hostLocation)
  await ctx.plugin(ACP, { agents: ['slash-a', 'slash-b'].map(id => ({
    id, command: process.execPath, args: [fixture, id, directory], cwd: directory,
  })) }).await()

  const shared = { provider: 'acp-slash-a', model: 'shared-model' }
  const create = async () => (await createDshAgent(ctx, { meta: { cwd: directory }, agentOptions: shared })).agent
  const first = await create()
  const second = await create()
  const execute = (agent, line, attachments = []) => ctx.commands.execute(agent, line, attachments, t.signal)
  const wire = async () => (await readFile(join(directory, 'requests.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse)
  const expectCatalog = (agent, expected) => t.waitFor(() => {
    const list = ctx.commands.list(agent)
    assert.equal(list.find(command => command.name === 'compact')?.definitionId, '@deepseek-ai/dsh-command-compact')
    assert.deepEqual(list.filter(command => command.name !== 'compact').map(({ name, description, input }) =>
      [name, description, input?.hint]), expected)
  }, { timeout: 5_000 })
  const returnToAcp = async (agent, expected) => {
    const before = (await wire()).length
    agent.model.select(native)
    await expectCatalog(agent, [])
    agent.model.select(shared)
    await expectCatalog(agent, expected)
    assert.deepEqual((await wire()).slice(before).filter(row => row.method === 'session/prompt'), [])
  }
  const promptAfter = async (agent, submit) => {
    const before = (await wire()).length
    const route = agent.model.current()
    const fromSeq = agent.session.seq
    await submit()
    await agent.whenIdle()
    const turn = agent.session.snapshotEvents(fromSeq).findLast(event => event.type === 'turn/end')?.data
    const prompts = (await wire()).slice(before).filter(row => row.method === 'session/prompt')
    const details = JSON.stringify({ route, turn, prompts })
    assert.equal(turn?.reason.kind, 'completed', details)
    assert.equal(prompts.length, 1, details)
    const [request] = prompts
    assert.equal('acp-' + request.backend, route.provider)
    assert.equal(request.model, route.model)
    return request
  }
  const commandPrompt = (agent, line, attachments) => promptAfter(agent, async () => {
    const execution = await execute(agent, line, attachments)
    assert.equal(execution?.result.kind, 'success', JSON.stringify(execution))
  })
  const sendCommand = async (agent, line, expectedLine = line) => {
    const request = await commandPrompt(agent, line)
    assert.deepEqual(request.prompt, [{ type: 'text', text: expectedLine }])
    return request.sessionId
  }
  const sendText = async (agent, remoteId, text) => {
    const block = { type: 'text', text }
    const message = createUserMessage({ source: { kind: 'user' }, content: [block] })
    const request = await promptAfter(agent, () => agent.followup(message))
    assert.equal(request.sessionId, remoteId)
    assert.deepEqual(request.prompt.at(-1), block)
    const prefix = request.prompt.slice(0, -1).map(part => part.text).join('\n')
    assert.ok(!prefix.includes(text), 'the ordinary input occurs once')
    return prefix
  }

  const compact = ['acp-compact', 'Compact this ACP session', undefined]
  const initial = [
    compact,
    ['acp-model', 'Choose the ACP model', 'model name'],
    ['review', 'Review working tree changes', 'paths to review'],
  ]
  await expectCatalog(first, initial)
  await expectCatalog(second, initial)
  // /model belongs to the stock composer. /compact has a real Host handler.
  assert.equal(await execute(first, '/model'), undefined)
  const nativeCompact = await execute(first, '/compact')
  assert.equal(nativeCompact?.result.kind, 'success', JSON.stringify(nativeCompact))
  assert.deepEqual((await wire()).filter(row => row.method === 'session/prompt'), [])

  const firstRemote = await sendCommand(first, '/review  \tpaths with spaces\n  include fixtures  \n')
  const note = 'Keep these review findings for the other backend.'
  const firstPrefix = await sendText(first, firstRemote, note)
  assert.ok(firstPrefix.includes(personaPrefix), 'the first ordinary input receives the deferred system instructions')
  assert.equal(await sendText(first, firstRemote, 'Continue reviewing the same files.'), '')

  const visibleReviews = []
  const stopObserving = ctx.on('commands/change', () => {
    const review = ctx.commands.list(first).find(command => command.name === 'review')
    if (review) visibleReviews.push(review)
  })
  assert.equal(await sendCommand(first, '/acp-model\t  current model  ', '/model\t  current model  '), firstRemote)
  assert.ok(!(await wire()).some(row => row.method === 'session/resume' && row.sessionId === firstRemote))
  const updated = [compact, ['review', 'Recheck review findings', 'finding IDs']]
  await expectCatalog(first, updated)
  assert.ok(visibleReviews.some(command => command.input?.hint === 'finding IDs'), 'a native commands/change exposes the new input hint')
  assert.equal(await execute(first, '/acp-model'), undefined)
  await expectCatalog(second, initial)
  assert.equal(await sendCommand(first, '/acp-compact', '/compact'), firstRemote)
  await expectCatalog(first, [])
  assert.equal(await execute(first, '/review'), undefined)
  await expectCatalog(second, initial)
  const afterClear = (await wire()).length
  const afterClearReviews = visibleReviews.length
  await returnToAcp(first, [])
  // Leave the first session idle while the second backend process publishes its own updated catalog.
  const secondRemote = await sendCommand(second, '/acp-model second workspace', '/model second workspace')
  assert.notEqual(secondRemote, firstRemote)
  await expectCatalog(second, updated)
  await sendText(first, firstRemote, 'Continue the session with the cleared command list.')
  const resumed = (await wire()).slice(afterClear).filter(row => row.sessionId === firstRemote)
  assert.ok(resumed.some(row => row.method === 'session/resume'), JSON.stringify(resumed))
  await expectCatalog(first, [])
  stopObserving()
  assert.deepEqual(visibleReviews.slice(afterClearReviews), [], 'returning to the ACP session briefly restored /review')
  assert.equal(await execute(first, '/review'), undefined)

  await returnToAcp(second, updated)
  assert.equal(await execute(second, '/acp-model'), undefined)
  second.model.select({ ...shared, model: 'alternate-model' })
  const alternate = [['outline', 'Outline with the alternate model', undefined]]
  await expectCatalog(second, alternate)
  await sendCommand(second, '/outline')
  await expectCatalog(first, [])

  first.model.select({ ...shared, provider: 'acp-slash-b' })
  await expectCatalog(first, [['review', 'Review a commit range', 'base..head']])
  const reviewLine = '/review  main..topic\n  include docs  '
  const switchedRemote = await sendCommand(first, reviewLine)
  assert.notEqual(switchedRemote, firstRemote)
  assert.ok((await wire()).some(row => row.method === 'session/new' && row.backend === 'slash-b' && row.sessionId === switchedRemote))

  const handoff = await sendText(first, switchedRemote, 'Use the review findings from the first backend.')
  assert.ok(handoff.includes(note), 'the first ordinary input on the new backend receives the deferred handoff')
  assert.equal(await sendText(first, switchedRemote, 'Summarize the open findings.'), '')
  assert.equal(await sendCommand(first, reviewLine), switchedRemote, 'a deliberate resubmission has a new message ID')

  const file = await ctx.attachments.saveFile({ name: 'review-notes.txt', data: Buffer.from('Check the screenshot.') })
  const receiptId = 'first-session-review-notes'
  const releaseReceipt = ctx.commands.registerFileReceiptResolver((agent, id) =>
    agent === first && id === receiptId ? file : undefined)
  const png = {
    type: 'image', name: 'review.png', mediaType: 'image/png',
    data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGM4oCAAAAKUAPHrl2sSAAAAAElFTkSuQmCC',
  }
  try {
    const line = '/review  compare notes\n  and screenshot  '
    const attached = await commandPrompt(first, line, [{ type: 'file', receiptId }, png])
    assert.equal(attached.sessionId, switchedRemote)
    assert.deepEqual(attached.prompt, [
      { type: 'text', text: line },
      { type: 'text', text: fileHandleText(file, ctx.attachments.fileHostPath(file)) },
      { type: 'image', mimeType: png.mediaType, data: png.data },
    ])
  } finally {
    releaseReceipt()
  }

  first.model.select(native)
  await expectCatalog(first, [])
  assert.equal(await execute(first, '/review'), undefined)
  await expectCatalog(second, alternate)
})
