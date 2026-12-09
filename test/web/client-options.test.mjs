import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import vm from 'node:vm'
import { Context } from '@deepseek-ai/cordis'
import * as zod from 'zod'
import { quotaSelectionChanged } from '../../lib/dsh/options-remote.js'

async function loadClientModule(reactOverrides = {}) {
  const source = await readFile(new URL('../../lib/client.js', import.meta.url), 'utf8')
  let loaded
  const fakeRequire = id => {
    if (id === 'zod') return zod
    if (id === 'react') {
      return {
        useCallback: fn => fn,
        useEffect() {},
        useId: () => 'id',
        useRef: init => ({ current: init }),
        useState: init => [typeof init === 'function' ? init() : init, () => {}],
        ...reactOverrides,
      }
    }
    if (id === 'react/jsx-runtime') {
      const element = (type, props, key) => ({ type, props, key })
      return { jsx: element, jsxs: element }
    }
    if (id === 'react-dom') return { createPortal: node => node }
    if (id === '@deepseek-ai/dsh-client-ui-primitives') {
      return {
        IconChevronDownOutlineRegular: () => null,
        IconGaugeOutlineRegular: () => null,
        IconRefreshOutlineRegular: () => null,
        MenuSurface: 'div',
        Switch: () => null,
        Tooltip: ({ children }) => children,
        useDismissOnOutsidePointer() {},
      }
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
    Date,
    Error,
    JSON,
    Map,
    Math,
    Number,
    String,
    setTimeout,
    clearTimeout,
    clearInterval,
    setInterval,
  }
  vm.runInNewContext(source, sandbox, { filename: 'lib/client.js' })
  return loaded
}

async function registerClient(client, remote = {}) {
  let dictionaries
  const slots = new Map()
  const services = new Set()
  const ctx = {
    remote: { async $mount() { return () => {} }, ...remote },
    locale: {
      register(_name, dicts) {
        dictionaries = dicts
        return () => {}
      },
    },
    slots: {
      inject(_name, register) {
        register()
        return () => {}
      },
      register(entry, component) {
        slots.set(entry.id, { entry, component })
        return () => {}
      },
    },
    effect(fn) { fn() },
    inject(deps, callback) {
      for (const dep of deps) services.add(dep)
      if (!deps.includes('sidebarRight') && !deps.includes('modelDirectories')) callback(ctx)
    },
  }
  await client.apply(ctx)
  return { slots, dictionaries, services }
}

test('ACP client limits its UI to composer and settings', async () => {
  const { services } = await registerClient(await loadClientModule())
  for (const service of ['uiConversation', 'sidebarRight', 'sidebarRightTabs', 'remote.acpChildSession']) {
    assert.equal(services.has(service), false, service)
  }
})

test('client formats AGY cropped mode and Codex collaboration_mode in Chinese and English', async () => {
  const client = await loadClientModule()
  const { dictionaries, slots } = await registerClient(client)
  const renderCost = slots.get('dsh-acp-reported-cost').component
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
  assert.equal(client.choiceName('mode', { id: 'plan', name: 'Plan the work' }, zh), 'Plan the work')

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

  // Quota slot is registered to the left of the ACP options slot in conversation.input.right.
  const rightSlots = [...slots.values()].map(({ entry }) => entry).filter(entry => entry.name === 'conversation.input.right')
  const quotaEntry = rightSlots.find(entry => entry.id === 'dsh-acp-quota')
  const optionsEntry = rightSlots.find(entry => entry.id === 'dsh-acp')
  assert.ok(quotaEntry, 'expected dsh-acp-quota slot entry')
  assert.ok(optionsEntry, 'expected dsh-acp options slot entry')
  assert.ok((quotaEntry.order ?? 0) < (optionsEntry.order ?? 0), 'quota slot must appear to the left of options')

  const sampleQuota = {
    provider: 'acp-agy',
    fetchedAt: Date.parse('2026-12-02T02:00:00Z'),
    groups: [
      {
        name: 'Gemini Models',
        models: ['Gemini 4 Neon', 'Gemini 4 Carbon'],
        buckets: [
          {
            id: 'gemini-5h',
            name: 'Five Hour Limit Remaining',
            window: '5h',
            remainingFraction: 0.7078,
            remainingPercent: 71,
            resetTime: '2026-12-02T05:24:15Z',
          },
          {
            id: 'gemini-weekly',
            name: 'Weekly Limit Remaining',
            window: 'weekly',
            remainingFraction: 0.7947,
            remainingPercent: 79,
            resetTime: '2026-12-08T06:09:34Z',
          },
        ],
      },
      {
        name: 'Claude and GPT models',
        models: ['Claude Opus 5.5', 'Claude Sonnet 5.5'],
        buckets: [
          {
            id: '3p-5h',
            name: 'Five Hour Limit Remaining',
            window: '5h',
            remainingFraction: 1,
            remainingPercent: 100,
          },
          {
            id: '3p-weekly',
            name: 'Weekly Limit Remaining',
            window: 'weekly',
            remainingFraction: 0.5,
            remainingPercent: 50,
            resetTime: '2026-12-07T07:31:32Z',
          },
        ],
      },
    ],
  }

  assert.equal(client.formatQuotaSummary(sampleQuota, zh), '5h 71% / 周 79%')
  assert.equal(client.formatQuotaSummary(sampleQuota, en), '5h 71% / Wk 79%')
  assert.equal(client.formatQuotaTooltip(sampleQuota, zh), 'Gemini 额度 · 5h 71% / 周 79%')
  assert.equal(client.formatQuotaTooltip(sampleQuota, en), 'Gemini quota · 5h 71% / Wk 79%')
  assert.equal(client.quotaGroupName('Gemini Models', zh), 'Gemini')
  assert.equal(client.quotaGroupName('Claude and GPT models', zh), 'Claude / GPT')
  assert.equal(client.quotaGroupName('Custom Group', zh), 'Custom Group')
  assert.equal(client.quotaWindowName(sampleQuota.groups[0].buckets[0], zh), '5小时')
  assert.equal(client.quotaWindowName(sampleQuota.groups[0].buckets[1], en), 'Weekly')

  const now = Date.parse('2026-12-02T02:08:15Z')
  assert.equal(client.formatQuotaReset('2026-12-02T05:24:15Z', now, zh), '3小时16分后重置')
  assert.equal(client.formatQuotaReset('2026-12-02T05:24:15Z', now, en), 'Resets in 3h 16m')
  assert.equal(client.formatQuotaReset('2026-12-08T06:09:34Z', now, zh), '6天4小时后重置')
  assert.equal(client.formatQuotaReset('2026-12-02T02:00:00Z', now, zh), '即将重置')

  assert.equal(renderCost({ useProjection: () => undefined, t: zh }), null)
  const liveRequests = { calls: 2, tokens: 350, estimatedCost: { amount: 0.012, currency: 'USD' } }
  assert.equal(renderCost({ useProjection: () => ({ liveRequests }), t: zh }), null)
  const cost = { amount: 1, currency: 'credits' }
  const expected = 'Agent-reported session cost 1 credits'
  assert.equal(renderCost({ useProjection: () => ({ cost }), t: en }).props.children, expected)
  assert.equal(renderCost({ useProjection: () => ({ cost, liveRequests }), t: en }).props.children, expected)
})

function createSlotRenderer() {
  let active
  const hook = () => active.hooks[active.index++] ??= {}
  const same = (a, b) => a?.length === b.length && b.every((value, index) => Object.is(a[index], value))
  function effect(run, deps) {
    const state = hook()
    if (same(state.deps, deps)) return
    state.deps = deps
    active.effects.push(() => {
      state.cleanup?.()
      state.cleanup = run()
    })
  }
  const react = {
    useMemo(factory, deps) {
      const state = hook()
      if (!same(state.deps, deps)) Object.assign(state, { value: factory(), deps })
      return state.value
    },
    useEffect: effect,
    useLayoutEffect: effect,
    useCallback(fn, deps) {
      const state = hook()
      if (!same(state.deps, deps)) Object.assign(state, { value: fn, deps })
      return state.value
    },
    useRef(init) {
      const state = hook()
      return state.ref ??= { current: init }
    },
    useState(init) {
      const state = hook()
      if (!state.set) {
        const { invalidate } = active
        state.value = typeof init === 'function' ? init() : init
        state.set = update => {
          const next = typeof update === 'function' ? update(state.value) : update
          if (!Object.is(state.value, next)) {
            state.value = next
            invalidate()
          }
        }
      }
      return [state.value, state.set]
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const { invalidate } = active
      effect(() => subscribe(invalidate), [subscribe])
      return getSnapshot()
    },
  }

  function mount(component, props) {
    let dirty = true
    let mounted = true
    let tree
    let child
    const instance = key => ({ key, hooks: [], effects: [], invalidate: () => { dirty = true } })
    const root = instance()
    const cleanup = component => component?.hooks.forEach(hook => hook.cleanup?.())
    function render(state, renderComponent, props) {
      active = state
      state.index = 0
      return renderComponent(props)
    }
    function redraw() {
      while (dirty) {
        dirty = false
        const node = render(root, component, props)
        if (node?.key !== child?.key) {
          cleanup(child)
          child = node && instance(node.key)
        }
        tree = node ? render(child, node.type, node.props) : null
        for (const state of [root, child]) state?.effects.splice(0).forEach(run => run())
      }
      return tree
    }
    redraw()
    return {
      redraw,
      projectionChanged: root.invalidate,
      unmount() {
        if (!mounted) return
        mounted = false
        cleanup(child)
        cleanup(root)
      },
    }
  }
  return { react, mount }
}

function modelDirectory(current) {
  let snapshot = { current, pending: null }
  const listeners = new Set()
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    set(current, pending = null) {
      snapshot = { current, pending }
      for (const listener of listeners) listener()
    },
  }
}

