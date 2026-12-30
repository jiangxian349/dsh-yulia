import assert from 'node:assert/strict'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { contextLimits } from '../context.js'

const { PROVIDER, Runtime } = await import(process.env.DSH_GPT_TEST_ENTRY
  ? pathToFileURL(process.env.DSH_GPT_TEST_ENTRY).href
  : '../index.js')
const model = 'gpt-test'
const runtime = new Runtime({}, { proxy: { mode: 'inherit' }, timeout: 5000 }, async () => ({
  file: process.execPath, args: [fileURLToPath(new URL('./mock-codex.mjs', import.meta.url))],
  env: { ...process.env, MOCK_MODE: 'normal' },
}))
const rounds = Number(process.env.DSH_GPT_OFFLINE_ROUNDS || 100)
assert.ok(Number.isInteger(rounds) && rounds > 0)
const text = value => [{ type: 'text', text: value }]
const user = value => ({ role: 'user', content: text(value) })
const histories = Array.from({ length: 12 }, () => [])
const tools = [{ name: 'soak', parameters: { type: 'object', properties: { i: { type: 'integer' } } } }]
async function run(sessionId, messages, expected) {
  const content = []
  let finished
  for await (const chunk of runtime.stream({ sessionId, model, provider: PROVIDER, messages, tools })) {
    if (chunk.type === 'block-end') content.push(chunk.block)
    if (chunk.type === 'finish') {
      assert.equal(finished, undefined)
      finished = chunk.reason
    }
  }
  assert.equal(finished?.kind, expected, JSON.stringify(finished))
  if (expected !== 'error') messages.push({ role: 'assistant', content })
  return { content, finished }
}

try {
  const seen = new Set()
  let reconnects = 0
  for (let i = 0; i < rounds; i++) {
    if (i && i % 10 === 0) { runtime.rpc.close(); reconnects++ }
    await Promise.all(histories.map(async (history, j) => {
      const key = 'session-' + j
      history.push(user('tool'))
      const { content: [call] } = await run(key, history, 'tool-calls')
      assert.equal(call.name, 'soak')
      assert.ok(!seen.has(call.id))
      seen.add(call.id)
      const value = 'S' + j + '-ROUND-' + i
      history.push({ role: 'tool', toolCallId: call.id, content: text(value) })
      const { content } = await run(key, history, 'stop')
      const result = JSON.parse(content.find(b => b.type === 'text').text)
      assert.equal(result[0].contentItems[0].text, value)
    }))
    assert.equal(runtime.sessions.size, histories.length)
    assert.equal(runtime.locks.size + runtime.waiting.size + runtime.creating, 0)
    assert.equal(runtime.rpc.toolOwners.size, 0)
    for (const session of runtime.sessions.values()) {
      assert.equal(session.operations.size + session.calls.size + session.pendingRpc.size + session.queue.length, 0)
    }
  }
  assert.equal(runtime.stats.tokens, 120 * rounds * histories.length)
  console.log('PASS', seen.size, 'tool round trips,', histories.length, 'sessions,', reconnects, 'reconnects')
  const budget = contextLimits(runtime.config, runtime.windows.get(model)).input
  const part = 'a'.repeat(Math.floor((budget - 400) * 3.5 / 2))
  const payload = 'BEGIN' + part + 'MIDDLE' + part + 'END'
  const accepted = await run('near-limit', [user(payload)], 'stop')
  const answer = JSON.parse(accepted.content.find(b => b.type === 'text').text)
  assert.equal(answer.input[0].text, payload)
  const rejected = await run('over-limit', [user(payload + 'b'.repeat(2100))], 'error')
  assert.equal(rejected.finished.failure.code, 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(rejected.content.length, 0)
  console.log('PASS near-budget replay', payload.length, 'bytes, budget', budget, 'tokens. Oversized input rejected without output.')
} finally {
  await runtime.close()
  assert.equal(runtime.sessions.size + runtime.threads.size + runtime.rpc.pending.size + runtime.rpc.toolOwners.size, 0)
}
