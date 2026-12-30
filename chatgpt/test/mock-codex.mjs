import { createInterface } from 'node:readline'
import assert from 'node:assert/strict'

const send = value => process.stdout.write(JSON.stringify(value) + '\n')
let count = 0, turns = 0, req = 0
const sessions = new Map()
const pending = new Map()
const mode = process.env.MOCK_MODE
const model = {
  model: 'gpt-test', displayName: 'Test', inputModalities: ['text', 'image'], isDefault: true,
  supportedReasoningEfforts: [{ reasoningEffort: 'high' }, { reasoningEffort: 'low' }], defaultReasoningEffort: 'low',
}
function respond(threadId, turnId, text, phase = 'final_answer') {
  const note = (method, params) => send({ method, params: { threadId, turnId, ...params } })
  note('item/agentMessage/delta', { turnId: 'stale', delta: 'LEAK' })
  note('item/reasoning/summaryTextDelta', { itemId: 'r1', delta: 'summary' })
  if (!text.includes('fallback')) {
    note('item/agentMessage/delta', { itemId: 'answer', delta: text.slice(0, 3) })
    note('item/agentMessage/delta', { itemId: 'answer', delta: text.slice(3) })
  }
  note('item/completed', { item: { type: 'agentMessage', id: 'answer', text, phase } })
  const requested = sessions.get(threadId)?.config?.model_context_window
  const modelContextWindow = mode === 'context' ? Math.floor((requested ?? 272000) * 0.95) : 500000
  note('thread/tokenUsage/updated', { tokenUsage: { modelContextWindow, last: {
    inputTokens: 100, outputTokens: 20, cachedInputTokens: 60, cacheWriteInputTokens: 10, reasoningOutputTokens: 12,
  } } })
  note('turn/completed', { turn: { id: turnId, status: 'completed' } })
}
for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, result, params: p } = JSON.parse(line)
  const reply = value => send({ id, result: value })
  if (method === 'initialize') {
    assert.equal(p.capabilities.experimentalApi, true)
    reply({})
  } else if (method === 'initialized') continue
  else if (method === 'model/list') {
    if (mode === 'slow') continue
    reply(p.cursor ? { data: [{ ...model, model: 'gpt-other', isDefault: false }] }
      : { data: [model, { model: 'hidden', hidden: true }], nextCursor: 'next' })
  } else if (method === 'account/read') {
    reply({ account: { type: mode === 'key' ? 'apiKey' : 'chatgpt', email: 'private@example.test',
      planType: mode === 'weekly' ? 'prolite' : mode === 'pro' ? 'pro' : 'plus' } })
  } else if (method === 'account/rateLimits/read') {
    if (mode === 'weekly') {
      reply({ accountId: 'secret', rateLimitsByLimitId: { codex: {
        planType: 'prolite', primary: { usedPercent: 33, windowDurationMins: 10080, resetsAt: 1234 }, secondary: null,
      } }, rateLimits: { primary: { usedPercent: 20, windowDurationMins: 300 } } })
      continue
    }
    if (mode === 'pro') {
      reply({ rateLimits: { primary: null, secondary: { usedPercent: 100, windowDurationMins: 10080 } } })
      continue
    }
    reply({ accountId: 'secret', rateLimitsByLimitId: { codex: {
      primary: { usedPercent: 21, windowDurationMins: 300, resetsAt: 100 },
      secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: 500 },
    } } })
  } else if (method === 'thread/start') {
    assert.equal(p.ephemeral, true)
    assert.deepEqual(p.environments, [])
    assert.equal(p.isolatedDynamicTools, true)
    assert.equal(p.modelProvider, 'openai')
    const key = 't' + ++count
    assert.equal(p.baseInstructions, '')
    assert.equal(typeof p.developerInstructions, 'string')
    if (p.dynamicTools?.[0]?.name === 'run_code') {
      assert.match(p.developerInstructions, /Double n/)
      assert.ok(p.dynamicTools[0].inputSchema.required.includes('description'))
      assert.ok(p.dynamicTools[0].inputSchema.required.includes('code'))
    }
    sessions.set(key, { ...p, history: [] })
    reply({ thread: { id: key }, model: p.model, modelProvider: p.modelProvider, isolatedDynamicTools: mode !== 'old' })
  } else if (method === 'thread/inject_items') {
    if (mode === 'no-inject') { send({ id, error: { code: -32601, message: 'Not implemented' } }); continue }
    if (mode === 'slow-inject') continue
    sessions.get(p.threadId).history.push(...p.items)
    reply({})
  } else if (method === 'thread/unsubscribe') {
    sessions.delete(p.threadId)
    reply({})
  } else if (method === 'turn/start') {
    const threadId = p.threadId
    const session = sessions.get(threadId)
    assert.equal(p.outputSchema, undefined)
    const turnId = String(++turns)
    const input = p.input.filter(i => i.type === 'text').map(i => i.text).join('')
    reply({ turn: { id: turnId } })
    if (input === 'internally-compacted') send({ method: 'thread/compacted', params: { threadId, turnId } })
    if (input.startsWith('checkpoint:')) {
      const sample = input.slice(11)
      const body = JSON.stringify({ progress: '用户要求检查日志，已定位 HTTP 429 发生于周一。', context: '不能修改日志。', nextSteps: '等待进一步处理。', references: 'stdout' })
      const outputs = {
        rate: '⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted.',
        unavailable: 'API Error: 503 Service Unavailable', partial: body.slice(0,-4),
        placeholder: '我来检查一下。', blank: '  ', progress: body,
        embedded: JSON.stringify({ ...JSON.parse(body), progress: 'API Error: 503 Service Unavailable' }),
      }
      const output = sample.startsWith('line:') ? JSON.stringify({ ...JSON.parse(body), progress: sample.slice(5) }) : outputs[sample] ?? body
      respond(threadId, turnId, output, sample === 'progress' ? 'commentary' : 'final_answer')
      continue
    }
    if (input.startsWith('phase:')) {
      const phase = input.slice(6)
      if (phase === 'both') send({ method: 'item/completed', params: { threadId, turnId,
        item: { type: 'agentMessage', phase: 'commentary', id: 'progress', text: 'working' } } })
      respond(threadId, turnId, 'answer', phase === 'legacy' ? null : phase === 'both' ? 'final_answer' : phase)
      continue
    }
    if (input === 'hang') continue
    if (input === 'structured-limit') {
      send({ method: 'error', params: { threadId, turnId, willRetry: false, error: {
        codexErrorInfo: 'usageLimitExceeded', message: 'network service rejected request',
      } } })
      continue
    }
    if (mode === 'heartbeat') {
      const timer = setInterval(() => send({ method: 'thread/status/changed', params: { threadId, turnId } }), 10)
      timer.unref()
      continue
    }
    if (mode === 'partial') {
      send({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'a', delta: 'visible' } })
      setTimeout(() => process.exit(0), 30)
      continue
    }
    if (input === 'disconnect') process.exit(0)
    if (input === 'quota') {
      send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'failed', error: { message: '429 rate limit' } } } })
    } else if (input === 'tool' || input === 'parallel' || mode === 'reissue') {
      const calls = input === 'parallel' || mode === 'duplicate' ? 2 : 1
      if (mode === 'duplicate') {
        for (let i = 0; i < 2; i++) send({ method: 'thread/tokenUsage/updated', params: {
          threadId, turnId, tokenUsage: { total: { totalTokens: 3050 }, last: { inputTokens: 42, cachedInputTokens: 10, outputTokens: 8 } },
        } })
      }
      const batch = { threadId, turnId, calls, answers: [] }
      let buffer = ''
      for (let i = 0; i < calls; i++) {
        pending.set(++req, batch)
        buffer += JSON.stringify({ method: 'item/tool/call', id: req, params: {
          threadId, turnId, callId: mode === 'duplicate' ? 'same' : 'c' + req, tool: session.dynamicTools[0].name,
          arguments: session.dynamicTools[0].name === 'run_code'
            ? { code: 'inspect(await tools.double({ n: 461 }))', description: 'Double the test number' } : { i: mode === 'duplicate' ? 0 : i },
        } }) + '\n'
      }
      process.stdout.write(buffer)
    } else {
      const text = input === 'empty' ? '' : JSON.stringify({
        threadId, effort: p.effort, instructions: session.developerInstructions, tools: session.dynamicTools.length,
        history: session.history.splice(0), input: p.input,
      })
      if (input === 'summary' || input.startsWith('You are performing a CONTEXT CHECKPOINT COMPACTION.')) {
        respond(threadId, turnId, 'Completed summary with no tools executed')
      }
      else if (input === 'delayed') setTimeout(() => respond(threadId, turnId, text), 90)
      else respond(threadId, turnId, text)
    }
  } else if (!method) {
    if (mode === 'tool-drop') process.exit(0)
    const batch = pending.get(id)
    pending.delete(id)
    batch.answers.push(result)
    if (batch.answers.length === batch.calls) respond(batch.threadId, batch.turnId, JSON.stringify(batch.answers))
  } else reply({})
}
