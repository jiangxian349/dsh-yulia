import { isDeepStrictEqual } from 'node:util'
import { getClashState, mihomoRequest } from './clash.js'
import { LocalProxyGateway, parseUpstreamUrl, probeProxyProtocol } from './gateway.js'
import { IsolatedMihomoSidecar } from './mihomo-sidecar.js'

export const PROXY_MODE_LABELS = {
  clash_isolated: '插件独享节点',
  clash_shared: '借用后台 Clash',
  custom: '自定义独立代理',
  direct: '强制直连',
  inherit: '沿用 Codex 网络设置',
}

const CLASH_CACHE_TTL_MS = 3000

export function strictIsolated(proxy) {
  return proxy.mode === 'clash_isolated' && proxy.isolated?.allowSharedFallback === false
}

function sharedEndpoint(state) {
  const mode = state.portProtocol === 'socks5' ? 'socks5' : 'http'
  const url = mode + '://127.0.0.1:' + state.mixedPort
  return { mode, upstreamUrl: url, maskedUrl: url, host: '127.0.0.1', port: state.mixedPort, activeNode: state.activeNode || null }
}

// Only fixed messages reach the UI. Native config errors can contain a URL,
// a local file path or an entire line of a subscription.
function isolatedIssue(message = '') {
  if (/端口/.test(message)) return '独享端口不可用，请检查本机 TCP 和 UDP 端口。'
  if (/未在本机找到 Mihomo/.test(message)) return '未找到 Mihomo 内核。'
  if (/配置文件|未包含|读取 Clash/.test(message)) return '节点配置文件缺失或不可读。'
  if (/预检|校验|订阅缓存/.test(message)) return '请检查节点配置和本机订阅缓存。'
  if (/节点/.test(message)) return '无法确认可用的独享节点，请检查订阅及禁用列表。'
  return '独享内核未就绪，请检查程序路径及运行权限。'
}

export class ProxyManager {
  constructor({ getProxyConfig, getDoctorConfig, logger = null, deps = {} } = {}) {
    this.getProxyConfig = typeof getProxyConfig === 'function'
      ? getProxyConfig
      : () => ({ mode: 'inherit', customUrl: '', isolated: { node: '', nodePriority: [], disabledNodes: ['DIRECT', 'REJECT'], mihomoBinary: '', clashConfigPath: '' } })
    this.getDoctorConfig = typeof getDoctorConfig === 'function'
      ? getDoctorConfig
      : () => ({ enabled: true, proxyUrl: '', clash: { enabled: true, group: 'PROXY', nodePriority: [], disabledNodes: ['DIRECT', 'REJECT'], controllerUrl: '', secret: '' } })
    this.logger = logger
    this.deps = deps
    this.sidecar = deps.sidecar ?? new IsolatedMihomoSidecar({ logger })
    this.gateway = new LocalProxyGateway({
      resolveUpstream: () => this.resolveUpstream(),
      requireAuth: deps.requireGatewayAuth !== false,
      logger,
    })
    this.clashCache = { at: 0, state: null }
    this.routeRead = 0
    this.lastFallbackWarning = ''
    this.lastResolved = null
    this.delays = new Map()
    this.probes = new Map()
  }

  invalidateCache() {
    this.clashCache = { at: 0, state: null }
  }

  ensureOpen() {
    if (this.closed) throw new Error('插件网络服务已关闭。')
  }

  async ensureGateway() {
    this.ensureOpen()
    return this.gateway.start()
  }

  /** Return the fixed loopback gateway URL (with auth token) to inject into the Codex child process. */
  async getGatewayUrl() {
    const info = await this.ensureGateway()
    return info.authUrl
  }

  isolatedOptions(cfg) {
    const iso = cfg.isolated || {}
    const defaults = this.getDoctorConfig()?.clash
    return {
      mihomoBinary: iso.mihomoBinary,
      clashConfigPath: iso.clashConfigPath,
      preferredNode: iso.node,
      nodePriority: iso.nodePriority?.length ? iso.nodePriority : defaults?.nodePriority,
      disabledNodes: Array.isArray(iso.disabledNodes) ? iso.disabledNodes : defaults?.disabledNodes,
    }
  }

