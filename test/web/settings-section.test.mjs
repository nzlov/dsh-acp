import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import vm from 'node:vm'
import { Context, Service } from '@deepseek-ai/cordis'
import * as zod from 'zod'

function agent(id, properties = {}) {
  return {
    id, displayName: id, source: 'builtin', enabled: false, detected: false,
    command: id, args: [], env: {}, contextWindows: {}, candidateCommands: [id],
    hasOverride: false, ...properties,
  }
}

async function settingsHarness(remote, { failChunkOnce = false } = {}) {
  const source = await readFile(new URL('../../lib/client.js', import.meta.url), 'utf8')
  let current
  const sections = new Map()
  const slotRegistrars = new Map()
  const frame = () => ({ values: [], effects: [] })
  function render(component, props, state) {
    current = state
    state.index = 0
    try {
      return component(props)
    } finally {
      current = undefined
    }
  }

  const element = (type, props) => ({ type, props })
  const react = {
    useCallback: callback => callback,
    useId: () => 'acp-editor',
    useRef(initial) {
      const index = current.index++
      return current.values[index] ??= { current: initial }
    },
    useState(initial) {
      const state = current
      const index = state.index++
      if (!(index in state.values)) state.values[index] = typeof initial === 'function' ? initial() : initial
      return [state.values[index], value => {
        state.values[index] = typeof value === 'function' ? value(state.values[index]) : value
      }]
    },
    useEffect(effect) { current.effects.push(effect) },
  }
  const modules = {
    react,
    zod,
    'react/jsx-runtime': { jsx: element, jsxs: element, Fragment: 'fragment' },
    'react-dom': { createPortal: node => node },
    '@deepseek-ai/dsh-client-ui-primitives': {
      Button: 'button', Switch: 'switch', Modal: 'modal',
      IconGaugeOutlineRegular: 'gauge-icon', IconRefreshOutlineRegular: 'refresh-icon',
    },
  }
  let chunkLoads = 0
  let pendingChunk
  const browserRequire = id => modules[id]
  browserRequire.async = specifier => {
    assert.equal(specifier, './client.settings.js')
    chunkLoads++
    pendingChunk = failChunkOnce && chunkLoads === 1
      ? Promise.reject(new Error('Chunk unavailable'))
      : readFile(new URL('../../lib/client.settings.js', import.meta.url), 'utf8')
        .then(code => evaluate(code, 'client.settings.js'))
    return pendingChunk
  }
  function evaluate(code, chunk) {
    let loaded
    const load = entry => {
      assert.equal(entry.id, '@nzlov/dsh-acp')
      assert.equal(entry.chunk, chunk)
      loaded = entry.factory(browserRequire)
    }
    vm.runInNewContext(code, {
      window: { __ModuleLoader__: { load } },
      document: { createElement: () => ({ remove() {} }), head: { append() {} } },
      AbortController,
    })
    return loaded
  }

  const client = evaluate(source)
  let descriptors
  const context = new Context()
  class TestRemote extends Service {
    constructor(ctx) { super(ctx, 'remote') }
    async $mount(info) {
      descriptors = info.descriptors
      const namespaces = Map.groupBy(descriptors, item => item.namespace)
      const dispose = Array.from(namespaces, ([namespace, methods]) => {
        const service = Object.fromEntries(methods.map(({ method }) => {
          assert.notEqual(method, 'remove', 'DSH reserves remove on native Remote namespaces')
          return [method, remote[method]]
        }))
        return this.ctx.provide('remote.' + namespace, service)
      })
      return () => dispose.forEach(stop => stop())
    }
  }
  new TestRemote(context)
  context.provide('connection', {
    rpc: {
      call(channel, endpoint, { args }, signal) {
        assert.equal(channel, '/api')
        assert.equal(endpoint, 'acpSettings/remove')
        assert.ok(signal instanceof AbortSignal)
        assert.equal(signal.aborted, false)
        return remote.remove(args.id, signal)
      },
    },
  })
  context.provide('locale', { register() { return () => {} } })
  context.provide('slots', {
    inject(name, setup) { slotRegistrars.set(name, setup); return () => {} },
    register(entry, component) { sections.set(entry.name, { entry, component }); return () => {} },
  })
  await context.plugin(client).await()

  for (const name of ['settings.section', 'settings.section.icon']) {
    assert.equal(sections.has(name), false)
    const register = slotRegistrars.get(name)
    assert.ok(register, 'Expected registration when the host declares ' + name)
    register()
  }
  assert.equal(chunkLoads, 0)
  const section = sections.get('settings.section')
  const settingsProps = section.entry.inject()
  const loaderState = frame()
  const cleanups = []
  const runEffects = state => {
    for (const effect of state.effects.splice(0)) cleanups.push(effect())
  }
  const drawLoader = () => render(section.component, settingsProps, loaderState)
  assert.match(content(drawLoader()), /正在加载 ACP 设置/)
  runEffects(loaderState)
  assert.equal(chunkLoads, 1)
  if (failChunkOnce) {
    await assert.rejects(pendingChunk, /Chunk unavailable/)
    const failure = drawLoader()
    assert.match(content(failure), /无法加载 ACP 设置/)
    button(failure, '重试').onClick()
    drawLoader()
    runEffects(loaderState)
    assert.equal(chunkLoads, 2)
  }
  await pendingChunk

  const loaded = drawLoader()
  const pageState = frame()
  const draw = () => render(loaded.type, loaded.props, pageState)
  draw()
  runEffects(pageState)
  let editorState = frame()
  return {
    descriptors, sections, draw,
    drawEditor() {
      const editor = find(draw(), node => typeof node.type === 'function')
      return render(editor.type, editor.props, editorState)
    },
    openEditor(click) { editorState = frame(); click() },
    async dispose() {
      cleanups.forEach(cleanup => cleanup?.())
      await context.fiber.dispose()
    },
  }
}

