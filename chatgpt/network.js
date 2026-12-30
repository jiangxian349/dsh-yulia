import { saveContextWindow, saveProxy, systemProxyEnabled } from './deployment.js'
import { MAX_WINDOW, validWindow } from './context.js'
import { parseUpstreamUrl, probeProxyProtocol } from './proxy/gateway.js'
import { PROXY_MODE_LABELS, strictIsolated } from './proxy/manager.js'
import { describe } from './rpc.js'

function parse(value) {
  try {
    const parsed = parseUpstreamUrl(value)
    if (parsed.ok) return parsed
  } catch { /* do not reflect invalid or secret input */ }
  throw new Error('请填写有效的 HTTP、HTTPS 或 SOCKS5 代理地址。')
}

async function snapshot(runtime) {
  const { proxy } = runtime.config
  let custom = ''
  try { if (proxy.customUrl) custom = parse(proxy.customUrl).maskedUrl } catch { /* allow repair */ }
  const [nodes, systemProxy] = await Promise.all([runtime.proxy.isolatedNodes(true), systemProxyEnabled()])
  return {
    mode: proxy.mode, custom, nodes, systemProxy,
    nodePriority: proxy.isolated?.nodePriority ?? [],
    autoRepair: runtime.config.autoRepair !== false, firstTimeout: runtime.config.firstTimeout ?? 45000,
    autoFailover: proxy.isolated?.autoFailover !== false,
    allowSharedFallback: proxy.isolated?.allowSharedFallback !== false,
    sharedFallback: proxy.mode === 'clash_isolated' && Boolean(runtime.proxy.lastFallbackWarning),
    ...runtime.diagnostics(),
  }
}

// Accept only the priority of live, real nodes. Keep hidden entries (including
// previously disabled nodes missing from a subscription) out of browser input.
async function savePolicy(runtime, request) {
  const cfg = runtime.config
  const iso = {}
  let priorityNames
  const policy = {}
  if (request.action === 'priority') {
    const nodes = await runtime.proxy.isolatedNodes(true)
    const available = new Set(nodes.map(n => n.name))
    const { order, disabled } = request
    if (!nodes.length || !Array.isArray(order) || !Array.isArray(disabled) ||
        order.length !== available.size || new Set(order).size !== available.size ||
        disabled.length > order.length || new Set(disabled).size !== disabled.length ||
        [...order, ...disabled].some(name => !available.has(name))) {
      throw new Error('节点列表已变更，请刷新节点后再试。')
    }
    const active = nodes.find(n => n.active)?.name
    if (disabled.includes(active) || order.length === disabled.length) throw new Error('请先切换到其他节点，再停用当前节点。')
    iso.nodePriority = order
    priorityNames = available
  } else {
    if (typeof request.autoRepair === 'boolean') policy.autoRepair = request.autoRepair
    if (typeof request.autoFailover === 'boolean') iso.autoFailover = request.autoFailover
    if (request.firstTimeout !== undefined) {
      if (![0, 20000, 30000, 45000, 60000, 90000, 120000].includes(request.firstTimeout)) throw new Error('无效的首响应超时。')
      policy.firstResponseTimeoutMs = request.firstTimeout
    }
  }
  if (runtime.stopped) throw new Error('插件已卸载。')
  try {
    saveProxy(cfg.file, previous => {
      if (priorityNames) {
        const disabled = previous.isolated?.disabledNodes ?? []
        iso.disabledNodes = [...disabled.filter(n => !priorityNames.has(n)), ...request.disabled]
      }
      return Object.keys(iso).length ? { isolated: iso } : {}
    }, policy)
  } catch { throw new Error('无法保存设置，请检查配置文件权限。') }
  if (Object.keys(iso).length) cfg.proxy = { ...cfg.proxy, isolated: { ...cfg.proxy.isolated, ...iso } }
  cfg.autoRepair = policy.autoRepair ?? cfg.autoRepair
  cfg.firstTimeout = policy.firstResponseTimeoutMs ?? cfg.firstTimeout
  return '已保存'
}

function busy(runtime) {
  return runtime.locks.size || runtime.opening || (!runtime.statusRead && (runtime.checking || runtime.readingAccount || runtime.refreshing)) ||
    [...runtime.sessions.values()].some(s => s.calls.size)
}

function applyContextWindow(runtime, value) {
  const max = runtime.contextSettings().catalogMaximum ?? MAX_WINDOW
  if (value !== null && (!validWindow(value) || value > max)) {
    throw new Error('上下文窗口须为 1 到 ' + max + ' 之间的整数。')
  }
  if (runtime.locks.size || [...runtime.sessions.values()].some(s => s.calls.size)) {
    throw new Error('正在生成或等待工具回传，请在本轮结束后再修改上下文。')
  }
  try { saveContextWindow(runtime.config.file, value) }
  catch { throw new Error('无法保存上下文窗口，请检查配置文件及写入权限。') }
  runtime.config.contextWindow = value ?? undefined
  runtime.config.contextWindowMode = value === null ? undefined : 'manual'
  runtime.windows.clear()
  return '已保存，下次发送消息时更新 DSH 上下文窗口。'
}