  async #readMainClash({ bypassCache = false } = {}) {
    const now = Date.now()
    if (!bypassCache) {
      const { state, at, pending } = this.clashCache
      if (pending) return pending
      if (state && now - at < CLASH_CACHE_TTL_MS) return state
    }
    const readClash = this.deps.getClashState ?? getClashState
    const docCfg = this.getDoctorConfig()
    const pending = readClash(docCfg?.clash || {}).catch(() => ({
      available: false, mixedPort: 0, tunEnabled: false, groups: [], nodes: [], activeNode: null, group: 'PROXY',
    }))
    // Concurrent connections share a discovery, but a forced refresh wins
    // regardless of the order in which the controller replies.
    this.clashCache = { pending }
    const state = await pending
    if (!this.closed && this.clashCache.pending === pending) this.clashCache = { at: Date.now(), state }
    return state
  }

  /** Resolve the active upstream for each new gateway connection. */
  async resolveUpstream({ bypassCache = false, config: pCfg = this.getProxyConfig(), preview = false } = {}) {
    this.ensureOpen()
    const generation = this.gateway.generation
    const read = preview ? null : ++this.routeRead
    const mode = pCfg?.mode || 'inherit'
    let result
    if (mode === 'direct') {
      result = {
        mode: 'direct',
        configMode: 'direct',
        upstreamUrl: '',
        maskedUrl: '',
        label: '直连（不走代理）',
        source: 'direct',
        isolatedFromSystemProxy: true,
        fallbackUsed: false,
      }
    } else if (mode === 'custom') {
      const parsed = parseUpstreamUrl(pCfg.customUrl || '')
      if (!parsed.ok) {
        result = {
          mode: 'error',
          configMode: 'custom',
          upstreamUrl: '',
          maskedUrl: '',
          label: '自定义代理配置无效',
          source: 'custom',
          error: '自定义代理地址无效，请核对协议、主机和端口。',
          isolatedFromSystemProxy: true,
          fallbackUsed: false,
        }
      } else {
        result = {
          mode: parsed.protocol === 'socks5' ? 'socks5' : parsed.protocol,
          configMode: 'custom',
          upstreamUrl: parsed.url,
          maskedUrl: parsed.maskedUrl,
          host: parsed.host,
          port: parsed.port,
          label: `自定义代理 ${parsed.maskedUrl}`,
          source: 'custom',
          isolatedFromSystemProxy: true,
          fallbackUsed: false,
        }
      }
    } else if (mode === 'clash_isolated') {
      const started = await this.sidecar.ensureStarted(this.isolatedOptions(pCfg))
      this.ensureOpen()
      if (started.ok && started.port > 0 && started.activeNode && !['DIRECT', 'REJECT'].includes(started.activeNode)) {
        const url = `http://127.0.0.1:${started.port}`
        result = {
          mode: 'http',
          configMode: 'clash_isolated',
          upstreamUrl: url,
          maskedUrl: url,
          host: '127.0.0.1',
          port: started.port,
          activeNode: started.activeNode || null,
          label: `独享节点 ${started.activeNode || `:${started.port}`}`,
          source: 'clash_isolated',
          isolatedFromSystemProxy: true,
          fallbackUsed: false,
        }
      } else {
        // Graceful degradation to live Clash shared port when isolated core is unavailable
        const mainClash = strictIsolated(pCfg) ? null : await this.#readMainClash({ bypassCache })
        if (mainClash?.available && mainClash.mixedPort > 0 && mainClash.fallbackAllowed !== false && String(mainClash.mode).toLowerCase() !== 'direct' &&
            !['DIRECT', 'REJECT'].includes(mainClash.activeNode)) {
          result = {
            ...sharedEndpoint(mainClash),
            configMode: 'clash_isolated',
            label: `降级借用 Clash :${mainClash.mixedPort}`,
            source: 'clash_shared_fallback',
            warning: isolatedIssue(started.error) + ' 当前通过共享 Clash 连接。',
            isolatedFromSystemProxy: true,
            fallbackUsed: true,
          }
        } else {
          result = {
            mode: 'error',
            configMode: 'clash_isolated',
            upstreamUrl: '',
            maskedUrl: '',
            label: '插件独享内核未就绪',
            source: 'clash_isolated',
            error: isolatedIssue(started.error),
            isolatedFromSystemProxy: true,
            fallbackUsed: false,
          }
        }
      }
    } else if (mode === 'clash_shared') {
      const mainClash = await this.#readMainClash({ bypassCache })
      if (mainClash?.available && mainClash.mixedPort > 0) {
        const directModeWarn = String(mainClash.mode || '').toLowerCase() === 'direct' || mainClash.activeNode === 'DIRECT'
          ? '后台 Clash 选择了直连，借用端口时请求可能直连。请检查 Clash 出口或改用插件独享节点。'
          : mainClash.fallbackAllowed === false ? '无法确认后台 Clash 使用了可用代理节点，请检查出口。' : ''
        result = {
          ...sharedEndpoint(mainClash),
          configMode: 'clash_shared',
          label: `借用 Clash :${mainClash.mixedPort}${mainClash.activeNode ? ` (${mainClash.activeNode})` : ''}`,
          source: 'clash',
          warning: directModeWarn,
          isolatedFromSystemProxy: true,
          fallbackUsed: false,
        }
      } else if (mainClash?.available && mainClash.tunEnabled) {
        result = {
          mode: 'direct',
          configMode: 'clash_shared',
          upstreamUrl: '',
          maskedUrl: '',
          label: `Clash TUN 直通${mainClash.activeNode ? ` (${mainClash.activeNode})` : ''}`,
          source: 'clash_tun',
          tunDirect: true,
          isolatedFromSystemProxy: false,
          fallbackUsed: false,
        }
      } else {
        result = {
          mode: 'error',
          configMode: 'clash_shared',
          upstreamUrl: '',
          maskedUrl: '',
          label: '未检测到运行中的 Clash',
          source: 'clash',
          error: mainClash?.error || '未检测到运行中的 Clash / Mihomo 端口（请先打开 Clash，或切换到「插件独享节点」）',
          isolatedFromSystemProxy: true,
          fallbackUsed: false,
        }
      }
    } else if (mode === 'inherit') {
      result = { mode, label: PROXY_MODE_LABELS.inherit }
    } else {
      throw new Error('未知的 ChatGPT 代理模式')
    }
    // A slow discovery from the previous node must not overwrite the
    // route confirmed by a switch while its resolver was still pending.
    if (read === this.routeRead && !this.closed && generation === this.gateway.generation) this.recordRoute(result)
    return result
  }

  recordRoute(result) {
    if (this.closed) return
    this.lastResolved = result
    this.lastFallbackWarning = result.fallbackUsed ? result.warning : ''
  }

  routeInfo() {
    const cfg = this.getProxyConfig()
    const route = this.lastResolved
    const gateway = this.gateway.getMetrics()
    const isolated = cfg.mode === 'clash_isolated'
    const core = isolated ? this.sidecar.getStatus?.() : null
    return {
      mode: cfg.mode,
      actual: route?.mode === 'error' ? '不可用' : route?.fallbackUsed ? PROXY_MODE_LABELS.clash_shared :
        route?.tunDirect ? '共享 Clash TUN' : route || ['inherit', 'direct'].includes(cfg.mode) ? PROXY_MODE_LABELS[cfg.mode] : '待连接',
      activeNode: route?.activeNode || null,
      fallbackUsed: !!route?.fallbackUsed,
      core: core?.running ? { version: core.version, port: core.port } : null,
      warning: route?.warning || (route?.mode === 'error' ? '当前网络配置不可用，请诊断连接。' : ''),
      lastSync: isolated ? this.lastSync : undefined,
      gateway: {
        listening: gateway.listening, active: gateway.activeTunnels, total: gateway.totalRequests,
        failed: gateway.failedRequests, lastSuccessAt: gateway.lastSuccessAt, lastErrorAt: gateway.lastErrorAt,
      },
    }
  }

  async syncNodes() {
    this.ensureOpen()
    const cfg = this.getProxyConfig()
    if (cfg.mode !== 'clash_isolated') throw new Error('请先启用独享 Mihomo。')
    const result = await this.sidecar.syncConfig({ ...this.isolatedOptions(cfg), force: true })
    if (!result.ok) {
      if (result.stopped) {
        this.gateway.resetActiveTunnels('sync-failed')
        this.recordRoute({ mode: 'error' })
        throw new Error('同步失败且未能恢复原节点，已停止独享内核，请检查本机订阅。')
      }
      if (result.restored) throw new Error('新节点不可用，已恢复原配置和节点。')
      throw new Error('同步失败。' + isolatedIssue(result.error))
    }
    this.resetMeasurements()
    this.gateway.resetActiveTunnels('sync')
    const route = await this.resolveUpstream({ bypassCache: true })
    if (route.mode === 'error' || route.source !== 'clash_isolated') throw new Error('同步后未能确认独享节点，请诊断当前连接。')
    this.lastSync = Date.now()
    return '已同步本机 Clash 配置，当前节点 ' + route.activeNode
  }

  async isolatedNodes(includeDisabled = false) {
    const cfg = this.getProxyConfig()
    if (this.closed || cfg.mode !== 'clash_isolated') return []
    const blocked = new Set(this.isolatedOptions(cfg).disabledNodes ?? [])
    const state = await this.sidecar.getClashState()
    if (this.closed) return []
    const cutoff = Date.now() - 300_000
    for (const [name, entry] of this.delays) if (entry.at <= cutoff) this.delays.delete(name)
    return state.nodes.filter(n => !n.isSpecial && (includeDisabled || !blocked.has(n.name)))
      .map(n => {
        const measurement = this.delays.get(n.name)
        return { name: n.name, type: n.type, disabled: blocked.has(n.name), active: n.name === state.activeNode,
          delay: measurement ? measurement.ms : n.delay || null, failed: Boolean(measurement && !measurement.ms) }
      })
  }

  resetMeasurements() {
    for (const probe of this.probes.values()) probe.controller.abort()
    this.probes.clear()
    this.delays.clear()
  }

  async measure(name) {
    if (this.closed || this.getProxyConfig().mode !== 'clash_isolated') return null
    const pending = this.probes.get(name)
    if (pending) return pending.job
    const endpoint = this.sidecar.getController()
    if (!endpoint) return null
    const controller = new AbortController()
    const job = this.#probe(endpoint, name, controller.signal)
    this.probes.set(name, { job, controller })
    try {
      return await job
    } finally {
      if (this.probes.get(name)?.job === job) this.probes.delete(name)
    }
  }

  async #probe(controller, name, signal) {
    const req = this.deps.mihomoRequest ?? mihomoRequest
    const endpoint = this.sidecar.nodeDelayPath?.(name) ?? '/proxies/' + encodeURIComponent(name) + '/delay'
    const path = endpoint + '?timeout=3000&url=' + encodeURIComponent('https://chatgpt.com/')
    let delay = null
    try {
      const res = await req(controller, path, { timeoutMs: 4000, signal })
      const ms = res.json?.delay
      if (res.status === 200 && Number.isFinite(ms) && ms > 0) delay = ms
    } catch { /* Unreachable */ }
    if (signal.aborted) return null
    this.delays.set(name, { at: Date.now(), ms: delay })
    return delay
  }

  async measureAll() {
    const nodes = await this.isolatedNodes()
    if (!nodes.length) throw new Error('没有可测速的独享节点。')
    let index = 0, reached = 0, fastest
    const deadline = Date.now() + 30000
    const worker = async () => {
      while (index < nodes.length && !this.closed && Date.now() < deadline) {
        const { name } = nodes[index++]
        const ms = await this.measure(name)
        if (ms == null) continue
        reached++
        if (!fastest || ms < fastest.ms) fastest = { name, ms }
      }
    }
    await Promise.all(Array.from({ length: Math.min(nodes.length, 4) }, worker))
    return '已测速 ' + index + '/' + nodes.length + '，可达 ' + reached +
      (fastest ? '，最快 ' + fastest.name + ' · ' + fastest.ms + ' ms' : '')
  }

  async failover(allowed) {
    const deadline = Date.now() + 20_000
    const commitBy = deadline - 4000
    // Limit read-only waits without cancelling probes shared with the settings panel.
    const read = async operation => {
      const left = commitBy - Date.now()
      if (left <= 0) return null
      let timer
      try {
        return await Promise.race([operation(), new Promise(resolve => {
          timer = setTimeout(() => resolve(null), left)
          timer.unref?.()
        })])
      } finally { clearTimeout(timer) }
    }
    const cfg = this.getProxyConfig()
    if (this.closed || cfg.mode !== 'clash_isolated' || cfg.isolated?.autoFailover === false || !allowed()) return false
    const options = structuredClone(this.isolatedOptions(cfg))
    const upstream = await read(() => this.resolveUpstream({ bypassCache: true }))
    if (upstream?.source !== 'clash_isolated' || upstream.mode === 'error') return false
    const priorities = new Map((options.nodePriority ?? []).map((name, i) => [name, i]))
    const rank = n => priorities.get(n.name) ?? Infinity
    const nodes = (await read(() => this.isolatedNodes()) ?? []).filter(n => !n.active && !n.disabled && n.name !== upstream.activeNode)
      .sort((a, b) => rank(a) - rank(b))
    // Four simultaneous probes, not a four-node limit. Do not contact later
    // batches once we have a reachable candidate or the caller has moved on.
    const available = () => {
      if (this.closed || !allowed()) return false
      const active = this.getProxyConfig()
      return active.mode === 'clash_isolated' && active.isolated?.autoFailover !== false &&
        isDeepStrictEqual(this.isolatedOptions(active), options)
    }
    let chosen
    for (let i = 0; i < nodes.length && !chosen; i += 4) {
      if (!available() || commitBy - Date.now() < 4000) return false
      const batch = nodes.slice(i, i + 4)
      const results = await read(() => Promise.all(batch.map(async node => ({ ...node, ms: await this.measure(node.name) }))))
      if (!results) return false
      chosen = results.filter(n => n.ms > 0).sort((a, b) => rank(a) - rank(b) || a.ms - b.ms)[0]
    }
    if (!chosen || !available() || Date.now() >= commitBy) return false
    const result = await this.sidecar.selectNode(chosen.name, { deadline: commitBy, canCommit: available })
    if (!available()) return false
    if (!result.ok || Date.now() >= commitBy) {
      // An unconfirmed write may already have changed a nested selector.
      // Never report the previous route unless it can be restored.
      if (!upstream.activeNode || Date.now() >= deadline ||
          !(await this.sidecar.selectNode(upstream.activeNode, { deadline, canCommit: available })).ok) {
        if (!available()) return false
        this.gateway.resetActiveTunnels('failover-unconfirmed')
        await this.sidecar.stop()
        this.recordRoute({ mode: 'error' })
      }
      return false
    }
    this.recordRoute({ ...upstream, activeNode: chosen.name, label: '独享节点 ' + chosen.name })
    this.gateway.resetActiveTunnels('isolated-failover')
    return true
  }

  async diagnose() {
    const upstream = await this.resolveUpstream({ bypassCache: true })
    if (upstream.mode === 'error') throw new Error('当前代理不可用，请检查代理模式和本机服务。')
    if (!upstream.upstreamUrl) return upstream.label
    const probe = this.deps.probeProxyProtocol ?? probeProxyProtocol
    const result = await probe(upstream.upstreamUrl)
    if (!result.ok) throw new Error(result.mismatch ? '代理协议与端口不匹配，请核对 HTTP 或 SOCKS5。' : '无法连接代理，请检查地址和端口。')
    return upstream.label + ' · 端口检查通过'
  }

  /** Apply updated proxy config immediately with zero-restart tunnel switch. */
  async applyConfig(nextProxyCfg = null) {
    const cfg = nextProxyCfg ?? this.getProxyConfig()
    this.invalidateCache()
    this.ensureOpen()
    if (cfg?.mode !== 'clash_isolated') {
      this.resetMeasurements()
      await this.sidecar.stop()
    }
    const resolved = await this.resolveUpstream({ bypassCache: true, config: cfg })
    this.gateway.resetActiveTunnels(`mode=${cfg?.mode || 'inherit'}`)
    return resolved
  }

  close() {
    if (this.closing) return this.closing
    this.closed = true
    this.resetMeasurements()
    this.invalidateCache()
    this.lastResolved = null
    this.lastFallbackWarning = ''
    return this.closing = Promise.all([this.gateway.close(), this.stopSidecar()]).then(() => {})
  }

  async stopSidecar() {
    const pending = [this.sidecar.syncing, this.sidecar.startingPromise, this.sidecar.rebinding]
    await this.sidecar.stop()
    await Promise.allSettled(pending)
  }
}

export function buildProxyEnv(proxyUrl = '', baseEnv = process.env, { clearOnEmpty = false, loopbackOnly = false } = {}) {
  const env = { ...baseEnv }
  if (proxyUrl) {
    for (const key of Object.keys(env)) {
      if (/^(?:https?|wss?|all)_proxy$/i.test(key) || (loopbackOnly && /^no_proxy$/i.test(key))) delete env[key]
    }
    for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'WS_PROXY', 'WSS_PROXY']) {
      env[name] = env[name.toLowerCase()] = proxyUrl
    }
    const existingNoProxy = String(env.NO_PROXY || env.no_proxy || '').trim()
    const required = ['127.0.0.1', 'localhost', '::1']
    const merged = [...new Set([...existingNoProxy.split(',').map((s) => s.trim()).filter(Boolean), ...required])]
    env.NO_PROXY = merged.join(',')
    env.no_proxy = env.NO_PROXY
  } else if (clearOnEmpty) {
    for (const key of Object.keys(env)) if (/^(?:https?|wss?|all|no)_proxy$/i.test(key)) delete env[key]
  }
  return env
}
