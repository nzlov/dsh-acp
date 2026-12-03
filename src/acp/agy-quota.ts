import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { AgentConfig } from '../config.js'
import { parseAgyUsageOutput, type QuotaView } from '../usage/quota.js'
import { acpProcessEnv } from './process-env.js'

const run = promisify(execFile)
const defaultCacheTtlMs = 60_000

export type QuotaFetcher = (
  config: AgentConfig, provider: string, timeoutMs: number, signal?: AbortSignal,
) => Promise<QuotaView>

async function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  signal.throwIfAborted()
  let abort!: () => void
  const interrupted = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
  })
  try {
    return await Promise.race([promise, interrupted])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

/** Read Antigravity subscription quota via the public `agy --print /usage --output-format json` command. */
export async function readAgyQuota(
  config: AgentConfig, provider: string, timeoutMs: number, signal?: AbortSignal,
): Promise<QuotaView> {
  signal?.throwIfAborted()
  try {
    const { stdout } = await run(config.command, ['--print', '/usage', '--output-format', 'json'], {
      cwd: config.cwd,
      env: acpProcessEnv(config.env),
      signal,
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    })
    return parseAgyUsageOutput(stdout, provider)
  } catch (error) {
    signal?.throwIfAborted()
    if (error instanceof Error && error.message.startsWith('AGY ')) throw error
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`无法读取 AGY 订阅额度：${detail}`)
  }
}

interface CacheEntry {
  view: QuotaView
  expiresAt: number
  stale: boolean
}

export class AgyQuotaCache {
  private readonly entries = new Map<string, CacheEntry>()
  private readonly pending = new Map<string, Promise<QuotaView>>()
  private readonly generations = new Map<string, number>()

  constructor(
    private readonly timeoutMs: number,
    private readonly fetcher: QuotaFetcher = readAgyQuota,
    private readonly ttlMs = defaultCacheTtlMs,
    private readonly now: () => number = () => Date.now(),
  ) {}

  invalidate(provider?: string): void {
    if (provider === undefined) {
      for (const [key, entry] of this.entries) {
        entry.stale = true
        this.generations.set(key, (this.generations.get(key) ?? 0) + 1)
      }
      return
    }
    this.generations.set(provider, (this.generations.get(provider) ?? 0) + 1)
    const entry = this.entries.get(provider)
    if (entry) entry.stale = true
  }

  async get(
    provider: string, config: AgentConfig, options: { refresh?: boolean } = {}, signal?: AbortSignal,
  ): Promise<QuotaView> {
    signal?.throwIfAborted()
    const cached = this.entries.get(provider)
    if (!options.refresh && cached && !cached.stale && this.now() < cached.expiresAt) {
      return cached.view
    }
    let flight = this.pending.get(provider)
    if (!flight) {
      const generation = this.generations.get(provider) ?? 0
      flight = this.fetcher(config, provider, this.timeoutMs).then(
        view => {
          const stale = (this.generations.get(provider) ?? 0) !== generation
          this.entries.set(provider, { view, expiresAt: this.now() + this.ttlMs, stale })
          return view
        },
      ).finally(() => {
        if (this.pending.get(provider) === flight) this.pending.delete(provider)
      })
      // Avoid unhandled rejection when every caller aborts before the subprocess settles.
      void flight.catch(() => {})
      this.pending.set(provider, flight)
    }
    return raceAbort(flight, signal)
  }
}
