import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { appendFile, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { installDshSessions, loadAcp, useDshHost } from '../fixtures/dsh-host.mjs'

const hostLocation = process.env.DSH_ACP_TEST_HOST
const fixture = fileURLToPath(new URL('../fixtures/mock-acp.mjs', import.meta.url))
const cases = {
  before: ['codex', 'codex-model', 'Original input accepted before the adapter: ' + '原始请求'.repeat(900)],
  'before-send': ['codex', 'codex-model', 'Never truncate this unsent input: ' + '完整原文'.repeat(900)],
  between: ['codex', 'codex-model', 'Confirm this request before the next step.'],
  native: ['codex', 'codex-model', 'Finish this interrupted fixture: native.'],
  load: ['load-only', 'default', 'Finish this interrupted fixture: load.'],
  missing: ['agy', 'agy-model', 'Finish this interrupted fixture: missing.'],
  tool: ['codex', 'codex-model', 'Run the pending native tool across the restart.'],
  cancelled: ['codex', 'codex-model', 'Finish this interrupted fixture: cancelled.'],
  completed: ['codex', 'codex-model', 'Complete this fixture before shutdown.'],
}
const admittedNotice = 'Subagent result accepted into the interrupted turn: inspection is complete.'
const laterInput = 'This input remains in the inbox until recovery.'
const queuedPrompt = 'Keep the queued review pending until the operation is checked.'
const sessionId = name => 'restart-' + name
const text = value => ({ type: 'text', text: value })
const recoveryPrompts = log => log.filter(item => item.method === 'session/prompt'
  && item.promptText.some(part => part.startsWith('DSH 重启后自动继续')))

async function runHost(directory, mode, names, injectDshPrompt) {
  const stock = useDshHost(hostLocation)
  const { Context } = await stock('cordis')
  const { createUserMessage } = await stock('dsh-llm')
  const { defineTool } = await stock('dsh-tools')
  const ctx = new Context()
  const install = async (name, config = {}) => {
    const module = await stock(name)
    await ctx.plugin(module.default ?? module, config).await()
  }
  await installDshSessions(ctx, hostLocation, join(directory, 'sessions'))
  await install('dsh-system-prompt', { personaPrefix: 'Restart fixture instructions' })
  await install('dsh-llm')
  await install('dsh-tools')
  await install('dsh-tool-executor-native')
  await install('dsh-agent')
  await install('dsh-agent-loop')
  await install('dsh-storage')
  await install('dsh-storage-json', { root: join(directory, 'storage') })
  await install('dsh-storage-domain', { backend: 'json' })
  const opened = []
  ctx.provide('sessionController', {
    async resolveAgent(id) {
      opened.push(id)
      const agent = ctx.agents.get(id)
      return agent ? { agent } : await ctx.agents.resume({ resumeSessionId: id })
    },
  })
  await ctx.plugin({ inject: ['tools'], apply(scoped) {
    scoped.tools.register(defineTool({
      name: 'fixture_echo', description: 'Record an operation before the host restarts.',
      parameters: { value: { type: 'string', required: true } },
      output: { schema: { type: 'string' }, render: (_args, value) => [text(value)] },
      async execute({ value }) {
        await appendFile(join(directory, 'native-tool.log'), value + '\n')
        return new Promise(() => {})
      },
    }))
  } }).await()
  let stoppedBeforePrompt = false
  if (mode === 'seed' && names.some(name => ['before', 'before-send', 'between'].includes(name))) {
    const { AcpAdapter } = await loadAcp(hostLocation, 'session/adapter.js')
    const original = AcpAdapter.prototype.stream
    AcpAdapter.prototype.stream = async function* (request) {
      if (request.sessionId === sessionId('before-send')) {
        const recovery = this.restartRecovery
        const persist = recovery.delivery
        recovery.delivery = async (id, turn, inputs, status) => {
          await persist(id, turn, inputs, status)
          if (status === 'unknown') {
            ctx.agents.get(id).cancel({ kind: 'disposed' }, { keepInbox: true })
          } else if (status === 'pending') {
            stoppedBeforePrompt = true
          }
        }
      }
      const target = request.sessionId === sessionId('before') ? cases.before[2]
        : request.sessionId === sessionId('between') ? admittedNotice : undefined
      if (target && request.messages.some(message => message.content.some(block => block.type === 'text' && block.text === target))) {
        await ctx.sessions.flush(ctx.agents.get(request.sessionId).session)
        stoppedBeforePrompt = true
        await new Promise(() => {})
      }
      yield* original.call(this, request)
    }
    let steered = false
    ctx.on('agent/turn-stopping', ({ agent }) => {
      if (agent.id !== sessionId('between') || steered) return
      steered = true
      agent.steer(createUserMessage({ source: {
        kind: 'subagent-settled', form: 'notice', summary: admittedNotice, stopReason: 'completed', senderSessionId: 'fixture-child',
      }, content: [text(admittedNotice)] }))
    })
  }
  const plugin = await loadAcp(hostLocation)
  await ctx.plugin(plugin, { injectDshPrompt, agents: [...new Set(names.map(name => cases[name][0]))].map(id => ({
    id, command: process.execPath, args: [fixture, id, directory, 'restart-fixture'], cwd: directory,
  })) }).await()
  if (mode === 'seed') {
    for (const name of names) {
      const [backend, model, prompt] = cases[name]
      const selection = { provider: 'acp-' + backend, model }
      const { agent } = await ctx.agents.create({ sessionId: sessionId(name), meta: { cwd: directory }, agentOptions: selection })
      agent.model.select(selection)
      agent.followup(createUserMessage({ source: { kind: 'user' }, content: [text(prompt)] }))
    }
  }
  process.on('message', async ({ id, command }) => {
    try {
      let data
      if (command === 'cancel') {
        const agent = ctx.agents.get(sessionId('cancelled'))
        agent.cancel({ kind: 'user' })
        await agent.whenIdle()
        await ctx.sessions.flush(agent.session)
      } else if (command === 'queue') {
        const agent = ctx.agents.get(sessionId('tool'))
        agent.followup(createUserMessage({ source: { kind: 'user' }, content: [text(queuedPrompt)] }))
      } else if (command === 'queue-between') {
        const agent = ctx.agents.get(sessionId('between'))
        agent.followup(createUserMessage({ source: { kind: 'user' }, content: [text(laterInput)] }))
        await ctx.sessions.flush(agent.session)
      } else if (command === 'state') {
        data = { opened, stoppedBeforePrompt, sessions: names.flatMap(name => {
          const agent = ctx.agents.get(sessionId(name))
          if (!agent) return []
          const events = agent.session.snapshotEvents()
          return [{ name, status: agent.status, reasons: events.flatMap(event => event.type === 'turn/end' ? [event.data.reason] : []),
            accepted: events.flatMap(event => event.type === 'user/message' ? event.data.content.map(block => block.text) : []),
            recoveries: events.flatMap(event => event.type === 'user/message' && event.data.source.kind === 'acp-recovery' ? [event.data.id] : []),
            tools: events.flatMap(event => event.type === 'tool/result' ? [event.data.error?.name] : []) }]
        }) }
      } else if (command === 'flush') {
        for (const name of names) {
          const agent = ctx.agents.get(sessionId(name))
          if (agent) await ctx.sessions.flush(agent.session)
        }
      } else if (command === 'stop') {
        for (const name of names) {
          const agent = ctx.agents.get(sessionId(name))
          if (!agent || agent.status === 'idle') continue
          agent.cancel({ kind: 'disposed' }, { keepInbox: true })
          await agent.whenIdle()
          await ctx.sessions.flush(agent.session)
        }
        await ctx.fiber.dispose()
      }
      process.send({ id, data }, () => { if (command === 'stop') process.disconnect() })
    } catch (error) {
      process.send({ id, error: String(error.stack ?? error) })
    }
  })
  process.send({ ready: true })
}

async function startHost(t, directory, mode, names, { injectDshPrompt = true } = {}) {
  const child = fork(fileURLToPath(import.meta.url), ['--host', directory, mode, String(injectDshPrompt), ...names], {
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'], execArgv: [],
  })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  const exit = once(child, 'exit')
  const cleanup = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await exit
  }
  t.after(cleanup)
  const stopped = exit.then(([code, signal]) => { throw new Error('Test host stopped (' + (signal ?? code) + '): ' + stderr) })
  const [ready] = await Promise.race([once(child, 'message'), stopped])
  assert.equal(ready.ready, true)
  let id = 0
  return {
    cleanup,
    async call(command) {
      if (!child.connected) return stopped
      const key = ++id
      const response = Promise.withResolvers()
      const listener = packet => {
        if (packet.id === key) response.resolve(packet)
      }
      child.on('message', listener)
      try {
        child.send({ id: key, command })
        const packet = await Promise.race([response.promise, stopped])
        if (packet.error) throw new Error(packet.error)
        return packet.data
      } finally {
        child.off('message', listener)
      }
    },
    async kill() {
      child.kill('SIGKILL')
      assert.deepEqual(await exit, [null, 'SIGKILL'])
    },
    async exited() {
      assert.deepEqual(await exit, [0, null], stderr)
    },
  }
}

