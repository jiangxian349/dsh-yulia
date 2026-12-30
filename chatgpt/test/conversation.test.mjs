import assert from 'node:assert/strict'
import test from 'node:test'
import { Conversation } from '../conversation.js'
import { Reply } from '../reply.js'
import { fingerprint, historyStamp } from '../history.js'

test('extended history stamps match fresh serialization and reject in-place edits at every offset', () => {
  const history = []
  let previous
  for (let i = 0; i < 40; i++) {
    history.push({ role: 'user', content: [{ type: 'text', text: i + ' 🐦 引用 ],[ " \n' }] })
    const stamp = historyStamp(history, previous)
    assert.equal(stamp.digest, fingerprint(history))
    assert.deepEqual(stamp, historyStamp(history))
    previous = stamp
  }
  const next = [...history, { role: 'assistant', content: [] }]
  for (const message of history) {
    const block = message.content[0]
    const old = block.text
    for (const replacement of [old.replace('引用', '变更'), old.slice(2), old + ' longer']) {
      block.text = replacement
      assert.equal(historyStamp(next, previous), undefined)
    }
    block.text = old
  }
  assert.deepEqual(historyStamp(next, previous), historyStamp(next))
})

const prompt = [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }]

// Simulate multiple JSON-RPC frames in one stdout read. Notifications can
// arrive before the turn/start promise has resumed its caller.
function scenario(t, onStart, timeout = 1000, purpose = 'main', replayed) {
  const replies = []
  const send = (method, params, turnId = 'current', id) => conversation.receive({
    id, method, params: { threadId: 'thread', turnId, ...params },
  })
  const rpc = {
    async request(method) {
      if (method === 'turn/start') {
        onStart(send)
        return { turn: { id: 'current' } }
      }
    },
    send: reply => replies.push(reply),
    unsubscribe() {},
  }
  const conversation = new Conversation(rpc, 'thread', 'signature', new Map([['read', 'read']]), timeout)
  t.after(() => conversation.close())
  return { conversation, replies, send,
    stream: conversation.step(prompt, prompt, undefined, undefined, undefined, { budget: 5000, purpose, replayed }) }
}

function answer(send, text = 'complete') {
  send('item/agentMessage/delta', { itemId: 'item', delta: text })
  send('item/completed', { item: { id: 'item', type: 'agentMessage', text, phase: 'final_answer' } })
  send('turn/completed', { turn: { id: 'current', status: 'completed' } })
}

async function read(stream, onChunk = () => {}) {
  const blocks = []
  for (;;) {
    const { done, value } = await stream.next()
    if (done) return { blocks, reason: value }
    if (value.type === 'block-end') blocks.push(value.block)
    onChunk(value)
  }
}

test('delayed DSH reads cannot time out an answer already buffered before the deadline', async t => {
  let now = 10000
  t.mock.method(Date, 'now', () => now)
  const { stream } = scenario(t, answer)
  const result = await read(stream, chunk => { if (chunk.type === 'text-delta') now += 60000 })
  assert.deepEqual(result, { reason: 'stop', blocks: [{ type: 'text', text: 'complete' }] })
})

test('active consumption still enforces a 64 Mi UTF-16 step limit before emitting an oversized delta', async t => {
  const part = '🌊'.repeat(1 << 19)
  const frame = { itemId: 'long', delta: part }
  const method = 'item/agentMessage/delta'
  const { stream, conversation: session } = scenario(t, send => send(method, frame), 10000)
  assert.equal((await stream.next()).value.type, 'block-start')
  for (let i = 0; i < 64; i++) {
    if (i) session.receive({ method, params: { turnId: 'current', ...frame } }, part.length + 128)
    const { value } = await stream.next()
    assert.equal(value.type, 'text-delta')
    assert.equal(value.text.length, part.length)
    assert.equal(session.queuedUnits, 0)
  }
  session.receive({ method: 'item/reasoning/summaryTextDelta', params: { turnId: 'current', itemId: 'r', delta: 'x' } }, 128)
  await assert.rejects(stream.next(), { code: 'INVALID_RESPONSE', message: /单次回复超过/ })
  assert.equal(session.queuedUnits, 0)
})

