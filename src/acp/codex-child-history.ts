import { createInterface } from 'node:readline'
import { z } from 'zod'
import type { BackendChildHistoryEntry, BackendChildSessionData } from './child-session.js'
import { spawnCommand } from './command-launch.js'

const identity = z.string().min(1).max(512)
const maxHistoryBytes = 32 * 1024 * 1024
const historyTimeout = 10_000
const pageSize = 64

export interface CodexChildHistoryOptions {
  command: string
  args: readonly string[]
  cwd: string
  env: NodeJS.ProcessEnv
}

export function codexChildSessionId(rootSessionId: string, threadId: string): string {
  return `${encodeURIComponent(rootSessionId)}:subagent:${encodeURIComponent(threadId)}`
}

export function codexChildThreadId(rootSessionId: string, sessionId: string): string | undefined {
  try {
    let id = sessionId
    if (sessionId.includes(':subagent:')) {
      const prefix = codexChildSessionId(rootSessionId, '')
      if (!sessionId.startsWith(prefix)) return
      id = decodeURIComponent(sessionId.slice(prefix.length))
      if (codexChildSessionId(rootSessionId, id) !== sessionId) return
    }
    if (id !== rootSessionId && identity.safeParse(id).success && !/\s/u.test(id)) return id
  } catch {
    return undefined
  }
}

export function codexTurnEntry(turn: { id: string; status: string }, data: Record<string, unknown>): BackendChildHistoryEntry {
  return { id: `codex:turn:${encodeURIComponent(turn.id)}`, kind: 'turn', data: { ...data, turnId: turn.id, status: turn.status } }
}

export function codexItemEntry(turnId: string, item: { id: string; type: string }, data: Record<string, unknown>): BackendChildHistoryEntry {
  return {
    id: `codex:item:${encodeURIComponent(turnId)}:${encodeURIComponent(item.id)}`,
    kind: item.type,
    data: { ...data, turnId, itemId: item.id },
  }
}

type HistoryMethod = 'initialize' | 'thread/read' | 'thread/turns/list' | 'thread/items/list'
type HistoryRequest = (method: HistoryMethod, params: Record<string, unknown>) => Promise<unknown>

class AppServerError extends Error {
  constructor(readonly code: number) {
    super(`Codex history request failed (${code})`)
  }
}

