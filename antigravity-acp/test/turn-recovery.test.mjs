import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tmp = mkdtempSync(join(tmpdir(), 'acp-turn-recovery-'))
process.env.DSH_AGY_ACP_COMMAND = 'node "mock-agy-acp.mjs"'
process.env.DSH_AGY_LOCAL_FILE = join(tmp, 'no-config.json')
process.env.DSH_AGY_SESSION_STORE = join(tmp, 'store.json')
process.env.DSH_AGY_WARMUP = '0'

// Keep the public provider API unchanged. This probe never calls start().
const file = new URL('../index.js', import.meta.url)
const code = readFileSync(file, 'utf8').replace(/from '(\.{1,2}\/[^']+)'/g,
  (_, name) => "from '" + new URL(name, file).href + "'") + '\nexport { Runtime, createAdapter, continuationResults, permissionOutcome }\n'
const { Runtime, createAdapter, continuationResults, permissionOutcome } = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'))
test.after(() => rmSync(tmp, { recursive: true, force: true }))
const runtime = () => {
  const rt = new Runtime({ logger: { info() {} } }, { id: 'test', provider: 'fake', staticModels: true })
  Object.defineProperty(rt, 'store', { value: new Map() })
  return rt
}

test('ACP prepare counters release on cancellation and lookup failure', async t => {
  const rt = runtime()
  t.after(() => rt.stop())
  const adapter = createAdapter(rt)
  const pending = []
  adapter.resolveModel = () => new Promise((resolve, reject) => pending.push({ resolve, reject }))
  const ctl = new AbortController()
  const first = adapter.prepareCall('fake', 'one', ctl.signal)
  const second = adapter.prepareCall('fake', 'two')
  assert.equal(rt.preparing, 2)
  ctl.abort()
  await assert.rejects(first, { code: 'ABORTED' })
  assert.equal(rt.preparing, 1)
  pending[0].reject(Error('late response'))
  pending[1].reject(Error('lookup failed'))
  await assert.rejects(second, /lookup failed/)
  await assert.rejects(adapter.prepareCall('fake', 'third', ctl.signal), { code: 'ABORTED' })
  assert.equal(pending.length, 2)
  assert.equal(rt.preparing, 0)
})

test('permissions only apply to the live prompt and a recognized, single-use option', () => {
  const c = { sessionId: 's', activeTurn: 4, generation: 7, refusals: [] }
  const params = { sessionId: 's', toolCall: { toolName: 'search_web' }, options: [
    {kind:'allow_always',optionId:'all'}, {kind:'allow_once',optionId:'once'}, {kind:'reject_once',optionId:'no'},
  ] }
  assert.equal(permissionOutcome(c, params).optionId, 'once')
  for (const owner of [undefined, {...c, activeTurn:undefined}, {...c, confirmedPrompt:7}, {...c, disposed:true},
    {...c, sessionId:'x'}, {...c, failed:Error('gone')}]) assert.equal(permissionOutcome(owner, params).optionId, 'no')
  for (const name of [['search_web'], {toString:null}, 'not_search_web']) {
    assert.equal(permissionOutcome(c, {...params, toolCall:{toolName:name}}).optionId, 'no')
  }
  for (const options of [{}, null, [null], [{kind:'allow_always',optionId:'all'}]]) {
    assert.equal(permissionOutcome(c,{...params, options}).outcome, 'cancelled')
  }
})

