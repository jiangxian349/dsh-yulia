import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { Runtime } from '../index.js'
import { networkControl } from '../network.js'
import { settings } from '../deployment.js'
import { ProxyManager } from '../proxy/manager.js'

test('network controls whitelist settings, mask secrets, reject bad changes and protect in-flight calls', async t => {
  const dir = mkdtempSync(join(process.cwd(), 'network-test-'))
  const file = join(dir, 'settings.local.json')
  writeFileSync(file, JSON.stringify({ codexBinary: 'original', contextWindow: 88888, proxy: { mode: 'inherit' } }))
  const rt = new Runtime({}, settings({ DSH_GPT_LOCAL_FILE: file }))
  t.after(async () => { await rt.close(); rmSync(dir, { recursive: true, force: true }) })
  const url = 'http://hidden:secret@127.0.0.1:9999'
  const params = { action: 'save', mode: 'custom', custom: url, codexBinary: 'malicious', isolated: { mihomoBinary: 'malicious' } }
  rt.locks.add('main')
  await assert.rejects(networkControl(rt, params), /正在/)
  rt.locks.clear()
  rt.sessions.set('pending', { calls: new Map([['call1', 1]]) })
  await assert.rejects(networkControl(rt, params), /等待工具/)
  rt.sessions.clear()
  const result = await networkControl(rt, params)
  assert.doesNotMatch(JSON.stringify(result), /secret|hidden/)
  assert.equal(result.custom, 'http://***@127.0.0.1:9999')
  const cfg = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(cfg.proxy.customUrl, url)
  assert.equal(cfg.contextWindow, 88888)
  assert.equal(cfg.codexBinary, 'original')
  assert.equal(cfg.proxy.isolated.mihomoBinary, undefined)
  await assert.rejects(networkControl(rt, { ...params, custom: 'file:///secret' }), /有效/)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), cfg)
  await networkControl(rt, { action: 'save', mode: 'direct' })
  assert.equal(rt.config.proxy.mode, 'direct')
  assert.equal(process.env.HTTP_PROXY === url, false)
})

test('a route change can interrupt a stuck quota read, without replaying it or losing a tool request', async t => {
  const dir = mkdtempSync(join(process.cwd(), 'network-test-'))
  const file = join(dir, 'settings.local.json')
  const rt = new Runtime({}, settings({ DSH_GPT_LOCAL_FILE: file }))
  t.after(async () => { await rt.close(); rmSync(dir, { recursive: true, force: true }) })
  let finish, started, calls = 0
  const ready = new Promise(resolve => { started = resolve })
  const rpc = { async request(method) {
    if (method === 'account/read') return { account: { type: 'chatgpt', planType: 'prolite' } }
    if (method === 'model/list') return { data: [{ model: 'test' }] }
    assert.equal(method, 'account/rateLimits/read')
    if (++calls === 1) return new Promise((_, reject) => { finish = reject; started() })
    return { rateLimits: { primary: { usedPercent: 75, windowDurationMins: 10080 } } }
  } }
  rt.connect = async () => rpc
  const request = assert.rejects(rt.status(true), e => e.code === 'ABORTED')
  await ready
  rt.sessions.set('pending', { calls: new Map([['tool', 1]]) })
  const change = () => networkControl(rt, { action: 'save', mode: 'direct' })
  await assert.rejects(change(), /等待工具/)
  assert.ok(!rt.statusRead.signal.aborted)
  rt.sessions.clear()
  const changed = await change()
  assert.equal(changed.mode, 'direct')
  await request
  const status = await rt.status(true)
  finish(new Error('timeout'))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(status.windows[0].remaining, 25)
  assert.equal(rt.statusCache.data.planType, 'prolite')
  assert.equal(calls, 2)
})

