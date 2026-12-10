import { randomUUID } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { RequestError } from '@agentclientprotocol/sdk'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const [directory, backend, toolMode, sessionMode, delegateTool = 'subagent', scenario] = process.argv.slice(2)
const codex = scenario === 'codex'
let writerConflictsRemaining = codex ? 2 : 0
const ptc = toolMode === 'ptc'
const model = backend === 'worker' ? 'worker-model' : 'default'
let sessionId
let servers
let mode = 'workspace-ask'
const configOptions = () => [
  { type: 'select', id: 'model', category: 'model', name: 'Model', currentValue: model, options: [{ value: model, name: model }] },
  ...(ptc ? [{
    type: 'select', id: 'mode', category: 'mode', name: 'Permission mode', currentValue: mode,
    options: ['workspace-ask', 'workspace-never'].map(value => ({ value, name: value })),
  }] : []),
]
const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
const record = value => appendFileSync(join(directory, 'subagent-requests.jsonl'), JSON.stringify({ backend, model, sessionId, pid: process.pid, ...value }) + '\n')
const update = value => send({ method: 'session/update', params: { sessionId, update: value } })

function reportContext(used, size, amount) {
  update({ sessionUpdate: 'usage_update', used, size, cost: { amount, currency: 'USD' } })
}

function startRead(toolCallId) {
  update({
    sessionUpdate: 'tool_call', toolCallId, title: 'Inspect the child fixture', kind: 'read',
    status: 'in_progress', locations: [{ path: join(directory, 'child-fixture.txt'), line: 1 }],
  })
}

function finishRead(toolCallId) {
  update({
    sessionUpdate: 'tool_call_update', toolCallId, status: 'completed',
    rawOutput: { text: 'Child fixture data' },
  })
}

function assertDelegationGuidance(textBlocks) {
  if (!textBlocks.some(block => block.startsWith('To delegate work to a child session visible in DSH,')
    && block.includes(delegateTool) && (!ptc || block.includes('run_code')))) {
    throw new Error('Missing native delegation guidance')
  }
}

async function waitForParent() {
  const signal = AbortSignal.timeout(10_000)
  for (;;) {
    signal.throwIfAborted()
    try {
      await readFile(join(directory, 'parent-stopping'), { signal })
      return
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      await delay(10, undefined, { signal })
    }
  }
}

async function startSubagent() {
  const server = servers.find(({ name }) => name === 'dsh')
  if (!server) throw new Error('Missing DSH MCP server')
  const client = new Client({ name: 'subagent-acp-fixture', version: '1' })
  const transport = new StdioClientTransport({ command: server.command, args: server.args })
  try {
    await client.connect(transport)
    const { tools } = await client.listTools()
    const toolName = ptc ? 'run_code' : delegateTool
    if (!tools.some(({ name }) => name === toolName)) throw new Error(`Missing ${toolName} tool`)
    const task = {
      name: 'investigator', description: 'Check the fixture', prompt: 'Complete the delegated task',
    }
    const result = await client.callTool({ name: toolName, arguments: ptc ? {
      code: `return await tools.${delegateTool}(${JSON.stringify(task)})`, description: 'Start the fixture child session',
    } : task })
    if (result.isError) throw new Error(JSON.stringify(result.content))
  } finally {
    await client.close()
  }
}

async function request(method, params) {
  switch (method) {
    case 'initialize':
      return {
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { close: {}, ...(sessionMode !== 'new-only' && { resume: {} }) } },
        ...(codex && { agentInfo: { name: '@agentclientprotocol/codex-acp', version: '1' } }),
      }
    case 'session/new':
      sessionId = randomUUID()
      servers = params.mcpServers
      await writeFile(join(directory, sessionId), backend)
      send({ method: 'session/update', params: { sessionId, update: {
        sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'delegate', description: 'Delegate the fixture inspection' }],
      } } })
      return { sessionId, configOptions: configOptions() }
    case 'session/resume':
      if (await readFile(join(directory, params.sessionId), 'utf8') !== backend) {
        throw new Error('ACP session crossed agents')
      }
      record({ method, sessionId: params.sessionId })
      if (writerConflictsRemaining > 0) {
        writerConflictsRemaining--
        throw RequestError.invalidRequest(
          { reason: 'thread_active_writer', threadId: params.sessionId },
          'This Codex session is in use by another Codex client',
        )
      }
      sessionId = params.sessionId
      servers = params.mcpServers
      return { configOptions: configOptions() }
    case 'session/set_config_option':
      if (params.configId !== 'mode' || !configOptions().find(option => option.id === 'mode')?.options.some(option => option.value === params.value)) {
        throw new Error('Unexpected permission option')
      }
      mode = params.value
      return { configOptions: configOptions() }
    case 'session/prompt': {
      const textBlocks = params.prompt.flatMap(block => block.type === 'text' ? [block.text] : [])
      record({ method, textBlocks, mode })
      let text
      let usage
      if (textBlocks.includes('Complete the delegated task')) {
        startRead('child-read')
        reportContext(12_345, 96_000, 0.025)
        await waitForParent()
        finishRead('child-read')
        usage = { inputTokens: 120, cachedReadTokens: 20, outputTokens: 8, totalTokens: 148 }
        text = 'ACP child completed the task'
      } else if (textBlocks.includes('Recheck the child fixture.')) {
        startRead('child-recheck')
        reportContext(20_000, 96_000, 0.04)
        finishRead('child-recheck')
        usage = { inputTokens: 60, cachedReadTokens: 10, outputTokens: 4, totalTokens: 74 }
        text = 'ACP child rechecked the fixture'
      } else if (textBlocks.includes('Keep the inherited fixture decision.')) {
        assertDelegationGuidance(textBlocks)
        text = 'The parent recorded the inherited fixture decision.'
      } else if (textBlocks.some(block => block.includes('ACP child completed the task'))) {
        reportContext(2_400, 128_000, 0.01)
        usage = { inputTokens: 50, outputTokens: 6, totalTokens: 56 }
        text = 'Parent received the result'
      } else if (textBlocks.some(block => block.includes('ACP child rechecked the fixture'))) {
        reportContext(3_200, 128_000, 0.02)
        usage = { inputTokens: 40, outputTokens: 5, totalTokens: 45 }
        text = 'Parent received the recheck'
      } else if (textBlocks.includes('This user input was queued before stopping.')) {
        text = 'Parent handled the queued user input'
      } else if (textBlocks.includes('Continue after stopping the child.') || textBlocks.includes('Continue in the next DSH turn.')) {
        text = 'Parent handled the new user input'
      } else if (textBlocks.includes('Delegate via DSH') || textBlocks[0] === '/delegate') {
        if (textBlocks[0] !== '/delegate' && delegateTool === 'subagent') assertDelegationGuidance(textBlocks)
        await startSubagent()
        text = 'The parent delegated the fixture inspection.'
      }
      if (!text) throw new Error(backend + ' received an unexpected prompt: ' + JSON.stringify(textBlocks.map(block => block.slice(0, 160))))
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
      return { stopReason: 'end_turn', ...(usage && { usage }) }
    }
    case 'session/close':
      if (codex) record({ method })
      return {}
    default:
      throw new Error(`Unexpected ACP method ${method}`)
  }
}

const lines = createInterface({ input: process.stdin })
lines.on('line', line => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) {
    if (method === 'session/cancel') record({ method, sessionId: params.sessionId })
    return
  }
  void request(method, params).then(
    result => send({ id, result }),
    error => send({ id, error: error instanceof RequestError
      ? { code: error.code, message: error.message, data: error.data }
      : { code: -32603, message: error.message } }),
  )
})