test('front exit settles calls, retries, awaiters and readers once, then allows a full replay', async () => {
  const rt = runtime()
  const c = rt.conversationFor({sessionId: 'gone'})
  c.reservations--
  c.sessionId = 'old'
  c.activeTurn = c.epoch = 9
  c.baseline = [1,2]
  c.recent.set('previous', {})
  c.ready.set('waiting', {})
  rt.store.set(rt.persistedKey(c.key), {sessionId: 'old'})
  const responses = []
  const respond = result => responses.push(result)
  c.onTool('read', {}, respond, 'A')
  c.onTool('read', {}, respond, 'A')
  c.onTool('write', {}, respond, 'B')
  const ids = [...c.openCalls.keys()]
  for (const call of c.openCalls.values()) call.announced = true
  c.onTool('dsh_await_result', {call_id: ids[0]}, respond)
  const pending = assert.rejects(c.next(), /gone/)
  const generation = c.generation
  c.fail(new Error('gone'))
  c.fail(new Error('gone'))
  await pending
  assert.ok(c.generation > generation)
  assert.equal(responses.length, 4)
  assert.ok(responses.every(p => p.isError))
  assert.equal(c.busy, false)
  assert.equal(c.sessionId, undefined)
  assert.equal(c.settle, undefined)
  assert.equal(c.lastMessageId, undefined)
  assert.equal(rt.store.has(rt.persistedKey(c.key)), false)
  for (const table of [c.openCalls, c.awaiters, c.openByRequest, c.ready, c.recent]) assert.equal(table.size, 0)
  assert.equal(continuationResults(ids.map(id => ({role:'tool',toolCallId: id, content:[]})), c), undefined)
  clearInterval(rt.sweeper)
})

test('EOF before or after the prompt microtask preserves only an acknowledged end_turn', async () => {
  for (const delayed of [true, false]) for (const complete of [true, false]) {
    const rt = runtime()
    const c = rt.conversationFor({sessionId: 'end'})
    let acknowledge
    c.sessionId = 'local'
    c.streaming = true
    c.link = { agentVersion:'1.6.0', notify() {}, unregister() {}, request(_method, _params, _timeout, ack) {
      return new Promise(resolve => { acknowledge = value => { ack(value); resolve(value) } })
    } }
    await c.beginTurn()
    const generation = c.generation
    const pending = c.requestPrompt([], 0).then(value => {
      if (c.generation === generation) c.finishPrompt(value, generation)
    })
    const update = text => c.onUpdate({sessionUpdate:'agent_message_chunk', messageId:'m', content:{type:'text',text}})
    update('hello')
    const chunks = (await c.next()).chunks
    update(' world')
    acknowledge({stopReason: complete ? 'end_turn' : 'max_tokens'})
    update(' must not cross the prompt reply')
    if (delayed) await pending
    const draining = c.detachCompleted()
    assert.equal(draining, complete)
    if (!draining) c.fail(new Error('lost'))
    await pending
    if (complete) {
      chunks.push(...(await c.next()).chunks, ...(await c.next()).chunks)
      assert.equal(chunks.filter(e=>e.type==='text-delta').map(e=>e.text).join(''), 'hello world')
      assert.equal(chunks.at(-1).block.text, 'hello world')
      assert.equal((await c.next()).kind, 'done')
    } else await assert.rejects(c.next(), /lost/)
    assert.equal(c.sessionId, undefined)
    await c.close()
    await assert.rejects(c.next(), /aborted/)
    clearInterval(rt.sweeper)
  }
})

test('native progress retains bounded labels and drops irrelevant or malformed payloads', async () => {
  const rt = runtime()
  const c = rt.conversationFor({sessionId:'metadata'})
  c.activeTurn = await c.beginTurn()
  const data = 'x'.repeat(256 * 1024)
  c.onUpdate({sessionUpdate:'agent_message_chunk', content:{type:'text',text:{}}})
  for (let i=0; i<600; i++) {
    c.onUpdate({ sessionUpdate:'tool_call', toolCallId:String(i), toolName:'mock', args:{data}, title:data })
  }
  c.onUpdate({sessionUpdate:'tool_call', toolCallId:'x', name:'search_web', args:{query:'needle',data}})
  assert.equal(c.toolCallMeta.size, 512)
  for (const meta of c.toolCallMeta.values()) {
    assert.equal(meta.args?.data, undefined)
    assert.ok((meta.title?.length ?? 0) <= 192)
  }
  assert.deepEqual(c.toolCallMeta.get('x').args, { query:'needle' })
  assert.ok(c.builtinCalls.length <= 64)
  c.cancelTurn()
  clearInterval(rt.sweeper)
})

