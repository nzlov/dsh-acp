import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

function resolvePackageDirectory(require, name) {
  const specifier = name + '/package.json'
  try {
    const manifestPath = require.resolve(specifier)
    if (JSON.parse(readFileSync(manifestPath, 'utf8')).name === name) return dirname(manifestPath)
  } catch (error) {
    if (error.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw error
  }
  // Some packages hide their root manifest or export a nested format-specific one.
  for (const directory of require.resolve.paths(name) ?? []) {
    const manifestPath = join(directory, specifier)
    if (existsSync(manifestPath)) return dirname(realpathSync(manifestPath))
  }
  throw new Error('Cannot locate the package directory for ' + name)
}

test('a NodeNext consumer can use the packed client declaration with declared dependencies', t => {
  const packageDirectory = fileURLToPath(new URL('../../', import.meta.url))
  const require = createRequire(join(packageDirectory, 'package.json'))
  const sandbox = mkdtempSync(join(tmpdir(), 'dsh-acp-client-consumer-'))
  t.after(() => rmSync(sandbox, { force: true, recursive: true }))
  execFileSync('npm', [
    'pack', '--offline', '--ignore-scripts', '--silent', '--pack-destination', sandbox,
  ], { cwd: packageDirectory })
  const archive = readdirSync(sandbox).find(file => file.endsWith('.tgz'))
  assert.ok(archive)
  execFileSync('tar', ['-xzf', join(sandbox, archive), '-C', sandbox])
  const manifest = JSON.parse(readFileSync(join(sandbox, 'package', 'package.json'), 'utf8'))
  const modules = join(sandbox, 'node_modules')
  const installed = join(modules, manifest.name)
  mkdirSync(dirname(installed), { recursive: true })
  renameSync(join(sandbox, 'package'), installed)
  assert.ok(existsSync(join(installed, 'lib', 'client.settings.js')))
  for (const name of Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies })) {
    const link = join(modules, name)
    mkdirSync(dirname(link), { recursive: true })
    symlinkSync(resolvePackageDirectory(require, name), link, 'junction')
  }

  const consumer = join(sandbox, 'consumer.mts')
  writeFileSync(consumer, `
    import type { Context } from '@deepseek-ai/cordis'
    import { apply } from '${manifest.name}/client'
    declare const ctx: Context
    const ready: Promise<void> = apply(ctx)
  `)
  const options = {
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    target: ts.ScriptTarget.ES2023,
    noEmit: true,
    strict: true,
    types: [],
  }
  const host = ts.createCompilerHost(options)
  const program = ts.createProgram([consumer], options, host)
  // Installed peers can have their own declaration errors.
  const diagnostics = ts.getPreEmitDiagnostics(program).filter(({ file }) => {
    if (!file) return true
    const fileName = resolve(file.fileName)
    return fileName === consumer || fileName.startsWith(installed + sep)
  })
  assert.equal(ts.formatDiagnostics(diagnostics, host), '')
  assert.ok(program.getSourceFile(join(installed, 'lib/client.d.ts'))?.isDeclarationFile)
  assert.ok(program.getSourceFiles().every(file => !resolve(file.fileName).startsWith(join(packageDirectory, 'src') + sep)))
})
