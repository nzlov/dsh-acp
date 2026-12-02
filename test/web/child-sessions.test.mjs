import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import vm from 'node:vm'
import { build } from 'esbuild'

const root = fileURLToPath(new URL('../../', import.meta.url))
const key = 'a'.repeat(64)
const method = 'acpChildSession/read'

async function harness() {
  const { outputFiles } = await build({
    absWorkingDir: root,
    entryPoints: ['src/web/client.tsx'], platform: 'browser', format: 'cjs',
    bundle: true, write: false, loader: { '.css': 'text' },
    external: ['react', 'react/jsx-runtime', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  let current
  function render(component, props, frame = { values: [], effects: [], cleanups: [] }) {
    frame.index = 0
    current = frame
    try {
      return component(props)
    } finally {
      current = undefined
    }
  }
  function element(type, props) { return { type, props } }
  const react = {
    useId: () => 'test-id',
    useState(initial) {
      const frame = current
      const index = frame.index++
      if (!(index in frame.values)) frame.values[index] = initial
      return [frame.values[index], value => { frame.values[index] = value }]
    },
    useRef(initial) {
      const index = current.index++
      return current.values[index] ??= { current: initial }
    },
    useEffect(effect) { current.effects.push(effect) },
    useCallback: fn => fn,
    useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
  }
  const shared = {
    react,
    'react/jsx-runtime': { jsx: element, jsxs: element, Fragment: 'fragment' },
    'react-dom': { createPortal: value => value },
    '@deepseek-ai/dsh-client-ui-primitives': { Button: 'button', SegmentedTabs: 'tabs' },
  }
  const module = { exports: {} }
  vm.runInNewContext(outputFiles[0].text, {
    module, exports: module.exports, require: id => {
      assert.ok(id in shared, id)
      return shared[id]
    },
    AbortController,
    document: { createElement: () => ({}), head: { append() {} } },
  })

  let mounted = 'parent'
  let mountedRemote
  let definition
  const slots = new Map()
  const dictionaries = new Map()
  const calls = []
  const opens = []
  const reference = { sessionId: 'external-id', name: 'Reader' }
  const user = { id: 'u', kind: 'userMessage', data: { content: [{ type: 'text', text: 'original user text' }], custom: { a: [1, 2] } } }
  const assistant = { id: 'a', kind: 'PLANNER_RESPONSE', data: { content: 'original assistant text', tool_calls: [{ name: 'read', args: { Path: '/notes' } }] } }
  const command = { id: 'c', kind: 'commandExecution', data: { command: 'pwd', aggregatedOutput: '<script>plain text</script>', result: { content: [{ type: 'text', text: 'tool content' }] } } }
  const usage = {
    id: 'request-id', model: 'test-model', inputTokens: 1100, outputTokens: 10, cacheReadTokens: 0, reasoningTokens: 3,
    tools: [{ id: 'call-1', name: 'read', kind: 'read' }, { id: 'call-2', kind: 'execute' }, { id: 'call-3' }],
  }
  const agyUsage = { id: 'agy-request-id', model: 'agy-model', inputTokens: 100, outputTokens: 20 }
  const ctx = {
    remote: {
      async $mount(info) { mountedRemote = info; return () => {} },
      acpChildSession: {
        async read(sessionId, query, signal) {
          calls.push({ sessionId, query, signal })
          assert.equal(sessionId, 'parent')
          assert.equal(query.key, key)
          if (query.kind === 'usage') return { ok: true, value: { reference, usages: [usage, agyUsage], entries: [], total: 2, nextOffset: null } }
          if (query.refresh) return { ok: true, value: null }
          return { ok: true, value: {
            reference, usages: [], entries: query.offset ? [] : [user, assistant, command], total: 4,
            nextOffset: query.offset ? null : 3, sourceAvailable: !query.offset,
          } }
        },
      },
    },
    locale: {
      register(name, dicts) { dictionaries.set(name, dicts); return () => {} },
      bind(name) { return word => dictionaries.get(name).en[word] },
    },
    sidebarRight: {
      mounted: { getSnapshot: () => mounted, subscribe: () => () => {} },
      openResource(address, options) { opens.push({ address, options }) },
    },
    sidebarRightTabs: {
      register(entry) { definition = entry; return () => {} },
    },
    slots: {
      inject(_name, setup) { setup(); return () => {} },
      register(entry, component) { slots.set(entry.name, { ...entry, component }); return () => {} },
    },
    effect(setup) { return setup() },
    inject(deps, callback) {
      if (!deps.every(dep => dep.split('.').reduce((value, key) => value?.[key], ctx) !== undefined)) return
      const remote = new Proxy(ctx.remote, {
        get(target, key) {
          if (key === 'acpChildSession' && !deps.includes('remote.acpChildSession')) {
            throw new Error('cannot get property "remote.acpChildSession" without inject')
          }
          return Reflect.get(target, key)
        },
      })
      callback({ ...ctx, remote })
    },
  }
  await module.exports.apply(ctx)
  function props(entry, sessionId = 'parent') {
    return { ...entry.inject(sessionId), sessionId, useAccess: () => true, t: ctx.locale.bind(entry.locale) }
  }
  return {
    definition, mountedRemote, slots, opens, calls, render, props,
    setMounted: value => { mounted = value },
    address: 'dsh-resource://acp-child-session/parent/' + key,
    user, assistant, command, usage,
  }
}

function nodes(tree, predicate) {
  if (Array.isArray(tree)) return tree.flatMap(child => nodes(child, predicate))
  if (tree == null || typeof tree !== 'object') return []
  return [...(predicate(tree) ? [tree] : []), ...nodes(tree.props?.children, predicate)]
}

function text(tree) {
  if (Array.isArray(tree)) return tree.map(text).join('')
  if (tree == null || typeof tree === 'boolean') return ''
  return typeof tree === 'object' ? text(tree.props?.children) : String(tree)
}

function button(tree, label) {
  return nodes(tree, node => node.type === 'button' && text(node) === label)[0]
}

test('opens child history from the process tool without adding a subagent catalog', async () => {
  const app = await harness()
  assert.ok(app.mountedRemote.descriptors.some(item => item.namespace + '/' + item.method === method))
  assert.equal(app.slots.has('conversation.session.header.actions'), false)
  assert.equal(app.slots.has('conversation.session.header.actions.subagent.footer'), false)
  const tool = app.slots.get('tool.call.toolview')
  const pane = app.slots.get('sidebar.right.pane.tab')
  assert.equal(tool.key, 'dsh-acp-child-session')
  assert.equal(pane.key, app.definition.id)
  assert.equal(app.definition.canOpen(app.address), true)
  assert.equal(app.definition.canOpen(app.address + '/extra'), false)
  assert.equal(app.definition.canOpen(app.address.replace('parent', '%ZZ')), false)
  assert.equal(app.definition.title(app.address), 'Child session')

  const toolProps = {
    ...app.props(tool), phase: 'result',
    useDisclosure: () => ({ expanded: true, toggle() {} }),
    block: {
      kind: 'tool-result', args: { text: () => 'Delegate' }, call: { argsRaw: '{}' },
      content: [{ type: 'text', text: 'native output' }], isError: false,
      meta: { childSessions: [{ key, label: 'Reader' }] },
    },
  }
  const row = app.render(tool.component, toolProps)
  assert.match(text(row), /DelegateCompletedView child session · Reader/)
  assert.match(text(row), /native output/)
  button(row, 'View child session · Reader').props.onClick()
  assert.equal(app.opens[0].address, app.address)
  assert.equal(app.opens[0].options.kind, app.definition.kind)
  app.setMounted('other')
  button(row, 'View child session · Reader').props.onClick()
  assert.equal(app.opens.length, 1)
  assert.equal(button(app.render(tool.component, toolProps), 'View child session · Reader'), undefined)
  app.setMounted('parent')
  assert.equal(button(app.render(tool.component, { ...toolProps, useAccess: () => false }), 'View child session · Reader'), undefined)

  const useTabInfo = () => ({ tab: { contentId: app.address } })
  const wrongParent = app.render(pane.component, { ...app.props(pane, 'other'), useTabInfo })
  assert.equal(text(wrongParent), 'Child session unavailable')
  const denied = app.render(pane.component, { ...app.props(pane), useTabInfo, useAccess: () => false })
  assert.equal(text(denied), 'Child session unavailable')
  assert.equal(app.calls.length, 0)
})

test('browses intact history and individual usage with explicit unknown billing currency', async () => {
  const app = await harness()
  const pane = app.slots.get('sidebar.right.pane.tab')
  const browser = app.render(pane.component, { ...app.props(pane), useTabInfo: () => ({ tab: { contentId: app.address } }) })
  const frame = () => ({ values: [], effects: [], cleanups: [] })
  const browserFrame = frame()
  const display = () => app.render(browser.type, browser.props, browserFrame)
  const recordList = view => nodes(view, node => typeof node.type === 'function')[0]
  function renderEntries(tree) {
    if (Array.isArray(tree)) return tree.map(renderEntries)
    if (tree == null || typeof tree !== 'object') return tree
    if (typeof tree.type === 'function') return app.render(tree.type, tree.props)
    return { ...tree, props: { ...tree.props, children: renderEntries(tree.props.children) } }
  }
  const renderPage = (records, state) => renderEntries(app.render(records.type, records.props, state))
  const flush = () => new Promise(resolve => setImmediate(resolve))
  async function initialize(records, state) {
    const pending = renderPage(records, state)
    assert.match(text(pending), /Loading/)
    state.cleanups = state.effects.splice(0).map(effect => effect())
    await flush()
    return renderPage(records, state)
  }

  const initial = display()
  const historyList = recordList(initial)
  const historyFrame = frame()
  let history = await initialize(historyList, historyFrame)
  assert.equal(app.calls[0].query.kind, 'history')
  assert.equal(app.calls[0].query.offset, 0)
  assert.equal(app.calls[0].signal.aborted, false)
  const article = nodes(history, node => node.type === 'article')
  assert.equal(article.length, 3)
  assert.match(text(article[0]), /Useroriginal user text/)
  assert.match(text(article[1]), /Assistantoriginal assistant text/)
  assert.match(text(article[2]), /Toolpwd\n<script>plain text<\/script>\ntool content/)
  assert.deepEqual(nodes(history, node => node.type === 'details').map(item => JSON.parse(nodes(item, node => node.type === 'pre')[0].props.children)),
    [app.user, app.assistant, app.command])

  button(history, 'Next').props.onClick()
  await flush()
  assert.equal(app.calls[1].query.offset, 3)
  history = renderPage(historyList, historyFrame)
  assert.match(text(history), /Showing saved data/)
  button(history, 'Previous').props.onClick()
  await flush()
  assert.equal(app.calls[2].query.offset, 0)
  history = renderPage(historyList, historyFrame)
  button(history, 'Refresh').props.onClick()
  await flush()
  assert.equal(app.calls[3].query.refresh, true)
  assert.equal(app.calls[3].query.offset, 0)
  assert.match(text(renderPage(historyList, historyFrame)), /Child session unavailable/)
  assert.doesNotMatch(text(display()), /Reader/)
  historyFrame.cleanups.forEach(cleanup => cleanup())
  assert.equal(app.calls[3].signal.aborted, true)

  nodes(initial, node => node.type === 'tabs')[0].props.onChange('usage')
  const usageList = recordList(display())
  const usageView = await initialize(usageList, frame())
  assert.equal(app.calls[4].query.kind, 'usage')
  const [withTools, withoutTools] = nodes(usageView, node => node.type === 'article')
  assert.match(text(withTools), /^request-idModeltest-model/)
  const fields = nodes(withTools, node => node.type === 'dd').map(text)
  assert.deepEqual(fields.slice(0, 9), ['test-model', new Intl.NumberFormat().format(1100), '10', '0', '—', '3', '—', 'Unknown', 'Unverified'])
  assert.ok(nodes(withTools, node => node.type === 'dt').some(term => text(term) === 'Related tools'))
  assert.deepEqual(nodes(withTools, node => node.type === 'li').map(text), ['read · call-1', 'execute · call-2', 'call-3'])
  assert.match(text(withoutTools), /^agy-request-idModelagy-model/)
  assert.doesNotMatch(text(withoutTools), /Related tools/)
  assert.equal(nodes(withoutTools, node => node.type === 'li').length, 0)
})