test('tool JSON, reasoning, final tails and summary separators share the step limit in both engines', () => {
  const limit = 64 * 1024 * 1024
  const reply = new Reply(false)
  reply.ledger.charge(limit - 8)
  reply.tool('read', '{}')
  assert.equal(reply.delta('text', 'a', false), true)
  assert.equal(reply.seal({ id: 'text', text: 'ab' }), 1)
  assert.equal(reply.seal({ id: 'text', text: 'ab' }), null)
  assert.throws(() => reply.tool('read', '{}'), { code: 'INVALID_RESPONSE' })
  assert.throws(() => reply.delta('r', 'x', true), { code: 'INVALID_RESPONSE' })
  const summary = new Reply(true)
  summary.ledger.charge(limit - 4)
  for (const id of ['a', 'b']) assert.equal(summary.seal({ id, text: 'z' }), 0)
  assert.throws(() => summary.seal({ id: 'c', text: 'x' }), { code: 'INVALID_RESPONSE' })
})

test('a late previous compaction in the start acknowledgement batch cannot interrupt the new turn', async t => {
  const { stream } = scenario(t, send => {
    send('thread/compacted', {}, 'previous')
    send('item/completed', { item: { type: 'contextCompaction' } }, 'previous')
    answer(send)
  })
  assert.equal((await read(stream)).reason, 'stop')
})

test('terminal notifications revoke queued and half-published tools but ignore stale turns and retry notices', async t => {
  const call = send => send('item/tool/call', { tool: 'read', callId: 'a', arguments: {} }, 'current', 21)
  for (const [event, params, code] of [
    ['turn/completed', { turn: { id: 'current', status: 'interrupted' } }, 'ABORTED'],
    ['turn/completed', { turn: { id: 'current', status: 'failed', error: { httpStatusCode: 429 } } }, 'RATE_LIMIT'],
    ['error', { willRetry: false, error: { httpStatusCode: 401 } }, 'INVALID_CREDENTIAL'],
  ]) {
    for (const at of [null, 'block-start', 'tool-call-delta', 'block-end']) {
      const { stream, send, conversation } = scenario(t, send => {
        call(send)
        if (!at) send(event, params)
      })
      await assert.rejects(read(stream, chunk => { if (chunk.type === at) send(event, params) }), { code })
      assert.equal(conversation.calls.size, 0)
      assert.equal(conversation.pendingRpc.size, 0)
    }
  }
  const valid = scenario(t, send => {
    call(send)
    send('error', { willRetry: true })
    send('turn/completed', { turn: { id: 'old', status: 'failed' } }, 'old')
  })
  assert.equal((await read(valid.stream)).reason, 'tool-calls')
})

test('EOF preserves a matched failure before the start acknowledgement and rejects a contradictory summary', async t => {
  for (const status of ['failed', 'completed']) {
    const { stream, conversation } = scenario(t, send => {
      send('item/completed', { item: { id: 'text', type: 'agentMessage', text: 'Do not commit this summary' } })
      send('turn/completed', { turn: { id: 'current', status, error: { httpStatusCode: 429 } } })
      assert.equal(conversation.drainOnEof(new Error('eof'), () => {}), true)
    }, 1000, 'compaction')
    await assert.rejects(read(stream, () => assert.fail('published a failed summary')), { code: 'RATE_LIMIT' })
  }
})

test('a queued success cannot commit over a matching terminal failure', async t => {
  for (const purpose of ['main', 'compaction']) {
    const { stream } = scenario(t, send => {
      answer(send)
      send('error', { willRetry: false, error: { httpStatusCode: 401 } })
    }, 1000, purpose)
    await assert.rejects(read(stream), { code: 'INVALID_CREDENTIAL' })
  }
})