async function requests(directory) {
  try {
    return (await readFile(join(directory, 'requests.jsonl'), 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse)
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
}

async function until(check, describe = () => '') {
  for (let attempt = 0; attempt < 400; attempt++) {
    const result = await check()
    if (result) return result
    await delay(25)
  }
  assert.fail('Fixture did not reach the expected state. ' + await describe())
}

const options = { skip: !hostLocation && 'Set DSH_ACP_TEST_HOST to the installed DSH package.json', timeout: 45_000 }

if (process.argv[2] === '--host') {
  const [directory, mode, injectDshPrompt, ...names] = process.argv.slice(3)
  await runHost(directory, mode, names, injectDshPrompt === 'true')
} else {
  test('recovers killed ACP turns in the original DSH sessions and skips completed and manually stopped turns', options, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-acp-restart-'))
    let first, restarted
    try {
      const names = ['native', 'load', 'missing', 'tool', 'cancelled', 'completed']
      first = await startHost(t, directory, 'seed', names)
      const initial = await until(async () => {
        const log = await requests(directory)
        return log.filter(item => item.method === 'session/prompt').length === names.length && log
      })
      await until(() => readFile(join(directory, 'native-tool.log'), 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error
      }))
      await first.call('cancel')
      await first.call('queue')
      await until(async () => (await first.call('state')).sessions.some(row => row.name === 'completed' && row.reasons.at(-1)?.kind === 'completed'))
      await first.call('flush')
      await first.kill()

      const prior = name => initial.find(item => item.promptText?.at(-1) === cases[name][2])
      const missing = prior('missing').sessionId
      assert.match(missing, /^[a-f0-9-]{36}$/u)
      await unlink(join(directory, missing))
      restarted = await startHost(t, directory, 'resume', names)
      const state = await until(async () => {
        const current = await restarted.call('state')
        return current.sessions.length === 4 && current.sessions.every(row => row.reasons.at(-1)?.kind === 'completed') && current
      }, async () => JSON.stringify({ state: await restarted.call('state'), prompts: recoveryPrompts(await requests(directory)) }))
      assert.deepEqual(state.opened.toSorted(), ['load', 'missing', 'native', 'tool'].map(sessionId))
      for (const row of state.sessions) {
        assert.equal(row.reasons[0].kind, 'interrupted')
        assert.equal(row.recoveries.length, 1)
      }
      assert.deepEqual(state.sessions.find(row => row.name === 'tool').tools, ['ToolOutcomeUnknownError'])
      assert.equal(await readFile(join(directory, 'native-tool.log'), 'utf8'), 'started before restart\n')
      const log = await requests(directory)
      const recovered = recoveryPrompts(log)
      assert.equal(recovered.length, 4)
      for (const [name, method] of [['native', 'session/resume'], ['load', 'session/load'], ['tool', 'session/resume']]) {
        const old = prior(name)
        const resumed = recovered.find(item => item.sessionId === old.sessionId)
        assert.ok(log.some(item => item.method === method && item.sessionId === old.sessionId))
        assert.ok(resumed.promptText.some(part => part.includes(cases[name][2])))
        assert.ok(!resumed.promptText.includes(cases[name][2]))
      }
      const restoredTool = recovered.find(item => item.sessionId === prior('tool').sessionId)
      assert.equal(restoredTool.promptText.filter(part => part === queuedPrompt).length, 1)
      const rebuilt = recovered.find(item => item.backend === 'agy')
      assert.notEqual(rebuilt.sessionId, missing)
      assert.match(rebuilt.promptText[0], /^DSH 会话交接/mu)
      assert.ok(rebuilt.promptText[0].includes(cases.missing[2]))
      await restarted.call('stop')
      await restarted.exited()
    } finally {
      for (const host of [first, restarted]) await host?.cleanup()
      await rm(directory, { recursive: true, force: true })
    }
  })

  test('keeps the wake, evidence and handoff after DSH restarts with the system prompt disabled', options, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-acp-restart-no-injection-'))
    let first, restarted
    try {
      const names = ['native', 'load', 'missing']
      const promptOptions = { injectDshPrompt: false }
      first = await startHost(t, directory, 'seed', names, promptOptions)
      const initial = await until(async () => {
        const prompts = (await requests(directory)).filter(item => item.method === 'session/prompt')
        return prompts.length === names.length && prompts
      }, async () => JSON.stringify(await first.call('state')))
      const prior = name => initial.find(item => item.backend === cases[name][0])
      for (const name of names) assert.deepEqual(prior(name).promptText, [cases[name][2]])
      await first.call('flush')
      await first.kill()

      const missing = prior('missing').sessionId
      assert.match(missing, /^[a-f0-9-]{36}$/u)
      await unlink(join(directory, missing))
      restarted = await startHost(t, directory, 'resume', names, promptOptions)
      const state = await until(async () => {
        const current = await restarted.call('state')
        return current.sessions.length === names.length
          && current.sessions.every(row => row.status === 'idle' && row.recoveries.length === 1) && current
      }, async () => JSON.stringify(await restarted.call('state')))
      const log = await requests(directory)
      const recovered = recoveryPrompts(log)
      for (const row of state.sessions) {
        assert.equal(row.reasons.at(-1)?.kind, 'completed', JSON.stringify(row.reasons))
        const prompt = recovered.find(item => item.backend === cases[row.name][0])
        const wake = row.accepted.find(part => part.startsWith('DSH 重启后自动继续'))
        assert.ok(wake)
        const [context, ...input] = prompt.promptText
        assert.deepEqual(input, [wake])
        assert.match(context, /投递结果未知/u)
        assert.ok(context.includes(cases[row.name][2]))
        assert.doesNotMatch(context, /Restart fixture instructions/u)
        if (row.name === 'missing') assert.match(context, /^DSH 会话交接/u)
        else assert.doesNotMatch(context, /DSH 会话交接/u)
      }
      assert.equal(recovered.length, names.length)
      for (const [name, method] of [['native', 'session/resume'], ['load', 'session/load']]) {
        const id = prior(name).sessionId
        assert.ok(log.some(item => item.method === method && item.sessionId === id))
        assert.ok(recovered.some(item => item.sessionId === id))
      }
      assert.notEqual(recovered.find(item => item.backend === cases.missing[0]).sessionId, missing)
      await restarted.call('stop')
      await restarted.exited()
    } finally {
      for (const host of [first, restarted]) await host?.cleanup()
      await rm(directory, { recursive: true, force: true })
    }
  })

  for (const name of ['before', 'before-send', 'between']) {
    test('recovers persisted input at an ACP dispatch boundary: ' + name, options, async t => {
      const directory = await mkdtemp(join(tmpdir(), 'dsh-acp-admitted-restart-'))
      const hosts = []
      try {
        const first = await startHost(t, directory, 'seed', [name])
        hosts.push(first)
        const initial = await until(async () => {
          const state = await first.call('state')
          return state.stoppedBeforePrompt && (name !== 'before-send' || state.sessions[0]?.status === 'idle') && state
        })
        const target = name === 'between' ? admittedNotice : cases[name][2]
        assert.ok(initial.sessions[0].accepted.includes(target))
        if (name === 'between') await first.call('queue-between')
        const seeded = await first.call('state')
        assert.ok(!seeded.sessions[0].accepted.includes(laterInput))
        const prior = (await requests(directory)).filter(item => item.method === 'session/prompt')
        assert.equal(prior.length, name === 'between' ? 1 : 0)
        await first.call('flush')
        await first.kill()

        const second = await startHost(t, directory, 'resume', [name])
        hosts.push(second)
        const restored = await until(async () => {
          const state = await second.call('state')
          const row = state.sessions[0]
          return row?.status === 'idle' && row.reasons.at(-1)?.kind === 'completed' && state
        }, async () => JSON.stringify(await second.call('state')))
        assert.deepEqual(restored.opened, [sessionId(name)])
        assert.deepEqual(restored.sessions[0].reasons.map(reason => reason.kind),
          [name === 'before-send' ? 'aborted' : 'interrupted', 'completed'])
        const log = await requests(directory)
        const prompts = log.filter(item => item.method === 'session/prompt')
        const delivered = prompts.flatMap(item => item.promptText)
        assert.equal(delivered.filter(part => part === target).length, 1)
        if (name === 'before-send') {
          assert.ok(log.some(item => item.method === 'session/resume' && item.sessionId === prompts[0].sessionId))
        }
        if (name === 'between') {
          assert.equal(delivered.filter(part => part === laterInput).length, 1)
          assert.equal(delivered.filter(part => part.includes(cases.between[2])).length, 1)
          assert.ok(log.some(item => item.method === 'session/resume' && item.sessionId === prior[0].sessionId))
        }
        await second.call('stop')
        await second.exited()
      } finally {
        for (const host of hosts) await host.cleanup()
        await rm(directory, { recursive: true, force: true })
      }
    })
  }

  async function checkRepeatedRestart(t, injectDshPrompt) {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-acp-repeat-restart-'))
    const hosts = []
    try {
      const names = ['native']
      const promptOptions = { injectDshPrompt }
      const first = await startHost(t, directory, 'seed', names, promptOptions)
      hosts.push(first)
      const old = await until(async () => (await requests(directory)).find(item => item.method === 'session/prompt'))
      await first.call('stop')
      await first.exited()
      const hold = join(directory, 'hold-recovery')
      await writeFile(hold, 'hold')
      const second = await startHost(t, directory, 'resume', names, promptOptions)
      hosts.push(second)
      await until(async () => recoveryPrompts(await requests(directory)).length === 1)
      await second.kill()
      await unlink(hold)
      const third = await startHost(t, directory, 'resume', names, promptOptions)
      hosts.push(third)
      const recovered = await until(async () => {
        const row = (await third.call('state')).sessions[0]
        return row?.reasons.at(-1)?.kind === 'completed' && row
      })
      assert.deepEqual(recovered.reasons.map(reason => reason.kind), ['aborted', 'interrupted', 'completed'])
      assert.equal(recovered.reasons[0].reason.kind, 'disposed')
      assert.equal(new Set(recovered.recoveries).size, 2)
      const log = await requests(directory)
      assert.equal(log.filter(item => item.promptText?.includes(cases.native[2])).length, 1)
      const prompts = recoveryPrompts(log)
      assert.deepEqual(prompts.map(item => item.sessionId), [old.sessionId, old.sessionId])
      if (!injectDshPrompt) {
        const wakes = recovered.accepted.filter(part => part.startsWith('DSH 重启后自动继续'))
        assert.deepEqual(prompts.map(item => item.promptText.at(-1)), wakes)
        for (const prompt of prompts) {
          assert.equal(prompt.promptText.length, 2)
          assert.match(prompt.promptText[0], /投递结果未知/u)
          assert.ok(prompt.promptText[0].includes(cases.native[2]))
          assert.doesNotMatch(prompt.promptText[0], /Restart fixture instructions/u)
        }
      }
      await third.call('stop')
      await third.exited()
      const fourth = await startHost(t, directory, 'resume', names, promptOptions)
      hosts.push(fourth)
      assert.deepEqual((await fourth.call('state')).opened, [])
      await fourth.call('stop')
      await fourth.exited()
      assert.equal(recoveryPrompts(await requests(directory)).length, 2)
    } finally {
      for (const host of hosts) await host.cleanup()
      await rm(directory, { recursive: true, force: true })
    }
  }

  test('continues after graceful shutdown and a second crash, then leaves the finished session closed on boot', options,
    t => checkRepeatedRestart(t, true))
  test('preserves restart evidence across two wakes with the DSH system prompt disabled', options,
    t => checkRepeatedRestart(t, false))
}