test('ACP option reads wait for native session history and abort when it closes', async t => {
  const renderer = createSlotRenderer()
  const requests = []
  const { slots, dictionaries } = await registerClient(await loadClientModule(renderer.react), {
    acpOptions: {
      list(sessionId, signal) {
        requests.push({ sessionId, signal })
        return Promise.resolve({ ok: true, value: null })
      },
    },
  })
  const { entry, component } = slots.get('dsh-acp')
  const sessionId = 'opening-options'
  let openState = 'loading'
  const slot = renderer.mount(component, {
    ...entry.inject(sessionId), sessionId,
    useProjection: () => ({ next: codex }),
    useAccess: () => true,
    useSession: select => select({ openState }),
    t: key => dictionaries.en[key],
  })
  t.after(slot.unmount)
  assert.equal(requests.length, 0)

  openState = 'open'
  slot.projectionChanged()
  slot.redraw()
  assert.equal(requests.length, 1)
  assert.equal(requests[0].sessionId, sessionId)
  assert.equal(requests[0].signal.aborted, false)

  openState = 'loading'
  slot.projectionChanged()
  slot.redraw()
  assert.equal(requests[0].signal.aborted, true)
})

async function quotaClient(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const renderer = createSlotRenderer()
  const client = await loadClientModule(renderer.react)
  const stores = new Map()
  const cordis = new Context()
  t.after(() => cordis.fiber.dispose())
  const requests = []
  let directoriesScope
  let quota
  let en
  const ctx = {
    remote: {
      async $mount() { return () => {} },
      acpQuota: {
        get(sessionId, refresh, provider, signal) {
          const response = Promise.withResolvers()
          requests.push({ sessionId, refresh, provider, signal, ...response })
          return response.promise
        },
      },
    },
    locale: { register(_name, dictionaries) { en = dictionaries.en } },
    slots: {
      inject(_name, register) { register() },
      register(entry, component) { if (entry.id === 'dsh-acp-quota') quota = { entry, component } },
    },
    effect(fn) { fn() },
    inject(deps, callback) {
      if (deps.includes('modelDirectories')) directoriesScope = cordis.inject(deps, callback)
      else if (!deps.includes('sidebarRight')) callback(ctx)
    },
  }
  await client.apply(ctx)
  return {
    requests,
    async provideDirectories() {
      const dispose = cordis.provide('modelDirectories', { directoryFor: sessionId => ({ store: stores.get(sessionId) }) })
      await directoriesScope
      return dispose
    },
    mount(sessionId, initial = null, directory, openState = 'open') {
      if (directory) stores.set(sessionId, directory)
      let next = initial
      let running = false
      const slot = renderer.mount(quota.component, {
        ...quota.entry.inject(sessionId), sessionId,
        useProjection: () => ({ next }),
        useAccess: () => true,
        useSession: selector => selector({ openState, running }),
        t: key => en[key],
      })
      t.after(slot.unmount)
      return {
        redraw: slot.redraw,
        unmount: slot.unmount,
        setOpenState(value) {
          openState = value
          slot.projectionChanged()
        },
        setRunning(value) {
          running = value
          slot.projectionChanged()
        },
        project(selection) {
          next = selection
          slot.projectionChanged()
        },
      }
    },
  }
}

