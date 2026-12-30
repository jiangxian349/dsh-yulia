import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { hostLibraries } from '../../chatgpt/test/dsh-libraries.mjs'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'
import { createHash } from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as wait } from 'node:timers/promises'
import { getHeapCodeStatistics, getHeapSpaceStatistics, getHeapStatistics } from 'node:v8'

const [pkg, repeat, sampleInterval = '0'] = process.argv.slice(2)
const sampleEvery = Number(sampleInterval)
assert.ok(Number.isSafeInteger(sampleEvery) && sampleEvery >= 0)
if (sampleEvery) assert.ok(globalThis.gc, 'Run with --expose-gc to sample memory')
const root = dirname(fileURLToPath(import.meta.url))
assert.ok(homedir().startsWith(join(root, '../../dist/perf-rust/host/host-')))
assert.ok(process.env.DSH_AGY_ACP_COMMAND.includes('mock-agy-acp.mjs'))
const providers = { g: 'chatgpt-yulia', a: 'antigravity' }
const fixtureA = {
  proxy: { mode: 'direct' },
  routes: [
    {
      id: 'primary',
      provider: providers.a,
      mode: 'local',
      modelId: 'gemini-4-neon',
      modelName: 'Gemini 4 Neon',
      models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
      staticModels: true,
      mcpPort: 0,
    },
  ],
  doctor: { enabled: false, clash: { enabled: false } },
}
const fixtureG = { proxy: { mode: 'inherit' }, autoRepair: false }
// Intentionally invalid on first import, before Node caches any ACP modules.
writeFileSync(process.env.DSH_AGY_LOCAL_FILE, '{', { flag: 'wx' })
writeFileSync(process.env.DSH_GPT_LOCAL_FILE, JSON.stringify(fixtureG), { flag: 'wx' })
const paths = { a: join(pkg, 'antigravity-acp', 'index.js'), g: join(pkg, 'chatgpt', 'index.js') }
const plugins = {}
const parent = await import(pathToFileURL(join(pkg, 'index.js')))
const manifest = JSON.parse(readFileSync(join(pkg, 'package.json')))
assert.equal(manifest.name, 'dsh-yulia')
assert.equal(manifest.exports['.'], './index.js')
assert.equal(manifest.exports['./client'], './client.js')
console.log('PACKAGE', manifest.name, manifest.version)
const hash = (f) => createHash('sha256').update(readFileSync(f)).digest('hex')
for (const k of ['a', 'g']) {
  plugins[k] = await import(pathToFileURL(paths[k]))
  console.log('SOURCE', k, hash(paths[k]))
}
const engine = process.env.DSH_YULIA_ENGINE
const loaded = []
{
  const dir = join(pkg, 'shared', 'native')
  const addons = Object.keys(createRequire(import.meta.url).cache).filter(
    (f) => f.endsWith('.node') && dirname(f) === dir,
  )
  const binary = join(dir, process.platform + '-' + process.arch)
  if (engine === 'js') {
    assert.deepEqual(addons, [])
  } else {
    // This host acceptance test targets the prebuilt Windows x64 delivery.
    // Auto must also select the verified binary if it is present.
    const digest = readFileSync(binary + '.sha256', 'utf8').trim()
    assert.match(digest, /^[0-9a-f]{64}$/)
    assert.deepEqual(addons, [binary + '.' + digest + '.node'])
    assert.equal(hash(addons[0]), digest)
    loaded.push(...addons)
  }
}
console.log('PROFILE', engine, 'Node', process.version, 'loaded-kernels', loaded.map(hash))
const watched = { runtime: [], route: [], tool: [], scope: [] }
const seenRuntimes = new WeakSet()
const observe = (k, item) => watched[k].push(new WeakRef(item))
const count = () =>
  Object.fromEntries(
    Object.entries(watched).map(([k, list]) => [k, [list.filter((ref) => ref.deref()).length, list.length]]),
  )
