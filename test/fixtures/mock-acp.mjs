import { appendFile, readFile, watch, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const [backend, state, usageMode] = process.argv.slice(2)
const traceContinuation = usageMode === 'trace-continuation'
const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
const loadOnly = backend === 'load-only'
const supportsCompact = backend === 'compact'
const usageOnlyOnFill = usageMode === 'usage-only-on-fill'
const compactWindow = 2_048
const slashFixture = backend === 'slash-a' || backend === 'slash-b'
const model = slashFixture ? 'shared-model' : backend + '-model'
const initialModel = backend === 'agy' ? 'agy-initial-model' : model
const resetOnResumeModel = 'agy-reset-on-resume-model'
const modelIds = backend === 'agy' ? [initialModel, model, resetOnResumeModel] : [model]
if (backend === 'slash-a') modelIds.push('alternate-model')
const modelOptions = modelIds.map(id => ({ value: id, name: id }))
const catalogWindows = slashFixture
  ? { 'shared-model': 128_000, 'alternate-model': 96_000 }
  : { 'codex-model': 500_000, 'agy-initial-model': 350_000, 'agy-model': 200_000 }
const promptWindows = { 'agy-model': 250_000, 'late-usage-model': 160_000 }
const promptContextTokens = { 'codex-model': 157_000, 'agy-model': 92_000, 'late-usage-model': 40_000 }
let sessionId
let mcpServers = []
let loadOnlyBridge
let note
let selectedModel = initialModel
let effort = 'low'
let fast = false
let collaborationMode = 'default'
let compactUsed = 0
let sessionCommands
const pending = new Map()

const configOptions = () => [
  { type: 'select', category: 'model', id: 'model', name: 'Model', currentValue: selectedModel, options: modelOptions },
  { type: 'select', category: 'thought_level', id: 'effort', name: 'Effort', currentValue: effort, options: [
    { value: 'low', name: 'Low' }, { value: 'high', name: 'High' },
  ] },
  ...backend === 'codex' ? [
    { type: 'boolean', category: 'speed', id: 'fast-mode', name: 'Fast mode', currentValue: fast },
    { type: 'select', category: 'collaboration_mode', id: 'collaboration_mode', name: 'Collaboration mode',
      currentValue: collaborationMode, options: [{ value: 'default', name: 'Default' }, { value: 'plan', name: 'Plan' }] },
    { type: 'select', category: 'mode', id: 'mode', name: 'Permission mode', currentValue: 'ask',
      options: [{ value: 'ask', name: 'Ask' }, { value: 'auto', name: 'Auto' }] },
  ] : [],
]
const update = value => send({ method: 'session/update', params: { sessionId, update: value } })
const reportContext = (used, contextWindow = catalogWindows[selectedModel], cost) => {
  if (contextWindow !== undefined) update({ sessionUpdate: 'usage_update', used, size: contextWindow, cost })
}
const chunk = (tag, value) => update({ sessionUpdate: tag, content: { type: 'text', text: value } })
const record = value => appendFile(join(state, 'requests.jsonl'),
  JSON.stringify({ backend, ...((loadOnly || usageMode === 'keepalive') && { pid: process.pid }), ...value }) + '\n')
const reportCompactState = used => {
  compactUsed = used
  update({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'compact', description: 'Compact the session' }] })
  if (!usageOnlyOnFill) reportContext(used, compactWindow)
}
const saveSession = used => writeFile(join(state, sessionId), JSON.stringify({ backend, model, used, sessionCommands }))

const slashCompact = { name: 'compact', description: 'Compact this ACP session' }
function slashCommands() {
  if (selectedModel === 'alternate-model') return [{ name: 'outline', description: 'Outline with the alternate model' }]
  if (backend === 'slash-b') return [{ name: 'review', description: 'Review a commit range', input: { hint: 'base..head' } }]
  return sessionCommands ?? [
    { name: 'review', description: 'Review working tree changes', input: { hint: 'paths to review' } },
    slashCompact,
    { name: 'model', description: 'Choose the ACP model', input: { hint: 'model name' } },
  ]
}
const reportSlashCommands = () => update({ sessionUpdate: 'available_commands_update', availableCommands: slashCommands() })

