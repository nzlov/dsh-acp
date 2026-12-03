import { win32 } from 'node:path'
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
  return /^agy(?:\.(?:com|exe|cmd|bat))?$/i.test(win32.basename(command)) && args[0] === 'acp'
}

export function isAgyPermissionFlag(argument: string): boolean {
  const name = argument.split('=', 1)[0]
  return name === '--sandbox' || name === '--dangerously-skip-permissions'
}

export function launchArgs(config: AgentConfig, permissions?: HostPermissions): string[] {
  if (!permissions || !isAgy(config)) return config.args
  if (permissions.sandbox === 'read-only' && !config.permissionOptions?.[permissionKey(permissions)]) {
    throw new Error(`ACP 底座 ${config.id} 的终端沙箱不支持只读权限`)
  }
  const fullAccess = permissions.sandbox === 'danger-full-access' && !permissions.autoReview
  const args = config.args.filter(argument => !isAgyPermissionFlag(argument))
  const separator = args.indexOf('--')
  const insertAt = separator === -1 ? args.length : separator
  return [
    ...args.slice(0, insertAt),
    fullAccess ? '--sandbox=false' : '--sandbox',
    fullAccess && permissions.approval === 'never' ? '--dangerously-skip-permissions' : '--dangerously-skip-permissions=false',
    ...permissions.sandbox === 'workspace-write'
      ? (permissions.additionalDirectories ?? []).map(directory => `--add-dir=${directory}`) : [],
    ...args.slice(insertAt),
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
