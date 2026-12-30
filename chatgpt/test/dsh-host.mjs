// Local integration check. No mutation of the running desktop profile.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { constants, copyFileSync, unlinkSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { hostLibraries } from './dsh-libraries.mjs'
const plugin = await import(process.env.DSH_GPT_TEST_ENTRY ? pathToFileURL(process.env.DSH_GPT_TEST_ENTRY) : '../index.js')

const offline = process.argv.includes('--offline')
const settingsFile = resolve('dsh-host-' + randomUUID() + '.local.json')
let offlineRuntime
if (offline) {
  process.env.DSH_GPT_LOCAL_FILE = settingsFile
  const mock = fileURLToPath(new URL('./mock-codex.mjs', import.meta.url))
  const open = plugin.Runtime.prototype.open
  // This script runs in its own Node process. Replace the launch function
  // before the first connection, including when testing an unpacked plugin.
  plugin.Runtime.prototype.open = function () {
    offlineRuntime = this
    this.launch = async () => ({ file: process.execPath, args: [mock], env: { ...process.env, MOCK_MODE: 'normal' } })
    return open.call(this)
  }
}
const libraries = await hostLibraries()
const { load, close } = libraries
const { Context } = await load('cordis')
const { TokenMeter } = await load('dsh-token-meter')
const { BasicCompactionEngine } = await load('dsh-compaction-basic')
const { LlmRuntime, BlockAssembler, createAssistantMessage, createToolResultMessage } = await load('dsh-llm')
const ctx = new Context()
const routes = new Map()
ctx.provide('connection', { fetch: { register(r) {
  assert.ok(!routes.has(r.path))
  routes.set(r.path, r)
  return async () => { routes.delete(r.path) }
} } })
// Only the DSH services and the summarizer run here. Supply a synthetic
// session and never open the user's actual history or register a live route.
ctx.provide('tokenMeter', {
  estimateMessage: TokenMeter.prototype.estimateMessage,
  measure: () => ({ totalTokens: 1000 }),
})
ctx.provide('sessions', {})
ctx.provide('sessionProjections', { register: async () => ({ stateOf: () => null }) })
const host = await ctx.plugin(LlmRuntime)
const provider = plugin.PROVIDER
const compaction = await ctx.plugin(BasicCompactionEngine, {
  auto: offline,
  ...(offline ? { modelPolicies: [{ provider, model: 'gpt-other', thresholdRatio: 0.9, headroomTokens: 4096, maxTokens: 65536 }] } : {}),
})
const llm = ctx.get('llm')
if (offline) copyFileSync(new URL('../../dsh-gpt-yulia.local.example.json', import.meta.url), settingsFile, constants.COPYFILE_EXCL)
try {
  for (let i = 0; i < 2; i++) {
    let installed = await ctx.plugin(plugin)
    try {
      const models = await llm.listModels(provider)
      assert.ok(models.length)
      const model = models[0].id
      const selected = await llm.prepareCall({ provider, model })
      assert.ok(routes.has('/api/dsh-gpt-yulia/status'))
      const network = routes.get('/api/dsh-gpt-yulia/network')
      const response = await network.fetch(new Request('http://localhost' + network.path, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'read' }),
      }))
      assert.equal((await response.json()).ok, true)
      assert.equal(selected.config.model, model)
      if (offline) {
        assert.equal(selected.context.contextWindow, i === 0 ? 128000 : 512000)
        assert.equal(selected.systemPromptUpdate, 'in-history')
        assert.ok(selected.retryPolicy.maxRetries > 0)
        const engine = ctx.get('compaction')
        const pressure = () => engine.compactPressure({ session: { seq: 0 } }, { config: { provider, model } },
          AbortSignal.timeout(3000), false)
        assert.equal(await pressure(), null)
        assert.equal(offlineRuntime.contextSettings().compaction.headroom, engine.config.headroomTokens)
        const post = (route, body) => route.fetch(new Request('http://localhost' + route.path, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
        }))
        if (i === 1) {
          const small = await post(network, { action: 'context', contextWindow: 64000 })
          const smallWindow = (await small.json()).contextSettings
          assert.equal(smallWindow.advertised, 64000)
          const { headroom, retain } = smallWindow.compaction
          assert.equal(headroom, engine.config.headroomTokens)
          if (engine.config.retainTail === false) assert.equal(retain, 0)
          if (headroom >= 64000) await assert.rejects(pressure(), /pressure budget/)
          else {
            assert.equal(await pressure(), null)
            await post(network, { action: 'context', contextWindow: headroom })
            await assert.rejects(pressure(), /pressure budget/)
            await post(network, { action: 'context', contextWindow: 64000 })
          }
          const other = smallWindow.byModel['gpt-other'].compaction
          if (engine.config.retainTail === false) {
            assert.equal(other.summaryRoom, 21846)
            await assert.rejects(engine.compactPressure({ session: { seq: 0 } },
              { config: { provider, model: 'gpt-other' } }, AbortSignal.timeout(3000), false), /minSummaryTokens/)
            console.log('PASS DSH same-model summary margin rejects the conflicting custom policy')
          }
          console.log('PASS real DSH pressure policy detected for custom 64K, default and 512K accepted')
          const send = async handle => {
            const assembler = new BlockAssembler()
            for await (const chunk of handle.stream({
              ...handle.config, sessionId: 'window-change', signal: AbortSignal.timeout(6000),
              messages: [{ role: 'user', content: [{ type: 'text', text: 'A'.repeat(270000) }] }], tools: [],
            })) assembler.push(chunk)
            return assembler.finish
          }
          assert.equal((await send(selected)).kind, 'stop')
          assert.equal(offlineRuntime.lastContext.advertised, 512000)
          const next = await llm.prepareCall({ provider, model })
          assert.equal(next.context.contextWindow, 64000)
          assert.equal((await send(next)).failure.code, 'CONTEXT_WINDOW_EXCEEDED')
          console.log('PASS prepared 512K request completes, next 64K request rejects the same oversized input')
        }
        const contextWindow = i === 0 ? 512000 : null
        const changed = await post(network, { action: 'context', contextWindow })
        const expected = contextWindow ?? 128000
        assert.equal((await changed.json()).contextSettings.advertised, expected)
        assert.equal((await llm.prepareCall({ provider, model })).context.contextWindow, expected)
        console.log('PASS DSH model context', selected.context.contextWindow, '->', expected)
        if (i === 0) {
          const status = routes.get('/api/dsh-gpt-yulia/status')
          assert.ok((await (await post(status, { force: true })).json()).windows.length)
          const rpc = offlineRuntime.rpc
          const request = rpc.request.bind(rpc)
          rpc.request = async (method, ...args) => {
            if (method === 'account/read') throw Error('401 unauthorized')
            return request(method, ...args)
          }
          for (const force of [true, false]) {
            const response = await post(status, { force })
            assert.equal(response.status, 502)
            const data = await response.json()
            assert.equal(data.code, 'INVALID_CREDENTIAL')
            assert.equal(data.windows, undefined)
          }
          const report = await (await post(network, { action: 'diagnose' })).json()
          assert.equal(report.report.layers[2].status, 'error')
          console.log('PASS rejected login removes cached quota from DSH status and fails the login diagnostic')
        }
      }
      console.log('DSH registered', models.length, 'models (load', i + 1, ')')
      if (i === 0) continue
      const prompt = offline ? 'tool' : 'Call check_dsh once. Reply with only its exact result.'
      const messages = [{ role: 'user', content: [{ type: 'text', text: prompt }] }]
      const tools = [{ name: 'check_dsh', description: 'Return test string', parameters: { type: 'object', properties: {} } }]
      async function turn(history = messages, definitions = tools, sessionId = 'isolated-dsh-test') {
        const assembler = new BlockAssembler()
        const prepared = await llm.prepareCall({ provider, model })
        for await (const chunk of prepared.stream({
          ...prepared.config, sessionId, messages: history, tools: definitions, signal: AbortSignal.timeout(90_000),
        })) assembler.push(chunk)
        assert.ok(!assembler.finish.failure, JSON.stringify(assembler.finish.failure))
        return assembler
      }
      if (offline) {
        const { SystemPrompt } = await load('dsh-system-prompt')
        const section = text => ({ kind: 'active', name: 'plugin-test', order: 1, text })
        const update = (old, text) => {
          const state = { sections: old ? [section(old)] : [], complete: false, needsRebuild: false }
          return SystemPrompt.prototype.systemUpdates.call({ admission: { stateOf: () => state } },
            { surface: { nodes: old ? [0, 1] : [] } }, [section(text)], false)[0].message
        }
        const request = [update(null, 'original'), { role: 'user', content: [{ type: 'text', text: 'q1' }] }]
        const a = await turn(request, tools, 'updated-system')
        const decoded = part => JSON.parse(part.blocks().find(b => b.type === 'text').text)
        request.push(createAssistantMessage({ source: { provider, model }, content: a.blocks() }),
          update('original', 'replacement'), { role: 'user', content: [{ type: 'text', text: 'q2' }] })
        const b = decoded(await turn(request, tools, 'updated-system'))
        assert.equal(b.threadId, decoded(a).threadId)
        assert.equal(b.instructions, 'original')
        assert.deepEqual(b.history.map(i => i.role), ['developer'])
        assert.match(b.history[0].content[0].text, /replacement/)
        assert.equal(b.input[0].text, 'q2')
        console.log('PASS DSH SystemPrompt replacement stays a separate developer instruction on the same thread')
      }
      const first = await turn()
      assert.equal(first.finish.kind, 'tool-calls')
      const content = first.blocks()
      const call = content.find(b => b.type === 'tool-call')
      assert.equal(call.name, 'check_dsh')
      messages.push(createAssistantMessage({ source: { provider, model }, content }), createToolResultMessage({
        callId: call.id, isError: false, content: [{ type: 'text', text: 'DSH_TEST_920' }],
      }))
      const last = await turn()
      assert.equal(last.finish.kind, 'stop')
      const reply = last.blocks().filter(b => b.type === 'text').map(b => b.text).join('').trim()
      assert.equal(offline ? JSON.parse(reply)[0].contentItems[0].text : reply, 'DSH_TEST_920')
      assert.ok(last.usage?.totalTokens > 0)
      assert.ok(last.replayState?.response?.codexWindow > 0)
      const agent = {
        session: { id: 'synthetic-summary', requestHeader: () => ({ config: { provider, model } }), toolHistory: () => undefined },
      }
      const input = { messages: [{ role: 'user', content: [{
        type: 'text', text: 'Keep project identifier STONE_617. We completed testing, deployment is pending.',
      }] }], tools }
      const result = await ctx.get('compaction').summarize(input, agent, AbortSignal.timeout(90_000))
      assert.equal(result.summary.length, 1)
      assert.match(result.summary[0].text, offline ? /Completed summary with no tools/ : /STONE_617/)
      assert.equal(result.rawOutput.length, 1)
      if (offline) {
        const { ptcCheck } = await import('./dsh-ptc.mjs')
        const history = [{ role: 'user', content: [{ type: 'text', text: 'tool' }] }]
        await ptcCheck(ctx, libraries, (definitions, system, call, text) => {
          if (call) history.push(createAssistantMessage({ source: { provider, model }, content: [call] }),
            createToolResultMessage({ callId: call.id, isError: false, content: [{ type: 'text', text }] }))
          return turn([system, ...history], definitions, 'ptc')
        })
        const pending = await turn(history.slice(0, 1), tools, 'reload-pending')
        assert.equal(pending.finish.kind, 'tool-calls')
        const blocks = pending.blocks()
        const id = blocks.find(b => b.type === 'tool-call').id
        await installed.dispose()
        assert.equal(routes.size, 0)
        installed = await ctx.plugin(plugin)
        const resumed = await turn([history[0], createAssistantMessage({ source: { provider, model }, content: blocks }),
          createToolResultMessage({ callId: id, isError: false, content: [{ type: 'text', text: 'AFTER_RELOAD_73' }] })],
          tools, 'reload-pending')
        assert.equal(resumed.finish.kind, 'stop')
        const replay = JSON.parse(resumed.blocks().find(b => b.type === 'text').text)
        assert.deepEqual(replay.input, [])
        assert.deepEqual(replay.history.map(x => x.role || x.type), ['user', 'function_call', 'function_call_output'])
        assert.equal(replay.history[1].call_id, id)
        assert.equal(replay.history[2].call_id, id)
        assert.equal(replay.history[2].output[0].text, 'AFTER_RELOAD_73')
        console.log('PASS DSH unload while waiting for a tool and cold replay of its result')
      }
    } finally {
      await installed.dispose()
      assert.equal(routes.size, 0)
      assert.equal(await llm.isModelInCatalog(provider, 'any'), false)
    }
  }
  console.log('PASS DSH routes, reload, tool call, assembly, reply, usage and BasicCompactionEngine summary',
    offline ? '(mock Codex)' : '(live Codex)')
} finally {
  if (offline) unlinkSync(settingsFile)
  await compaction.dispose()
  await host.dispose()
  close()
}
