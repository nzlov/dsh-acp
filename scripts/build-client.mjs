import { readFile, rm } from 'node:fs/promises'
import { build } from 'esbuild'

const { name } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))

function buildClient(entry, fileName, chunk = false) {
  const registration = chunk ? `, chunk: ${JSON.stringify(fileName)}` : ''
  return build({
    entryPoints: [entry],
    outfile: `lib/${fileName}`,
    platform: 'browser',
    format: 'cjs',
    bundle: true,
    minify: true,
    loader: { '.css': 'text' },
    external: ['react', 'react/jsx-runtime', 'react-dom', 'zod', '@deepseek-ai/dsh-client-ui-primitives'],
    banner: {
      js: `window.__ModuleLoader__.load({ id: ${JSON.stringify(name)}${registration}, factory: require => { const module = { exports: {} };`,
    },
    footer: { js: 'return module.exports; }});' },
  })
}

await buildClient('src/web/settings-section.tsx', 'client.settings.js', true)
await buildClient('src/web/client.tsx', 'client.js')

await rm('lib/web/client.js', { force: true })