async function fixturePermission() {
  const id = 'fixture-approval'
  const answer = new Promise(resolve => pending.set(id, resolve))
  send({
    method: 'session/request_permission', id,
    params: {
      sessionId, toolCall: { toolCallId: 'external-call', title: 'Fixture external permission' },
      options: [
        { kind: 'allow_always', optionId: 'always', name: 'Always' },
        { kind: 'allow_once', optionId: 'once', name: 'Once' },
        { kind: 'reject_once', optionId: 'reject', name: 'Reject' },
      ],
    },
  })
  const outcome = await answer
  if (outcome?.outcome?.optionId !== 'once') throw new Error('missing one-time native approval')
}

async function fixtureTool(value = 'committed native result', name = 'fixture_echo') {
  const server = mcpServers.find(candidate => candidate.name === 'dsh')
  if (!server) throw new Error('missing DSH MCP bridge')
  const connection = loadOnlyBridge ?? new Client({ name: 'mock-acp', version: '1' })
  try {
    if (!loadOnlyBridge) {
      await connection.connect(new StdioClientTransport({ command: server.command, args: server.args }))
      if (loadOnly) {
        loadOnlyBridge = connection
        await record({ method: 'bridge/connect', sessionId })
      }
    }
    const { tools } = await connection.listTools()
    const fixtureTools = tools.filter(tool => tool.name.startsWith('fixture_'))
    if (!fixtureTools.some(tool => tool.name === name) || (loadOnly && fixtureTools.length !== 1)) {
      throw new Error('unexpected native tools: ' + fixtureTools.map(tool => tool.name).join(', '))
    }
    const result = await connection.callTool({ name, arguments: { value } })
    if (result.isError) throw new Error(JSON.stringify(result))
    return result.content[0].text
  } finally {
    if (connection !== loadOnlyBridge) await connection.close()
  }
}

async function reportToolActivity() {
  const path = join(state, 'activity.txt')
  update({
    sessionUpdate: 'tool_call', toolCallId: 'read-file', title: 'Read activity.txt', kind: 'read',
    status: 'in_progress', locations: [{ path, line: 1 }],
  })
  update({
    sessionUpdate: 'tool_call_update', toolCallId: 'read-file',
    status: 'completed', rawOutput: { text: 'before' },
  })
  update({
    sessionUpdate: 'tool_call', toolCallId: 'run-command', title: 'Run fixture command', name: 'bash',
    kind: 'execute', status: 'in_progress', rawInput: { command: 'printf activity', cwd: state },
  })
  update({
    sessionUpdate: 'tool_call_update', toolCallId: 'run-command',
    status: 'completed', rawOutput: { exitCode: 0, stdout: 'activity' },
    content: [{ type: 'content', content: { type: 'text', text: 'activity' } }],
  })
  update({
    sessionUpdate: 'tool_call', toolCallId: 'edit-file', title: 'Edit activity.txt', name: 'edit',
    kind: 'edit', status: 'pending', rawInput: { path, oldText: 'before', newText: 'after' },
    locations: [{ path, line: 1 }],
  })
  update({
    sessionUpdate: 'tool_call_update', toolCallId: 'edit-file',
    status: 'failed', rawOutput: { error: 'Fixture edit was rejected' },
  })

  const args = { value: backend }
  update({
    sessionUpdate: 'tool_call', toolCallId: 'bridged-echo', kind: 'other', status: 'in_progress',
    ...(backend === 'codex' ? {
      title: 'mcp.dsh.fixture_echo', rawInput: { server: 'dsh', tool: 'fixture_echo', arguments: args },
    } : {
      title: 'Echo fixture', name: 'mcp_dsh_fixture_echo', rawInput: args,
    }),
  })
  const echo = mcpServers.some(server => server.name === 'dsh') ? await fixtureTool(backend) : backend
  update({ sessionUpdate: 'tool_call_update', toolCallId: 'bridged-echo', status: 'completed', rawOutput: echo })
  chunk('agent_message_chunk', 'Tool activity fixture reply: ' + echo)
  return { stopReason: 'end_turn' }
}