test('eager consumption cannot grow a live assistant block without limit', async () => {
  const rt = runtime()
  const c = rt.conversationFor({sessionId:'huge'})
  c.activeTurn = await c.beginTurn()
  const piece = 'x'.repeat(256 * 1024)
  for (let i = 0; i <= 256; i++) {
    const event = c.next()
    c.onUpdate({sessionUpdate:'agent_message_chunk', messageId:'m', content:{type:'text',text:piece}})
    const data = await event
    assert.equal(data.kind, i === 256 ? 'error' : 'chunks')
  }
  assert.equal(c.activeTurn, undefined)
  assert.equal(c.text.text.length + c.queuedText + c.queue.length, 0)
  clearInterval(rt.sweeper)
})

test('cancelling a queued request cannot clear the owner stream or permit its eviction', async () => {
  const rt = runtime()
  const opts = {sessionId: 'lock', messages: [], tools: []}
  const owner = rt.conversationFor(opts)
  const release = await rt.lock(owner.key)
  owner.streaming = true
  try {
    const others = Array.from({ length: 40 }, () => new AbortController())
    const work = others.map(async signal => {
      const result = []
      for await (const item of rt.stream({ ...opts, signal: signal.signal })) result.push(item)
      return result.at(-1)?.reason?.kind
    })
    assert.equal(owner.reservations, 41)
    for (const c of others) c.abort()
    assert.deepEqual(await Promise.all(work), Array(40).fill('aborted'))
    assert.equal(owner.streaming, true)
    assert.equal(owner.busy, true)
    assert.equal(owner.reservations, 1)
  } finally {
    owner.streaming = false
    owner.reservations--
    release()
    clearInterval(rt.sweeper)
  }
  await Promise.all(rt.locks.values())
  assert.equal(owner.busy, false)
  assert.equal(rt.locks.size, 0)
})


// Exercise the actual async generators, with only the upstream transport
// replaced. Hold the event loop open while production settle timers are unref'd.
function mockStream(t) {
  const rt = runtime()
  const guard = setTimeout(() => { throw Error('offline stream timeout') }, 5000)
  const prompts = [], notices = []
  let complete
  let ready, nextReady
  const started = new Promise(resolve => { ready = resolve })
  const secondStarted = new Promise(resolve => { nextReady = resolve })
  rt.link = {
    alive: true, epoch: 1, agentVersion: '1.6.0', unregister() {},
    notify(method) {
      notices.push(method)
      if (method === 'session/cancel') complete?.({ stopReason: 'cancelled' })
    },
    async request(method, params, timeout, ack) {
      if (method !== 'session/prompt') return {}
      prompts.push(params.prompt)
      return new Promise(resolve => {
        complete = result => { ack?.(result); resolve(result) }
        if (prompts.length === 1) ready()
        else if (prompts.length === 2) nextReady()
      })
    },
  }
  rt.ensureReachable = rt.configure = async () => {}
  rt.ensureSession = async c => { c.sessionId = 'test'; c.linkEpoch = 1 }
  const opts = {
    model: 'test', purpose: 'main', sessionId: 'offline',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'question' }] }],
    tools: ['first', 'second'].map(name => ({ name, parameters: { type: 'object' } })),
  }
  t.after(async () => { clearTimeout(guard); await rt.stop() })
  return { rt, opts, prompts, notices, started, secondStarted, finish: reason => complete({ stopReason: reason }) }
}

async function collectStream(iterator, head) {
  const chunks = head ? [head] : []
  for await (const chunk of iterator) chunks.push(chunk)
  return { reason: chunks.at(-1).reason, calls: chunks.filter(c => c.block?.type === 'tool-call').map(c => c.block) }
}

