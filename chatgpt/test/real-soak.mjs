// Real, quota-consuming soak. No profile, files or external tools are used.
import assert from 'node:assert/strict'
import { Runtime, createAdapter, PROVIDER } from '../index.js'

const runtime = new Runtime({ logger: console })
const adapter = createAdapter(runtime)
const rounds = Number(process.env.DSH_GPT_SOAK_ROUNDS || 3)
assert.ok(Number.isSafeInteger(rounds) && rounds > 0)
const messagesFor = new Map()
const tools = [{
  name: 'next_code', description: 'Return the next unique test code.',
  parameters: { type: 'object', properties: {}, additionalProperties: false },
}]
const text = value => [{ type: 'text', text: value }]
let model, reasoningEffort
async function step(sessionId) {
  const messages = messagesFor.get(sessionId)
  const content = []
  let finish
  for await (const chunk of adapter.stream({
    sessionId, messages, provider: PROVIDER, model, reasoningEffort, tools, signal: AbortSignal.timeout(100_000),
  })) {
    if (chunk.type === 'block-end') content.push(chunk.block)
    if (chunk.type === 'finish') finish = chunk
    if (chunk.type === 'usage') {
      const u = chunk.usage
      assert.equal(u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens + u.outputTokens, u.totalTokens)
      assert.ok(u.reasoningTokens <= u.outputTokens)
    }
  }
  assert.ok(finish && !finish.reason.failure, JSON.stringify(finish?.reason))
  messages.push({ role: 'assistant', content, source: { kind: 'model', provider: PROVIDER, model, replayState: finish.replayState } })
  return { kind: finish.reason.kind, content }
}
async function round(sessionId, n) {
  const messages = messagesFor.get(sessionId)
  messages.push({ role: 'user', content: text('Round ' + n + '. Call next_code exactly once now, even if it was called in a previous round. Return only the new code.') })
  const first = await step(sessionId)
  assert.equal(first.kind, 'tool-calls')
  const calls = first.content.filter(c => c.type === 'tool-call')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, 'next_code')
  const code = sessionId + '_' + n + '_PASS'
  messages.push({ role: 'tool', content: text(code), source: { kind: 'tool', callId: calls[0].id } })
  const last = await step(sessionId)
  assert.equal(last.kind, 'stop')
  assert.equal(last.content.filter(c => c.type === 'text').map(c => c.text).join('').trim(), code)
}

try {
  model = process.env.DSH_GPT_TEST_MODEL || (await adapter.listModels())[0]?.id
  assert.ok(model)
  reasoningEffort = (await adapter.resolveModel(PROVIDER, model)).reasoning?.efforts.find(e => e.id === 'low')?.id
  for (const id of ['ALPHA', 'BETA']) messagesFor.set(id, [])
  for (let i = 1; i <= rounds; i++) {
    if (i === 3) runtime.rpc.close()
    await Promise.all([...messagesFor.keys()].map(id => round(id, i)))
    console.log('PASS', i, 'of', rounds, 'two concurrent sessions, each with one DSH tool')
  }
} finally {
  await runtime.close()
}