const model = provider => ({ provider, model: 'fixture' })
const agy = model('acp-agy')
const other = model('acp-other')
const codex = model('acp-codex')
const native = model('deepseek')
const timestamp = Date.now()
function quotaView(provider, percent, fetchedAt = timestamp) {
  return {
    provider, fetchedAt,
    groups: [{
      name: provider === agy.provider ? 'Gemini Models' : 'Team Models',
      buckets: [{ id: '5h', name: 'Five-hour limit', window: '5h', remainingFraction: percent / 100, remainingPercent: percent }],
    }],
  }
}

async function answer(request, value) {
  request.resolve({ ok: true, value })
  await new Promise(setImmediate)
}

async function failQuota(request, code, message) {
  request.resolve({ ok: false, error: { code, message } })
  await new Promise(setImmediate)
}

function quotaTrigger(slot) {
  const tooltip = slot.redraw()?.props.children[0]
  const button = tooltip?.props.children
  if (button) assert.equal(tooltip.props.label, button.props['aria-label'])
  return button?.props
}

test('quota waits for native session history even with a cached model directory', async t => {
  const { mount, provideDirectories, requests } = await quotaClient(t)
  await provideDirectories()
  const slot = mount('opening-quota', agy, modelDirectory(agy), 'loading')
  assert.equal(requests.length, 0)

  slot.setOpenState('open')
  slot.redraw()
  assert.equal(requests.length, 1)
  assert.equal(requests[0].provider, agy.provider)

  slot.setOpenState('loading')
  slot.redraw()
  assert.equal(requests[0].signal.aborted, true)
})

