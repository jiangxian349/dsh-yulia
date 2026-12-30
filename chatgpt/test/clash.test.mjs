import assert from 'node:assert/strict'
import { once } from 'node:events'
import http from 'node:http'
import test from 'node:test'
import { getClashState, mihomoRequest } from '../proxy/clash.js'
import { Runtime } from '../index.js'
import { networkControl } from '../network.js'

async function localController(t) {
  const cfg = { mode: 'global', 'mixed-port': 1234 }
  const proxies = {
    GLOBAL: { name: 'GLOBAL', type: 'Selector', now: 'DIRECT', all: ['DIRECT', 'REJECT', 'PROXY'] },
    PROXY: { name: 'PROXY', type: 'Selector', now: 'Node', all: ['Node', 'DIRECT', 'Nested'] },
    Nested: { name: 'Nested', type: 'Selector', now: 'Node', all: ['Node', 'PROXY'] },
    DirectAlias: { name: 'DirectAlias', type: 'Direct' },
    Node: { name: 'Node', type: 'Vless' },
  }
  let truncate = false
  const server = http.createServer((req, res) => {
    if (truncate && req.url === '/proxies') {
      res.writeHead(200, { 'content-length': 3000 })
      res.write('{"incomplete"')
      setTimeout(() => res.destroy(), 5)
      return
    }
    if (req.url === '/slow') {
      const timer = setInterval(() => res.write(' '), 5)
      res.on('close', () => clearInterval(timer))
      return
    }
    if (req.url === '/providers/proxies') {
      res.end(JSON.stringify({ providers: { primary: { vehicleType: 'File', proxies: [{ name: 'Member', type: 'Http' }] } } }))
      return
    }
    res.end(JSON.stringify(req.url === '/configs' ? cfg : { proxies }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const controller = { hostname: '127.0.0.1', port: server.address().port, available: true, transport: 'http' }
  const runtime = new Runtime({}, { proxy: { mode: 'clash_isolated' } })
  runtime.proxy.sidecar.ensureStarted = async () => ({ ok: false })
  runtime.proxy.deps.getClashState = () => getClashState({ group: 'PROXY' }, { controller })
  t.after(async () => {
    server.closeAllConnections()
    server.close()
    await runtime.close()
  })
  const resolve = (mode = 'clash_isolated') => runtime.proxy.resolveUpstream({ config: { mode }, bypassCache: true })
  return { cfg, proxies, controller, runtime, resolve, breakBody: () => { truncate = true } }
}

test('global exit follows nested selectors and refuses direct, reject, unknown, cyclic or unverified fallback', async t => {
  const { proxies, resolve } = await localController(t)
  for (const name of ['DIRECT', 'REJECT', 'DirectAlias', 'missing', 'GLOBAL']) {
    proxies.GLOBAL.now = name
    assert.equal((await resolve()).mode, 'error', name)
  }
  proxies.GLOBAL.now = 'PROXY'
  proxies.PROXY.now = 'Nested'
  proxies.Nested.now = 'PROXY'
  assert.equal((await resolve()).mode, 'error')
  proxies.Nested.now = 'DIRECT'
  assert.equal((await resolve()).mode, 'error')
  assert.match((await resolve('clash_shared')).warning, /直连/)
  for (const name of ['Node', 'Member']) {
    proxies.Nested.now = name
    const route = await resolve()
    assert.equal(route.activeNode, name)
    assert.equal(route.source, 'clash_shared_fallback')
  }
})

test('use SOCKS5 for a SOCKS-only listener and prefer mixed or HTTP if available', async t => {
  const { cfg, proxies, resolve } = await localController(t)
  cfg['mixed-port'] = 0
  cfg['socks-port'] = 8020
  proxies.GLOBAL.now = 'PROXY'
  for (const mode of ['clash_shared', 'clash_isolated']) {
    assert.equal((await resolve(mode)).upstreamUrl, 'socks5://127.0.0.1:8020')
  }
  cfg.port = 8021
  assert.equal((await resolve()).upstreamUrl, 'http://127.0.0.1:8021')
  cfg['mixed-port'] = 8022
  assert.equal((await resolve()).upstreamUrl, 'http://127.0.0.1:8022')
})

test('truncated responses release both switching and unload, even for an active slow response', { timeout: 2500 }, async t => {
  const { runtime, controller, breakBody } = await localController(t)
  await assert.rejects(mihomoRequest(controller, '/slow', { timeoutMs: 80 }), /超时/)
  breakBody()
  await assert.rejects(mihomoRequest(controller, '/proxies'), /中断|aborted|reset/i)
  const saving = networkControl(runtime, { action: 'save', mode: 'clash_shared' })
  assert.ok(runtime.switching)
  await Promise.all([assert.rejects(saving, /保留原设置/), runtime.close()])
  assert.equal(runtime.switching, null)
  assert.equal(runtime.config.proxy.mode, 'clash_isolated')
})

test('aborting a probe releases the in-flight controller socket', { timeout: 2000 }, async t => {
  const server = http.createServer()
  server.listen(0, '127.0.0.1')
  t.after(() => { server.closeAllConnections(); server.close() })
  await once(server, 'listening')
  const controller = new AbortController()
  const sent = once(server, 'request')
  const pending = mihomoRequest({ hostname: '127.0.0.1', port: server.address().port }, '/probe', { signal: controller.signal })
  const [, res] = await sent
  const closed = once(res, 'close')
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  await closed
})