test('only published calls are due even when the reader pauses past the settle window', async t => {
  const { rt, opts, started, notices } = mockStream(t)
  const stream = rt.stream(opts)
  const first = stream.next()
  await started
  const c = rt.conversations.get('offline:main')
  const replies = []
  c.onTool('first', {}, result => replies.push(result), 1)
  const { value } = await first
  assert.equal(value.type, 'block-start')
  c.onTool('second', {}, result => replies.push(result), 2)
  await new Promise(resolve => setTimeout(resolve, 155))
  const a = await collectStream(stream, value)
  assert.deepEqual(a.calls.map(b => b.name), ['first'])
  const messages = [...opts.messages, { role: 'assistant', content: a.calls },
    { role: 'tool', toolCallId: a.calls[0].id, content: [{ type: 'text', text: 'result 1' }] }]
  const b = await collectStream(rt.stream({ ...opts, messages }))
  assert.equal(b.reason.kind, 'tool-calls')
  assert.deepEqual(b.calls.map(block => block.name), ['second'])
  assert.equal(replies[0].content[0].text, 'result 1')
  assert.equal(notices.includes('session/cancel'), false)
})


test('upstream cancellation cannot trigger the empty-answer prompt', async t => {
  for (const reason of ['cancelled', 'canceled']) {
    const { rt, opts, started, finish, prompts } = mockStream(t)
    const turn = collectStream(rt.stream(opts))
    await started
    finish(reason)
    assert.equal((await turn).reason.kind, 'aborted')
    assert.equal(prompts.length, 1)
  }
})


test('early iterator close and cancellation after a handoff settle all callers exactly once', async t => {
  for (const point of ['start', 'finish', 'returned']) {
    const { rt, opts, started, notices } = mockStream(t)
    const controller = new AbortController()
    const it = rt.stream({ ...opts, signal: controller.signal })
    let chunk = it.next()
    await started
    const c = rt.conversations.get('offline:main')
    const replies = []
    c.onTool('first', {}, value => replies.push(value), 1)
    assert.equal((await chunk).value.type, 'block-start')
    if (point === 'start') await it.return()
    else {
      while ((chunk = await it.next()).value?.type !== 'finish') assert.ok(!chunk.done)
      assert.equal(chunk.value.reason.kind, 'tool-calls')
      assert.equal(c.streaming, false)
      assert.equal(c.reservations, 0)
      if (point === 'returned') assert.ok((await it.next()).done)
      controller.abort()
    }
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(rt.locks.size + c.openCalls.size + c.pendingToolRequests, 0)
    assert.equal(c.watchdog, undefined)
    assert.equal(c.busy, false)
    assert.deepEqual(replies.map(r => r.isError), [true])
    assert.deepEqual(notices, ['session/cancel'])
    await it.return()
  }
})

test('a terminal upstream answer releases unconsumed MCP calls, leaving capacity for the next request', async t => {
  const { rt, opts, started, finish } = mockStream(t)
  const run = collectStream(rt.stream(opts))
  await started
  const c = rt.conversations.get('offline:main')
  const replies = []
  c.onTool('first', {}, value => replies.push(value), 1)
  c.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type:'text', text:'done' } })
  finish('end_turn')
  assert.equal((await run).reason.kind, 'stop')
  assert.equal(c.busy, false)
  assert.equal(c.pendingToolRequests + c.openByRequest.size + c.openCalls.size, 0)
  assert.deepEqual(replies.map(r => r.isError), [true])
})


test('abort during first replay releases the lock without sending the eventually loaded image', async t => {
  const { rt, opts, prompts } = mockStream(t)
  const controller = new AbortController()
  const start = Promise.withResolvers()
  const image = Promise.withResolvers()
  rt.attachments = { readImage() { start.resolve(); return image.promise } }
  opts.messages[0].content.push({ type: 'image', attachment: { key: 'test' } })
  const result = collectStream(rt.stream({ ...opts, signal: controller.signal }))
  await start.promise
  controller.abort()
  try {
    const timeout = new Promise(resolve => setTimeout(resolve, 400, null).unref())
    assert.equal((await Promise.race([result, timeout]))?.reason.kind, 'aborted')
    assert.equal(rt.locks.size, 0)
  } finally {
    image.resolve({ bytes: Buffer.from('fixture') })
  }
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(prompts.length, 0)
})