test('recovery coalesces identical pending actions and replies to both RPC IDs, fresh requests stay independent', async t => {
  for (const recovery of [false, true]) {
    const { stream, conversation } = scenario(t, send => {
      for (const id of [91, 92]) send('item/tool/call', { tool: 'read', callId: String(id), arguments: { a: 1 } }, 'current', id)
    }, 1000, 'main', recovery ? new Set() : undefined)
    const batch = await read(stream)
    assert.equal(batch.reason, 'tool-calls')
    assert.equal(batch.blocks.length, recovery ? 1 : 2)
    assert.deepEqual([...conversation.calls.values()].flatMap(op => [...op.ids]), [91, 92])
  }
})

test('the recovery reservation lasts until the whole batch has been handed off', async t => {
  const action = (send, value, id) => send('item/tool/call', { tool: 'read', callId: String(id),
    arguments: { value } }, 'current', id)
  const { stream, conversation, send } = scenario(t, send => {
    action(send, 1, 1)
    action(send, 2, 2)
  }, 1000, 'main', new Set())
  const batch = await read(stream, chunk => {
    if (chunk.type === 'block-start' && chunk.index === 1) action(send, 1, 3)
  })
  assert.equal(batch.blocks.length, 2)
  assert.deepEqual([...conversation.calls.values()].map(op => [...op.ids]), [[1, 3], [2]])
})

test('a stale tool request cannot consume the live call ID while turn/start is still pending', async t => {
  const { stream, replies, conversation } = scenario(t, send => {
    const call = { callId: 'same', tool: 'read', arguments: { key: 1 } }
    send('item/tool/call', call, 'previous', 20)
    send('item/tool/call', call, 'current', 21)
    send('item/tool/call', call, 'current', 22)
  }, 150)
  const result = await read(stream)
  assert.equal(result.reason, 'tool-calls')
  assert.equal(result.blocks.length, 1)
  assert.equal(conversation.calls.size, 1)
  assert.deepEqual([...conversation.calls.get(result.blocks[0].id).ids], [21, 22])
  assert.equal(replies.find(reply => reply.id === 20)?.result?.success, false)
})

test('malformed tool notifications and conflicting pending RPC IDs never dispatch DSH actions', async t => {
  const spec = { callId: 'call', tool: 'read', arguments: {} }
  for (const batch of [
    [[spec, undefined]],
    [[{ ...spec, callId: '' }, 1]],
    [[{ ...spec, turnId: '' }, 1]],
    [[spec, 1], [{ ...spec, callId: 'other' }, 1]],
  ]) {
    const { stream } = scenario(t, send => {
      for (const [call, id] of batch) send('item/tool/call', call, 'current', id)
    })
    const emitted = []
    await assert.rejects(read(stream, c => emitted.push(c)), { code: 'INVALID_RESPONSE' })
    assert.deepEqual(emitted, [])
  }
})

test('bounded retry storage evicts payloads without redispatching an executed operation', t => {
  const { conversation: c, replies, send } = scenario(t, () => {})
  c.active = true
  c.turnId = 'current'
  const tool = i => ({callId: 'k' + i, tool: 'read', arguments: {i}})
  for (let i = 0; i < 260; i++) {
    send('item/tool/call', tool(i), 'current', i)
    const operation = c.operations.get('k' + i)
    c.rememberResult(operation, {success:true, contentItems:[{ type:'inputText', text: i + 'x'.repeat(560000) }]})
    c.pendingRpc.delete(i)
    assert.ok(c.resultUnits <= 4 * 1024 * 1024)
  }
  assert.equal(c.operations.size, 260)
  assert.ok(c.retainedResults.size < 8)
  const queued = c.queue.length
  send('item/tool/call', tool(0), 'current', 1000)
  send('item/tool/call', tool(259), 'current', 1001)
  assert.equal(c.queue.length, queued)
  assert.equal(replies[0].result.success, false)
  assert.match(replies[0].result.contentItems[0].text, /already processed/)
  assert.equal(replies[1].result.success, true)
  assert.ok(replies[1].result.contentItems[0].text.startsWith('259'))
  send('item/tool/call', {...tool(0), arguments: {i:-1}}, 'current', 1002)
  assert.equal(c.closed.code, 'INVALID_REQUEST')
  assert.equal(c.operations.size + c.retainedResults.size + c.resultUnits, 0)
})