const open = plugins.g.Runtime.prototype.open
plugins.g.Runtime.prototype.open = function () {
  if (!seenRuntimes.has(this)) {
    seenRuntimes.add(this)
    observe('runtime', this)
  }
  this.launch = async () => ({
    file: process.execPath,
    args: [join(root, '../../chatgpt/test/mock-codex.mjs')],
    env: { ...process.env, MOCK_MODE: 'weekly' },
  })
  return open.call(this)
}
const libraries = await hostLibraries()
const { load, close } = libraries
const { Context } = await load('cordis')
const { ModelController } = await load('dsh-api-settings-controller')
const { AuxiliaryModel } = await load('dsh-auxiliary-model')
const { TokenMeter } = await load('dsh-token-meter')
const { LlmRuntime, BlockAssembler, createAssistantMessage, createToolResultMessage } = await load('dsh-llm')
const ctx = new Context(),
  registry = new Map(),
  cli = new Map(),
  live = new Set(),
  faults = []
const register = (map, id, obj) => {
  assert.ok(id && !map.has(id), 'duplicate ' + id)
  observe(map === registry ? 'route' : 'tool', obj)
  map.set(id, obj)
  return () => {
    assert.ok(map.get(id) === obj)
    map.delete(id)
  }
}
ctx.provide('connection', { fetch: { register: (r) => register(registry, r.path, r) } })
ctx.provide('tools', { register: (r) => register(cli, r.name, r) })
ctx.provide('credentials', {})
ctx.provide('tokenMeter', {
  estimateMessage: TokenMeter.prototype.estimateMessage,
  measure: () => ({ totalTokens: 900 }),
})
ctx.provide('sessions', {})
ctx.provide('sessionProjections', { register: async () => ({ stateOf: () => null }) })
const runtime = await ctx.plugin(LlmRuntime)
const llm = ctx.get('llm')
const primary = { provider: providers.g, model: 'gpt-test' }
ctx.provide('agentDefaultModel', { currentSelection: () => primary })
const auxiliary = await ctx.plugin(AuxiliaryModel, {
  model: 'automatic', candidates: [primary, { provider: providers.a, model: 'gemini-4-neon' }],
})
async function checkMenu(hidden) {
  const catalog = await ModelController.prototype.catalog.call({ ctx })
  assert.deepEqual(catalog.failures, [])
  assert.deepEqual(catalog.default, primary)
  const group = (k) => catalog.groups.find(item => item.id === providers[k])
  assert.equal(group('g').models.some(item => item.id === primary.model), !hidden)
  assert.ok(group('g').models.some(item => item.id === 'gpt-other'))
  assert.equal(!!group('a'), !hidden)
  assert.equal(catalog.routableProviders.includes(providers.a), !hidden)
  assert.deepEqual(catalog.auxiliaryAutomatic, hidden ? 'primary' : primary)
}
const rejected = (e) => faults.push(String(e))
process.on('unhandledRejection', rejected)
const updates = []
ctx.on('llm/models-updated', provider => { updates.push(provider) })
const prefs = '/api/dsh-yulia/providers'
const ids = { g: 'gpt', a: 'acp' }
let installed
async function control(key, enabled, status = 200) {
  const route = registry.get(prefs)
  const response = await route.fetch(new Request('http://localhost' + prefs, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(key ? { action: 'set', provider: ids[key], enabled } : { action: 'read' }),
  }))
  const result = await response.json()
  assert.equal(response.status, status, JSON.stringify(result))
  assert.equal(result.ok, status === 200)
  if (key && result.ok) assert.equal(result.providers[ids[key]].active, enabled, JSON.stringify(result))
  return result.providers
}
async function mountRoot(order) {
  assert.equal(registry.size + cli.size, 0)
  installed = await ctx.plugin(parent)
  observe('scope', installed)
  const data = await control()
  for (const key of order) {
    const state = data[ids[key]]
    assert.equal(state.enabled, true)
    assert.equal(state.active, true, JSON.stringify(data))
    assert.deepEqual(state.names, [providers[key]])
    live.add(key)
    await catalog(key)
  }
  check()
}
async function mount(key, hidden = false) {
  await control(key, true)
  live.add(key)
  await catalog(key, hidden)
  check()
}
async function catalog(key, hidden = false) {
  await wait(0)
  const models = await llm.listModels(providers[key])
  if (hidden) assert.deepEqual(models, [])
  else assert.ok(models.length > 0 && models.every((m) => m.provider === providers[key]), 'catalog ' + key)
}
async function dispose(key) {
  await control(key, false)
  live.delete(key)
  await wait(1)
  assert.equal(await llm.isModelInCatalog(providers[key], 'any'), false)
  check()
}
async function unmountRoot() {
  await installed.dispose()
  installed = undefined
  live.clear()
  await wait(1)
  check()
}
function check() {
  assert.equal(registry.has(prefs), !!installed)
  for (const name of ['status', 'network', 'logs', 'models/visibility'])
    assert.equal(registry.has('/api/dsh-gpt-yulia/' + name), live.has('g'), name)
  for (const url of [
    '/api/agy-subscription/status',
    '/api/agy-doctor/status',
    '/api/agy-doctor/logs',
    '/api/agy-doctor/check',
    '/api/agy-doctor/providers',
    '/api/agy-doctor/models/visibility',
  ])
    assert.equal(registry.has(url), live.has('a'), url)
  for (const name of ['antigravity_doctor', 'gemini_quota']) assert.equal(cli.has(name), live.has('a'), name)
}
const msg = (text) => ({ role: 'user', content: [{ type: 'text', text }] })
const echo = [
  {
    name: 'echo',
    parameters: { type: 'object', properties: { probe: { type: 'boolean' } } },
    description: 'offline fixture echo',
  },
]
const m = { a: 'gemini-4-neon' }
async function turn(k, sessionId, messages, tools = []) {
  const provider = providers[k]
  m[k] ??= (await llm.listModels(provider))[0].id
  const prepared = await llm.prepareCall({ provider, model: m[k] })
  assert.equal(prepared.config.model, m[k])
  const r = new BlockAssembler()
  for await (const piece of prepared.stream({
    ...prepared.config,
    sessionId,
    messages,
    tools,
    signal: AbortSignal.timeout(15000),
  }))
    r.push(piece)
  assert.ok(r.finish && !r.finish.failure, JSON.stringify(r.finish?.failure))
  return r
}
async function simple(k, sessionId) {
  const r = await turn(k, sessionId, [msg(k === 'a' ? 'hello' : 'phase:legacy')])
  assert.equal(r.finish.kind, 'stop')
  const text = r
    .blocks()
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('')
  if (k === 'g') assert.equal(text, 'answer')
  else assert.match(text, /mock answer for session/)
}
async function visibility(k, action, visible) {
  const route = registry.get((k === 'g' ? '/api/dsh-gpt-yulia' : '/api/agy-doctor') + '/models/visibility')
  const provider = providers[k]
  const response = await route.fetch(new Request('http://localhost' + route.path, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action, provider, id: m[k], visible }),
  }))
  const result = await response.json()
  assert.equal(result.ok, true, result.error)
  return result.modelVisibility.selected[provider]
}
async function checkHidden(k) {
  const provider = providers[k]
  const before = await llm.listModels(provider)
  assert.ok(before.some(entry => entry.id === m[k]))
  const count = updates.filter(key => key === provider).length
  await visibility(k, 'set', false)
  assert.equal(updates.filter(key => key === provider).length, count + 1)
  assert.equal(await llm.isModelInCatalog(provider, m[k]), false)
  assert.deepEqual(await llm.listModels(provider), before.filter(entry => entry.id !== m[k]))
  assert.equal((await visibility(k, 'read')).includes(m[k]), false)
}
async function checkAcpPtc() {
  const { withPtcTool } = await import('../../chatgpt/test/dsh-ptc.mjs')
  await withPtcTool(new Context(), libraries, async ({ tools, system }) => {
    const history = [system, msg('KW_DSH_PTC KW_TOOL:run_code')]
    const send = () => turn('a', 'acp-ptc', history, tools)
    const first = await send()
    assert.equal(first.finish.kind, 'tool-calls')
    const call = first.blocks().find(block => block.type === 'tool-call')
    assert.equal(call.name, 'run_code')
    assert.deepEqual(JSON.parse(call.arguments), {
      code: 'inspect(await tools.double({ n: 461 }))', description: 'Double the test number',
    })
    history.push(
      createAssistantMessage({ source: { provider: providers.a, model: m.a }, content: first.blocks() }),
      createToolResultMessage({ callId: call.id, isError: false, content: [{ type: 'text', text: 'ptc-922' }] }),
    )
    const last = await send()
    assert.equal(last.finish.kind, 'stop')
    assert.ok(last.blocks().some(block => block.type === 'text' && block.text.includes('ptc-922')))
  })
  console.log('PASS DSH PTC schema and tools:sdk via ACP MCP tool exchange')
}