test('isolated fallback choice persists, failed strict preview keeps the previous connection', async t => {
  const dir = mkdtempSync(join(process.cwd(), 'network-test-'))
  const file = join(dir, 'settings.local.json')
  const rt = new Runtime({}, settings({ DSH_GPT_LOCAL_FILE: file }))
  t.after(async () => { await rt.close(); rmSync(dir, { recursive: true, force: true }) })
  rt.proxy.sidecar.ensureStarted = async () => ({ ok: false, error: 'unavailable' })
  rt.proxy.deps.getClashState = async () => ({ available: true, mixedPort: 7890, mode: 'rule' })
  const params = { action: 'save', mode: 'clash_isolated' }
  const first = await networkControl(rt, params)
  assert.equal(first.allowSharedFallback, true)
  assert.equal(first.sharedFallback, true)
  const strict = { ...params, allowSharedFallback: false }
  await assert.rejects(networkControl(rt, strict), /已保留原设置/)
  assert.notEqual(settings({ DSH_GPT_LOCAL_FILE: file }).proxy.isolated.allowSharedFallback, false)
  assert.equal((await networkControl(rt, { action: 'read' })).sharedFallback, true)
  rt.proxy.sidecar.ensureStarted = async () => ({ ok: true, port: 12010, activeNode: 'Work' })
  const saved = await networkControl(rt, strict)
  assert.equal(saved.sharedFallback, false)
  assert.equal(saved.allowSharedFallback, false)
  assert.equal(settings({ DSH_GPT_LOCAL_FILE: file }).proxy.isolated.allowSharedFallback, false)
  let current = 'DIRECT'
  rt.proxy.sidecar.getClashState = async () => ({ activeNode: current, nodes: [{ name: 'Work' }] })
  rt.proxy.sidecar.selectNode = async name => { current = name; return { ok: true } }
  rt.proxy.sidecar.ensureStarted = async () => ({ ok: current === 'Work', port: 12010, activeNode: current })
  const repaired = await networkControl(rt, { action: 'select', node: 'Work' })
  assert.equal(repaired.nodes[0].active, true)
  assert.equal(settings({ DSH_GPT_LOCAL_FILE: file }).proxy.isolated.node, 'Work')
})

test('failover probes eligible isolated nodes, respects priority and leaves shared Clash untouched', async () => {
  const nodes = ['current','blocked','DIRECT','slow','fast'].map(name => ({ name, isSpecial: name === 'DIRECT' }))
  const cfg = { mode: 'clash_isolated', isolated: { disabledNodes: ['blocked'], nodePriority: ['fast', 'slow'] } }
  const probes = [], selected = []
  const sidecar = {
    async ensureStarted() { return { ok: true, port: 12010, activeNode: 'current' } },
    async getClashState() { return { activeNode: 'current', nodes } },
    getController() { return {} },
    async selectNode(name) { selected.push(name); return { ok: true } },
    async stop() {},
  }
  const manager = new ProxyManager({
    getProxyConfig: () => cfg,
    deps: { sidecar, async mihomoRequest(_ctl, path) {
      probes.push(path.split('/')[2])
      return { status: 200, json: { delay: 123 } }
    } },
  })
  try {
    assert.ok(await manager.failover(() => true))
    assert.deepEqual(probes, ['fast','slow'])
    assert.deepEqual(selected, ['fast'])
    cfg.isolated.autoFailover = false
    assert.equal(await manager.failover(() => true), false)
    cfg.isolated.autoFailover = true
    cfg.mode = 'clash_shared'
    assert.equal(await manager.failover(() => true), false)
    assert.deepEqual(selected, ['fast'])
    assert.equal(probes.length, 2)
  } finally {
    await manager.close()
  }
})

test('diagnostic warns on a protocol mismatch without leaking the upstream URL', async () => {
  const manager = new ProxyManager({
    getProxyConfig: () => ({ mode: 'custom', customUrl: 'socks5://user:secret@localhost:8888' }),
    deps: { probeProxyProtocol: async () => ({ ok: false, mismatch: true }) },
  })
  await assert.rejects(manager.diagnose(), err => /协议/.test(err.message) && !err.message.includes('secret'))
  await manager.close()
})

test('node synchronization uses only the saved source, rejects busy changes and masks controller details', async t => {
  const config = { proxy: { mode: 'clash_isolated', isolated: { node: 'A', clashConfigPath: 'configured', allowSharedFallback: false } } }
  const runtime = new Runtime({}, config)
  t.after(() => runtime.close())
  const control = (action, data) => networkControl(runtime, { action, ...data })
  let syncs = 0
  const sidecar = runtime.proxy.sidecar
  sidecar.syncConfig = async options => {
    syncs++
    assert.equal(options.force, true)
    assert.equal(options.clashConfigPath, 'configured')
    return { ok: true, activeNode: 'B' }
  }
  sidecar.ensureStarted = async () => ({ ok: true, activeNode: 'B', port: 16300 })
  sidecar.getClashState = async () => ({ activeNode: 'B', nodes: [{ name: 'B' }] })
  runtime.locks.add('active')
  await assert.rejects(control('sync'), /等待工具/)
  runtime.locks.clear()
  assert.equal(syncs, 0)
  const synced = await control('sync', { clashConfigPath: 'unsaved' })
  assert.equal(synced.nodes[0].active, true)
  assert.equal(synced.route.activeNode, 'B')
  assert.ok(synced.route.lastSync > 0)
  sidecar.syncConfig = async () => ({ ok: false, restored: true, error: 'subscription?token=private' })
  await assert.rejects(control('sync'), /已恢复原配置/)
  assert.equal((await control('read')).route.activeNode, 'B')
  sidecar.syncConfig = async () => ({ ok: false, error: 'subscription?token=private' })
  await assert.rejects(control('sync'), e => !e.message.includes('private'))
  config.proxy.mode = 'clash_shared'
  await assert.rejects(control('sync'), /启用独享/)
})

