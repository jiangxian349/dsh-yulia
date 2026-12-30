// Protocol integration test. Synthetic transcript, isolated CODEX_HOME, and
// loopback Responses only. Never open the desktop profile or a real account.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as zlib from 'node:zlib'
import { codexCommand } from '../deployment.js'
import { Runtime } from '../index.js'
import { AppServer } from '../rpc.js'

const model = 'gpt-5.4'
const text = (role, text) => ({ role, content: [{ type: 'text', text }] })
const tools = [{ name: 'read_dsh', description: 'Synthetic tool', parameters: { type: 'object', properties: {} } }]
const head = text('system', 'DSH_HEAD')
const user = text('user', 'DSH_FIRST')
const changed = text('system', 'DSH_UPDATE')
const answer = text('assistant', 'DSH_ANSWER')
const toolHistory = [
  head, user,
  { role: 'assistant', content: [{ type: 'tool-call', name: 'read_dsh', id: 'call_test', arguments: '{}' }] },
  { role: 'tool', toolCallId: 'call_test', content: [{ type: 'text', text: 'DSH_RESULT' }] },
]

// First record the plugin's exact RPC sequence using its ordinary mock account.
async function collect() {
  const runtime = new Runtime({}, { proxy: { mode: 'inherit' }, timeout: 5000 }, async () => ({
    file: process.execPath, args: [fileURLToPath(new URL('./mock-codex.mjs', import.meta.url))],
    env: { ...process.env, MOCK_MODE: 'normal' },
  }))
  const requests = []
  try {
    const rpc = await runtime.connect()
    const request = rpc.request.bind(rpc)
    rpc.request = (method, params, ...args) => {
      if (['thread/start', 'thread/inject_items', 'turn/start'].includes(method)) requests.push({ method, params })
      return request(method, params, ...args)
    }
    const warm = [head, user]
    for (const [id, messages, purpose, definitions = tools] of [
      ['empty', [user], 'main', []],
      ['normal', [head, user, answer, changed, text('user', '[system] from user')]],
      ['tools', toolHistory],
      ['compact', [...toolHistory, text('user', 'DSH_SUMMARIZE')], 'compaction'],
      ['warm', warm], ['warm', warm],
    ]) {
      let finish
      const response = []
      for await (const c of runtime.stream({ model, sessionId: id, tools: definitions, messages, purpose })) {
        if (c.type === 'block-end') response.push(c.block)
        if (c.type === 'finish') finish = c.reason
      }
      assert.equal(finish?.kind, 'stop', JSON.stringify(finish))
      if (id === 'warm' && messages.length === 2) {
        messages.push({ role: 'assistant', content: response }, changed, text('user', 'DSH_NEXT'))
      }
    }
    assert.equal(requests.filter(r => r.method === 'thread/start').length, 5)
    return requests
  } finally { await runtime.close() }
}

function events(n) {
  const response = { id: 'resp_' + n, model, object: 'response', status: 'in_progress', output: [] }
  const item = { type: 'message', role: 'assistant', id: 'msg_' + n, phase: 'final_answer',
    status: 'completed', content: [{ type: 'output_text', text: 'OK', annotations: [] }] }
  return [
    { type: 'response.created', response },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { ...response, status: 'completed', output: [item],
      usage: { input_tokens: 830, output_tokens: 5, total_tokens: 835,
        input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } },
  ].map((o, i) => 'event: ' + o.type + '\ndata: ' + JSON.stringify({ ...o, sequence_number: i }) + '\n\n').join('')
}

function loopback(captured) {
  const server = createServer(async (req, res) => {
    if (req.url.split('?')[0] !== '/v1/responses' || req.method !== 'POST') {
      res.writeHead(404).end('{}')
      return
    }
    try {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = Buffer.concat(chunks)
      const enc = req.headers['content-encoding']
      const data = enc === 'zstd' ? zlib.zstdDecompressSync(body) : enc === 'gzip' ? zlib.gunzipSync(body) : body
      captured.push(JSON.parse(data.toString()))
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      res.end(events(captured.length))
    } catch { res.writeHead(400).end('{}') }
  })
  server.on('connect', (_req, socket) => socket.destroy())
  server.on('upgrade', (_req, socket) => socket.end('HTTP/1.1 426 Upgrade Required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'))
  return server
}

