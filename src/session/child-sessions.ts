import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import {
  childHistoryEntrySchema, childReferenceSchema, childRequestUsageSchema,
  type BackendChildSessionData, type BackendChildSessionReference, type ChildSessionPage, type ChildSessionQuery,
  type ChildSessionSummary,
} from '../acp/child-session.js'

const ownerSchema = z.object({
  provider: z.string().min(1), backend: z.string().min(1), parentId: z.string().min(1), cwd: z.string().min(1),
})
const bindingSchema = z.object({
  hostSessionId: z.string().min(1), owner: ownerSchema, reference: childReferenceSchema,
})
const indexSpec = defineDomain({
  name: 'dsh_acp_child_sessions', version: 1, layout: 'per-record',
  tables: { bindings: domainTable<string, ChildBinding>(bindingSchema) },
})
const historySchema = z.object({ position: z.number().int().nonnegative(), complete: z.boolean(), entry: childHistoryEntrySchema })
const usageSchema = z.object({ position: z.number().int().nonnegative(), usage: childRequestUsageSchema })
const tables = {
  history: domainTable<string, z.infer<typeof historySchema>>(historySchema),
  usage: domainTable<string, z.infer<typeof usageSchema>>(usageSchema),
}

type ChildBinding = z.infer<typeof bindingSchema>
export type ChildSessionOwner = z.infer<typeof ownerSchema>

const pageEntries = 32
const pageBytes = 512 * 1024

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function page<T>(rows: readonly T[], offset: number) {
  let bytes = 0
  const items: T[] = []
  for (const row of rows.slice(offset, offset + pageEntries)) {
    bytes += Buffer.byteLength(JSON.stringify(row))
    if (items.length && bytes > pageBytes) break
    items.push(row)
  }
  const next = offset + items.length
  return { items, total: rows.length, nextOffset: next < rows.length ? next : null }
}

export async function openChildSessionStore(ctx: Context) {
  const index = await ctx.storageDomain.open(indexSpec)
  const bindings = index.table('bindings')
  const pending = new Map<string, Promise<unknown>>()
  ctx.effect(() => async () => {
    await Promise.allSettled(pending.values())
    await index.close()
  }, 'dsh-acp: close child session store')

  function sequence<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const previous = pending.get(key)
    const task = (previous?.catch(() => {}) ?? Promise.resolve()).then(operation)
    pending.set(key, task)
    const finish = () => { if (pending.get(key) === task) pending.delete(key) }
    void task.then(finish, finish)
    return task
  }

  function openData(key: string) {
    return ctx.storageDomain.open(defineDomain({
      name: `dsh_acp_child_${key}`, version: 1, layout: 'per-record', tables,
    }))
  }

  async function write(key: string, snapshot: BackendChildSessionData): Promise<void> {
    const data = await openData(key)
    try {
      const history = data.table('history')
      const usages = data.table('usage')
      for (const value of snapshot.entries) {
        const entry = childHistoryEntrySchema.safeParse(value).data
        if (!entry) continue
        const id = digest(entry.id)
        const old = history.get(id)
        const complete = snapshot.historyComplete === true
        if ((!old?.complete || complete) && (old?.complete !== complete || JSON.stringify(old?.entry) !== JSON.stringify(entry))) {
          await history.put(id, { position: old?.position ?? history.size, complete, entry })
        }
      }
      for (const value of snapshot.usages) {
        const usage = childRequestUsageSchema.safeParse(value).data
        if (!usage) continue
        const id = digest(usage.id)
        if (!usages.get(id)) await usages.put(id, { position: usages.size, usage })
      }
    } finally {
      await data.close()
    }
  }

  function track(hostSessionId: string, owner: ChildSessionOwner) {
    function keyFor(input: BackendChildSessionReference) {
      const reference = childReferenceSchema.safeParse(input).data
      if (!reference || reference.sessionId === owner.parentId) return
      const key = digest(JSON.stringify([hostSessionId, owner.provider, owner.backend, owner.parentId, reference.sessionId]))
      return { key, reference }
    }
    async function bind(key: string, reference: BackendChildSessionReference) {
      const previous = bindings.get(key)
      const merged = { ...previous?.reference, ...reference }
      if (!previous || JSON.stringify(previous.reference) !== JSON.stringify(merged)) {
        await bindings.put(key, { hostSessionId, owner, reference: merged })
      }
    }
    return {
      observe(input: BackendChildSessionReference): string | undefined {
        const child = keyFor(input)
        if (!child) return
        void sequence(child.key, () => bind(child.key, child.reference))
          .catch(error => ctx.logger.warn('dsh-acp: 无法保存子会话引用', error))
        return child.key
      },
      async collect(input: BackendChildSessionReference, snapshot: BackendChildSessionData): Promise<void> {
        const child = keyFor(input)
        if (!child || child.reference.sessionId !== snapshot.sessionId) return
        await sequence(child.key, async () => {
          await bind(child.key, child.reference)
          await write(child.key, snapshot)
        }).catch(error => ctx.logger.warn('dsh-acp: 无法保存子会话历史或用量', error))
      },
      known(): BackendChildSessionReference[] {
        return [...bindings.entries()].flatMap(([, binding]) => binding.hostSessionId === hostSessionId
          && binding.owner.provider === owner.provider && binding.owner.backend === owner.backend
          && binding.owner.parentId === owner.parentId ? [binding.reference] : [])
      },
    }
  }

  async function read(hostSessionId: string, query: ChildSessionQuery, signal: AbortSignal,
    refresh: (binding: ChildBinding) => Promise<BackendChildSessionData | undefined>,
  ): Promise<ChildSessionPage | null> {
    return sequence(query.key, async () => {
      signal.throwIfAborted()
      const binding = bindings.get(query.key)
      if (binding?.hostSessionId !== hostSessionId) return null
      let sourceAvailable: boolean | undefined
      if (query.refresh) {
        const source = await refresh(binding).catch(() => undefined)
        signal.throwIfAborted()
        sourceAvailable = source?.sessionId === binding.reference.sessionId
        if (source && sourceAvailable) await write(query.key, source)
      }
      const data = await openData(query.key)
      try {
        signal.throwIfAborted()
        const info = { reference: binding.reference, ...(sourceAvailable !== undefined && { sourceAvailable }) }
        if (query.kind === 'history') {
          const records = [...data.table('history').entries()].map(([, record]) => record)
            .sort((a, b) => a.position - b.position).map(record => record.entry)
          const { items, ...position } = page(records, query.offset)
          return { ...info, ...position, entries: items, usages: [] }
        }
        const records = [...data.table('usage').entries()].map(([, record]) => record)
          .sort((a, b) => a.position - b.position).map(record => record.usage)
        const { items, ...position } = page(records, query.offset)
        return { ...info, ...position, entries: [], usages: items }
      } finally {
        await data.close()
      }
    })
  }

  function list(hostSessionId: string): ChildSessionSummary[] {
    return [...bindings.entries()].flatMap(([key, binding]) => binding.hostSessionId === hostSessionId
      ? [{ key, reference: binding.reference }] : [])
  }

  return { track, read, list }
}

export type ChildSessionStore = Awaited<ReturnType<typeof openChildSessionStore>>
