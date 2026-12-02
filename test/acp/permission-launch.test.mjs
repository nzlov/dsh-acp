import assert from 'node:assert/strict'
import test from 'node:test'
import { StdioBackend } from '../../lib/acp/stdio.js'
import { agyPermissionMode, codexPermissionMode, launchArgs } from '../../lib/acp/permissions.js'

test('AGY launch flags follow each DSH permission snapshot', () => {
  const base = { id: 'agy', command: '/bin/agy', args: ['acp', '--disable-telemetry'], tools: true, env: {} }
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
  assert.deepEqual(launchArgs(full), full.args)
  assert.equal(new StdioBackend(full, 500).fingerprint, new StdioBackend(base, 500).fingerprint)

  const agyModes = ['default', 'acceptEdits', 'auto', 'plan']
  assert.equal(agyPermissionMode({ sandbox: 'workspace-write', approval: 'ask' }, agyModes), 'default')
  assert.equal(agyPermissionMode({ sandbox: 'danger-full-access', approval: 'never' }, agyModes), 'default')
  assert.equal(agyPermissionMode(delegatedAuto, agyModes), 'auto')
  assert.equal(agyPermissionMode({ sandbox: 'workspace-write', approval: 'ask', autoReview: true }, ['standard', 'plan']), 'standard')
})
