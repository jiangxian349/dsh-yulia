/**
 * Plugin-owned local HTTP CONNECT proxy gateway (zero third-party dependencies).
 *
 * Architectural attributions:
 * - Dynamic per-request upstream routing, early CONNECT head preservation (`unshift`),
 *   and half-closed tunnel cleanup inspired by github.com/apify/proxy-chain (Apache-2.0).
 * - Local HTTP-to-SOCKS5 protocol bridge inspired by github.com/oyyd/http-proxy-to-socks (MIT).
 * - Proxy port protocol mismatch detection (HTTP vs SOCKS5) inspired by
 *   github.com/yuaotian/antigravity-proxy (BSD-2-Clause).
 */
import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import net from 'node:net'

// The inherit and direct paths never start a gateway. Resolve these built-ins
// only on first use, without yielding between a route check and socket setup.
const builtin = createRequire(import.meta.url)
const httpTransport = secure => builtin(secure ? 'node:https' : 'node:http')

const DEFAULT_HALF_CLOSED_TIMEOUT_MS = 60_000
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000
const SUPPORTED_PROTOCOLS = new Set(['http:', 'https:', 'socks5:', 'socks5h:', 'socks:'])

/** Return true when target host is loopback / local-only (must always bypass upstream proxy). */
export function isLoopbackHost(rawHost = '') {
  const host = String(rawHost || '').trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (!host) return false
  if (host === 'localhost' || host === '::1' || host === '0.0.0.0' || host === '::') return true
  if (host === '127.0.0.1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true
  if (host.endsWith('.localhost') || host.endsWith('.local')) return true
  return false
}

/** Parse and validate an upstream proxy URL (http/https/socks5/socks5h or bare host:port). */
export function parseUpstreamUrl(raw = '') {
  const trimmed = String(raw || '').trim()
  if (!trimmed) {
    return { ok: false, error: '代理地址不能为空' }
  }
  const normalized = trimmed.includes('://') ? trimmed : `http://${trimmed}`
  let parsed, username, password
  try {
    parsed = new URL(normalized)
    username = decodeURIComponent(parsed.username)
    password = decodeURIComponent(parsed.password)
  } catch {
    return { ok: false, error: '代理地址或凭据编码无效。' }
  }
  if (!SUPPORTED_PROTOCOLS.has(parsed.protocol)) {
    return { ok: false, error: `不支持的代理协议「${parsed.protocol.replace(/:$/, '')}」，仅支持 http / https / socks5` }
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '')
  const defaultPort = parsed.protocol === 'https:' ? 443 : parsed.protocol === 'http:' ? 80 : 1080
  const port = Number(parsed.port || defaultPort)
  if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) {
    return { ok: false, error: '代理端口无效。' }
  }
  const protocol = parsed.protocol === 'http:'
    ? 'http'
    : parsed.protocol === 'https:'
      ? 'https'
      : 'socks5'
  const hasAuth = Boolean(username || password)
  const hostPart = host.includes(':') ? `[${host}]` : host
  const maskedUrl = `${protocol}://${hasAuth ? '***@' : ''}${hostPart}:${port}`
  const canonicalAuth = hasAuth ? `${encodeURIComponent(username)}:${encodeURIComponent(password)}@` : ''
  return {
    ok: true,
    protocol,
    host,
    port,
    username,
    password,
    hasAuth,
    url: `${protocol}://${canonicalAuth}${hostPart}:${port}`,
    maskedUrl,
  }
}

/** Mask any user:pass credentials inside a proxy URL for safe logging/UI display. */
export function maskProxyUrl(raw = '') {
  const parsed = parseUpstreamUrl(raw)
  return parsed.ok ? parsed.maskedUrl : ''
}

