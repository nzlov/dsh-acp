import { createTypertRemoteInfo } from '@deepseek-ai/dsh-typert-protocol/remote-info'
import type {
  TypertRemoteInfo, TypertRemoteMethod, TypertRemoteMethodSpec, TypertRemoteParameterSpec,
} from '@deepseek-ai/dsh-typert-protocol'
import { z, type ZodType } from 'zod'
import { optionChangeSchema, optionViewSchema, type OptionChange, type OptionView } from '../options/options.js'
import { quotaViewSchema, type QuotaView } from '../usage/quota.js'

export const quotaSelectionChanged = 'dsh-acp/quota-selection-changed'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    [quotaSelectionChanged]: undefined
  }
}

function codec(typeSymbol: string, schema: ZodType) {
  return { mode: 'strict' as const, typeSymbol, create: () => schema }
}

const agentId = codec('@deepseek-ai/dsh-session/types#SessionId', z.string().min(1))
const agent: TypertRemoteParameterSpec = {
  name: 'agent', wire: 'agentId', source: 'lookup', lookup: 'agent',
  codec: agentId, strictCodec: agentId,
}
const change = codec('dsh-acp#OptionChange', optionChangeSchema.strict())
const result = codec('dsh-acp#OptionView', optionViewSchema.nullable())
const refreshFlag = codec('dsh-acp#RefreshQuota', z.boolean())
const quotaProvider = codec('dsh-acp#QuotaProvider', z.string().regex(/\S/))
const quotaResult = codec('dsh-acp#QuotaView', quotaViewSchema.nullable())
const method = {
  service: 'acpOptions',
  invocation: { kind: 'direct' },
  cancellation: { parameter: 'signal' },
  result,
} satisfies Omit<TypertRemoteMethodSpec, 'parameters'>
const quotaMethod = {
  service: 'acpQuota',
  invocation: { kind: 'direct' },
  cancellation: { parameter: 'signal' },
  result: quotaResult,
} satisfies Omit<TypertRemoteMethodSpec, 'parameters'>

export const optionRemote = createTypertRemoteInfo({
  package: 'dsh-acp',
  methods: {
    'acpOptions/list': { ...method, parameters: [agent] },
    'acpOptions/select': {
      ...method,
      parameters: [agent, { name: 'change', source: 'json', codec: change, strictCodec: change }],
    },
    'acpQuota/get': {
      ...quotaMethod,
      parameters: [
        agent,
        { name: 'refresh', source: 'json', codec: refreshFlag, strictCodec: refreshFlag },
        { name: 'provider', source: 'json', acceptsUndefined: true, codec: quotaProvider, strictCodec: quotaProvider },
      ],
    },
  },
}, z) as TypertRemoteInfo<{
  'acpOptions/list': TypertRemoteMethod<{ agentId: string }, OptionView | null>
  'acpOptions/select': TypertRemoteMethod<{ agentId: string; change: OptionChange }, OptionView | null>
  'acpQuota/get': TypertRemoteMethod<{ agentId: string; refresh: boolean; provider?: string }, QuotaView | null>
}>
