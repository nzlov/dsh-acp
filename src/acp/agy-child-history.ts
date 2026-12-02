import { constants } from 'node:fs'
import type { BigIntStats } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { isAbsolute, join, parse, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { BackendChildHistoryEntry, BackendChildRequestUsage, BackendChildSessionData } from './child-session.js'

const conversationId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const fileName = 'transcript.jsonl'
const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)

export async function readAgyChildHistory(
  reference: { sessionId: string; logUri?: string },
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<BackendChildSessionData | undefined> {
  signal.throwIfAborted()
  const { sessionId, logUri } = reference
  const home = process.platform === 'win32' ? env.USERPROFILE : env.HOME
  if (sessionId.length !== 36 || !conversationId.test(sessionId) || !home || !isAbsolute(home) || home.includes('\0')) return
  if (process.platform === 'win32' && parse(home).root.length === 1) return

  const directories = ['.gemini', 'antigravity-cli', 'brain', sessionId, '.system_generated', 'logs']
  if (logUri !== undefined && !matchesTranscriptUri(logUri, join(home, ...directories, fileName))) return

  try {
    const root = await realpath(home)
    const file = await openTranscript(root, directories)
    if (!file) return
    try {
      return await readTranscript(file, sessionId, signal)
    } finally {
      await file.close()
    }
  } catch (error) {
    signal.throwIfAborted()
    if (['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) return
    throw error
  }
}

function matchesTranscriptUri(value: string, expected: string): boolean {
  try {
    const uri = new URL(value)
    return uri.protocol === 'file:' && !uri.hostname && !uri.search && !uri.hash && fileURLToPath(uri) === expected
  } catch {
    return false
  }
}

async function openTranscript(root: string, directories: string[]): Promise<FileHandle | undefined> {
  if (process.platform === 'linux') {
    // Resolve every component relative to an open directory, even if a writer renames its path.
    const flags = readFlags | constants.O_DIRECTORY
    const handles = [await open(sep, flags)]
    try {
      for (const name of [...root.split(sep).filter(Boolean), ...directories]) {
        handles.push(await open(`/proc/self/fd/${handles.at(-1)!.fd}/${name}`, flags))
      }
      return await openRegularFile(`/proc/self/fd/${handles.at(-1)!.fd}/${fileName}`)
    } finally {
      await Promise.all(handles.map(handle => handle.close()))
    }
  }

  const parents: string[] = []
  let path = root
  for (const name of directories) {
    path = join(path, name)
    parents.push(path)
  }
  const before: BigIntStats[] = []
  for (const parent of parents) {
    const stats = await lstat(parent, { bigint: true })
    if (!stats.isDirectory()) return
    before.push(stats)
  }

  return openRegularFile(join(path, fileName), async () => {
    for (const [index, parent] of parents.entries()) {
      const stats = await lstat(parent, { bigint: true })
      if (!stats.isDirectory() || stats.dev !== before[index].dev || stats.ino !== before[index].ino) return false
    }
    return true
  })
}

async function openRegularFile(path: string, verifyParents?: () => Promise<boolean>): Promise<FileHandle | undefined> {
  const before = await lstat(path, { bigint: true })
  if (!before.isFile() || before.nlink !== 1n) return

  // Darwin's O_NOFOLLOW_ANY also rejects symlinks in the parent path at open time.
  const flags = process.platform === 'darwin' ? readFlags | 0x20000000 : readFlags
  const file = await open(path, flags)
  let verified = false
  try {
    const opened = await file.stat({ bigint: true })
    const after = await lstat(path, { bigint: true })
    verified = opened.isFile() && opened.nlink === 1n && after.isFile()
      && opened.dev === before.dev && opened.ino === before.ino
      && opened.dev === after.dev && opened.ino === after.ino
      && (!verifyParents || await verifyParents())
    if (verified) return file
  } finally {
    if (!verified) await file.close()
  }
}

async function readTranscript(file: FileHandle, sessionId: string, signal: AbortSignal): Promise<BackendChildSessionData> {
  signal.throwIfAborted()
  const entries: BackendChildHistoryEntry[] = []
  const usages = new Map<string, BackendChildRequestUsage>()
  const seenSteps = new Set<string>()
  const { size } = await file.stat()
  let lineNumber = 0

  function addLine(line: string) {
    lineNumber += 1
    const data = parseRecord(line)
    if (!data) return
    const stepIndex = counter(data.step_index)
    const stepId = stepIndex === undefined ? undefined : `step:${stepIndex}`
    const id = stepId && !seenSteps.has(stepId) ? stepId : `line:${lineNumber}`
    if (stepId) seenSteps.add(stepId)
    entries.push({ id, kind: typeof data.type === 'string' && data.type ? data.type : 'unknown', data })
    if (!stepId || usages.has(stepId)) return
    const usage = readUsage(stepId, data)
    if (usage) usages.set(stepId, usage)
  }

  if (size > 0) {
    const stream = file.createReadStream({ encoding: 'utf8', end: size - 1, autoClose: false, signal })
    let tail = ''
    for await (const chunk of stream) {
      const lines = (tail + chunk).split('\n')
      tail = lines.pop()!
      for (const line of lines) addLine(line)
    }
    // A partially written JSON object is retried on the next read of this snapshot.
    if (tail) addLine(tail)
  }
  signal.throwIfAborted()
  return { sessionId, entries, usages: [...usages.values()] }
}

function parseRecord(line: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(line)
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
  }
}

function counter(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function readUsage(id: string, data: Record<string, unknown>): BackendChildRequestUsage | undefined {
  if (data.type !== 'PLANNER_RESPONSE' || data.source !== 'MODEL' || data.status !== 'DONE') return
  const inputTokens = counter(data.input_tokens)
  const outputTokens = counter(data.output_tokens)
  if (inputTokens === undefined || outputTokens === undefined) return

  const model = typeof data.model === 'string' && data.model ? data.model : undefined
  const cacheReadTokens = counter(data.cache_read_tokens)
  const cacheWriteTokens = counter(data.cache_write_tokens)
  const reasoningTokens = counter(data.thinking_tokens)
  const totalTokens = counter(data.total_tokens)
  return {
    id, inputTokens, outputTokens,
    ...(model !== undefined && { model }),
    ...(cacheReadTokens !== undefined && { cacheReadTokens }),
    ...(cacheWriteTokens !== undefined && { cacheWriteTokens }),
    ...(reasoningTokens !== undefined && { reasoningTokens }),
    ...(totalTokens !== undefined && { totalTokens }),
  }
}
