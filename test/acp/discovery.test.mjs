import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { discoverBuiltinAcpAgents } from '../../lib/acp/discovery.js'

const nativeExecutable = command => process.platform === 'win32' ? command + '.exe' : command

async function mockPath(t, names) {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-acp-discovery-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  await Promise.all(names.map(name => writeFile(join(cwd, name), '', { mode: 0o700 })))
  return cwd
}

test('discovers the five built-in ACP clients with their command arguments and hints', async t => {
  const commands = ['codex-acp', 'agy', 'claude-agent-acp', 'opencode', 'pi-acp']
  const cwd = await mockPath(t, [...commands, 'claude-code-acp', 'openma-pi-acp'].map(nativeExecutable))
  const agents = discoverBuiltinAcpAgents({ env: { PATH: cwd }, cwd })
  assert.deepEqual(agents, [
    { id: 'codex', displayName: 'Codex', args: [], candidateCommands: ['codex-acp'], needsPermissionMappingHint: false },
    { id: 'agy', displayName: 'Antigravity', args: ['acp'], candidateCommands: ['agy'], needsPermissionMappingHint: false },
    { id: 'claude', displayName: 'Claude', args: [], candidateCommands: ['claude-agent-acp', 'claude-code-acp'], needsPermissionMappingHint: true },
    { id: 'opencode', displayName: 'OpenCode', args: ['acp'], candidateCommands: ['opencode'], needsPermissionMappingHint: true },
    { id: 'pi', displayName: 'Pi', args: [], candidateCommands: ['pi-acp', 'openma-pi-acp'], needsPermissionMappingHint: true },
  ].map((agent, index) => ({
    ...agent, detected: true, command: commands[index], resolvedPath: join(cwd, nativeExecutable(commands[index])),
  })))
})

test('Claude and Pi use fallback candidates and missing clients retain their defaults', async t => {
  const cwd = await mockPath(t, ['claude-code-acp', 'openma-pi-acp', 'codex'].map(nativeExecutable))
  const agents = discoverBuiltinAcpAgents({ env: { PATH: cwd }, cwd })
  assert.deepEqual(agents.map(({ id, command, args, detected, resolvedPath }) => [id, command, args, detected, resolvedPath]), [
    ['codex', 'codex-acp', [], false, undefined],
    ['agy', 'agy', ['acp'], false, undefined],
    ['claude', 'claude-code-acp', [], true, join(cwd, nativeExecutable('claude-code-acp'))],
    ['opencode', 'opencode', ['acp'], false, undefined],
    ['pi', 'openma-pi-acp', [], true, join(cwd, nativeExecutable('openma-pi-acp'))],
  ])
  assert.equal(Object.hasOwn(agents[0], 'resolvedPath'), false)
})

test('finds consistent Windows shim names in PATH', async t => {
  const cwd = await mockPath(t, ['CODEX-ACP.CmD', 'claude-code-acp.bat'])
  const agents = discoverBuiltinAcpAgents({ env: { Path: cwd }, platform: 'win32', cwd })
  assert.deepEqual(agents.filter(agent => agent.detected).map(({ command, resolvedPath }) => [command, resolvedPath]), [
    ['codex-acp', join(cwd, 'CODEX-ACP.CmD')],
    ['claude-code-acp', join(cwd, 'claude-code-acp.bat')],
  ])
})
