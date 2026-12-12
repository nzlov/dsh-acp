import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { execFileCommand, prepareCommandLaunch, resolveCommandInPath, spawnCommand } from '../../lib/acp/command-launch.js'

async function fixtureDirectory(t) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'dsh-acp-command-')))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  return cwd
}

test('POSIX lookup checks executable files and resolves PATH relative to cwd', { skip: process.platform === 'win32' }, async t => {
  const cwd = await fixtureDirectory(t)
  await mkdir(join(cwd, 'files'))
  await mkdir(join(cwd, 'bin'))
  await writeFile(join(cwd, 'files', 'agy'), '', { mode: 0o600 })
  await writeFile(join(cwd, 'bin', 'agy'), '', { mode: 0o700 })
  const options = { platform: 'linux', env: { PATH: 'files:bin' }, cwd }
  assert.equal(resolveCommandInPath('agy', options), join(cwd, 'bin', 'agy'))
  assert.equal(resolveCommandInPath('./bin/agy', options), join(cwd, 'bin', 'agy'))
  assert.equal(resolveCommandInPath('./files/agy', options), null)
  assert.equal(resolveCommandInPath('./bin', options), null)
  assert.equal(resolveCommandInPath('missing', options), null)

  const args = Object.freeze(['--print', 'one & two', '', 'line\nbreak'])
  assert.deepEqual(prepareCommandLaunch('agy', args, options), { command: 'agy', args: [...args] })
})

test('Windows lookup matches case-insensitively and respects PATH and PATHEXT order', async t => {
  const cwd = await fixtureDirectory(t)
  const first = join(cwd, 'first folder')
  const second = join(cwd, 'second')
  await mkdir(first)
  await mkdir(second)
  const shim = join(first, 'AgY.CmD')
  const executable = join(first, 'AGY.ExE')
  await writeFile(shim, '')
  await writeFile(executable, '')
  await writeFile(join(second, 'agy.exe'), '')
  await writeFile(join(second, 'agy.com'), '')

  const options = { platform: 'win32', env: { Path: '"first folder";second', PathExt: '.cMd;.ExE;.COM' }, cwd }
  assert.equal(resolveCommandInPath('aGy', options), shim)
  assert.equal(resolveCommandInPath('.\\first folder\\agy', options), shim)
  assert.equal(resolveCommandInPath('agy.exe', options), executable)
  assert.equal(resolveCommandInPath('agy', { ...options, env: { PATH: first + ';' + second } }), executable)
  assert.equal(resolveCommandInPath('agy', { ...options, env: { PATH: second } }), join(second, 'agy.com'))
  assert.equal(resolveCommandInPath('missing', options), null)
  assert.deepEqual(prepareCommandLaunch('agy', ['acp'], options), {
    command: 'cmd.exe', args: ['/d', '/s', '/c', '""' + shim + '" "acp""'], windowsVerbatimArguments: true,
  })
  assert.deepEqual(prepareCommandLaunch('agy.exe', ['acp', '&'], options), {
    command: executable, args: ['acp', '&'],
  })
})

test('Windows batch launch quotes spaces and protects symbols in forwarded arguments', () => {
  const options = { platform: 'win32', env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' } }
  for (const extension of ['CMD', 'bAt']) {
    const command = 'C:\\ACP & Tools (local)\\agy.' + extension
    assert.deepEqual(prepareCommandLaunch(command, [
      'acp', 'extra path\\', '(a) & b | c < d > e', '^ !note! %DSH_ACP_SHIM_TEST_VALUE%', '', 'say "hello"', '\\"',
    ], options), {
      command: options.env.ComSpec,
      args: ['/d', '/s', '/c', '""' + command
        + '" "acp" "extra path\\\\" "(a) & b | c < d > e" "^ !note! %%cd:~,%DSH_ACP_SHIM_TEST_VALUE%%cd:~,%" "" "say ""hello""" "\\\\""""'],
      windowsVerbatimArguments: true,
    })
  }
})

test('Windows batch launch rejects controls in the command and arguments', () => {
  const options = { platform: 'win32', env: {} }
  for (const control of ['\0', '\r', '\n']) {
    assert.throws(() => prepareCommandLaunch('ag' + control + 'y.cmd', [], options), /NUL, CR or LF/)
    assert.throws(() => prepareCommandLaunch('agy.bat', ['before' + control + 'after'], options), /NUL, CR or LF/)
  }
  for (const invalid of ['"', '^', '%']) {
    assert.throws(() => prepareCommandLaunch('agy' + invalid + '.cmd', [], options), /Windows batch paths/)
  }
})

test('direct child process wrappers pass arguments, cwd and environment', async t => {
  const cwd = await fixtureDirectory(t)
  const args = ['-e', 'process.stdout.write(process.env.DSH_ACP_COMMAND_TEST + process.argv[1])', '--', ' & "literal"']
  const options = { cwd, env: { ...process.env, DSH_ACP_COMMAND_TEST: 'kept' }, timeout: 5_000, windowsHide: true }
  const output = await execFileCommand(process.execPath, args, options)
  assert.equal(output.stdout, 'kept & "literal"')

  const child = spawnCommand(process.execPath, ['-e', 'process.stdout.write(process.cwd())'], options)
  let stdout = ''
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
  assert.deepEqual(await once(child, 'close'), [0, null])
  assert.equal(stdout, cwd)
})

test('pi-acp finds a host Pi in the user bin directory and preserves an explicit command', {
  skip: process.platform === 'win32',
}, async t => {
  const cwd = await fixtureDirectory(t)
  const path = join(cwd, 'path')
  const userBin = join(cwd, '.local', 'bin')
  await mkdir(path)
  await mkdir(userBin, { recursive: true })
  const pi = join(userBin, 'pi')
  await writeFile(pi, '', { mode: 0o700 })
  await writeFile(join(path, 'pi-acp'), `#!${process.execPath}\nprocess.stdout.write(process.env.PI_ACP_PI_COMMAND ?? '')\n`, {
    mode: 0o700,
  })
  const options = { cwd, env: { PATH: path, HOME: cwd }, timeout: 5_000 }
  assert.equal((await execFileCommand('pi-acp', [], options)).stdout, pi)
  assert.equal((await execFileCommand('pi-acp', [], {
    ...options, env: { ...options.env, PI_ACP_PI_COMMAND: 'configured-pi' },
  })).stdout, 'configured-pi')
  await writeFile(join(path, 'pi'), '', { mode: 0o700 })
  assert.equal((await execFileCommand('pi-acp', [], options)).stdout, '')
})

test('native Windows shims forward argv through cmd.exe', { skip: process.platform !== 'win32' }, async t => {
  const cwd = await fixtureDirectory(t)
  await writeFile(join(cwd, 'echo-argv.cjs'), 'process.stdout.write(JSON.stringify(process.argv.slice(2)))')
  const args = ['acp', 'extra path\\', '(a) & b | c < d > e', '^ !note! %DSH_ACP_SHIM_TEST_VALUE%', '', 'say "hello"', '\\"']
  const env = { ...process.env, DSH_ACP_SHIM_TEST_VALUE: 'expanded', note: 'expanded' }
  for (const extension of ['cmd', 'bat']) {
    const command = join(cwd, 'acp & fixture.' + extension)
    await writeFile(command, '@echo off\r\n"' + process.execPath + '" "%~dp0echo-argv.cjs" %*\r\n')
    const { stdout } = await execFileCommand(command, args, { cwd, env, timeout: 5_000 })
    assert.deepEqual(JSON.parse(stdout), args)
  }
})