async function toolsInParallel(sessionId) {
  const start = { a: msg('KW_TOOL:echo'), g: msg('tool') }
  const [a, g] = await Promise.all(['a', 'g'].map((k) => turn(k, sessionId, [start[k]], echo)))
  const complete = async (k, result) => {
    assert.equal(result.finish.kind, 'tool-calls')
    const call = result.blocks().find((b) => b.type === 'tool-call')
    assert.equal(call.name, 'echo')
    const text = 'echo-' + k + '-' + sessionId
    const r = await turn(
      k,
      sessionId,
      [
        start[k],
        createAssistantMessage({ source: { provider: providers[k], model: m[k] }, content: result.blocks() }),
        createToolResultMessage({ callId: call.id, isError: false, content: [{ type: 'text', text }] }),
      ],
      echo,
    )
    assert.equal(r.finish.kind, 'stop')
    const answer = r
      .blocks()
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('')
    assert.ok(
      answer.includes(text) && !answer.includes('echo-' + (k === 'g' ? 'a' : 'g') + '-'),
      k + ' mixed tool reply ' + answer.slice(0, 120),
    )
  }
  for (const key of ['g', 'a']) {
    const guarded = await control(key, false, 409)
    assert.equal(guarded[ids[key]].active, true)
  }
  console.log('PASS pending tools prevent disabling either provider')
  await checkMenu(false)
  await Promise.all([checkHidden('g'), checkHidden('a')])
  await checkMenu(true)
  await Promise.all([complete('g', g), complete('a', a)])
  for (const k of ['g', 'a']) {
    await visibility(k, 'set', true)
    assert.equal(await llm.isModelInCatalog(providers[k], m[k]), true)
    await visibility(k, 'all')
  }
  await checkMenu(false)
  console.log('PASS DSH picker + auxiliary catalogs, update events and pending tools for both hidden models')
}
async function checkLogs(k, pending = false) {
  const route = registry.get(k === 'g' ? '/api/dsh-gpt-yulia/logs' : '/api/agy-doctor/logs')
  const response = await route.fetch(new Request('http://localhost' + route.path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  }))
  const data = await response.json()
  assert.ok(data.ok && response.headers.get('cache-control') === 'no-store')
  const { report } = data
  assert.equal(report.version, manifest.version)
  assert.equal(report.engine, engine === 'js' ? 'js' : 'rust')
  assert.equal(report.plugin, k === 'g' ? 'dsh-gpt-yulia' : 'dsh-acp-yulia')
  const state = k === 'g' ? report.bridge : report.bridges[0]
  const events = k === 'g' ? report.events : state.events
  assert.equal(state.pendingTools, pending ? 1 : 0)
  assert.ok(events.some(event => event.event === 'tool.handoff'))
  assert.ok(events.some(event => event.event === 'tool.results'))
  assert.ok(events.some(event => event.event === 'turn.complete'))
  assert.doesNotMatch(JSON.stringify(data), /KW_TOOL|dual-tools-|same-id-|parked-|PENDING-RESULT|mock answer|echo-[ag]-/)
}
async function checkAliases() {
  const aliases = registry.get('/api/agy-doctor/providers')
  const response = await aliases.fetch(
    new Request('http://localhost' + aliases.path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    }),
  )
  assert.deepEqual(await response.json(), { ok: true, providers: ['antigravity'] })
}
async function hotWhileWaiting(k, other, sessionId) {
  const start = msg(k === 'a' ? 'KW_TOOL:echo' : 'tool')
  const result = await turn(k, sessionId, [start], echo)
  assert.equal(result.finish.kind, 'tool-calls')
  const call = result.blocks().find((b) => b.type === 'tool-call')
  assert.equal(call.name, 'echo')
  await checkLogs(k, true)
  const text = 'PENDING-RESULT-' + k + '-' + sessionId
  await dispose(other)
  const response = await turn(
    k,
    sessionId,
    [
      start,
      createAssistantMessage({ source: { provider: providers[k], model: m[k] }, content: result.blocks() }),
      createToolResultMessage({ callId: call.id, isError: false, content: [{ type: 'text', text }] }),
    ],
    echo,
  )
  assert.equal(response.finish.kind, 'stop')
  assert.ok(
    response
      .blocks()
      .filter((b) => b.type === 'text')
      .some((b) => b.text.includes(text)),
  )
  await mount(other)
  console.log('PASS', k, 'parked tool result survived unloading', other)
}
const activeHandles = () =>
  process._getActiveHandles().filter((h) => ['Server', 'ChildProcess'].includes(h.constructor.name))