test('trailing untagged frames delay reuse and retired late IDs stay fenced', async t => {
  const { rt, opts, started, finish } = mockStream(t)
  const first = collectStream(rt.stream(opts))
  await started
  const c = rt.conversations.get('offline:main')
  const update = (text, messageId) => c.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text }, messageId })
  update('initial')
  finish('end_turn')
  update('tail', 'late-only')
  assert.equal((await first).reason.kind, 'stop')
  const before = c.lastUpdateAt
  await new Promise(resolve => setTimeout(resolve, 15))
  update('another tail')
  assert.ok(c.lastUpdateAt > before)
  assert.equal(c.needsQuiet, true)
  assert.equal(c.messageFence.accept('late-only', true), false)
})


test('quiet drain starts at cancellation acknowledgement, even on a tagged stream', async t => {
  const { rt, opts, started, finish } = mockStream(t)
  const ctl = new AbortController()
  rt.link.notify = () => {}
  const first = collectStream(rt.stream({ ...opts, signal: ctl.signal }))
  await started
  const c = rt.conversations.get('offline:main')
  ctl.abort()
  assert.equal((await first).reason.kind, 'aborted')
  const pending = c.inflight
  c.lastUpdateAt = 0
  finish('cancelled')
  await pending
  assert.ok(c.lastUpdateAt > 0 && c.needsQuiet)
})


test('a late cancelled resume cannot close the same ID acquired by a new attempt', async () => {
  const rt = runtime()
  rt.isLocal = true
  rt.port = 9999
  const requests = []
  const closed = []
  rt.link = {
    alive: true, epoch: 1, agentVersion: '1.6.0', start() {},
    listeners: new Map(), resuming: new Map(),
    register(id, c) { this.listeners.set(id, c) },
    unregister(id) { this.listeners.delete(id) },
    async request(method, params) {
      if (method === 'session/resume') {
        const gate = Promise.withResolvers()
        requests.push(gate)
        return gate.promise
      }
      if (method === 'session/close') closed.push(params.sessionId)
      return { sessionId: 'unexpected' }
    },
  }
  const c = rt.conversationFor({ sessionId: 'race' })
  const key = rt.persistedKey(c.key)
  rt.store.set(key, { sessionId: 'saved', baseline: [] })
  const old = assert.rejects(rt.ensureSession(c, []), /aborted/)
  await new Promise(resolve => setImmediate(resolve))
  c.cancelTurn()
  const current = rt.ensureSession(c, [])
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(requests.length, 2)
  requests[1].resolve({ sessionId: 'saved' })
  await current
  requests[0].resolve({ sessionId: 'saved' })
  await old
  assert.equal(rt.store.get(key)?.sessionId, 'saved')
  assert.equal(rt.link.listeners.get('saved'), c)
  assert.deepEqual(closed, [])
  await rt.stop()
})

test('configure can recreate a lost session only before sending a prompt', async t => {
  const { rt, opts, started, finish, prompts } = mockStream(t)
  let attempts = 0
  rt.configure = async () => {
    if (!attempts++) throw Object.assign(Error('missing session'), { rpcCode: -32002 })
  }
  const result = collectStream(rt.stream(opts))
  await started
  const c = rt.conversations.get('offline:main')
  c.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } })
  finish('end_turn')
  assert.equal((await result).reason.kind, 'stop')
  assert.equal(attempts, 2)
  assert.equal(prompts.length, 1)
})


const configReply = (model, level) => ({ configOptions: [
  { id: 'model', currentValue: model, options: ['a', 'b'].map(value => ({ value })) },
  { id: 'thought_level', currentValue: level, options: ['high', 'low', 'medium'].map(value => ({ value })) },
] })

