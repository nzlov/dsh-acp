import {
  execFile, spawn, type ChildProcess, type ChildProcessByStdio, type ChildProcessWithoutNullStreams,
  type ExecFileOptions, type ExecFileOptionsWithBufferEncoding, type ExecFileOptionsWithStringEncoding,
  type SpawnOptions, type SpawnOptionsWithoutStdio, type SpawnOptionsWithStdioTuple, type StdioNull, type StdioPipe,
} from 'node:child_process'
import { accessSync, constants, readdirSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve, win32 } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { fileURLToPath, URL } from 'node:url'
import { promisify } from 'node:util'

interface CommandLookupOptions {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  cwd?: string
}

interface CommandLaunch {
  command: string
  args: string[]
  windowsVerbatimArguments?: boolean
}

const windowsExtensions = ['.com', '.exe', '.bat', '.cmd']
const batchExtension = /\.(?:bat|cmd)$/i
const invalidBatchControl = /[\0\r\n]/
const execFileAsync = promisify(execFile)
const require = createRequire(import.meta.url)
const optionalAcpPackages = new Map([
  ['claude-agent-acp', '@agentclientprotocol/claude-agent-acp'],
  ['codex-acp', '@agentclientprotocol/codex-acp'],
  ['pi-acp', 'pi-acp'],
])

function windowsEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env).sort().find(key => key.toUpperCase() === name)
  return key === undefined ? undefined : env[key]
}