function parts(node) {
  return [node.props?.children, node.props?.footer]
}

function find(node, predicate) {
  if (Array.isArray(node)) {
    for (const item of node) {
      const result = find(item, predicate)
      if (result) return result
    }
  } else if (node && typeof node === 'object') {
    return predicate(node) ? node : find(parts(node), predicate)
  }
}

function content(node) {
  if (Array.isArray(node)) return node.map(content).join('')
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  return node && typeof node === 'object' ? content(parts(node)) : ''
}

function button(tree, label) {
  const result = find(tree, node => node.type === 'button' && content(node) === label)
  assert.ok(result, 'Expected button ' + label)
  return result.props
}

function row(tree, id) {
  const result = find(tree, node => node.type === 'li' && node.props['aria-label'].endsWith('（' + id + '）'))
  assert.ok(result, 'Expected row ' + id)
  return result
}

test('ACP settings load on open and allow retry after a failed chunk request', async t => {
  const app = await settingsHarness({
    async list() { return { ok: true, value: { injectDshPrompt: true, autoDiscoveryActive: true, items: [] } } },
  }, { failChunkOnce: true })
  t.after(app.dispose)
  await setImmediate()
  assert.match(content(app.draw()), /未检测到已安装的内置 ACP 程序/)
})

test('ACP settings show an empty scan until rescan detects an installed program', async t => {
  const items = ['codex', 'agy', 'claude', 'opencode', 'pi'].map(id => agent(id))
  const app = await settingsHarness({
    async list() { return { ok: true, value: { injectDshPrompt: true, autoDiscoveryActive: true, items } } },
    async rescan() {
      return { ok: true, value: { injectDshPrompt: true, autoDiscoveryActive: true, items: [
        agent('codex', { displayName: 'Codex', detected: true }),
        ...items.slice(1),
      ] } }
    },
  })
  t.after(app.dispose)
  await setImmediate()
  let page = app.draw()
  const emptyScan = /未检测到已安装的内置 ACP 程序。可重新扫描或添加自定义 ACP 程序。/
  assert.match(content(page), emptyScan)
  assert.equal(find(page, node => node.type === 'li'), undefined)

  button(page, '重新扫描').onClick()
  await setImmediate()
  page = app.draw()
  assert.match(content(row(page, 'codex')), /已检测到/)
  assert.equal(find(page, node => node.type === 'li' && node.props['aria-label'] !== 'Codex（codex）'), undefined)
  assert.doesNotMatch(content(page), emptyScan)
})

