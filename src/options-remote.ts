import { createTypertRemoteInfo } from '@deepseek-ai/dsh-typert-protocol/remote-info'
import type {
  TypertRemoteInfo, TypertRemoteMethod, TypertRemoteMethodSpec, TypertRemoteParameterSpec,
} from '@deepseek-ai/dsh-typert-protocol'
import { z, type ZodType } from 'zod'
import { optionChangeSchema, optionViewSchema, type OptionChange, type OptionView } from './options.js'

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
const method = {
  service: 'acpOptions',
  invocation: { kind: 'direct' },
  cancellation: { parameter: 'signal' },
  result,
} satisfies Omit<TypertRemoteMethodSpec, 'parameters'>

export const optionRemote = createTypertRemoteInfo({
  package: 'dsh-acp',
  methods: {
    'acpOptions/list': { ...method, parameters: [agent] },
    'acpOptions/select': {
      ...method,
      parameters: [agent, { name: 'change', source: 'json', codec: change, strictCodec: change }],
    },
  },
}, z) as TypertRemoteInfo<{
  'acpOptions/list': TypertRemoteMethod<{ agentId: string }, OptionView | null>
  'acpOptions/select': TypertRemoteMethod<{ agentId: string; change: OptionChange }, OptionView | null>
}>
