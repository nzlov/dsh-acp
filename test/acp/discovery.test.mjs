import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { prepareCommandLaunch } from '../../lib/acp/command-launch.js'
import { discoverBuiltinAcpAgents } from '../../lib/acp/discovery.js'

const require = createRequire(import.meta.url)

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
  const cwd = await mockPath(t, ['claude-code-acp', 'openma-pi-acp'].map(nativeExecutable))
  const agents = discoverBuiltinAcpAgents({ env: { PATH: cwd }, cwd })
  assert.deepEqual(agents.filter(agent => agent.id !== 'codex')
    .map(({ id, command, args, detected, resolvedPath }) => [id, command, args, detected, resolvedPath]), [
    ['agy', 'agy', ['acp'], false, undefined],
    ['claude', 'claude-code-acp', [], true, join(cwd, nativeExecutable('claude-code-acp'))],
    ['opencode', 'opencode', ['acp'], false, undefined],
    ['pi', 'openma-pi-acp', [], true, join(cwd, nativeExecutable('openma-pi-acp'))],
  ])
})

test('discovers and prepares optional npm bridges outside PATH', async t => {
  const cwd = await mockPath(t, [])
  const options = { env: { PATH: cwd }, cwd }
  const agents = discoverBuiltinAcpAgents(options)
  for (const [id, command, packageName] of [
    ['codex', 'codex-acp', '@agentclientprotocol/codex-acp'],
    ['claude', 'claude-agent-acp', '@agentclientprotocol/claude-agent-acp'],
    ['pi', 'pi-acp', 'pi-acp'],
  ]) {
    const agent = agents.find(agent => agent.id === id)
    assert.equal(agent.command, command)
    let manifestPath
    try {
      manifestPath = require.resolve(packageName + '/package.json')
    } catch (error) {
      if (error.code !== 'MODULE_NOT_FOUND') throw error
    }
    if (manifestPath === undefined) {
      assert.equal(agent.detected, false)
      assert.equal(Object.hasOwn(agent, 'resolvedPath'), false)
      continue
    }
    const entry = join(dirname(manifestPath), require(manifestPath).bin[command])
    assert.equal(agent.detected, true)
    assert.equal(agent.resolvedPath, entry)
    for (const platform of [process.platform, 'win32']) {
      assert.deepEqual(prepareCommandLaunch(command, ['--example'], { ...options, platform }), {
        command: process.execPath, args: [entry, '--example'],
      })
    }
  }
})

test('finds consistent Windows shim names in PATH', async t => {
  const cwd = await mockPath(t, ['CODEX-ACP.CmD', 'claude-code-acp.bat'])
  const agents = discoverBuiltinAcpAgents({ env: { Path: cwd }, platform: 'win32', cwd })
  assert.deepEqual(agents.filter(agent => agent.detected && (agent.id === 'codex' || agent.id === 'claude'))
    .map(({ command, resolvedPath }) => [command, resolvedPath]), [
    ['codex-acp', join(cwd, 'CODEX-ACP.CmD')],
    ['claude-code-acp', join(cwd, 'claude-code-acp.bat')],
  ])
})