test('a frame arriving after a genuine idle gap still times out when read from the queue', async t => {
  let now = 10000
  t.mock.method(Date, 'now', () => now)
  const { stream, send } = scenario(t, send => {
    send('item/agentMessage/delta', { itemId: 'item', delta: 'first' })
  })
  await assert.rejects(read(stream, chunk => {
    if (chunk.type === 'text-delta') {
      now += 2000
      send('item/completed', { item: { id: 'item', type: 'agentMessage', text: 'first' } })
      send('turn/completed', { turn: { id: 'current', status: 'completed' } })
    }
  }), { code: 'TIMEOUT' })
})

function compact(t, items) {
  return scenario(t, send => {
    for (const [i, [text, phase = 'final_answer']] of items.entries()) {
      const item = { id: 'part-' + i, type: 'agentMessage', phase, text }
      send('item/completed', { item })
    }
    send('turn/completed', { turn: { id: 'current', status: 'completed' } })
  }, 1000, 'compaction').stream
}

test('compaction preserves all answer parts in order as one DSH checkpoint, excluding commentary', async t => {
  const items = [['Starting', 'commentary'], ['# Goal', 'partial_answer'], ['Restore the checkpoint.', null], ['Next step']]
  const { blocks, reason } = await read(compact(t, items))
  assert.equal(reason, 'stop')
  assert.deepEqual(blocks, [{ type: 'text', text: '# Goal\n\nRestore the checkpoint.\n\nNext step' }])
})

test('compaction is atomic on malformed, incomplete or empty answer parts', async t => {
  for (const items of [
    [['{}']], [['[]']], [['null']], [[{ not: 'text' }]], [['{"summary":["  ",null]}']],
    [['[null]']], [['```json\n{"partial":']], [['```json\n{"partial":true}']],
    [['{"error":{"message":"no response","code":500}}']], [['{"summary":["API Error: 503 Service Unavailable"]}']],
    [['```json\n{"part":"unfinished"\n```']], [['```\n{}\n```']],
    [['429 Too Many Requests'], ['Done']], [['Valid section'], ['More', 'partial_answer']],
    [['Valid section'], ['503 Service Unavailable']],
  ]) {
    const emitted = []
    await assert.rejects(read(compact(t, items), chunk => emitted.push(chunk)),
      e => ['INVALID_REQUEST', 'INVALID_RESPONSE', 'RATE_LIMIT'].includes(e.code), JSON.stringify(items))
    assert.deepEqual(emitted, [], JSON.stringify(items))
  }
})

test('compaction keeps valid Markdown and nested custom summaries verbatim', async t => {
  for (const text of [
    '[plan](todo.md)\n\n- [x] Fixed HTTP 503', '# Checkpoint\n\n```json\n{}\n```',
    '[[Project]]\n\nReview logs', '```json\n{}\n```\n\nExamples only.\n\n```shell\nls\n```',
    '```json\n{"sections":[{"progress":"Passed"}]}\n```', '{"error":null,"summary":"Resolved errors"}',
  ]) assert.deepEqual((await read(compact(t, [[text]]))).blocks, [{ type: 'text', text }])
})

test('duplicate final items, stale deltas and empty items cannot extend the idle deadline', async t => {
  let now = 10000
  t.mock.method(Date, 'now', () => now)
  const item = { id: 'done', type: 'agentMessage', text: 'hello', phase: 'final_answer' }
  for (const duplicate of [
    send => send('item/completed', { item }),
    send => send('item/agentMessage/delta', { itemId: 'done', delta: 'hello' }),
    send => send('item/completed', { item: { ...item, id: 'empty', text: '' } }),
  ]) {
    const { stream, send } = scenario(t, send => send('item/completed', { item }))
    await assert.rejects(read(stream, chunk => {
      if (chunk.type !== 'text-delta') return
      now += 900
      duplicate(send)
      now += 900
      send('turn/completed', { turn: { id: 'current', status: 'completed' } })
    }), { code: 'TIMEOUT' })
  }
})