function startHistoryReader(options: CodexChildHistoryOptions, signal: AbortSignal) {
  const child = spawnCommand(options.command, [
    ...options.args, 'app-server', '--stdio',
    '-c', 'analytics.enabled=false', '-c', 'check_for_update_on_startup=false',
    '-c', 'mcp_servers={}', '-c', 'features.apps=false', '-c', 'features.plugins=false',
    '-c', 'features.remote_plugin=false', '-c', 'features.background_paginated_rollout_migration=false',
  ], {
    cwd: options.cwd,
    env: { ...options.env, CODEX_ROLLOUT_TRACE_ROOT: undefined, npm_config_offline: 'true' },
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  })
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  let nextId = 0
  let bytes = 0
  let stopped = false
  let pending: { id: number; resolve: (value: unknown) => void; reject: (error: Error) => void } | undefined

  function close(error = new Error('Codex history reader closed')) {
    if (stopped) return
    stopped = true
    signal.removeEventListener('abort', abort)
    pending?.reject(error)
    pending = undefined
    lines.close()
    child.stdin.end()
    // Give stdio EOF time to reach Codex through the adapter's CLI wrapper.
    const kill = setTimeout(() => child.kill(), 500)
    kill.unref()
    child.once('close', () => clearTimeout(kill))
  }

  const abort = () => close()
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) close()
  child.on('error', close)
  child.stdin.on('error', close)
  child.stdout.on('error', close)
  lines.on('close', () => close())
  child.stdout.prependListener('data', (chunk: Buffer) => {
    bytes += chunk.length
    if (bytes > maxHistoryBytes) close(new Error('Codex history is too large'))
  })

  const envelope = z.object({
    id: z.number(),
    result: z.unknown().optional(),
    error: z.object({ code: z.number() }).optional(),
  })
  lines.on('line', line => {
    if (stopped || !pending) return
    try {
      const response = envelope.safeParse(JSON.parse(line)).data
      if (!response || response.id !== pending.id) return
      const request = pending
      pending = undefined
      if (response.error) request.reject(new AppServerError(response.error.code))
      else request.resolve(response.result)
    } catch {
      close(new Error('Invalid Codex history response'))
    }
  })

  const request: HistoryRequest = (method, params) => new Promise((resolve, reject) => {
    if (stopped) return reject(new Error('Codex history reader closed'))
    const id = ++nextId
    pending = { id, resolve, reject }
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
  return {
    request,
    initialized() {
      if (!stopped) child.stdin.write('{"jsonrpc":"2.0","method":"initialized"}\n')
    },
    close,
  }
}

const turnSchema = z.looseObject({
  id: identity,
  status: identity,
  items: z.array(z.unknown()),
  itemsView: z.string().optional(),
})
const itemSchema = z.looseObject({ id: identity, type: identity })
const threadSchema = z.object({
  thread: z.object({
    id: identity,
    parentThreadId: identity.nullable(),
    historyMode: z.string().optional(),
    turns: z.array(turnSchema),
  }),
})

async function readThread(request: HistoryRequest, threadId: string, includeTurns: boolean) {
  const { thread } = threadSchema.parse(await request('thread/read', { threadId, includeTurns }))
  if (thread.id !== threadId) throw new Error('Unverified Codex history thread')
  return thread
}

async function readPages<T>(
  request: HistoryRequest,
  method: 'thread/turns/list' | 'thread/items/list',
  params: Record<string, unknown>,
  item: z.ZodType<T>,
): Promise<T[]> {
  const page = z.object({ data: z.array(item), nextCursor: z.string().min(1).nullable() })
  const cursors = new Set<string>()
  const items: T[] = []
  let cursor: string | null = null
  do {
    const result = page.parse(await request(method, { ...params, cursor, limit: pageSize, sortDirection: 'asc' }))
    items.push(...result.data)
    cursor = result.nextCursor
    if (cursor && cursors.has(cursor)) throw new Error('Codex history pagination cursor repeated')
    if (cursor) cursors.add(cursor)
  } while (cursor)
  return items
}

function turnEntries(turns: readonly z.infer<typeof turnSchema>[], itemsByTurn?: ReadonlyMap<string, unknown[]>) {
  const entries = new Map<string, BackendChildHistoryEntry>()
  for (const { items, ...turn } of turns) {
    const entry = codexTurnEntry(turn, turn)
    entries.set(entry.id, entry)
    for (const value of itemsByTurn ? itemsByTurn.get(turn.id) ?? [] : items) {
      const item = itemSchema.parse(value)
      const entry = codexItemEntry(turn.id, item, item)
      entries.set(entry.id, entry)
    }
  }
  return [...entries.values()]
}

async function paginatedEntries(request: HistoryRequest, threadId: string) {
  const turns = await readPages(request, 'thread/turns/list', { threadId, itemsView: 'notLoaded' }, turnSchema)
  const itemsByTurn = new Map(turns.map(turn => [turn.id, [] as unknown[]]))
  const items = await readPages(request, 'thread/items/list', { threadId }, z.object({ turnId: identity, item: itemSchema }))
  for (const { turnId, item } of items) {
    const turn = itemsByTurn.get(turnId)
    if (!turn) throw new Error('Unverified Codex history turn')
    turn.push(item)
  }
  return turnEntries(turns, itemsByTurn)
}

/** A cold App Server connection uses only saved-thread queries. */
export async function readCodexChildHistory(
  options: CodexChildHistoryOptions,
  rootSessionId: string,
  sessionId: string,
  signal: AbortSignal,
): Promise<BackendChildSessionData | undefined> {
  const threadId = codexChildThreadId(rootSessionId, sessionId)
  if (!threadId || signal.aborted) return
  const reader = startHistoryReader(options, AbortSignal.any([signal, AbortSignal.timeout(historyTimeout)]))
  try {
    z.object({ userAgent: z.string() }).parse(await reader.request('initialize', {
      clientInfo: { name: 'dsh-acp-child-history', version: '0.1.0' },
    }))
    reader.initialized()
    const thread = await readThread(reader.request, threadId, false)
    const visited = new Set([threadId])
    let parentId = thread.parentThreadId
    while (parentId !== rootSessionId) {
      if (!parentId || visited.has(parentId)) return
      visited.add(parentId)
      parentId = (await readThread(reader.request, parentId, false)).parentThreadId
    }
    await readThread(reader.request, rootSessionId, false)
    if (thread.historyMode === 'paginated') {
      try {
        return { sessionId, entries: await paginatedEntries(reader.request, threadId), usages: [], historyComplete: true }
      } catch (error) {
        if (!(error instanceof AppServerError) || ![-32601, -32602].includes(error.code)) throw error
      }
    }
    const saved = await readThread(reader.request, threadId, true)
    if (saved.parentThreadId !== thread.parentThreadId || saved.turns.some(turn => turn.itemsView && turn.itemsView !== 'full')) return
    return { sessionId, entries: turnEntries(saved.turns), usages: [], historyComplete: true }
  } catch {
    return undefined
  } finally {
    reader.close()
  }
}