function isolatedHome(home, url) {
  const cwd = join(home, 'workspace')
  mkdirSync(cwd)
  writeFileSync(join(home, 'AGENTS.md'), 'SHOULD_NOT_APPEAR_HOME')
  const base = join(home, 'personal.md')
  writeFileSync(base, 'SHOULD_NOT_APPEAR_BASE')
  writeFileSync(join(cwd, 'AGENTS.md'), 'SHOULD_NOT_APPEAR_PROJECT')
  writeFileSync(join(home, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'local-test-placeholder' }))
  writeFileSync(join(home, 'config.toml'), [
    'openai_base_url = "' + url + '/v1"', 'cli_auth_credentials_store = "file"',
    'developer_instructions = "SHOULD_NOT_APPEAR_PERSONAL"',
    'model_instructions_file = ' + JSON.stringify(base),
    // A personal compaction policy must not run before DSH's own policy.
    'model_auto_compact_token_limit = 1',
    '[analytics]', 'enabled = false', '[features]', 'system_proxy_fallback = false', 'respect_system_proxy = false',
  ].join('\n'))
  const basic = Object.entries(process.env).filter(([k]) =>
    /^(path|systemroot|comspec|windir|temp|tmp|pathext|systemdrive|programfiles|processor_architecture)$/i.test(k))
  process.chdir(cwd)
  return {
    ...Object.fromEntries(basic), CODEX_HOME: home, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    HTTP_PROXY: url, HTTPS_PROXY: url, ALL_PROXY: url, NO_PROXY: 'localhost,127.0.0.1',
  }
}

async function verify(requests, rpc) {
  await rpc.initialize()
  let threadId
  for (const { method, params } of requests) {
    if (method === 'thread/start') {
      const started = await rpc.request(method, params)
      assert.equal(started.isolatedDynamicTools, true)
      assert.deepEqual(started.instructionSources, [])
      threadId = started.thread.id
    } else if (method === 'turn/start') {
      let finish
      const completed = new Promise(resolve => { finish = resolve })
      rpc.onEvent = message => {
        if (message.method === 'turn/completed' && message.params.threadId === threadId) finish(message.params.turn)
      }
      await rpc.request(method, { ...params, threadId })
      let timer
      try {
        const turn = await Promise.race([completed, new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('waiting for local turn timed out')), 8000)
        })])
        assert.equal(turn.status, 'completed', turn.error?.message)
      } finally { clearTimeout(timer) }
    } else await rpc.request(method, { ...params, threadId })
  }
}

function inspect(captured) {
  assert.equal(captured.length, 6)
  const roles = captured.map((data, i) => {
    assert.doesNotMatch(JSON.stringify(data), /SHOULD_NOT_APPEAR/)
    assert.equal(data.instructions || '', '')
    assert.deepEqual((data.tools || []).map(t => t.name), i ? ['read_dsh'] : [])
    assert.equal(data.text?.format?.type === 'json_schema', false)
    return data.input.map(item => item.role ?? item.type)
  })
  assert.deepEqual(roles, [
    ['user'],
    ['developer', 'user', 'assistant', 'developer', 'user'],
    ['developer', 'user', 'function_call', 'function_call_output'],
    ['developer', 'user', 'function_call', 'function_call_output', 'user'],
    ['developer', 'user'],
    ['developer', 'user', 'assistant', 'developer', 'user'],
  ])
  assert.deepEqual(captured[1].input.map(i => i.content[0].text),
    ['DSH_HEAD', 'DSH_FIRST', 'DSH_ANSWER', 'DSH_UPDATE', '[system] from user'])
  assert.equal(captured[2].input[2].call_id, captured[2].input[3].call_id)
  assert.equal(captured[2].input[3].output[0].text, 'DSH_RESULT')
  assert.equal(captured[3].input.at(-1).content[0].text, 'DSH_SUMMARIZE')
  assert.deepEqual(captured[5].input.map(i => i.content[0].text),
    ['DSH_HEAD', 'DSH_FIRST', 'OK', 'DSH_UPDATE', 'DSH_NEXT'])
  console.log('PASS local Codex: only DSH instructions and tools, cold and warm history, tool continuation and native summary')
}

const requests = await collect()
const command = await codexCommand(process.env.DSH_GPT_CODEX_BIN)
const captured = []
const server = loopback(captured)
const original = process.cwd()
const home = mkdtempSync(join(tmpdir(), 'dsh-test-codex-'))
let rpc
try {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const env = isolatedHome(home, 'http://127.0.0.1:' + server.address().port)
  rpc = new AppServer({ ...command, env }, () => {}, () => {})
  await verify(requests, rpc)
  inspect(captured)
} finally {
  process.chdir(original)
  if (rpc && !rpc.closed) {
    const exited = once(rpc.child, 'close')
    rpc.close()
    await exited
  }
  server.close()
  server.closeAllConnections()
  rmSync(home, { recursive: true, force: true, maxRetries: 4 })
}