test('batch probes limit concurrency, skip disabled nodes, report unreachable results and never switch', async t => {
  const runtime = new Runtime({}, { proxy: { mode: 'clash_isolated', isolated: { disabledNodes: ['blocked'] } } })
  t.after(() => runtime.close())
  const manager = runtime.proxy
  const nodes = ['A', 'B', 'C', 'D', 'E', 'F', 'blocked', 'DIRECT'].map(name => ({ name, isSpecial: name === 'DIRECT' }))
  manager.sidecar.getClashState = async () => ({ nodes, activeNode: 'C' })
  manager.sidecar.getController = () => ({})
  manager.sidecar.selectNode = async () => assert.fail('manual measurements cannot change the node')
  let active = 0, peak = 0
  const seen = []
  manager.deps.mihomoRequest = async (_, path) => {
    const name = path.split('/')[2]
    seen.push(name)
    peak = Math.max(peak, ++active)
    await new Promise(resolve => setTimeout(resolve, 10))
    active--
    return { status: 200, json: { delay: name === 'F' ? 0 : name === 'E' ? 33 : 200 } }
  }
  const work = networkControl(runtime, { action: 'measureAll' })
  await assert.rejects(networkControl(runtime, { action: 'sync' }), /正在处理/)
  const result = await work
  assert.equal(peak, 4)
  assert.deepEqual(seen, ['A','B','C','D','E','F'])
  assert.match(result.notice, /6\/6.*5.*E.*33/)
  assert.equal(result.nodes.find(n => n.failed).name, 'F')
  assert.equal(result.nodes.find(n => n.active).name, 'C')
})

test('diagnostics expose route and usage counters without URLs, targets, raw errors or session identities', async t => {
  const runtime = new Runtime({}, { proxy: { mode: 'clash_isolated', isolated: { node: 'Work' } } })
  t.after(() => runtime.close())
  const manager = runtime.proxy
  manager.sidecar.ensureStarted = async () => ({ ok: false, error: '读取 Clash 节点配置失败 secret123' })
  manager.deps.getClashState = async () => ({ available: true, mixedPort: 7890, activeNode: 'shared' })
  await manager.resolveUpstream()
  manager.gateway.metrics.lastTarget = 'private-host'
  manager.gateway.metrics.lastError = 'access_token=secret123'
  manager.gateway.metrics.failedRequests = 7
  runtime.locks.add('secret-session')
  const data = await networkControl(runtime, { action: 'read' })
  assert.equal(data.route.activeNode, 'shared')
  assert.match(data.route.warning, /配置文件.*共享/)
  assert.equal(data.route.gateway.failed, 7)
  assert.equal(data.runtime.active, 1)
  assert.doesNotMatch(JSON.stringify(data), /secret|private-host|http:\/\//)
})

test('settings validate thread bounds, queue limits and isolated flags', t => {
  const dir = mkdtempSync(join(process.cwd(), 'network-test-'))
  const file = join(dir, 'settings.local.json')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const bad of [{ maxThreads: 0 }, { maxThreads: 65 }, { queueTimeoutMs: -1 }, { queueTimeoutMs: 300001 },
    { proxy: { isolated: { allowSharedFallback: 'false' } } }, { proxy: { isolated: { disabledNodes: 'A' } } }]) {
    writeFileSync(file, JSON.stringify(bad))
    assert.throws(() => settings({ DSH_GPT_LOCAL_FILE: file }))
  }
})

