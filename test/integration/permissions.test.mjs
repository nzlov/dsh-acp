import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createDshAgent, installDshSessions, loadAcp, useDshHost } from '../fixtures/dsh-host.mjs'

const hostLocation = process.env.DSH_ACP_TEST_HOST
const testOptions = {
  skip: !hostLocation && 'Set DSH_ACP_TEST_HOST to the absolute path to the installed DSH package.json',
  timeout: 30_000,
}

const codexModes = [
  { sandbox: 'read-only', approval: 'ask', mode: 'read-only' },
  { sandbox: 'workspace-write', approval: 'ask', mode: 'workspace-write' },
  { sandbox: 'danger-full-access', approval: 'never', mode: 'agent-full-access' },
]

for (const [id, setter] of [
  ['permissions-v1', 'session/set_config_option'],
  ['permissions-legacy', 'session/set_mode'],
]) {
  test(`stock DSH syncs Codex permissions via ${setter} before prompting the same resumed session`, testOptions, async t => {
    const fixture = await boot(t, id)
    const options = await fixture.options.list(fixture.agent, new AbortController().signal)
    assert.deepEqual(options?.options, [])
    await assertPermissionTurns(fixture, setter, codexModes)
  })
}

test('stock DSH resolves permissionOptions for a different ACP agent using sandbox and approval', testOptions, async t => {
  const fixture = await boot(t, 'permissions-mapped', {
    'read-only:ask': { mode: 'review' },
    'read-only:never': { mode: 'review-without-approval' },
    'workspace-write:ask': { mode: 'edit-workspace' },
  })
  await assertPermissionTurns(fixture, 'session/set_config_option', [
    { sandbox: 'read-only', approval: 'ask', mode: 'review' },
    { sandbox: 'read-only', approval: 'never', mode: 'review-without-approval' },
    { sandbox: 'workspace-write', approval: 'ask', mode: 'edit-workspace' },
  ])
})

test('stock DSH automatically maps declared permission modes and keeps explicit overrides', testOptions, async t => {
  const fixture = await boot(t, 'permissions-auto', { 'read-only:ask': { mode: 'review' } })
  await assertPermissionTurns(fixture, 'session/set_config_option', [
    { sandbox: 'workspace-write', approval: 'ask', mode: 'workspace-write' },
    { sandbox: 'read-only', approval: 'ask', mode: 'review' },
    { sandbox: 'read-only', approval: 'never', mode: 'read-only:never' },
  ])
})

test('stock DSH blocks a restricted turn on an unmapped ACP agent', testOptions, async t => {
  const fixture = await boot(t, 'permissions-unmapped')
  fixture.setPermissions('read-only', 'ask')
  const reason = await fixture.turn('This restricted input must stay in DSH.')
  assert.equal(reason?.kind, 'error', JSON.stringify(reason))
  assert.match(reason.error.message, /permissions-unmapped/)
  assert.match(reason.error.message, /read-only:ask/)
  assert.match(reason.error.message, /permissionOptions/)
  assert.deepEqual((await fixture.wire()).filter(entry => entry.method === 'session/prompt'), [])
})

test('stock DSH crops AGY mode to default/plan, syncs permissions, and restores baseline when exiting plan', testOptions, async t => {
  const fixture = await boot(t, 'agy-mode')
  const signal = new AbortController().signal
  const initialOptions = await fixture.options.list(fixture.agent, signal)
  assert.deepEqual(initialOptions?.options, [{
    id: 'mode',
    name: 'Permission mode',
    type: 'select',
    currentValue: 'default',
    values: [
      { id: 'default', name: 'Default' },
      { id: 'plan', name: 'Plan' },
    ],
  }])
  await assert.rejects(
    fixture.options.select(fixture.agent, { provider: 'acp-agy-mode', model: 'default', id: 'mode', value: 'auto' }, signal),
    error => error.code === 'dsh-acp/option-unavailable',
  )

  fixture.setPermissions('workspace-write', 'ask')
  assert.equal((await fixture.turn('Turn 1: workspace-write ask'))?.kind, 'completed')

  fixture.setPermissions('danger-full-access', 'never', true)
  assert.equal((await fixture.turn('Turn 2: autoReview syncs auto'))?.kind, 'completed')
  assert.equal((await fixture.options.list(fixture.agent, signal))?.options[0]?.currentValue, 'default')

  await fixture.options.select(fixture.agent, { provider: 'acp-agy-mode', model: 'default', id: 'mode', value: 'plan' }, signal)
  assert.equal((await fixture.turn('Turn 3: plan stays active under autoReview'))?.kind, 'completed')

  fixture.setPermissions('workspace-write', 'ask', false)
  assert.equal((await fixture.turn('Turn 4: plan stays active across permission change'))?.kind, 'completed')

  await fixture.options.select(fixture.agent, { provider: 'acp-agy-mode', model: 'default', id: 'mode', value: 'default' }, signal)
  assert.equal((await fixture.turn('Turn 5: exiting plan restores workspace-write baseline'))?.kind, 'completed')

  fixture.setPermissions('danger-full-access', 'never', true)
  await fixture.options.select(fixture.agent, { provider: 'acp-agy-mode', model: 'default', id: 'mode', value: 'plan' }, signal)
  assert.equal((await fixture.turn('Turn 6: enter plan again under autoReview'))?.kind, 'completed')

  await fixture.options.select(fixture.agent, { provider: 'acp-agy-mode', model: 'default', id: 'mode', value: 'default' }, signal)
  assert.equal((await fixture.turn('Turn 7: exiting plan restores auto under autoReview'))?.kind, 'completed')

  fixture.setPermissions('danger-full-access', 'never', false)
  assert.equal((await fixture.turn('Turn 8: danger-full-access without autoReview restores default'))?.kind, 'completed')

  const prompts = (await fixture.wire()).filter(entry => entry.method === 'session/prompt')
  assert.deepEqual(prompts.map(entry => entry.mode), [
    'default',
    'auto',
    'plan',
    'plan',
    'default',
    'plan',
    'auto',
    'default',
  ])
})

