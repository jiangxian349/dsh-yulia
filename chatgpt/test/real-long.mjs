// Bounded real load test. Synthetic data only. Each call consumes ChatGPT quota.
import assert from 'node:assert/strict'
import { Runtime, createAdapter, PROVIDER } from '../index.js'

const runtime = new Runtime({ logger: console })
const adapter = createAdapter(runtime)
const user = text => ({ role: 'user', content: [{ type: 'text', text }] })
const answer = text => ({ role: 'assistant', content: [{ type: 'text', text }] })
try {
  const model = process.env.DSH_GPT_TEST_MODEL || (await adapter.listModels())[0]?.id
  assert.ok(model)
  const info = await adapter.resolveModel(PROVIDER, model)
  const effort = info.reasoning?.efforts.find(e => e.id === 'low')?.id
  async function run(sessionId, messages) {
    const chunks = []
    for await (const c of adapter.stream({
      sessionId, model, provider: PROVIDER, reasoningEffort: effort, messages, signal: AbortSignal.timeout(150_000),
    })) chunks.push(c)
    assert.equal(chunks.at(-1)?.reason?.kind, 'stop', JSON.stringify(chunks.at(-1)?.reason))
    const usage = chunks.find(c => c.type === 'usage')?.usage
    assert.ok(usage?.totalTokens > 0)
    console.log(sessionId, 'input including cache:', usage.totalTokens - usage.outputTokens)
    return chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('').trim()
  }
  const sample = 'Archived measurement record. Temperature remained stable and no changes were required during the observation period.\n'
  const long = [user('Remember the first key: COBALT82.'), answer(sample.repeat(1110) +
    'Middle key: SAFFRON37.\n' + sample.repeat(1110)),
  user('End key: LILAC14. Return only the first, middle, and end keys in that order, separated by spaces.')]
  const short = [user('Remember the private test key ASH91. Return only that key.')]
  const bytes = Buffer.byteLength(JSON.stringify(long))
  assert.ok(bytes > 240000)
  const [a, b] = await Promise.all([run('long', long), run('short', short)])
  assert.equal(a, 'COBALT82 SAFFRON37 LILAC14')
  assert.equal(b, 'ASH91')
  short.push(answer(b), user('Repeat my test key, nothing else.'))
  assert.equal(await run('short', short), b)
  runtime.rpc.close()
  short.push(answer(b), user('Return the original key again, nothing else.'))
  assert.equal(await run('short', short), b)
  console.log('PASS', bytes, 'bytes, independent sessions, follow-up, process recovery')
} finally {
  await runtime.close()
}