test('ACP controls save policy, priority and disabled nodes without touching hidden settings', async t => {
  const dir = mkdtempSync(join(process.cwd(), 'network-test-'))
  const file = join(dir, 'settings.local.json')
  writeFileSync(file, JSON.stringify({ proxy: { mode: 'clash_isolated', isolated: {
    disabledNodes: ['hidden', 'B'], node: 'A', mihomoBinary: 'private',
  } } }))
  const read = () => settings({ DSH_GPT_LOCAL_FILE: file })
  const rt = new Runtime({}, read())
  t.after(async () => { await rt.close(); rmSync(dir, { recursive: true, force: true }) })
  rt.proxy.sidecar.getClashState = async () => ({
    activeNode: 'A', nodes: ['A','B','C'].map(name => ({ name, type: 'Vless' })),
  })
  const call = body => networkControl(rt, body)
  const view = await call({ action: 'read' })
  assert.deepEqual(view.nodes.map(n => n.disabled), [false,true,false])
  assert.equal(view.nodes[1].type, 'Vless')
  assert.doesNotMatch(JSON.stringify(view), /hidden|private/)
  await assert.rejects(call({ action: 'policy', firstTimeout: 5 }), /超时/)
  const save = { action: 'priority', order: ['B','C','A'], disabled: ['C'] }
  await assert.rejects(call({ ...save, disabled: ['A'] }), /当前节点/)
  await assert.rejects(call({ ...save, order: ['B','B','A'] }), /节点列表/)
  await assert.rejects(call({ ...save, disabled: ['unknown'] }), /节点列表/)
  assert.deepEqual((await call(save)).nodePriority, save.order)
  await call({ action: 'policy', firstTimeout: 0, autoRepair: false, autoFailover: false, codexBinary: 'ignore' })
  const cfg = read()
  assert.equal(cfg.firstTimeout, 0)
  assert.equal(cfg.autoRepair, false)
  assert.equal(cfg.binary, '')
  assert.equal(cfg.proxy.isolated.autoFailover, false)
  assert.equal(cfg.proxy.isolated.mihomoBinary, 'private')
  assert.deepEqual(cfg.proxy.isolated.disabledNodes, ['hidden','C'])
  assert.deepEqual(cfg.proxy.isolated.nodePriority, save.order)
})

test('manual diagnose and repair expose actual layer failures, respect active work and keep bounded logs', async t => {
  const rt = new Runtime({}, { proxy: { mode: 'inherit' } })
  t.after(() => rt.close())
  rt.status = async () => { throw Object.assign(new Error('login failed'), { code: 'INVALID_CREDENTIAL' }) }
  const check = await networkControl(rt, { action: 'diagnose' })
  assert.equal(check.report.ok, false)
  assert.equal(check.report.layers.length, 4)
  assert.equal(check.report.layers[2].status, 'error')
  rt.locks.add('pending')
  await assert.rejects(networkControl(rt, { action: 'repair' }), /等待/)
  rt.locks.clear()
  rt.status = async () => ({ windows: [{}], models: ['m-1'] })
  rt.authenticated = true
  const fixed = await networkControl(rt, { action: 'repair' })
  assert.equal(fixed.report.ok, true)
  assert.equal(fixed.report.actions.length, 1)
  assert.deepEqual(fixed.history.map(e => e.ok), [true,false])
  for (let i = 0; i < 35; i++) rt.log(true, String(i))
  assert.equal(rt.history.length, 30)
  assert.equal(rt.history[0].summary, '34')
})

test('switching aborts a stalled settings login, and a late response cannot overwrite the new status', async t => {
  const dir = mkdtempSync(join(process.cwd(), 'network-test-'))
  const file = join(dir, 'settings.local.json')
  const rt = new Runtime({}, settings({ DSH_GPT_LOCAL_FILE: file }))
  t.after(async () => { await rt.close(); rmSync(dir, { recursive: true, force: true }) })
  let finish, started, calls = 0
  const ready = new Promise(resolve => { started = resolve })
  rt.connect = async () => ({ async request(method) {
    if (method === 'account/read') {
      if (++calls === 1) return new Promise(resolve => { finish = resolve; started() })
      return { account: { type: 'chatgpt', planType: 'pro' } }
    }
    return method === 'model/list' ? { data: [{ model: 'm' }] } : {}
  } })
  const first = assert.rejects(rt.status(true), { code: 'ABORTED' })
  await ready
  const switchRoute = () => networkControl(rt, { action: 'save', mode: 'direct' })
  rt.locks.add('generating')
  await assert.rejects(switchRoute(), /正在生成/)
  rt.locks.clear()
  assert.equal((await switchRoute()).mode, 'direct')
  await first
  assert.equal((await rt.status(true)).planType, 'pro')
  finish({ account: null })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(rt.authenticated, true)
  assert.equal(calls, 2)
  assert.equal(rt.statusCache.data.planType, 'pro')
})

