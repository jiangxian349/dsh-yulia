import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'

const root = mkdtempSync(join(tmpdir(), 'acp-ssh-'))
const route = {
  id: 'primary', provider: 'antigravity', providerName: 'Offline', mode: 'ssh',
  sshHost: 'stub.invalid', sshKey: 'dummy-key', mcpPort: 0, remotePort: 0,
  home: '$HOME/.dsh-antigravity', modelId: 'stub-model', staticModels: true,
}
delete process.env.DSH_AGY_ACP_COMMAND
Object.assign(process.env, {
  DSH_AGY_WARMUP: '0', DSH_AGY_NO_TUNNEL: '0', DSH_AGY_DOCTOR: '0',
  DSH_AGY_LOCAL_FILE: join(root, 'config.json'), DSH_AGY_MODELS_CACHE_FILE: join(root, 'models.json'),
  DSH_AGY_SESSION_STORE: join(root, 'sessions.json'),
})
writeFileSync(process.env.DSH_AGY_LOCAL_FILE, JSON.stringify({ proxy: { mode: 'direct' }, routes: [route] }))

// Load the actual runtime with in-memory SSH and HTTP endpoints. Neither mock binds a socket.
const file = new URL('../index.js', import.meta.url)
const code = readFileSync(file, 'utf8')
  .replace(/from '(\.{1,2}\/[^']+)'/g, (_, name) => "from '" + new URL(name, file).href + "'")
  .replace("import { execFile, spawn } from 'node:child_process'", 'const { execFile, spawn } = globalThis.sshFixture')
  .replace("await import('node:http')", 'globalThis.sshFixture')
assert.ok(!code.includes("from 'node:child_process'") && !code.includes("await import('node:http')"))

const children = [], requests = [], messages = []
let intercept, promptReply, nextId = 0
globalThis.sshFixture = {
  execFile() { throw new Error('unexpected process') },
  createServer() {
    const server = new EventEmitter()
    server.listen = port => {
      server.listening = true
      server.address = () => ({ port: port || 24400 })
      queueMicrotask(() => server.emit('listening'))
    }
    server.close = () => { server.listening = false }
    return server
  },
  spawn(bin, args) {
    assert.equal(bin, 'ssh')
    const command = args.at(-1)
    const kind = args.includes('-N') ? 'forward' : command.includes('/health') ? 'probe'
      : command.includes('DSH_PREP_OK') ? 'prep' : command.includes('free -m') ? 'report' : 'front'
    const c = Object.assign(new EventEmitter(), {
      args, kind, exitCode: null, killed: false,
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      finish(code, error = '') {
        if (error) this.stderr.write(error)
        this.exitCode = code
        this.emit('exit', code)
      },
      kill() { this.killed = true; this.finish(null); return true },
    })
    children.push(c)
    c.stdin.on('data', bytes => {
      const { id, method, params } = JSON.parse(bytes.toString())
      requests.push({ method, params })
      const result = {}
      if (method === 'initialize') result.agentInfo = { name: 'stub', version: '1.6.0' }
      if (method === 'session/new') result.sessionId = 'stub-' + (++nextId)
      if (method === 'session/prompt') {
        const update = { sessionUpdate: 'agent_message_chunk', messageId: 'm' + requests.length, content: { type: 'text', text: 'ok' } }
        queueMicrotask(() => c.stdout.write(JSON.stringify({
          jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update },
        }) + '\n'))
        if (promptReply) {
          const reply = promptReply
          queueMicrotask(() => c.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...reply }) + '\n'))
          return
        }
        result.stopReason = 'end_turn'
      }
      queueMicrotask(() => c.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n'))
    })
    if (!intercept?.(c) && ['probe', 'prep', 'report'].includes(kind)) queueMicrotask(() => c.finish(0))
    return c
  },
}
const { Runtime, apply } = await import('data:text/javascript;base64,' + Buffer.from(code + '\nexport { Runtime }').toString('base64'))
test.after(() => { delete globalThis.sshFixture; rmSync(root, { recursive: true, force: true }) })