test('configure checks actual model and effort, honors external changes and preserves errors', async () => {
  const rt = runtime()
  const c = rt.conversationFor({ sessionId: 'options' })
  const calls = []
  c.model = 'a'
  c.sessionId = 'stub'
  c.effort = 'low'
  c.link = { request: async (_, p) => { calls.push(p.value); return configReply('a', 'low') } }
  await assert.rejects(rt.configure(c, 'b', 'high'), /模型切换未生效/)
  assert.equal(c.model, 'a')
  await assert.rejects(rt.configure(c, 'a', 'high'), /档位切换未生效/)
  assert.equal(c.effort, 'low')
  c.onUpdate({ sessionUpdate: 'config_option_update', ...configReply('b', 'high') })
  assert.deepEqual([c.model, c.effort], ['b', 'high'])
  await rt.configure(c, 'a', 'low')
  assert.deepEqual(calls, ['b', 'high', 'a'])
  rt.catalog.staticModels = false
  rt.catalog.ingestAcpSession(configReply('a', 'low'))
  for (const message of ['Authentication required', 'Unsupported thought level']) {
    c.effort = 'high'
    calls.length = 0
    c.link.request = async (_, p) => { calls.push(p.value); throw Error(message) }
    await assert.rejects(rt.configure(c, 'a', 'low'), { message })
    assert.deepEqual(calls, ['low'])
  }
  c.link.request = async (_, p) => configReply('a', p.value)
  c.effort = undefined
  await rt.configure(c, 'a', 'max')
  assert.equal(c.effort, 'high')
  c.sessionId = undefined
  await rt.stop()
})

test('an external model switch while preparing a slow image cannot silently redirect the prompt', async t => {
  const { rt, opts, prompts, finish } = mockStream(t)
  let c
  rt.configure = async v => { c = v; c.model = 'a'; c.effort = 'low' }
  rt.attachments = { readImage: async () => {
    c.onUpdate({ sessionUpdate: 'config_option_update', ...configReply('b', 'high') })
    return { bytes: Buffer.from('stub') }
  } }
  opts.messages[0].content.push({ type: 'image', attachment: { key: 'test' } })
  const request = rt.link.request
  rt.link.request = (...args) => {
    const result = request(...args)
    if (args[0] === 'session/prompt') finish('cancelled')
    return result
  }
  const result = await collectStream(rt.stream(opts))
  assert.equal(prompts.length, 0)
  assert.equal(result.reason.kind, 'error')
})


test('configure writes the advertised IDs even when options are identified by category', async () => {
  const rt = runtime()
  const c = rt.conversationFor({ sessionId: 'vendor' })
  const ops = (m, e) => configReply(m, e).configOptions.map(o => ({ ...o, category: o.id, id: 'vendor_' + o.id }))
  c.onUpdate({ sessionUpdate: 'config_option_update', configOptions: ops('a', 'low') })
  const writes = []
  c.sessionId = 'test'
  c.link = { request: async (_, p) => {
    writes.push([p.configId, p.value])
    return { configOptions: ops('b', p.configId === 'vendor_model' ? 'low' : 'high') }
  } }
  await rt.configure(c, 'b', 'high')
  assert.deepEqual(writes, [['vendor_model', 'b'], ['vendor_thought_level', 'high']])
  c.sessionId = undefined
  await rt.stop()
})


test('MCP identities and conflicting identifiers cannot receive an automatic built-in grant', () => {
  const c = { sessionId: 's', activeTurn: 2, generation: 1, refusals: [] }
  const options = [{ kind: 'allow_once', optionId: 'yes' }, { kind: 'reject_once', optionId: 'no' }]
  for (const toolCall of [
    { mcpServerName: 'dsh', mcpToolName: 'read_file', toolName: 'read_file' },
    { mcpServerName: 'other', mcpToolName: 'inspect', title: 'search_web' },
    { name: 'different', toolName: 'search_web' },
  ]) assert.equal(permissionOutcome(c, { sessionId: 's', toolCall, options }).optionId, 'no')
})

