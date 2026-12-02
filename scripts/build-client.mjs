import { rm } from 'node:fs/promises'
import { build } from 'esbuild'

await build({
  entryPoints: ['src/web/client.tsx'],
  outfile: 'lib/client.js',
  platform: 'browser',
  format: 'cjs',
  bundle: true,
  minify: true,
  loader: { '.css': 'text' },
  external: ['react', 'react/jsx-runtime', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  banner: {
    js: 'window.__ModuleLoader__.load({ id: "dsh-acp", factory: require => { const module = { exports: {} };',
  },
  footer: { js: 'return module.exports; }});' },
})

await rm('lib/web/client.js', { force: true })
