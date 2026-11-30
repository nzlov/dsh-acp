import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { openOptionStore } from '../lib/option-store.js'

const hostLocation = process.env.DSH_ACP_TEST_HOST

test('ACP remembers options for each model while retaining explicit session overrides', {
  skip: !hostLocation && 'Set DSH_ACP_TEST_HOST to the absolute path to the installed DSH package.json',
}, async () => {
  const requireHost = createRequire(hostLocation)
  const stock = packageName => import(pathToFileURL(requireHost.resolve('@deepseek-ai/' + packageName)).href)
  const { Context } = await stock('cordis')
  const { defineDomain, domainTable } = await stock('dsh-storage-domain')
  const { z } = await import('zod')
  const directory = await mkdtemp(join(tmpdir(), 'dsh-acp-options-'))
  const ctx = new Context()
  const route = { provider: 'acp-codex', model: 'model-a' }
  const otherModel = { ...route, model: 'model-b' }
  const otherBackend = { ...route, provider: 'acp-other' }
  const legacySession = 'existing-session'
  const explicitSession = 'explicit-session'
  const newSession = 'new-session'

  try {
    for (const [name, config] of [
      ['dsh-storage', {}],
      ['dsh-storage-json', { root: directory }],
      ['dsh-storage-domain', { backend: 'json' }],
    ]) {
      const module = await stock(name)
      await ctx.plugin(module.default ?? module, config).await()
    }

    const legacy = await ctx.storageDomain.open(defineDomain({
      name: 'dsh_acp_options', version: 1, layout: 'per-record',
      tables: { selections: domainTable(z.array(z.object({ id: z.string(), value: z.boolean() }))) },
    }))
    const legacyKey = createHash('sha256')
      .update(JSON.stringify([legacySession, route.provider, route.model])).digest('hex')
    await legacy.table('selections').put(legacyKey, [{ id: 'fast-mode', value: false }])
    await legacy.close()

    let store
    const open = async () => {
      const fiber = ctx.plugin({
        inject: ['storageDomain'],
        async apply(scope) { store = await openOptionStore(scope) },
      })
      await fiber.await()
      return fiber
    }
    const save = (session, id, value, selectedRoute = route, check = () => {}) =>
      store.save(session, { ...selectedRoute, id, value }, check)
    const read = (session, selectedRoute = route) => Object.fromEntries(store.read(session, selectedRoute))

    const first = await open()
    assert.deepEqual(read(legacySession), { 'fast-mode': false })
    assert.deepEqual(read(newSession), {})
    await Promise.all([
      save(explicitSession, 'fast-mode', true),
      save(explicitSession, 'collaboration_mode', 'plan'),
      save(explicitSession, 'fast-mode', false, otherModel),
    ])
    assert.deepEqual(read(newSession), { 'fast-mode': true, collaboration_mode: 'plan' })
    assert.deepEqual(read(legacySession), { 'fast-mode': false, collaboration_mode: 'plan' })
    await assert.rejects(save(explicitSession, 'collaboration_mode', 'stale', route, () => {
      throw new Error('model changed')
    }), /model changed/)
    await save(legacySession, 'collaboration_mode', 'default')
    await first.dispose()

    const reopened = await open()
    assert.deepEqual(read(newSession), { 'fast-mode': true, collaboration_mode: 'default' })
    assert.deepEqual(read(explicitSession), { 'fast-mode': true, collaboration_mode: 'plan' })
    assert.deepEqual(read(legacySession), { 'fast-mode': false, collaboration_mode: 'default' })
    assert.deepEqual(read(newSession, otherModel), { 'fast-mode': false })
    assert.deepEqual(read(newSession, otherBackend), {})
    await reopened.dispose()
  } finally {
    await ctx.fiber.dispose()
    await rm(directory, { recursive: true, force: true })
  }
})