function runtime(t) {
  children.length = requests.length = messages.length = 0
  intercept = promptReply = null
  const rt = new Runtime({ logger: { info() {} } }, route)
  Object.defineProperty(rt, 'store', { value: new Map() })
  t.after(() => rt.stop())
  return rt
}

async function turn(rt) {
  messages.push({ role: 'user', id: 'u' + messages.length, content: [{ type: 'text', text: 'turn ' + messages.length }] })
  let end
  for await (const item of rt.stream({ sessionId: 'test', provider: route.provider, model: route.modelId, messages, tools: [] })) end = item
  return end.reason.kind
}

test('initial failure only schedules one reconnect and a recovered route can chat without a doctor', { timeout: 10000 }, async t => {
  const rt = runtime(t)
  const restored = Promise.withResolvers()
  let n = 0
  intercept = c => {
    if (c.kind === 'forward' && !n++) {
      queueMicrotask(() => c.finish(255, 'Connection refused'))
      return true
    }
    if (c.kind === 'probe') restored.resolve()
  }
  await assert.rejects(rt.start(), /Connection refused/)
  assert.equal(rt.tunnelAttempts, 1)
  const hold = setTimeout(() => restored.reject(new Error('missing retry')), 6000)
  try { await restored.promise } finally { clearTimeout(hold) }
  await rt.ready
  assert.equal(rt.tunnelVerified, true)
  assert.equal(await turn(rt), 'stop')
  await rt.stop()
  const fronts = children.filter(c => c.kind === 'front')
  assert.equal(fronts.length, 1)
  assert.equal(fronts[0].killed, true)
})

test('verification cannot overwrite stop or an exited forward', async t => {
  for (const stop of [true, false]) {
    const rt = runtime(t)
    const probe = Promise.withResolvers()
    intercept = c => { if (c.kind === 'probe') { probe.resolve(c); return true } }
    const rejected = assert.rejects(rt.start(), /aborted|exited during verification/i)
    const c = await probe.promise
    if (stop) await rt.stop()
    else rt.tunnel.finish(255, 'Connection reset')
    c.finish(0)
    await rejected
    assert.equal(c.killed, true)
    assert.equal(rt.tunnelVerified, false)
    assert.equal(children.filter(c => c.kind === 'probe').length, 1)
    await rt.stop()
  }
})

test('dynamic SSH port is valid on the first forward and after three rotations', { timeout: 15000 }, async t => {
  const rt = runtime(t)
  let rejectPort = false
  intercept = c => {
    if (c.kind === 'forward' && rejectPort) {
      rejectPort = false
      queueMicrotask(() => c.finish(255, 'remote port forwarding failed'))
      return true
    }
  }
  await rt.start()
  assert.ok(children[0].args.includes('127.0.0.1:24400:127.0.0.1:24400'))
  assert.match(children[1].args.at(-1), /:24400\/health/)
  for (let i = 0; i < 4; i++) {
    if (i) { rt.tunnel.finish(255, 'lost'); rejectPort = true }
    assert.equal(await turn(rt), 'stop')
    const newCalls = requests.filter(r => r.method === 'session/new')
    assert.equal(newCalls.length, i + 1)
    assert.equal(Number(new URL(newCalls.at(-1).params.mcpServers[0].url).port), rt.remotePort)
  }
})

test('failed remote preparation prevents front launch and can be retried safely', async t => {
  const rt = runtime(t)
  intercept = c => {
    if (c.kind === 'prep') { queueMicrotask(() => c.finish(1, 'failed')); return true }
  }
  await rt.start()
  await assert.rejects(rt.link.start(), /remote home prep exited/)
  assert.equal(children.some(c => c.kind === 'front'), false)
  intercept = null
  await rt.link.start()
  assert.equal(children.filter(c => c.kind === 'prep').length, 2)
  assert.equal(children.filter(c => c.kind === 'front').length, 1)
})