test('ACP settings register native slots, show scan and config results, and apply toggle, rescan and restore', async t => {
  let items = [
    agent('codex', { displayName: 'Codex', command: 'codex-acp', enabled: true, detected: true, resolvedPath: '/bin/codex-acp' }),
    agent('agy', { args: ['acp'], hasOverride: true }),
    agent('claude', { source: 'config' }),
    agent('seeded', { source: 'config', detected: undefined }),
    agent('my-agent', { source: 'custom', detected: undefined }),
  ]
  const calls = []
  let finishSave
  let injectDshPrompt = true
  const result = (autoDiscoveryActive = true) => ({ ok: true, value: { injectDshPrompt, autoDiscoveryActive, items } })
  const app = await settingsHarness({
    async list(signal) {
      assert.ok(signal instanceof AbortSignal)
      calls.push('list')
      return calls.length === 1 ? { ok: false, error: { message: '读取失败' } } : result()
    },
    async rescan(signal) {
      assert.equal(signal.aborted, false)
      calls.push('rescan')
      return result(false)
    },
    async setPromptInjection(enabled, signal) {
      assert.equal(signal.aborted, false)
      calls.push({ injectDshPrompt: enabled })
      if (enabled) return { ok: false, error: { message: '无法保存提示词设置' } }
      await new Promise(resolve => { finishSave = resolve })
      injectDshPrompt = enabled
      return result()
    },
    async save(input, signal) {
      assert.equal(signal.aborted, false)
      calls.push(structuredClone(input))
      if (input.id === 'agy') return { ok: false, error: { message: '无法保存 Antigravity' } }
      await new Promise(resolve => { finishSave = resolve })
      items = items.map(item => item.id === input.id ? { ...item, enabled: input.enabled, hasOverride: true } : item)
      return result(false)
    },
    async remove(id, signal) {
      assert.equal(signal.aborted, false)
      calls.push(id)
      items = items.map(item => item.id === id ? { ...item, enabled: true, hasOverride: false } : item)
      return result(false)
    },
  })
  t.after(app.dispose)
  const { id, label } = app.sections.get('settings.section').entry
  assert.equal(id, 'acp')
  assert.equal(typeof label, 'function')
  assert.equal(label(), 'ACP')
  const icon = app.sections.get('settings.section.icon')
  assert.equal(icon.entry.id, 'acp')
  assert.equal(icon.component({ size: 16 }).props.size, 16)
  assert.deepEqual(Array.from(app.descriptors.filter(item => item.namespace === 'acpSettings'), item => item.method).sort(),
    ['list', 'refreshModels', 'rescan', 'save', 'setPromptInjection'])

  assert.match(content(app.draw()), /正在读取 ACP 配置/)
  await setImmediate()
  assert.deepEqual(calls, ['list'])
  assert.match(content(app.draw()), /读取失败/)
  button(app.draw(), '重试').onClick()
  await setImmediate()
  assert.deepEqual(calls, ['list', 'list'])
  let page = app.draw()
  assert.match(content(page), /配置未指定 agents 时自动扫描本机程序/)
  assert.match(content(row(page, 'codex')), /内置扫描.*已检测到.*\/bin\/codex-acp.*codex-acp/)
  const overridden = row(page, 'agy')
  assert.match(content(overridden), /未检测到.*\["acp"\]/)
  assert.equal(button(overridden, '恢复默认').disabled, false)
  assert.match(content(row(page, 'claude')), /配置文件.*未检测到/)
  assert.match(content(row(page, 'seeded')), /配置文件.*未参与自动检测/)
  assert.match(content(row(page, 'my-agent')), /自定义.*未参与自动检测/)

  const promptSwitch = () => find(app.draw(), node => node.type === 'switch' && node.props.label === '注入 DSH 提示词').props
  assert.equal(promptSwitch().checked, true)
  promptSwitch().onChange(false)
  assert.equal(promptSwitch().disabled, true)
  assert.match(content(app.draw()), /保存中/)
  assert.deepEqual(calls.at(-1), { injectDshPrompt: false })
  finishSave()
  await setImmediate()
  assert.equal(promptSwitch().checked, false)
  promptSwitch().onChange(true)
  await setImmediate()
  assert.equal(promptSwitch().checked, false)
  assert.match(content(app.draw()), /无法保存提示词设置/)

  button(page, '重新扫描').onClick()
  assert.equal(button(app.draw(), '扫描中…').disabled, true)
  await setImmediate()
  assert.equal(calls.at(-1), 'rescan')
  page = app.draw()
  assert.match(content(page), /当前由配置文件指定种子/)

  const toggle = id => find(row(app.draw(), id), node => node.type === 'switch').props
  assert.equal(toggle('codex').checked, true)
  toggle('codex').onChange(false)
  assert.equal(toggle('codex').disabled, true)
  assert.match(content(row(app.draw(), 'codex')), /保存中/)
  assert.deepEqual(calls.at(-1), { id: 'codex', source: 'builtin', enabled: false })
  finishSave()
  await setImmediate()
  assert.equal(toggle('codex').checked, false)
  button(row(app.draw(), 'codex'), '恢复默认').onClick()
  await setImmediate()
  assert.equal(calls.at(-1), 'codex')
  assert.equal(toggle('codex').checked, true)
  assert.doesNotMatch(content(row(app.draw(), 'codex')), /恢复默认/)

  toggle('agy').onChange(true)
  await setImmediate()
  assert.equal(toggle('agy').checked, false)
  assert.match(content(row(app.draw(), 'agy')), /无法保存 Antigravity/)
})

