// Deterministic cross-engine corpus. Never calls an installed Codex or DSH.
import { contextLimits, checkBudget, estimateText } from '../context.js'
import { completedOperations, extractSessionSystemPrompt, isInjectedUserMessage, operationKey,
  toolCatalog, toolResult, trailingBatch, turnInput } from '../history.js'
import { validatedSummary } from '../summary.js'

const block = text => ({ type: 'text', text })
const message = (role, text, ...rest) => ({ role, content: [block(text), ...rest] })
const user = (text, ...rest) => message('user', text, ...rest)
const tool = (id, args, name = 'a.b') => ({ type: 'tool-call', name, id, arguments: args })
const result = (id, text = 'result', isError = false) => ({
  role: 'tool', source: { callId: id }, content: [block(text)], isError,
})
const media = [
  { type: 'image', attachment: { name: 'image' } },
  { type: 'file', attachment: { name: '文档' } },
  { type: 'image', offloaded: true, attachment: {} },
]
const service = {
  async readImageRequest() { return { mediaType: 'image/png', bytes: Buffer.from([1, 2, 3]) } },
  async fileHostPath(file) { return file.name + '.zip' },
}

function attempt(fn) {
  try { return fn() } catch (error) { return { code: error.code, message: error.message } }
}

async function projected(messages, names) {
  try {
    const { items, input } = await turnInput(messages, names, service)
    const fast = await turnInput(messages, names, service, null, { raw: true, estimate: true })
    const tokens = checkBudget([...items, ...input], Infinity, 101)
    const used = checkBudget([...fast.items, ...fast.input], Infinity, 101, undefined, fast.estimate)
    const history = fast.itemsJson ? JSON.parse(fast.itemsJson) : fast.items
    return { items, input, tokens, used, history, current: fast.input,
      overflow: attempt(() => checkBudget([...items, ...input], tokens - 1, 101)) }
  } catch (error) {
    return { code: error.code, message: error.message }
  }
}

