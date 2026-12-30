import assert from 'node:assert/strict'
import { Runtime, createAdapter, PROVIDER } from '../index.js'

const runtime = new Runtime({ logger: console })
const adapter = createAdapter(runtime)
const user = text => ({ role: 'user', content: [{ type: 'text', text }] })
try {
  const model = process.env.DSH_GPT_TEST_MODEL || (await adapter.listModels())[0]?.id
  assert.ok(model)
  const messages = [
    user('项目编号为 YULIA_CHECK_126。用户要求保留编号，任务是汇总测试覆盖范围。已完成单元测试，仍须验证部署。'),
    user('Create a context checkpoint. Preserve the exact project ID, goal, decisions, unfinished work and constraints. No tools.'),
  ]
  const chunks = []
  for await (const c of adapter.stream({
    sessionId: 'synthetic', purpose: 'compaction', model, provider: PROVIDER,
    messages, signal: AbortSignal.timeout(120_000),
  })) chunks.push(c)
  assert.equal(chunks.at(-1)?.reason?.kind, 'stop', JSON.stringify(chunks.at(-1)?.reason))
  const blocks = chunks.filter(c => c.type === 'block-end')
  assert.equal(blocks.length, 1)
  assert.match(blocks[0].block.text, /YULIA_CHECK_126/)
  console.log('PASS isolated compaction, validated final summary and preserved project ID', model)
} finally {
  await runtime.close()
}