async function diagnose(runtime, repair) {
  const actions = []
  const layers = []
  const add = (label, status, detail) => layers.push({ label, status, detail })
  if (repair) {
    if (busy(runtime)) throw new Error('请等待生成、工具或刷新结束后再修复。')
    runtime.cancelStatus()
    runtime.proxy.invalidateCache()
    runtime.proxy.gateway.resetActiveTunnels('manual-repair')
    runtime.rpc?.close()
    runtime.statusCache = null
    actions.push('已清理插件连接，重新连接 Codex')
  }
  let status, failure, elapsed
  for (let pass = 0; ; pass++) {
    try {
      const detail = await runtime.proxy.diagnose()
      const route = runtime.proxy.routeInfo()
      add('本机代理', route.warning ? 'warn' : 'ok', route.warning || detail)
    } catch (error) { add('本机代理', 'error', describe(error).message) }
    const start = Date.now()
    failure = undefined
    try { status = await runtime.status(true) } catch (error) { failure = describe(error) }
    elapsed = Date.now() - start
    // Only an explicit repair may move an idle, unreachable route. A missing
    // quota alone is never a reason to switch a working account connection.
    if (!repair || pass || !['TRANSPORT', 'TIMEOUT'].includes(failure?.code) ||
        runtime.config.proxy.mode !== 'clash_isolated' || runtime.config.proxy.isolated?.autoFailover === false ||
        runtime.stopped || busy(runtime) || runtime.sessions.size) break
    const available = () => !runtime.stopped && !busy(runtime) && !runtime.sessions.size
    runtime.switching = runtime.proxy.failover(available)
    try {
      if (!await runtime.switching.catch(() => false)) break
      actions.push('已按优先级切换独享节点，本次运行生效，保留原首选节点')
      runtime.statusCache = null
      layers.length = 0
    } finally { runtime.switching = null }
  }
  const quota = status?.windows.length
  const code = status?.quotaError || failure?.code
  add('ChatGPT 额度接口', quota ? 'ok' : code ? 'error' : 'warn',
    quota ? '已读取 ' + quota + ' 个窗口 · 查询共 ' + elapsed + ' ms' : '未获得额度数据' + (code ? ' · ' + code : ''))
  const rejected = code === 'INVALID_CREDENTIAL'
  add('ChatGPT 登录状态', rejected ? 'error' : runtime.authenticated ? 'ok' : 'warn',
    rejected ? '请运行 codex login 重新登录' : runtime.authenticated ? '已通过 Codex 登录' : '暂时无法确认登录状态')
  add('Codex 进程与模型', status ? 'ok' : 'error', status ? '运行正常 · ' + status.models.length + ' 个模型' : failure?.message)
  const failed = layers.filter(layer => layer.status !== 'ok')
  const report = {
    at: Date.now(), ok: !failed.length, loginRejected: rejected, layers, actions,
    summary: !failed.length ? '全部 4 层链路检测通过（代理、额度、登录、Codex 进程均正常）' :
      failed.map(layer => layer.label).join('、') + '需要检查，请展开诊断详情。',
  }
  runtime.report = report
  runtime.events?.note('diagnosis.complete', { ok: report.ok, code, elapsedMs: elapsed, repaired: repair && report.ok })
  runtime.log(report.ok, report.summary)
  return status
}

