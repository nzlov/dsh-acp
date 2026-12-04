import { copyFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const args = process.argv.slice(2)
if (args[0] === 'cli' && args[1] === 'debug') {
  await copyFile(join(args[3], 'trace.jsonl'), args[5])
} else {
  const parent = 'codex-parent'
  const child = 'codex-editor'
  const version = '2.12.0'
  const commands = [{ id: 'child-command', type: 'commandExecution', command: 'printf probe', aggregatedOutput: 'probe', exitCode: 0 }]
  const turnRecord = { id: 'child-turn', status: 'completed', items: [...commands, { id: 'reply', type: 'agentMessage', text: 'Child task done.' }] }
  const write = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
  let bridge
  const waitForNativeTool = process.env.ACP_TEST_LIVE_TRACE === '1'
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line)
    if (id === undefined) continue
    let result = {}
    if (args[0] === 'cli') {
      if (method === 'initialize') result = { userAgent: 'fixture' }
      else if (method === 'thread/read') {
        const isChild = params.threadId === child
        result = { thread: {
          id: params.threadId, parentThreadId: isChild ? parent : null,
          turns: isChild && params.includeTurns ? [turnRecord] : [],
        } }
      } else {
        write({ id, error: { code: -32601, message: 'unsupported' } })
        continue
      }
    } else if (method === 'initialize') {
      result = { protocolVersion: 1, agentInfo: { name: '@agentclientprotocol/codex-acp', version },
        agentCapabilities: { sessionCapabilities: { resume: {} } } }
    } else if (method === 'session/new') {
      bridge = params.mcpServers.find(server => server.name === 'dsh')
      result = { sessionId: parent }
    } else if (method === 'session/resume') {
      bridge = params.mcpServers.find(server => server.name === 'dsh')
    } else if (method === 'session/prompt') {
      const text = params.prompt.at(-1)?.text
      const correction = /^Correct usage to (\d+) input, (\d+) cached and (\d+) output\.$/.exec(text)?.slice(1).map(Number)
      const noTool = text === 'Abort Codex before a native tool.' || text === 'Bill Codex after abort.'
      const blockSecondStep = text === 'Abort Codex after the native tool.'
      const parentTurn = text === 'Bill Codex after abort.' ? 'resumed-turn' : 'parent-turn'
      const firstInference = parentTurn === 'resumed-turn' ? 'resumed' : 'parent'
      const meta = { schema_version: 3, root_thread_id: parent, trace_id: 'test' }
      const completed = { status: 'completed' }
      const tool = (id, thread, turn, type, extra = {}) => ({
        tool_call_id: id, thread_id: thread, started_by_codex_turn_id: turn, kind: { type }, ...extra,
      })
      const inference = (inference_call_id, thread_id, codex_turn_id, input_tokens, output_tokens, toolIds) => ({
        inference_call_id, thread_id, codex_turn_id, model: 'gpt-5.4', execution: { started_seq: 1, ...completed },
        tool_call_ids_started_by_response: toolIds,
        usage: { input_tokens, output_tokens, cached_input_tokens: 0, cache_write_input_tokens: 0, reasoning_output_tokens: 0 },
      })
      const trace = { ...meta,
        codex_turns: {
          [parentTurn]: { codex_turn_id: parentTurn, thread_id: parent, execution: completed },
          'child-turn': { codex_turn_id: 'child-turn', thread_id: child, execution: completed },
        },
        threads: {
          [parent]: { thread_id: parent, origin: { type: 'root' } },
          [child]: { thread_id: child, origin: { type: 'spawned', parent_thread_id: parent, spawn_edge_id: 'spawn-edge' } },
        },
        interaction_edges: { 'spawn-edge': { edge_id: 'spawn-edge', kind: 'spawn_agent',
          source: { type: 'tool_call', tool_call_id: 'spawn' }, target: { type: 'thread', thread_id: child } } },
        conversation_items: {},
        tool_calls: {
          spawn: tool('spawn', parent, parentTurn, 'spawn_agent'),
          'runtime-exec': tool('runtime-exec', child, 'child-turn', 'exec_command', { model_visible_call_id: 'child-command' }),
        },
        inference_calls: {
          [firstInference]: inference(firstInference, parent, parentTurn, correction ? 100 : 93, correction ? 0 : 17, ['spawn']),
          child: inference('child', child, 'child-turn', 43, 27, ['runtime-exec']),
        },
      }
      const bundle = join(process.env.CODEX_ROLLOUT_TRACE_ROOT, 'trace-test-' + parent)
      await mkdir(bundle, { recursive: true })
      await writeFile(join(bundle, 'manifest.json'), JSON.stringify(meta))
      const update = update => write({ method: 'session/update', params: { sessionId: parent, update } })
      const save = () => writeFile(join(bundle, 'trace.jsonl'), JSON.stringify(trace))
      if (text === 'Bill read, command and final reply.') {
        const steps = [
          ['read', 'mcp_dsh_read', { file_path: 'fixture.txt' }, 'read'],
          ['bash', 'mcp__dsh__bash', { command: 'printf fixture' }, 'execute'],
        ]
        trace.codex_turns[parentTurn].execution = { status: 'running' }
        trace.inference_calls = {}
        trace.tool_calls = {}
        const connection = new Client({ name: 'codex-trajectory-fixture', version: '1' })
        try {
          await connection.connect(new StdioClientTransport({ command: bridge.command, args: bridge.args }))
          for (const [i, [name, title, args, kind]] of steps.entries()) {
            const id = 'bridge-' + (i + 1)
            trace.tool_calls[id] = tool(id, parent, parentTurn, 'mcp_tool_call')
            const call = trace.inference_calls[id] = inference(id, parent, parentTurn, 10 * (i + 1), 2 * (i + 1), [id])
            call.execution.started_seq = i + 1
            await save()
            update({ sessionUpdate: 'tool_call', toolCallId: id, title: 'Run ' + title, kind, status: 'in_progress', rawInput: args })
            const result = await connection.callTool({ name, arguments: args })
            if (result.isError) throw new Error(JSON.stringify(result.content))
            update({ sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed', rawOutput: result.content })
          }
        } finally {
          await connection.close()
        }
        const finalStep = steps.length + 1
        trace.inference_calls.reply = inference('reply', parent, parentTurn, 10 * finalStep, 2 * finalStep, [])
        trace.inference_calls.reply.execution.started_seq = finalStep
        trace.codex_turns[parentTurn].execution = completed
        await save()
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Fixture reply.' } })
        const stepSum = finalStep * (finalStep + 1) / 2
        write({ id, result: { stopReason: 'end_turn', usage: {
          inputTokens: 10 * stepSum, outputTokens: 2 * stepSum, totalTokens: 12 * stepSum,
        } } })
        continue
      }
      if (waitForNativeTool) trace.codex_turns[parentTurn].execution = { status: 'running' }
      await save()
      if (waitForNativeTool) {
        update({ sessionUpdate: 'usage_update', used: 9_000, size: 160_000, cost: { amount: 12, currency: 'USD' } })
        if (text === 'Abort Codex before a native tool.') {
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'First request completed.' } })
          continue
        }
      }
      if (waitForNativeTool && !noTool) {
        const connection = new Client({ name: 'codex-usage-fixture', version: '1' })
        try {
          await connection.connect(new StdioClientTransport({ command: bridge.command, args: bridge.args }))
          const tool = await connection.callTool({ name: 'fixture_wait_billing', arguments: {} })
          if (tool.isError) throw new Error('Expected the native tool to succeed')
        } finally {
          await connection.close()
        }
        if (correction) {
          trace.tool_calls.unconfirmed = tool('unconfirmed', parent, parentTurn, 'exec_command')
          trace.inference_calls.followup = inference('followup', parent, parentTurn, 5, 1, ['unconfirmed'])
        } else {
          trace.inference_calls.followup = inference('followup', parent, parentTurn, 120, 40, [])
        }
        trace.inference_calls.followup.execution.started_seq = 2
        await save()
        if (blockSecondStep) {
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Second request completed.' } })
          continue
        }
      }
      trace.codex_turns[parentTurn].execution = completed
      if (waitForNativeTool) await save()
      if (!process.env.ACP_TEST_TRACE_ONLY) {
        update({ sessionUpdate: 'tool_call', toolCallId: 'spawn', title: 'Start subagent Editor', kind: 'other',
          status: 'completed', rawInput: { agentThreadId: child, agentPath: '/root/editor', activityKind: 'started' } })
      }
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Parent task done.' } })
      if (correction) {
        const [inputTokens, cachedReadTokens, outputTokens] = correction
        result = { stopReason: 'end_turn', usage: {
          inputTokens, cachedReadTokens, outputTokens, totalTokens: inputTokens + cachedReadTokens + outputTokens,
        } }
      } else {
        const usage = waitForNativeTool && !noTool
          ? { inputTokens: 213, outputTokens: 57, totalTokens: 270 }
          : { inputTokens: 93, outputTokens: 17, totalTokens: 110 }
        result = { stopReason: 'end_turn', usage }
      }
    }
    write({ id, result })
  }
}
