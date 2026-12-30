import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import test from 'node:test'
import { LocalProxyGateway, isLoopbackHost, maskProxyUrl, parseUpstreamUrl, probeProxyProtocol } from '../proxy/gateway.js'
import { buildProxyEnv } from '../proxy/manager.js'

/** Tiny echo target TCP server representing a remote TLS/HTTP destination. */
async function startEchoTarget() {
  const server = net.createServer((socket) => {
    socket.on('data', (chunk) => {
      socket.write(Buffer.concat([Buffer.from('ECHO:'), chunk]))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, port: server.address().port }
}

/** Tiny HTTP CONNECT upstream proxy (optionally requiring Basic auth). */
async function startMockHttpProxy({ expectedAuth = '', label = 'http-up' } = {}) {
  const hits = []
  const server = http.createServer((req, res) => {
    hits.push({ kind: 'http', url: req.url, auth: req.headers['proxy-authorization'] || '' })
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(`HTTP-OK:${label}:${req.url}`)
  })
  server.on('connect', (req, clientSock, head) => {
    const auth = req.headers['proxy-authorization'] || ''
    hits.push({ kind: 'connect', target: req.url, auth })
    if (expectedAuth && auth !== expectedAuth) {
      clientSock.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')
      return
    }
    const [host, portStr] = String(req.url).split(':')
    const targetHost = host === 'fake-remote.example' ? '127.0.0.1' : host
    const up = net.connect({ host: targetHost, port: Number(portStr) }, () => {
      clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head && head.length) up.write(head)
      up.pipe(clientSock)
      clientSock.pipe(up)
    })
    up.on('error', () => clientSock.destroy())
    clientSock.on('error', () => up.destroy())
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, port: server.address().port, hits }
}

/** Tiny RFC 1928/1929 SOCKS5 server recording ATYP + host + auth and tunneling to echoTarget. */
async function startMockSocks5Proxy({ username = '', password = '', redirectTargetPort = 0 } = {}) {
  const hits = []
  const server = net.createServer((sock) => {
    let stage = 'greeting'
    let buf = Buffer.alloc(0)
    let upSock = null
    const needAuth = Boolean(username || password)
    const processBuf = () => {
      if (stage === 'greeting') {
        if (buf.length < 2) return
        if (buf[0] !== 0x05) { sock.destroy(); return }
        const nMethods = buf[1]
        if (buf.length < 2 + nMethods) return
        const methods = [...buf.subarray(2, 2 + nMethods)]
        buf = buf.subarray(2 + nMethods)
        if (needAuth) {
          if (!methods.includes(0x02)) { sock.end(Buffer.from([0x05, 0xff])); return }
          sock.write(Buffer.from([0x05, 0x02]))
          stage = 'auth'
        } else {
          sock.write(Buffer.from([0x05, 0x00]))
          stage = 'request'
        }
      }
      if (stage === 'auth') {
        if (buf.length < 2) return
        const uLen = buf[1]
        if (buf.length < 2 + uLen + 1) return
        const u = buf.subarray(2, 2 + uLen).toString('utf8')
        const pLen = buf[2 + uLen]
        if (buf.length < 3 + uLen + pLen) return
        const p = buf.subarray(3 + uLen, 3 + uLen + pLen).toString('utf8')
        buf = buf.subarray(3 + uLen + pLen)
        if (u !== username || p !== password) {
          sock.end(Buffer.from([0x01, 0x01]))
          return
        }
        sock.write(Buffer.from([0x01, 0x00]))
        stage = 'request'
      }
      if (stage === 'request') {
        if (buf.length < 5) return
        const atyp = buf[3]
        let host = ''
        let offset = 4
        if (atyp === 0x03) {
          const dLen = buf[4]
          if (buf.length < 5 + dLen + 2) return
          host = buf.subarray(5, 5 + dLen).toString('utf8')
          offset = 5 + dLen
        } else if (atyp === 0x01) {
          if (buf.length < 10) return
          host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`
          offset = 8
        } else {
          sock.end(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
          return
        }
        const port = buf.readUInt16BE(offset)
        buf = buf.subarray(offset + 2)
        hits.push({ atyp, host, port })
        stage = 'tunnel'
        const connectHost = host === 'fake-remote.example' ? '127.0.0.1' : host
        const connectPort = redirectTargetPort || port
        upSock = net.connect({ host: connectHost, port: connectPort }, () => {
          sock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]))
          if (buf.length) { upSock.write(buf); buf = Buffer.alloc(0) }
          upSock.pipe(sock)
          sock.pipe(upSock)
        })
        upSock.on('error', () => sock.destroy())
      }
    }
    sock.on('data', (chunk) => {
      if (stage === 'tunnel') return
      buf = Buffer.concat([buf, chunk])
      processBuf()
    })
    sock.on('error', () => upSock?.destroy())
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, port: server.address().port, hits }
}

/** Helper: send HTTP CONNECT through gateway and exchange one echo payload. */
function connectThroughGateway({ gatewayPort, target, payload = 'ping', authHeader = '' }) {
  return new Promise((resolve, reject) => {
    const headers = {}
    if (authHeader) headers['Proxy-Authorization'] = authHeader
    const req = http.request({ host: '127.0.0.1', port: gatewayPort, method: 'CONNECT', path: target, headers })
    req.on('connect', (res, sock) => {
      if (res.statusCode !== 200) {
        sock.destroy()
        resolve({ status: res.statusCode, data: '' })
        return
      }
      sock.once('data', (d) => {
        sock.destroy()
        resolve({ status: 200, data: d.toString('utf8') })
      })
      sock.on('error', reject)
      sock.write(payload)
    })
    req.on('error', reject)
    req.end()
  })
}

test('parseUpstreamUrl and isLoopbackHost normalize protocols, credentials, and loopback hosts', () => {
  const h = parseUpstreamUrl('127.0.0.1:7897')
  assert.equal(h.ok, true)
  assert.equal(h.protocol, 'http')
  assert.equal(h.port, 7897)
  assert.equal(h.url, 'http://127.0.0.1:7897')

  const s = parseUpstreamUrl('socks5://alice:s3cr3t@127.0.0.1:10808')
  assert.equal(s.ok, true)
  assert.equal(s.protocol, 'socks5')
  assert.equal(s.username, 'alice')
  assert.equal(s.password, 's3cr3t')
  assert.equal(s.maskedUrl, 'socks5://***@127.0.0.1:10808')
  assert.ok(!s.maskedUrl.includes('s3cr3t'))

  const bad = parseUpstreamUrl('ftp://127.0.0.1:21')
  assert.equal(bad.ok, false)

  assert.equal(isLoopbackHost('127.0.0.1'), true)
  assert.equal(isLoopbackHost('localhost'), true)
  assert.equal(isLoopbackHost('::1'), true)
  assert.equal(isLoopbackHost('[::1]'), true)
  assert.equal(isLoopbackHost('chatgpt.com'), false)
})

test('LocalProxyGateway hot-switches between HTTP upstream, authenticated SOCKS5 (remote DNS), and direct without restarting gateway', async () => {
  const echo = await startEchoTarget()
  const expectedHttpAuth = 'Basic ' + Buffer.from('u1:p1').toString('base64')
  const httpProxy = await startMockHttpProxy({ expectedAuth: expectedHttpAuth })
  const socksProxy = await startMockSocks5Proxy({ username: 'bob', password: 'pw', redirectTargetPort: echo.port })

  let currentPolicy = { mode: 'http', upstreamUrl: `http://u1:p1@127.0.0.1:${httpProxy.port}`, label: 'http-up' }
  const gw = new LocalProxyGateway({ resolveUpstream: () => currentPolicy, requireAuth: true })
  const info = await gw.start()
  const gwAuth = 'Basic ' + Buffer.from(`dsh:${info.token}`).toString('base64')

  try {
    // 1. Unauthenticated request is rejected with 407
    const unauth = await connectThroughGateway({ gatewayPort: info.port, target: `fake-remote.example:${echo.port}` })
    assert.equal(unauth.status, 407)

    // 2. Route through authenticated HTTP upstream
    const r1 = await connectThroughGateway({ gatewayPort: info.port, target: `fake-remote.example:${echo.port}`, payload: 'via-http', authHeader: gwAuth })
    assert.equal(r1.status, 200)
    assert.equal(r1.data, 'ECHO:via-http')
    assert.equal(httpProxy.hits.length, 1)
    assert.equal(httpProxy.hits[0].auth, expectedHttpAuth)

    // 3. Hot-switch to authenticated SOCKS5 upstream (ATYP=0x03 domain remote DNS) on SAME gateway port
    currentPolicy = { mode: 'socks5', upstreamUrl: `socks5://bob:pw@127.0.0.1:${socksProxy.port}`, label: 'socks-up' }
    const r2 = await connectThroughGateway({ gatewayPort: info.port, target: `fake-remote.example:${echo.port}`, payload: 'via-socks5', authHeader: gwAuth })
    assert.equal(r2.status, 200)
    assert.equal(r2.data, 'ECHO:via-socks5')
    assert.equal(socksProxy.hits.length, 1)
    assert.equal(socksProxy.hits[0].atyp, 0x03)
    assert.equal(socksProxy.hits[0].host, 'fake-remote.example')
    assert.equal(gw.getMetrics().lastUpstreamLabel, 'socks-up')

    // 4. Loopback safeguard: 127.0.0.1 ALWAYS goes direct even when SOCKS5 policy is active
    const rLoop = await connectThroughGateway({ gatewayPort: info.port, target: `127.0.0.1:${echo.port}`, payload: 'loopback', authHeader: gwAuth })
    assert.equal(rLoop.status, 200)
    assert.equal(rLoop.data, 'ECHO:loopback')
    assert.equal(socksProxy.hits.length, 1) // did NOT hit SOCKS5!
    assert.equal(gw.getMetrics().lastUpstreamLabel, 'loopback-direct')

    // 5. Hot-switch to Direct mode
    currentPolicy = { mode: 'direct', label: 'direct' }
    const rDirect = await connectThroughGateway({ gatewayPort: info.port, target: `127.0.0.1:${echo.port}`, payload: 'direct-now', authHeader: gwAuth })
    assert.equal(rDirect.status, 200)
    assert.equal(rDirect.data, 'ECHO:direct-now')

    const m = gw.getMetrics()
    assert.equal(m.listening, true)
    assert.ok(m.totalRequests >= 4)
  } finally {
    await gw.close()
    httpProxy.server.close()
    socksProxy.server.close()
    echo.server.close()
  }
})

test('LocalProxyGateway.resetActiveTunnels terminates open upstream tunnels on hot switch', async () => {
  const echo = await startEchoTarget()
  const httpProxy = await startMockHttpProxy()
  const gw = new LocalProxyGateway({
    resolveUpstream: () => ({ mode: 'http', upstreamUrl: `http://127.0.0.1:${httpProxy.port}`, label: 'http-up' }),
    requireAuth: false,
  })
  const info = await gw.start()
  try {
    const closed = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: info.port, method: 'CONNECT', path: `fake-remote.example:${echo.port}` })
      req.on('connect', (res, sock) => {
        assert.equal(res.statusCode, 200)
        sock.once('close', () => resolve(true))
        assert.equal(gw.getMetrics().activeTunnels, 1)
        const dropped = gw.resetActiveTunnels('switch-node')
        assert.equal(dropped, 1)
      })
      req.on('error', reject)
      req.end()
    })
    assert.equal(closed, true)
  } finally {
    await gw.close()
    httpProxy.server.close()
    echo.server.close()
  }
})

test('probeProxyProtocol detects HTTP vs SOCKS5 mismatch with clear Chinese guidance', async () => {
  const httpProxy = await startMockHttpProxy()
  const socksProxy = await startMockSocks5Proxy()
  try {
    const okHttp = await probeProxyProtocol(`http://127.0.0.1:${httpProxy.port}`)
    assert.equal(okHttp.ok, true)

    const okSocks = await probeProxyProtocol(`socks5://127.0.0.1:${socksProxy.port}`)
    assert.equal(okSocks.ok, true)

    // User writes http:// pointing at a SOCKS5-only server
    const wrongHttp = await probeProxyProtocol(`http://127.0.0.1:${socksProxy.port}`)
    assert.equal(wrongHttp.ok, false)
    assert.equal(wrongHttp.mismatch, true)
    assert.equal(wrongHttp.detectedProtocol, 'socks5')
    assert.match(wrongHttp.error, /SOCKS5/i)

    // User writes socks5:// pointing at an HTTP-only server
    const wrongSocks = await probeProxyProtocol(`socks5://127.0.0.1:${httpProxy.port}`)
    assert.equal(wrongSocks.ok, false)
    assert.equal(wrongSocks.mismatch, true)
    assert.equal(wrongSocks.detectedProtocol, 'http')
    assert.match(wrongSocks.error, /HTTP/i)
  } finally {
    httpProxy.server.close()
    socksProxy.server.close()
  }
})

test('protocol probes reject a plain HTTP port marked HTTPS and rejected SOCKS authentication methods', async () => {
  const httpProxy = await startMockHttpProxy()
  const socks = await startMockSocks5Proxy({ username: 'user', password: 'pass' })
  try {
    const secure = await probeProxyProtocol('https://127.0.0.1:' + httpProxy.port)
    assert.equal(secure.ok, false)
    assert.match(secure.error, /TLS/)
    const url = '127.0.0.1:' + socks.port
    const missing = await probeProxyProtocol('socks5://' + url)
    assert.equal(missing.ok, false)
    assert.match(missing.error, /认证方式/)
    assert.equal((await probeProxyProtocol('socks5://user:pass@' + url)).ok, true)
  } finally {
    httpProxy.server.close()
    socks.server.close()
  }
})

test('HTTP probe rejects unknown protocols and accepts a fragmented HTTP status line', async () => {
  let valid = false
  const server = net.createServer(socket => {
    socket.on('error', () => {})
    socket.once('data', () => {
      if (!valid) return socket.end('unexpected response')
      socket.write('HT')
      setTimeout(() => socket.end('TP/1.1 407 Authentication Required\r\n\r\n'), 15)
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const url = 'http://127.0.0.1:' + server.address().port
    assert.equal((await probeProxyProtocol(url)).ok, false)
    valid = true
    assert.equal((await probeProxyProtocol(url)).ok, true)
  } finally { server.close() }
})

test('proxy variables are scoped to the Codex process', () => {
  const host = { HTTPS_PROXY: 'old', ALL_PROXY: 'socks5://localhost:9876', PATH: '/bin' }
  assert.deepEqual(buildProxyEnv('', host, { clearOnEmpty: true }), { PATH: '/bin' })
  assert.equal(buildProxyEnv('http://localhost:8080', host).HTTPS_PROXY, 'http://localhost:8080')
  assert.equal(host.HTTPS_PROXY, 'old')
  const inherited = { ...host, NO_PROXY: '*', No_Proxy: 'example.com' }
  const scoped = buildProxyEnv('http://localhost:8080', inherited, { loopbackOnly: true })
  assert.equal(scoped.NO_PROXY, '127.0.0.1,localhost,::1')
  assert.equal(scoped.No_Proxy, undefined)
  assert.equal(inherited.NO_PROXY, '*')
})

test('unload drains pending CONNECT, idle clients and concurrent start/close without hanging HMR', async () => {
  let seen, release
  const waiting = new Promise(resolve => { seen = resolve })
  const route = new Promise(resolve => { release = resolve })
  const gateway = new LocalProxyGateway({ requireAuth: false, resolveUpstream: () => { seen(); return route } })
  const [a, b] = await Promise.all([gateway.start(), gateway.start()])
  assert.equal(a.port, b.port)
  const pending = net.connect(a.port, '127.0.0.1')
  const idle = net.connect(a.port, '127.0.0.1')
  idle.on('error', () => {})
  pending.on('error', () => {})
  pending.write('CONNECT example.invalid:443 HTTP/1.1\r\nHost: example.invalid\r\n\r\n')
  try {
    await waiting
    const closed = await Promise.race([
      Promise.all([gateway.close(), gateway.close()]).then(() => true),
      new Promise(resolve => setTimeout(() => resolve(false), 1000).unref()),
    ])
    assert.equal(closed, true)
    assert.equal(gateway.clients.size, 0)
    assert.equal(gateway.getMetrics().listening, false)
  } finally {
    release({ mode: 'error' })
    pending.destroy()
    idle.destroy()
    await gateway.close()
  }
  const reopened = await gateway.start()
  assert.ok(reopened.port)
  await gateway.close()
})

function httpVia(port, url = 'http://fake-remote.example/status') {
  return new Promise(resolve => {
    const request = http.get({ host: '127.0.0.1', port, path: url, agent: false }, response => {
      const chunks = []
      response.on('data', chunk => chunks.push(chunk))
      response.on('end', () => resolve(Buffer.concat(chunks).toString()))
      response.on('error', () => resolve('cancelled'))
    })
    request.setTimeout(1500, () => request.destroy())
    request.on('error', () => resolve('cancelled'))
  })
}

test('a route reset stops an HTTP request still waiting for the old route', { timeout: 4000 }, async t => {
  const old = await startMockHttpProxy()
  t.after(() => old.server.close())
  let release, entered
  const ready = new Promise(resolve => { entered = resolve })
  const route = new Promise(resolve => { release = resolve })
  const gateway = new LocalProxyGateway({ requireAuth: false, resolveUpstream: () => { entered(); return route } })
  t.after(() => gateway.close())
  const { port } = await gateway.start()
  const result = httpVia(port)
  await ready
  gateway.resetActiveTunnels('test')
  release({ mode: 'http', upstreamUrl: 'http://127.0.0.1:' + old.port })
  assert.equal(await result, 'cancelled')
  assert.equal(old.hits.length, 0)
  assert.match(await httpVia(port), /^HTTP-OK/)
  assert.equal(old.hits.length, 1)
})

test('a route reset cancels active plain HTTP forwards and preserves local requests', { timeout: 5000 }, async t => {
  const responses = []
  let both
  const ready = new Promise(resolve => { both = resolve })
  const upstream = http.createServer((req, res) => {
    responses.push(res)
    if (responses.length === 2) both()
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  t.after(() => { upstream.closeAllConnections(); upstream.close() })
  const base = 'http://127.0.0.1:' + upstream.address().port
  const gateway = new LocalProxyGateway({ requireAuth: false, resolveUpstream: () => ({ mode: 'http', upstreamUrl: base }) })
  t.after(() => gateway.close())
  const { port } = await gateway.start()
  const remote = httpVia(port)
  const local = httpVia(port, base + '/local')
  await ready
  gateway.resetActiveTunnels('test')
  for (const res of responses) res.end('ok')
  assert.deepEqual(await Promise.all([remote, local]), ['cancelled', 'ok'])
})

test('switching cancels in-flight HTTP and SOCKS5 handshakes on both sides', { timeout: 6000 }, async t => {
  for (const mode of ['http', 'socks5']) {
    let socket, handshake, closed
    const started = new Promise(resolve => { handshake = resolve })
    const drained = new Promise(resolve => { closed = resolve })
    const server = net.createServer(peer => {
      socket = peer
      peer.on('error', () => {})
      peer.once('data', handshake)
      peer.once('close', closed)
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    t.after(() => { socket?.destroy(); server.close() })
    const upstreamUrl = mode + '://127.0.0.1:' + server.address().port
    const gateway = new LocalProxyGateway({ requireAuth: false, resolveUpstream: () => ({ mode, upstreamUrl }) })
    t.after(() => gateway.close())
    const { port } = await gateway.start()
    const result = connectThroughGateway({ gatewayPort: port, target: 'fake-remote.example:443' })
      .then(() => 'connected', () => 'reset')
    await started
    gateway.resetActiveTunnels('test')
    const disconnected = await Promise.race([
      drained.then(() => true),
      new Promise(resolve => setTimeout(() => resolve(false), 1500).unref()),
    ])
    assert.ok(disconnected, mode + ' upstream remained open after reset')
    assert.equal(await result, 'reset')
    assert.equal(gateway.pendingForwards.size, 0)
    assert.equal(gateway.getMetrics().failedRequests, 0)
  }
})

test('plain HTTP via SOCKS5 uses the selected tunnel and releases completed requests', { timeout: 5000 }, async t => {
  const target = http.createServer((req, res) => res.end(req.headers.host + req.url))
  await new Promise(resolve => target.listen(0, '127.0.0.1', resolve))
  t.after(() => { target.closeAllConnections(); target.close() })
  const socks = await startMockSocks5Proxy({ redirectTargetPort: target.address().port })
  t.after(() => socks.server.close())
  const gateway = new LocalProxyGateway({ requireAuth: false, resolveUpstream: () => ({
    mode: 'socks5', upstreamUrl: 'socks5://127.0.0.1:' + socks.port,
  }) })
  t.after(() => gateway.close())
  const { port } = await gateway.start()
  assert.equal(await httpVia(port), 'fake-remote.example/status')
  assert.equal(socks.hits[0].host, 'fake-remote.example')
  assert.equal(gateway.pendingForwards.size, 0)
})

test('HTTPS URLs use end-to-end TLS through HTTP and SOCKS proxies', { timeout: 5000 }, async t => {
  const hello = []
  const target = net.createServer(socket => {
    socket.on('error', () => {})
    socket.once('data', chunk => { hello.push(chunk); socket.destroy() })
  })
  await new Promise(resolve => target.listen(0, '127.0.0.1', resolve))
  t.after(() => target.close())
  for (const mode of ['http', 'socks5']) {
    const proxy = mode === 'http' ? await startMockHttpProxy() : await startMockSocks5Proxy()
    t.after(() => proxy.server.close())
    const upstreamUrl = mode + '://127.0.0.1:' + proxy.port
    const gateway = new LocalProxyGateway({ requireAuth: false, resolveUpstream: () => ({ mode, upstreamUrl }) })
    t.after(() => gateway.close())
    const { port } = await gateway.start()
    const url = 'https://fake-remote.example:' + target.address().port + '/only-after-tls'
    assert.equal(await httpVia(port, url), 'Bad Gateway')
    if (mode === 'http') assert.equal(proxy.hits[0].kind, 'connect')
    const packet = hello.pop()
    assert.equal(packet[0], 0x16)
    assert.ok(packet.includes('fake-remote.example'))
    assert.ok(!packet.includes('only-after-tls'))
    assert.equal(gateway.pendingForwards.size, 0)
  }
})

test('invalid or malformed upstream credentials cannot appear in errors or masked URLs', () => {
  for (const raw of ['http://sample:private@host:999999', 'sample:private@host:0',
    'socks5://sample:private%zz@host:9000', 'http://sample:private@host:0']) {
    const parsed = parseUpstreamUrl(raw)
    assert.equal(parsed.ok, false)
    assert.doesNotMatch(parsed.error, /sample|private/)
    assert.doesNotMatch(maskProxyUrl(raw), /sample|private/)
  }
  assert.equal(parseUpstreamUrl('http://test:p%40ss%25@localhost:8080').password, 'p@ss%')
})

test('invalid CONNECT ports are rejected before contacting the upstream', { timeout: 4000 }, async t => {
  let reads = 0
  const gateway = new LocalProxyGateway({ requireAuth: false, resolveUpstream: () => {
    reads++
    return { mode: 'error' }
  } })
  t.after(() => gateway.close())
  const { port } = await gateway.start()
  for (const target of ['fake-remote.example:65537', 'fake-remote.example:0', '[::1]:65536']) {
    const response = await connectThroughGateway({ gatewayPort: port, target })
    assert.equal(response.status, 400)
  }
  assert.equal(reads, 0)
})