test('settings retry workspace discovery only once and never retry a usage limit', async t => {
  const rt = new Runtime({}, { proxy: { mode: 'inherit' } })
  t.after(() => rt.close())
  let attempts = 0, message = 'workspace routing discovery timed out'
  rt.connect = async () => ({ async request(method) {
    assert.equal(method, 'account/read')
    attempts++
    throw Error(message)
  } })
  await assert.rejects(rt.status(true), { code: 'TIMEOUT', message: /切换节点/ })
  assert.equal(attempts, 2)
  message = '429'
  await assert.rejects(rt.status(true), /429/)
  assert.equal(attempts, 3)
})

test('failover reaches later priority groups with at most four probes, skipping disabled nodes and stopping on cancellation', async t => {
  const names = ['A', 'B', 'C', 'D', 'E', 'blocked', 'F', 'G', 'H', 'I', 'J']
  const config = { proxy: { mode: 'clash_isolated', isolated: { nodePriority: names, disabledNodes: ['blocked'] } } }
  const rt = new Runtime({}, config)
  const manager = rt.proxy
  t.after(() => rt.close())
  const probed = [], selected = []
  let active = 0, peak = 0, allowed = true
  manager.sidecar.ensureStarted = async () => ({ ok: true, port: 12121, activeNode: 'A' })
  manager.sidecar.getClashState = async () => ({ activeNode: 'A', nodes: [...names].reverse().map(name => ({ name })) })
  manager.sidecar.selectNode = async name => { selected.push(name); return { ok: true } }
  manager.measure = async name => {
    peak = Math.max(peak, ++active)
    probed.push(name)
    await new Promise(resolve => setImmediate(resolve))
    active--
    return name === 'G' ? 1 : name === 'F' ? 90 : null
  }
  assert.equal(await manager.failover(() => allowed), true)
  assert.deepEqual(selected, ['F'])
  assert.deepEqual(probed, ['B','C','D','E','F','G','H','I'])
  assert.equal(peak, 4)
  assert.equal(manager.routeInfo().activeNode, 'F')
  probed.length = 0
  manager.measure = async name => { probed.push(name); allowed = false; return null }
  assert.equal(await manager.failover(() => allowed), false)
  assert.ok(probed.length <= 4)
  assert.deepEqual(selected, ['F'])
  allowed = true
  manager.measure = async name => {
    if (name === 'B') rt.config.proxy.isolated.disabledNodes.push('C')
    return 10
  }
  assert.equal(await manager.failover(() => allowed), false)
  assert.deepEqual(selected, ['F'])
})

test('automatic failover restores a partially changed selector or stops the unconfirmed core', async t => {
  const rt = new Runtime({}, { proxy: { mode: 'clash_isolated' } })
  const manager = rt.proxy
  t.after(() => rt.close())
  let restore = true, stopped = false
  const selected = []
  manager.sidecar.ensureStarted = async () => ({ ok: true, port: 12010, activeNode: 'A' })
  manager.isolatedNodes = async () => [{ name: 'A', active: true }, { name: 'B' }]
  manager.measure = async () => 200
  manager.sidecar.selectNode = async name => {
    selected.push(name)
    return { ok: name === 'A' && restore }
  }
  manager.sidecar.stop = async () => { stopped = true }
  assert.equal(await manager.failover(() => true), false)
  assert.deepEqual(selected, ['B', 'A'])
  assert.equal(manager.routeInfo().activeNode, 'A')
  assert.equal(stopped, false)
  restore = false
  assert.equal(await manager.failover(() => true), false)
  assert.deepEqual(selected, ['B', 'A', 'B', 'A'])
  assert.equal(stopped, true)
  assert.equal(manager.routeInfo().actual, '不可用')
})

test('manual repair may retry an unreachable isolated route once, retaining the saved preference and checking the new route', async t => {
  const config = { proxy: { mode: 'clash_isolated', isolated: { node: 'A' } } }
  const rt = new Runtime({}, config)
  t.after(() => rt.close())
  let selected = 'A', moves = 0, failure = '429'
  rt.proxy.diagnose = async () => selected
  rt.proxy.failover = async allowed => {
    assert.ok(allowed())
    moves++
    selected = 'B'
    return true
  }
  rt.status = async () => {
    if (failure === 'quota') return { models: ['m'], windows: [], quotaError: 'TIMEOUT' }
    if (selected === 'A' || failure === 'offline') throw Error(failure === 'offline' ? 'timeout' : failure)
    rt.authenticated = true
    return { models: ['m'], windows: [{}] }
  }
  const repair = () => networkControl(rt, { action: 'repair' })
  for (failure of ['429', '401', 'quota']) assert.equal((await repair()).report.ok, false)
  failure = 'timeout'
  await networkControl(rt, { action: 'diagnose' })
  config.proxy.isolated.autoFailover = false
  await repair()
  assert.equal(moves, 0)
  config.proxy.isolated.autoFailover = true
  const result = await repair()
  assert.equal(moves, 1)
  assert.equal(result.report.ok, true)
  assert.equal(result.report.layers.length, 4)
  assert.equal(result.report.layers[0].detail, 'B')
  assert.match(result.report.actions.at(-1), /保留原首选节点/)
  assert.equal(config.proxy.isolated.node, 'A')
  failure = 'offline'
  assert.equal((await repair()).report.ok, false)
  assert.equal(moves, 2)
  assert.equal(rt.switching, null)
})

