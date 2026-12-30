import assert from 'node:assert/strict'
import { apply, PROVIDER } from '../index.js'

let adapter, dispose, status
apply({
  effect(fn) { dispose = fn() },
  llm: { registerAdapter(providers, a) { assert.deepEqual(providers, [PROVIDER]); adapter = a; return () => {} } },
  connection: { fetch: { register(route) { status = route.fetch; return () => {} } } },
  logger: console,
})
try {
  const models = await adapter.listModels()
  assert.ok(models.length, 'No models from Codex')
  const model = process.env.DSH_GPT_TEST_MODEL || models[0].id
  const prepared = await adapter.prepareCall(PROVIDER, model)
  const effort = prepared.model.reasoning?.efforts.find(e => e.id === 'low')?.id
  const res = await status(new Request('http://localhost/', { method: 'POST', body: '{}' }))
  const data = await res.json()
  assert.ok(data.ok, data.error)
  console.log('ChatGPT connected. Models:', models.length, 'quota windows:', data.windows.length, 'testing:', model)
  const tools = [{ name: 'echo_probe', description: 'Return the verification code.', parameters: { type: 'object', properties: {} } }]
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'Call echo_probe exactly once, then reply with only its exact result.' }] }]
  async function turn() {
    const blocks = []
    for await (const chunk of prepared.stream({
      sessionId: 'smoke', provider: PROVIDER, model, tools, messages, reasoningEffort: effort,
      signal: AbortSignal.timeout(90_000),
    })) {
      if (chunk.type === 'block-end') blocks.push(chunk.block)
      if (chunk.type === 'finish') {
        assert.ok(!chunk.reason.failure, JSON.stringify(chunk.reason.failure))
        return { blocks, kind: chunk.reason.kind }
      }
    }
    assert.fail('Missing finish')
  }
  const first = await turn()
  assert.equal(first.kind, 'tool-calls')
  const tool = first.blocks.find(b => b.type === 'tool-call')
  assert.equal(tool.name, 'echo_probe')
  messages.push({ role: 'assistant', content: first.blocks }, { role: 'tool', source: { callId: tool.id }, content: [{ type: 'text', text: 'YULIA_OK_72' }] })
  const last = await turn()
  assert.equal(last.kind, 'stop')
  assert.equal(last.blocks.filter(b => b.type === 'text').map(b => b.text).join('').trim(), 'YULIA_OK_72')
  console.log('PASS ChatGPT → DSH tool → ChatGPT, streamed reply and stop')
} finally {
  await dispose()
}
