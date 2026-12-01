import { randomUUID } from 'node:crypto'
import { appendFile, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const [directory, backend, toolMode, sessionMode] = process.argv.slice(2)
const ptc = toolMode === 'ptc'
let sessionId
let servers
let mode = 'workspace-ask'
const configOptions = () => ptc ? [{
  type: 'select', id: 'mode', category: 'mode', name: 'Permission mode', currentValue: mode,
  options: ['workspace-ask', 'workspace-never'].map(value => ({ value, name: value })),
}] : []
const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
const record = value => appendFile(join(directory, 'subagent-requests.jsonl'), JSON.stringify({ backend, sessionId, ...value }) + '\n')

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
    const toolName = ptc ? 'run_code' : 'subagent'
    if (!tools.some(({ name }) => name === toolName)) throw new Error(`Missing ${toolName} tool`)
    const task = {
      name: 'investigator', description: 'Check the fixture', prompt: 'Complete the delegated task',
    }
    const result = await client.callTool({ name: toolName, arguments: ptc ? {
      code: `return await tools.subagent(${JSON.stringify(task)})`, description: 'Start the fixture child session',
    } : task })
    if (result.isError) throw new Error(JSON.stringify(result.content))
  } finally {
    await client.close()
  }
}

async function request(method, params) {
  switch (method) {
    case 'initialize':
      return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {}, ...(sessionMode !== 'new-only' && { resume: {} }) } } }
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
      sessionId = params.sessionId
      servers = params.mcpServers
      await record({ method })
      return { configOptions: configOptions() }
    case 'session/set_config_option':
      if (params.configId !== 'mode' || !configOptions()[0]?.options.some(option => option.value === params.value)) {
        throw new Error('Unexpected permission option')
      }
      mode = params.value
      return { configOptions: configOptions() }
    case 'session/prompt': {
      const textBlocks = params.prompt.flatMap(block => block.type === 'text' ? [block.text] : [])
      await record({ method, textBlocks, mode })
      let text
      if (textBlocks.some(block => block.includes('ACP child completed the task'))) {
        text = 'Parent received the result'
      } else if (textBlocks.includes('Delegate via DSH') || textBlocks[0] === '/delegate') {
        if (textBlocks[0] !== '/delegate' && !textBlocks.some(block => block.startsWith('To delegate work to a child session visible in DSH,')
          && block.includes('subagent') && (!ptc || block.includes('run_code')))) {
          throw new Error('Missing native delegation guidance')
        }
        await startSubagent()
        text = 'The parent delegated the fixture inspection.'
      } else if (textBlocks.includes('Complete the delegated task')) {
        await waitForParent()
        text = 'ACP child completed the task'
      } else throw new Error('Missing delegated task or child result')
      send({ method: 'session/update', params: {
        sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
      } })
      return { stopReason: 'end_turn' }
    }
    case 'session/close':
      return {}
    default:
      throw new Error(`Unexpected ACP method ${method}`)
  }
}

const lines = createInterface({ input: process.stdin })
lines.on('line', line => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return
  void request(method, params).then(
    result => send({ id, result }),
    error => send({ id, error: { code: -32603, message: error.message } }),
  )
})