test('session storage and model cache follow provider, local home and SSH endpoint', () => {
  const variants = [
    route, { ...route, sshHost: 'second.invalid' }, { ...route, provider: 'other' },
    { ...route, mode: 'local', agyHome: join(root, 'home-a') },
    { ...route, mode: 'local', agyHome: join(root, 'home-b') },
  ]
  const runtimes = variants.map(r => new Runtime({}, { ...r, staticModels: false }))
  const keys = runtimes.map(rt => rt.persistedKey('same:main'))
  assert.equal(new Set(keys).size, runtimes.length)
  assert.ok(keys.every(key => !key.includes('dummy-key') && !key.includes('.invalid')))
  const original = runtimes[0]
  original.catalog.applySnapshot([{ id: 'server-only', name: 'server' }], { source: 'live-acp' })
  for (const item of variants.slice(1)) {
    const rt = new Runtime({}, { ...item, staticModels: false })
    assert.equal(rt.catalog.list().some(m => m.id === 'server-only'), false)
  }
  const resumed = new Runtime({}, { ...route, remotePort: 24321, staticModels: false })
  assert.equal(resumed.persistedKey('same:main'), keys[0])
  assert.ok(resumed.catalog.list().some(m => m.id === 'server-only'))
})

test('configuration rejects duplicate ids and providers before registering any adapter', async () => {
  const { routes } = await import('../deployment.js')
  const save = entries => writeFileSync(process.env.DSH_AGY_LOCAL_FILE, JSON.stringify({ routes: entries }))
  try {
    save([route, { ...route, provider: 'other' }])
    assert.throws(routes, /id.*重复/)
    save([route, { ...route, id: 'other' }])
    assert.throws(routes, /provider.*重复/)
  } finally { save([route]) }
})

test('diagnosis and cooldown do not cross runtimes, SSH never reads or resets local proxy', async t => {
  const { Doctor } = await import('../doctor/index.js')
  const log = []
  const runtime = (id, mode, count) => ({
    route: { ...route, id, provider: id, mode },
    statusSnapshot: () => ({ mode, mcpPort: 24400, linkAlive: true, streamingConversations: count }),
    restartFront: async () => { log.push('restart-' + id) },
  })
  const a = runtime('a', 'ssh', 0), b = runtime('b', 'ssh', 1), local = runtime('c', 'local', 1)
  const doctor = new Doctor({}, [a, b, local], {
    getConfig: () => ({ enabled: true, clash: { enabled: false } }),
    getProxyConfig: () => ({ mode: 'direct' }),
    proxyManager: {
      resolveUpstream: async () => { log.push('local'); return { mode: 'direct', source: 'direct' } },
      gateway: { resetActiveTunnels: () => log.push('reset') },
    },
  })
  t.after(() => { doctor.dispose(); process.env.DSH_AGY_DOCTOR = '0' })
  process.env.DSH_AGY_DOCTOR = '1'
  const fail = r => doctor.onTurnFailure(new Error('SSH connection reset'), r)
  const [first, second, same] = await Promise.all([fail(a), fail(b), fail(a)])
  assert.equal(first, same)
  assert.notEqual(first, second)
  assert.deepEqual(log, ['restart-a', 'restart-b'])
  assert.deepEqual([first.provider, second.provider], ['a', 'b'])
  const blocked = r => doctor.onTurnFailure(new Error('HTTP 403'), r)
  assert.equal((await blocked(local)).rootCause, 'region_blocked')
  assert.equal((await blocked(local)).cached, true)
  assert.equal((await blocked(b)).provider, 'b')
})