test('only identical repeated items can be deduplicated when assembling a checkpoint', async t => {
  const item = { id: 'unique', type: 'agentMessage', phase: 'final_answer', text: 'First' }
  for (const second of [item, { ...item, id: undefined }, { ...item, text: 'Conflict' }, { ...item, phase: 'partial_answer' }]) {
    const { stream } = scenario(t, send => {
      send('item/completed', { item })
      send('item/completed', { item: second })
      send('turn/completed', { turn: { id: 'current', status: 'completed' } })
    }, 1000, 'compaction')
    if (second === item) {
      assert.deepEqual((await read(stream)).blocks, [{ type: 'text', text: 'First' }])
    } else {
      const emitted = []
      await assert.rejects(read(stream, chunk => emitted.push(chunk)), { code: 'INVALID_RESPONSE' })
      assert.deepEqual(emitted, [])
    }
  }
})

test('a new partial answer following a previous final item still needs its own completion', async t => {
  const { stream } = scenario(t, send => {
    for (const phase of ['final_answer', 'partial_answer']) {
      send('item/completed', { item: { type: 'agentMessage', id: phase, phase, text: 'Part' } })
    }
    send('turn/completed', { turn: { id: 'current', status: 'completed' } })
  })
  await assert.rejects(read(stream), { code: 'INVALID_RESPONSE' })
})

test('irrelevant notification bursts do not accumulate before turn admission or during tool waits', () => {
  const s = new Conversation({ closed: true }, 'thread', 'signature', new Map())
  s.active = true
  const burst = () => {
    for (let i = 0; i < 10000; i++) {
      s.receive({ method: 'thread/status/changed', params: { turnId: 'turn', status: i } })
      s.receive({ method: 'item/started', params: { turnId: 'turn', item: { type: 'agentMessage' } } })
    }
  }
  s.starting = []
  burst()
  const output = { method: 'item/agentMessage/delta', params: { turnId: 'turn', delta: 'ok' } }
  s.receive(output)
  assert.equal(s.starting.length, 1)
  assert.equal(s.starting[0], output)
  s.starting = null
  s.turnId = 'turn'
  burst()
  s.receive(output)
  assert.equal(s.queue.length, 1)
  assert.equal(s.queue[0].event, output)
  assert.equal(s.receive({ id: 23, method: 'future/approval', params: {} }), false)
  s.close()
})

test('interleaved stream bursts retain FIFO order, discard consumed frames and restart at the next turn', async () => {
  const s = Object.assign(new Conversation({ closed: true }, 'local', 'stamp', new Map()), { active: true, turnId: 'turn' })
  let sent = 0, read = 0
  const send = n => {
    for (let i = 0; i < n; i++) {
      s.receive({ method: 'item/agentMessage/delta', params: { turnId: 'turn', delta: String(sent++) } })
    }
  }
  const consume = async n => {
    for (let i = 0; i < n; i++) assert.equal((await s.next(undefined, Infinity)).event.params.delta, String(read++))
    assert.equal(s.queue.length - s.head, sent - read)
    if (s.head) assert.equal(s.queue[s.head - 1], undefined)
  }
  send(65536)
  await consume(35000)
  send(37000)
  await consume(41900)
  send(4000)
  await consume(sent - read)
  assert.equal(s.queue.length, 0)
  send(3)
  await consume(1)
  s.close()
  assert.equal(s.queue.length + s.head, 0)
})

test('history extension stays exact across short, long, ASCII and multilingual turns', () => {
  for (const first of ['x', '中文'.repeat(80), 'a'.repeat(10000)]) {
    const messages = []
    let previous
    for (const text of [first, 'x'.repeat(5000), '🎄'.repeat(1400) + '\ud800', 'ascii', '\0\\\"']) {
      messages.push({ role: 'user', content: [{ type: 'text', text }] })
      const stamp = historyStamp(messages, previous)
      assert.deepEqual(stamp, historyStamp(messages))
      assert.equal(stamp.digest, fingerprint(messages))
      if (previous) {
        messages[0].content[0].text = 'z'.repeat(first.length)
        assert.equal(historyStamp(messages, previous), undefined)
        messages[0].content[0].text = first
      }
      previous = stamp
    }
  }
})