async function assertPermissionTurns(fixture, setter, scenarios) {
  let sessionId
  const expected = []
  for (const [index, { sandbox, approval, mode }] of scenarios.entries()) {
    fixture.setPermissions(sandbox, approval)
    const input = `Turn ${index + 1} with ${sandbox} and ${approval}`
    const reason = await fixture.turn(input)
    assert.equal(reason?.kind, 'completed', JSON.stringify(reason))

    const wire = await fixture.wire()
    const prompts = wire.filter(entry => entry.method === 'session/prompt')
    assert.equal(prompts.length, index + 1, 'each DSH turn sends exactly one ACP prompt')
    const prompt = prompts.at(-1)
    sessionId ??= prompt.sessionId
    assert.ok(sessionId)
    assert.equal(prompt.sessionId, sessionId)
    assert.equal(prompt.text.at(-1), input)

    if (index > 0) expected.push({ method: 'session/close', sessionId })
    expected.push(
      { method: index === 0 ? 'session/new' : 'session/resume', sessionId },
      setter === 'session/set_config_option'
        ? { method: setter, sessionId, configId: 'mode', value: mode }
        : { method: setter, sessionId, modeId: mode },
      { method: 'session/prompt', sessionId, mode },
    )
    // Catalog probes can open a separate ACP session on the same route.
    assert.deepEqual(wire.filter(entry => entry.sessionId === sessionId).map(({ text, ...entry }) => entry), expected)
  }
}

async function boot(t, id, permissionOptions) {
  const stock = useDshHost(hostLocation)
  const ACP = await loadAcp(hostLocation)
  const { Context } = await stock('cordis')
  const { createUserMessage } = await stock('dsh-llm')
  const { setSandboxMode } = await stock('dsh-sandbox-policy')
  const directory = await mkdtemp(join(tmpdir(), 'dsh-acp-permissions-'))
  const wirePath = join(directory, 'requests.jsonl')
  const ctx = new Context()
  t.after(async () => {
    try {
      await ctx.fiber.dispose()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  await installDshSessions(ctx, hostLocation, join(directory, 'sessions'))
  for (const [name, config] of [
    ['dsh-system-prompt'],
    ['dsh-llm'],
    ['dsh-tools'],
    ['dsh-tool-executor-native'],
    ['dsh-agent'],
    ['dsh-agent-loop'],
    ['dsh-sandbox-policy', { mode: 'workspace-write', workspaceRoot: directory }],
    ['dsh-user-approval', { policy: 'ask' }],
    ['dsh-storage'],
    ['dsh-storage-json', { root: join(directory, 'storages') }],
    ['dsh-storage-domain', { backend: 'json' }],
    ['dsh-typert-registry'],
  ]) {
    const plugin = await stock(name)
    await ctx.plugin(plugin.default ?? plugin, config ?? {}).await()
  }

  let autoReview = false
  ctx.provide('sessionController', {})
  ctx.provide('permissionPresets', { current: () => autoReview ? 'auto' : 'default' })

  let command = process.execPath
  let args = ['--input-type=module', '--eval', `await (${mockAcp.toString()})()`, '--', id, wirePath]
  if (id === 'agy-mode') {
    command = join(directory, 'agy')
    await writeFile(command, `#!/usr/bin/env node
(${mockAcp.toString()})().catch(error => {
  console.error(error)
  process.exitCode = 1
})
`, { mode: 0o700 })
    args = ['acp', id, wirePath]
  }
  await ctx.plugin(ACP, { startupTimeoutMs: 5_000, agents: [{
    id,
    command,
    args,
    cwd: directory,
    ...(permissionOptions && { permissionOptions }),
  }] }).await()
  await new Promise(resolve => ctx.inject(['acpOptions'], () => resolve()))
  const { agent } = await createDshAgent(ctx, {
    meta: { cwd: directory },
    agentOptions: { provider: `acp-${id}`, model: 'default' },
  })

  return {
    agent,
    get options() { return ctx.get('acpOptions') },
    setPermissions(sandbox, approval, auto = false) {
      setSandboxMode(agent.session, sandbox)
      ctx.approval.setPolicy(agent, approval)
      autoReview = auto
    },
    async turn(input) {
      const seq = agent.session.seq
      agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: input }] }))
      await agent.whenIdle()
      return agent.session.snapshotEvents(seq).findLast(event => event.type === 'turn/end')?.data.reason
    },
    async wire() {
      const log = await readFile(wirePath, 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error
        return ''
      })
      return log.trim().split('\n').filter(Boolean).map(JSON.parse)
    },
  }
}

