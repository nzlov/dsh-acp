import { createTypertRemoteInfo } from '@deepseek-ai/dsh-typert-protocol/remote-info'
import type { TypertRemoteInfo, TypertRemoteMethod, TypertRemoteMethodSpec } from '@deepseek-ai/dsh-typert-protocol'
import { z, type ZodType } from 'zod'
import { AGENT_ID_PATTERN } from '../acp/agent-id.js'

export const ACP_SETTINGS_REMOTE_NAME = 'acpSettings'

export const acpAgentIdSchema = z.string().regex(AGENT_ID_PATTERN)
const source = z.enum(['builtin', 'config', 'custom'])
const command = z.string().refine(value => value.trim().length > 0, 'ACP 命令不能为空')
const parameters = z.strictObject({
  command,
  args: z.array(z.string()),
  cwd: z.string().optional(),
  env: z.record(z.string(), z.string()),
  permissionOptions: z.record(z.string(), z.record(z.string(), z.union([z.string(), z.boolean()]))).optional(),
  contextWindows: z.record(z.string(), z.int().positive()),
  maxPromptRequestBytes: z.int().positive().optional(),
  maxPromptTextCharacters: z.int().positive().optional(),
})

export const acpAgentOverrideSchema = parameters.partial().extend({ enabled: z.boolean() })
export const acpCustomAgentSchema = parameters.extend({ id: acpAgentIdSchema, enabled: z.boolean() })

const saveFields = acpAgentOverrideSchema.extend({ id: acpAgentIdSchema })
export const acpManagedAgentSaveInputSchema = z.discriminatedUnion('source', [
  saveFields.extend({ source: z.literal('builtin') }),
  saveFields.extend({ source: z.literal('config') }),
  saveFields.extend({ source: z.literal('custom'), command }),
])
export type AcpManagedAgentSaveInput = z.infer<typeof acpManagedAgentSaveInputSchema>

export const acpManagedAgentViewSchema = parameters.extend({
  id: acpAgentIdSchema,
  // Discovery can list entries that lack an executable command.
  command: z.string(),
  source,
  displayName: z.string(),
  enabled: z.boolean(),
  detected: z.boolean().optional(),
  resolvedPath: z.string().optional(),
  candidateCommands: z.array(z.string()),
  hasOverride: z.boolean(),
})
export type AcpManagedAgentView = z.infer<typeof acpManagedAgentViewSchema>

export const acpSettingsListResponseSchema = z.strictObject({
  injectDshPrompt: z.boolean(),
  autoDiscoveryActive: z.boolean(),
  items: z.array(acpManagedAgentViewSchema),
})
export type AcpSettingsListResponse = z.infer<typeof acpSettingsListResponseSchema>

function codec(typeSymbol: string, schema: ZodType) {
  return { mode: 'strict' as const, typeSymbol, create: () => schema }
}

const input = codec('dsh-acp#AcpManagedAgentSaveInput', acpManagedAgentSaveInputSchema)
const id = codec('dsh-acp#AcpManagedAgentId', acpAgentIdSchema)
const promptInjection = codec('dsh-acp#AcpPromptInjectionEnabled', z.boolean())
const method = {
  service: ACP_SETTINGS_REMOTE_NAME,
  invocation: { kind: 'direct' },
  cancellation: { parameter: 'signal' },
  result: codec('dsh-acp#AcpSettingsListResponse', acpSettingsListResponseSchema),
} satisfies Omit<TypertRemoteMethodSpec, 'parameters'>

export const acpSettingsRemoteDescriptor = createTypertRemoteInfo({
  package: 'dsh-acp',
  methods: {
    'acpSettings/list': { ...method, parameters: [] },
    'acpSettings/refreshModels': {
      ...method,
      result: codec('dsh-acp#AcpModelCount', z.int().nonnegative()),
      parameters: [{ name: 'id', source: 'json', codec: id, strictCodec: id }],
    },
    'acpSettings/rescan': { ...method, parameters: [] },
    'acpSettings/setPromptInjection': {
      ...method,
      parameters: [{ name: 'enabled', source: 'json', codec: promptInjection, strictCodec: promptInjection }],
    },
    'acpSettings/save': {
      ...method,
      parameters: [{ name: 'input', source: 'json', codec: input, strictCodec: input }],
    },
    'acpSettings/remove': {
      ...method,
      parameters: [{ name: 'id', source: 'json', codec: id, strictCodec: id }],
    },
  },
}, z) as TypertRemoteInfo<{
  'acpSettings/list': TypertRemoteMethod<Record<string, never>, AcpSettingsListResponse>
  'acpSettings/refreshModels': TypertRemoteMethod<{ id: string }, number>
  'acpSettings/rescan': TypertRemoteMethod<Record<string, never>, AcpSettingsListResponse>
  'acpSettings/setPromptInjection': TypertRemoteMethod<{ enabled: boolean }, AcpSettingsListResponse>
  'acpSettings/save': TypertRemoteMethod<{ input: AcpManagedAgentSaveInput }, AcpSettingsListResponse>
  'acpSettings/remove': TypertRemoteMethod<{ id: string }, AcpSettingsListResponse>
}>
