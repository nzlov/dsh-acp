import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { createDshAgent, installDshSessions, loadAcp, useDshHost } from '../fixtures/dsh-host.mjs'

const hostLocation = process.env.DSH_ACP_TEST_HOST
const fixture = new URL('../fixtures/mock-acp.mjs', import.meta.url)
const options = {
  skip: !hostLocation && 'Set DSH_ACP_TEST_HOST to the installed DSH package.json',
  timeout: 20_000,
}

async function boot(t, { emptyPath = false, beforeStart } = {}) {
  const stock = useDshHost(hostLocation)
  const { Context } = await stock('cordis')
  const ACP = await loadAcp(hostLocation)
  const ctx = new Context()
  const directory = await mkdtemp(join(tmpdir(), 'dsh-acp-settings-'))
  const previousPath = process.env.PATH
  process.env.PATH = emptyPath ? '' : directory
  t.after(async () => {
    try {
      await ctx.fiber.dispose()
    } finally {
      if (previousPath === undefined) delete process.env.PATH
      else process.env.PATH = previousPath
      await rm(directory, { force: true, recursive: true })
    }
  })
  await beforeStart?.(directory)
  await installDshSessions(ctx, hostLocation, join(directory, 'sessions'))
  for (const [name, config] of [
    ['dsh-storage'],
    ['dsh-storage-json', { root: join(directory, 'storage') }],
    ['dsh-storage-domain', { backend: 'json' }],
    ['dsh-typert-registry'],
    ['dsh-system-prompt', { personaPrefix: 'Fixture DSH system prompt' }],
    ['dsh-llm'],
    ['dsh-tools'],
    ['dsh-tool-executor-native'],
    ['dsh-agent'],
    ['dsh-agent-loop'],
    ['dsh-credentials-local', { path: join(directory, 'credentials.yml'), watch: false }],
    ['dsh-host-webserver', { host: '127.0.0.1', port: 0 }],
    ['dsh-client-connection'],
    ['dsh-api-remote-access'],
    ['dsh-api-gateway'],
  ]) {
    const plugin = await stock(name)
    await ctx.plugin(plugin.default ?? plugin, config ?? {}).await()
  }
  ctx.provide('sessionController', {})
  const origin = ctx.webServer.getOrigin()
  let entryUrl
  if (ctx.connection.authenticatedUrl) {
    ctx.webServer.register({
      kind: 'exact', path: '/',
      handler(req, res) {
        if (ctx.connection.authorizeIndex(req, res)) res.end('ACP settings fixture')
      },
    })
    entryUrl = ctx.connection.authenticatedUrl(origin)
  } else {
    await ctx.plugin(await stock('dsh-host-authentication-token'), {}).await()
    const entries = []
    ctx.emit(ctx.webServer, 'webserver/entry-url', origin, entries)
    entryUrl = entries.find(entry => entry.open)?.url
    assert.ok(entryUrl)
  }
  const installAcp = () => ctx.plugin(ACP, { agents: [] }).await()
  const acp = await installAcp()
  const auth = await fetch(entryUrl, { redirect: 'manual' })
  assert.equal(auth.status, 303)
  const cookie = auth.headers.get('set-cookie').split(';', 1)[0]

  async function remote(method, args = {}) {
    const rpcId = randomUUID()
    const response = await fetch(new URL('/api/' + method, origin), {
      method: 'POST', headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ type: 'client-request', method, rpcId, payload: { args } }),
    })
    const body = await response.text()
    assert.equal(response.status, 200, method + ': ' + body)
    const envelope = JSON.parse(body)
    assert.equal(envelope.rpcId, rpcId)
    assert.equal(envelope.result.ok, true, method + ': ' + JSON.stringify(envelope.result))
    return envelope.result.value
  }

  const providers = () => ctx.llm.listProviders().map(provider => provider.id)
  return { acp, ctx, directory, installAcp, remote, providers }
}

async function installFakeAcp(directory) {
  const binary = join(directory, 'claude-agent-acp')
  const script = `#!${process.execPath}
process.argv.splice(2, 0, process.argv[2] ?? 'discovered', ${JSON.stringify(directory)})
void import(${JSON.stringify(fixture.href)})
`
  await writeFile(binary, script, { mode: 0o700 })
  return binary
}

function builtin(view, id = 'claude') {
  const item = view.items.find(candidate => candidate.id === id)
  assert.equal(item?.source, 'builtin')
  return item
}

async function disableBuiltinRoutes(remote, keep) {
  const view = await remote('acpSettings/list')
  for (const { id, source, enabled } of view.items) {
    if (source === 'builtin' && enabled && id !== keep) {
      await remote('acpSettings/save', { input: { source, id, enabled: false } })
    }
  }
  return view
}