function parseHostPort(authority) {
  // CONNECT uses authority form. Reject invalid ports before the SOCKS
  // encoder or the HTTP client can reinterpret them.
  if (!authority || /[\s/@?#\\]/.test(authority) || authority.endsWith(':')) return {}
  try {
    const url = new URL('https://' + authority)
    return { host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port || 443) }
  } catch { return {} }
}

function encodeIpv6(addr) {
  const clean = addr.replace(/^\[|\]$/g, '')
  const [leftRaw, rightRaw] = clean.split('::')
  const left = leftRaw ? leftRaw.split(':').filter(Boolean) : []
  const right = rightRaw !== undefined ? rightRaw.split(':').filter(Boolean) : []
  const missing = rightRaw !== undefined ? 8 - (left.length + right.length) : 0
  if (missing < 0 || (rightRaw === undefined && left.length !== 8)) return null
  const parts = [...left, ...Array(missing).fill('0'), ...right]
  const buf = Buffer.alloc(16)
  for (let i = 0; i < 8; i += 1) {
    const val = Number.parseInt(parts[i], 16)
    if (Number.isNaN(val) || val < 0 || val > 0xffff) return null
    buf.writeUInt16BE(val, i * 2)
  }
  return buf
}

const SOCKS5_REPLY_ERRORS = {
  0x01: 'SOCKS5 代理服务器内部错误',
  0x02: 'SOCKS5 规则拒绝连接',
  0x03: '目标网络不可达',
  0x04: '目标主机不可达',
  0x05: '目标端口拒绝连接',
  0x06: '连接超时（TTL 过期）',
  0x07: 'SOCKS5 不支持该命令',
  0x08: 'SOCKS5 不支持该地址类型',
}

/**
 * Open a TCP tunnel through an RFC 1928/1929 SOCKS5 proxy using ATYP=0x03 for
 * hostnames so DNS resolution always happens on the remote proxy.
 */
export function connectViaSocks5({
  proxyHost,
  proxyPort,
  username = '',
  password = '',
  targetHost,
  targetPort,
  signal,
  timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
}) {
  return new Promise((resolve, reject) => {
    let settled = false
    let stage = 'greeting'
    let buf = Buffer.alloc(0)
    const socket = net.connect({ host: proxyHost, port: proxyPort, signal })
    const timer = setTimeout(() => {
      fail(new Error(`SOCKS5 代理握手超时（${proxyHost}:${proxyPort}）`))
    }, timeoutMs)
    timer.unref?.()

    const cleanup = () => {
      clearTimeout(timer)
      socket.removeListener('data', onData)
      socket.removeListener('error', onError)
      socket.removeListener('close', onClose)
    }
    const fail = (err) => {
      if (settled) return
      settled = true
      cleanup()
      socket.destroy()
      reject(err)
    }
    const succeed = (leftover) => {
      if (settled) return
      settled = true
      cleanup()
      if (leftover && leftover.length > 0) socket.unshift(leftover)
      resolve(socket)
    }

    const sendConnectRequest = () => {
      const ipVer = net.isIP(targetHost)
      let addrPart
      if (ipVer === 4) {
        addrPart = Buffer.from([0x01, ...targetHost.split('.').map((n) => Number(n) & 0xff)])
      } else if (ipVer === 6) {
        const v6 = encodeIpv6(targetHost)
        if (!v6) return fail(new Error(`无效的 IPv6 目标地址：${targetHost}`))
        addrPart = Buffer.concat([Buffer.from([0x04]), v6])
      } else {
        const hostBytes = Buffer.from(targetHost, 'utf8')
        if (hostBytes.length > 255) return fail(new Error(`目标域名过长：${targetHost}`))
        addrPart = Buffer.concat([Buffer.from([0x03, hostBytes.length]), hostBytes])
      }
      const portBuf = Buffer.alloc(2)
      portBuf.writeUInt16BE(Number(targetPort) & 0xffff, 0)
      stage = 'reply'
      socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrPart, portBuf]))
    }

    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk])
      if (stage === 'greeting') {
        if (buf.length < 2) return
        const ver = buf[0]
        const method = buf[1]
        buf = buf.subarray(2)
        if (ver !== 0x05) {
          const looksHttp = ver === 0x48 && method === 0x54
          return fail(new Error(looksHttp
            ? `代理端口 ${proxyHost}:${proxyPort} 返回了 HTTP 响应而非 SOCKS5，请将代理协议改为 http://`
            : `SOCKS5 代理响应无效（版本号 0x${ver.toString(16)}）`))
        }
        if (method === 0x00) {
          sendConnectRequest()
          return
        }
        if (method === 0x02) {
          const u = Buffer.from(username, 'utf8')
          const p = Buffer.from(password, 'utf8')
          if (u.length > 255 || p.length > 255) return fail(new Error('SOCKS5 用户名或密码超过 255 字节'))
          stage = 'auth'
          socket.write(Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([p.length]), p]))
          return
        }
        return fail(new Error('SOCKS5 代理拒绝认证方式（请检查用户名与密码）'))
      }
      if (stage === 'auth') {
        if (buf.length < 2) return
        const status = buf[1]
        buf = buf.subarray(2)
        if (status !== 0x00) return fail(new Error('SOCKS5 代理用户名或密码认证失败'))
        sendConnectRequest()
        return
      }
      if (stage === 'reply') {
        if (buf.length < 4) return
        if (buf[0] !== 0x05) return fail(new Error('SOCKS5 连接响应格式无效'))
        const rep = buf[1]
        if (rep !== 0x00) {
          return fail(new Error(SOCKS5_REPLY_ERRORS[rep] || `SOCKS5 建立隧道失败（状态码 ${rep}）`))
        }
        const atyp = buf[3]
        let headerLen = 0
        if (atyp === 0x01) headerLen = 4 + 4 + 2
        else if (atyp === 0x04) headerLen = 4 + 16 + 2
        else if (atyp === 0x03) {
          if (buf.length < 5) return
          headerLen = 4 + 1 + buf[4] + 2
        } else {
          return fail(new Error(`SOCKS5 响应包含未知地址类型（${atyp}）`))
        }
        if (buf.length < headerLen) return
        succeed(buf.subarray(headerLen))
      }
    }
    const onError = (err) => fail(err)
    const onClose = () => fail(new Error(`SOCKS5 代理提前断开连接（${proxyHost}:${proxyPort}）`))

    socket.on('data', onData)
    socket.on('error', onError)
    socket.on('close', onClose)
    socket.once('connect', () => {
      const methods = (username || password) ? [0x00, 0x02] : [0x00]
      socket.write(Buffer.from([0x05, methods.length, ...methods]))
    })
  })
}

