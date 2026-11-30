import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const sessionId = randomUUID()
const ptc = process.argv[2] === 'ptc'
let servers
const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')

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
    return result.content[0].text
  } finally {
    await client.close()
  }
}

async function request(method, params) {
  switch (method) {
    case 'initialize':
      return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } }
    case 'session/new':
      servers = params.mcpServers
      return { sessionId }
    case 'session/prompt': {
      const textBlocks = params.prompt.flatMap(block => block.type === 'text' ? [block.text] : [])
      let text
      if (textBlocks.includes('Delegate via DSH')) {
        if (!textBlocks.some(block => block.startsWith('To delegate work to a child session visible in DSH,')
          && block.includes('subagent') && (!ptc || block.includes('run_code')))) {
          throw new Error('Missing native delegation guidance')
        }
        text = await startSubagent()
      } else if (textBlocks.includes('Complete the delegated task')) {
        text = 'ACP child completed the task'
      } else if (textBlocks.includes('ACP child completed the task')) {
        text = 'Parent received the result'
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
