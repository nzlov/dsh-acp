import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { AgentConfig } from '../config.js'
import { acpProcessEnv } from './process-env.js'

const run = promisify(execFile)

/** Read the model catalog shipped with the executable used by Codex ACP. */
export async function readCodexContextWindows(
  config: AgentConfig, timeout: number, signal?: AbortSignal,
): Promise<ReadonlyMap<string, number>> {
  signal?.throwIfAborted()
  const env = acpProcessEnv(config.env)
  try {
    const { stdout } = await run(env.CODEX_PATH ?? 'codex', ['debug', 'models', '--bundled'], {
      cwd: config.cwd,
      env,
      signal,
      timeout,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    })
    const { models } = JSON.parse(stdout) as {
      models?: { slug?: string; context_window?: number }[]
    }
    const windows = new Map<string, number>()
    for (const { slug, context_window: size } of models ?? []) {
      if (typeof slug === 'string' && typeof size === 'number' && Number.isSafeInteger(size) && size > 0) {
        windows.set(slug, size)
      }
    }
    return windows
  } catch {
    signal?.throwIfAborted()
    return new Map()
  }
}