test('quota cache follows config changes without editing the previous runtime catalog', async t => {
  const { applyQuota, invalidateQuotaCache } = await import('../quota.js')
  const a = { ...route, quotaUrl: 'https://a.invalid', quotaCredential: 'fixture' }
  const b = { ...a, sshHost: 'changed.invalid', quotaUrl: 'https://b.invalid' }
  const save = r => writeFileSync(process.env.DSH_AGY_LOCAL_FILE, JSON.stringify({ routes: [r] }))
  t.after(() => { save(route); invalidateQuotaCache() })
  const models = []
  const rt = { route: a, catalog: { ingestBridgeModels: entries => models.push(entries[0].id) } }
  let api
  const ctx = {
    effect: fn => fn(), inject: (_deps, fn) => fn(ctx), tools: { register() {} },
    connection: { fetch: { register: def => { api = def } } },
    credentials: { resolve: async () => ({ value: 'stub' }) },
  }
  t.mock.method(globalThis, 'fetch', async url => {
    const id = new URL(url).hostname[0]
    if (url.endsWith('/account')) return Response.json({ email: id + '@stub.invalid' })
    if (url.endsWith('/usage')) return Response.json({ groups: [{ name: 'Gemini', buckets: [{ window: 'weekly', remaining_fraction: 0.5 }] }] })
    return Response.json({ data: [{ id }] })
  })
  save(a)
  applyQuota(ctx, [rt])
  const get = async force => (await api.fetch({ text: () => JSON.stringify({ force }) })).json()
  assert.equal((await get(false)).account.email, 'a@stub.invalid')
  save(b)
  assert.equal((await get(false)).account.email, 'b@stub.invalid')
  assert.equal((await get(true)).account.email, 'b@stub.invalid')
  assert.deepEqual(models, ['a'])
})

test('malformed prompt replies reject even without a timer and cannot turn a partial message into success', { timeout: 4000 }, async t => {
  const rt = runtime(t)
  await rt.start()
  await rt.link.start()
  for (const payload of [{}, { result: {} }, { error: { message: { toString: null } } },
    { result: { stopReason: 'end_turn' }, error: { message: 'both' } }]) {
    promptReply = payload
    await assert.rejects(rt.link.request('session/prompt', { sessionId: 'partial', prompt: [] }, 0), { code: 'INVALID_RESPONSE' })
    assert.equal(rt.link.pending.size, 0)
  }
  promptReply = null
  const result = await rt.link.request('session/prompt', { sessionId: 'partial', prompt: [] }, 0)
  assert.equal(result.stopReason, 'end_turn')
})

test('a later adapter collision undoes every earlier registration before any startup', async t => {
  const before = readFileSync(process.env.DSH_AGY_LOCAL_FILE)
  const routes = ['alpha', 'beta', 'taken'].map(id => ({ ...route, id, provider: id }))
  writeFileSync(process.env.DSH_AGY_LOCAL_FILE, JSON.stringify({ routes }))
  const effects = [], removed = [], starts = t.mock.method(Runtime.prototype, 'start', async () => {})
  t.after(async () => {
    writeFileSync(process.env.DSH_AGY_LOCAL_FILE, before)
    for (const fn of effects.reverse()) await fn?.()
  })
  const ctx = {
    effect(fn) { effects.push(fn()) },
    llm: { registerAdapter([provider]) {
      if (provider === 'taken') throw new Error('duplicate provider')
      return () => {
        removed.push(provider)
        if (provider === 'beta') throw new Error('cleanup failed')
      }
    } },
  }
  assert.throws(() => apply(ctx), /duplicate provider/)
  assert.equal(starts.mock.callCount(), 0)
  assert.deepEqual(removed, ['beta', 'alpha'])
})