test('quota follows the host default, hides through pending provider switches, and reloads on projection convergence', async t => {
  const { mount, provideDirectories, requests } = await quotaClient(t)
  await provideDirectories()
  const directory = modelDirectory(agy)
  const blank = mount('default', null, directory)
  const initial = requests.at(-1)
  assert.equal(initial.provider, agy.provider)
  await answer(initial, quotaView(agy.provider, 71))
  assert.equal(quotaTrigger(blank)['aria-label'], 'Gemini quota · 5h 71%')

  const slot = mount('converging', null, directory)
  await failQuota(requests.at(-1), quotaSelectionChanged, 'The host selection is catching up')
  assert.equal(quotaTrigger(slot), undefined)
  assert.equal(quotaTrigger(blank)['aria-label'], 'Gemini quota · 5h 71%')
  slot.project(agy)
  assert.equal(quotaTrigger(slot), undefined)
  assert.equal(requests.length, 3)
  await answer(requests.at(-1), quotaView(agy.provider, 71))
  assert.equal(quotaTrigger(slot)['aria-label'], 'Gemini quota · 5h 71%')

  directory.set(agy, other)
  assert.equal(quotaTrigger(slot), undefined)
  assert.equal(quotaTrigger(blank), undefined)
  assert.equal(requests.length, 3)
  directory.set(other, other)
  assert.equal(quotaTrigger(slot), undefined)
  slot.project(other)
  directory.set(other)
  assert.equal(quotaTrigger(slot), undefined)
  assert.equal(requests.at(-1).provider, other.provider)
  await answer(requests.at(-1), quotaView(other.provider, 43))
  assert.equal(quotaTrigger(slot)['aria-label'], 'Team Models · 5h 43%')
})

test('quota hides for unsupported ACP and native selections and ignores stale or mismatched responses', async t => {
  const { mount, requests } = await quotaClient(t)
  const slot = mount('switch', agy)
  await answer(requests.at(-1), quotaView(agy.provider, 81))
  assert.equal(quotaTrigger(slot)['aria-label'], 'Gemini quota · 5h 81%')

  slot.project(other)
  assert.equal(quotaTrigger(slot), undefined)
  const old = requests.at(-1)
  assert.equal(old.provider, other.provider)
  slot.project(codex)
  assert.equal(quotaTrigger(slot), undefined)
  assert.equal(old.signal.aborted, true)
  assert.equal(requests.at(-1).provider, codex.provider)
  await answer(requests.at(-1), quotaView(agy.provider, 12))
  assert.equal(quotaTrigger(slot), undefined)
  await answer(old, quotaView(other.provider, 31))
  assert.equal(quotaTrigger(slot), undefined)

  const count = requests.length
  slot.project(native)
  assert.equal(quotaTrigger(slot), undefined)
  t.mock.timers.tick(10_000)
  assert.equal(requests.length, count)
  slot.project(codex)
  assert.equal(quotaTrigger(slot), undefined)
  await answer(requests.at(-1), null)
  assert.equal(quotaTrigger(slot), undefined)
  slot.project(other)
  assert.equal(quotaTrigger(slot), undefined)
  await answer(requests.at(-1), quotaView(other.provider, 41))
  assert.equal(quotaTrigger(slot)['aria-label'], 'Team Models · 5h 41%')
  slot.project(agy)
  assert.equal(quotaTrigger(slot)['aria-label'], 'Gemini quota · 5h 81%')
  slot.project(native)
  assert.equal(quotaTrigger(slot), undefined)
  slot.project(other)
  assert.equal(quotaTrigger(slot)['aria-label'], 'Team Models · 5h 41%')
})