async function reportWhileToolRuns() {
  for await (const event of watch(state, { signal: AbortSignal.timeout(5_000) })) {
    if (event.filename !== 'live-usage-tool-started') continue
    const cost = { amount: 0.03, currency: 'USD' }
    const size = promptWindows[selectedModel]
    reportContext(28_000, size, cost)
    reportContext(28_000, size, cost)
    reportContext(40_000, size, cost)
    reportContext(40_000, size, { amount: 0.045, currency: 'USD' })
    return
  }
}

async function request(method, params) {
  switch (method) {
    case 'initialize':
      return { protocolVersion: 1,
        ...((usageMode === 'billing' || usageMode === 'keepalive' || traceContinuation) && backend === 'codex' && {
          agentInfo: { name: '@agentclientprotocol/codex-acp', version: 'fixture' },
        }),
        ...(usageMode === 'keepalive' && backend === 'agy' && {
          agentInfo: { name: 'Antigravity ACP Server', version: 'fixture' },
        }),
        agentCapabilities: {
        loadSession: true, sessionCapabilities: { close: {}, ...(!loadOnly && { resume: {} }) },
        ...(backend === 'slash-b' && { promptCapabilities: { image: true } }),
      } }
    case 'session/new':
      sessionId = randomUUID()
      mcpServers = params.mcpServers
      await saveSession(0)
      if (slashFixture || traceContinuation) await record({ method, sessionId })
      if (slashFixture) {
        // Some agents advertise after the session/new response.
        if (backend === 'slash-b') setTimeout(reportSlashCommands, 20)
        else reportSlashCommands()
      }
      if (usageMode === 'billing') reportSlashCommands()
      if (supportsCompact) reportCompactState(0)
      else if (usageMode === 'billing' && backend === 'late-usage') reportContext(9_000, 160_000, { amount: 0.01, currency: 'credits' })
      else reportContext(0)
      return loadOnly ? { sessionId } : { sessionId, configOptions: configOptions() }
    case 'session/load':
    case 'session/resume': {
      if (traceContinuation) await record({ method, sessionId: params.sessionId })
      const previous = JSON.parse(await readFile(join(state, params.sessionId), 'utf8'))
      if ((method === 'session/load') !== loadOnly) throw new Error('incorrect continuation method for this ACP agent')
      if (previous.backend !== backend) throw new Error('ACP session id crossed providers')
      sessionId = params.sessionId
      mcpServers = params.mcpServers
      if (selectedModel === resetOnResumeModel) selectedModel = initialModel
      if (!traceContinuation) await record({ method, sessionId })
      if (slashFixture) {
        sessionCommands = previous.sessionCommands
        reportSlashCommands()
      }
      if (loadOnly) return {}
      if (supportsCompact) {
        reportCompactState(previous.used)
      } else if (backend === 'agy') {
        const window = catalogWindows[selectedModel]
        setTimeout(() => reportContext(0, window), 20)
      } else {
        reportContext(0)
      }
      return { configOptions: configOptions() }
    }
    case 'session/set_config_option':
      if (params.configId === 'model') {
        selectedModel = params.value
        if (slashFixture) reportSlashCommands()
        // This fixture mirrors AGY switches that next report usage on resume.
        if (backend !== 'agy') reportContext(0)
      }
      if (params.configId === 'effort') effort = params.value
      if (params.configId === 'fast-mode') {
        if (params.type !== 'boolean' || typeof params.value !== 'boolean') throw new Error('expected a boolean Fast setting')
        fast = params.value
      }
      if (params.configId === 'collaboration_mode') collaborationMode = params.value
      return { configOptions: configOptions() }
    case 'session/prompt': {
      const promptText = params.prompt.map(block => block.text).filter(Boolean)
      if (slashFixture) {
        await record({ method, sessionId, model: selectedModel, prompt: params.prompt })
        const [command] = (promptText[0] ?? '').split(/\s/u, 1)
        if (command === '/model' || command === '/compact') {
          sessionCommands = command === '/compact' ? [] : [
            slashCompact, { name: 'review', description: 'Recheck review findings', input: { hint: 'finding IDs' } },
          ]
          await saveSession(0)
          reportSlashCommands()
        }
        chunk('agent_message_chunk', backend + ' reply')
        return { stopReason: 'end_turn' }
      }
      if (usageMode === 'keepalive' && promptText.at(-1) === 'Explain executor startup in one line') {
        await record({ method, sessionId, promptText })
        chunk('agent_message_chunk', 'Unknown model key is what the CLI reports when it says model not found')
        return { stopReason: 'end_turn' }
      }
      if (usageMode === 'keepalive' && ['Fail executor startup', 'Explain executor startup'].includes(promptText.at(-1))) {
        await record({ method, sessionId, promptText })
        chunk('agent_message_chunk', 'failed to construct exec')
        chunk('agent_message_chunk', 'utor: unknown model key MODEL_PLACEHOLDER_M533: model not found')
        if (promptText.at(-1) === 'Explain executor startup') {
          chunk('agent_message_chunk', '\nThis means the configured model is unavailable.')
        }
        return { stopReason: 'end_turn' }
      }
      const steer = supportsCompact && /^Wait for steer: (cancelled|end_turn)$/.exec(promptText.at(-1))
      if (steer) {
        await saveSession(compactUsed)
        const pending = Promise.withResolvers()
        note = () => pending.resolve({ stopReason: steer[1] })
        await record({ method, sessionId, effort, promptText })
        return await pending.promise
      }
      await record({ method, sessionId, effort, promptText, ...(backend === 'codex' && { fast, collaborationMode }) })
      if (usageMode === 'billing' && promptText.some(text => text === '/review' || text === 'review billed output')) {
        const command = promptText.includes('/review')
        reportContext(1_000, catalogWindows[model], { amount: 0.02, currency: 'credits' })
        chunk('agent_thought_chunk', 'Review reasoning')
        update({ sessionUpdate: 'tool_call', toolCallId: 'review-operation', title: command ? 'Read review' : 'Edit review',
          kind: command ? 'read' : 'edit', status: 'in_progress' })
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'review-operation', status: 'completed' })
        chunk('agent_message_chunk', command ? 'Review finished' : 'Review saved')
        const usage = command
          ? { inputTokens: 20, cachedReadTokens: 100, outputTokens: 40, thoughtTokens: 10, totalTokens: 160 }
          : { inputTokens: 20, cachedReadTokens: 50, cachedWriteTokens: 10, outputTokens: 30, totalTokens: 110 }
        const token_count = {
          totalTokens: usage.totalTokens, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
          cachedInputTokens: usage.cachedReadTokens, cacheWriteInputTokens: usage.cachedWriteTokens ?? 0,
          reasoningOutputTokens: usage.thoughtTokens ?? 0,
        }
        return { stopReason: 'end_turn', usage, _meta: {
          quota: { token_count, model_usage: [{ model: 'resolved-codex-model', token_count }] },
        } }
      }
      if (supportsCompact) {
        const isCompaction = promptText.length === 1 && promptText[0] === '/compact'
        const fillsContext = promptText.at(-1) === 'Fill the fixture context.'
        if (isCompaction) compactUsed = 64
        else if (fillsContext) compactUsed = compactWindow
        await saveSession(compactUsed)
        if (!usageOnlyOnFill || fillsContext) reportContext(compactUsed, compactWindow)
        chunk('agent_message_chunk', isCompaction ? 'Fixture compacted the session' : 'Compact fixture reply')
        return {
          stopReason: 'end_turn',
          ...(isCompaction && { usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 } }),
        }
      }
      if (loadOnly && promptText.at(-1) === 'Report usage after the DSH turn.') {
        reportContext(10, 100_000, { amount: 0.01, currency: 'credits' })
        void (async () => {
          for await (const event of watch(state, { signal: AbortSignal.timeout(5_000) })) {
            if (event.filename !== 'report-late-usage') continue
            reportContext(992, 110_000, { amount: 0.09, currency: 'credits' })
            return
          }
        })().catch(() => {})
        chunk('agent_message_chunk', 'The ACP connection remains open.')
        return { stopReason: 'end_turn' }
      }
      const tool = loadOnly && /^Use native tool (fixture_\w+) to echo (.+)$/.exec(promptText.at(-1))
      if (tool) {
        const [, name, value] = tool
        const echoed = await fixtureTool(value, name)
        chunk('agent_message_chunk', 'DSH tool echoed ' + echoed)
        return { stopReason: 'end_turn' }
      }
      if (promptText.at(-1) === 'Report tool activity.') return await reportToolActivity()
      chunk('agent_thought_chunk', backend + ' thought')
      if (backend === 'late-usage' && promptText.at(-1) === 'Abort with cumulative usage only.') {
        reportContext(40_000, 160_000, { amount: 0.045, currency: 'USD' })
        return await new Promise(resolve => { note = resolve })
      }
      if (promptText.at(-1) === 'cancel me' || promptText.at(-1)?.startsWith('Finish this interrupted fixture:')) {
        chunk('agent_message_chunk', 'pending user cancellation')
        return await new Promise(resolve => { note = resolve })
      }
      if (promptText.at(-1) === 'Run the pending native tool across the restart.') {
        await fixtureTool('started before restart')
        throw new Error('the host should stop before the native tool finishes')
      }
      if (usageMode === 'restart-fixture' && promptText.at(-1)?.startsWith('DSH 重启后自动继续')) {
        const hold = await readFile(join(state, 'hold-recovery'), 'utf8').catch(error => {
          if (error.code !== 'ENOENT') throw error
        })
        if (hold) return await new Promise(resolve => { note = resolve })
      }
      if (backend === 'late-usage' && promptText.at(-1) === 'report live usage during a native tool') {
        const [, result] = await Promise.all([reportWhileToolRuns(), fixtureTool('hold for live usage')])
        chunk('agent_message_chunk', backend + ': ' + result)
        return { stopReason: 'end_turn' }
      }
      if (promptText.at(-1) === 'use the native tool') {
        await fixturePermission()
        const result = await fixtureTool()
        if (result !== 'committed native result') throw new Error('incorrect native tool result')
        chunk('agent_message_chunk', 'The native inspection completed.')
      } else if (promptText.at(-1) === 'recover after cancellation') {
        chunk('agent_message_chunk', 'Inspection finished. The release review is pending.')
      } else {
        chunk('agent_message_chunk', backend + ' reply')
      }
      update({ sessionUpdate: 'tool_call', toolCallId: 'external-call', title: 'external only', kind: 'read', status: 'completed', rawOutput: { value: 'reported result' } })
      const used = promptContextTokens[selectedModel]
      if (used !== undefined) {
        const cost = backend === 'late-usage' ? { amount: 0.045, currency: 'USD' } : undefined
        reportContext(used, promptWindows[selectedModel], cost)
      }
      if (backend === 'late-usage') return { stopReason: 'end_turn' }
      return { stopReason: 'end_turn', usage: { inputTokens: backend === 'codex' ? 20 : 120, cachedReadTokens: 100, outputTokens: 40, totalTokens: 160 } }
    }
    case 'session/cancel':
      await record({ method, sessionId })
      note?.({ stopReason: 'cancelled' })
      return {}
    case 'session/close':
      if (usageMode === 'keepalive') await record({ method, sessionId })
      await loadOnlyBridge?.close()
      loadOnlyBridge = undefined
      return {}
    default:
      throw new Error('unexpected method ' + method)
  }
}

const reader = createInterface({ input: process.stdin })
reader.on('line', line => {
  const message = JSON.parse(line)
  if (!message.method) {
    pending.get(message.id)?.(message.result)
    pending.delete(message.id)
    return
  }
  void request(message.method, message.params).then(result => {
    if (message.id !== undefined) send({ id: message.id, result })
  }, error => {
    const lost = error.code === 'ENOENT' && ['session/resume', 'session/load'].includes(message.method)
    if (message.id !== undefined) send({ id: message.id, error: { code: lost ? -32002 : -32603, message: error.message } })
  })
})