test('stdout EOF detaches immediately but preserves the real exit status before a replacement starts', async t => {
  const rt = runtime(t)
  await rt.start()
  const link = rt.link
  await link.start()
  const peer = link.child
  peer.stdin.removeAllListeners('data')
  const failure = assert.rejects(link.request('session/new', {}, 0), /agy acp exited/)
  peer.stderr.write('private-diagnostic-marker')
  peer.stdout.end()
  await failure
  assert.equal(peer.killed, false)
  assert.equal(link.alive, false)
  assert.equal(link.pending.size, 0)
  const next = link.start()
  assert.equal(children.filter(c => c.kind === 'front').length, 1)
  peer.finish(37)
  await next
  assert.equal(peer.killed, false)
  assert.notEqual(link.child, peer)
  peer.stdin.emit('error', Object.assign(new Error('old pipe'), { code: 'EPIPE' }))
  assert.equal(link.alive, true)
  const exits = rt.events.snapshot().events.filter(e => e.event === 'acp.exit')
  assert.equal(exits.length, 1)
  assert.equal(exits[0].exitCode, 37)
  assert.equal(exits[0].pending, 1)
  assert.equal(exits[0].origin, 'stdout')
  assert.equal(exits[0].forced, false)
  assert.ok(!JSON.stringify(exits).includes('private-diagnostic-marker'))
})

test('a peer that closes stdout and stays alive is reaped even during shutdown', { timeout: 3000 }, async t => {
  const rt = runtime(t)
  await rt.start()
  const link = rt.link
  await link.start()
  const peer = link.child
  const ended = new Promise(resolve => peer.stdout.once('end', resolve))
  peer.stdout.end()
  await ended
  await link.stop()
  assert.equal(peer.killed, true)
  assert.equal(link.retiring.size, 0)
  assert.equal(link.pending.size, 0)
  const exits = rt.events.snapshot().events.filter(e => e.event === 'acp.exit')
  assert.equal(exits.length, 1)
  assert.equal(exits[0].forced, true)
  assert.equal(exits[0].exitCode, undefined)
})

test('exit before the last stdout read drains the reply and records the terminating signal', async t => {
  const rt = runtime(t)
  await rt.start()
  const link = rt.link
  await link.start()
  const peer = link.child
  const reply = link.request('session/prompt', { sessionId: 'drain', prompt: [] }, 0)
  peer.signalCode = 'SIGTERM'
  peer.emit('exit', null, 'SIGTERM')
  assert.equal(link.alive, false)
  await assert.rejects(link.request('session/new', {}, 0), /not running/)
  // Another client can ask for a front while the last reply is draining.
  const restart = link.start()
  assert.equal((await reply).stopReason, 'end_turn')
  await new Promise(resolve => { peer.stdout.once('end', resolve); peer.stdout.end() })
  await restart
  assert.equal(link.alive, true)
  assert.notEqual(link.child, peer)
  assert.equal(peer.killed, false)
  const exits = rt.events.snapshot().events.filter(e => e.event === 'acp.exit')
  assert.equal(exits.length, 1)
  assert.equal(exits[0].signal, 'SIGTERM')
  assert.equal(exits[0].forced, false)
})

test('a broken pipe does not discard confirmed answers or complete an unconfirmed prompt', async t => {
  const rt = runtime(t)
  await rt.start()
  const link = rt.link
  await link.start()
  const peer = link.child
  const failures = []
  for (const id of ['done', 'pending']) {
    link.register(id, { detachCompleted: () => id === 'done', fail: () => failures.push(id) })
  }
  peer.stdin.emit('error', Object.assign(new Error('private-pipe-marker'), { code: 'EPIPE' }))
  peer.stdout.emit('error', new Error('late error'))
  assert.deepEqual(failures, ['pending'])
  assert.equal(link.listeners.size, 0)
  assert.equal(peer.killed, true)
  const exits = rt.events.snapshot().events.filter(e => e.event === 'acp.exit')
  assert.equal(exits.length, 1)
  assert.equal(exits[0].origin, 'stdin')
  assert.equal(exits[0].code, 'EPIPE')
  assert.ok(!JSON.stringify(exits).includes('private-pipe-marker'))
})