test('a cold account timeout restarts the idle child on one alternate node and keeps the saved preference', async t => {
  const config = { proxy: { mode: 'clash_isolated', isolated: { node: 'A', autoFailover: true } } }
  const rt = new Runtime({}, config)
  t.after(() => rt.close())
  const events = []
  let next = false
  const rpc = { async request(method, _, timeout) {
    events.push(method)
    if (method === 'account/read') {
      assert.ok(timeout <= 6000)
      if (!next) throw Object.assign(new Error('等待 Codex account/read 超时'), { code: 'TIMEOUT' })
      return { account: { type: 'chatgpt', planType: 'prolite' } }
    }
    if (method === 'model/list') {
      assert.ok(timeout <= 7000)
      return { data: [{ model: 'example' }] }
    }
    assert.equal(method, 'account/rateLimits/read')
    assert.ok(timeout <= 5000)
    return { rateLimits: { primary: { windowDurationMins: 10080, usedPercent: 20 } } }
  } }
  rt.connect = async () => {
    events.push('connect')
    return rt.rpc = { ...rpc, close() { events.push('close'); this.closed = true } }
  }
  rt.proxy.failover = async allowed => {
    assert.ok(allowed())
    events.push('switch')
    next = true
    rt.proxy.recordRoute({ mode: 'http', activeNode: 'B' })
    return true
  }
  const [status, second] = await Promise.all([rt.status(true), rt.status(false)])
  assert.equal(status, second)
  assert.deepEqual(events.slice(0, 6), ['connect','account/read','switch','close','connect','account/read'])
  assert.equal(events.filter(e => e === 'switch').length, 1)
  assert.equal(status.route.activeNode, 'B')
  assert.equal(status.windows[0].remaining, 80)
  assert.equal(status.planType, 'prolite')
  assert.deepEqual(status.models, ['example'])
  assert.equal(config.proxy.isolated.node, 'A')
  assert.equal(rt.switching, null)
  assert.equal(rt.checking, null)
  assert.equal(rt.statusRead, null)
})

test('cold status never moves an active session, an opted-out route, a diagnosis or a credentials error', async t => {
  const rt = new Runtime({}, { proxy: { mode: 'clash_isolated', isolated: {} } })
  t.after(() => rt.close())
  let attempts = 0, switches = 0, message = 'workspace routing discovery timed out'
  rt.proxy.failover = async () => { switches++; return true }
  rt.connect = async () => ({ async request() { attempts++; throw Error(message) } })
  const read = () => assert.rejects(rt.status(true))
  rt.locks.add('busy')
  await read()
  rt.locks.clear()
  rt.probing = true
  await read()
  rt.probing = false
  rt.config.autoRepair = false
  await read()
  rt.config.autoRepair = true
  rt.config.proxy.isolated.autoFailover = false
  await read()
  rt.config.proxy.isolated.autoFailover = true
  for (message of ['429','401','403']) await read()
  assert.equal(attempts, 7)
  assert.equal(switches, 0)
  message = 'workspace routing discovery timed out'
  await read()
  assert.equal(attempts, 9)
  assert.equal(switches, 1)
  assert.equal(rt.switching, null)
})

test('catalog and quota queries overlap after authentication, quota timeouts never change a verified node', { timeout: 2000 }, async t => {
  const rt = new Runtime({}, { proxy: { mode: 'clash_isolated', isolated: {} } })
  t.after(() => rt.close())
  let release, switched = false
  const ready = new Promise(resolve => { release = resolve })
  rt.proxy.failover = async () => { switched = true; return true }
  rt.connect = async () => ({ async request(method) {
    if (method === 'account/read') return { account: { type: 'chatgpt', planType: 'pro' } }
    if (method === 'model/list') { release(); return { data: [{ model: 'm' }] } }
    await ready
    throw Error('timeout')
  } })
  const status = await rt.status(true)
  assert.deepEqual(status.models, ['m'])
  assert.equal(status.quotaError, 'TIMEOUT')
  assert.equal(switched, false)
})

