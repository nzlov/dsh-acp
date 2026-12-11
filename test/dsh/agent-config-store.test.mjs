import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Config } from '../../lib/config.js'
import { openAcpAgentConfigStore, resolveManagedAcpAgents } from '../../lib/dsh/agent-config-store.js'
import { ACP_SETTINGS_REMOTE_NAME, acpSettingsRemoteDescriptor } from '../../lib/dsh/settings-remote.js'
import { useDshHost } from '../fixtures/dsh-host.mjs'

const hostLocation = process.env.DSH_ACP_TEST_HOST
const empty = { overrides: {}, customAgents: {} }
const program = (id, fields = {}) => ({ id, command: id, args: [], env: {}, contextWindows: {}, ...fields })
const scan = (id, detected, fields = {}) => ({
  id, displayName: id.toUpperCase(), detected, command: id, args: ['acp'], candidateCommands: [id],
  ...(detected && { resolvedPath: '/path/' + id }), needsPermissionMappingHint: true, ...fields,
})
const discoveredAgents = [
  scan('codex', true, { command: 'codex-acp', args: [], needsPermissionMappingHint: false }),
  scan('agy', false),
  scan('claude', true),
  scan('opencode', false),
  scan('pi', true, { command: '' }),
]
const ids = agents => agents.map(agent => agent.id)

test('legacy tools flags are ignored by the plugin config schema', () => {
  const raw = { id: 'codex', command: 'codex-acp', tools: false }
  const config = Config({ agents: [raw] })
  assert.deepEqual(config.agents, [program('codex', { command: 'codex-acp', permissionOptions: {} })])
  const defaults = Config({})
  assert.deepEqual(defaults.agents, [])
  assert.equal(defaults.injectDshPrompt, true)
  assert.equal(Config({ injectDshPrompt: false }).injectDshPrompt, false)
  assert.equal(raw.tools, false)
  const serialized = JSON.stringify(Config)
  assert.equal(serialized.includes('"tools"'), false)
  assert.throws(() => Config({ agents: [{ ...raw, id: 'Codex' }] }))
})

test('auto discovery shows all built-ins and enables detected commands by default', () => {
  const { items, activeAgents, autoDiscoveryActive } = resolveManagedAcpAgents({
    configAgents: [], discoveredAgents, state: empty,
  })
  assert.equal(autoDiscoveryActive, true)
  assert.deepEqual(ids(items), ['codex', 'agy', 'claude', 'opencode', 'pi'])
  assert.deepEqual(ids(activeAgents), ['codex', 'claude'])
  assert.equal(items[0].resolvedPath, '/path/codex')
  assert.deepEqual(items[1].candidateCommands, ['agy'])
  assert.equal(items[1].enabled, false)
  assert.equal(items[4].enabled, true)
})

test('configured and custom agents merge with discovery metadata and user overrides', () => {
  const configAgents = [program('other'), program('agy', { command: '/custom/agy', args: ['acp', '--flag'] })]
  const state = {
    overrides: {
      agy: { enabled: false },
      claude: { enabled: true, command: '/other/claude', env: { LANG: 'C' }, maxPromptRequestBytes: 8192 },
      other: { enabled: true, args: ['edited'], contextWindows: { model: 4096 }, maxPromptTextCharacters: 4000 },
    },
    customAgents: {
      custom: { ...program('custom'), enabled: true, permissionOptions: { default: { allowed: false } } },
      inactive: { ...program('inactive'), enabled: false },
      agy: { ...program('agy'), enabled: true },
    },
  }
  const { items, activeAgents, autoDiscoveryActive } = resolveManagedAcpAgents({ configAgents, discoveredAgents, state })
  assert.equal(autoDiscoveryActive, false)
  assert.deepEqual(ids(items), ['codex', 'agy', 'claude', 'opencode', 'pi', 'other', 'custom', 'inactive'])
  assert.deepEqual(ids(activeAgents), ['claude', 'other', 'custom'])
  assert.equal(items[0].enabled, false)
  assert.deepEqual(items[1], {
    ...configAgents[1], source: 'config', displayName: 'AGY', detected: false, candidateCommands: ['agy'],
    needsPermissionMappingHint: true, enabled: false, hasOverride: true,
  })
  assert.deepEqual(activeAgents[0], program('claude', {
    command: '/other/claude', args: ['acp'], env: { LANG: 'C' }, maxPromptRequestBytes: 8192,
  }))
  assert.deepEqual(activeAgents[1], program('other', {
    args: ['edited'], contextWindows: { model: 4096 }, maxPromptTextCharacters: 4000,
  }))
  assert.equal(items[6].needsPermissionMappingHint, false)
  assert.equal(items[7].needsPermissionMappingHint, true)
})