test('zero ACP routes keep the settings, options, and quota HTTP endpoints available', options, async t => {
  const { ctx, directory, remote, providers } = await boot(t, { emptyPath: true })
  await disableBuiltinRoutes(remote)
  assert.deepEqual(providers(), [])
  const view = await remote('acpSettings/list')
  assert.equal(view.autoDiscoveryActive, true)
  assert.ok(view.items.length > 0)
  assert.ok(view.items.every(item => item.source === 'builtin' && !item.enabled))

  const { agent } = await createDshAgent(ctx, { meta: { cwd: directory } })
  for (const provider of ['acp-removed', 'acp-claude']) {
    agent.model.select({ provider, model: 'old-model' })
    assert.equal(agent.model.current().provider, provider)
    assert.equal(await remote('acpOptions/list', { agentId: agent.id }), null)
    assert.equal(await remote('acpQuota/get', { agentId: agent.id, refresh: true }), null)
  }
})

const executableOptions = { ...options, skip: options.skip || process.platform === 'win32' && 'POSIX executable fixture' }

test('an empty agents list registers a detected client before startup completes', executableOptions, async t => {
  const { ctx, directory, remote, providers } = await boot(t, { beforeStart: installFakeAcp })
  assert.ok(providers().includes('acp-claude'))
  const view = await remote('acpSettings/list')
  assert.equal(view.autoDiscoveryActive, true)
  const item = builtin(view)
  assert.equal(item.detected, true)
  assert.equal(item.enabled, true)
  assert.equal(item.resolvedPath, join(directory, 'claude-agent-acp'))
  assert.deepEqual((await ctx.llm.listModels('acp-claude')).map(model => model.id), ['discovered-model'])
})

test('ACP settings rescan and mutations replace live routes across zero providers', executableOptions, async t => {
  const { acp, ctx, directory, installAcp, remote, providers } = await boot(t)
  const initial = builtin(await disableBuiltinRoutes(remote, 'claude'))
  assert.deepEqual(providers(), initial.enabled ? ['acp-claude'] : [])
  const binary = await installFakeAcp(directory)
  const discovered = builtin(await remote('acpSettings/rescan'))
  assert.equal(discovered.enabled, true)
  assert.equal(discovered.resolvedPath, binary)
  assert.deepEqual(providers(), ['acp-claude'])

  const { agent } = await createDshAgent(ctx, { meta: { cwd: directory } })
  const agentId = agent.id
  const updates = []
  ctx.on('llm/models-updated', provider => updates.push(provider))
  assert.equal(await remote('acpSettings/refreshModels', { id: 'claude' }), 1)
  assert.deepEqual(updates, ['acp-claude'])
  agent.model.select({ provider: 'acp-claude', model: 'discovered-model' })
  assert.ok(await remote('acpOptions/list', { agentId }))

  const entry = { source: 'builtin', id: 'claude' }
  const disabled = builtin(await remote('acpSettings/save', { input: { ...entry, enabled: false } }))
  assert.equal(disabled.enabled, false)
  assert.equal(disabled.hasOverride, true)
  assert.deepEqual(providers(), [])
  assert.equal(await remote('acpOptions/list', { agentId }), null)
  assert.equal(await remote('acpQuota/get', { agentId, refresh: false }), null)
  assert.equal(builtin(await remote('acpSettings/rescan')).enabled, false)
  assert.deepEqual(providers(), [])

  const enabled = builtin(await remote('acpSettings/save', { input: { ...entry, enabled: true, args: ['tuned'] } }))
  assert.equal(enabled.enabled, true)
  assert.deepEqual(enabled.args, ['tuned'])
  assert.deepEqual(providers(), ['acp-claude'])
  assert.deepEqual((await ctx.llm.listModels('acp-claude')).map(model => model.id), ['tuned-model'])
  agent.model.select({ provider: 'acp-claude', model: 'tuned-model' })
  assert.equal((await remote('acpOptions/list', { agentId })).model, 'tuned-model')

  const restored = builtin(await remote('acpSettings/remove', { id: 'claude' }))
  assert.equal(restored.hasOverride, false)
  assert.deepEqual(restored.args, [])
  assert.deepEqual((await ctx.llm.listModels('acp-claude')).map(model => model.id), ['discovered-model'])

  const custom = {
    source: 'custom', id: 'local', enabled: true, command: process.execPath,
    args: [fileURLToPath(fixture), 'custom', directory],
  }
  const added = await remote('acpSettings/save', { input: custom })
  assert.equal(added.items.find(item => item.id === 'local')?.source, 'custom')
  assert.deepEqual(providers(), ['acp-claude', 'acp-local'])
  assert.deepEqual((await ctx.llm.listModels('acp-local')).map(model => model.id), ['custom-model'])

  await rm(binary)
  const [scanned, removed] = await Promise.all([
    remote('acpSettings/rescan'),
    remote('acpSettings/remove', { id: 'local' }),
  ])
  assert.equal(builtin(scanned).detected, initial.detected)
  assert.equal(builtin(scanned).resolvedPath, initial.resolvedPath)
  assert.ok(removed.items.every(item => item.id !== 'local'))
  const final = await remote('acpSettings/list')
  assert.equal(builtin(final).detected, initial.detected)
  assert.ok(final.items.every(item => item.id !== 'local'))
  if (initial.enabled) await remote('acpSettings/save', { input: { ...entry, enabled: false } })
  assert.deepEqual(providers(), [])

  const { LlmAdapter } = await useDshHost(hostLocation)('dsh-llm')
  const occupied = ctx.llm.registerAdapter(['acp-local'], new LlmAdapter())
  try {
    await assert.rejects(remote('acpSettings/save', { input: custom }), /acpSettings\/save/)
    assert.ok((await remote('acpSettings/list')).items.every(item => item.id !== 'local'))
    agent.model.select({ provider: 'acp-local', model: 'custom-model' })
    assert.equal(await remote('acpOptions/list', { agentId }), null)
  } finally {
    occupied()
  }
  assert.deepEqual(providers(), [])

  await remote('acpSettings/save', { input: custom })
  assert.deepEqual(providers(), ['acp-local'])
  await acp.dispose()
  assert.deepEqual(providers(), [])
  await installAcp()
  assert.deepEqual(providers(), ['acp-local'])
  assert.deepEqual((await remote('acpSettings/list')).items.find(item => item.id === 'local')?.args, custom.args)
})

