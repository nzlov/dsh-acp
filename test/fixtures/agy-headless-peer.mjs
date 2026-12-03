export async function peer() {
  const { default: assert } = await import('node:assert/strict')
  assert.equal(process.env.DSH_ACP_TEST_SECRET, undefined)
  const { appendFileSync } = await import('node:fs')
  const { watch } = await import('node:fs/promises')
  const { dirname } = await import('node:path')
  const { createInterface } = await import('node:readline')
  const lines = createInterface({ input: process.stdin })
  const send = frame => process.stdout.write(JSON.stringify(frame) + '\n')
  const record = (kind, sessionId, text) =>
    appendFileSync(process.env.AGY_TEST_TRACE, JSON.stringify({ kind, sessionId, text }) + '\n')
  let sessionId = 'same-conversation'
  if (process.argv[2] === 'acp') {
    for await (const line of lines) {
      const { id, method, params } = JSON.parse(line)
      let result = {}
      if (method === 'initialize') result = {
        protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.21' },
        agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } },
      }
      if (method === 'session/new') result = { sessionId }
      if (method === 'session/close') record('close', params.sessionId)
      if (method === 'session/resume') {
        record('resume', params.sessionId)
        send({ jsonrpc: '2.0', method: 'session/update', params: {
          sessionId, update: { sessionUpdate: 'usage_update', used: 104, size: 1000 },
        } })
      }
      if (method === 'session/prompt') {
        record('acp', params.sessionId, params.prompt[0].text)
        result = { stopReason: 'end_turn' }
      }
      send({ jsonrpc: '2.0', id, result })
    }
    return
  }
  const arg = process.argv.indexOf('--conversation')
  sessionId = process.env.AGY_TEST_MISMATCH === 'true' ? 'wrong-conversation' : process.argv[arg + 1]
  send({ event: 'init', conversation_id: sessionId })
  const usage = input_tokens => ({ input_tokens, output_tokens: 1, total_tokens: input_tokens + 1 })
  for await (const line of lines) {
    const { message } = JSON.parse(line)
    const abort = message.content.includes('Abort AGY after two requests.')
    const conflict = message.content.includes('Withdraw AGY request usage.')
    const changes = conflict && watch(dirname(process.env.AGY_TEST_TRACE))
    const changed = changes && changes.next()
    record('headless', sessionId, message.content)
    const step = body => send({ event: 'step_update', step_update: { conversation_id: sessionId, state: 'DONE', ...body } })
    step({ step_index: 1, step_type: 'agent_response', usage: usage(10) })
    if (changes) {
      for (let next = await changed; !next.done; next = await changes.next()) {
        if (next.value.filename === 'withdraw-agy-usage') break
      }
      await changes.return()
      step({ step_index: 1, step_type: 'agent_response', usage: usage(11) })
      continue
    }
    step({ step_index: 2, step_type: 'tool', tool_name: 'read_file', tool_info: { output: 'fixture' } })
    step({ step_index: 3, step_type: 'agent_response', usage: usage(20), ...(!abort && { text_delta: 'reply' }) })
    if (abort) continue
    const cancelled = process.env.AGY_TEST_CANCELLED === 'true'
    if (cancelled) step({ step_index: 4, step_type: 'agent_response', state: 'ACTIVE' })
    send({ event: 'result', result: {
      status: cancelled ? 'CANCELLED' : 'SUCCESS', conversation_id: sessionId, response: 'reply', num_turns: 1,
      usage: { input_tokens: 30, output_tokens: 2, total_tokens: 32 },
    } })
  }
}