function executable(path: string, windows: boolean): boolean {
  try {
    if (!statSync(path).isFile()) return false
    if (!windows) accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function findWindowsExecutable(path: string, extensions: readonly string[]): string | null {
  const directory = dirname(path)
  const filename = win32.basename(path).toLowerCase()
  const extension = win32.extname(filename)
  const names = extensions.includes(extension) || windowsExtensions.includes(extension)
    ? [filename]
    : extensions.map(extension => filename + extension)
  try {
    const entries = readdirSync(directory)
    for (const name of names) {
      const entry = entries.find(entry => entry.toLowerCase() === name)
      if (entry !== undefined && executable(join(directory, entry), true)) return join(directory, entry)
    }
  } catch {
    // A PATH entry may be missing or unreadable.
  }
  return null
}

export function resolveCommandInPath(command: string, {
  env = process.env, platform = process.platform, cwd = process.cwd(),
}: CommandLookupOptions = {}): string | null {
  const windows = platform === 'win32'
  if (!command || command.includes('\0') || windows && invalidBatchControl.test(command)) return null
  const path = windows ? windowsEnv(env, 'PATH') : env.PATH
  const pathExt = windows ? windowsEnv(env, 'PATHEXT') : undefined
  const extensions = pathExt
    ? pathExt.toLowerCase().split(';').map(extension => extension.trim()).filter(Boolean)
    : windowsExtensions
  // Use host filesystem paths so Windows matching can also be tested on POSIX.
  const nativePath = (value: string) => windows && process.platform !== 'win32' ? value.replaceAll('\\', '/') : value
  const search = /[\\/]/.test(command) || windows && /^[a-z]:/i.test(command)
    ? [resolve(cwd, nativePath(command))]
    : path?.split(windows ? ';' : ':').map(entry => {
        const directory = windows ? entry.replace(/^"(.*)"$/, '$1') : entry
        return resolve(cwd, nativePath(directory), command)
      }) ?? []
  for (const candidate of search) {
    if (windows) {
      const match = findWindowsExecutable(candidate, extensions)
      if (match !== null) return match
    } else if (executable(candidate, false)) return candidate
  }
  return null
}

export function resolveInstalledAcpBridge(command: string): string | null {
  const packageName = optionalAcpPackages.get(command)
  if (packageName === undefined) return null
  try {
    const manifestPath = require.resolve(`${packageName}/package.json`)
    const manifest: { bin?: Record<string, unknown> } = JSON.parse(readFileSync(manifestPath, 'utf8'))
    const entry = manifest.bin?.[command]
    if (typeof entry !== 'string' || entry.length === 0) return null
    const path = resolve(dirname(manifestPath), entry)
    return statSync(path, { throwIfNoEntry: false })?.isFile() ? path : null
  } catch {
    return null
  }
}

function quoteBatchArgument(argument: string): string {
  // Keep quotes balanced when the shim forwards %* and double backslashes
  // before quotes for the receiving program's Windows argv parser.
  const quoted = argument.replace(/\\+|"/g, (match, offset: number) => {
    if (match === '"') return '""'
    const next = argument[offset + match.length]
    return next === '"' || next === undefined ? match + match : match
  })
  // Break %VAR% expansion with an empty substring of cmd.exe's dynamic CD variable.
  return '"' + quoted.replaceAll('%', '%%cd:~,%') + '"'
}

/** Prepare argv. The process wrappers also set cmd.exe's parser modes before execution. */
export function prepareCommandLaunch(command: string, args: readonly string[], {
  env = process.env, platform = process.platform, cwd = process.cwd(),
}: CommandLookupOptions = {}): CommandLaunch {
  const resolved = platform === 'win32' || optionalAcpPackages.has(command)
    ? resolveCommandInPath(command, { env, platform, cwd })
    : null
  if (resolved === null) {
    const entry = resolveInstalledAcpBridge(command)
    if (entry !== null) return { command: process.execPath, args: [entry, ...args] }
  }
  if (platform !== 'win32') return { command, args: [...args] }
  const target = resolved ?? command
  if (!batchExtension.test(target)) return { command: target, args: [...args] }
  if (invalidBatchControl.test(target) || args.some(argument => invalidBatchControl.test(argument))) {
    throw new TypeError('Windows batch commands and arguments cannot contain NUL, CR or LF')
  }
  // A shim can reuse its own path in a CALL statement, where cmd reinterprets
  // carets and percent signs. Windows filenames cannot contain double quotes.
  if (/["^%]/.test(target)) throw new TypeError('Windows batch paths cannot contain quotes, carets or percent signs')
  const line = ['"' + target + '"', ...args.map(quoteBatchArgument)].join(' ')
  return {
    command: windowsEnv(env, 'COMSPEC') || 'cmd.exe',
    args: ['/d', '/s', '/c', '"' + line + '"'],
    windowsVerbatimArguments: true,
  }
}

function prepareChildProcess(command: string, args: readonly string[], options: SpawnOptions | ExecFileOptions) {
  const cwd = options.cwd instanceof URL ? fileURLToPath(options.cwd) : options.cwd
  const launch = prepareCommandLaunch(command, args, { cwd, env: options.env })
  if (launch.windowsVerbatimArguments) {
    // Registry defaults can disable the substring syntax or expand literal !.
    launch.args.splice(2, 0, '/e:on', '/v:off')
  }
  const env = options.env ?? process.env
  const home = env.HOME ?? env.USERPROFILE
  if (command === 'pi-acp' && env.PI_ACP_PI_COMMAND === undefined && home
    && resolveCommandInPath('pi', { cwd, env }) === null) {
    const pi = resolveCommandInPath(join(home, '.local', 'bin', 'pi'), { cwd, env })
    if (pi !== null) return { ...launch, env: { ...env, PI_ACP_PI_COMMAND: pi } }
  }
  return { ...launch, env: options.env }
}

export function spawnCommand(command: string, args: readonly string[], options?: SpawnOptionsWithoutStdio): ChildProcessWithoutNullStreams
export function spawnCommand(
  command: string, args: readonly string[], options: SpawnOptionsWithStdioTuple<StdioPipe, StdioPipe, StdioNull>,
): ChildProcessByStdio<Writable, Readable, null>
export function spawnCommand(command: string, args: readonly string[], options: SpawnOptions): ChildProcess
export function spawnCommand(command: string, args: readonly string[], options: SpawnOptions = {}): ChildProcess {
  const launch = prepareChildProcess(command, args, options)
  return spawn(launch.command, launch.args, {
    ...options, env: launch.env, shell: false,
    windowsVerbatimArguments: launch.windowsVerbatimArguments ?? options.windowsVerbatimArguments,
  })
}

export function execFileCommand(
  command: string, args: readonly string[], options?: ExecFileOptionsWithStringEncoding,
): Promise<{ stdout: string; stderr: string }>
export function execFileCommand(
  command: string, args: readonly string[], options: ExecFileOptionsWithBufferEncoding,
): Promise<{ stdout: Buffer; stderr: Buffer }>
export function execFileCommand(
  command: string, args: readonly string[], options: ExecFileOptions,
): Promise<{ stdout: string | Buffer; stderr: string | Buffer }>
export function execFileCommand(
  command: string, args: readonly string[], options: ExecFileOptions = {},
): Promise<{ stdout: string | Buffer; stderr: string | Buffer }> {
  const launch = prepareChildProcess(command, args, options)
  return execFileAsync(launch.command, launch.args, {
    ...options, env: launch.env, shell: false,
    windowsVerbatimArguments: launch.windowsVerbatimArguments ?? options.windowsVerbatimArguments,
  })
}