test('ACP prompt injection switches live and persists across plugin reload', options, async t => {
  const { ctx, directory, acp, installAcp, remote } = await boot(t, { emptyPath: true })
  const { createUserMessage } = await useDshHost(hostLocation)('dsh-llm')
  for (const id of ['prompt-a', 'prompt-b']) {
    await remote('acpSettings/save', { input: {
      source: 'custom', id, enabled: true, command: process.execPath,
      args: [fileURLToPath(fixture), id, directory, 'trace-continuation'],
    } })
  }
  const wire = async () => (await readFile(join(directory, 'requests.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse)

  async function run(text, id = 'prompt-a', agent) {
    agent ??= (await createDshAgent(ctx, { meta: { cwd: directory } })).agent
    agent.model.select({ provider: 'acp-' + id, model: id + '-model' })
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
    await agent.whenIdle()
    const end = agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')
    assert.equal(end?.data.reason.kind, 'completed', JSON.stringify(end?.data.reason))
    const prompt = (await wire()).findLast(event => event.method === 'session/prompt')
    assert.equal(prompt.backend, id)
    assert.equal(prompt.promptText.at(-1), text)
    return prompt
  }

  assert.equal((await remote('acpSettings/list')).injectDshPrompt, true)
  assert.match((await run('Default prompt injection')).promptText[0], /Fixture DSH system prompt/)
  assert.equal((await remote('acpSettings/setPromptInjection', { enabled: false })).injectDshPrompt, false)

  const { agent } = await createDshAgent(ctx, { meta: { cwd: directory } })
  const first = await run('First input without injection', 'prompt-a', agent)
  const next = await run('Continue the same session', 'prompt-a', agent)
  const switched = await run('Continue on another backend', 'prompt-b', agent)
  assert.deepEqual(first.promptText, ['First input without injection'])
  assert.deepEqual(next.promptText, ['Continue the same session'])
  assert.equal(next.sessionId, first.sessionId)
  assert.match(switched.promptText[0], /^DSH 会话交接[\s\S]*Continue the same session/u)
  assert.doesNotMatch(switched.promptText[0], /Fixture DSH system prompt/u)
  assert.deepEqual(switched.promptText.slice(1), ['Continue on another backend'])

  await acp.dispose()
  await rm(join(directory, switched.sessionId))
  await installAcp()
  assert.equal((await remote('acpSettings/list')).injectDshPrompt, false)
  const rebuilt = await run('Rebuild the missing ACP session', 'prompt-b', agent)
  assert.ok((await wire()).some(event => event.method === 'session/resume' && event.sessionId === switched.sessionId))
  assert.notEqual(rebuilt.sessionId, switched.sessionId)
  assert.match(rebuilt.promptText[0], /^DSH 会话交接[\s\S]*Continue on another backend/u)
  assert.doesNotMatch(rebuilt.promptText[0], /Fixture DSH system prompt/u)
  assert.deepEqual(rebuilt.promptText.slice(1), ['Rebuild the missing ACP session'])

  assert.equal((await remote('acpSettings/setPromptInjection', { enabled: true })).injectDshPrompt, true)
  assert.match((await run('Prompt injection enabled again')).promptText[0], /Fixture DSH system prompt/)
})