test('same-provider requests preserve newer cache entries, including unsupported results', async t => {
  const { mount, requests } = await quotaClient(t)
  const first = mount('first', agy)
  const old = requests.at(-1)
  const noQuota = mount('no-quota', agy)
  const oldNull = requests.at(-1)
  const second = mount('second', agy)
  await answer(requests.at(-1), quotaView(agy.provider, 77, timestamp + 1))
  await answer(oldNull, null)
  assert.equal(quotaTrigger(noQuota)['aria-label'], 'Gemini quota · 5h 77%')
  await answer(old, quotaView(agy.provider, 20))
  assert.equal(quotaTrigger(first)['aria-label'], 'Gemini quota · 5h 77%')
  assert.equal(quotaTrigger(second)['aria-label'], 'Gemini quota · 5h 77%')

  const cached = mount('cached', agy)
  assert.equal(quotaTrigger(cached)['aria-label'], 'Gemini quota · 5h 77%')
  await failQuota(requests.at(-1), 'dsh-acp/quota-unavailable', 'Temporarily unavailable')
  assert.equal(quotaTrigger(cached)['aria-label'], 'Gemini quota · 5h 77% · Temporarily unavailable')

  mount('old-pending', agy)
  const older = requests.at(-1)
  cached.project(other)
  assert.equal(quotaTrigger(cached), undefined)
  cached.project(agy)
  assert.equal(quotaTrigger(cached)['aria-label'], 'Gemini quota · 5h 77%')
  await answer(requests.at(-1), null)
  assert.equal(quotaTrigger(cached), undefined)
  await answer(older, quotaView(agy.provider, 80, timestamp + 2))
  assert.equal(quotaTrigger(first), undefined)
  assert.equal(quotaTrigger(mount('after-null', agy)), undefined)
  await answer(requests.at(-1), quotaView(agy.provider, 90, timestamp + 3))
  assert.equal(quotaTrigger(first)['aria-label'], 'Gemini quota · 5h 90%')
  assert.equal(quotaTrigger(cached)['aria-label'], 'Gemini quota · 5h 90%')
  mount('refresh-with-old-data', agy)
  await answer(requests.at(-1), quotaView(agy.provider, 91, timestamp + 2))
  assert.equal(quotaTrigger(first)['aria-label'], 'Gemini quota · 5h 90%')
})

test('an existing quota slot follows late Cordis model directories and returns to its projection on unload', async t => {
  const { mount, provideDirectories, requests } = await quotaClient(t)
  const directory = modelDirectory(agy)
  const slot = mount('service-lifecycle', null, directory)
  assert.equal(quotaTrigger(slot), undefined)
  assert.equal(requests.length, 0)

  const unload = await provideDirectories()
  assert.equal(quotaTrigger(slot), undefined)
  await answer(requests.at(-1), quotaView(agy.provider, 68))
  assert.equal(quotaTrigger(slot)['aria-label'], 'Gemini quota · 5h 68%')
  directory.set(agy, other)
  assert.equal(quotaTrigger(slot), undefined)

  slot.project(agy)
  await unload()
  assert.equal(quotaTrigger(slot)['aria-label'], 'Gemini quota · 5h 68%')
  assert.equal(requests.length, 2)
})