function rawTcpProbe(host, port, payload, timeoutMs, secure = false) {
  return new Promise((resolve) => {
    let done = false
    let received = Buffer.alloc(0)
    const socket = secure
      ? builtin('node:tls').connect({ host, port, servername: net.isIP(host) ? undefined : host })
      : net.connect({ host, port })
    const finish = (res) => {
      if (done) return
      done = true
      socket.destroy()
      resolve(res)
    }
    socket.setTimeout(timeoutMs, () => finish({ connected: !socket.connecting, timeout: true, data: received }))
    socket.once(secure ? 'secureConnect' : 'connect', () => socket.write(payload))
    socket.on('data', (chunk) => {
      received = Buffer.concat([received, chunk])
      // A split HTTP prefix is not enough to distinguish HTTP from a SOCKS response.
      if (received.length >= (received[0] === 0x48 ? 5 : 2)) finish({ connected: true, data: received })
    })
    socket.once('end', () => finish({ connected: true, eof: true, data: received }))
    socket.once('error', (err) => finish({ connected: false, error: err }))
    socket.once('close', () => finish({ connected: false, data: received }))
  })
}

/**
 * Probe a configured proxy URL and detect HTTP vs SOCKS5 protocol mismatches
 * without sending any external internet traffic (inspired by yuaotian/antigravity-proxy).
 */