async function verifyIdle() {
  for (let i = 0; i < 80 && activeHandles().length; i++) await wait(25)
  assert.deepEqual(
    activeHandles().map((h) => h.constructor.name),
    [],
  )
}
// Release test-owned WeakRefs and notifications in bounded batches on long runs.
// Sample only after disposals settle. These metrics cover the entire Node host.
async function sampleBatch(cycle) {
  await wait(200)
  globalThis.gc()
  globalThis.gc()
  const remaining = count()
  console.log('GROUP', cycle, JSON.stringify(remaining))
  assert.ok(Object.values(remaining).every(([alive, n]) => !alive && n > 0))
  if (cycle < Number(repeat)) {
    for (const refs of Object.values(watched)) refs.length = 0
    updates.length = 0
  }
  await wait(2)
  globalThis.gc()
  globalThis.gc()
  const { heapUsed: heap, external, arrayBuffers: ab } = process.memoryUsage()
  const spaces = Object.fromEntries(getHeapSpaceStatistics().map(s => [s.space_name, s.space_used_size]))
  const {
    code_and_metadata_size: code,
    bytecode_and_metadata_size: bytecode,
    external_script_source_size: source,
  } = getHeapCodeStatistics()
  const {
    number_of_native_contexts: contexts,
    number_of_detached_contexts: detached,
    used_global_handles_size: handles,
  } = getHeapStatistics()
  const resources = process.getActiveResourcesInfo().sort().join(',')
  console.log('SPACES', cycle, JSON.stringify({
    heap, external, ab, code, bytecode, source, contexts, detached, handles, ...spaces, resources,
  }))
}
async function checkRecovery() {
  installed = await ctx.plugin(parent)
  const first = await control()
  assert.ok(first.gpt.active && !first.acp.active && first.acp.error)
  assert.equal(first.acp.waiting, false)
  assert.equal(readFileSync(process.env.DSH_AGY_LOCAL_FILE, 'utf8'), '{')
  live.add('g')
  check()
  writeFileSync(process.env.DSH_AGY_LOCAL_FILE, JSON.stringify(fixtureA))
  await mount('a')
  assert.equal((await control()).gpt.instance, first.gpt.instance)
  console.log('PASS corrected ACP file loads in the same host without restarting GPT')

  // Stop precisely inside a cold prepareCall without using a wall-clock delay.
  const proto = plugins.g.Runtime.prototype
  const original = proto.models
  let entered, release
  const started = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { release = resolve })
  proto.models = async function (...args) {
    entered()
    await gate
    return original.apply(this, args)
  }
  try {
    const pending = llm.prepareCall({ ...primary, signal: AbortSignal.timeout(8000) })
    await Promise.race([started, pending.then(() => assert.fail('missing cold lookup'))])
    assert.equal((await control('g', false, 409)).gpt.active, true)
    release()
    assert.equal((await pending).config.model, primary.model)
  } finally {
    release()
    proto.models = original
  }
  await dispose('g')
  assert.notEqual((await control('g', true)).gpt.instance, first.gpt.instance)
  live.add('g')
  check()
  await unmountRoot()
  await verifyIdle()
  console.log('PASS GPT preparation blocks disabling until the lookup settles')
}
async function checkStartup() {
  assert.equal(registry.size + cli.size, 0)
  for (const keys of [[], ['g'], ['a']]) {
    const flags = { gpt: keys.includes('g'), acp: keys.includes('a') }
    writeFileSync(process.env.DSH_YULIA_LOCAL_FILE, JSON.stringify({ enabled: flags }))
    installed = await ctx.plugin(parent)
    observe('scope', installed)
    const data = await control()
    for (const k of ['g', 'a']) {
      assert.equal(data[ids[k]].enabled, keys.includes(k))
      assert.equal(data[ids[k]].active, keys.includes(k), JSON.stringify(data))
      if (keys.includes(k)) {
        live.add(k)
        await catalog(k)
      } else assert.equal(await llm.isModelInCatalog(providers[k], m[k]), false)
    }
    check()
    if (!keys.length) assert.equal(registry.size + cli.size, 1)
    await unmountRoot()
    assert.equal(registry.size + cli.size, 0)
    await verifyIdle()
  }
  writeFileSync(process.env.DSH_YULIA_LOCAL_FILE, '{}')
  console.log('PASS both disabled, GPT only and ACP only start without the other adapter')
}
const memory = []

