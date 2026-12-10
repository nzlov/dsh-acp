import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const lib = fileURLToPath(new URL('../lib/', import.meta.url))
const entryPoints = (await readdir(lib, { recursive: true }))
  .filter(file => file.endsWith('.js'))
  .map(file => join(lib, file))

await build({
  entryPoints,
  outbase: lib,
  outdir: lib,
  allowOverwrite: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  charset: 'utf8',
  minifyWhitespace: true,
  minifySyntax: true,
  keepNames: true,
})
