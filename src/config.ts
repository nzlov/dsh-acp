import Schema from '@deepseek-ai/schemastery'
import { AGENT_ID_PATTERN } from './acp/agent-id.js'
import type { OptionValue } from './options/options.js'

export interface AgentConfig {
  id: string
  command: string
  args: string[]
  env: Record<string, string>
  cwd?: string
  permissionOptions?: Record<string, Record<string, OptionValue>>
  contextWindows: Record<string, number>
  maxPromptRequestBytes?: number
  maxPromptTextCharacters?: number
}

export function normalizeAgentConfig({
  id, command, args, cwd, env, permissionOptions, contextWindows, maxPromptRequestBytes, maxPromptTextCharacters,
}: AgentConfig): AgentConfig {
  return {
    id, command, args, env, contextWindows,
    ...(cwd != null && { cwd }),
    ...(permissionOptions != null && { permissionOptions }),
    ...(maxPromptRequestBytes != null && { maxPromptRequestBytes }),
    ...(maxPromptTextCharacters != null && { maxPromptTextCharacters }),
  }
}

export interface Config {
  agents: AgentConfig[]
  injectDshPrompt?: boolean
  startupTimeoutMs: number
  turnTimeoutMs?: number
}

const agentConfig = Schema.object({
  id: Schema.string().pattern(AGENT_ID_PATTERN).required(),
  command: Schema.string().required(),
  args: Schema.array(Schema.string()).default([]),
  env: Schema.dict(Schema.string()).default({}),
  cwd: Schema.string(),
  permissionOptions: Schema.dict(Schema.dict(Schema.union([Schema.string(), Schema.boolean()]))),
  maxPromptRequestBytes: Schema.number().min(1).step(1),
  maxPromptTextCharacters: Schema.number().min(1).step(1),
  contextWindows: Schema.dict(Schema.number().min(1).step(1)).default({}),
})

export const Config: Schema<Config> = Schema.object({
  // Object schemas otherwise retain unknown fields, including the former tools flag.
  agents: Schema.array(Schema.transform(agentConfig, value => value as AgentConfig, true)).default([]),
  injectDshPrompt: Schema.boolean().default(true),
  startupTimeoutMs: Schema.number().min(1000).step(1).default(30_000),
  turnTimeoutMs: Schema.number().min(1000).step(1),
})
