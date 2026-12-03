import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { StdioBackend } from '../../lib/acp/stdio.js'
import { agyPermissionMode, codexPermissionMode, launchArgs } from '../../lib/acp/permissions.js'

test('AGY model, option and command probes use a sandbox without auto-approval', {
  skip: process.platform === 'win32', timeout: 10_000,
}, async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-acp-agy-probe-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const command = join(cwd, 'agy')
  await writeFile(command, '#!' + process.execPath + '\nvoid (' + serveProbe.toString() + ')()', { mode: 0o700 })
  const backend = new StdioBackend({
    id: 'agy', command, cwd, contextWindows: {},
    args: [
      'acp', '--disable-telemetry', '--sandbox=false', '--dangerously-skip-permissions',
      '--', 'positional', '--dangerously-skip-permissions=true',
    ],
    env: {}, permissionOptions: { 'danger-full-access:never': { skip_approval: true } },
  }, 3_000, 'acp-agy')

  assert.deepEqual(await backend.models(t.signal), [{ id: 'fixture', name: 'Fixture' }])
  const inspection = await backend.inspect('fixture', t.signal)
  assert.deepEqual(inspection.options, [{ id: 'explain', name: 'Explain', type: 'boolean', currentValue: false }])

  const session = await backend.open({
    cwd, probe: true, permissions: { sandbox: 'danger-full-access', approval: 'never' },
  }, t.signal)
  try {
    await session.syncPermissions(t.signal)
    assert.deepEqual(await session.waitForCommands(t.signal), [{ name: 'help', description: 'Show help' }])
  } finally {
    await session.close()
  }
})

async function serveProbe() {
  const { default: assert } = await import('node:assert/strict')
  const { createInterface } = await import('node:readline')
  assert.deepEqual(process.argv.slice(2), [
    'acp', '--disable-telemetry', '--sandbox', '--dangerously-skip-permissions=false', '--', 'positional',
  ])
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method } = JSON.parse(line)
    assert.ok(method === 'initialize' || method === 'session/new', method)
    const result = method === 'initialize' ? { protocolVersion: 1 } : {
      sessionId: 'probe', configOptions: [
        { type: 'select', id: 'model', category: 'model', name: 'Model', currentValue: 'fixture',
          options: [{ value: 'fixture', name: 'Fixture' }] },
        { type: 'boolean', id: 'explain', name: 'Explain', currentValue: false },
        { type: 'boolean', id: 'skip_approval', name: 'Skip approval', currentValue: false },
      ],
    }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
    if (method === 'session/new') {
      const notify = update => process.stdout.write(JSON.stringify({
        jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'probe', update },
      }) + '\n')
      notify({ sessionUpdate: 'usage_update', used: 2, size: 100 })
      notify({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'help', description: 'Show help' }] })
    }
  }
}

test('AGY launch flags follow each DSH permission snapshot', () => {
  const base = { id: 'agy', command: '/bin/agy', args: ['acp', '--disable-telemetry'], env: {} }
  const full = { ...base, args: [...base.args, '--sandbox', '--dangerously-skip-permissions'] }
  assert.deepEqual(launchArgs(full, { sandbox: 'danger-full-access', approval: 'never' }),
    [...base.args, '--sandbox=false', '--dangerously-skip-permissions'])
  assert.deepEqual(launchArgs(full, { sandbox: 'danger-full-access', approval: 'ask' }),
    [...base.args, '--sandbox=false', '--dangerously-skip-permissions=false'])
  const delegatedAuto = { sandbox: 'danger-full-access', approval: 'never', autoReview: true }
  assert.deepEqual(launchArgs(full, delegatedAuto), [...base.args, '--sandbox', '--dangerously-skip-permissions=false'])
  assert.equal(codexPermissionMode(delegatedAuto), 'agent')
  for (const approval of ['ask', 'never']) {
    assert.deepEqual(launchArgs(full, { sandbox: 'workspace-write', approval, additionalDirectories: ['/extra path'] }),
      [...base.args, '--sandbox', '--dangerously-skip-permissions=false', '--add-dir=/extra path'])
  }
  assert.throws(() => launchArgs(full, { sandbox: 'read-only', approval: 'ask' }), /不支持只读权限/)
  assert.equal(launchArgs(full), full.args)
  const terminated = { ...full, args: [...full.args, '--', 'positional', '--sandbox=false'] }
  assert.deepEqual(launchArgs(terminated, { sandbox: 'workspace-write', approval: 'ask', additionalDirectories: ['/extra'] }),
    [...base.args, '--sandbox', '--dangerously-skip-permissions=false', '--add-dir=/extra', '--', 'positional'])
  assert.equal(new StdioBackend(full, 500).fingerprint, new StdioBackend(base, 500).fingerprint)

  const agyModes = ['default', 'acceptEdits', 'auto', 'plan']
  assert.equal(agyPermissionMode({ sandbox: 'workspace-write', approval: 'ask' }, agyModes), 'default')
  assert.equal(agyPermissionMode({ sandbox: 'danger-full-access', approval: 'never' }, agyModes), 'default')
  assert.equal(agyPermissionMode(delegatedAuto, agyModes), 'auto')
  assert.equal(agyPermissionMode({ sandbox: 'workspace-write', approval: 'ask', autoReview: true }, ['standard', 'plan']), 'standard')
})

test('recognizes AGY and Codex launchers with Windows shim suffixes and paths', () => {
  const permissions = { sandbox: 'workspace-write', approval: 'ask' }
  for (const command of ['C:\\Program Files\\ACP\\AGY.CMD', 'C:/bin/agy.BaT', 'agy.exe']) {
    const config = { id: 'agy', command, args: ['acp'], env: {} }
    assert.deepEqual(launchArgs(config, permissions), ['acp', '--sandbox', '--dangerously-skip-permissions=false'])
    assert.deepEqual(launchArgs({ ...config, args: ['--print'] }, permissions), ['--print'])
    assert.ok(new StdioBackend(config, 500, 'acp-agy').quota)
  }

  const packageArg = '@agentclientprotocol/codex-acp@1.2.3'
  for (const [command, args] of [
    ['C:\\Program Files\\ACP\\CODEX-ACP.CMD', []],
    ['C:/bin/codex-acp.BaT', []],
    ['C:\\bin\\NPX.CMD', ['--yes', packageArg]],
    ['C:/bin/npx.BaT', [packageArg]],
  ]) {
    const backend = new StdioBackend({ id: 'codex', command, args, env: {} }, 500, 'acp-codex')
    assert.equal(backend.isCodexLauncher(args), true)
    if (/npx/i.test(command)) assert.equal(backend.isCodexLauncher(['codex-acp']), false)
  }
})

test('backend fingerprints retain the historical tool-enabled identity', () => {
  const config = { id: 'fixture', command: 'fixture', args: ['acp'], env: { B: 'two', A: 'one' } }
  const expected = createHash('sha256').update(JSON.stringify([
    config.id, config.command, config.args, [['A', 'one'], ['B', 'two']], true,
  ])).digest('hex')
  assert.equal(new StdioBackend(config, 500, 'acp-fixture').fingerprint, expected)
})
