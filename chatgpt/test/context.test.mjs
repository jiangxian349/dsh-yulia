import assert from 'node:assert/strict'
import fs, { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { MAX_WINDOW, contextLimits, historyWindow, modelWindows } from '../context.js'
import { saveProxy, settings } from '../deployment.js'
import { createAdapter, PROVIDER, Runtime } from '../index.js'
import { networkControl } from '../network.js'

const model = 'gpt-test'
const user = text => ({ role: 'user', content: [{ type: 'text', text }] })
const metadata = { slug: model, context_window: 272000, max_context_window: 872000, effective_context_window_percent: 95 }
const hint = { effective: 258400, maximum: 828400, percent: 95 }
const manual = contextWindow => ({ contextWindow, contextWindowMode: 'manual' })

function fixture(t, initial = {}) {
  const dir = mkdtempSync(join(process.cwd(), 'context-test-'))
  const file = join(dir, 'settings.json')
  const modelCache = join(dir, 'models_cache.json')
  writeFileSync(file, JSON.stringify(initial))
  writeFileSync(modelCache, JSON.stringify({ identity: 'private', models: [
    { ...metadata, base_instructions: 'sensitive prompt' },
    { ...metadata, slug: 'gpt-other', context_window: 400000, max_context_window: 400000 },
    { ...metadata, slug: 'not-in-catalog' },
  ] }))
  const reload = () => settings({ DSH_GPT_LOCAL_FILE: file })
  const rt = new Runtime({}, reload(), async () => ({
    file: process.execPath, args: [fileURLToPath(new URL('./mock-codex.mjs', import.meta.url))],
    env: { ...process.env, MOCK_MODE: 'context' }, modelCache,
  }))
  t.after(async () => { await rt.close(); rmSync(dir, { recursive: true, force: true }) })
  const adapter = createAdapter(rt)
  const save = contextWindow => networkControl(rt, { action: 'context', contextWindow })
  const resolve = async (id = model) => (await adapter.prepareCall(PROVIDER, id)).model.context.contextWindow
  const run = async (messages, options = {}, handle = adapter) => {
    const blocks = []
    for await (const chunk of handle.stream({ sessionId: 'context', provider: PROVIDER, model, messages, ...options })) {
      if (chunk.type === 'block-end') blocks.push(chunk.block)
      if (chunk.type === 'finish') return { ...chunk, blocks }
    }
    assert.fail('no finish')
  }
  return { file, modelCache, rt, adapter, reload, save, resolve, run, read: () => JSON.parse(readFileSync(file, 'utf8')) }
}

test('model choices, proxy and window edits share the same local file without losing entries', async t => {
  const { adapter, rt, file, save, read, reload } = fixture(t, { custom: true })
  await adapter.listModels()
  assert.equal(rt.visibility.update({ action: 'set', provider: PROVIDER, id: model, visible: false }).ok, true)
  saveProxy(file, { mode: 'direct' })
  assert.equal((await save(256000)).ok, true)
  assert.deepEqual(reload().visibleModels, { [PROVIDER]: ['gpt-other'] })
  assert.equal(rt.visibility.update({ action: 'all' }).ok, true)
  assert.deepEqual(read(), { custom: true, proxy: { mode: 'direct' }, ...manual(256000) })
})

test('brief locks retry the same atomic replacement and lasting locks preserve settings', t => {
  const { file, read } = fixture(t, { custom: true })
  const rename = fs.renameSync
  let attempts = 0, temp
  const lock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to !== file) return rename(from, to)
    temp ??= from
    assert.equal(from, temp)
    const code = ['EPERM', 'EACCES', 'EBUSY'][attempts++]
    if (code) throw Object.assign(new Error('locked'), { code })
    return rename(from, to)
  })
  syncBuiltinESMExports()
  try {
    saveProxy(file, { mode: 'direct' })
    assert.equal(attempts, 4)
    const saved = { custom: true, proxy: { mode: 'direct' } }
    assert.deepEqual(read(), saved)
    for (const [code, expected] of [['EBUSY', 5], ['ENOENT', 1]]) {
      attempts = 0
      lock.mock.mockImplementation((from, to) => {
        if (to !== file) return rename(from, to)
        temp = from
        attempts++
        throw Object.assign(new Error(code), { code })
      })
      assert.throws(() => saveProxy(file, { mode: 'inherit' }), { code })
      assert.equal(attempts, expected)
      assert.equal(fs.existsSync(temp), false)
      assert.deepEqual(read(), saved)
    }
  } finally {
    lock.mock.restore()
    syncBuiltinESMExports()
  }
})