test('refresh buttons report independent results for each enabled CLI', async t => {
  const items = ['agy', 'codex', 'pi'].map(id => agent(id, { detected: true, enabled: id !== 'pi' }))
  const gate = Promise.withResolvers()
  const calls = []
  const app = await settingsHarness({
    async list() { return { ok: true, value: { injectDshPrompt: true, autoDiscoveryActive: true, items } } },
    async refreshModels(id, signal) {
      assert.equal(signal.aborted, false)
      calls.push(id)
      if (id === 'agy') return gate.promise
      return { ok: false, error: { message: '刷新失败' } }
    },
  })
  t.after(app.dispose)
  await setImmediate()
  const refresh = id => button(row(app.draw(), id), '刷新模型')
  assert.equal(refresh('pi').disabled, true)
  refresh('agy').onClick()
  assert.equal(button(row(app.draw(), 'agy'), '刷新中…').disabled, true)
  assert.equal(refresh('codex').disabled, false)
  refresh('codex').onClick()
  await setImmediate()
  assert.match(content(row(app.draw(), 'codex')), /刷新失败/)
  gate.resolve({ ok: true, value: 5 })
  await setImmediate()
  assert.match(content(row(app.draw(), 'agy')), /已刷新 5 个模型/)
  assert.deepEqual(calls, ['agy', 'codex'])
})

test('ACP settings omit permission mapping hints for all programs', async t => {
  const items = [
    agent('pi', { detected: true, command: 'pi-acp' }),
    agent('pi-custom', {
      source: 'custom', command: 'C:\\Tools\\openma-pi-acp.cmd',
    }),
    agent('claude', { detected: true, command: 'claude-agent-acp' }),
  ]
  const app = await settingsHarness({
    async list() { return { ok: true, value: { injectDshPrompt: true, autoDiscoveryActive: true, items } } },
  })
  t.after(app.dispose)
  await setImmediate()

  const hint = /默认受限权限/
  for (const id of ['pi', 'pi-custom', 'claude']) {
    const program = row(app.draw(), id)
    assert.doesNotMatch(content(program), hint)
    app.openEditor(button(program, '编辑参数').onClick)
    assert.doesNotMatch(content(app.drawEditor()), hint)
    button(app.drawEditor(), '取消').onClick()
  }

  app.openEditor(button(app.draw(), '添加自定义 ACP').onClick)
  assert.doesNotMatch(content(app.drawEditor()), hint)
  find(app.drawEditor(), node => node.props.name === 'command').props.onChange({
    currentTarget: { value: '/usr/local/bin/pi-acp' },
  })
  assert.doesNotMatch(content(app.drawEditor()), hint)
})

