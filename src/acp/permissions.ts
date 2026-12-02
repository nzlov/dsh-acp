import { basename } from 'node:path'
import type { ApprovalPolicy } from '@deepseek-ai/dsh-user-approval'
import type { AgentConfig } from '../config.js'

export const codexAgentName = '@agentclientprotocol/codex-acp'

export interface HostPermissions {
  sandbox: 'read-only' | 'workspace-write' | 'danger-full-access'
  approval: ApprovalPolicy
  autoReview?: boolean
  additionalDirectories?: readonly string[]
}

export function permissionKey({ sandbox, approval, autoReview }: HostPermissions): string {
  return `${autoReview ? 'auto' : sandbox}:${approval}`
}

export function isAgy({ command, args }: AgentConfig): boolean {
  return ['agy', 'agy.exe'].includes(basename(command).toLowerCase()) && args[0] === 'acp'
}

export function isAgyPermissionFlag(argument: string): boolean {
  const name = argument.split('=', 1)[0]
  return name === '--sandbox' || name === '--dangerously-skip-permissions'
}

export function launchArgs(config: AgentConfig, permissions?: HostPermissions): string[] {
  if (!permissions || !isAgy(config)) return config.args
  const { sandbox, approval, additionalDirectories } = permissions
  if (sandbox === 'read-only' && !config.permissionOptions?.[permissionKey(permissions)]) {
    throw new Error(`ACP 底座 ${config.id} 的终端沙箱不支持只读权限`)
  }
  const fullAccess = sandbox === 'danger-full-access' && !permissions.autoReview
  return [
    ...config.args.filter(argument => !isAgyPermissionFlag(argument)),
    fullAccess ? '--sandbox=false' : '--sandbox',
    fullAccess && approval === 'never' ? '--dangerously-skip-permissions' : '--dangerously-skip-permissions=false',
    ...sandbox === 'workspace-write' ? (additionalDirectories ?? []).map(directory => `--add-dir=${directory}`) : [],
  ]
}

export function codexPermissionMode({ sandbox, approval, autoReview }: HostPermissions): string {
  if (autoReview) return 'agent'
  if (sandbox === 'read-only') return 'read-only'
  if (sandbox === 'danger-full-access' && approval === 'never') return 'agent-full-access'
  // Codex's workspace-write and read-only modes send escalation requests to the client.
  // The DSH session's approval service still decides those requests.
  return 'workspace-write'
}

export function agyPermissionMode(permissions: HostPermissions | undefined, available: readonly string[]): string | undefined {
  if (permissions?.autoReview && available.includes('auto')) return 'auto'
  if (available.includes('default')) return 'default'
  return available.find(value => value !== 'plan')
}
