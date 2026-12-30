import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, Runtime, createAdapter, PROVIDER, readQuota } from '../index.js'
import { toolCatalog, toolResult, turnInput } from '../history.js'
import { describe } from '../rpc.js'
import { codexCommand, settings } from '../deployment.js'
import { contextLimits } from '../context.js'
import { networkControl } from '../network.js'

const model = 'gpt-test'
const project = (messages, ...args) => turnInput(messages, new Map(), ...args)
const userInput = async (...args) => (await project(...args)).input
const user = (text, ...blocks) => ({ role: 'user', content: [{ type: 'text', text }, ...blocks] })
const tool = { name: 'a.b', description: 'mock', parameters: { type: 'object', properties: { i: { type: 'integer' } } } }
function setup(t, mode = 'normal', timeout = 2000) {
  const ctx = { get: () => ({
    readImage: async () => ({ bytes: Buffer.from('png'), mediaType: 'image/png' }),
    fileHostPath: ref => 'D:/文 件/' + ref.name,
  }) }
  const runtime = new Runtime(ctx, { proxy: { mode: 'inherit' }, timeout }, async () => ({
    file: process.execPath, args: [fileURLToPath(new URL('./mock-codex.mjs', import.meta.url))], env: { ...process.env, MOCK_MODE: mode },
  }))
  t.after(() => runtime.close())
  const adapter = createAdapter(runtime)
  async function run(messages, options = {}) {
    const chunks = []
    for await (const c of adapter.stream({ provider: PROVIDER, model, messages, sessionId: 'a', ...options })) chunks.push(c)
    const blocks = chunks.filter(c => c.type === 'block-end').map(c => c.block)
    assert.equal(chunks.filter(c => c.type === 'finish').length, 1)
    return {
      chunks, blocks, reason: chunks.at(-1).reason,
      text: chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''),
      assistant: { role: 'assistant', content: blocks },
    }
  }
  return { adapter, runtime, run }
}

