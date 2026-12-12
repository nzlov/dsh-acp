import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { readAgyQuota } from '../../lib/acp/agy-quota.js'
import { readCodexContextWindows } from '../../lib/acp/codex-catalog.js'
import { acpProcessEnv } from '../../lib/acp/process-env.js'

function setEnvironment(t, values) {
  for (const [name, value] of Object.entries(values)) {
    const previous = process.env[name]
    t.after(() => {
      if (previous === undefined) delete process.env[name]
      else process.env[name] = previous
    })
    process.env[name] = value
  }
}

test('ACP inherits launch and login values and requires route opt-in for other variables', t => {
  setEnvironment(t, {
    HOME: '/ambient-home',
    XDG_CONFIG_HOME: '/ambient-config',
    CODEX_HOME: '/ambient-codex',
    PI_CODING_AGENT_DIR: '/ambient-pi', PI_ACP_PI_COMMAND: '/ambient-bin/pi',
    DSH_ACP_TEST_SECRET: 'ambient',
    CODEX_ROLLOUT_TRACE_ROOT: '/ambient-trace',
  })
  const env = acpProcessEnv()
  assert.equal(env.PATH, process.env.PATH)
  assert.equal(env.HOME, '/ambient-home')
  assert.equal(env.XDG_CONFIG_HOME, '/ambient-config')
  assert.equal(env.CODEX_HOME, '/ambient-codex')
  assert.equal(env.PI_CODING_AGENT_DIR, '/ambient-pi')
  assert.equal(env.PI_ACP_PI_COMMAND, '/ambient-bin/pi')
  assert.equal(env.DSH_ACP_TEST_SECRET, undefined)
  assert.equal(env.CODEX_ROLLOUT_TRACE_ROOT, undefined)

  const route = acpProcessEnv({
    [process.platform === 'win32' ? 'Path' : 'PATH']: '/route-bin',
    HOME: '/route-home', DSH_ACP_TEST_SECRET: 'explicit', CODEX_ROLLOUT_TRACE_ROOT: '/route-trace',
    CODEX_HOME: undefined,
    PI_CODING_AGENT_DIR: '/route-pi', PI_ACP_PI_COMMAND: '/route-bin/pi',
  })
  assert.equal(route.PATH, '/route-bin')
  assert.equal(route.HOME, '/route-home')
  assert.equal(route.DSH_ACP_TEST_SECRET, 'explicit')
  assert.equal(route.CODEX_ROLLOUT_TRACE_ROOT, '/route-trace')
  assert.equal(route.CODEX_HOME, undefined)
  assert.equal(route.PI_CODING_AGENT_DIR, '/route-pi')
  assert.equal(route.PI_ACP_PI_COMMAND, '/route-bin/pi')
})

test('AGY quota and Codex catalog launch with the filtered route environment', {
  skip: process.platform === 'win32', timeout: 10_000,
}, async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-acp-process-env-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const command = join(cwd, 'fixture')
  setEnvironment(t, { DSH_ACP_TEST_SECRET: 'ambient', CODEX_PATH: command })
  await writeFile(command, '#!/usr/bin/env node\nvoid (' + serveAuxiliary.toString() + ')()', { mode: 0o700 })
  const config = {
    id: 'fixture', cwd, command, args: [], env: { HOME: '/route-home', CUSTOM_PROVIDER_TOKEN: 'explicit' },
    contextWindows: {},
  }

  const quota = await readAgyQuota(config, 'acp-agy', 3_000, t.signal)
  assert.equal(quota.groups[0]?.buckets[0]?.remainingPercent, 50)
  const models = await readCodexContextWindows(config, 3_000, t.signal)
  assert.equal(models.get('fixture'), 12_345)
})

async function serveAuxiliary() {
  const { default: assert } = await import('node:assert/strict')
  assert.equal(process.env.DSH_ACP_TEST_SECRET, undefined)
  assert.equal(process.env.HOME, '/route-home')
  assert.equal(process.env.CUSTOM_PROVIDER_TOKEN, 'explicit')
  const args = process.argv.slice(2)
  if (args[0] === 'debug') {
    assert.deepEqual(args, ['debug', 'models', '--bundled'])
    console.log(JSON.stringify({ models: [{ slug: 'fixture', context_window: 12_345 }] }))
  } else {
    assert.deepEqual(args, ['--print', '/usage', '--output-format', 'json'])
    console.log(JSON.stringify({
      status: 'SUCCESS', command: { data: { groups: [{
        name: 'Test', buckets: [{ id: 'weekly', name: 'Weekly', window: 'weekly', remaining_fraction: 0.5 }],
      }] } },
    }))
  }
}