test('manual switching also supersedes a hung settings catalog, and ignores a late page on the old route', { timeout: 3000 }, async t => {
  const dir = mkdtempSync(join(process.cwd(), 'network-test-'))
  const file = join(dir, 'settings.local.json')
  const rt = new Runtime({}, settings({ DSH_GPT_LOCAL_FILE: file }))
  t.after(async () => { await rt.close(); rmSync(dir, { recursive: true, force: true }) })
  let release, entered, reads = 0
  const pending = new Promise(resolve => { entered = resolve })
  rt.connect = async () => ({ async request(method) {
    if (method === 'account/read') return { account: { type: 'chatgpt', planType: 'pro' } }
    if (method === 'model/list') {
      if (++reads === 1) return new Promise(resolve => { release = resolve; entered() })
      return { data: [{ model: 'fresh' }] }
    }
    return {}
  } })
  const old = assert.rejects(rt.status(true), { code: 'ABORTED' })
  await pending
  assert.equal(rt.diagnostics().runtime.checking, 'models')
  await networkControl(rt, { action: 'save', mode: 'direct' })
  const next = await rt.status(true)
  await old
  release({ data: [{ model: 'stale' }] })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(next.models, ['fresh'])
  assert.deepEqual([...rt.catalog.keys()], ['fresh'])
  assert.equal(rt.checking, null)
})

test('a concurrent DSH catalog read can finish before cold recovery and a newly active turn prevents switching', { timeout: 3000 }, async t => {
  for (const busy of [true, false]) {
    const rt = new Runtime({}, { proxy: { mode: 'clash_isolated', isolated: {} } })
    t.after(() => rt.close())
    let release, switched = 0
    rt.connect = async () => ({ async request(method) {
      if (method === 'model/list') {
        if (!switched) return new Promise(resolve => { release = resolve })
        return { data: [{ model: 'fresh' }] }
      }
      if (method === 'account/read') {
        if (!switched) throw Error('workspace routing discovery timed out')
        return { account: { type: 'chatgpt' } }
      }
      return {}
    } })
    rt.proxy.failover = async allowed => {
      assert.ok(allowed())
      switched++
      return true
    }
    const catalog = rt.models()
    const status = rt.status(true)
    const result = busy ? assert.rejects(status, { code: 'TIMEOUT' }) : status
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(switched, 0)
    if (busy) rt.locks.add('new-turn')
    release({ data: [{ model: 'old' }] })
    assert.ok((await catalog).has('old'))
    const data = await result
    assert.equal(switched, busy ? 0 : 1)
    if (!busy) assert.deepEqual(data.models, ['fresh'])
    rt.locks.clear()
  }
})

test('late Clash discovery cannot overwrite a confirmed new route or repopulate the old cache', async t => {
  let config = { mode: 'clash_shared' }, resolveOld, reads = 0
  const old = new Promise(resolve => { resolveOld = resolve })
  const manager = new ProxyManager({ getProxyConfig: () => config, deps: {
    getClashState: async () => ++reads === 1 ? old : { available: true, mixedPort: 9999, activeNode: 'fresh' },
  } })
  t.after(() => manager.close())
  const lookup = manager.resolveUpstream()
  config = { mode: 'direct' }
  await manager.applyConfig()
  resolveOld({ available: true, mixedPort: 9998, activeNode: 'stale' })
  await lookup
  assert.equal(manager.routeInfo().activeNode, null)
  assert.equal(manager.lastResolved.mode, 'direct')
  config = { mode: 'clash_shared' }
  assert.equal((await manager.resolveUpstream()).activeNode, 'fresh')
  assert.equal(reads, 2)
})

test('a forced Clash refresh supersedes older lookups in the same route generation', async t => {
  for (const staleFirst of [false, true]) {
    const resolvers = []
    const manager = new ProxyManager({ getProxyConfig: () => ({ mode: 'clash_shared' }), deps: {
      getClashState: () => new Promise(resolve => resolvers.push(resolve)),
    } })
    t.after(() => manager.close())
    const reads = [manager.resolveUpstream(), manager.resolveUpstream({ bypassCache: true })]
    assert.equal(resolvers.length, 2)
    for (const i of staleFirst ? [0, 1] : [1, 0]) {
      resolvers[i]({ available: true, mixedPort: 9998 + i, activeNode: i ? 'new' : 'old' })
      await reads[i]
    }
    assert.equal(manager.routeInfo().activeNode, 'new')
    assert.equal((await manager.resolveUpstream()).activeNode, 'new')
    assert.equal(resolvers.length, 2)
  }
})

