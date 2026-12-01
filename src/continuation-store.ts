import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'

const checkpointSchema = z.object({
  provider: z.string(),
  model: z.string(),
  effort: z.string().optional(),
  cwd: z.string(),
  backend: z.string(),
  remoteSessionId: z.string().min(1),
  after: z.number().int().nonnegative(),
  prefix: z.string(),
  nextSeq: z.number().int().nonnegative(),
  confirmedInputIds: z.array(z.string()).optional(),
  pendingContext: z.enum(['initial', 'handoff']).optional(),
  commands: z.array(z.object({ name: z.string(), description: z.string(), input: z.object({ hint: z.string() }).optional() })).optional(),
  usage: z.object({ used: z.number().int().nonnegative(), size: z.number().int().positive() }).optional(),
})
export type ContinuationCheckpoint = z.infer<typeof checkpointSchema>

const stateSchema = z.object({
  checkpoint: checkpointSchema.optional(),
  rejectedByRoute: z.record(z.string(), z.array(z.string())).default({}),
})
export type ContinuationState = z.infer<typeof stateSchema>

const spec = defineDomain({
  name: 'dsh_acp_continuation',
  version: 1,
  layout: 'per-record',
  tables: { sessions: domainTable<string, ContinuationState>(stateSchema) },
})

function key(sessionId: string): string {
  return createHash('sha256').update(sessionId).digest('hex')
}

export async function openContinuationStore(ctx: Context) {
  const domain = await ctx.storageDomain.open(spec)
  ctx.effect(() => () => domain.close(), 'dsh-acp: close continuation store')
  const sessions = domain.table('sessions')
  return {
    read(sessionId: string) { return sessions.get(key(sessionId)) },
    save(sessionId: string, state: ContinuationState) { return sessions.put(key(sessionId), state) },
  }
}

export type ContinuationStore = Awaited<ReturnType<typeof openContinuationStore>>
