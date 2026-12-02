import assert from 'node:assert/strict'
import { join, resolve, sep } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

test('a NodeNext consumer can use the published client declaration', () => {
  const packageDirectory = fileURLToPath(new URL('../../', import.meta.url))
  const declarations = join(packageDirectory, 'lib')
  const sourceDirectory = join(packageDirectory, 'src')
  const consumer = fileURLToPath(new URL('./client-consumer.mts', import.meta.url))
  const consumerSource = `
    import { apply } from 'dsh-acp/client'
    declare const ctx: Parameters<typeof apply>[0]
    const ready: Promise<void> = apply(ctx)
  `
  const options = {
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    target: ts.ScriptTarget.ES2023,
    noEmit: true,
    strict: true,
    types: [],
  }
  const host = ts.createCompilerHost(options)
  const { readFile } = host
  // The virtual consumer is the program's only root. Package exports resolve from the worktree.
  host.readFile = fileName => resolve(fileName) === consumer ? consumerSource : readFile(fileName)
  const program = ts.createProgram([consumer], options, host)

  // Installed peers can have their own declaration errors.
  const diagnostics = ts.getPreEmitDiagnostics(program).filter(({ file }) => {
    if (!file) return true
    const fileName = resolve(file.fileName)
    return fileName === consumer || fileName.startsWith(declarations + sep)
  })
  assert.equal(ts.formatDiagnostics(diagnostics, host), '')
  assert.ok(program.getSourceFile(join(declarations, 'client.d.ts'))?.isDeclarationFile)
  assert.ok(program.getSourceFiles().every(file => !resolve(file.fileName).startsWith(sourceDirectory + sep)))
})
