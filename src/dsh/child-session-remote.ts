import { createTypertRemoteInfo } from '@deepseek-ai/dsh-typert-protocol/remote-info'
import type { TypertRemoteInfo, TypertRemoteMethod } from '@deepseek-ai/dsh-typert-protocol'
import { z, type ZodType } from 'zod'
import {
  childSessionQuerySchema, childSessionViewPageSchema, childSessionViewSummarySchema,
  type ChildSessionQuery, type ChildSessionViewPage, type ChildSessionViewSummary,
} from '../acp/child-session.js'

function codec(typeSymbol: string, schema: ZodType) {
  return { mode: 'strict' as const, typeSymbol, create: () => schema }
}

const sessionId = codec('@deepseek-ai/dsh-session/types#SessionId', z.string().min(1))
const query = codec('dsh-acp#ChildSessionQuery', childSessionQuerySchema)
const session = { name: 'sessionId', source: 'json', codec: sessionId, strictCodec: sessionId } as const

export const childSessionRemote = createTypertRemoteInfo({
  package: 'dsh-acp',
  methods: {
    'acpChildSession/list': {
      service: 'acpChildSession', invocation: { kind: 'direct' },
      cancellation: { parameter: 'signal' },
      parameters: [session],
      result: codec('dsh-acp#ChildSessionViewSummaries', z.array(childSessionViewSummarySchema)),
    },
    'acpChildSession/read': {
      service: 'acpChildSession', invocation: { kind: 'direct' }, cancellation: { parameter: 'signal' },
      parameters: [
        session,
        { name: 'query', source: 'json', codec: query, strictCodec: query },
      ],
      result: codec('dsh-acp#ChildSessionViewPage', childSessionViewPageSchema.nullable()),
    },
  },
}, z) as TypertRemoteInfo<{
  'acpChildSession/list': TypertRemoteMethod<{ sessionId: string }, ChildSessionViewSummary[]>
  'acpChildSession/read': TypertRemoteMethod<{ sessionId: string; query: ChildSessionQuery }, ChildSessionViewPage | null>
}>
