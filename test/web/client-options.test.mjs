import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import vm from 'node:vm'

async function loadClientModule() {
  const source = await readFile(new URL('../../lib/client.js', import.meta.url), 'utf8')
  let loaded
  const fakeRequire = id => {
    if (id === 'react') {
      return {
        useCallback: fn => fn,
        useEffect() {},
        useId: () => 'id',
        useRef: init => ({ current: init }),
        useState: init => [typeof init === 'function' ? init() : init, () => {}],
      }
    }
    if (id === 'react/jsx-runtime') {
      const element = (type, props) => ({ type, props })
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
    clearInterval,
    setInterval,
  }
  vm.runInNewContext(source, sandbox, { filename: 'lib/client.js' })
  return loaded
}

test('client formats AGY cropped mode and Codex collaboration_mode in Chinese and English', async () => {
  const client = await loadClientModule()
  let dictionaries
  const registeredSlots = []
  let renderCost
  const ctx = {
    remote: { async $mount() { return () => {} } },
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
        registeredSlots.push(entry)
        if (entry.id === 'dsh-acp-reported-cost') renderCost = component
        return () => {}
      },
    },
    effect(fn) { fn() },
    inject(deps, callback) { if (!deps.includes('sidebarRight')) callback(ctx) },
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
  const rightSlots = registeredSlots.filter(entry => entry.name === 'conversation.input.right')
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
  const live = renderCost({ useProjection: () => ({ liveRequests }), t: zh })
  assert.equal(live.type, 'span')
  assert.equal(live.props.children, `本次请求已完成调用 2 · 350 tokens · 估算费用 ${new Intl.NumberFormat().format(0.012)} USD`)
  assert.equal(renderCost({ useProjection: () => ({ cost: { amount: 1, currency: 'credits' } }), t: en }).props.children,
    'Agent-reported session cost 1 credits')
})
