// Run from rust-acp-history.mjs in a fresh process for each backend.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { engine, native } from '../../shared/native.js'
import { loadAdapter } from './rust-acp-probe.mjs'

assert.equal(engine, process.env.DSH_YULIA_ENGINE)
const lib = await loadAdapter(engine)
const conversation = new lib.Conversation('isolated-stream')
assert.equal(Boolean(conversation.usageMeter), engine === 'rust')
assert.equal(conversation.messageFence.ledger.constructor.name, engine === 'rust' ? 'AcpFence' : 'JsFence')
assert.equal(Boolean(native), Boolean(lib.native))

let seed = 0x8bca90d
const next = max => ((seed = Math.imul(seed, 1664525) + 1013904223 >>> 0) % max)
const pick = values => values[next(values.length)]
const count = () => pick([NaN, '10.22', -20, 0.5, null, undefined, Number.MAX_SAFE_INTEGER + 1, next(500_000)])
const sample = () => ({
  inputTokens: count(), cachedReadTokens: count(), cachedWriteTokens: count(),
  outputTokens: count(), thoughtTokens: count(), cacheReadTokens: count(), reasoningTokens: count(),
})
const digests = new Map()
function observe(name, value) {
  if (!digests.has(name)) digests.set(name, createHash('sha256'))
  digests.get(name).update(JSON.stringify([value]) + '\n')
}
const turns = 10_000
const longId = 'a'.repeat(4097)
for (let i = 0; i < turns; i++) {
  const raw = sample()
  const options = { prevCumulative: i % 2 ? sample() : undefined, usedCeiling: i % 3 ? next(150000) : count() }
  observe('usage', lib.toDshUsageChunk(raw, options))
  if (i % 7 === 0) conversation.resetPromptUsage()
  conversation.onUpdate({ sessionUpdate: 'usage_update', used: next(150000), _meta: { antigravity: { turnUsage: raw } } })
  observe('meter', conversation.takeStepUsage())
  observe('duplicate', conversation.takeStepUsage())
  observe('terminal', conversation.takeStepUsage(i % 4 === 0 ? sample() : undefined))
  if (i % 37 === 0) conversation.messageFence.retire()
  const id = pick([undefined, null, String(next(620)), next(620), '\ud800', '\ud801', '\ufffd', longId])
  observe('fence', conversation.messageFence.accept(id, !!(i % 3)))
}
const results = Object.fromEntries([...digests].map(([name, hash]) => [name, hash.digest('hex')]))
console.log(JSON.stringify({ engine, turns, results }))