export async function probeProxyProtocol(proxyUrl, { timeoutMs = 2500 } = {}) {
  const parsed = parseUpstreamUrl(proxyUrl)
  if (!parsed.ok) return { ok: false, mismatch: false, error: parsed.error }

  const { host, port, protocol, hasAuth } = parsed
  if (protocol === 'socks5') {
    const greeting = hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00])
    const res = await rawTcpProbe(host, port, greeting, timeoutMs)
    if (!res.connected) {
      const code = res.error?.code || ''
      return {
        ok: false,
        mismatch: false,
        error: code === 'ECONNREFUSED'
          ? `代理端口 ${host}:${port} 拒绝连接（请确认代理软件已启动且端口正确）`
          : `无法连接代理端口 ${host}:${port}（${res.error?.message || '连接失败'}）`,
      }
    }
    if (res.data.length >= 2 && res.data[0] === 0x05) {
      if (res.data[1] !== 0 && !(hasAuth && res.data[1] === 2)) {
        return { ok: false, mismatch: false, detectedProtocol: 'socks5', error: 'SOCKS5 代理拒绝了当前认证方式' }
      }
      return { ok: true, protocol: 'socks5', detectedProtocol: 'socks5', host, port }
    }
    const text = res.data.toString('latin1')
    if (text.startsWith('HTTP/')) {
      return {
        ok: false,
        mismatch: true,
        detectedProtocol: 'http',
        error: `端口 ${host}:${port} 是 HTTP 代理而非 SOCKS5，请把地址前缀改为 http://${host}:${port}`,
      }
    }
    // Fallback check: see if the port speaks HTTP
    const httpCheck = await rawTcpProbe(host, port, Buffer.from(`GET / HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`), timeoutMs)
    if (httpCheck.data?.toString('latin1').startsWith('HTTP/')) {
      return {
        ok: false,
        mismatch: true,
        detectedProtocol: 'http',
        error: `端口 ${host}:${port} 是 HTTP 代理而非 SOCKS5，请把地址前缀改为 http://${host}:${port}`,
      }
    }
    return { ok: false, mismatch: false, error: `端口 ${host}:${port} 未返回有效的 SOCKS5 握手响应` }
  }

  // HTTPS must complete a verified TLS handshake and respond as HTTP.
  const httpProbe = await rawTcpProbe(
    host,
    port,
    Buffer.from(`GET / HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`),
    timeoutMs,
    protocol === 'https',
  )
  if (protocol === 'https' && !httpProbe.data?.toString('latin1').startsWith('HTTP/')) {
    return { ok: false, mismatch: false, error: 'HTTPS 代理未通过 TLS 或 HTTP 检查，请核对证书和协议。' }
  }
  if (!httpProbe.connected) {
    const code = httpProbe.error?.code || ''
    return {
      ok: false,
      mismatch: false,
      error: code === 'ECONNREFUSED'
        ? `代理端口 ${host}:${port} 拒绝连接（请确认代理软件已启动且端口正确）`
        : `无法连接代理端口 ${host}:${port}（${httpProbe.error?.message || '连接失败'}）`,
    }
  }
  if (httpProbe.data.toString('latin1').startsWith('HTTP/')) {
    return { ok: true, protocol, detectedProtocol: protocol, host, port }
  }
  // If HTTP probe got non-HTTP/EOF/timeout, check whether it is actually a pure SOCKS5 port
  const socksProbe = await rawTcpProbe(host, port, Buffer.from([0x05, 0x01, 0x00]), timeoutMs)
  if (socksProbe.connected && socksProbe.data.length >= 2 && socksProbe.data[0] === 0x05) {
    return {
      ok: false,
      mismatch: true,
      detectedProtocol: 'socks5',
      error: `端口 ${host}:${port} 是 SOCKS5 代理而非 HTTP，请把地址前缀改为 socks5://${host}:${port}`,
    }
  }
  return { ok: false, mismatch: false, error: '代理端口未返回可识别的 HTTP 响应' }
}