test('remote methods accept strict settings inputs and return a list response', () => {
  const remote = acpSettingsRemoteDescriptor
  assert.equal(ACP_SETTINGS_REMOTE_NAME, 'acpSettings')
  assert.deepEqual(Object.keys(remote.methods), [
    'acpSettings/list', 'acpSettings/rescan', 'acpSettings/setPromptInjection', 'acpSettings/save', 'acpSettings/remove',
  ])
  const view = resolveManagedAcpAgents({ configAgents: [], discoveredAgents, state: empty })
  const response = { injectDshPrompt: false, autoDiscoveryActive: view.autoDiscoveryActive, items: view.items }
  for (const method of Object.values(remote.methods)) assert.deepEqual(method.result.create().parse(response), response)
  const setPromptInjection = remote.methods['acpSettings/setPromptInjection'].parameters[0].strictCodec.create()
  assert.equal(setPromptInjection.parse(false), false)
  assert.throws(() => setPromptInjection.parse('false'))
  const save = remote.methods['acpSettings/save'].parameters[0].strictCodec.create()
  const remove = remote.methods['acpSettings/remove'].parameters[0].strictCodec.create()
  const input = { id: 'custom', source: 'custom', command: 'my-acp', enabled: true }
  assert.deepEqual(save.parse(input), input)
  assert.throws(() => save.parse({ ...input, tools: false }))
  assert.throws(() => save.parse({ ...input, command: '' }))
  assert.equal(remove.parse('my-acp'), 'my-acp')
  assert.throws(() => remove.parse('My ACP'))
})

test('persists edits, rejects invalid writes and restores defaults when an override is removed', {
  skip: !hostLocation && 'Set DSH_ACP_TEST_HOST to the absolute path to the installed DSH package.json',
}, async () => {
  const stock = useDshHost(hostLocation)
  const { Context } = await stock('cordis')
  const ctx = new Context()
  const directory = await mkdtemp(join(tmpdir(), 'dsh-acp-agent-config-'))
  const configAgents = [program('configured', { args: ['default'] })]
  const sources = { configAgents, discoveredAgents }
  let store
  async function open() {
    const fiber = ctx.plugin({
      inject: ['storageDomain'],
      async apply(scope) { store = await openAcpAgentConfigStore(scope) },
    })
    await fiber.await()
    return fiber
  }

  try {
    for (const [name, config] of [
      ['dsh-storage', {}], ['dsh-storage-json', { root: directory }], ['dsh-storage-domain', { backend: 'json' }],
    ]) {
      const module = await stock(name)
      await ctx.plugin(module.default ?? module, config).await()
    }
    const first = await open()
    assert.deepEqual(store.getState(), empty)
    const builtin = { id: 'codex', source: 'builtin', enabled: false }
    const edited = { id: 'configured', source: 'config', enabled: true, args: ['edited'], cwd: '/work' }
    const custom = { id: 'custom', source: 'custom', enabled: true, command: '/opt/custom-acp' }
    for (const invalid of [
      { ...custom, id: 'codex' },
      { ...custom, id: 'configured' },
      { ...custom, id: 'Invalid' },
      { ...custom, command: '  ' },
      { ...custom, env: { KEY: 4 } },
      { ...custom, contextWindows: { model: 0 } },
      { ...custom, maxPromptTextCharacters: 1.5 },
      { ...custom, tools: false },
      { ...builtin, source: 'config' },
    ]) await assert.rejects(store.saveAgent(invalid, sources))
    await assert.rejects(store.removeAgent('../custom', sources))
    assert.deepEqual(store.getState(), empty)

    await Promise.all([
      store.saveAgent(builtin, sources),
      store.saveAgent(edited, sources),
      store.saveAgent(custom, sources),
    ])
    const saved = store.getState()
    assert.deepEqual(saved.overrides, {
      codex: { enabled: false }, configured: { enabled: true, args: ['edited'], cwd: '/work' },
    })
    assert.deepEqual(saved.customAgents.custom, { ...program('custom', { command: custom.command }), enabled: true })
    saved.overrides.codex.enabled = true
    assert.equal(store.getState().overrides.codex.enabled, false)
    await store.close()
    await assert.rejects(store.saveAgent(custom, sources), /已关闭/)
    await first.dispose()

    const second = await open()
    assert.equal(store.getState().overrides.codex.enabled, false)
    assert.equal(store.getState().customAgents.custom.command, custom.command)
    await store.saveAgent({ ...custom, command: 'updated-acp', enabled: false }, sources)
    assert.equal(store.getState().customAgents.custom.command, 'updated-acp')
    assert.equal(store.getState().customAgents.custom.enabled, false)
    await store.saveAgent({ id: 'configured', source: 'config', enabled: true }, sources)
    const afterEdit = resolveManagedAcpAgents({ ...sources, state: store.getState() })
    assert.deepEqual(afterEdit.activeAgents, configAgents)
    await Promise.all([
      store.removeAgent('codex', sources), store.removeAgent('configured', sources), store.removeAgent('custom', sources),
    ])
    assert.deepEqual(store.getState(), empty)
    const afterReset = resolveManagedAcpAgents({ configAgents: [], discoveredAgents, state: store.getState() })
    assert.ok(afterReset.activeAgents.some(agent => agent.id === 'codex'))
    await second.dispose()
  } finally {
    await ctx.fiber.dispose()
    await rm(directory, { recursive: true, force: true })
  }
})
