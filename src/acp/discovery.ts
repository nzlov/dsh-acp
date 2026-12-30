import { resolveCommandInPath, resolveInstalledAcpBridge } from './command-launch.js'

export type BuiltinAcpAgentId = 'codex' | 'agy' | 'claude' | 'opencode' | 'pi'

export interface BuiltinAcpCandidate {
  command: string
  args: string[]
}

export interface BuiltinAcpDiscoverySpec {
  id: BuiltinAcpAgentId
  displayName: string
  candidates: readonly BuiltinAcpCandidate[]
}

export interface DiscoveredAcpAgent {
  id: BuiltinAcpAgentId
  displayName: string
  detected: boolean
  command: string
  resolvedPath?: string
  args: string[]
  candidateCommands: string[]
}

export const BUILTIN_ACP_DISCOVERY_SPECS: readonly BuiltinAcpDiscoverySpec[] = [
  { id: 'codex', displayName: 'Codex', candidates: [
    { command: 'codex-acp', args: [] },
  ] },
  { id: 'agy', displayName: 'Antigravity', candidates: [
    { command: 'agy', args: ['acp'] },
  ] },
  { id: 'claude', displayName: 'Claude', candidates: [
    { command: 'claude-agent-acp', args: [] }, { command: 'claude-code-acp', args: [] },
  ] },
  { id: 'opencode', displayName: 'OpenCode', candidates: [
    { command: 'opencode', args: ['acp'] },
  ] },
  { id: 'pi', displayName: 'Pi', candidates: [
    { command: 'pi-acp', args: [] }, { command: 'openma-pi-acp', args: [] },
  ] },
]

export function discoverBuiltinAcpAgents(options?: {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  cwd?: string
}): DiscoveredAcpAgent[] {
  return BUILTIN_ACP_DISCOVERY_SPECS.map(({ id, displayName, candidates }) => {
    const agent = { id, displayName, candidateCommands: candidates.map(({ command }) => command) }
    for (const { command, args } of candidates) {
      const resolvedPath = resolveCommandInPath(command, options)
      if (resolvedPath !== null) return { ...agent, detected: true, command, resolvedPath, args: [...args] }
    }
    const { command, args } = candidates[0]
    const resolvedPath = resolveInstalledAcpBridge(command)
    if (resolvedPath !== null) return { ...agent, detected: true, command, resolvedPath, args: [...args] }
    return { ...agent, detected: false, command, args: [...args] }
  })
}
