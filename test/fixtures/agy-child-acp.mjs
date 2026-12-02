import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'

const parent = 'db3217fd-55be-4f24-a356-9481ba8080bb'
const child = '90893d3d-f3b9-48fa-9909-600961bedebf'
const transcript = join(process.env.HOME, '.gemini', 'antigravity-cli', 'brain', child, '.system_generated', 'logs', 'transcript.jsonl')
const lines = createInterface({ input: process.stdin })
const send = frame => process.stdout.write(JSON.stringify(frame) + '\n')

if (process.argv[2] === 'acp') {
  for await (const line of lines) {
    const { id, method } = JSON.parse(line)
    if (id === undefined) continue
    let result = {}
    if (method === 'initialize') result = {
      protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.21' },
      agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } },
    }
    if (method === 'session/new') result = { sessionId: parent }
    if (method === 'session/resume') send({ jsonrpc: '2.0', method: 'session/update', params: {
      sessionId: parent, update: { sessionUpdate: 'usage_update', used: 110, size: 8192 },
    } })
    send({ jsonrpc: '2.0', id, result })
  }
} else {
  send({ event: 'init', conversation_id: parent })
  for await (const line of lines) {
    const { message } = JSON.parse(line)
    await mkdir(dirname(transcript), { recursive: true })
    const records = [
      { step_index: 0, type: 'USER_INPUT', content: 'Read the child fixture.' },
      { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', content: 'First child response.',
        input_tokens: 160, output_tokens: 15, cache_read_tokens: 5 },
      { step_index: 2, type: 'READ_FILE', content: { name: 'report.txt', text: 'The child read this file.' } },
      { step_index: 3, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', content: 'Final child response.',
        input_tokens: 84, output_tokens: 16 },
    ]
    await writeFile(transcript, records.map(row => JSON.stringify(row) + '\n').join(''))
    const step = body => send({ event: 'step_update', step_update: { conversation_id: parent, state: 'DONE', ...body } })
    step({ step_index: 0, step_type: 'subagent', state: 'ACTIVE', tool_name: 'invoke_subagent',
      subagent_info: { subagents: [{ type_name: 'reader' }] } })
    step({ step_index: 0, step_type: 'subagent', subagent_info: {
      subagents: [{ type_name: 'reader', role: 'Reader', conversation_id: child, log_uri: pathToFileURL(transcript).href }],
    } })
    const usage = { input_tokens: 93, output_tokens: 17, total_tokens: 110 }
    const response = 'Parent finished.'
    step({ step_index: 1, step_type: 'agent_response', usage, text_delta: response })
    send({ event: 'result', result: { status: 'SUCCESS', conversation_id: parent, response, num_turns: 1, usage } })
    if (!message?.content) break
  }
}