test('closing the proxy cancels shared probes, drops late data and prevents reopening', async () => {
  let probes = 0, stops = 0, signal, finish
  const pending = new Promise(resolve => { finish = resolve })
  const manager = new ProxyManager({
    getProxyConfig: () => ({ mode: 'clash_isolated', isolated: {} }),
    deps: {
      sidecar: { getController: () => ({}), stop: async () => { stops++ } },
      mihomoRequest: async (_, __, opts) => { probes++; signal = opts.signal; return pending },
    },
  })
  const jobs = Array.from({ length: 40 }, () => manager.measure('same'))
  await Promise.all([manager.close(), manager.close()])
  finish({ status: 200, json: { delay: 90 } })
  const values = await Promise.all(jobs)
  assert.equal(probes, 1)
  assert.equal(stops, 1)
  assert.equal(signal.aborted, true)
  assert.ok(values.every(v => v === null))
  assert.equal(manager.delays.size, 0)
  assert.equal(await manager.measure('late'), null)
  await assert.rejects(manager.resolveUpstream(), /关闭/)
  await assert.rejects(manager.ensureGateway(), /关闭/)
})

test('expired local delay data is freed without discarding fresh measurements', async t => {
  const manager = new ProxyManager({
    getProxyConfig: () => ({ mode: 'clash_isolated', isolated: {} }),
    deps: { sidecar: { stop: async () => {}, getClashState: async () => ({
      nodes: [{ name: 'fresh' }, { name: 'old', delay: 120 }], activeNode: 'fresh',
    }) } },
  })
  t.after(() => manager.close())
  const at = Date.now() - 301_000
  for (let i = 0; i < 2000; i++) manager.delays.set('stale' + i, { at, ms: 40 })
  manager.delays.set('old', { at, ms: 60 })
  manager.delays.set('fresh', { at: Date.now(), ms: 75 })
  assert.deepEqual((await manager.isolatedNodes()).map(n => n.delay), [75, 120])
  assert.equal(manager.delays.size, 1)
})


test('neither plugin private pipe can be discovered or configured as shared Clash', async () => {
  const { filterMainClashPipeNames, discoverController } = await import('../proxy/clash.js')
  const privatePipes = ['dsh-agy-mihomo-123-abcdef', 'DSH-GPT-MIHOMO-123-f00']
  assert.deepEqual(filterMainClashPipeNames([...privatePipes, 'clash-nyanpasu']), ['clash-nyanpasu'])
  for (const name of privatePipes) {
    const result = await discoverController({ controllerUrl: '\\\\.\\pipe\\' + name })
    assert.equal(result.available, false)
    assert.match(result.error, /私有控制器/)
  }
})


test('automatic failover leaves time for verification instead of probing every unreachable node', async t => {
  const nodes = Array.from({ length: 60 }, (_, i) => ({ name: 'n' + i }))
  const sidecar = {
    async ensureStarted() { return { ok: true, port: 12010, activeNode: 'current' } },
    async getClashState() { return { activeNode: 'current', nodes } },
    async stop() {},
  }
  const manager = new ProxyManager({
    getProxyConfig: () => ({ mode: 'clash_isolated', isolated: {} }),
    deps: { sidecar },
  })
  t.after(() => manager.close())
  let elapsed = 0, calls = 0
  t.mock.method(Date, 'now', () => 100000 + elapsed)
  manager.measure = async () => { if (++calls % 4 === 0) elapsed += 4000; return null }
  assert.equal(await manager.failover(() => true), false)
  assert.ok(calls > 0 && calls < nodes.length)
  assert.ok(elapsed <= 20000)
})

test('saving a policy from a second instance preserves another instance’s route and fallback preferences', async t => {
  const dir = mkdtempSync(join(process.cwd(), 'network-test-'))
  const file = join(dir, 'proxy.json')
  const read = () => settings({ DSH_GPT_LOCAL_FILE: file })
  const a = new Runtime({}, read()), b = new Runtime({}, read())
  t.after(async () => { await Promise.all([a.close(), b.close()]); rmSync(dir, { recursive: true, force: true }) })
  await networkControl(a, { action: 'save', mode: 'direct', allowSharedFallback: false })
  await networkControl(b, { action: 'policy', firstTimeout: 30000, autoFailover: false })
  await networkControl(a, { action: 'policy', autoRepair: false })
  const saved = read()
  assert.equal(saved.proxy.mode, 'direct')
  assert.equal(saved.firstTimeout, 30000)
  assert.equal(saved.autoRepair, false)
  assert.deepEqual(saved.proxy.isolated, { allowSharedFallback: false, autoFailover: false })
})