// The subprocess exposes the same v1 protocol for catalog probes and turns.
async function mockAcp() {
  const assert = (await import('node:assert/strict')).default
  const { randomUUID } = await import('node:crypto')
  const { appendFileSync, readFileSync } = await import('node:fs')
  const { createInterface } = await import('node:readline')
  const acpIndex = process.argv[2] === 'acp' ? 3 : 1
  const [variant, wirePath] = process.argv.slice(acpIndex)
  const legacy = variant === 'permissions-legacy'
  const codex = legacy || variant === 'permissions-v1'
  const agyMode = variant === 'agy-mode'
  const options = agyMode
    ? [
        { value: 'default', name: 'Default' },
        { value: 'acceptEdits', name: 'Accept edits' },
        { value: 'auto', name: 'Auto' },
        { value: 'plan', name: 'Plan' },
      ]
    : (codex
        ? ['fixture-default', 'read-only', 'workspace-write', 'agent-full-access']
        : variant === 'permissions-auto' ? ['fixture-default', 'review', 'read-only', 'workspace-write', 'read-only:never']
        : ['fixture-default', 'review', 'review-without-approval', 'edit-workspace']
      ).map(value => ({ value, name: value }))
  const values = options.map(option => option.value)
  let sessionId
  let mode = agyMode ? 'default' : 'fixture-default'

  const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n')
  const update = value => send({ method: 'session/update', params: { sessionId, update: value } })
  const record = (method, data) => appendFileSync(wirePath, JSON.stringify({ method, ...data }) + '\n')
  const modes = () => ({
    currentModeId: mode,
    availableModes: values.map(id => ({ id, name: id })),
  })
  const configOptions = () => [{
    type: 'select', id: 'mode', category: 'mode', name: 'Permission mode', currentValue: mode, options,
  }]
  const advertisedModes = () => legacy ? { modes: modes() } : { configOptions: configOptions() }

  function request(method, params) {
    switch (method) {
      case 'initialize':
        return {
          protocolVersion: 1,
          agentInfo: { name: codex ? '@agentclientprotocol/codex-acp' : 'fixture-acp', version: '1.0.0' },
          agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } },
        }
      case 'session/new':
        sessionId = randomUUID()
        record(method, { sessionId })
        update({ sessionUpdate: 'usage_update', used: 0, size: 64_000 })
        return { sessionId, ...advertisedModes() }
      case 'session/resume': {
        sessionId = params.sessionId
        const history = readFileSync(wirePath, 'utf8').trim().split('\n').map(JSON.parse)
          .filter(entry => entry.sessionId === sessionId)
        assert.equal(history[0]?.method, 'session/new', 'ACP resume must refer to a saved session')
        mode = history.findLast(entry => entry.method === 'session/prompt')?.mode ?? mode
        record(method, { sessionId })
        return advertisedModes()
      }
      case 'session/set_config_option':
        record(method, { sessionId: params.sessionId, configId: params.configId, value: params.value })
        assert.equal(params.sessionId, sessionId)
        assert.equal(legacy, false)
        assert.equal(params.configId, 'mode')
        assert.ok(values.includes(params.value))
        mode = params.value
        return { configOptions: configOptions() }
      case 'session/set_mode':
        record(method, { sessionId: params.sessionId, modeId: params.modeId })
        assert.equal(params.sessionId, sessionId)
        assert.equal(legacy, true)
        assert.ok(values.includes(params.modeId))
        mode = params.modeId
        return {}
      case 'session/prompt':
        record(method, { sessionId: params.sessionId, mode, text: params.prompt.map(block => block.text) })
        assert.equal(params.sessionId, sessionId)
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Permission fixture reply.' } })
        return { stopReason: 'end_turn' }
      case 'session/close':
        record(method, { sessionId })
        return {}
      default:
        throw new Error('Unexpected ACP method ' + method)
    }
  }

  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line)
    try {
      const result = request(method, params)
      if (id !== undefined) send({ id, result })
    } catch (error) {
      if (id !== undefined) send({ id, error: { code: -32603, message: error.message } })
    }
  }
}