test('picker filters the fallback cache while settings and prepared calls retain hidden models', async t => {
  const { adapter, runtime } = setup(t)
  const dir = mkdtempSync(join(tmpdir(), 'gpt-picker-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  runtime.config.file = join(dir, 'settings.json')
  const before = await runtime.status(true)
  const hidden = runtime.visibility.update({ action: 'set', provider: PROVIDER, id: model, visible: false })
  assert.ok(hidden.ok)
  assert.deepEqual(settings({ DSH_GPT_LOCAL_FILE: runtime.config.file }).visibleModels, { [PROVIDER]: ['gpt-other'] })
  const after = await runtime.status(false)
  assert.deepEqual(after.modelDetails, before.modelDetails)
  assert.deepEqual(after.modelVisibility.selected, { [PROVIDER]: ['gpt-other'] })
  assert.equal((await adapter.prepareCall(PROVIDER, model)).model.id, model)
  let attempts = 0
  runtime.models = async () => { attempts++; throw Error('upstream unavailable') }
  assert.deepEqual((await adapter.listModels()).map(entry => entry.id), ['gpt-other'])
  runtime.visibility.update({ action: 'none' })
  assert.deepEqual(await adapter.listModels(), [])
  assert.equal(attempts, 1)
})

test('Pro plans accept a single weekly window in either slot and never mix limits from other snapshots', async t => {
  const { runtime } = setup(t, 'weekly')
  const weekly = await runtime.status(true)
  assert.equal(weekly.planType, 'prolite')
  assert.deepEqual(weekly.windows, [{ remaining: 67, minutes: 10080, resetsAt: 1234 }])
  assert.doesNotMatch(JSON.stringify(weekly), /secret|private@/)
  const second = await setup(t, 'pro').runtime.status(true)
  assert.equal(second.planType, 'pro')
  assert.equal(second.windows.length, 1)
  assert.equal(second.windows[0].minutes, 10080)
  assert.equal(second.windows[0].remaining, 0)
})

test('catalog paging, effort, quota privacy, streaming, disjoint usage and context updates', async t => {
  const { runtime, adapter, run } = setup(t)
  assert.deepEqual((await adapter.listModels(PROVIDER)).map(m => m.id), [model, 'gpt-other'])
  const prepared = await adapter.prepareCall(PROVIDER, model)
  assert.equal(prepared.model.reasoning.defaultEffort, 'low')
  const status = await runtime.status(true)
  assert.equal(status.planType, 'plus')
  assert.deepEqual(status.windows.map(w => w.remaining), [79, 0])
  assert.doesNotMatch(JSON.stringify(status), /secret|private@/)
  const res = await run([{ ...user('host'), role: 'system' }, user('hello')], { system: 'one-shot', reasoningEffort: 'high' })
  assert.equal(res.reason.kind, 'stop')
  assert.equal(JSON.parse(res.text).instructions, 'one-shot\n\nhost')
  assert.equal(JSON.parse(res.text).effort, 'high')
  assert.equal(res.blocks[0].type, 'reasoning')
  assert.equal(res.blocks[1].text, res.text)
  assert.deepEqual(res.chunks.at(-2).usage, {
    inputTokens: 30, cacheReadTokens: 60, cacheWriteTokens: 10, outputTokens: 20, reasoningTokens: 12, totalTokens: 120,
  })
  assert.equal((await adapter.resolveModel(PROVIDER, model)).context.contextWindow, 500000)
  assert.equal(res.chunks.at(-1).replayState.response.codexWindow, 500000)
  assert.equal(JSON.parse((await run([user('fallback')])).text).input[0].text, 'fallback')
})

test('parallel model calls are parked and matched by DSH call ID, including failed and image results', async t => {
  const { run } = setup(t)
  const messages = [user('parallel')]
  const options = { tools: [tool] }
  const first = await run(messages, options)
  assert.equal(first.reason.kind, 'tool-calls')
  assert.deepEqual(first.blocks.map(b => b.name), ['a.b', 'a.b'])
  assert.equal(first.blocks[1].arguments, '{"i":1}')
  messages.push(first.assistant)
  for (const call of first.blocks.toReversed()) messages.push({
    role: 'tool', source: { callId: call.id }, isError: call === first.blocks[0],
    content: [{ type: 'text', text: call.arguments }, { type: 'image', attachment: {} }],
  })
  const result = await run(messages, options)
  assert.equal(result.reason.kind, 'stop')
  const answers = JSON.parse(result.text)
  assert.equal(answers[0].contentItems[1].imageUrl, 'data:image/png;base64,cG5n')
  assert.deepEqual(answers.map(a => a.success), [true, false])
})

test('strict history reuse, changed history replay, tool suspension and compaction isolation', async t => {
  const { run } = setup(t)
  const messages = [user('start')]
  const first = await run(messages)
  messages.push(first.assistant, user('next'))
  const next = JSON.parse((await run(messages)).text)
  assert.equal(next.threadId, 't1')
  assert.equal(next.input[0].text, 'next')
  messages[0] = user('changed')
  const edited = JSON.parse((await run(messages)).text)
  assert.equal(edited.threadId, 't2')
  assert.equal(edited.history[0].content[0].text, 'changed')
  assert.equal(edited.input[0].text, 'next')
  const options = { tools: [tool] }
  await run([user('tool')], options)
  const compact = await run([user('summary')], { ...options, purpose: 'compaction' })
  assert.match(compact.text, /Completed summary with no tools/)
  const fresh = JSON.parse((await run([user('<compacted-summary>done</compacted-summary>'), user('go')], options)).text)
  assert.match(fresh.history[0].content[0].text, /compacted-summary/)
  assert.equal(fresh.input[0].text, 'go')
  assert.equal(fresh.threadId, 't5')
})

test('compaction never emits partial, commentary, empty or error text, including wrapped errors', async t => {
  const { run } = setup(t)
  for (const probe of ['rate', 'unavailable', 'partial', 'placeholder', 'blank', 'progress', 'embedded']) {
    const res = await run([user('checkpoint:' + probe)], { purpose: 'compaction' })
    assert.equal(res.reason.kind, 'error', probe)
    assert.equal(res.text, '', probe)
    assert.deepEqual(res.blocks, [], probe)
  }
  const valid = await run([user('checkpoint:valid')], { purpose: 'compaction' })
  assert.equal(valid.reason.kind, 'stop')
  assert.match(valid.text, /定位 HTTP 429/)
  assert.equal(valid.blocks.length, 1)
})

test('attachments, session and purpose isolation, simultaneous generation and same-session guard', async t => {
  const { run } = setup(t)
  const pending = run([user('delayed')])
  const [other, same] = await Promise.all([
    run([user('image', { type: 'image', attachment: {} }, { type: 'file', attachment: { name: 'x.zip' } })], { sessionId: 'b' }),
    run([user('reject')]),
  ])
  const input = JSON.parse(other.text).input
  assert.equal(input[0].text, 'image')
  assert.equal(input[1].url, 'data:image/png;base64,cG5n')
  assert.match(input[2].text, /文 件\/x.zip/)
  assert.equal(same.reason.failure.code, 'INVALID_REQUEST')
  assert.doesNotMatch((await pending).text, /x.zip/)
})

test('stream abort, idle timeout, process exit, recovery, quota, empty auxiliary result', async t => {
  const { adapter, run } = setup(t, 'normal', 200)
  await adapter.listModels()
  assert.equal((await run([user('hang')], { signal: AbortSignal.timeout(50) })).reason.kind, 'aborted')
  assert.equal((await run([user('hang')])).reason.failure.code, 'TIMEOUT')
  assert.equal((await run([user('disconnect')])).reason.failure.code, 'TRANSPORT')
  assert.equal((await run([user('back')])).reason.kind, 'stop')
  assert.equal((await run([user('quota')])).reason.failure.code, 'RATE_LIMIT')
  assert.equal((await run([user('empty')], { purpose: 'compaction' })).reason.kind, 'error')
})

test('reject API key accounts and Codex versions without tool isolation', async t => {
  assert.equal((await setup(t, 'key').run([user('stop')])).reason.failure.code, 'INVALID_CREDENTIAL')
  assert.equal((await setup(t, 'old').run([user('stop')])).reason.failure.code, 'INVALID_REQUEST')
})

test('catalog cancellation and unload settle pending requests', async t => {
  const { adapter, runtime } = setup(t, 'slow')
  await assert.rejects(adapter.resolveModel(PROVIDER, model, AbortSignal.timeout(20)), { code: 'ABORTED' })
  await runtime.close()
  assert.equal(runtime.rpc.closed, true)
})

test('tool aliases are unique, diagnostics redact credentials', () => {
  const { names } = toolCatalog([{ ...tool, name: 'dsh_0_a_b' }, tool])
  assert.equal(names.size, 2)
  assert.doesNotMatch(describe(Error('https://user:password@host Bearer test3')).message, /password|test3/)
})

test('Windows launch preserves Unicode and spaces and ignores ACP settings', async () => {
  const binary = 'D:/应用 程序/Codex/codex.exe'
  const cfg = settings({
    DSH_GPT_LOCAL_FILE: fileURLToPath(new URL('../../dsh-gpt-yulia.local.example.json', import.meta.url)),
    DSH_GPT_CODEX_BIN: binary, DSH_AGY_ACP_COMMAND: 'unused', DSH_AGY_LOCAL_FILE: 'unrelated.json',
  })
  assert.equal(cfg.proxy.mode, 'inherit')
  assert.deepEqual(await codexCommand(cfg.binary), { file: binary, args: ['app-server'] })
})

test('reloading during generation closes the active thread and rejects subsequent calls', async t => {
  const { run, runtime } = setup(t)
  const work = run([user('hang')])
  for (let n = 0; n < 100 && !runtime.threads.size; n++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(runtime.threads.size, 1)
  await runtime.close()
  assert.equal((await work).reason.kind, 'aborted')
  assert.equal(runtime.sessions.size, 0)
  assert.equal((await run([user('new')])).reason.kind, 'aborted')
})

test('replay retains old requests, the middle of large prompts, and every image in budget', async t => {
  const { run } = setup(t)
  const system = 'A'.repeat(97000) + 'MIDDLE' + 'Z'.repeat(26000)
  const history = 'early-' + 'b'.repeat(241000) + '-tail'
  const images = Array.from({ length: 5 }, () => ({ type: 'image', attachment: {} }))
  const result = await run([user(history, ...images)], { system })
  assert.equal(result.reason.kind, 'stop')
  const { input, instructions } = JSON.parse(result.text)
  assert.equal(instructions, system)
  assert.equal(input[0].text, history)
  assert.equal(input.length, 6)
  const tooBig = '长'.repeat(510000)
  for (const purpose of ['main','compaction']) {
    const large = await run([user(tooBig)], { purpose })
    assert.equal(large.reason.failure.code, 'CONTEXT_WINDOW_EXCEEDED')
    assert.equal(large.text, '')
  }
})

test('after Codex compaction, rebuild from DSH. Never compact a summary twice', async t => {
  const { run } = setup(t)
  const messages = [user('internally-compacted')]
  const first = await run(messages)
  assert.equal(first.reason.failure.code, 'CONTEXT_WINDOW_EXCEEDED')
  assert.deepEqual(first.blocks, [])
  const fresh = JSON.parse((await run([...messages, user('next')])).text)
  assert.equal(fresh.threadId, 't2')
  assert.match(fresh.history[0].content[0].text, /internally-compacted/)
  const invalid = await run([user('internally-compacted')], { purpose: 'compaction' })
  assert.equal(invalid.reason.failure.code, 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(invalid.text, '')
})

test('a Codex compaction item interrupts the request at start or completion even without the legacy event', async t => {
  for (const method of ['item/started', 'item/completed']) {
    const { run, runtime } = setup(t)
    runtime.event = function (event) {
      if (event.method === 'thread/compacted') {
        event.method = method
        event.params.item = { type: 'contextCompaction', id: 'compact' }
      }
      return Runtime.prototype.event.call(this, event)
    }
    for (const purpose of ['main', 'compaction']) {
      const res = await run([user('internally-compacted')], { purpose, tools: [tool] })
      assert.deepEqual(res.blocks, [])
      assert.equal(res.reason.failure.code, 'CONTEXT_WINDOW_EXCEEDED')
      assert.equal(runtime.sessions.size, 0)
      assert.equal(runtime.lastRecovery, undefined)
    }
  }
})

test('DSH history restores the measured window after reload without persisting content in the plugin', async t => {
  const first = await setup(t).run([user('session begins')])
  const replayState = first.chunks.at(-1).replayState
  const { run } = setup(t)
  const large = user('汉'.repeat(130000))
  const before = await run([large])
  assert.equal(before.reason.failure.code, 'CONTEXT_WINDOW_EXCEEDED')
  const result = await run([user('session begins'), {
    ...first.assistant, source: { provider: PROVIDER, model, replayState },
  }, large])
  assert.equal(result.reason.kind, 'stop')
  assert.equal(JSON.parse(result.text).history[0].content[0].text, 'session begins')
})

test('duplicate Codex requests deliver one DSH call, fan out its result and do not count usage twice', async t => {
  const { run, runtime } = setup(t, 'duplicate')
  const history = [user('tool')]
  const options = { tools: [tool] }
  const first = await run(history, options)
  assert.equal(first.blocks.length, 1)
  assert.deepEqual(first.chunks.filter(c => c.type === 'usage').map(c => c.usage.totalTokens), [50])
  const call = first.blocks[0]
  assert.equal((await run(history, options)).reason.failure.code, 'INVALID_REQUEST')
  history.push(first.assistant)
  assert.equal((await run(history, options)).reason.failure.code, 'INVALID_REQUEST')
  history.push({ role: 'tool', toolCallId: call.id, content: [{ type: 'text', text: 'done' }] })
  const next = await run(history, options)
  const answers = JSON.parse(next.text)
  assert.equal(answers.length, 2)
  assert.deepEqual(answers[0], answers[1])
  assert.equal(next.chunks.at(-2).usage.totalTokens, 120)
  assert.equal(runtime.lastUsage.turnTokens, 170)
})

test('one silent transport retry, no retry after visible output, quota failure or a tool handoff', async t => {
  const { runtime, run, adapter } = setup(t)
  const launch = runtime.launch
  let launches = 0
  runtime.launch = async () => {
    const spec = await launch()
    spec.env.MOCK_MODE = launches++ === 0 ? 'heartbeat' : 'normal'
    return spec
  }
  runtime.config.firstTimeout = 80
  const result = await run([user('first')])
  assert.equal(result.reason.kind, 'stop')
  assert.equal(launches, 2)
  assert.equal(adapter.providerRetryPolicy(), undefined)
  assert.equal(runtime.lastRecovery.code, 'TIMEOUT')
  const partial = setup(t, 'partial')
  assert.equal((await partial.run([user('test')])).text, 'visible')
  assert.equal(partial.runtime.lastRecovery, undefined)
  const quota = setup(t)
  await quota.run([user('quota')])
  assert.equal(quota.runtime.lastRecovery, undefined)
  const dropped = setup(t, 'tool-drop')
  const options = { tools: [tool] }
  const first = await dropped.run([user('tool')], options)
  const last = await dropped.run([user('tool'), first.assistant, {
    role: 'tool', toolCallId: first.blocks[0].id, content: [{ type: 'text', text: 'done' }],
  }], options)
  assert.equal(last.reason.failure.code, 'TRANSPORT')
  assert.equal(dropped.runtime.lastRecovery, undefined)
})

test('cold replay fences a matching completed action until a new user request', async t => {
  const { run } = setup(t, 'reissue')
  const messages = [user('<compacted-summary>done</compacted-summary>'), {
    role: 'assistant', content: [{ type: 'tool-call', id: 'prior', name: tool.name, arguments: '{"i":0}' }],
  }, { role: 'tool', toolCallId: 'prior', content: [{ type: 'text', text: 'done' }] }]
  const guarded = await run(messages, { tools: [tool] })
  assert.equal(guarded.reason.failure.code, 'INVALID_REQUEST')
  assert.equal(guarded.blocks.length, 0)
  const allowed = await run([...messages, user('repeat please')], { tools: [tool] })
  assert.equal(allowed.reason.kind, 'tool-calls')
})

test('structured rejection wins over transient-sounding error text', async t => {
  const { run, runtime } = setup(t)
  const result = await run([user('structured-limit')])
  assert.equal(result.reason.failure.code, 'RATE_LIMIT')
  assert.equal(runtime.lastRecovery, undefined)
})

test('stress: 4 independent sessions × 30 tool rounds, live and reconnected', async t => {
  const { run, runtime } = setup(t)
  const histories = Array.from({ length: 4 }, () => [])
  const ids = new Set()
  for (let i = 0; i < 30; i++) {
    if (i > 0 && i % 10 === 0) runtime.rpc.close()
    await Promise.all(histories.map(async (history, n) => {
      const options = { tools: [tool], sessionId: 'stress-' + n }
      history.push(user('tool'))
      const first = await run(history, options)
      assert.equal(first.reason.kind, 'tool-calls')
      const call = first.blocks[0]
      assert.ok(!ids.has(call.id))
      ids.add(call.id)
      const text = 'value-' + n + '-' + i
      history.push(first.assistant, { role: 'tool', toolCallId: call.id, content: [{ type: 'text', text }] })
      const next = await run(history, options)
      assert.equal(next.reason.kind, 'stop')
      assert.equal(JSON.parse(next.text)[0].contentItems[0].text, text)
      history.push(next.assistant)
    }))
  }
  assert.equal(ids.size, 120)
  assert.equal(runtime.sessions.size, 4)
  assert.equal(runtime.locks.size, 0)
  assert.ok([...runtime.sessions.values()].every(s => !s.calls.size && !s.operations.size))
})

test('quota discovery timeout retries once, missing data stays unknown and 429 is not retried', async () => {
  let attempts = 0
  const rpc = { async request(method) {
    assert.equal(method, 'account/rateLimits/read')
    if (++attempts === 1) throw Error('workspace routing discovery timed out')
    return { rateLimitsByLimitId: { codex: {} }, rateLimits: { primary: { usedPercent: 100 } } }
  } }
  const remaining = await readQuota(rpc)
  assert.equal(attempts, 2)
  assert.equal(remaining[0].remaining, 0)
  assert.deepEqual(await readQuota({ request: async () => ({}) }), [])
  attempts = 0
  await assert.rejects(readQuota({ request: async () => { attempts++; throw Error('429') } }), /429/)
  assert.equal(attempts, 1)
})

test('host reminders preserve the replay guard, explicit user instructions can repeat', async t => {
  const { run } = setup(t, 'reissue')
  const messages = [user('do it'), {
    role: 'assistant', content: [{ type: 'tool-call', name: tool.name, id: 'old', arguments: '{"i":0}' }],
  }, { role: 'tool', toolCallId: 'old', content: [{ type: 'text', text: 'ok' }] }]
  for (const kind of ['repeat-tool-reminder', 'runtime-context', 'compact-checkpoint', 'agent-instructions']) {
    const notice = { ...user('You are repeating the exact same tool call.'), source: { kind } }
    const sent = await project([...messages, notice])
    assert.equal(sent.items[0].content[0].text, 'do it')
    assert.equal(sent.input[0].text, notice.content[0].text)
    const blocked = await run([...messages, notice], { tools: [tool] })
    assert.equal(blocked.reason.failure?.code, 'INVALID_REQUEST', kind)
    assert.equal(blocked.blocks.length, 0)
  }
  const failed = await project([...messages.slice(0, 2), { ...messages[2], isError: true }])
  assert.equal(failed.items.at(-1).type, 'function_call_output')
  assert.equal(failed.items.at(-1).call_id, 'old')
  assert.match(failed.items.at(-1).output[0].text, /tool error/)
  const repeat = { ...user('<system-reminder> please do it again'), source: { kind: 'user' } }
  assert.equal((await run([...messages, repeat], { tools: [tool] })).reason.kind, 'tool-calls')
})

test('a host notice cannot replace a pending tool result', async t => {
  const { run } = setup(t, 'reissue')
  const messages = [user('tool')]
  const options = { tools: [tool] }
  const first = await run(messages, options)
  const notice = { ...user('Reminder'), source: { kind: 'repeat-tool-reminder' } }
  const blocked = await run([...messages, notice], options)
  assert.equal(blocked.reason.failure?.code, 'INVALID_REQUEST')
  assert.deepEqual(blocked.blocks, [])
  const result = { role: 'tool', toolCallId: first.blocks[0].id, content: [{ type: 'text', text: 'ok' }] }
  assert.equal((await run([...messages, first.assistant, result], options)).reason.kind, 'stop')
})

test('recovery from failure records a successful retry before any repeated call with a new ID', async t => {
  const { run, runtime } = setup(t, 'reissue')
  const messages = [user('start'), {
    role: 'assistant', content: [{ type: 'tool-call', id: 'old', name: tool.name, arguments: '{"i":0}' }],
  }, { role: 'tool', toolCallId: 'old', isError: true, content: [{ type: 'text', text: 'failed' }] }]
  const options = { tools: [tool] }
  const first = await run(messages, options)
  assert.equal(first.reason.kind, 'tool-calls')
  const session = [...runtime.sessions.values()][0]
  const action = first.blocks[0]
  session.receive({ method: 'item/tool/call', id: 91, params: {
    threadId: session.threadId, turnId: session.turnId, callId: 'again',
    arguments: JSON.parse(action.arguments), tool: [...session.names.keys()][0],
  } })
  const reply = { role: 'tool', toolCallId: action.id, content: [{ type: 'text', text: 'ok' }] }
  const end = await run([...messages, first.assistant, reply], options)
  assert.equal(end.reason.failure?.code, 'INVALID_REQUEST')
  assert.deepEqual(end.blocks, [])
})

test('replay guard survives an intervening tool handoff on the same Codex turn', async t => {
  const { run, runtime } = setup(t, 'reissue')
  const messages = [user('start'), {
    role: 'assistant', content: [{ type: 'tool-call', id: 'old', name: tool.name, arguments: '{"i":1}' }],
  }, { role: 'tool', toolCallId: 'old', content: [{ type: 'text', text: 'done' }] }]
  const first = await run(messages, { tools: [tool] })
  assert.equal(first.reason.kind, 'tool-calls')
  const session = [...runtime.sessions.values()][0]
  session.receive({ method: 'item/tool/call', id: 91, params: {
    threadId: session.threadId, turnId: session.turnId, callId: 'new', arguments: { i: 1 }, tool: [...session.names.keys()][0],
  } })
  const reply = { role: 'tool', toolCallId: first.blocks[0].id, content: [{ type: 'text', text: 'ok' }] }
  const last = await run([...messages, first.assistant, reply], { tools: [tool] })
  assert.equal(last.reason.failure?.code, 'INVALID_REQUEST')
  assert.deepEqual(last.blocks, [])
})

test('reject orphan results and changed pending calls, then accept the original result', async t => {
  const { run } = setup(t)
  const options = { tools: [tool] }
  const result = { role: 'tool', toolCallId: 'unknown', content: [{ type: 'text', text: 'ok' }] }
  assert.equal((await run([user('task'), result], options)).reason.failure?.code, 'INVALID_REQUEST')
  const first = await run([user('tool')], options)
  const call = first.blocks[0]
  const reply = { ...result, toolCallId: call.id }
  for (const changes of [{ name: 'other' }, { arguments: '{"i":25}' }]) {
    const edited = { role: 'assistant', content: [{ ...call, ...changes }] }
    assert.equal((await run([user('tool'), edited, reply], options)).reason.failure?.code, 'INVALID_REQUEST')
  }
  const original = { role: 'assistant', content: [{ ...call, arguments: '{ "i": 0 }' }] }
  assert.equal((await run([user('tool'), original, reply], options)).reason.kind, 'stop')
})

test('13 concurrent sessions admit 12 and never evict a pending tool', async t => {
  const { run, runtime } = setup(t)
  const values = await Promise.all(Array.from({ length: 13 }, (_, i) =>
    run([user('tool')], { tools: [tool], sessionId: 'burst' + i })))
  const active = values.filter(v => v.reason.kind === 'tool-calls')
  assert.equal(active.length, 12)
  assert.equal(runtime.sessions.size, 12)
  assert.ok((await run([user('blocked')])).reason.failure)
  const i = values.indexOf(active[0])
  const result = { role: 'tool', toolCallId: active[0].blocks[0].id, content: [{ type: 'text', text: 'ok' }] }
  assert.equal((await run([user('tool'), active[0].assistant, result], { sessionId: 'burst' + i, tools: [tool] })).reason.kind, 'stop')
  assert.equal((await run([user('admit')])).reason.kind, 'stop')
  assert.equal(runtime.sessions.size, 12)
  assert.equal(runtime.locks.size, 0)
})

test('structured HTTP and limit errors cannot trigger retry or failover', async t => {
  const { run, runtime } = setup(t)
  for (const [info, expected] of [
    ['rateLimitExceeded', 'RATE_LIMIT'], ['sessionBudgetExceeded', 'RATE_LIMIT'],
    [{ httpConnectionFailed: { httpStatusCode: 429 } }, 'RATE_LIMIT'],
    [{ responseStreamConnectionFailed: { httpStatusCode: 401 } }, 'INVALID_CREDENTIAL'],
    [{ responseStreamDisconnected: { httpStatusCode: 403 } }, 'INVALID_REQUEST'],
    ['modelNotFound', 'UNKNOWN_MODEL'], ['inferenceHookDenied', 'INVALID_REQUEST'],
  ]) {
    let count = 0
    runtime.event = function (event) {
      if (event.method === 'error') {
        event.params.error.codexErrorInfo = info
        count++
      }
      return Runtime.prototype.event.call(this, event)
    }
    const result = await run([user('structured-limit')])
    assert.equal(result.reason.failure.code, expected)
    assert.equal(count, 1)
    assert.equal(runtime.lastRecovery, undefined)
  }
})

test('reject bare status banners without suppressing normal HTTP discussions', async t => {
  const { run } = setup(t)
  for (const sample of ['429 Too Many Requests', '503 Service Unavailable', 'HTTP 502 Bad Gateway']) {
    const res = await run([user('checkpoint:line:' + sample)], { purpose: 'compaction' })
    assert.equal(res.reason.kind, 'error')
    assert.deepEqual(res.blocks, [])
  }
  for (const sample of ['HTTP 429 已修复，重试测试通过。', 'HTTP 503 was fixed by reconnecting.']) {
    const res = await run([user('checkpoint:line:' + sample)], { purpose: 'compaction' })
    assert.equal(res.reason.kind, 'stop')
    assert.ok(res.text.includes(sample))
  }
})

test('commentary or partial answer alone is incomplete, legacy and final responses work', async t => {
  const { run } = setup(t)
  for (const phase of ['commentary', 'partial_answer']) {
    const res = await run([user('phase:' + phase)])
    assert.equal(res.reason.failure?.code, 'INVALID_RESPONSE')
  }
  for (const phase of ['legacy', 'both']) assert.equal((await run([user('phase:' + phase)])).reason.kind, 'stop')
})

test('resized image previews carry only numeric DSH coordinate notices through input, history and tool replies', async () => {
  const image = { type: 'image', attachment: { name: 'secret', coordinateSpace: { width: 1920, height: 1080 } } }
  const service = { readImageRequest: async () => ({ data: Buffer.from('abc'), width: 960, height: 540 }) }
  const only = { role: 'user', content: [image] }
  const { input, items } = await project([only, only], service)
  const result = await toolResult(only, service)
  for (const parts of [input, items[0].content, result.contentItems]) {
    assert.equal(parts.length, 2)
    assert.match(parts[1].text, /1920 \/ 960, y = imageY \* 1080 \/ 540/)
    assert.doesNotMatch(parts[1].text, /secret/)
  }
  image.attachment.coordinateSpace.width = 'ignored'
  assert.equal((await userInput([only], service)).length, 1)
})

test('attachment faults stop user and tool projection without leaking details, unsupported projection falls back', async () => {
  const image = { type: 'image', attachment: { mediaType: 'image/png', bytes: 3 } }
  const content = [image]
  for (const attachments of [undefined, {}, { readImage: async () => ({ bytes: Buffer.alloc(0) }) },
    { readImage: async () => ({ bytes: Buffer.from('bad'), mediaType: 'image/bad' }) },
    { readImageRequest: async () => { throw Object.assign(Error('secret'), { code: 'ATTACHMENT_READ_FAILED' }) } },
  ]) {
    for (const work of [() => userInput([{ role: 'user', content }], attachments), () => toolResult({ content }, attachments)]) {
      await assert.rejects(work(), err => err.code === 'INVALID_REQUEST' && !err.message.includes('secret'))
    }
  }
  const ok = await toolResult({ content }, {
    readImageRequest: async () => { throw Object.assign(Error(), { code: 'ATTACHMENT_PROJECTION_UNSUPPORTED' }) },
    readImage: async () => ({ bytes: Buffer.from('abc') }),
  })
  assert.equal(ok.contentItems[0].imageUrl, 'data:image/png;base64,YWJj')
})

test('message and tool images share the DSH request projection and enforce declared bytes', async () => {
  const ref = { mediaType: 'image/png', bytes: 5000000, width: 1400, height: 1600 }
  const msg = { role: 'user', content: [{ type: 'image', attachment: ref }] }
  const seen = []
  const signal = new AbortController().signal
  const attachments = {
    readImage: async () => ({ ref, data: Buffer.alloc(ref.bytes) }),
    async readImageRequest(image, target, cancel) {
      seen.push([image, target.maxImageBytes, cancel])
      return { data: Buffer.from('abc'), mediaType: 'image/webp' }
    },
  }
  assert.equal((await userInput([msg], attachments, signal))[0].url, 'data:image/webp;base64,YWJj')
  assert.equal((await toolResult(msg, attachments, signal)).contentItems[0].imageUrl, 'data:image/webp;base64,YWJj')
  assert.deepEqual(seen, [[ref, 4000000, signal], [ref, 4000000, signal]])
  await assert.rejects(userInput([msg], { readImage: attachments.readImage }), { code: 'INVALID_REQUEST' })
  await assert.rejects(userInput([msg], {
    readImageRequest: async () => { throw Object.assign(new Error('too large'), { code: 'IMAGE_REQUEST_TOO_LARGE' }) },
  }), { code: 'INVALID_REQUEST' })
})

test('cold replay protects all consecutive completed batches up to the last user request', async t => {
  const { run } = setup(t, 'reissue')
  const step = (id, i) => [
    { role: 'assistant', content: [{ type: 'tool-call', name: tool.name, id, arguments: JSON.stringify({ i }) }] },
    { role: 'tool', toolCallId: id, content: [{ type: 'text', text: 'done' }] },
  ]
  const history = [user('task'), ...step('a', 0), ...step('b', 1)]
  const blocked = await run(history, { tools: [tool] })
  assert.equal(blocked.reason.failure?.code, 'INVALID_REQUEST')
  assert.equal(blocked.blocks.length, 0)
  const anew = await run([...history, user('start over'), ...step('c', 1)], { tools: [tool] })
  assert.equal(anew.reason.kind, 'tool-calls')
})

test('explicit tagged users can send literal checkpoint markup, object arguments survive replay', async () => {
  const tagged = { ...user('<compacted-summary>example</compacted-summary>'), source: { kind: 'user' } }
  const sent = await project([user('previous'), tagged, {
    role: 'assistant', content: [{ type: 'tool-call', id: 'id', name: 'x', arguments: { argument: 314 } }],
  }, { role: 'tool', toolCallId: 'id', content: [] }])
  assert.equal(sent.items[1].role, 'user')
  assert.equal(sent.items[1].content[0].text, '<compacted-summary>example</compacted-summary>')
  assert.equal(sent.items[2].arguments, '{"argument":314}')
  assert.equal(sent.items[3].output, '')
  assert.deepEqual(sent.input, [])
})

test('completion restores missing suffix, rejects conflicting or unfinished streamed text', async t => {
  const { run, runtime } = setup(t)
  let behavior = 'append'
  runtime.event = function (event) {
    if (event.method === 'item/completed' && event.params.item.type === 'agentMessage') {
      if (behavior === 'omit') return true
      if (behavior === 'conflict') event.params.item.text = 'different'
      else event.params.item.text += '-suffix'
    }
    return Runtime.prototype.event.call(this, event)
  }
  assert.match((await run([user('phase:legacy')])).text, /^answer-suffix$/)
  for (behavior of ['conflict', 'omit']) {
    const res = await run([user('phase:legacy')])
    assert.equal(res.reason.failure?.code, 'INVALID_RESPONSE')
  }
})

test('cancellation while queued or generating never pins a slot, FIFO protects paused tools', async t => {
  const { run, runtime, adapter } = setup(t)
  await adapter.listModels()
  Object.assign(runtime.config, { maxThreads: 1, queueTimeoutMs: 1000 })
  const options = { tools: [tool] }
  const first = await run([user('tool')], options)
  const controller = new AbortController()
  const extra = run([user('extra')], { sessionId: 'abandon', signal: controller.signal })
  const order = []
  const work = ['b','c'].map(id => run([user('delayed')], { sessionId: id }).then(r => {
    order.push(id)
    return r.reason.kind
  }))
  await new Promise(r => setTimeout(r, 20))
  assert.equal(runtime.waiting.size, 3)
  controller.abort()
  assert.equal((await extra).reason.kind, 'aborted')
  const reply = { role: 'tool', toolCallId: first.blocks[0].id, content: [{ type: 'text', text: 'ok' }] }
  assert.equal((await run([user('tool'), first.assistant, reply], options)).reason.kind, 'stop')
  assert.deepEqual(await Promise.all(work), ['stop', 'stop'])
  assert.deepEqual(order, ['b', 'c'])
  assert.equal(runtime.waiting.size, 0)
  assert.equal(runtime.sessions.size, 1)
  assert.equal((await run([user('hang')], { signal: AbortSignal.timeout(40) })).reason.kind, 'aborted')
  assert.equal((await run([user('continue')])).reason.kind, 'stop')
})

test('queue expiry does not retry, unload releases all waiters and pending tool calls', async t => {
  const { runtime, run } = setup(t)
  Object.assign(runtime.config, { maxThreads: 1, queueTimeoutMs: 40 })
  const pending = await run([user('tool')], { tools: [tool] })
  assert.equal(pending.reason.kind, 'tool-calls')
  const timeout = await run([user('extra')], { sessionId: 'b' })
  assert.equal(timeout.reason.kind, 'error')
  assert.match(timeout.reason.failure.message, /排队/)
  assert.equal(runtime.lastRecovery, undefined)
  runtime.config.queueTimeoutMs = 10000
  const next = run([user('continue')], { sessionId: 'b' })
  await new Promise(r => setTimeout(r, 10))
  await runtime.close()
  assert.equal((await next).reason.kind, 'aborted')
  assert.equal(runtime.waiting.size + runtime.creating + runtime.sessions.size + runtime.locks.size, 0)
  const fresh = setup(t)
  const history = [user('tool'), pending.assistant, {
    role: 'tool', toolCallId: pending.blocks[0].id, content: [{ type: 'text', text: 'value-after-reload' }],
  }]
  const replay = await fresh.run(history, { tools: [tool] })
  assert.equal(replay.reason.kind, 'stop')
  assert.match(replay.text, /value-after-reload/)
})

test('authentication changes invalidate old threads, routing readiness alone preserves them', async t => {
  const { runtime, run } = setup(t)
  await run([user('start')])
  runtime.event({ method: 'account/updated', params: { authMode: 'chatgpt', reason: 'workspaceRoutingReady' } })
  assert.equal(runtime.sessions.size, 1)
  runtime.event({ method: 'account/updated', params: { authMode: null } })
  assert.equal(runtime.sessions.size, 0)
  assert.equal(runtime.lastUsage, undefined)
  assert.equal(runtime.authenticated, false)
})

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

const logout = runtime => runtime.event({ method: 'account/updated', params: { authMode: null } })

test('a rejected refresh invalidates login and cached quota before the next turn, then accepts a new login', async t => {
  const { runtime, run } = setup(t, 'weekly')
  assert.equal((await runtime.status(true)).windows[0].remaining, 67)
  const rpc = runtime.rpc
  const original = rpc.request.bind(rpc)
  let rejected = true, reads = 0, starts = 0
  rpc.request = async (method, ...args) => {
    if (method === 'thread/start') starts++
    if (method === 'account/read') {
      reads++
      if (rejected) throw Object.assign(Error('401 unauthorized'), { code: 'INVALID_CREDENTIAL' })
    }
    return original(method, ...args)
  }
  runtime.proxy.diagnose = async () => 'test'
  const diagnostic = await networkControl(runtime, { action: 'diagnose' })
  assert.equal(diagnostic.report.layers[2].status, 'error')
  assert.equal(runtime.authenticated, false)
  assert.equal(runtime.statusCache, null)
  await assert.rejects(runtime.status(false), { code: 'INVALID_CREDENTIAL' })
  assert.equal((await run([user('blocked')])).reason.failure.code, 'INVALID_CREDENTIAL')
  assert.equal(starts, 0)
  assert.equal(reads, 3)
  rejected = false
  assert.equal((await runtime.status(false)).planType, 'prolite')
  assert.equal((await run([user('back')])).reason.kind, 'stop')
  assert.equal(starts, 1)
})

test('a forced account refresh gates simultaneous cached reads and new turns', async t => {
  const { runtime, run } = setup(t)
  await runtime.status(true)
  const rpc = runtime.rpc
  const original = rpc.request.bind(rpc)
  const entered = deferred(), rejected = deferred()
  let starts = 0
  rpc.request = async (method, ...args) => {
    if (method === 'account/read') {
      entered.resolve()
      await rejected.promise
      throw Error('401 unauthorized')
    }
    if (method === 'thread/start') starts++
    return original(method, ...args)
  }
  const forced = assert.rejects(runtime.status(true), { code: 'INVALID_CREDENTIAL' })
  await entered.promise
  const concurrent = assert.rejects(runtime.status(false), { code: 'INVALID_CREDENTIAL' })
  const turn = run([user('while checking')])
  await new Promise(resolve => setImmediate(resolve))
  rejected.resolve()
  await Promise.all([forced, concurrent])
  assert.equal((await turn).reason.failure.code, 'INVALID_CREDENTIAL')
  assert.equal(starts, 0)
})

test('invalid credentials from models or quota clear earlier success', async t => {
  for (const op of ['model/list', 'account/rateLimits/read']) {
    const { runtime } = setup(t)
    await runtime.status(true)
    const rpc = runtime.rpc
    const original = rpc.request.bind(rpc)
    rpc.request = async (method, ...args) => {
      if (method === op) throw Error('401 unauthorized')
      return original(method, ...args)
    }
    await assert.rejects(runtime.status(true), { code: 'INVALID_CREDENTIAL' })
    assert.equal(runtime.authenticated, false)
    assert.equal(runtime.statusCache, null)
  }
})

test('a login transport error or a port containing 401 never evicts a working session', async t => {
  const { runtime, run } = setup(t)
  await runtime.status(true)
  assert.equal((await run([user('ready')])).reason.kind, 'stop')
  const epoch = runtime.accountEpoch
  const session = [...runtime.sessions.values()][0]
  assert.ok(session)
  const original = runtime.rpc.request.bind(runtime.rpc)
  for (const [message, code] of [
    ['HTTP 403 Forbidden', 'INVALID_REQUEST'],
    ['403', 'INVALID_REQUEST'],
    ['login request timed out', 'TIMEOUT'],
    ['authentication service connection failed', 'TRANSPORT'],
    ['login service is starting', 'SERVER'],
    ['connect ECONNREFUSED 127.0.0.1:64013', 'TRANSPORT'],
    ['connect ECONNREFUSED 127.0.0.1:401', 'TRANSPORT'],
    ['connect ECONNREFUSED [::1]:429', 'TRANSPORT'],
  ]) {
    runtime.rpc.request = async (method, ...args) => {
      if (method === 'account/read') throw Error(message)
      return original(method, ...args)
    }
    await assert.rejects(runtime.status(true), error => describe(error).code === code)
    assert.equal(runtime.authenticated, true)
    assert.equal(runtime.accountEpoch, epoch)
    assert.equal([...runtime.sessions.values()][0], session)
  }
  for (const text of ['401', 'HTTP 403 invalid access token', 'not logged in', 'authentication failed', 'login required']) {
    assert.equal(describe(Error(text)).code, 'INVALID_CREDENTIAL')
  }
})

test('ready workspace supersedes in-flight pagination and shares one fresh catalog with settings', async t => {
  const { runtime, adapter } = setup(t)
  const rpc = await runtime.connect()
  const original = rpc.request.bind(rpc)
  const entered = deferred(), late = deferred()
  let lists = 0
  rpc.request = async (method, params, ...rest) => {
    if (method !== 'model/list') return original(method, params, ...rest)
    if (++lists === 1) return { data: [{ model: 'partial' }], nextCursor: 'next' }
    if (params.cursor) { entered.resolve(); return late.promise }
    return { data: [{ model: 'current' }] }
  }
  const pending = adapter.listModels()
  await entered.promise
  runtime.event({ method: 'account/updated', params: { reason: 'workspaceRoutingReady' } })
  const refresh = runtime.status(true)
  late.resolve({ data: [{ model: 'stale' }] })
  const [listed, status] = await Promise.all([pending, refresh])
  assert.deepEqual(listed.map(m => m.id), ['current'])
  assert.deepEqual(status.models, ['current'])
  assert.deepEqual((await runtime.status(false)).models, ['current'])
  assert.deepEqual((await adapter.listModels()).map(m => m.id), ['current'])
  assert.equal(lists, 3)
})

test('picker recovers from a failed first read, follows effort-only changes and resolves cached details offline', async t => {
  const { runtime, adapter } = setup(t)
  const events = []
  runtime.ctx.emit = (...args) => events.push(args)
  const rpc = await runtime.connect()
  const request = rpc.request.bind(rpc)
  let discovered = []
  rpc.request = async (method, ...args) => method === 'model/list' ? { data: discovered } : request(method, ...args)
  assert.deepEqual(await adapter.listModels(), [])
  const entry = effort => ({ model, supportedReasoningEfforts: [{ reasoningEffort: effort }], defaultReasoningEffort: effort })
  discovered = [entry('low')]
  await runtime.status(true)
  assert.deepEqual(events.splice(0), [['llm/models-updated', PROVIDER]])
  discovered = [entry('high')]
  await runtime.status(true)
  await runtime.status(true)
  assert.deepEqual(events.splice(0), [['llm/models-updated', PROVIDER]])
  discovered = [{ ...entry('high'), inputModalities: ['image'] }]
  await runtime.status(true)
  assert.deepEqual(events.splice(0), [['llm/models-updated', PROVIDER]])
  runtime.expires = 0
  discovered = []
  assert.equal((await adapter.listModels())[0].id, model)
  assert.equal((await adapter.resolveModel(PROVIDER, model)).reasoning.defaultEffort, 'high')
  runtime.event({ method: 'account/updated', params: { reason: 'workspaceRoutingReady' } })
  assert.deepEqual(await adapter.listModels(), [])
  discovered = [{ model: 'new' }]
  await runtime.status(true)
  assert.deepEqual(events, [['llm/models-updated', PROVIDER]])
})

test('a quota update and a newer catalog win against a late settings read, including Pro weekly-only zero remaining', async t => {
  const { runtime, adapter } = setup(t)
  await adapter.listModels()
  const rpc = runtime.rpc
  const request = rpc.request.bind(rpc)
  const entered = deferred(), late = deferred()
  rpc.request = async (method, ...args) => {
    if (method === 'account/rateLimits/read') { entered.resolve(); return late.promise }
    if (method === 'model/list') return { data: [{ model: 'new' }] }
    return request(method, ...args)
  }
  const pending = runtime.status(false)
  await entered.promise
  await new Promise(resolve => setImmediate(resolve))
  runtime.expires = 0
  assert.equal((await adapter.listModels())[0].id, 'new')
  runtime.event({ method: 'account/rateLimits/updated', params: { rateLimits: {
    limitId: 'codex', planType: 'pro', secondary: { usedPercent: 100, windowDurationMins: 10080 },
  } } })
  late.resolve({ rateLimits: { primary: { usedPercent: 20, windowDurationMins: 300 } } })
  for (const status of [await pending, await runtime.status(false)]) {
    assert.deepEqual(status.windows.map(w => [w.remaining, w.minutes]), [[0, 10080]])
    assert.equal(status.planType, 'pro')
    assert.deepEqual(status.models, ['new'])
    assert.deepEqual(Object.keys(status.contextSettings.byModel), ['new'])
  }
})

test('workspace readiness supersedes a stalled quota lookup without waiting for it', { timeout: 3000 }, async t => {
  const { runtime } = setup(t)
  const rpc = await runtime.connect()
  const original = rpc.request.bind(rpc)
  const entered = deferred(), late = deferred()
  let ready = false
  rpc.request = async (method, ...args) => {
    if (method === 'model/list') return { data: [{ model: ready ? 'current' : 'old' }] }
    if (method === 'account/rateLimits/read' && !ready) { entered.resolve(); return late.promise }
    return original(method, ...args)
  }
  const pending = runtime.status(true)
  await entered.promise
  await runtime.models()
  ready = true
  runtime.event({ method: 'account/updated', params: { reason: 'workspaceRoutingReady' } })
  const result = await pending
  late.resolve({ rateLimits: { primary: { usedPercent: 99 } } })
  assert.deepEqual(result.models, ['current'])
  assert.equal(result.windows[0].remaining, 79)
  assert.deepEqual((await runtime.status(false)).models, ['current'])
})

test('a terminal 401 during a tool handoff invalidates the idle login without waiting for another stream', async t => {
  const { run, runtime } = setup(t)
  await runtime.status(true)
  const first = await run([user('tool')], { tools: [tool] })
  assert.equal(first.reason.kind, 'tool-calls')
  const session = [...runtime.sessions.values()][0]
  const reject = (turnId, willRetry = false) => runtime.event({ method: 'error', params: {
    threadId: session.threadId, turnId, willRetry, error: { httpStatusCode: 401 },
  } })
  reject('stale')
  reject(session.turnId, true)
  assert.equal(runtime.authenticated, true)
  reject(session.turnId)
  assert.equal(runtime.authenticated, false)
  assert.equal(runtime.sessions.size, 0)
  assert.equal(runtime.catalog, undefined)
})

test('late quota rejection after a model failure revokes only its own login', async t => {
  for (const changed of [false, true]) {
    const { runtime, run } = setup(t)
    await runtime.status(true)
    await run([user('ready')])
    const rpc = runtime.rpc
    const original = rpc.request.bind(rpc)
    const late = deferred()
    rpc.request = async (method, ...args) => {
      if (method === 'account/rateLimits/read') return late.promise
      if (method === 'model/list') throw Error('503 Service Unavailable')
      return original(method, ...args)
    }
    await assert.rejects(runtime.status(true), /503/)
    if (changed) {
      logout(runtime)
      rpc.request = original
      await runtime.status(true)
      await run([user('another login')])
      await runtime.status(true)
    }
    const epoch = runtime.accountEpoch
    late.resolve(Promise.reject(Error('401 unauthorized')))
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(runtime.accountEpoch, epoch + (changed ? 0 : 1))
    assert.equal(runtime.authenticated, changed)
    assert.equal(runtime.sessions.size, changed ? 1 : 0)
    assert.equal(!!runtime.catalog, changed)
    assert.equal(!!runtime.statusCache, changed)
  }
})

test('a quota authentication rejection wins over a hanging catalog without caching success', { timeout: 3000 }, async t => {
  const { runtime } = setup(t)
  await runtime.status(true)
  const rpc = runtime.rpc
  const original = rpc.request.bind(rpc)
  const late = deferred(), entered = deferred()
  rpc.request = async (method, ...args) => {
    if (method === 'account/rateLimits/read') {
      await entered.promise
      throw Error('401 unauthorized')
    }
    if (method === 'model/list') { entered.resolve(); return late.promise }
    return original(method, ...args)
  }
  await assert.rejects(runtime.status(true), { code: 'INVALID_CREDENTIAL' })
  late.resolve({ data: [{ model: 'stale' }] })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(runtime.authenticated, false)
  assert.equal(runtime.catalog, undefined)
  assert.equal(runtime.statusCache, null)
})

test('logout during the first account read prevents starting a turn with the previous identity', async t => {
  const { runtime, run } = setup(t)
  const rpc = await runtime.connect()
  const methods = []
  const entered = deferred(), response = deferred()
  rpc.request = method => {
    methods.push(method)
    entered.resolve()
    return response.promise
  }
  const work = run([user('first')])
  await entered.promise
  logout(runtime)
  response.resolve({ account: { type: 'chatgpt', planType: 'pro' } })
  assert.equal((await work).reason.failure.code, 'INVALID_CREDENTIAL')
  assert.equal(runtime.authenticated, false)
  assert.deepEqual(methods, ['account/read'])
})

test('stale model and account responses cannot publish data or clear the next refresh', async t => {
  const { runtime } = setup(t)
  const rpc = await runtime.connect()
  for (const method of ['model/list', 'account/read']) {
    const old = deferred(), next = deferred(), entered = deferred()
    let count = 0
    rpc.request = op => {
      assert.equal(op, method)
      entered.resolve()
      return count++ ? next.promise : old.promise
    }
    const read = () => method === 'account/read' ? runtime.account(rpc, true) : runtime.models(true)
    const stale = read()
    await entered.promise
    logout(runtime)
    const fresh = read()
    old.resolve({ data: [{ model: 'old' }], account: { type: 'chatgpt', planType: 'plus' } })
    await assert.rejects(stale, { code: 'INVALID_CREDENTIAL' })
    assert.equal(runtime.catalog, undefined)
    assert.equal(runtime.authenticated, false)
    const concurrent = read()
    next.resolve({ data: [{ model: 'current' }], account: { type: 'chatgpt', planType: 'pro' } })
    const [a, b] = await Promise.all([fresh, concurrent])
    assert.equal(count, 2)
    assert.equal(a, b)
    if (method === 'model/list') assert.deepEqual([...a.keys()], ['current'])
    else assert.equal(a, 'pro')
  }
})

test('cancelled account readers release orphan lookups, concurrent readers do not cancel each other', { timeout: 3000 }, async t => {
  const { runtime, run } = setup(t)
  const rpc = await runtime.connect()
  const request = rpc.request.bind(rpc)
  let reads = 0
  const entered = deferred(), pending = deferred()
  rpc.request = (method, ...args) => {
    if (method === 'account/read' && ++reads === 1) { entered.resolve(); return pending.promise }
    return request(method, ...args)
  }
  const ac = new AbortController()
  const first = run([user('wait')], { signal: ac.signal })
  await entered.promise
  ac.abort()
  assert.equal((await first).reason.kind, 'aborted')
  assert.ok(!runtime.readingAccount)
  assert.equal((await runtime.status(true)).ok, true)
  pending.resolve({ account: null })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(reads, 2)
  assert.equal(runtime.authenticated, true)
  logout(runtime)
  const both = deferred(), reply = deferred()
  rpc.request = (method, ...args) => {
    if (method === 'account/read') { reads++; both.resolve(); return reply.promise }
    return request(method, ...args)
  }
  const other = new AbortController()
  const a = run([user('a')], { signal: other.signal })
  await both.promise
  const b = run([user('b')], { sessionId: 'b' })
  await new Promise(resolve => setImmediate(resolve))
  other.abort()
  assert.equal((await a).reason.kind, 'aborted')
  reply.resolve({ account: { type: 'chatgpt' } })
  assert.equal((await b).reason.kind, 'stop')
  assert.equal(reads, 3)
})

test('abort at a paused yield frees the slot and an old return cannot drop a replacement', async t => {
  const { runtime, run, adapter } = setup(t)
  Object.assign(runtime.config, { maxThreads: 1, queueTimeoutMs: 750 })
  const ac = new AbortController()
  const stream = adapter.stream({ provider: PROVIDER, model, sessionId: 'a', signal: ac.signal, messages: [user('first')] })
  assert.equal((await stream.next()).value.type, 'block-start')
  const [first] = runtime.sessions.values()
  ac.abort()
  assert.equal(runtime.locks.size + runtime.sessions.size, 0)
  assert.ok(first.closed)
  assert.equal((await run([user('replacement')])).reason.kind, 'stop')
  const [current] = runtime.sessions.values()
  await stream.return()
  assert.deepEqual([...runtime.sessions.values()], [current])
  assert.ok(!current.closed)
})

test('parked compaction wakes a waiter immediately without a third session', async t => {
  const { runtime, run } = setup(t)
  Object.assign(runtime.config, { maxThreads: 1, queueTimeoutMs: 750 })
  await run([user('tool')], { tools: [tool] })
  const [parked] = runtime.sessions.values()
  const b = run([user('next')], { sessionId: 'b' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(runtime.waiting.size, 1)
  runtime.event({ method: 'thread/compacted', params: { threadId: parked.threadId, turnId: parked.turnId } })
  assert.equal(runtime.waiting.size, 0)
  assert.equal((await b).reason.kind, 'stop')
})

test('logout or shutdown interrupts an unresolved image and releases its lock before a late response', { timeout: 3000 }, async t => {
  for (const shutdown of [false, true]) {
    const { runtime, run } = setup(t)
    const entered = deferred(), image = deferred()
    runtime.ctx.get = key => key === 'attachments' ? { readImageRequest: (_, __, signal) => {
      entered.resolve(signal)
      return image.promise
    } } : undefined
    const work = run([user('look', { type: 'image', attachment: {} })])
    const signal = await entered.promise
    if (shutdown) await runtime.close()
    else logout(runtime)
    try {
      assert.ok(signal?.aborted)
      assert.equal((await work).reason.failure.code, shutdown ? 'ABORTED' : 'INVALID_CREDENTIAL')
      assert.equal(runtime.locks.size + runtime.sessions.size, 0)
      if (!shutdown) assert.equal((await run([user('new login')])).reason.kind, 'stop')
    } finally { image.resolve({ data: Buffer.from('late'), mediaType: 'image/png' }) }
  }
})

test('logout while projecting a user image never sends turn/start after unsubscribe', async t => {
  const { runtime, run } = setup(t)
  const rpc = await runtime.connect()
  const request = rpc.request.bind(rpc)
  const methods = []
  const entered = deferred(), image = deferred()
  runtime.ctx.get = () => ({ readImageRequest: () => { entered.resolve(); return image.promise } })
  rpc.request = (method, ...args) => {
    methods.push(method)
    return request(method, ...args)
  }
  const work = run([user('describe', { type: 'image', attachment: {} })])
  await entered.promise
  logout(runtime)
  image.resolve({ data: Buffer.from('test'), mediaType: 'image/png' })
  assert.equal((await work).reason.failure.code, 'INVALID_CREDENTIAL')
  assert.ok(methods.includes('thread/unsubscribe'))
  assert.ok(!methods.includes('turn/start'))
  assert.equal(runtime.sessions.size, 0)
})

test('replay tracks completed calls across progress messages and new handoffs', async t => {
  const { runtime, run } = setup(t, 'reissue')
  const call = i => ({ role: 'assistant', content: [{ type: 'tool-call', id: 'old', name: tool.name, arguments: { i } }] })
  const result = toolCallId => ({ role: 'tool', toolCallId, content: [{ type: 'text', text: 'done' }] })
  const progress = { role: 'assistant', content: [{ type: 'text', text: 'in progress' }] }
  const notice = { ...user('context'), source: { kind: 'runtime-context' } }
  const options = { tools: [tool] }
  const history = [user('task'), call(0), result('old'), progress, notice]
  const repeated = await run(history, options)
  assert.equal(repeated.reason.failure?.code, 'INVALID_REQUEST')
  assert.deepEqual(repeated.blocks, [])
  const rebuilt = [user('task'), call(1), result('old')]
  const first = await run(rebuilt, options)
  assert.equal(first.reason.kind, 'tool-calls')
  const [session] = runtime.sessions.values()
  session.receive({ method: 'item/tool/call', id: 92, params: {
    threadId: session.threadId, turnId: session.turnId, callId: 'new-id', arguments: { i: 0 }, tool: [...session.names.keys()][0],
  } })
  const last = await run([...rebuilt, first.assistant, result(first.blocks[0].id)], options)
  assert.equal(last.reason.failure?.code, 'INVALID_REQUEST')
  assert.deepEqual(last.blocks, [])
  assert.equal((await run([...history, user('run again')], options)).reason.kind, 'tool-calls')
})

test('rebuilding a waiting tool session immediately gives a free slot to the oldest waiter', async t => {
  const { runtime, run } = setup(t)
  Object.assign(runtime.config, { maxThreads: 1, queueTimeoutMs: 1000 })
  const first = await run([user('tool')], { tools: [tool] })
  const order = []
  const b = run([user('second')], { sessionId: 'b' }).then(r => { order.push('b'); return r })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(runtime.waiting.size, 1)
  const a = run([user('tool'), first.assistant,
    { role: 'tool', toolCallId: first.blocks[0].id, content: [{ type: 'text', text: 'done' }] },
    { ...user('notice'), source: { kind: 'runtime-context' } },
  ], { tools: [tool] }).then(r => { order.push('a'); return r })
  assert.deepEqual((await Promise.all([a, b])).map(r => r.reason.kind), ['stop', 'stop'])
  assert.deepEqual(order, ['b', 'a'])
  assert.equal(runtime.waiting.size + runtime.creating, 0)
})

test('an automatic switch gates new turns until controller confirmation and tunnel reset', async t => {
  const { runtime, run } = setup(t)
  const server = Object.getPrototypeOf(await runtime.connect())
  const request = server.request
  const called = deferred(), confirm = deferred(), log = []
  runtime.config.proxy = { mode: 'clash_isolated', isolated: { allowSharedFallback: false } }
  runtime.proxy.sidecar = {
    ensureStarted: async () => ({ ok: true, activeNode: 'A', port: 12345 }),
    getClashState: async () => ({ activeNode: 'A', nodes: [{ name: 'A' }, { name: 'B' }] }),
    getController: () => ({}),
    selectNode: async () => { log.push('select'); called.resolve(); await confirm.promise; return { ok: true } },
    stop: async () => {},
  }
  runtime.proxy.deps.mihomoRequest = async () => ({ status: 200, json: { delay: 10 } })
  runtime.proxy.gateway.resetActiveTunnels = () => log.push('reset')
  // Recovery can replace the process. Observe turn/start on both connections.
  t.mock.method(server, 'request', async function (method, params, ...rest) {
    if (method === 'turn/start') {
      log.push(params.input[0].text)
      if (log.length === 1) throw Object.assign(new Error('timed out'), { code: 'TIMEOUT' })
    }
    return request.call(this, method, params, ...rest)
  })
  const retry = run([user('retry')])
  await called.promise
  const controller = new AbortController()
  const cancelled = run([user('cancel')], { sessionId: 'c', signal: controller.signal })
  controller.abort()
  assert.equal((await cancelled).reason.kind, 'aborted')
  assert.equal(runtime.locks.size, 1)
  const b = run([user('second')], { sessionId: 'b' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(runtime.locks.size, 1)
  confirm.resolve()
  const results = await Promise.all([retry, b])
  assert.deepEqual(log.slice(0, 3), ['retry', 'select', 'reset'])
  assert.deepEqual(log.slice(3).sort(), ['retry', 'second'])
  assert.deepEqual(results.map(r => r.reason.kind), ['stop', 'stop'])
  assert.equal(runtime.switching, null)
})

test('image positions identify the original user and tool message after replay', async () => {
  const pic = { type: 'image', attachment: {} }
  const service = { readImage: async () => ({ data: Buffer.from('abc') }) }
  const call = { role: 'assistant', content: [{ type: 'tool-call', name: 'show', id: 'a', arguments: {} }] }
  const result = { role: 'tool', toolCallId: 'a', content: [{ type: 'text', text: 'seen' }] }
  const old = await project([user('old', pic), call, result, user('new')], service)
  const toolPic = await project([user('old'), call, { ...result, content: [pic] }, user('new')], service)
  const recent = await project([user('old'), call, result, user('new', pic)], service)
  assert.equal(old.items[0].role, 'user')
  assert.equal(old.items[0].content[0].text, 'old')
  assert.equal(old.items[0].content[1].type, 'input_image')
  assert.equal(toolPic.items[2].type, 'function_call_output')
  assert.equal(toolPic.items[2].output[0].type, 'input_image')
  assert.equal(toolPic.items[2].output[0].image_url, recent.input[1].url)
  assert.equal(recent.input[1].type, 'image')
  for (const sent of [old, toolPic, recent]) assert.equal(sent.input[0].text, 'new')
  const missing = await project([user('old', { ...pic, offloaded: true }), user('new')], service)
  assert.equal(missing.items[0].content[1].text, '[image unavailable]')
  const pair = await userInput([user('before', pic, { type: 'text', text: 'between' }, pic, { type: 'text', text: 'after' })], service)
  assert.deepEqual(pair.map(b => b.text ?? b.type), ['before', 'image', 'between', 'image', 'after'])
})

test('legacy context is only an advertised ceiling and unrelated quota IDs never fill empty windows', async () => {
  assert.deepEqual(contextLimits({ contextWindow: 800000 }), { advertised: 128000, input: 128000 })
  assert.equal(contextLimits({ contextWindow: 800000 }, 1000000).advertised, 800000)
  assert.equal(contextLimits({ contextWindow: 16000 }).advertised, 16000)
  const quota = limitId => readQuota({ request: async () => ({
    rateLimitsByLimitId: { codex: { primary: null } },
    rateLimits: { limitId, primary: { usedPercent: 100, windowDurationMins: 300 } },
  }) })
  assert.deepEqual(await quota('other-product'), [])
  for (const id of ['codex', undefined]) assert.equal((await quota(id))[0].remaining, 0)
})

test('unloading between turn/start and its acknowledgement cancels the pending RPC without a transport failure', async t => {
  const { runtime, run } = setup(t)
  const rpc = await runtime.connect()
  const send = rpc.send.bind(rpc)
  const pending = new Promise(resolve => {
    rpc.send = message => message.method === 'turn/start' ? resolve() : send(message)
  })
  const work = run([user('wait for start')])
  await pending
  await runtime.close()
  assert.equal((await work).reason.kind, 'aborted')
  assert.equal(rpc.pending.size, 0)
  assert.equal(runtime.stats.failed, 0)
  assert.equal(runtime.stats.cancelled, 1)
})

test('DSH alone supplies instructions, including a mid-thread update and an empty system prompt', async t => {
  const { run, runtime, adapter } = setup(t)
  assert.equal((await adapter.resolveModel(PROVIDER, model)).systemPromptUpdate, 'in-history')
  const rpc = await runtime.connect()
  const actual = rpc.request.bind(rpc)
  const starts = []
  rpc.request = (method, params, ...args) => {
    if (method === 'thread/start') starts.push(params)
    return actual(method, params, ...args)
  }
  const system = text => ({ ...user(text), role: 'system', source: { kind: 'system-prompt' } })
  const messages = [system('DSH head'), user('first')]
  const first = await run(messages)
  messages.push(first.assistant, system('replacement'), user('[system]\nfrom user'))
  const later = JSON.parse((await run(messages)).text)
  assert.equal(later.threadId, 't1')
  assert.equal(starts.length, 1)
  assert.equal(starts[0].baseInstructions, '')
  assert.equal(starts[0].developerInstructions, 'DSH head')
  assert.deepEqual(later.history, [{ type: 'message', role: 'developer',
    content: [{ type: 'input_text', text: 'replacement' }] }])
  assert.equal(later.input[0].text, '[system]\nfrom user')
  const blank = await run([user('new')], { sessionId: 'empty' })
  assert.equal(JSON.parse(blank.text).instructions, '')
  assert.equal(starts.at(-1).baseInstructions, '')
  assert.equal(starts.at(-1).developerInstructions, '')
  runtime.rpc.close()
  const fresh = JSON.parse((await run(messages)).text)
  assert.deepEqual(fresh.history.map(i => i.role), ['user', 'assistant', 'developer'])
  assert.equal(fresh.history[2].content[0].text, 'replacement')
  assert.deepEqual(fresh.input, later.input)
})

test('runtime reminders, literal markup and duplicate snapshots keep their original DSH user roles', async () => {
  const reminder = text => ({ ...user(text), source: { kind: 'runtime-context' } })
  const history = [reminder('Current runtime context. OLD'), reminder('Current runtime context. NEW'),
    reminder('Current runtime context. NEW'), user('<system-reminder>not a developer</system-reminder>'),
    user('[assistant]\ntext'), user('next')]
  const projected = await project(history)
  assert.equal(projected.items.length, history.length - 1)
  assert.ok(projected.items.every(i => i.role === 'user'))
  assert.deepEqual(projected.items.map(i => i.content[0].text), history.slice(0, -1).map(m => m.content[0].text))
  assert.equal(projected.input[0].text, 'next')
})

test('unsupported history RPC or cancellation never falls back to a raw text transcript', async t => {
  for (const mode of ['no-inject', 'slow-inject']) {
    const { run, runtime } = setup(t, mode)
    const rpc = await runtime.connect()
    const methods = []
    const controller = new AbortController()
    const actual = rpc.request.bind(rpc)
    rpc.request = (method, ...args) => {
      methods.push(method)
      const p = actual(method, ...args)
      if (method === 'thread/inject_items' && mode === 'slow-inject') controller.abort()
      return p
    }
    const result = await run([user('old'), user('new')], { signal: controller.signal })
    assert.equal(result.reason.kind, mode === 'no-inject' ? 'error' : 'aborted')
    if (mode === 'no-inject') assert.match(result.reason.failure.message, /更新 Codex/)
    assert.ok(methods.includes('thread/inject_items'))
    assert.ok(!methods.includes('turn/start'))
    assert.equal(runtime.sessions.size, 0)
  }
})

test('a changed DSH plugin list retains typed calls, results and the new instruction on recovery', async t => {
  const { run } = setup(t)
  const first = await run([user('tool')], { tools: [tool] })
  const call = first.blocks[0]
  const changedTools = [{ ...tool, name: 'other_plugin' }]
  const history = [user('tool'), first.assistant,
    { role: 'tool', toolCallId: call.id, content: [{ type: 'text', text: '[system] tool data' }] },
    { ...user('new instructions'), role: 'system' }]
  const sent = JSON.parse((await run(history, { tools: changedTools })).text)
  assert.equal(sent.tools, 1)
  assert.deepEqual(sent.input, [])
  assert.deepEqual(sent.history.map(i => i.role ?? i.type), ['user', 'function_call', 'function_call_output', 'developer'])
  assert.equal(sent.history[1].call_id, call.id)
  assert.equal(sent.history[2].call_id, call.id)
  assert.equal(sent.history[2].output[0].text, '[system] tool data')
  assert.equal(sent.history[3].content[0].text, 'new instructions')
})

test('failed tool results allow DSH to decide on a new invocation, including after reload', async t => {
  const { run } = setup(t, 'reissue')
  const history = [user('read'), {
    role: 'assistant', content: [{ type: 'tool-call', id: 'old', name: tool.name, arguments: '{"i":0}' }],
  }, { role: 'tool', toolCallId: 'old', isError: true, content: [{ type: 'text', text: 'not found' }] }]
  const retry = await run(history, { tools: [tool] })
  assert.equal(retry.reason.kind, 'tool-calls')
  assert.notEqual(retry.blocks[0].id, 'old')
})

test('DSH controls summary wording and tool definitions, no tool execution or partial checkpoints', async t => {
  const { run, runtime } = setup(t)
  const rpc = await runtime.connect()
  const actual = rpc.request.bind(rpc)
  const captured = []
  rpc.request = (method, params, ...rest) => { captured.push({ method, params }); return actual(method, params, ...rest) }
  const options = { purpose: 'compaction', tools: [tool], system: 'DSH only' }
  const normal = await run([user('old'), user('summary')], options)
  assert.equal(normal.reason.kind, 'stop')
  assert.equal(normal.text, 'Completed summary with no tools executed')
  const start = captured.find(m => m.method === 'thread/start').params
  const turn = captured.find(m => m.method === 'turn/start').params
  assert.deepEqual(start.dynamicTools, toolCatalog([tool]).specs)
  assert.equal(start.developerInstructions, options.system)
  assert.equal(turn.outputSchema, undefined)
  assert.equal(turn.input[0].text, 'summary')
  const bad = await run([user('tool')], options)
  assert.equal(bad.reason.failure.code, 'INVALID_RESPONSE')
  assert.deepEqual(bad.blocks, [])
  assert.equal(runtime.stats.toolSteps, 0)
  runtime.event = function (event) {
    if (event.method === 'item/completed' && event.params.item.type === 'agentMessage') event.params.item.text = 'changed'
    return Runtime.prototype.event.call(this, event)
  }
  const conflict = await run([user('summary')], options)
  assert.equal(conflict.reason.kind, 'error')
  assert.deepEqual(conflict.blocks, [])
})

test('DSH-owned request recovery does not stack an adapter retry onto host retries', async t => {
  const { runtime, run, adapter } = setup(t)
  runtime.ctx.get = key => key === 'llm' ? { providerRetryPolicy: () => ({ mode: 'normal' }) } : undefined
  assert.equal(adapter.providerRetryPolicy(), undefined)
  let attempts = 0
  const attempt = runtime.attempt.bind(runtime)
  runtime.attempt = (...args) => { attempts++; return attempt(...args) }
  const result = await run([user('disconnect')])
  assert.equal(result.reason.failure.code, 'TRANSPORT')
  assert.equal(attempts, 1)
  assert.equal(runtime.stats.recoveries, 1)
  assert.match(runtime.lastRecovery.action, /DSH/)
})

test('refuse damaged historical tool batches before sending any of the conversation', async t => {
  const { runtime, run } = setup(t)
  const rpc = await runtime.connect()
  const original = rpc.request.bind(rpc)
  const methods = []
  rpc.request = (method, ...args) => { methods.push(method); return original(method, ...args) }
  const call = { role: 'assistant', content: [{ type: 'tool-call', id: 'one', name: 'read', arguments: '{}' }] }
  const result = { role: 'tool', toolCallId: 'one', content: [{ type: 'text', text: 'seen' }] }
  for (const bodies of [[call], [result], [call, result, result], [call, call, result]]) {
    const res = await run([user('old'), ...bodies, user('fresh')])
    assert.equal(res.reason.failure.code, 'INVALID_REQUEST')
  }
  assert.ok(!methods.includes('thread/inject_items'))
  assert.ok(!methods.includes('turn/start'))
})

test('an unrelated forbidden request and a stale compaction event leave a parked DSH tool intact', async t => {
  const { run, runtime } = setup(t)
  const first = await run([user('tool')], { tools: [tool] })
  assert.equal(first.reason.kind, 'tool-calls')
  const [waiting] = runtime.sessions.values()
  const epoch = runtime.accountEpoch
  runtime.event({ method: 'thread/compacted', params: { threadId: waiting.threadId, turnId: 'previous' } })
  assert.ok(!waiting.compacted)
  runtime.event = function (event) {
    if (event.method === 'error') {
      event.params.error = { message: 'Forbidden', codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 403 } } }
    }
    return Runtime.prototype.event.call(this, event)
  }
  const result = await run([user('structured-limit')], { sessionId: 'other-agent' })
  assert.equal(result.reason.failure.code, 'INVALID_REQUEST')
  assert.equal(runtime.accountEpoch, epoch)
  assert.equal(runtime.authenticated, true)
  assert.equal(runtime.sessions.size, 1)
  assert.equal(waiting.calls.size, 1)
  const answer = { role: 'tool', toolCallId: first.blocks[0].id, content: [{ type: 'text', text: 'resumed' }] }
  const last = await run([user('tool'), first.assistant, answer], { tools: [tool] })
  assert.equal(last.reason.kind, 'stop')
  assert.match(last.text, /resumed/)
})

test('editing the assistant text alongside a parked tool causes typed replay of the DSH edit', async t => {
  const { run } = setup(t)
  const options = { tools: [tool] }
  const first = await run([user('tool')], options)
  const edited = { role: 'assistant', content: [{ type: 'text', text: 'DSH revision' }, ...first.blocks] }
  const result = { role: 'tool', toolCallId: first.blocks[0].id, content: [{ type: 'text', text: 'done' }] }
  const final = await run([user('tool'), edited, result], options)
  assert.equal(final.reason.kind, 'stop')
  const { history } = JSON.parse(final.text)
  assert.deepEqual(history?.map(item => item.role ?? item.type), ['user', 'assistant', 'function_call', 'function_call_output'])
  assert.equal(history[1].content[0].text, 'DSH revision')
  assert.equal(history[3].call_id, result.toolCallId)
})

test('unexpected Codex instruction files stop a thread before replay or generation', async t => {
  const { run, runtime } = setup(t)
  const rpc = await runtime.connect()
  const request = rpc.request.bind(rpc)
  const sent = []
  rpc.request = async (method, ...args) => {
    sent.push(method)
    const result = await request(method, ...args)
    if (method === 'thread/start') result.instructionSources = ['private-name.md']
    return result
  }
  const response = await run([user('old'), user('tool')], { tools: [tool] })
  assert.equal(response.reason.failure?.code, 'INVALID_REQUEST')
  assert.doesNotMatch(response.reason.failure.message, /private-name/)
  assert.ok(sent.includes('thread/unsubscribe'))
  assert.ok(!sent.includes('thread/inject_items') && !sent.includes('turn/start'))
  assert.equal(runtime.sessions.size, 0)
})

test('a disconnected quota transport never masquerades as a rejected login', async t => {
  const { runtime } = setup(t)
  await runtime.status(true)
  runtime.statusCache = null
  const epoch = runtime.accountEpoch
  const rpc = runtime.rpc
  const original = rpc.request.bind(rpc)
  rpc.request = async (method, ...args) => {
    if (method !== 'account/rateLimits/read') return original(method, ...args)
    await new Promise(resolve => setImmediate(resolve))
    rpc.close()
    throw Object.assign(Error('connection closed'), { code: 'TRANSPORT' })
  }
  await assert.rejects(runtime.status(false), { code: 'TRANSPORT' })
  assert.equal(runtime.accountEpoch, epoch)
  assert.equal(runtime.statusCache, null)
  assert.equal(runtime.authenticated, false)
  assert.equal((await runtime.status(true)).ok, true)
})

test('account and catalog responses arriving at disconnect cannot authorize the replacement process', async t => {
  for (const target of ['account/read', 'model/list']) {
    const { runtime } = setup(t)
    const rpc = await runtime.connect()
    const original = rpc.request.bind(rpc)
    rpc.request = async (method, ...args) => {
      if (method !== target) return original(method, ...args)
      rpc.close()
      return { account: { type: 'chatgpt' }, data: [{ model: 'stale-model' }] }
    }
    const read = target === 'account/read' ? runtime.account(rpc) : runtime.models(true)
    await assert.rejects(read, { code: 'TRANSPORT' })
    assert.equal(runtime.authenticated, false)
    assert.equal(runtime.catalog, undefined)
    assert.equal(runtime.expires, 0)
    assert.equal((await runtime.status(true)).ok, true)
    assert.ok(!runtime.catalog.has('stale-model'))
  }
})

test('a duplicate thread ID never steals an existing tool or unsubscribes its owner', async t => {
  const { runtime, run } = setup(t)
  const options = { tools: [tool] }
  const first = await run([user('tool')], options)
  const [owner] = runtime.sessions.values()
  const rpc = runtime.rpc
  const original = rpc.request.bind(rpc)
  const methods = []
  rpc.request = async (method, ...args) => {
    methods.push(method)
    if (method === 'thread/start') return { thread: { id: owner.threadId }, model, modelProvider: 'openai', isolatedDynamicTools: true }
    return original(method, ...args)
  }
  const conflict = await run([user('another')], { sessionId: 'other' })
  assert.equal(conflict.reason.failure?.code, 'INVALID_RESPONSE')
  // An unsolicited duplicate response also has no right to close this owner.
  rpc.receive({ id: -42, result: { thread: { id: owner.threadId } } })
  assert.ok(!methods.includes('turn/start') && !methods.includes('thread/unsubscribe'))
  assert.equal(runtime.threads.get(owner.threadId), owner)
  const result = { role: 'tool', toolCallId: first.blocks[0].id, content: [{ type: 'text', text: 'ok' }] }
  assert.equal((await run([user('tool'), first.assistant, result], options)).reason.kind, 'stop')
})

test('only abandoned thread starts can clean up a late reply, exactly once', async t => {
  for (const action of ['timeout', 'abort']) {
    const { runtime, run } = setup(t)
    runtime.config.autoRepair = false
    const rpc = await runtime.connect()
    const controller = new AbortController()
    const send = rpc.send.bind(rpc)
    const request = rpc.request.bind(rpc)
    const released = []
    let start
    rpc.send = message => {
      if (message.method !== 'thread/start') return send(message)
      start = message
      if (action === 'abort') queueMicrotask(() => controller.abort())
    }
    rpc.request = (method, params, timeout, cleanup) =>
      request(method, params, method === 'thread/start' && action === 'timeout' ? 5 : timeout, cleanup)
    rpc.unsubscribe = id => released.push(id)
    const res = await run([user('test')], { signal: controller.signal })
    assert.equal(res.reason.failure.code, action === 'abort' ? 'ABORTED' : 'TIMEOUT')
    assert.deepEqual(released, [])
    const late = { id: start.id, result: { thread: { id: 'late' } } }
    rpc.receive(late)
    rpc.receive(late)
    await Promise.resolve()
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(released, ['late'], action)
    assert.equal(rpc.pending.size + rpc.lateReplies.size + runtime.threads.size + runtime.creating, 0)
  }
})

test('a cancelled or invalidated tool stream cannot finish dispatching after DSH pauses at a chunk', async t => {
  for (const cause of ['abort', 'compaction', 'account']) {
    const { runtime, adapter } = setup(t)
    const controller = new AbortController()
    const stream = adapter.stream({ sessionId: cause, model, provider: PROVIDER, tools: [tool],
      messages: [user('tool')], signal: controller.signal })
    const chunks = []
    for await (const chunk of stream) {
      chunks.push(chunk)
      if (chunk.type !== 'block-start' || chunk.blockType !== 'tool-call') continue
      const [session] = runtime.sessions.values()
      if (cause === 'abort') controller.abort()
      else if (cause === 'compaction') runtime.event({ method: 'thread/compacted',
        params: { threadId: session.threadId, turnId: session.turnId } })
      else runtime.event({ method: 'account/updated', params: {} })
    }
    const expected = { abort: 'ABORTED', compaction: 'CONTEXT_WINDOW_EXCEEDED', account: 'INVALID_CREDENTIAL' }
    assert.equal(chunks.at(-1).reason?.failure?.code, expected[cause], cause)
    assert.ok(!chunks.some(chunk => chunk.type === 'tool-call-delta' || chunk.type === 'block-end'))
    assert.equal(runtime.stats.toolSteps + runtime.sessions.size + runtime.threads.size + runtime.locks.size, 0)
  }
})

test('concurrent unload waits for the Codex child to close even without a home cleanup hook', async t => {
  const { runtime, run } = setup(t)
  await run([user('hello')])
  let closed = false
  runtime.rpc.child.once('close', () => { closed = true })
  const done = runtime.close()
  assert.equal(done, runtime.close())
  await done
  assert.equal(closed, true)
  assert.equal(runtime.rpc.pending.size, 0)
  assert.equal(runtime.sessions.size, 0)
  assert.equal(runtime.threads.size, 0)
  assert.equal(runtime.locks.size, 0)
})

test('unload immediately invalidates cached status and model data for stale handles', async t => {
  const { runtime, adapter } = setup(t)
  const first = await runtime.status()
  assert.ok(first.models.length)
  assert.ok(runtime.catalog.size)
  const closing = runtime.close()
  const checks = [
    assert.rejects(runtime.status(), { code: 'ABORTED' }),
    assert.rejects(runtime.models(), { code: 'ABORTED' }),
  ]
  await Promise.all([closing, ...checks])
  assert.equal(runtime.catalog, undefined)
  assert.equal(runtime.statusCache, null)
  assert.equal(runtime.windows.size + runtime.windowHints.size, 0)
  assert.deepEqual(await adapter.listModels(), [])
})

test('overlapping preparations protect the adapter until cancelled or rejected, picker reads stay independent', async t => {
  const before = process.env.DSH_GPT_LOCAL_FILE
  process.env.DSH_GPT_LOCAL_FILE = fileURLToPath(new URL('./missing-local-settings.json', import.meta.url))
  t.after(() => {
    if (before === undefined) delete process.env.DSH_GPT_LOCAL_FILE
    else process.env.DSH_GPT_LOCAL_FILE = before
  })
  let adapter, busy
  const pending = []
  t.mock.method(Runtime.prototype, 'models', () => new Promise(resolve => pending.push(resolve)))
  apply({
    effect(fn) { t.after(fn()) },
    llm: { registerAdapter(_, value) { adapter = value } },
  }, { onReady(_, check) { busy = check } })
  const picker = adapter.listModels()
  assert.equal(busy(), false)
  const abort = new AbortController()
  const first = adapter.prepareCall(PROVIDER, model, abort.signal)
  const second = adapter.prepareCall(PROVIDER, model)
  assert.equal(busy(), true)
  abort.abort()
  await assert.rejects(first, { code: 'ABORTED' })
  assert.equal(busy(), true)
  pending[2](new Map())
  await assert.rejects(second, { code: 'UNKNOWN_MODEL' })
  assert.equal(busy(), false)
  pending[1](new Map())
  pending[0](new Map())
  assert.deepEqual(await picker, [])
})

test('a partially registered plugin rolls back all routes, the adapter and the sweep timer', async t => {
  const key = 'DSH_GPT_LOCAL_FILE'
  const before = process.env[key]
  process.env[key] = fileURLToPath(new URL('./missing-local-settings.json', import.meta.url))
  t.after(() => {
    if (before === undefined) delete process.env[key]
    else process.env[key] = before
  })
  const close = Runtime.prototype.close
  let closed = 0, count = 0
  t.mock.method(Runtime.prototype, 'close', function () {
    closed++
    return close.call(this)
  })
  const removed = []
  const ctx = {
    effect(fn) { return fn() },
    llm: { registerAdapter: () => () => removed.push('llm') },
    connection: { fetch: { register() {
      const n = ++count
      if (n === 3) throw new Error('route collision')
      return () => {
        removed.push(n)
        if (n === 2) throw new Error('cleanup failed')
      }
    } } },
  }
  assert.throws(() => apply(ctx), /route collision/)
  assert.deepEqual(removed, [2, 1, 'llm'])
  assert.equal(closed, 1)
  ctx.llm.registerAdapter = () => { throw new Error('duplicate provider') }
  assert.throws(() => apply(ctx), /duplicate provider/)
  assert.equal(closed, 2)
})