test('a selection mismatch can retry after a turn and a genuine first failure exposes a retry action', async t => {
  const { mount, requests } = await quotaClient(t)
  const slot = mount('retry', agy)
  await failQuota(requests.at(-1), quotaSelectionChanged, 'The host selection is catching up')
  assert.equal(quotaTrigger(slot), undefined)
  slot.setRunning(true)
  assert.equal(quotaTrigger(slot), undefined)
  slot.setRunning(false)
  assert.equal(quotaTrigger(slot), undefined)
  assert.equal(requests.length, 2)

  await failQuota(requests.at(-1), 'dsh-acp/quota-unavailable', 'Temporarily unavailable')
  const trigger = quotaTrigger(slot)
  assert.equal(trigger['aria-label'], 'Quota unavailable · Temporarily unavailable')
  trigger.onClick()
  const alert = slot.redraw().props.children[1].props.children[1]
  assert.equal(alert.props.role, 'alert')
  alert.props.children[1].props.onClick()
  assert.equal(requests.at(-1).refresh, true)
  await answer(requests.at(-1), quotaView(agy.provider, 80))
  assert.equal(quotaTrigger(slot)['aria-label'], 'Gemini quota · 5h 80%')
})

test('an idle quota slot retries a selection mismatch without a model update and waits for its own confirmation', async t => {
  const { mount, provideDirectories, requests } = await quotaClient(t)
  await provideDirectories()
  const directory = modelDirectory(agy)
  const idle = mount('idle', agy, directory)
  await failQuota(requests.at(-1), quotaSelectionChanged, 'The selection is catching up')
  assert.equal(quotaTrigger(idle), undefined)

  const otherSession = mount('other-session', agy, modelDirectory(agy))
  await answer(requests.at(-1), quotaView(agy.provider, 61))
  assert.equal(quotaTrigger(otherSession)['aria-label'], 'Gemini quota · 5h 61%')
  assert.equal(quotaTrigger(idle), undefined)

  t.mock.timers.tick(199)
  assert.equal(requests.length, 2)
  t.mock.timers.tick(1)
  assert.equal(requests.length, 3)
  const retry = requests.at(-1)
  assert.equal(retry.sessionId, 'idle')
  assert.equal(retry.provider, agy.provider)
  assert.equal(retry.refresh, false)
  await answer(retry, quotaView(agy.provider, 82, timestamp + 1))
  assert.equal(quotaTrigger(idle)['aria-label'], 'Gemini quota · 5h 82%')
  t.mock.timers.tick(10_000)
  assert.equal(requests.length, 3)
})

test('reopening a mismatched session waits for its own quota response before displaying shared quota', async t => {
  const { mount, requests } = await quotaClient(t)
  const original = mount('reopened', agy)
  await failQuota(requests.at(-1), quotaSelectionChanged, 'The selection is catching up')
  assert.equal(quotaTrigger(original), undefined)
  original.unmount()

  const otherSession = mount('other-session', agy)
  await answer(requests.at(-1), quotaView(agy.provider, 63))
  assert.equal(quotaTrigger(otherSession)['aria-label'], 'Gemini quota · 5h 63%')

  t.mock.timers.tick(10_000)
  assert.equal(requests.length, 2)
  const reopened = mount('reopened', agy)
  assert.equal(requests.length, 3)
  assert.equal(requests.at(-1).sessionId, 'reopened')
  assert.equal(quotaTrigger(reopened), undefined)
  await answer(requests.at(-1), quotaView(agy.provider, 84, timestamp + 1))
  assert.equal(quotaTrigger(reopened)['aria-label'], 'Gemini quota · 5h 84%')
})

test('evicting unconfirmed quota markers still requires a session response on remount', async t => {
  const { mount, requests } = await quotaClient(t)
  const confirmed = mount('confirmed', agy)
  await answer(requests.at(-1), quotaView(agy.provider, 63))
  for (let index = 0; index < 128; index++) {
    const slot = mount(`unconfirmed-${index}`, agy)
    await failQuota(requests.at(-1), quotaSelectionChanged, 'The selection is catching up')
    slot.unmount()
  }

  const overflow = mount('overflow', agy)
  assert.equal(quotaTrigger(overflow)['aria-label'], 'Gemini quota · 5h 63%')
  await failQuota(requests.at(-1), quotaSelectionChanged, 'The selection is catching up')
  overflow.unmount()

  const reopened = mount('unconfirmed-0', agy)
  assert.equal(quotaTrigger(reopened), undefined)
  await answer(requests.at(-1), quotaView(agy.provider, 86, timestamp + 1))
  assert.equal(quotaTrigger(reopened)['aria-label'], 'Gemini quota · 5h 86%')
  assert.equal(quotaTrigger(confirmed)['aria-label'], 'Gemini quota · 5h 86%')
})