// Only the DSH owner's exact Fetch route can reach these controls. Never merge
// arbitrary browser input into configuration that includes executable paths.
async function change(runtime, request) {
  const prev = runtime.config.proxy
  const next = { ...prev, isolated: { ...prev.isolated } }
  const manager = runtime.proxy
  let originalNode
  if (request.action === 'save') {
    if (typeof request.mode !== 'string' || !Object.hasOwn(PROXY_MODE_LABELS, request.mode)) throw new Error('请选择网络模式。')
    next.mode = request.mode
    if (next.mode === 'custom') {
      const url = typeof request.custom === 'string' ? request.custom.trim() : ''
      next.customUrl = parse(url || prev.customUrl).url
    }
    if (typeof request.autoFailover === 'boolean') next.isolated.autoFailover = request.autoFailover
    if (typeof request.allowSharedFallback === 'boolean') next.isolated.allowSharedFallback = request.allowSharedFallback
  } else {
    const nodes = await manager.isolatedNodes()
    if (!nodes.some(n => n.name === request.node)) throw new Error('该节点不可用或已禁用。')
    originalNode = nodes.find(n => n.active)?.name
    next.isolated.node = request.node
  }

  try {
    // Allow an explicit selection to repair an invalid current GLOBAL node.
    if (request.action === 'select' && !(await manager.sidecar.selectNode(request.node)).ok) {
      throw new Error('独享节点切换失败。')
    }
    const preview = await manager.resolveUpstream({ bypassCache: true, config: next, preview: true })
    if (preview.mode === 'error') {
      if (strictIsolated(next)) {
        throw new Error('未能确认独享节点可用，无法启用严格独享，已保留原设置。')
      }
      throw new Error('所选网络模式不可用，已保留原设置。')
    }
    if (request.action === 'select' && (preview.source !== 'clash_isolated' || preview.activeNode !== request.node)) {
      throw new Error('独享代理未确认所选节点，已停止切换。')
    }
    if (runtime.stopped) throw new Error('插件已卸载。')
    const patch = request.action === 'select' ? { isolated: { node: request.node } } : { mode: next.mode, isolated: {} }
    if (request.action === 'save') {
      if (next.mode === 'custom') patch.customUrl = next.customUrl
      for (const key of ['autoFailover', 'allowSharedFallback']) {
        if (typeof request[key] === 'boolean') patch.isolated[key] = request[key]
      }
    }
    try { saveProxy(runtime.config.file, patch) } catch { throw new Error('无法保存配置，请检查配置文件及其写入权限。') }
    manager.recordRoute(preview)
  } catch (error) {
    if (prev.mode !== 'clash_isolated' && next.mode === 'clash_isolated') await manager.sidecar.stop()
    if (request.action === 'select') {
      const restored = originalNode && (await manager.sidecar.selectNode(originalNode)).ok
      if (!restored) {
        manager.gateway.resetActiveTunnels('selection-failed')
        await manager.sidecar.stop()
        manager.recordRoute({ mode: 'error' })
        throw new Error('切换失败且无法恢复原节点，已停止独享内核。')
      }
    }
    throw error
  }
  runtime.config.proxy = next
  const stalledRead = runtime.statusRead && (runtime.readingAccount || runtime.refreshing) && !runtime.sessions.size
  runtime.cancelStatus()
  runtime.statusCache = null
  manager.invalidateCache()
  if (stalledRead || strictIsolated(prev) !== strictIsolated(next) ||
      (prev.mode !== next.mode && [prev.mode, next.mode].some(m => ['inherit', 'direct'].includes(m)))) {
    // Do not queue the new login behind an unresponsive workspace lookup.
    runtime.rpc?.close()
  }
  manager.gateway.resetActiveTunnels('network-settings')
  if (next.mode !== 'clash_isolated' && prev.mode === 'clash_isolated') {
    manager.resetMeasurements()
    await manager.sidecar.stop()
  }
}

export async function networkControl(runtime, request) {
  const { action } = request
  if (action === 'read') return control(runtime, request)
  const start = Date.now()
  try {
    const result = await control(runtime, request)
    runtime.events?.note('settings.complete', { action, elapsedMs: Date.now() - start })
    return result
  } catch (error) {
    runtime.events?.note('settings.error', { action, elapsedMs: Date.now() - start, code: describe(error).code })
    throw error
  }
}

async function control(runtime, request) {
  const { action } = request
  let notice = ''
  let status
  if (runtime.stopped) throw new Error('插件已卸载。')
  if (action !== 'read' && (runtime.switching || runtime.probing)) throw new Error('正在处理网络设置，请稍后再试。')
  if (action === 'context') {
    notice = applyContextWindow(runtime, request.contextWindow)
  } else if (['policy', 'priority'].includes(action)) {
    runtime.probing = true
    try { notice = await savePolicy(runtime, request) } finally { runtime.probing = false }
  } else if (action === 'save' || action === 'select' || action === 'sync') {
    if (busy(runtime)) {
      throw new Error('正在生成、等待工具或刷新连接，请在任务结束后切换。')
    }
    runtime.switching = action === 'sync' ? runtime.proxy.syncNodes() : change(runtime, request)
    try {
      notice = await runtime.switching || '已保存并应用'
      if (action === 'sync') runtime.cancelStatus()
    } finally {
      runtime.switching = null
      runtime.statusCache = null
    }
    runtime.report = undefined
    runtime.log(true, action === 'select' ? '已切换独享节点' : action === 'sync' ? '已同步本机节点' : '已应用网络设置')
  } else if (['measure', 'measureAll', 'diagnose', 'repair', 'testCustom'].includes(action)) {
    runtime.probing = true
    try {
      if (action === 'measureAll') notice = await runtime.proxy.measureAll()
      if (action === 'measure') {
        if (!(await runtime.proxy.isolatedNodes()).some(n => n.name === request.node)) throw new Error('请选择可用的独享节点。')
        const ms = await runtime.proxy.measure(request.node)
        notice = ms ? request.node + ' · ' + ms + ' ms' : '测速超时或节点不可达'
      }
      if (action === 'testCustom') {
        const target = parse(request.custom || runtime.config.proxy.customUrl)
        const result = await probeProxyProtocol(target.url)
        if (!result.ok) throw new Error('代理检查失败，请检查协议和端口。')
        notice = target.protocol.toUpperCase() + ' 代理端口可达，未改变当前线路。'
      }
      if (action === 'diagnose' || action === 'repair') status = await diagnose(runtime, action === 'repair')
    } finally { runtime.probing = false }
  } else if (action === 'read') {
    // On a cold start the first read can race startup. Wait for the local
    // sidecar only, without waiting for an external quota lookup.
    await runtime.proxy.sidecar.startingPromise
  } else {
    throw new Error('无效的设置操作。')
  }
  return { ok: true, notice, status, ...await snapshot(runtime) }
}