test('a prepared request keeps its window in both directions and cannot overwrite a newer measurement', async t => {
  const { adapter, rt, save, run, resolve } = fixture(t, manual(512000))
  const big = await adapter.prepareCall(PROVIDER, model)
  const start = rt.rpc.request.bind(rt.rpc)
  const sent = []
  rt.rpc.request = (method, params, ...args) => {
    if (method === 'thread/start') sent.push(params.config?.model_context_window)
    return start(method, params, ...args)
  }
  await save(64000)
  const small = await adapter.prepareCall(PROVIDER, model)
  assert.equal(big.model.context.contextWindow, 512000)
  assert.equal(small.model.context.contextWindow, 64000)
  const prompt = [user('A'.repeat(235000))]
  const first = await run(prompt, {}, big)
  assert.equal(first.reason.kind, 'stop')
  assert.equal(first.replayState.response.codexWindow, 512000)
  assert.equal(rt.lastContext.advertised, 512000)
  assert.equal(rt.contextSettings().measured, undefined)
  await save(512000)
  assert.equal((await run(prompt, {}, small)).reason.failure.code, 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(await resolve(), 512000)
  assert.deepEqual(sent, [538948, 67369])
})

test('a late reply from an old window cannot shrink the current window or overwrite its replay value', async t => {
  const { adapter, rt, save, run } = fixture(t, manual(64000))
  const small = await adapter.prepareCall(PROVIDER, model)
  await save(512000)
  const fresh = await adapter.prepareCall(PROVIDER, model)
  await run([user('new')], { sessionId: 'fresh' }, fresh)
  const old = await run([user('older')], { sessionId: 'old' }, small)
  assert.equal(old.replayState.response.codexWindow, 64000)
  assert.equal(rt.contextSettings().advertised, 512000)
  assert.equal(rt.contextSettings().measured, 512000)
})

test('pending tool results use the original turn budget after a later settings change', async t => {
  const { adapter, rt, save, run } = fixture(t, manual(512000))
  const prepared = await adapter.prepareCall(PROVIDER, model)
  await save(64000)
  const messages = [user('tool')]
  const tools = [{ name: 'echo', parameters: { type: 'object', properties: {} } }]
  const first = await run(messages, { tools }, prepared)
  const thread = [...rt.sessions.values()][0]
  const call = first.blocks.find(b => b.type === 'tool-call')
  messages.push({ role: 'assistant', content: first.blocks },
    { role: 'tool', source: { callId: call.id }, content: [{ type: 'text', text: 'A'.repeat(235000) }] })
  assert.equal((await run(messages, { tools })).reason.kind, 'stop')
  assert.equal([...rt.sessions.values()][0], thread)
  assert.equal(rt.lastContext.advertised, 512000)
  assert.equal(rt.contextSettings().advertised, 64000)
})

test('a stale replay or measured window cannot override a smaller current model maximum', async t => {
  const { rt, resolve, run } = fixture(t)
  await resolve()
  const smaller = { ...hint, maximum: 400000 }
  rt.windowHints.set(model, smaller)
  const messages = [user('old'), {
    role: 'assistant', content: [{ type: 'text', text: 'answer' }],
    source: { model, provider: PROVIDER, replayState: { response: { codexWindow: 828400 } } },
  }, user('A'.repeat(1520000))]
  const original = rt.rpc.request.bind(rt.rpc)
  let turns = 0
  rt.rpc.request = (method, ...args) => {
    if (method === 'turn/start') turns++
    return original(method, ...args)
  }
  assert.ok(rt.limits(model, undefined, messages).input <= smaller.maximum)
  assert.equal((await run(messages)).reason.failure.code, 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(turns, 0)
  rt.windows.set(model, 828400)
  assert.ok((await resolve()) <= smaller.maximum)
  assert.ok(rt.limits(model).input <= smaller.maximum)
})

test('settings reflect the newly prepared model before a message and retain known caps with partial metadata', async t => {
  const { rt, resolve, save, modelCache } = fixture(t, manual(512000))
  assert.equal(await resolve('gpt-other'), 380000)
  const settings = (await networkControl(rt, { action: 'read' })).contextSettings
  assert.equal(settings.model, 'gpt-other')
  assert.equal(settings.advertised, 380000)
  assert.equal(settings.byModel[model].advertised, 512000)
  assert.equal(settings.byModel['gpt-other'].maximum, 380000)
  writeFileSync(modelCache, JSON.stringify({ models: [metadata] }))
  await rt.models(true)
  assert.equal(rt.contextSettings().catalogMaximum, 828400)
  await assert.rejects(save(2000000), /上下文窗口/)
  assert.equal(await resolve('gpt-other'), 512000)
})

test('a prepared window cannot cross logins or disturb the new account on the same DSH session', async t => {
  const { adapter, rt, run } = fixture(t, manual(512000))
  const previous = await adapter.prepareCall(PROVIDER, model)
  rt.event({ method: 'account/updated', params: { authMode: null } })
  const current = await adapter.prepareCall(PROVIDER, model)
  assert.equal((await run([user('current account')], {}, current)).reason.kind, 'stop')
  const thread = [...rt.sessions.values()][0]
  assert.equal((await run([user('stale')], {}, previous)).reason.failure.code, 'INVALID_CREDENTIAL')
  assert.equal(rt.authenticated, true)
  assert.equal([...rt.sessions.values()][0], thread)
  assert.ok(!thread.closed)
  assert.equal(rt.stats.failed, 0)
  assert.equal(rt.lastFailure, undefined)
})

test('a measurement belongs to its original override, including when capacity is raised', async t => {
  const { modelCache, rt, resolve, run } = fixture(t, manual(512000))
  writeFileSync(modelCache, JSON.stringify({ models: [{ ...metadata, context_window: 64000, max_context_window: 80000 }] }))
  assert.equal(await resolve(), 76000)
  assert.equal((await run([user('small')])).reason.kind, 'stop')
  assert.equal(rt.windows.get(model), 76000)
  writeFileSync(modelCache, JSON.stringify({ models: [metadata] }))
  await rt.models(true)
  assert.equal(await resolve(), 512000)
  assert.equal((await run([user('a'.repeat(325000))])).reason.kind, 'stop')
})

test('queued and rebuilt requests recheck a tighter model cap at admission', async t => {
  for (const queued of [true, false]) {
    const { modelCache, rt, adapter, run } = fixture(t, manual(512000))
    Object.assign(rt.config, { maxThreads: 1, queueTimeoutMs: 1200 })
    const handle = await adapter.prepareCall(PROVIDER, model)
    const tools = [{ name: 'echo', parameters: { type: 'object' } }]
    const first = await run([user('tool')], { tools }, handle)
    assert.equal(first.reason.kind, 'tool-calls')
    const call = first.blocks.find(b => b.type === 'tool-call')
    const result = { role: 'tool', toolCallId: call.id, content: [{ type: 'text', text: 'ok' }] }
    const batch = [user('tool'), { role: 'assistant', content: first.blocks }, result]
    const pending = queued && run([user('汉'.repeat(90000))], { sessionId: 'queued' }, handle)
    if (queued) {
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(rt.waiting.size, 1)
    }
    writeFileSync(modelCache, JSON.stringify({ models: [{ ...metadata, context_window: 64000, max_context_window: 64000 }] }))
    await rt.models(true)
    const starts = []
    const original = rt.rpc.request.bind(rt.rpc)
    rt.rpc.request = (method, params, ...rest) => {
      if (method === 'thread/start') starts.push(params.config.model_context_window)
      return original(method, params, ...rest)
    }
    if (!queued) {
      result.content[0].text = '汉'.repeat(90000)
      batch.push({ ...user('reminder'), source: { kind: 'runtime-context' } })
    }
    const after = await run(batch, { tools }, handle)
    if (queued) assert.equal(after.reason.kind, 'stop')
    assert.equal((queued ? await pending : after).reason.failure?.code, 'CONTEXT_WINDOW_EXCEEDED')
    assert.deepEqual(starts, [64000])
  }
})

test('a newly lowered model maximum constrains previous handles even when the saved preference is larger', async t => {
  const { adapter, rt, modelCache, run } = fixture(t, manual(512000))
  const prepared = await adapter.prepareCall(PROVIDER, model)
  writeFileSync(modelCache, JSON.stringify({ models: [
    { ...metadata, context_window: 64000, max_context_window: 64000, effective_context_window_percent: 100 },
  ] }))
  await rt.models(true)
  const result = await run([user('A'.repeat(235000))], {}, prepared)
  assert.equal(result.reason.failure.code, 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(rt.contextSettings().advertised, 64000)
})

test('cached capacity uses only numeric metadata for exact catalog models, with safe fallbacks', async t => {
  const { modelCache, rt, resolve } = fixture(t)
  assert.equal(await resolve(), 258400)
  assert.equal(await resolve('gpt-other'), 380000)
  assert.deepEqual(rt.windowHints.get(model), hint)
  assert.equal(rt.windowHints.has('not-in-catalog'), false)
  const info = await rt.status(false)
  assert.equal(info.contextSettings.catalogMaximum, 828400)
  assert.doesNotMatch(JSON.stringify(info), /sensitive|private|models_cache|not-in-catalog/)
  for (const text of ['{broken', '{}', '{"models":[null,{"slug":"gpt-test","context_window":"800000"}]}']) {
    writeFileSync(modelCache, text)
    assert.equal((await modelWindows(modelCache, rt.catalog)).size, 0)
  }
  await rt.models(true)
  assert.equal(await resolve(), 128000)
  rt.event({ method: 'account/updated', params: {} })
  assert.equal(rt.windowHints.size, 0)
})

test('manual settings account for the model percentage once, bound input, and respect observed limits', () => {
  assert.deepEqual(contextLimits(manual(512000), undefined, undefined, hint),
    { advertised: 512000, input: 512000, override: 538948 })
  assert.equal(contextLimits(manual(800000), 450000, undefined, hint).advertised, 450000)
  assert.equal(contextLimits(manual(999999), undefined, undefined, hint).override, 872000)
  assert.equal(contextLimits(manual(999999), undefined, undefined, hint).advertised, 828400)
  assert.equal(contextLimits(manual(128000), undefined, 31000, hint).input, 97000)
  assert.equal(contextLimits({ contextWindow: 800000 }, undefined, undefined, hint).advertised, 258400)
  for (const n of [64000, 128000, 256000, 272000, 512000, 732481, 800000, 828400]) {
    const { override, advertised } = contextLimits(manual(n), undefined, undefined, hint)
    assert.equal(Math.floor(override * 95 / 100), n)
    assert.equal(advertised, n)
  }
})

test('the setting survives reload, preserves unrelated settings, and clears both keys on reset', async t => {
  const extras = { proxy: { mode: 'inherit' }, maxThreads: 4, extra: 'kept' }
  const { rt, save, resolve, read, reload } = fixture(t, { ...extras, contextWindow: 88000 })
  assert.equal(await resolve(), 88000)
  assert.equal(rt.contextSettings().mode, 'ceiling')
  const result = await networkControl(rt, { action: 'context', contextWindow: 512000,
    codexBinary: 'ignored', proxy: { mode: 'direct' }, contextWindowMode: 'ignored' })
  assert.equal(result.contextSettings.advertised, 512000)
  assert.deepEqual(read(), { ...extras, ...manual(512000) })
  assert.equal(reload().contextWindowMode, 'manual')
  assert.equal(reload().contextWindow, 512000)
  assert.equal(await resolve('gpt-other'), 380000)
  assert.equal(await resolve(), 512000)
  assert.equal((await save(null)).contextSettings.mode, 'auto')
  assert.equal(await resolve(), 258400)
  assert.deepEqual(read(), extras)
  assert.equal(reload().contextWindow, undefined)
})

test('bad settings and failed writes never change the live configuration or lose a measured value', async t => {
  const { rt, read, resolve, file, save } = fixture(t)
  await resolve()
  rt.windows.set(model, 258400)
  for (const invalid of [undefined, 0, -2, 0.5, 828401, 10000001, Infinity, NaN, '512000', true, {}, []]) {
    await assert.rejects(save(invalid), /上下文窗口/)
  }
  assert.deepEqual(read(), {})
  rt.locks.add('running')
  await assert.rejects(save(512000), /正在生成/)
  rt.locks.clear()
  writeFileSync(file, '{bad')
  await assert.rejects(save(512000), /无法保存/)
  assert.equal(rt.windows.get(model), 258400)
  assert.equal(rt.config.contextWindow, undefined)
  assert.equal(readFileSync(file, 'utf8'), '{bad')
})

test('changing the window recreates the thread on the next request with DSH history and no stale override', async t => {
  const { rt, resolve, save, run } = fixture(t)
  await resolve()
  const server = rt.rpc
  const request = server.request.bind(server)
  const settings = []
  server.request = (method, params, ...rest) => {
    if (method === 'thread/start') settings.push(params.config)
    return request(method, params, ...rest)
  }
  const messages = [user('original question')]
  for (const [target, expected, observed] of [[undefined,258400,258400],[512000,512000,512000],[null,258400,258400]]) {
    if (target !== undefined) await save(target)
    assert.equal(await resolve(), expected)
    const { blocks, replayState, reason } = await run(messages)
    assert.equal(reason.kind, 'stop')
    assert.equal(replayState.response.codexWindow, observed)
    assert.equal(await resolve(), expected)
    assert.equal(rt.rpc, server)
    const sent = JSON.parse(blocks.find(b => b.type === 'text').text)
    assert.equal(target === undefined ? sent.input[0].text : sent.history[0].content[0].text, 'original question')
    messages.push({ role: 'assistant', source: { provider: PROVIDER, model, replayState }, content: blocks }, user('continue'))
  }
  assert.deepEqual(settings.map(s => s.model_context_window), [undefined, 538948, undefined])
  assert.ok(settings.every(s => s.model_auto_compact_token_limit === MAX_WINDOW))
  assert.equal(historyWindow(messages, PROVIDER, model, 538948), 512000)
  assert.equal(historyWindow(messages, PROVIDER, model), 258400)
  assert.equal(historyWindow(messages, PROVIDER, model, 123456), undefined)
})

test('manual input budget works on the very first request and still enforces smaller windows', async t => {
  const { resolve, run, save } = fixture(t)
  const messages = [user('汉'.repeat(120000))]
  await resolve()
  await save(64000)
  assert.equal((await run(messages)).reason.failure.code, 'CONTEXT_WINDOW_EXCEEDED')
  await save(512000)
  assert.equal((await run(messages)).reason.kind, 'stop')
})

test('window edits cannot break the pending tool result in a live thread', async t => {
  const { rt, resolve, run, save, modelCache } = fixture(t, manual(256000))
  await resolve()
  const messages = [user('tool')]
  const tools = [{ name: 'echo', parameters: { type: 'object', properties: {} } }]
  const first = await run(messages, { tools })
  assert.equal(first.reason.kind, 'tool-calls')
  await assert.rejects(save(512000), /工具回传/)
  const thread = [...rt.sessions.values()][0]
  writeFileSync(modelCache, '{}')
  await rt.models(true)
  const call = first.blocks.find(b => b.type === 'tool-call')
  messages.push({ role: 'assistant', content: first.blocks },
    { role: 'tool', source: { callId: call.id }, content: [{ type: 'text', text: 'ok' }] })
  assert.equal((await run(messages, { tools })).reason.kind, 'stop')
  assert.equal([...rt.sessions.values()][0], thread)
  writeFileSync(modelCache, JSON.stringify({ models: [metadata] }))
  await rt.models(true)
  await save(512000)
  assert.equal(await resolve(), 512000)
})

test('DSH message estimates and explicit output reserve govern adapter pressure, including replay', async t => {
  const { rt, run } = fixture(t, manual(128000))
  const observed = []
  const meter = { estimateMessage(msg) {
    observed.push(msg.role)
    return msg.content[0].text === 'expensive' ? 120000 : 1
  } }
  rt.ctx.get = key => key === 'tokenMeter' ? meter : undefined
  const messages = [user('normal'), { role: 'assistant', content: [{ type: 'text', text: 'answer' }] }, user('expensive')]
  const good = await run(messages, { system: 'head', maxTokens: 7000 })
  assert.equal(good.reason.kind, 'stop')
  assert.deepEqual(observed, ['system', 'user', 'assistant', 'user'])
  assert.equal(rt.lastContext.budget, 121000)
  const bad = await run(messages, { system: 'head', maxTokens: 8000 })
  assert.equal(bad.reason.failure.code, 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(rt.sessions.size, 0)
})

test('compaction hints follow the installed host and exact provider/model overrides without changing them', async t => {
  const { rt, resolve } = fixture(t)
  const config = { auto: true, headroomTokens: 65536, thresholdRatio: 0.8, retainRatio: 0.16, modelPolicies: [
    { provider: 'other', model, headroomTokens: 512 },
    { provider: PROVIDER, model: 'gpt-other', headroomTokens: 4096, retainTokens: 1000 },
  ] }
  const saved = structuredClone(config)
  rt.ctx.get = name => name === 'compaction' ? { config } : undefined
  await resolve()
  const { byModel } = rt.contextSettings()
  assert.deepEqual(byModel[model].compaction, { headroom: 65536, ratio: 0.8, fraction: 0.16 })
  assert.deepEqual(byModel['gpt-other'].compaction, { headroom: 4096, ratio: 0.8, retain: 1000 })
  assert.deepEqual(config, saved)
  config.retainTail = false
  config.modelPolicies[1].retainTail = true
  const checkpoint = rt.contextSettings().byModel
  assert.deepEqual(checkpoint[model].compaction, { headroom: 65536, ratio: 0.8, retain: 0 })
  assert.deepEqual(checkpoint['gpt-other'].compaction, { headroom: 4096, ratio: 0.8, retain: 1000 })
  config.minSummaryTokens = 16384
  assert.equal(rt.contextSettings().byModel[model].compaction.summaryRoom, undefined)
  assert.equal(rt.contextSettings().byModel['gpt-other'].compaction.summaryRoom, 21846)
  config.modelPolicies[1].minSummaryTokens = 100000
  assert.equal(rt.contextSettings().byModel['gpt-other'].compaction.summaryRoom, 132768)
  config.modelPolicies[1].summarizationProvider = 'separate'
  assert.equal(rt.contextSettings().byModel['gpt-other'].compaction.summaryRoom, undefined)
  config.auto = false
  assert.equal(rt.contextSettings().compaction, undefined)
})