function linkTunnelSockets(clientSocket, upstreamSocket, { halfClosedTimeoutMs, onCleanup }) {
  let cleaned = false
  let halfCloseTimer = null
  const cleanup = () => {
    if (cleaned) return
    cleaned = true
    if (halfCloseTimer) {
      clearTimeout(halfCloseTimer)
      halfCloseTimer = null
    }
    onCleanup?.()
  }
  const armHalfClose = () => {
    if (cleaned || halfCloseTimer || !halfClosedTimeoutMs || halfClosedTimeoutMs <= 0) return
    halfCloseTimer = setTimeout(() => {
      clientSocket.destroy()
      upstreamSocket.destroy()
      cleanup()
    }, halfClosedTimeoutMs)
    halfCloseTimer.unref?.()
  }
  clientSocket.on('end', armHalfClose)
  upstreamSocket.on('end', armHalfClose)
  clientSocket.on('error', () => { upstreamSocket.destroy(); cleanup() })
  upstreamSocket.on('error', () => { clientSocket.destroy(); cleanup() })
  clientSocket.on('close', () => { upstreamSocket.destroy(); cleanup() })
  upstreamSocket.on('close', () => { clientSocket.destroy(); cleanup() })
  clientSocket.pipe(upstreamSocket)
  upstreamSocket.pipe(clientSocket)
}

export class LocalProxyGateway {
  constructor({
    resolveUpstream,
    requireAuth = true,
    halfClosedTunnelTimeoutMs = DEFAULT_HALF_CLOSED_TIMEOUT_MS,
    connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
    logger = null,
  } = {}) {
    this.resolveUpstream = typeof resolveUpstream === 'function'
      ? resolveUpstream
      : () => ({ mode: 'direct', label: 'direct' })
    this.requireAuth = Boolean(requireAuth)
    this.halfClosedTunnelTimeoutMs = halfClosedTunnelTimeoutMs
    this.connectTimeoutMs = connectTimeoutMs
    this.logger = logger
    this.token = randomBytes(16).toString('hex')
    this.expectedAuthHeader = `Basic ${Buffer.from(`dsh:${this.token}`).toString('base64')}`
    this.server = null
    this.port = 0
    this.activeTunnels = new Set()
    this.pendingForwards = new Set()
    this.clients = new Set()
    this.generation = 0
    this.metrics = {
      totalRequests: 0,
      failedRequests: 0,
      lastTarget: '',
      lastUpstreamLabel: '',
      lastSuccessAt: null,
      lastError: '',
      lastErrorAt: null,
    }
  }

  getProxyUrl({ includeAuth = this.requireAuth } = {}) {
    if (!this.port) return ''
    return includeAuth && this.requireAuth
      ? `http://dsh:${this.token}@127.0.0.1:${this.port}`
      : `http://127.0.0.1:${this.port}`
  }

  getMaskedUrl() {
    return this.port ? `http://127.0.0.1:${this.port}` : ''
  }

  async start() {
    if (this.closing) await this.closing
    if (!this.starting) this.starting = this.#start().finally(() => { this.starting = null })
    return this.starting
  }

