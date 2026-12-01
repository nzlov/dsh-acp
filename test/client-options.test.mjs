import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import vm from 'node:vm'

async function loadClientModule() {
  const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
  let loaded
  const fakeRequire = id => {
    if (id === 'react') return { useEffect() {}, useId: () => 'id', useRef: () => ({}), useState: init => [init, () => {}] }
    if (id === 'react/jsx-runtime') return { jsx: () => null, jsxs: () => null }
    if (id === 'react-dom') return { createPortal: node => node }
    if (id === '@deepseek-ai/dsh-client-ui-primitives') {
      return { IconChevronDownOutlineRegular: () => null, MenuSurface: 'div', Switch: () => null, useDismissOnOutsidePointer() {} }
    }
    throw new Error(`Unexpected external import: ${id}`)
  }
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(entry) {
          loaded = entry.factory(fakeRequire)
        },
      },
    },
    document: { head: { append() {} }, createElement: () => ({}) },
    Intl,
    AbortController,
    Error,
    JSON,
    String,
  }
  vm.runInNewContext(source, sandbox, { filename: 'lib/client.js' })
  return loaded
}

test('client formats AGY cropped mode and Codex collaboration_mode in Chinese and English', async () => {
  const client = await loadClientModule()
  let dictionaries
  const ctx = {
    remote: { async $mount() { return () => {} } },
    locale: {
      register(_name, dicts) {
        dictionaries = dicts
        return () => {}
      },
    },
    slots: { inject() { return () => {} }, register() { return () => {} } },
    effect(fn) { fn() },
    inject() {},
  }
  await client.apply(ctx)
  const zh = key => dictionaries.zh[key]
  const en = key => dictionaries.en[key]

  const agyMode = {
    id: 'mode',
    name: 'Mode',
    type: 'select',
    currentValue: 'default',
    values: [
      { id: 'default', name: 'Default' },
      { id: 'plan', name: 'Plan' },
    ],
  }
  assert.equal(client.currentOptionName(agyMode, zh), '默认')
  assert.equal(client.currentOptionName({ ...agyMode, currentValue: 'plan' }, zh), '计划')
  assert.equal(client.currentOptionName(agyMode, en), 'Default')
  assert.equal(client.currentOptionName({ ...agyMode, currentValue: 'plan' }, en), 'Plan')
  assert.equal(client.choiceName('mode', { id: 'default', name: 'Default' }, zh), '默认')
  assert.equal(client.choiceName('mode', { id: 'plan', name: 'Plan' }, zh), '计划')
  assert.equal(client.choiceName('mode', { id: 'custom', name: 'Custom' }, zh), 'Custom')

  const codexMode = {
    id: 'collaboration_mode',
    name: 'Collaboration Mode',
    type: 'select',
    currentValue: 'default',
    values: [
      { id: 'default', name: 'Default' },
      { id: 'plan', name: 'Plan' },
    ],
  }
  const fastMode = { id: 'fast-mode', name: 'Fast mode', type: 'boolean', currentValue: false }
  assert.equal([fastMode, codexMode].map(opt => client.currentOptionName(opt, zh)).join('/'), '普通/默认')
  assert.equal(client.currentOptionName({ ...codexMode, currentValue: 'plan' }, zh), '计划')
})
