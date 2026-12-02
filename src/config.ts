import Schema from '@deepseek-ai/schemastery'
import type { OptionValue } from './options/options.js'

export interface AgentConfig {
  id: string
  command: string
  args: string[]
  env: Record<string, string>
  cwd?: string
  tools: boolean
  permissionOptions?: Record<string, Record<string, OptionValue>>
  contextWindows: Record<string, number>
  maxPromptRequestBytes?: number
  maxPromptTextCharacters?: number
}

export interface Config {
  agents: AgentConfig[]
  startupTimeoutMs: number
  turnTimeoutMs?: number
}

const agentConfig = Schema.object({
  id: Schema.string().pattern(/^[a-z][a-z0-9-]*$/).required(),
  command: Schema.string().required(),
  args: Schema.array(Schema.string()).default([]),
  env: Schema.dict(Schema.string()).default({}),
  cwd: Schema.string(),
  tools: Schema.boolean().default(true),
  permissionOptions: Schema.dict(Schema.dict(Schema.union([Schema.string(), Schema.boolean()]))),
  maxPromptRequestBytes: Schema.number().min(1).step(1),
  maxPromptTextCharacters: Schema.number().min(1).step(1),
  contextWindows: Schema.dict(Schema.number().min(1).step(1)).default({}),
})

export const Config: Schema<Config> = Schema.object({
  agents: Schema.array(agentConfig).default([]),
  startupTimeoutMs: Schema.number().min(1000).step(1).default(30_000),
  turnTimeoutMs: Schema.number().min(1000).step(1),
})