export async function corpus() {
  const data = { windows: [], texts: [], catalog: [], inputs: [], keys: [], summaries: [], prompts: [], batches: [] }
  const hint = { maximum: 828400, effective: 258400, percent: 95 }
  const choices = [undefined, null, false, -1, 0, 1, 1.5, '128000', 64000, 512000, 828400, 10_000_000, 10_000_001, NaN, Infinity, 2 ** 53]
  for (let i = 0; i < choices.length; i++) {
    for (let j = 0; j < choices.length; j++) {
      const config = { contextWindowMode: (i + j) % 2 ? 'manual' : 'auto', contextWindow: choices[i] }
      data.windows.push(contextLimits(config, choices[j], choices[(i + j * 7) % choices.length], i % 3 ? hint : undefined))
    }
  }
  for (const text of ['', '\0\r\n\\"', '\ud800', '🌍手册', 'a'.repeat(10000), '中🙂'.repeat(17000), 'a\u0085\ufeff b']) {
    data.texts.push(estimateText(text))
  }
  const tools = ['read', 'a.b', 'dsh_0_a_b', 'a.b', '内置🌍工具', ' '.repeat(20), '', 'A'.repeat(64), 'A'.repeat(65)]
    .map((name, i) => ({ name, description: i === 1 ? '' : 'tool ' + i, parameters: { type: 'object', properties: {} } }))
  const { names, specs } = toolCatalog(tools)
  data.catalog.push([...names], specs)
  const args = ['null', null, undefined, {}, 3.5, '  {"n":1e-7}', '\ud800', 'not json', '["a","b"]',
    { z: 1e21, b: [1, 2], a: { X: false, '1': true, '10': true, '2': 1 } },
    JSON.parse('{"__proto__":{"b":2,"a":1},"toString":"X","constructor":"X","-1":"X","01":1,"4294967295":2}'),
    { '𐀀': ['b'], 'Ａ': 42, 'ℝ': true, '\ud800': 9 }, { x: { y: [1, true, null] } }]
  for (let n = 0; n < 64; n++) {
    const input = { z: n, a: { data: args[n % args.length], nested: { f: 10, e: 3.1415 } }, emojis: ['😀\0', '日志'] }
    args.push(input)
  }
  for (const arg of args) {
    data.keys.push(operationKey('a.b', arg))
    const list = [user('first'), message('assistant', 'before', tool('x', arg), block('after')), result('x'), user('go')]
    data.inputs.push(await projected(list, names))
  }
  for (const text of ['\ufeff  a ', '', 'x\n  y', 'A\u0085', '\ud800']) {
    const messages = [message('system', text, block(''), block('   '), block('ok')), message('system', ' B '),
      user(text), message('developer', 'rules'), user('  X ')]
    data.prompts.push(attempt(() => extractSessionSystemPrompt(text, messages)))
  }
  data.prompts.push(attempt(() => extractSessionSystemPrompt('', [message('system', '', ...media)])))
  const historical = [user('task'), message('assistant', 'pre', { type: 'reasoning', text: 'hidden' },
    tool('x', { a: 1 }, 'old.tool'), block('more'), tool('y', '{"b":1}'), block('post')),
  result('y', 'failed', true), { role: 'tool', toolCallId: 'x', content: media }]
  for (const list of [
    [], [user('')], [user(' a ')], [user('\ud800')], [message('unexpected', 'x')], [message('developer', 'solo')],
    [message('system', 'x', ...media)], [message('assistant', 'x', ...media)], [message('user', 'x', { type: 'fake' })],
    [user('你好\r\n'), message('developer', ' \ufeffsystem\n  ', block('next')), user('Aa\0🙂')],
    [user('old', ...media), user('new', ...media)], historical, [...historical, user('go', ...media)],
    [message('assistant', 'x', tool('a', {})), result('a', ''), user('ok')],
    [result('missing')], [message('assistant', 'x', tool('a', {}))],
    [message('assistant', 'x', tool('a', {}), tool('a', {})), result('a')],
    [message('assistant', 'x', tool('a', {})), result('a'), result('a')],
    [message('assistant', 'x', tool('', {})), result('a')], [message('assistant', 'x', tool('a', {}, '')), result('a')],
  ]) data.inputs.push(await projected(list, names))
  data.inputs.push(await toolResult({ role: 'tool', content: media, isError: true }, service))
  for (const text of ['<compacted-summary>pass</compacted-summary>', 'Current runtime context. now',
    'Time sampled while preparing turn ...', '<system-reminder>ok', '## Referenced sessions',
    '[model changed: x]', 'This is an automatically generated checkpoint', 'User instruction', '']) {
    for (const kind of [undefined, 'user', 'runtime-context', 'compact-checkpoint']) {
      const next = { ...user(text), source: { kind } }
      const list = [...historical, next]
      data.batches.push([isInjectedUserMessage(next), trailingBatch(list), [...completedOperations(list)]])
    }
  }
  const fence = String.fromCharCode(96).repeat(3)
  const sections = ['', '\ufeff Hello ', 'I will ' + '🪶'.repeat(21), 'I will ' + '🪶'.repeat(22),
    'I will ' + '🪶'.repeat(21) + '…', '{"2":"HTTP 429","1":"HTTP 503"}',
    'ok', 'let me check', '正在整理…', '已记录任务', 'HTTP 503 已修复', 'API Error: HTTP 429',
    'HTTP/1.1 502 Bad Gateway', '⚠️ **403 Forbidden', '正文\n# HTTP 429', '正文\nError: discussed',
    'Internal: failed', 'RATE_LIMIT_EXCEEDED: refused', 'RESOURCE_EXHAUSTED (code 429)', '请稍候',
    '授权已过期', '# 📄\r\n**UNAUTHENTICATED: sign in', '<COMPACTED-SUMMARY>', 'x</compacted-summary>',
    '[]', '{}', 'null', '""', '{"error":{"message":"denied"}}', '{"summary":["x","API Error: 500"]}',
    '{"summary":{"a":"ok"}}', '{"error":null,"summary":"OK"}', '[null]', '[x] check', '[[Wiki]]',
    '{"a":"\\ud800"}', '{"a":1e400,"name":"ok"}', '{"a":"', '["', '[link](x)', '["ok",false]',
    fence + 'json\r\n{"a":"X"}\r\n' + fence, fence + 'json\n{}', fence + '\n{}\n' + fence,
    fence + 'json\n{}\n' + fence + '\nEnd', fence + 'JSON\n{"a":"ok"}\n' + fence]
  for (const text of sections) {
    for (const phase of [undefined, 'final_answer', 'partial_answer', 'commentary', 'unknown']) {
      data.summaries.push(attempt(() => validatedSummary([{ phase: 'partial_answer', text: 'first' }, { phase, text }])))
    }
  }
  return data
}

if (process.argv.includes('--emit-corpus')) process.stdout.write(JSON.stringify(await corpus()))