test('mixed image and error results settle their own IDs and refresh tools before replying', async t => {
  const { rt, opts, started, secondStarted, prompts, finish } = mockStream(t)
  rt.attachments = { readImage: async () => ({ bytes: Buffer.from('fixture') }) }
  const request = collectStream(rt.stream(opts))
  await started
  const c = rt.conversations.get('offline:main')
  const replies = []
  for (const [i, name] of ['first', 'second'].entries()) c.onTool(name, {}, r => replies[i] = r, i)
  const { calls } = await request
  assert.equal(calls.length, 2)
  const updated = [{ name: 'replacement', parameters: { type: 'object', properties: { field: { type: 'string' } } } }]
  const messages = [...opts.messages, { role: 'assistant', content: calls },
    { role: 'tool', toolCallId: calls[0].id, content: [{ type: 'image', attachment: { id: 'shot' } }] },
    { role: 'tool', toolCallId: calls[1].id, content: [{ type: 'text', text: 'Unknown tool second' }], isError: true }]
  const result = collectStream(rt.stream({ ...opts, messages, tools: updated }))
  // The image is sent in a separate ACP prompt after the cancellation barrier.
  await secondStarted
  assert.deepEqual([...c.toolNames], ['replacement'])
  assert.deepEqual(replies.map(x => x.isError), [false, true])
  assert.equal(replies[1].content[0].text, 'Unknown tool second')
  assert.equal(c.needsRepair, true)
  assert.equal(prompts.length, 2)
  const joined = prompts[1].map(part => part.text).join(' ')
  for (const { id } of calls) assert.ok(joined.includes(id))
  assert.match(joined, /error.*Unknown tool second/)
  c.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } })
  finish('end_turn')
  assert.equal((await result).reason.kind, 'stop')
})

test('tool schemas preserve base object fields, enum types and local references', async () => {
  const { sanitizeSchema } = await import('../tools-policy.js')
  const input = { type: 'object', properties: {
    mode: { enum: ['list', 'read'] }, count: { $ref: '#/$defs/N' }, self: { $ref: '#/$defs/S' },
  }, $defs: { N: { type: 'integer' }, S: { $ref: '#/$defs/S' } },
    required: ['mode'], oneOf: [{ required: ['count'] }, { required: ['self'] }] }
  const clean = sanitizeSchema(input)
  assert.deepEqual(clean.required, ['mode'])
  assert.equal(clean.properties.mode.type, 'string')
  assert.equal(clean.properties.count.type, 'integer')
  assert.deepEqual(clean.properties.self, {})
  assert.equal(clean.anyOf.length, 2)
})

// Keep the next prompt open until after the deliberate straggler. The marker
// is emitted by the fixture, never matched or stripped by the adapter.
test('adjacent prompts isolate delayed untagged text, thoughts, retries and continuations', async t => {
  const cases = [
    ['1.5.0', false, 'end_turn', 350],
    ['1.6.3', false, 'end_turn', 350],
    ['1.6.3', true, 'end_turn', 100],
    ['1.6.3', true, 'end_turn', 1_000],
    ['1.6.3', false, 'end_turn', 1_000],
    ['1.6.3', true, 'max_tokens', 350],
    ['1.6.3', false, 'empty', 350],
  ]
  await Promise.all(cases.map(async ([version, tagged, stop, lag]) => {
    const { rt, opts } = mockStream(t)
    rt.link.agentVersion = version
    let prompts = 0
    const sequence = []
    const send = (text, messageId, sessionUpdate = 'agent_message_chunk') => {
      const c = rt.conversations.get('offline:main')
      c.onUpdate({ sessionUpdate, messageId, content: { type: 'text', text } })
    }
    rt.link.request = async (method, params, timeout, ack) => {
      if (method !== 'session/prompt') return {}
      const n = ++prompts
      sequence.push('send' + n)
      const result = { stopReason: n === 1 && stop === 'max_tokens' ? stop : 'end_turn' }
      if (n === 1) {
        if (stop !== 'empty') send('one', tagged ? 'm1' : undefined)
        ack(result)
        setTimeout(() => {
          sequence.push('tail')
          send('old thought', undefined, 'agent_thought_chunk')
          send('old text')
        }, lag)
      } else {
        await new Promise(resolve => setTimeout(resolve, lag + 80))
        send('two', tagged ? 'm2' : undefined)
        ack(result)
      }
      return result
    }
    const chunks = []
    const collect = async messages => {
      for await (const chunk of rt.stream({ ...opts, messages })) chunks.push(chunk)
      assert.equal(chunks.at(-1).reason?.kind, 'stop')
    }
    await collect(opts.messages)
    if (stop === 'end_turn') {
      await collect([...opts.messages, { role:'assistant', content:[{type:'text',text:'one'}] },
        { role:'user', content:[{type:'text',text:'next'}] }])
    }
    assert.deepEqual(sequence, ['send1', 'tail', 'send2'], version + ' ' + stop)
    const deltas = chunks.filter(c => c.type === 'text-delta' || c.type === 'reasoning-delta')
    assert.equal(deltas.map(c => c.text).join(''), stop === 'empty' ? 'two' : 'onetwo')
  }))
})