test('a persistent quota selection mismatch stops after three retries and stays hidden', async t => {
  const { mount, requests } = await quotaClient(t)
  const slot = mount('still-mismatched', agy)
  await failQuota(requests[0], quotaSelectionChanged, 'The selection is catching up')
  for (const [index, delay] of [200, 600, 1500].entries()) {
    assert.equal(quotaTrigger(slot), undefined)
    t.mock.timers.tick(delay - 1)
    assert.equal(requests.length, index + 1)
    t.mock.timers.tick(1)
    assert.equal(requests.length, index + 2)
    await failQuota(requests.at(-1), quotaSelectionChanged, 'The selection is catching up')
  }
  t.mock.timers.tick(60_000)
  assert.equal(requests.length, 4)
  assert.equal(quotaTrigger(slot), undefined)
})

test('same-provider selection settlement rechecks immediately and unsupported quota leaves a mismatched slot hidden', async t => {
  const { mount, provideDirectories, requests } = await quotaClient(t)
  await provideDirectories()
  const directory = modelDirectory(agy)
  directory.set(agy, agy)
  const slot = mount('pending', agy, directory)
  await failQuota(requests[0], quotaSelectionChanged, 'The selection is catching up')
  assert.equal(quotaTrigger(slot), undefined)

  directory.set(agy)
  assert.equal(quotaTrigger(slot), undefined)
  assert.equal(requests.length, 2)
  await answer(requests.at(-1), null)
  t.mock.timers.tick(10_000)
  assert.equal(requests.length, 2)
  assert.equal(quotaTrigger(slot), undefined)

  mount('other-session', agy, modelDirectory(agy))
  await answer(requests.at(-1), quotaView(agy.provider, 72))
  assert.equal(quotaTrigger(slot), undefined)
  directory.set({ ...agy, model: 'confirmed-model' })
  assert.equal(quotaTrigger(slot), undefined)
  assert.equal(requests.length, 4)
  await answer(requests.at(-1), quotaView(agy.provider, 83, timestamp + 1))
  assert.equal(quotaTrigger(slot)['aria-label'], 'Gemini quota · 5h 83%')
})

test('OptionsSlot calls list only for ACP selections and remounts on model switches', async () => {
  let effects = []
  const client = await loadClientModule({ useEffect(effect) { effects.push(effect) } })
  const calls = []
  const { slots } = await registerClient(client, {
    acpOptions: {
      async list(agentId, signal) {
        calls.push({ agentId, signal })
        return { ok: true, value: null }
      },
    },
  })
  const { entry, component: OptionsSlot } = slots.get('dsh-acp')
  const sessionId = 'session-1'
  const context = {
    ...entry.inject(sessionId),
    sessionId,
    useAccess: () => true,
    t: key => key,
  }
  const render = projection => OptionsSlot({ ...context, useProjection: () => projection })
  const acp = (provider, model) => ({ next: { provider, model } })
  const native = acp('deepseek', 'deepseek-chat')
  let mountedKey
  let dispose = () => {}

  function select(projection) {
    const child = render(projection)
    if (child?.key === mountedKey) return
    dispose()
    mountedKey = child?.key
    dispose = () => {}
    if (!child) return
    effects = []
    child.type(child.props)
    const cleanups = effects.map(effect => effect())
    dispose = () => cleanups.forEach(cleanup => cleanup?.())
  }

  assert.equal(render(undefined), null)
  assert.equal(render({ next: null }), null)
  assert.equal(render(native), null)
  select(undefined)
  select(native)
  assert.equal(calls.length, 0)

  select(acp('acp-codex', 'codex-default'))
  select(acp('acp-codex', 'codex-default'))
  assert.equal(calls.length, 1)
  assert.equal(calls[0].agentId, sessionId)
  assert.equal(calls[0].signal.aborted, false)

  select(acp('acp-codex', 'another-model'))
  assert.equal(calls.length, 2)
  assert.equal(calls[0].signal.aborted, true)
  select(native)
  select({ next: null })
  assert.equal(calls.length, 2)
  assert.equal(calls[1].signal.aborted, true)

  select(acp('acp-agy', 'gemini'))
  assert.equal(calls.length, 3)
  dispose()
  assert.equal(calls[2].signal.aborted, true)
})
