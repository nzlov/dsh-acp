import { appendFile, copyFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const args = process.argv.slice(2)
if (args[0] === 'cli' && args[1] === 'debug') {
  await copyFile(join(args[3], 'trace.jsonl'), args[5])
} else {
  const sessionId = 'step-fixture'
  const send = data => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...data }) + '\n')
  const update = update => send({ method: 'session/update', params: { sessionId, update } })
  const thread = { thread_id: sessionId }
  const modes = {
    currentModeId: 'workspace-write',
    availableModes: ['workspace-write', 'read-only', 'agent', 'agent-full-access'].map(id => ({ id, name: id })),
  }
  let serial = 0
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line)
    if (id === undefined) continue
    let result = {}
    if (method === 'initialize') {
      result = { protocolVersion: 1, agentInfo: { name: '@agentclientprotocol/codex-acp', version: '2.12.0' },
        agentCapabilities: { sessionCapabilities: { resume: {} } } }
    } else if (method === 'session/new') {
      result = { sessionId, modes }
    } else if (method === 'session/prompt') {
      const text = params.prompt.at(-1).text
      if (process.env.ACP_STEP_LOG) await appendFile(process.env.ACP_STEP_LOG, JSON.stringify(params.prompt) + '\n')
      const hold = text === 'Wait for next request.'
      const single = text === 'Follow up.'
      const count = single ? 1 : hold ? 2 : 16
      const bundle = join(process.env.CODEX_ROLLOUT_TRACE_ROOT, 'trace-test-' + sessionId)
      const meta = { schema_version: 3, root_thread_id: sessionId, trace_id: 'test' }
      const turn = 'turn-' + ++serial
      const owner = { ...thread, codex_turn_id: turn }
      const state = { ...meta, schema_version: 4, inference_calls: {}, tool_calls: {}, conversation_items: {},
        codex_turns: { [turn]: { ...owner, execution: { status: hold ? 'running' : 'completed' } } } }
      const usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedReadTokens: 0 }
      let inputs = []
      for (let i = 0; i < count; i++) {
        const last = i === count - 1
        const running = last && hold
        const requestId = turn + '-request-' + i
        const input = last ? 53_277 : 52_480
        const output = last ? 317 : 260
        const tools = last ? [] : [requestId + '-tool']
        if (i === 0 && !last) tools.push(requestId + '-parallel')
        state.inference_calls[requestId] = {
          ...owner, inference_call_id: requestId, model: 'gpt-5.4', request_item_ids: inputs,
          execution: { started_seq: 3 * i + 1, status: running ? 'running' : 'completed' },
          tool_call_ids_started_by_response: tools,
          usage: running ? null : { input_tokens: input, cached_input_tokens: 50_000,
            output_tokens: output, reasoning_output_tokens: 0, cache_write_input_tokens: 0 },
        }
        usage.inputTokens += input
        usage.outputTokens += output
        usage.cachedReadTokens += 50_000
        usage.totalTokens += input + output
        inputs = []
        for (const toolId of tools) {
          const outputId = toolId + '-output'
          const callId = toolId + '-call'
          state.tool_calls[toolId] = {
            ...thread, tool_call_id: toolId, started_by_codex_turn_id: turn, model_visible_call_id: callId,
            kind: { type: 'exec_command' }, execution: { status: 'completed', ended_seq: 3 * i + 2 },
            model_visible_output_item_ids: [outputId],
          }
          state.conversation_items[outputId] = { ...owner, item_id: outputId, call_id: callId }
          if (text !== 'Missing evidence.') inputs.push(outputId)
          update({ sessionUpdate: 'tool_call', toolCallId: callId, title: 'printf example', kind: 'execute',
            status: 'in_progress', rawInput: { command: 'printf example' } })
          update({ sessionUpdate: 'tool_call_update', toolCallId: callId, status: 'completed', rawOutput: 'example' })
        }
      }
      await mkdir(bundle, { recursive: true })
      await writeFile(join(bundle, 'manifest.json'), JSON.stringify(meta))
      await writeFile(join(bundle, 'trace.jsonl'), JSON.stringify(state))
      update({ sessionUpdate: 'usage_update', used: hold ? 52_740 : 53_594, size: 475_000 })
      if (hold) continue
      if (text === 'Mismatched total.') {
        usage.totalTokens++
        usage.inputTokens++
      }
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Fixture reply.' } })
      result = { stopReason: 'end_turn', usage }
    }
    send({ id, result })
  }
}