try {
  await checkRecovery()
  await checkStartup()
  for (let i = 0; i < Number(repeat); i++) {
    const order = i % 2 ? ['a', 'g'] : ['g', 'a']
    await mountRoot(order)
    await checkAliases()
    if (i === 0) await checkAcpPtc()
    console.log('PASS registered', order.join(','), 'routes', registry.size, 'tools', cli.size)
    await Promise.all(order.map((k) => simple(k, 'same-id-' + i)))
    console.log('PASS simultaneous replies with identical DSH session id')
    await toolsInParallel('dual-tools-' + i)
    await Promise.all(order.map(k => checkLogs(k)))
    console.log('PASS exports contain tool handoffs and results without session ids or payloads')
    console.log('PASS simultaneous echoed tool replies are isolated by provider')
    await hotWhileWaiting(order[1], order[0], 'parked-' + i)
    const reload = order[0]
    assert.deepEqual(await visibility(reload, 'none'), [])
    assert.deepEqual(await llm.listModels(providers[reload]), [])
    await dispose(reload)
    await simple(order[1], 'survivor-' + i)
    await mount(reload, true)
    assert.deepEqual(await visibility(reload, 'read'), [])
    assert.equal(await visibility(reload, 'all'), undefined)
    assert.equal(await llm.isModelInCatalog(providers[reload], m[reload]), true)
    console.log('PASS empty selection persisted across hot reload and restored', reload)
    await Promise.all(order.map((k) => simple(k, 'after-reload-' + i)))
    console.log('PASS survivor reply and both providers after hot reload', order[0])
    await unmountRoot()
    assert.equal(registry.size + cli.size, 0)
    await verifyIdle()
    if (globalThis.gc) {
      globalThis.gc()
      globalThis.gc()
      if (sampleEvery && ((i + 1) % sampleEvery === 0 || i + 1 === Number(repeat))) {
        await sampleBatch(i + 1)
      }
      memory.push(process.memoryUsage().heapUsed)
      console.log('AFTER_GC', i + 1, JSON.stringify(count()))
    }
    console.log('PASS no remaining routes, tools, child processes or server handles')
  }
  await wait(200)
  if (globalThis.gc) {
    globalThis.gc()
    globalThis.gc()
    console.log('After settle', JSON.stringify(count()))
    assert.ok(Object.values(count()).every(([remaining, n]) => !remaining && n > 0))
  }
  console.log('Host heap samples after GC', JSON.stringify(memory))
  assert.deepEqual(faults, [])
  assert.deepEqual(JSON.parse(readFileSync(process.env.DSH_AGY_LOCAL_FILE)), fixtureA)
  assert.deepEqual(JSON.parse(readFileSync(process.env.DSH_GPT_LOCAL_FILE)), fixtureG)
  console.log('PASS no unhandled rejections, unchanged isolated configurations')
} finally {
  if (installed) await unmountRoot()
  await auxiliary.dispose()
  await runtime.dispose()
  close()
  process.off('unhandledRejection', rejected)
}