test('abort during the reuse guard stops the next request without cancelling a completed turn', async t => {
  const { rt, opts, started, finish, prompts, notices } = mockStream(t)
  const first = collectStream(rt.stream(opts))
  await started
  const c = rt.conversations.get('offline:main')
  c.onUpdate({sessionUpdate:'agent_message_chunk', messageId:'tagged', content:{type:'text', text:'first'}})
  finish('end_turn')
  assert.equal((await first).reason.kind, 'stop')
  const ctl = new AbortController()
  const next = collectStream(rt.stream({ ...opts, signal: ctl.signal }))
  setTimeout(() => ctl.abort(), 20)
  assert.equal((await next).reason.kind, 'aborted')
  assert.equal(prompts.length, 1)
  assert.equal(notices.includes('session/cancel'), false)
  assert.equal(rt.locks.size, 0)
})

test('already idle sessions and unrelated config notifications add no extra wait', async () => {
  const rt = runtime()
  const c = rt.conversationFor({ sessionId: 'idle' })
  c.epoch = 1
  c.sessionId = 'stable'
  c.markBoundary()
  c.quietSince -= 60_000
  c.onUpdate({ sessionUpdate: 'config_option_update', configOptions: [] })
  const ctl = new AbortController()
  const tick = setImmediate(() => ctl.abort())
  try {
    await c.beginTurn(ctl.signal)
    assert.equal(c.sessionId, 'stable')
    assert.equal(c.needsQuiet, false)
    assert.equal(ctl.signal.aborted, false)
  } finally {
    clearImmediate(tick)
    await rt.stop()
  }
})

test('continuous late output drops only the noisy session at the wait limit', { timeout: 7000 }, async () => {
  const rt = runtime()
  const removed = []
  rt.link = {
    alive: true,
    unregister(id) { removed.push(id) },
    async request(method, { sessionId }) { removed.push(method + ':' + sessionId) },
  }
  const c = rt.conversationFor({ sessionId: 'noisy' })
  c.sessionId = 'old'
  c.epoch = 1
  const other = rt.conversationFor({ sessionId: 'other' })
  other.sessionId = 'unaffected'
  rt.store.set(rt.persistedKey(c.key), { sessionId: c.sessionId })
  const tail = () => c.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'late' } })
  tail()
  const timer = setInterval(tail, 250)
  try {
    await c.beginTurn()
    assert.equal(c.sessionId, undefined)
    assert.equal(c.needsQuiet, false)
    assert.equal(c.interruptedSession, 'old')
    assert.equal(rt.store.has(rt.persistedKey(c.key)), false)
    assert.deepEqual(removed, ['old', 'session/close:old'])
    assert.equal(other.sessionId, 'unaffected')
    assert.equal(c.queue.length, 0)
  } finally {
    clearInterval(timer)
    await rt.stop()
  }
})