test('ACP settings validate and save editor input, preserve a failed draft, and add and delete a custom agent', async t => {
  let items = [agent('claude', { detected: true })]
  const saves = []
  const removals = []
  let failOnce = true
  const result = () => ({ ok: true, value: { injectDshPrompt: true, autoDiscoveryActive: true, items } })
  const app = await settingsHarness({
    async list() { return result() },
    async save(input) {
      saves.push(structuredClone(input))
      if (failOnce) {
        failOnce = false
        return { ok: false, error: { message: '配置写入失败' } }
      }
      const previous = items.find(item => item.id === input.id)
      const updated = { ...agent(input.id), ...previous, ...input, hasOverride: input.source !== 'custom' }
      items = previous ? items.map(item => item.id === input.id ? updated : item) : [...items, updated]
      return result()
    },
    async remove(id) {
      removals.push(id)
      items = items.filter(item => item.id !== id)
      return result()
    },
  })
  t.after(app.dispose)
  await setImmediate()
  app.openEditor(button(row(app.draw(), 'claude'), '编辑参数').onClick)
  const field = name => find(app.drawEditor(), node => node.props.name === name).props
  const set = (name, value) => field(name).onChange({ currentTarget: { value } })
  let focused
  const submit = () => find(app.drawEditor(), node => node.type === 'form').props.onSubmit({
    preventDefault() {},
    currentTarget: { elements: { namedItem: name => ({ focus() { focused = name } }) } },
  })
  const expectInvalid = (name, value, message) => {
    set(name, value)
    const count = saves.length
    submit()
    assert.equal(field(name)['aria-invalid'], true)
    assert.equal(focused, name)
    assert.match(content(app.drawEditor()), message)
    assert.equal(saves.length, count)
  }
  assert.equal(field('id').readOnly, true)
  assert.doesNotMatch(content(app.drawEditor()), /默认受限权限/)

  set('command', '/bin/claude-acp')
  set('args', 'acp\n--name=hello world\n x ')
  set('cwd', '/work')
  expectInvalid('env', 'NO_EQUALS', /KEY=VALUE/)
  set('env', 'MODE=dev\nTOKEN=a=b ')
  expectInvalid('permissionOptions', '{', /有效的 JSON/)
  expectInvalid('permissionOptions', '{"mode":{"fast":2}}', /字符串或布尔值/)
  set('permissionOptions', '{"workspace-write:on-request":{"mode":"workspace","fast":false}}')
  expectInvalid('contextWindows', '{"model":0}', /容量须为正整数/)
  set('contextWindows', '{"model":128000}')
  expectInvalid('maxPromptRequestBytes', '1.2', /请输入正整数/)
  set('maxPromptRequestBytes', '2048')
  expectInvalid('maxPromptTextCharacters', '9007199254740992', /请输入正整数/)
  set('maxPromptTextCharacters', '1024')
  submit()
  assert.equal(button(app.drawEditor(), '保存中…').disabled, true)
  await setImmediate()
  assert.match(content(app.drawEditor()), /配置写入失败/)
  assert.equal(field('command').value, '/bin/claude-acp')
  submit()
  await setImmediate()
  assert.deepEqual(saves.at(-1), {
    id: 'claude', source: 'builtin', enabled: false, command: '/bin/claude-acp',
    args: ['acp', '--name=hello world', ' x '], cwd: '/work', env: { MODE: 'dev', TOKEN: 'a=b ' },
    permissionOptions: { 'workspace-write:on-request': { mode: 'workspace', fast: false } },
    contextWindows: { model: 128000 }, maxPromptRequestBytes: 2048, maxPromptTextCharacters: 1024,
  })
  assert.match(content(row(app.draw(), 'claude')), /\/bin\/claude-acp/)

  app.openEditor(button(app.draw(), '添加自定义 ACP').onClick)
  expectInvalid('id', 'Invalid_Id', /以小写字母开头/)
  expectInvalid('id', 'claude', /此 ID 已被使用/)
  set('id', 'my-agent')
  expectInvalid('command', ' ', /请输入命令/)
  set('command', 'my-acp')
  set('args', '--stdio')
  submit()
  await setImmediate()
  assert.equal(saves.at(-1).source, 'custom')
  assert.equal(saves.at(-1).enabled, true)
  let custom = row(app.draw(), 'my-agent')
  assert.match(content(custom), /自定义.*my-acp/)
  find(custom, node => node.type === 'switch').props.onChange(false)
  await setImmediate()
  custom = row(app.draw(), 'my-agent')
  assert.equal(find(custom, node => node.type === 'switch').props.checked, false)
  assert.equal(saves.at(-1).command, 'my-acp')
  assert.deepEqual(saves.at(-1).args, ['--stdio'])

  button(custom, '删除').onClick()
  assert.equal(removals.length, 0)
  button(app.draw(), '确认删除').onClick()
  await setImmediate()
  assert.deepEqual(removals, ['my-agent'])
  assert.match(content(app.draw()), /暂无自定义 ACP 程序/)
})
