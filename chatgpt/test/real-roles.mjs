// Small synthetic messages only. Uses the current ChatGPT account.
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
const { Runtime, PROVIDER, createAdapter } = await import(process.env.DSH_GPT_TEST_ENTRY
  ? pathToFileURL(process.env.DSH_GPT_TEST_ENTRY) : '../index.js')

const runtime = new Runtime({})
const adapter = createAdapter(runtime)
const message = (role, text) => ({ role, content: [{ type: 'text', text }] })
const tools = [{ name: 'project_marker', description: 'Return the saved test marker.', parameters: { type: 'object', properties: {} } }]
try {
  const model = process.env.DSH_GPT_TEST_MODEL || (await adapter.listModels())[0]?.id
  assert.ok(model)
  async function turn(sessionId, messages, marker) {
    const prepared = await adapter.prepareCall(PROVIDER, model)
    const reasoningEffort = prepared.model.reasoning?.efforts.find(e => e.id === 'low')?.id
    const blocks = []
    for await (const c of prepared.stream({
      sessionId, messages, provider: PROVIDER, model, tools, reasoningEffort, signal: AbortSignal.timeout(90000),
    })) {
      if (c.type === 'block-end') blocks.push(c.block)
      if (c.type === 'finish') assert.equal(c.reason.kind, 'stop', JSON.stringify(c.reason))
    }
    const answer = blocks.filter(b => b.type === 'text').map(b => b.text).join('').trim()
    assert.equal(answer, marker)
    messages.push({ role: 'assistant', content: blocks, source: { provider: PROVIDER, model } })
  }
  const history = [
    message('system', 'For this test the current marker is RED_371. Respond with the current marker alone. Do not call a tool.'),
    message('user', 'Report the marker.'),
  ]
  await turn('update', history, 'RED_371')
  const [first] = runtime.sessions.values()
  history.push(message('system', 'Update the current marker to BLUE_259. Continue to reply only with that marker.'),
    message('user', 'Report the current marker again.'))
  await turn('update', history, 'BLUE_259')
  assert.equal([...runtime.sessions.values()][0], first)
  console.log('PASS live DSH initial and in-thread updated instructions', model)
  await turn('restore', [
    message('system', 'Respond with just the exact string from the recorded tool result. Do not call another tool.'),
    message('user', 'Return the exact project marker.'),
    { role: 'assistant', content: [{ type: 'tool-call', name: 'project_marker', id: 'call_dsh_demo_814', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'call_dsh_demo_814', content: [{ type: 'text', text: 'STONE_842' }] },
  ], 'STONE_842')
  console.log('PASS live recovery from DSH tool output without a made-up user message')
} finally { await runtime.close() }