  async #start() {
    if (this.server && this.port) {
      return {
        port: this.port,
        token: this.token,
        url: this.getProxyUrl({ includeAuth: false }),
        authUrl: this.getProxyUrl({ includeAuth: true }),
        maskedUrl: this.getMaskedUrl(),
      }
    }
    const server = httpTransport(false).createServer((req, res) => {
      void this.#handleHttpRequest(req, res).catch(() => res.destroy())
    })
    // CONNECT leaves Node's HTTP pool before the upstream has accepted the
    // tunnel. Keep ownership from TCP accept until close, including 407/502.
    server.on('connection', socket => {
      this.clients.add(socket)
      socket.once('close', () => this.clients.delete(socket))
      socket.on('error', () => socket.destroy())
    })
    server.on('connect', (req, clientSocket, head) => {
      void this.#handleConnect(req, clientSocket, head).catch(() => clientSocket.destroy())
    })
    server.on('clientError', (_err, socket) => {
      if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n')
    })
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject)
        resolve()
      })
    })
    const addr = server.address()
    this.server = server
    this.port = typeof addr === 'object' && addr ? addr.port : 0
    return {
      port: this.port,
      token: this.token,
      url: this.getProxyUrl({ includeAuth: false }),
      authUrl: this.getProxyUrl({ includeAuth: true }),
      maskedUrl: this.getMaskedUrl(),
    }
  }

  // Own a request from route lookup until the HTTP response finishes or the
  // CONNECT handshake hands its sockets to activeTunnels.
  #trackPending(client, targetHost) {
    const controller = new AbortController()
    const release = () => {
      this.pendingForwards.delete(entry)
      client.removeListener('close', abort)
    }
    const abort = () => {
      release()
      controller.abort()
    }
    const entry = {
      loopback: isLoopbackHost(targetHost),
      cancel() { abort(); client.destroy() },
    }
    this.pendingForwards.add(entry)
    client.once('close', abort)
    return { signal: controller.signal, release }
  }

  /** Terminate remote requests and tunnels while preserving loopback traffic. */
  resetActiveTunnels(reason = '') {
    this.generation++
    for (const pending of this.pendingForwards) if (!pending.loopback) pending.cancel()
    let dropped = 0
    for (const entry of [...this.activeTunnels]) {
      if (entry.loopback) continue
      dropped += 1
      try { entry.clientSocket.destroy() } catch { /* ignore */ }
      try { entry.upstreamSocket.destroy() } catch { /* ignore */ }
      this.activeTunnels.delete(entry)
    }
    if (dropped > 0 && typeof this.logger === 'function') {
      this.logger(`gateway dropped ${dropped} active tunnel(s)${reason ? ` (${reason})` : ''}`)
    }
    return dropped
  }

  getMetrics() {
    return {
      listening: Boolean(this.server && this.port),
      port: this.port,
      maskedUrl: this.getMaskedUrl(),
      activeTunnels: this.activeTunnels.size,
      ...this.metrics,
    }
  }

  async close() {
    if (!this.closing) this.closing = this.#close().finally(() => { this.closing = null })
    return this.closing
  }

  async #close() {
    if (this.starting) await this.starting.catch(() => {})
    this.generation++
    for (const pending of this.pendingForwards) pending.cancel()
    for (const entry of [...this.activeTunnels]) {
      try { entry.clientSocket.destroy() } catch { /* ignore */ }
      try { entry.upstreamSocket.destroy() } catch { /* ignore */ }
    }
    this.activeTunnels.clear()
    const srv = this.server
    this.server = null
    this.port = 0
    if (!srv) return
    await new Promise(resolve => {
      // A lost close callback must never block Cordis disposal and leave the
      // replacement plugin without its /status and /network routes.
      const deadline = setTimeout(resolve, 1500)
      const finish = () => { clearTimeout(deadline); resolve() }
      try { srv.close(finish) } catch { finish() }
      for (const socket of this.clients) socket.destroy()
      this.clients.clear()
      srv.closeAllConnections?.()
    })
  }

  #isAuthorized(req) {
    if (!this.requireAuth) return true
    const header = String(req.headers['proxy-authorization'] || '').trim()
    return header === this.expectedAuthHeader
  }

  #recordSuccess(target, label) {
    this.metrics.lastTarget = target
    this.metrics.lastUpstreamLabel = label || ''
    this.metrics.lastSuccessAt = new Date().toISOString()
  }

  #recordFailure(target, err) {
    this.metrics.failedRequests += 1
    this.metrics.lastTarget = target
    this.metrics.lastError = err instanceof Error ? err.message : String(err)
    this.metrics.lastErrorAt = new Date().toISOString()
  }

  async #resolveRoute(targetHost, targetPort, method) {
    if (isLoopbackHost(targetHost)) {
      return { mode: 'direct', loopback: true, label: 'loopback-direct' }
    }
    const route = await this.resolveUpstream({ hostname: targetHost, port: targetPort, method })
    if (!route || route.mode === 'direct') {
      return { mode: 'direct', loopback: false, label: route?.label || 'direct' }
    }
    if (route.mode === 'error') {
      return { mode: 'error', loopback: false, error: route.error || '插件代理未就绪' }
    }
    const parsed = parseUpstreamUrl(route.upstreamUrl || '')
    if (!parsed.ok) {
      return { mode: 'error', loopback: false, error: parsed.error }
    }
    return {
      mode: parsed.protocol === 'socks5' ? 'socks5' : parsed.protocol,
      loopback: false,
      upstream: parsed,
      label: route.label || parsed.maskedUrl,
    }
  }

  #openUpstreamConnect(route, targetHost, targetPort, signal) {
    return new Promise((resolve, reject) => {
      if (route.mode === 'direct') {
        const sock = net.connect({ host: targetHost, port: targetPort, signal })
        const timer = setTimeout(() => { sock.destroy(); reject(new Error(`直连 ${targetHost}:${targetPort} 超时`)) }, this.connectTimeoutMs)
        timer.unref?.()
        sock.once('connect', () => { clearTimeout(timer); resolve({ socket: sock, head: null }) })
        sock.once('error', (err) => { clearTimeout(timer); reject(err) })
        return
      }
      if (route.mode === 'socks5') {
        connectViaSocks5({
          proxyHost: route.upstream.host,
          proxyPort: route.upstream.port,
          username: route.upstream.username,
          password: route.upstream.password,
          targetHost,
          targetPort,
          signal,
          timeoutMs: this.connectTimeoutMs,
        }).then((socket) => resolve({ socket, head: null }), reject)
        return
      }
      // HTTP / HTTPS upstream proxy via CONNECT
      const { host, port, username, password, hasAuth } = route.upstream
      const authority = targetHost.includes(':') ? `[${targetHost}]:${targetPort}` : `${targetHost}:${targetPort}`
      const headers = { Host: authority }
      if (hasAuth) {
        headers['Proxy-Authorization'] = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`
      }
      const transport = httpTransport(route.mode === 'https')
      const upReq = transport.request({ host, port, method: 'CONNECT', path: authority, headers, signal })
      upReq.setTimeout(this.connectTimeoutMs, () => {
        upReq.destroy(new Error(`上游代理 ${host}:${port} 建连超时`))
      })
      upReq.once('connect', (upRes, upSocket, upHead) => {
        if (upRes.statusCode !== 200) {
          upSocket.destroy()
          reject(new Error(`上游代理拒绝隧道（HTTP ${upRes.statusCode}）`))
          return
        }
        resolve({ socket: upSocket, head: upHead })
      })
      upReq.once('error', reject)
      upReq.end()
    })
  }

  async #handleConnect(req, clientSocket, head) {
    this.metrics.totalRequests += 1
    if (!this.#isAuthorized(req)) {
      if (clientSocket.writable) {
        clientSocket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="dsh-gpt"\r\n\r\n')
      }
      return
    }
    // Preserve early payload bytes sent alongside CONNECT (inspired by apify/proxy-chain).
    if (head && head.length > 0) {
      clientSocket.unshift(head)
    }
    const { host: targetHost, port: targetPort } = parseHostPort(req.url)
    const targetDesc = `${targetHost}:${targetPort}`
    if (!targetHost || !targetPort) {
      if (clientSocket.writable) clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n')
      return
    }
    const { signal, release } = this.#trackPending(clientSocket, targetHost)
    let route
    try {
      route = await this.#resolveRoute(targetHost, targetPort, 'CONNECT')
    } catch (err) {
      if (signal.aborted) return
      this.#recordFailure(targetDesc, err)
      if (clientSocket.writable) clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')
      return
    }
    if (clientSocket.destroyed || signal.aborted) return
    if (route.mode === 'error') {
      this.#recordFailure(targetDesc, new Error(route.error))
      if (clientSocket.writable) clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')
      return
    }
    let upstream
    try {
      upstream = await this.#openUpstreamConnect(route, targetHost, targetPort, signal)
    } catch (err) {
      if (signal.aborted) return
      this.#recordFailure(targetDesc, err)
      if (clientSocket.writable) clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')
      return
    }
    release()
    if (clientSocket.destroyed || !clientSocket.writable || signal.aborted) {
      upstream.socket.destroy()
      clientSocket.destroy()
      return
    }
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    if (upstream.head && upstream.head.length > 0) {
      clientSocket.write(upstream.head)
    }
    this.#recordSuccess(targetDesc, route.label)
    const tunnelEntry = { clientSocket, upstreamSocket: upstream.socket, loopback: route.loopback }
    this.activeTunnels.add(tunnelEntry)
    linkTunnelSockets(clientSocket, upstream.socket, {
      halfClosedTimeoutMs: this.halfClosedTunnelTimeoutMs,
      onCleanup: () => { this.activeTunnels.delete(tunnelEntry) },
    })
  }

  async #handleHttpRequest(req, res) {
    this.metrics.totalRequests += 1
    if (!this.#isAuthorized(req)) {
      res.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="dsh-gpt"' })
      res.end('Proxy Authentication Required')
      return
    }
    let targetUrl
    try {
      targetUrl = new URL(req.url.startsWith('http://') || req.url.startsWith('https://')
        ? req.url
        : `http://${req.headers.host || '127.0.0.1'}${req.url}`)
    } catch {
      res.writeHead(400)
      res.end('Bad Request')
      return
    }
    const targetHost = targetUrl.hostname.replace(/^\[|\]$/g, '')
    const secure = targetUrl.protocol === 'https:'
    const targetPort = Number(targetUrl.port || (secure ? 443 : 80))
    const targetDesc = `${targetHost}:${targetPort}`
    const { signal, release } = this.#trackPending(res, targetHost)
    res.once('finish', release)
    const fail = err => {
      if (signal.aborted || res.destroyed || res.writableEnded) return
      this.#recordFailure(targetDesc, err)
      if (res.headersSent) return res.destroy()
      res.writeHead(502)
      res.end('Bad Gateway')
    }

    try {
      const route = await this.#resolveRoute(targetHost, targetPort, req.method || 'GET')
      if (signal.aborted || res.destroyed) return
      if (route.mode === 'error') return fail(new Error(route.error))

      const headers = { ...req.headers, host: targetUrl.host }
      delete headers['proxy-authorization']
      delete headers['proxy-connection']
      let transport = httpTransport(secure)
      const options = {
        host: targetHost, port: targetPort, method: req.method, signal, headers,
        path: targetUrl.pathname + targetUrl.search,
      }
      // Absolute-form HTTPS also needs a tunnel. Only the proxy CONNECT
      // request may be sent before the target's TLS handshake succeeds.
      if (route.mode === 'socks5' || (secure && route.mode !== 'direct')) {
        const { socket, head } = await this.#openUpstreamConnect(route, targetHost, targetPort, signal)
        if (signal.aborted || res.destroyed) return socket.destroy()
        if (head?.length) socket.unshift(head)
        options.createConnection = () => secure
          ? builtin('node:tls').connect({ socket, host: targetHost, servername: net.isIP(targetHost) ? undefined : targetHost })
          : socket
      } else if (route.mode === 'http' || route.mode === 'https') {
        const { host, port, username, password, hasAuth } = route.upstream
        if (hasAuth) {
          headers['proxy-authorization'] = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`
        }
        transport = httpTransport(route.mode === 'https')
        Object.assign(options, { host, port, path: targetUrl.toString() })
      }

      // Never reuse another route's (or the host's) idle HTTP connection.
      if (!options.createConnection) options.agent = false
      const upReq = transport.request(options, upRes => {
        if (signal.aborted || res.destroyed) return upRes.destroy()
        this.#recordSuccess(targetDesc, route.label)
        upRes.on('error', fail)
        res.writeHead(upRes.statusCode || 502, upRes.headers)
        upRes.pipe(res)
      })
      upReq.setTimeout(this.connectTimeoutMs, () => upReq.destroy(new Error('上游请求超时')))
      upReq.on('error', fail)
      req.pipe(upReq)
    } catch (err) { fail(err) }
  }
}
