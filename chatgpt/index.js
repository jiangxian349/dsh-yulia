import { settings, launchSpec, saveModelVisibility } from './deployment.js'
import { ModelVisibility } from '../shared/model-visibility.js'
import { ProxyManager } from './proxy/manager.js'
import { AppServer, cancellable, describe, failure } from './rpc.js'
import { engine } from '../shared/native.js'
import { BridgeLog, logRoute } from './diagnostics.js'
import { completedOperations, extractSessionSystemPrompt, imageTarget, isInjectedUserMessage, matchesHistory, operationKey, sessionSignature, toolCatalog, trailingBatch } from './history.js'
import { MAX_WINDOW, checkBudget, compactionHint, contextLimits, estimateText, historyWindow, hostEstimate, modelWindows, usableWindow, validWindow } from './context.js'
import { Conversation } from './conversation.js'

export const inject = ['llm', 'connection']
export const PROVIDER = 'chatgpt-yulia'
const NAME = 'ChatGPT (Yulia)'
const MODEL_TTL = 300_000
const STATUS_ACCOUNT_MS = 6_000
const STATUS_MODELS_MS = 7_000
const STATUS_QUOTA_MS = 5_000

function modelInfo(model) {
  const inputModalities = ['text']
  if (model.inputModalities?.includes('image')) inputModalities.push('image')
  return {
    provider: PROVIDER, id: model.model || model.id, name: model.displayName || model.model || model.id,
    description: model.description || NAME, inputModalities,
  }
}

// Allow only known plan identifiers through the settings API. Both account/read
// and account/rateLimits/read can supply this field, depending on the CLI.
function planType(value) {
  if (typeof value !== 'string') return undefined
  const key = value.toLowerCase().replace(/[-_]/g, '')
  return ['free', 'go', 'plus', 'pro', 'prolite', 'team', 'business', 'enterprise', 'edu'].includes(key) ? key : undefined
}

function quotaWindows(snapshot) {
  // A weekly allowance can be the only primary window. Its position does
  // not imply a five-hour limit, and a missing secondary is not 0% remaining.
  return [snapshot?.primary, snapshot?.secondary].filter(w => Number.isFinite(w?.usedPercent)).map(w => ({
    remaining: Math.max(0, Math.min(100, 100 - w.usedPercent)),
    minutes: Number.isSafeInteger(w.windowDurationMins) && w.windowDurationMins > 0 ? w.windowDurationMins : undefined,
    resetsAt: Number.isFinite(w.resetsAt) && w.resetsAt > 0 && w.resetsAt <= 8.64e12 ? w.resetsAt : undefined,
  }))
}

// Only retry the read-only quota lookup. An unavailable window is unknown,
// never an inferred zero balance. No account IDs or tokens reach the client.
async function readSubscription(rpc, signal) {
  const started = Date.now()
  for (let n = 0; n < 2; n++) {
    try {
      const remaining = STATUS_QUOTA_MS - (Date.now() - started)
      if (remaining <= 0) throw failure('TIMEOUT', '读取订阅额度超时。')
      const result = await rpc.request('account/rateLimits/read', {}, remaining)
      const matching = r => !r?.limitId || r.limitId === 'codex' ? r : undefined
      const codex = matching(result.rateLimitsByLimitId?.codex)
      const legacy = matching(result.rateLimits)
      const buckets = quotaWindows(codex)
      return {
        planType: planType(codex?.planType) ?? planType(legacy?.planType),
        windows: buckets.length ? buckets : quotaWindows(legacy),
      }
    } catch (error) {
      if (signal?.aborted || n || rpc.closed || !['TIMEOUT', 'TRANSPORT'].includes(describe(error).code)) throw error
    }
  }
}

export async function readQuota(rpc) {
  return (await readSubscription(rpc)).windows
}

export class Runtime {
  sessions = new Map()
  threads = new Map()
  locks = new Set()
  creating = 0
  preparing = 0
  waiting = new Set()
  accountEpoch = 0
  identity = new AbortController()
  workspace = new AbortController()
  history = []
  events = new BridgeLog()
  stats = { completed: 0, failed: 0, cancelled: 0, recoveries: 0, toolSteps: 0, tokens: 0 }
  windows = new Map()
  windowHints = new Map()
  expires = 0

  constructor(ctx, config = settings(), launch = launchSpec) {
    this.ctx = ctx
    this.config = config
    this.launch = launch
    this.visibility = new ModelVisibility({
      initial: config.visibleModels,
      catalog: () => new Map([[PROVIDER, [...(this.catalog?.keys() ?? [])]]]),
      read: () => settings({ DSH_GPT_LOCAL_FILE: this.config.file }).visibleModels,
      commit: update => saveModelVisibility(this.config.file, update),
      notify: () => this.notifyCatalog(),
      stopped: () => this.stopped,
    })
    this.proxy = new ProxyManager({
      getProxyConfig: () => this.config.proxy,
      getDoctorConfig: () => ({ clash: this.config.proxy.clash || {} }),
    })
    this.sweep = setInterval(() => {
      for (const [key, session] of this.sessions) {
        const ttl = session.calls.size ? 3_600_000 : 300_000
        if (!this.locks.has(key) && Date.now() - session.lastUsed > ttl) this.drop(key)
      }
      this.admitWaiting()
    }, 60_000)
    this.sweep.unref()
  }

  drop(key, error) {
    const session = this.sessions.get(key)
    if (!session) return
    this.sessions.delete(key)
    if (this.threads.get(session.threadId) === session) this.threads.delete(session.threadId)
    session.close(error)
  }

  invalidateAccount(error) {
    this.accountEpoch++
    const old = this.identity
    this.identity = new AbortController()
    this.locks = new Set()
    old.abort(error)
    this.events = new BridgeLog()
    this.events.note('account.changed', { code: error?.code })
    this.cancelStatus()
    for (const waiter of this.waiting) waiter.finish(error)
    for (const key of this.sessions.keys()) this.drop(key, error)
    this.clearAccountData()
    for (const key of Object.keys(this.stats)) this.stats[key] = 0
  }

  clearAccountData() {
    this.authenticated = false
    this.menuInvalidated ||= !!this.catalog
    this.catalog = this.catalogSignature = this.quotaUpdate = undefined
    this.expires = 0
    this.statusCache = null
    this.lastUsage = undefined
    this.lastContext = undefined
    this.lastModel = undefined
    this.lastFailure = undefined
    this.lastRecovery = undefined
    this.history = []
    this.report = undefined
    this.windows.clear()
    this.windowHints.clear()
  }

  // Codex can reject a credential without emitting account/updated. Never
  // let a late rejection evict a new login or a request on a different route.
  checkCredentials(error, epoch) {
    if (epoch !== this.accountEpoch || this.stopped || describe(error).code !== 'INVALID_CREDENTIAL') return
    const reason = failure('INVALID_CREDENTIAL', 'ChatGPT 登录已失效，请运行 codex login 重新登录后刷新。')
    this.invalidateAccount(reason)
    throw reason
  }

  event(event, size) {
    const { method, params } = event
    if (method === 'account/updated') {
      if (params?.reason === 'workspaceRoutingReady') {
        // Discovery can finish halfway through model pagination. Restart the
        // read, including page one, without closing live threads or tools.
        this.workspace.abort()
        this.workspace = new AbortController()
        this.expires = 0
        this.statusCache = null
        this.menuInvalidated ||= !!this.catalog
        this.catalog = this.catalogSignature = this.quotaUpdate = undefined
        this.windows.clear()
        this.windowHints.clear()
      } else this.invalidateAccount(failure('INVALID_CREDENTIAL', 'Codex 登录状态已更改，请刷新模型和额度后重试。'))
    }
    if (method === 'account/rateLimits/updated') {
      const limits = params?.rateLimits
      if (!limits?.limitId || limits.limitId === 'codex') {
        this.quotaUpdate = { windows: quotaWindows(limits), planType: planType(limits?.planType) }
        this.statusCache = null
      }
    }
    const session = this.threads.get(params?.threadId)
    if (!session) return
    const handled = session.receive(event, size)
    // While DSH runs a tool there need not be a consumer to observe the
    // closure. Process a matching terminal rejection before the next stream.
    if (session.closed && this.sessions.get(session.key) === session) {
      if (describe(session.closed).code === 'INVALID_CREDENTIAL') this.invalidateAccount(session.closed)
      else if (!this.locks.has(session.key)) {
        this.drop(session.key, session.closed)
        this.admitWaiting()
      }
    }
    return handled
  }

  async open() {
    const events = this.events
    events.note('codex.start')
    const spec = await this.launch(this.config, this.proxy)
    if (this.stopped) {
      spec.cleanup?.()
      throw failure('ABORTED', '插件已卸载')
    }
    this.modelCache = spec.modelCache
    const rpc = this.rpc = new AppServer(spec, (event, size) => this.rpc === rpc && this.event(event, size), (error, eof, pending) => {
      events.note('codex.closed', { eof, pending, code: error?.code })
      if (this.rpc === rpc) {
        this.authenticated = false
        this.expires = 0
        this.statusCache = null
        for (const waiter of this.waiting) waiter.finish(error)
      }
      for (const [key, session] of this.sessions) {
        if (session.rpc !== rpc) continue
        if (eof && !this.stopped && session.drainOnEof(error, () => {
          if (this.sessions.get(key) === session) this.drop(key, error)
        })) {
          // Keep the reader revocable by logout and shutdown. The next
          // child can immediately reuse its own instance of this thread ID.
          if (this.threads.get(session.threadId) === session) this.threads.delete(session.threadId)
        } else this.drop(key, error)
      }
    })
    try {
      await rpc.initialize()
      events.note('codex.ready')
      return rpc
    } catch (error) {
      rpc.close(error)
      throw error
    }
  }

  async connect() {
    if (this.switching) await this.switching.catch(() => {})
    if (this.stopped) throw failure('ABORTED', '插件已卸载')
    if (this.opening) return this.opening
    if (this.rpc && !this.rpc.closed) return this.rpc
    const events = this.events
    this.opening = this.open().catch(error => {
      events.note('codex.startFailed', { code: describe(error).code })
      throw error
    }).finally(() => { this.opening = null })
    return this.opening
  }

  assertAccount(epoch, rpc) {
    if (this.stopped) throw failure('ABORTED', '插件已卸载')
    if (epoch !== this.accountEpoch) throw failure('INVALID_CREDENTIAL', '登录状态已更改，请刷新后重试。')
    // A child can exit after its final reply but before the awaiting handler
    // resumes. Its last snapshot cannot authorize the next child process.
    if (rpc?.closed) throw failure('TRANSPORT', 'Codex 连接已断开，请刷新后重试。')
  }

  // Old operations may settle after a new login. Only their own references
  // can be released, never those of the replacement account.
  shared(key, start) {
    if (this[key]) return this[key]
    const task = start().finally(() => { if (this[key] === task) this[key] = null })
    this[key] = task
    return task
  }

  async account(rpc, force = false, signal) {
    const epoch = this.accountEpoch
    this.assertAccount(epoch, rpc)
    if (this.authenticated && !force && !this.readingAccount) return
    signal?.throwIfAborted()
    let query = this.readingAccount
    if (!query || query.rpc !== rpc) {
      query = { rpc, force, controller: new AbortController(), consumers: 0 }
      this.readingAccount = query
      query.task = this.readAccount(rpc, force, epoch, query.controller.signal).finally(() => {
        if (this.readingAccount === query) this.readingAccount = null
      })
    }
    // Only the last departing consumer may abandon a shared login. Settings
    // never inherit the longer generation deadline when joining a live read.
    query.consumers++
    const timeout = force && !query.force ? AbortSignal.timeout(STATUS_ACCOUNT_MS) : null
    const scope = timeout ? (signal ? AbortSignal.any([signal, timeout]) : timeout) : signal
    try {
      return await cancellable(query.task, scope)
    } catch (error) {
      this.assertAccount(epoch)
      if (timeout?.aborted && !signal?.aborted) throw failure('TIMEOUT', '等待 Codex account/read 超时')
      throw error
    } finally {
      if (--query.consumers === 0 && this.readingAccount === query) {
        this.readingAccount = null
        query.controller.abort()
      }
    }
  }

  async readAccount(rpc, force, epoch, signal) {
    try {
      const read = () => cancellable(rpc.request('account/read', { refreshToken: false },
        force ? STATUS_ACCOUNT_MS : undefined, undefined, signal), signal)
      const { account } = await read().catch(error => {
        this.assertAccount(epoch)
        // Codex may still be discovering the workspace on its first read.
        // Only the settings lookup retries here. Generation has its own policy.
        if (!force || this.config.proxy.mode === 'clash_isolated' || signal?.aborted || this.stopped || rpc.closed || describe(error).code !== 'TIMEOUT' ||
            !/workspace routing discovery timed out/i.test(error.message)) throw error
        return read()
      })
      this.assertAccount(epoch, rpc)
      if (signal?.aborted) throw failure('ABORTED', '线路已更新，请重新刷新。')
      if (account?.type !== 'chatgpt') {
        throw failure('INVALID_CREDENTIAL', '请在 Codex 中使用 ChatGPT 帐号登录（codex login），然后刷新。此插件不使用 API Key。')
      }
      if (!this.authenticated && this.report?.loginRejected) this.report = undefined
      this.authenticated = true
      this.events.note('login.ready')
      return planType(account.planType)
    } catch (error) {
      if (!signal.aborted && !rpc.closed) this.checkCredentials(error, epoch)
      throw error
    }
  }

  async models(force = false) {
    if (this.stopped) throw failure('ABORTED', '插件已卸载')
    if (!force && this.expires > Date.now()) return this.catalog
    return this.shared('refreshing', async () => {
      const epoch = this.accountEpoch
      const read = this.modelRead = new AbortController()
      try {
        const rpc = await this.connect()
        this.assertAccount(epoch)
        const deadline = Date.now() + STATUS_MODELS_MS
        for (;;) {
          read.signal.throwIfAborted()
          const signal = AbortSignal.any([read.signal, this.workspace.signal])
          try {
            const models = await this.fetchModels(rpc, epoch, signal, deadline)
            signal.throwIfAborted()
            this.assertAccount(epoch, rpc)
            return models
          } catch (error) {
            this.assertAccount(epoch)
            if (read.signal.aborted) throw error
            if (signal.aborted) continue
            if (!rpc.closed) this.checkCredentials(error, epoch)
            throw error
          }
        }
      } finally { if (this.modelRead === read) this.modelRead = null }
    })
  }

  notifyCatalog() {
    try { this.ctx.emit?.('llm/models-updated', PROVIDER) } catch { /* host may be unloading */ }
  }

  async fetchModels(rpc, epoch, signal, deadline) {
    const catalog = new Map()
    const seen = new Set()
    let cursor
    do {
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw failure('TIMEOUT', '读取模型列表超时。')
      const page = await cancellable(rpc.request('model/list', { modelProvider: 'openai', includeHidden: false, cursor }, remaining), signal)
      this.assertAccount(epoch, rpc)
      signal.throwIfAborted()
      for (const model of page.data) {
        if (!model.hidden && (model.model || model.id)) catalog.set(model.model || model.id, model)
      }
      cursor = page.nextCursor
      if (cursor && seen.has(cursor)) throw new Error('Codex 返回了重复的模型分页标记')
      seen.add(cursor)
    } while (cursor)
    if (!catalog.size) throw new Error('Codex 未返回可用模型，请检查 ChatGPT 登录状态。')
    const hints = await modelWindows(this.modelCache, catalog)
    this.assertAccount(epoch, rpc)
    signal.throwIfAborted()
    // Compare what the picker can actually display, including order, input
    // types and reasoning. The catalog itself is cleared on workspace changes.
    const signature = JSON.stringify([...catalog].map(([id, model]) => [
      modelInfo(model), model.isDefault, model.supportedReasoningEfforts, model.defaultReasoningEffort, hints.get(id),
    ]))
    const notify = this.menuInvalidated || (this.catalogSignature != null && this.catalogSignature !== signature)
    this.catalogSignature = signature
    this.menuInvalidated = false
    for (const id of this.windows.keys()) {
      const before = this.windowHints.get(id), after = hints.get(id)
      const oldOverride = contextLimits(this.config, undefined, undefined, before).override
      const newOverride = contextLimits(this.config, undefined, undefined, after).override
      if (!catalog.has(id) || oldOverride !== newOverride || (!newOverride && before?.effective !== after?.effective)) {
        this.windows.delete(id)
      }
    }
    this.windowHints = hints
    this.catalog = catalog
    this.events.note('models.loaded', { count: catalog.size })
    this.expires = Date.now() + MODEL_TTL
    if (notify) this.notifyCatalog()
    return catalog
  }

  windowSnapshot(model) {
    const { contextWindow, contextWindowMode } = this.config
    const hint = this.windowHints.get(model)
    const measured = usableWindow(this.windows.get(model), hint)
    return { model, contextWindow, contextWindowMode, hint, measured, epoch: this.accountEpoch }
  }

  limits(model, maxTokens, messages, window = this.windowSnapshot(model)) {
    const { hint, measured } = window
    const limits = contextLimits(window, measured, maxTokens, hint)
    if (measured || !messages) return limits
    const previous = historyWindow(messages, PROVIDER, model, limits.override)
    return previous ? contextLimits(window, previous, maxTokens, hint) : limits
  }

  modelContext(model) {
    const window = this.windowSnapshot(model)
    const { hint, measured } = window
    const { advertised, input } = contextLimits(window, measured, undefined, hint)
    return {
      model, advertised, input, measured, maximum: hint?.maximum,
      compaction: compactionHint(this.ctx.get?.('compaction')?.config, PROVIDER, model),
      source: measured ? 'reported' : hint ? 'catalog' : 'estimate',
    }
  }

  contextSettings() {
    const { contextWindow, contextWindowMode } = this.config
    const ids = [...(this.catalog?.keys() ?? [])]
    const primary = ids.find(id => this.catalog.get(id).isDefault) ?? ids[0]
    const model = ids.includes(this.lastModel) ? this.lastModel : primary ?? this.lastContext?.model
    // Open sessions can select different models. Only send public IDs and
    // numeric capacities, never the raw model cache or account metadata.
    const byModel = Object.fromEntries(ids.map(id => [id, this.modelContext(id)]))
    const maxima = ids.map(id => byModel[id].maximum).filter(validWindow)
    return {
      mode: contextWindowMode || (contextWindow ? 'ceiling' : 'auto'), contextWindow: contextWindow ?? null,
      ...(ids.includes(model) ? byModel[model] : this.modelContext(model)), byModel,
      catalogMaximum: maxima.length ? Math.max(...maxima) : undefined,
    }
  }

  diagnostics() {
    const sessions = [...this.sessions.values()]
    return {
      route: this.proxy.routeInfo(), sampledAt: Date.now(), accountEpoch: this.accountEpoch, contextSettings: this.contextSettings(),
      runtime: {
        engine,
        connected: Boolean(this.rpc && !this.rpc.closed && !this.opening),
        checking: this.switching ? 'switch' : this.opening ? 'start' : this.readingAccount ? 'account' :
          this.refreshing ? 'models' : this.statusRead ? 'quota' : undefined,
        threads: sessions.length, creating: this.creating, maxThreads: this.maxThreads,
        waiting: this.waiting.size, active: this.locks.size - this.waiting.size,
        pendingTools: sessions.reduce((sum, s) => sum + s.calls.size, 0),
        stats: { ...this.stats }, lastFailure: this.lastFailure, context: this.lastContext,
      },
      lastRecovery: this.lastRecovery, lastUsage: this.lastUsage, report: this.report, history: this.history.slice(),
    }
  }

  log(ok, summary) {
    this.history.unshift({ at: Date.now(), ok, summary })
    this.history.length = Math.min(this.history.length, 30)
  }

  async status(force) {
    if (this.stopped) throw failure('ABORTED', '插件已卸载')
    if (this.switching) await this.switching.catch(() => {})
    if (!force && !this.checking && this.authenticated && this.statusCache?.expires > Date.now()) {
      return this.withDiagnostics(this.statusCache.data)
    }
    return this.shared('checking', async () => {
      const events = this.events, start = Date.now()
      events.note('status.read')
      try {
        const result = await this.checkWithRecovery(force)
        events.note('status.ready', { elapsedMs: Date.now() - start, count: result.windows?.length, code: result.quotaError })
        return result
      } catch (error) {
        this.events.note('status.error', { elapsedMs: Date.now() - start, code: describe(error).code })
        throw error
      }
    })
  }

  // Called only when access changed, the runtime stopped or the network
  // controller has verified that no generation or tool call is pending.
  cancelStatus() {
    this.readingAccount?.controller.abort()
    this.statusRead?.abort()
    this.modelRead?.abort()
    this.statusRead = this.modelRead = null
    this.checking = this.readingAccount = this.refreshing = null
  }

  async checkWithRecovery(force) {
    const epoch = this.accountEpoch
    try {
      return await this.check(force)
    } catch (error) {
      const { code } = describe(error)
      const cfg = this.config.proxy
      // Cold login can get stuck discovering the workspace even when the
      // local app-server and the proxy's TCP listener are both healthy.
      // A live conversation, quota alone or an explicit diagnosis never
      // grants this background read permission to change a route.
      const idle = () => !this.stopped && !this.authenticated && !this.probing &&
        !this.locks.size && !this.sessions.size && !this.opening &&
        !this.readingAccount && epoch === this.accountEpoch
      if (!['TIMEOUT', 'TRANSPORT'].includes(code) || this.switching || !idle() ||
          cfg.mode !== 'clash_isolated' || this.config.autoRepair === false ||
          cfg.isolated?.autoFailover === false || error.code === 'ENOENT') throw error
      // DSH can ask for the catalog as the settings page opens. Its own
      // deadline is slightly longer than login's. Let that request settle
      // and recheck the session and settings before changing the route.
      if (this.refreshing) await this.refreshing.catch(() => {})
      const available = () => idle() && !this.refreshing && cfg === this.config.proxy && this.config.autoRepair !== false
      if (this.switching || !available()) throw error
      this.switching = this.proxy.failover(available)
      try {
        if (!await this.switching.catch(() => false)) throw error
        this.assertAccount(epoch)
        // The old process can still have a queued discovery on the bad
        // route. A new request must not wait behind it after failover.
        this.rpc?.close(failure('ABORTED', '正在重新连接备用节点。'))
        this.statusCache = null
        this.events.note('network.failover', { switched: true, code })
        this.log(false, '账号连接超时或中断，已切换至 ' + this.proxy.routeInfo().activeNode)
      } finally { this.switching = null }
      this.assertAccount(epoch)
      const result = await this.check(true)
      this.log(true, '备用节点已连接，保留原首选节点')
      return { ...result, history: this.history.slice() }
    }
  }

  async check(force) {
    const rpc = await this.connect()
    const epoch = this.accountEpoch
    // A slow account or quota read on a broken node must not trap the user
    // on that route. Generations and pending tools still block a switch.
    const read = this.statusRead = new AbortController()
    try {
      return await this.readStatus(rpc, force, epoch, read.signal)
    } catch (error) {
      if (error.code === 'INVALID_CREDENTIAL') throw error
      this.assertAccount(epoch)
      if (read.signal.aborted) throw failure('ABORTED', '线路已更新，请重新刷新。')
      if (describe(error).code === 'TIMEOUT' && /workspace routing discovery timed out|account\/read/i.test(error.message)) {
        throw failure('TIMEOUT', 'Codex 连接工作区超时，请展开「代理与节点优先级」切换节点后重试。')
      }
      throw error
    } finally {
      read.abort()
      if (this.statusRead === read) this.statusRead = null
    }
  }

  async readStatus(rpc, force, epoch, signal) {
    const initialCatalog = this.catalog
    const accountPlan = await this.account(rpc, true, signal)
    this.assertAccount(epoch, rpc)
    if (signal.aborted) throw failure('ABORTED', '线路已更新，请重新刷新。')
    // Once login is confirmed, model discovery and quota are independent.
    // A missing quota cannot hold up the model list for two sequential RPCs.
    let quota
    for (let pass = 0; ; pass++) {
      const revision = this.quotaUpdate
      const workspace = this.workspace.signal
      const scope = AbortSignal.any([signal, workspace])
      // A catalog failure cancels the settings wait, not a definitive login
      // rejection already on its way from the same account and connection.
      const subscription = cancellable(readSubscription(rpc, scope).catch(error => {
        if (rpc === this.rpc && !rpc.closed && !workspace.aborted) this.checkCredentials(error, epoch)
        return { quotaError: describe(error).code, windows: [] }
      }), scope).catch(error => {
        if (workspace.aborted && !signal.aborted) return undefined
        throw error
      })
      const refresh = pass === 0 && force && this.catalog === initialCatalog
      const [, result] = await Promise.all([this.models(refresh), subscription])
      this.assertAccount(epoch)
      if (signal.aborted) throw failure('ABORTED', '线路已更新，请重新刷新。')
      if (scope.aborted) {
        if (pass) throw failure('ABORTED', '工作区已更新，请重新刷新。')
        continue
      }
      quota = result
      if (revision !== this.quotaUpdate) {
        if (this.quotaUpdate?.windows.length) {
          quota = { ...this.quotaUpdate, planType: this.quotaUpdate.planType ?? result.planType }
        } else if (!pass) continue
        else quota = { windows: [], quotaError: 'ABORTED' }
      }
      break
    }
    const data = {
      ok: true, planType: quota.planType ?? accountPlan,
      warning: quota.quotaError ? '暂时无法获取订阅额度。' : '',
      ...(quota.quotaError ? { quotaError: quota.quotaError } : {}),
      windows: quota.windows,
    }
    this.assertAccount(epoch, rpc)
    if (quota.quotaError !== 'ABORTED') this.statusCache = { data, expires: Date.now() + (data.windows.length ? 60_000 : 5_000) }
    return this.withDiagnostics(data)
  }

  withDiagnostics(data) {
    // The catalog may have changed independently during a quota request.
    const current = this.diagnostics()
    const modelDetails = [...(this.catalog?.values() ?? [])].map(m => ({
      id: m.model || m.id, name: modelInfo(m).name,
      efforts: (m.supportedReasoningEfforts || []).map(e => e.reasoningEffort),
      defaultEffort: m.defaultReasoningEffort,
    }))
    return { ...data, ...current, modelDetails, models: modelDetails.map(m => m.name), modelVisibility: this.visibility.snapshot(), network: current.route.actual,
      warning: [current.route.warning, data.warning].filter(Boolean).join(' ') }
  }

  get maxThreads() { return this.config.maxThreads ?? 12 }

  tryReserve() {
    // Only count admitted threads. The per-session locks also include requests
    // that are still authenticating and haven't asked for a slot yet.
    if (this.sessions.size + this.creating >= this.maxThreads) {
      let candidate, oldest = Infinity
      for (const [key, session] of this.sessions) {
        if (session.lastUsed >= oldest || this.locks.has(key) || session.calls.size) continue
        oldest = session.lastUsed
        candidate = key
      }
      if (candidate === undefined) return false
      this.drop(candidate)
    }
    this.creating++
    return true
  }

  admitWaiting() {
    if (this.stopped) return
    for (const waiter of this.waiting) {
      if (!this.tryReserve()) break
      waiter.finish()
    }
  }

  reserveThread(signal) {
    signal?.throwIfAborted()
    if (this.stopped) throw failure('ABORTED', '插件已卸载')
    // Rebuilding a session may just have released a slot. Serve the oldest
    // waiter before queuing this request, even if the queue was full.
    if (this.waiting.size) this.admitWaiting()
    if (!this.waiting.size && this.tryReserve()) return
    const delay = this.config.queueTimeoutMs
    if (!delay || this.waiting.size >= 4 * this.maxThreads) {
      throw failure('INVALID_REQUEST', 'ChatGPT 并发会话已满，请等待其他任务结束。')
    }
    return new Promise((resolve, reject) => {
      const abort = () => waiter.finish(failure('ABORTED', '排队已取消'))
      const waiter = { finish: error => {
        if (!this.waiting.delete(waiter)) return
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        if (error) reject(error)
        else resolve()
      } }
      const timer = setTimeout(() => waiter.finish(failure('INVALID_REQUEST', '等待 ChatGPT 会话名额排队超时，请稍后重试。')), delay)
      signal?.addEventListener('abort', abort, { once: true })
      this.waiting.add(waiter)
    })
  }

  // An exact tool continuation belongs to its already open thread. A rebuild
  // or a queued request must use the latest hard limit, while keeping the
  // user's settings from prepareCall. Derive all wire/host fields together.
  configureWindow(request, options, retained) {
    const { model, reasoningEffort, maxTokens } = options
    let window = retained ?? request.prepared
    const latest = this.windowHints.get(model)
    if (!retained && latest?.maximum < (window.hint?.maximum ?? Infinity)) {
      window = { ...window, hint: latest, measured: usableWindow(window.measured, latest) }
    }
    const { input, advertised, override } = this.limits(model, maxTokens, request.messages, window)
    if (!request.signature || request.override !== override) {
      request.signature = sessionSignature([model, request.system, request.tools, reasoningEffort, override])
    }
    Object.assign(request, { window, budget: input, advertised, override })
  }

  async create(key, rpc, model, signal, request) {
    const { signature, system, tools, budget, override, window, hostTokens } = request
    if (hostTokens !== undefined) checkBudget([], budget, 0, hostTokens)
    const { specs, names } = toolCatalog(tools)
    const overhead = estimateText(system) + estimateText(JSON.stringify(specs)) + 128
    if (hostTokens === undefined && overhead >= budget) throw failure('CONTEXT_WINDOW_EXCEEDED', '系统指令和工具定义超出可用上下文，已停止发送。')
    // On cancellation or timeout a thread can still be created. Let replies
    // from the same stdout batch register their owners before cleaning up.
    const releaseLate = result => {
      const id = result?.thread?.id
      if (typeof id === 'string' && id) setImmediate(() => {
        if (!rpc.closed && !this.threads.has(id)) rpc.unsubscribe(id)
      })
    }
    const opening = rpc.request('thread/start', {
      model, modelProvider: 'openai', ephemeral: true, environments: [],
      // A personal Codex auto-compaction trigger can replace DSH history
      // even on an isolated thread. Move that trigger out of DSH's usable
      // range. This does not raise the actual model window or its hard cap.
      config: {
        model_auto_compact_token_limit: MAX_WINDOW,
        ...(override ? { model_context_window: override } : {}),
      },
      // Both fields must be explicit in isolated mode. A blank DSH prompt
      // must stay blank, even when Codex has personal instructions on disk.
      isolatedDynamicTools: true, dynamicTools: specs, baseInstructions: '',
      developerInstructions: system,
    }, undefined, releaseLate)
    const result = await cancellable(opening, signal).catch(error => {
      if (signal?.aborted) void opening.then(releaseLate, () => {})
      throw error
    })
    if (signal?.aborted) {
      releaseLate(result)
      signal.throwIfAborted()
    }
    const threadId = result?.thread?.id
    if (typeof threadId !== 'string' || !threadId || this.threads.has(threadId)) {
      throw failure('INVALID_RESPONSE', 'Codex 返回了无效或重复的线程 ID。')
    }
    if (result.instructionSources != null &&
        (!Array.isArray(result.instructionSources) || result.instructionSources.length)) {
      rpc.unsubscribe(threadId)
      throw failure('INVALID_REQUEST', 'Codex 仍加载了额外的指令文件，已停止发送 DSH 对话。请检查 Codex 版本和指令配置。')
    }
    if (result.isolatedDynamicTools !== true || result.modelProvider !== 'openai' || result.model !== model) {
      rpc.unsubscribe(threadId)
      throw failure('INVALID_REQUEST', 'Codex 未确认工具隔离或所选模型，请更新 Codex 并刷新模型列表。')
    }
    const session = new Conversation(rpc, threadId, signature, names, this.config.timeout, n => {
      if (!validWindow(n)) return
      session.windowConfig.measured = n
      // A prepared handle can outlive a settings edit. Keep its measurement
      // on the original thread without shrinking a newly selected window.
      const hint = this.windowHints.get(model)
      if (!rpc.closed && this.rpc === rpc && override === this.limits(model).override &&
          (override || hint?.effective === window.hint?.effective) && usableWindow(n, hint)) this.windows.set(model, n)
    })
    session.key = key
    session.windowConfig = { ...window }
    session.occupied = overhead
    // Claim both keys without yielding between the duplicate check and
    // registration, even if two thread/start replies arrived together.
    this.sessions.set(key, session)
    this.threads.set(threadId, session)
    return session
  }

  async *attempt(key, options, request, state) {
    const { signal, model, purpose = 'main', reasoningEffort } = options
    const rpc = await cancellable(this.connect(), signal)
    const { epoch } = state
    this.assertAccount(epoch, rpc)
    await this.account(rpc, false, signal)
    signal?.throwIfAborted()
    this.assertAccount(epoch, rpc)
    const { messages } = request
    let session = this.sessions.get(key)
    if (session) this.configureWindow(request, options, session.calls.size && session.windowConfig?.model === model
      ? session.windowConfig : undefined)
    const extension = session?.extension(messages, request.signature, PROVIDER)
    let replayed
    if (!extension) {
      this.drop(key)
      await this.reserveThread(signal)
      try {
        if (this.stopped || signal?.aborted) throw failure('ABORTED', '请求已取消')
        this.assertAccount(epoch, rpc)
        this.configureWindow(request, options)
        session = await this.create(key, rpc, model, signal, request)
      } finally {
        this.creating--
      }
      this.assertAccount(epoch, rpc)
      if (this.stopped || signal?.aborted) throw failure('ABORTED', '会话已结束')
      if (session.closed) throw session.closed
      // Even a recovery with only failed results needs a ledger. Record
      // the first successful retry so another call ID cannot repeat it.
      if (request.replaying) replayed = completedOperations(messages)
    }
    const { budget } = request
    state.trace.step('thread.prepare', { reused: !!extension, budget })
    const first = this.config.firstTimeout === 0 ? this.config.timeout : this.config.firstTimeout ?? 45_000
    const kind = yield* session.step(messages, extension?.delta ?? messages, this.ctx.get?.('attachments'), reasoningEffort, signal, {
      stamp: extension?.stamp,
      purpose, budget, replayed, hostTokens: request.hostTokens, firstTimeout: purpose === 'compaction' ? Math.max(first, 90_000) : first,
      onOutput: () => {
        if (!state.emitted) state.trace.step('turn.firstOutput')
        state.emitted = true
      },
      onUsage: (usage, turnTokens) => {
        if (this.rpc === rpc) this.lastUsage = { model, ...usage, turnTokens }
        this.stats.tokens += usage.totalTokens
        this.statusCache = null
      },
    })
    this.assertAccount(epoch)
    signal?.throwIfAborted()
    if (kind === 'tool-calls' && session.closed) throw session.closed
    session.lastUsed = Date.now()
    state.codexWindow = session.windowConfig.measured
    if (this.rpc === rpc) this.lastContext = {
      model, purpose, occupied: session.occupied, budget, measured: state.codexWindow,
      advertised: request.advertised,
    }
    return kind
  }

  async *stream(options, preparedWindow) {
    const trace = this.events.turn(options)
    const { sessionId, model, purpose = 'main' } = options
    const locks = this.locks
    const signal = options.signal ? AbortSignal.any([options.signal, this.identity.signal]) : this.identity.signal
    const key = sessionId ? JSON.stringify([sessionId, purpose]) : Symbol()
    let retain = false
    const epoch = preparedWindow?.epoch ?? this.accountEpoch
    let released = true
    // Async generators can stay paused at a yield indefinitely. A cancelled
    // reader must relinquish its slot without relying on another next().
    const release = () => {
      if (released) return
      released = true
      options.signal?.removeEventListener('abort', release)
      if (this.locks !== locks) return
      const current = this.sessions.get(key)
      if (signal.aborted || !retain || current?.eof || current?.closed) this.drop(key)
      locks.delete(key)
      this.admitWaiting()
    }
    try {
      this.assertAccount(epoch)
      // A waiting turn does not own a route yet. Taking a lock here would
      // invalidate failover between the controller PUT and its confirmation.
      if (this.switching && !locks.has(key)) {
        await cancellable(this.switching.catch(() => {}), signal)
        this.assertAccount(epoch)
      }
      if (locks.has(key)) throw failure('INVALID_REQUEST', '当前 ChatGPT 会话正在生成，请稍后再试。')
      signal?.throwIfAborted()
      locks.add(key)
      released = false
      options.signal?.addEventListener('abort', release, { once: true })
      const { system, restMessages: messages } = extractSessionSystemPrompt(options.system, options.messages)
      const tools = options.tools ?? []
      const batch = trailingBatch(messages)
      if (batch.results.length) trace.step('tool.results', { count: batch.results.length })
      const current = this.sessions.get(key)
      const pending = current?.calls
      if (purpose === 'main' && !preparedWindow) this.lastModel = model
      if (pending?.size && !batch.calls.length && !batch.results.length &&
          matchesHistory(current.prefix, messages.slice(0, current.length)) &&
          !messages.slice(current.length).some(m => m.role === 'user' && !isInjectedUserMessage(m))) {
        retain = true
        throw failure('INVALID_REQUEST', '上一批工具仍在等待结果，拒绝重复请求。')
      }
      const expected = batch.calls.map(c => c.id)
      if ((purpose === 'main' || pending?.size) && (expected.length || batch.results.length)) {
        const ids = new Set(batch.results)
        const changed = pending?.size && (pending.size !== ids.size || batch.calls.some(call =>
          pending.get(call.id)?.signature !== operationKey(call.name, call.arguments)))
        if (changed || ids.size !== batch.results.length || new Set(expected).size !== expected.length ||
            expected.length !== ids.size || expected.some(id => !id || !ids.has(id))) {
          retain = Boolean(pending?.size)
          throw failure('INVALID_REQUEST', '工具调用或结果缺失、重复，或调用 ID、名称、参数不匹配，已停止续接。')
        }
      }
      const state = { emitted: false, epoch, trace }
      const hostTokens = hostEstimate(this.ctx.get?.('tokenMeter'), system, messages, tools)
      const request = { messages, system, tools, hostTokens, prepared: preparedWindow ?? this.windowSnapshot(model),
        replaying: purpose === 'main' && batch.results.length > 0 }
      const afterTool = Boolean(pending?.size || batch.results.length || batch.calls.length)
      let kind, recovery
      for (let attempt = 0; ; attempt++) {
        try {
          if (this.switching) await cancellable(this.switching.catch(() => {}), signal)
          signal?.throwIfAborted()
          kind = yield* this.attempt(key, { ...options, signal }, request, state)
          this.assertAccount(epoch)
          signal?.throwIfAborted()
          if (recovery) this.log(true, recovery.code + ' · ' + recovery.action + '，已恢复')
          break
        } catch (error) {
          if (state.epoch != null) this.assertAccount(state.epoch)
          const { code } = describe(error)
          if (code === 'INVALID_CREDENTIAL') this.checkCredentials(error, state.epoch)
          if (this.config.autoRepair === false || attempt || afterTool || state.emitted || this.stopped || signal?.aborted ||
            !['TIMEOUT', 'TRANSPORT'].includes(code) || error.code === 'ENOENT') throw error
          this.drop(key)
          this.stats.recoveries++
          trace.step('turn.recovery', { code, attempt: attempt + 1 })
          recovery = this.lastRecovery = { at: Date.now(), code, action: '重建独立会话，重试一次' }
          this.statusCache = null
          if (this.locks.size === 1 && ![...this.sessions.values()].some(s => s.calls.size)) {
            await cancellable(this.recover(signal, recovery), signal)
          }
          if (state.epoch != null) this.assertAccount(state.epoch)
          signal?.throwIfAborted()
          // DSH owns the provider retry policy. Repair the transport,
          // then return the original failure instead of multiplying retries.
          if (typeof this.ctx.get?.('llm')?.providerRetryPolicy === 'function') {
            trace.step('turn.retryByHost', { code })
            recovery.action = '已处理连接故障，重试由 DSH 决定'
            throw error
          }
        }
      }
      retain = Boolean(sessionId && (purpose === 'main' || kind === 'tool-calls'))
      if (kind === 'tool-calls') this.stats.toolSteps++
      else this.stats.completed++
      trace.finish(kind)
      const { codexWindow } = state
      const { override } = request
      const response = { codexWindow, ...(override ? { codexWindowOverride: override } : {}) }
      yield { type: 'finish', reason: { kind }, ...(codexWindow ? { replayState: { response } } : {}) }
    } catch (error) {
      const problem = describe(options.signal?.aborted ? failure('ABORTED', '请求已取消') : error)
      trace.finish(problem.code === 'ABORTED' ? 'aborted' : 'error', problem.code)
      if (epoch === this.accountEpoch) {
        if (problem.code === 'ABORTED') this.stats.cancelled++
        else {
          this.stats.failed++
          this.lastFailure = { code: problem.code, at: Date.now() }
          this.log(false, '请求失败 · ' + problem.code)
        }
      }
      yield { type: 'finish', reason: { kind: problem.code === 'ABORTED' ? 'aborted' : 'error', failure: problem } }
    } finally {
      trace.finish(signal?.aborted ? 'aborted' : 'closed')
      release()
    }
  }

  async recover(signal, recovery) {
    if (this.config.proxy.mode === 'clash_isolated') {
      // New turns must not open a tunnel between the controller PUT and its
      // read-back. Share the manual network gate until selection has settled,
      // including when the initiator was cancelled during the switch.
      if (!this.switching && !this.probing && !this.checking && !this.refreshing) {
        this.switching = this.proxy.failover(() => !this.stopped && !signal?.aborted && this.locks.size === 1 &&
          this.lastRecovery === recovery && ![...this.sessions.values()].some(s => s.calls.size))
        try {
          const switched = await this.switching.catch(() => false)
          this.events.note('network.failover', { switched, code: recovery.code })
          if (switched) recovery.action = '已切换独享节点，重试一次'
        } finally {
          this.switching = null
          this.statusCache = null
        }
      }
    } else if (['custom', 'clash_shared'].includes(this.config.proxy.mode)) {
      const reachable = await this.proxy.diagnose().then(() => true, () => false)
      recovery.action = reachable ? '代理端口可达，重建会话重试一次' : '代理检查失败，重试一次，请核对代理设置'
    }
    // A timed-out server may still be running other threads. Reset only a
    // completely idle server. Disconnects are otherwise detected by AppServer.
    if (this.lastRecovery === recovery && !signal?.aborted && !this.sessions.size && this.locks.size === 1 && !this.checking && !this.refreshing && !this.readingAccount) {
      this.rpc?.close()
    }
  }

  close() {
    return this.closing ??= this.#shutdown()
  }

  async #shutdown() {
    this.stopped = true
    this.cancelStatus()
    this.clearAccountData()
    this.proxy.resetMeasurements()
    clearInterval(this.sweep)
    const reason = failure('ABORTED', '插件已卸载')
    this.identity.abort(reason)
    this.locks.clear()
    for (const waiter of this.waiting) waiter.finish(reason)
    for (const key of this.sessions.keys()) this.drop(key, reason)
    await this.switching?.catch(() => {})
    this.rpc?.close(reason)
    await this.opening?.catch(() => {})
    await Promise.all([this.proxy.close(), this.rpc?.waitForDisposal?.()])
  }
}

export function createAdapter(runtime) {
  // During a discovery outage, listing and resolving picker details must use
  // the same snapshot. A real call still goes through normal preparation.
  let fallbackUntil = 0
  async function pickerCatalog(signal, details = false) {
    if (details && runtime.catalog && fallbackUntil > Date.now()) {
      signal?.throwIfAborted()
      return runtime.catalog
    }
    const epoch = runtime.accountEpoch
    try {
      const catalog = await cancellable(runtime.models(), signal)
      fallbackUntil = 0
      return catalog
    } catch (error) {
      runtime.assertAccount(epoch)
      if (signal?.aborted || describe(error).code === 'INVALID_CREDENTIAL') throw error
      if (!runtime.catalog) {
        runtime.menuInvalidated = true
        throw error
      }
      fallbackUntil = Date.now() + 5000
      return runtime.catalog
    }
  }

  async function resolve(provider, model, signal, picker = false) {
    const epoch = runtime.accountEpoch
    const catalog = picker ? await pickerCatalog(signal, true) : await cancellable(runtime.models(), signal)
    runtime.assertAccount(epoch)
    const entry = catalog.get(model)
    if (!entry) throw failure('UNKNOWN_MODEL', 'Codex 未列出模型 ' + model + '，请刷新 ChatGPT 模型列表。')
    const efforts = (entry.supportedReasoningEfforts || []).map(e => ({
      id: e.reasoningEffort, name: e.reasoningEffort, description: e.description || '',
    }))
    const defaultEffort = efforts.find(e => e.id === entry.defaultReasoningEffort)?.id
    const window = runtime.windowSnapshot(model)
    const info = {
      ...modelInfo(entry), provider,
      context: { contextWindow: runtime.limits(model, undefined, undefined, window).advertised },
      systemPromptUpdate: 'in-history',
      ...(efforts.length ? { reasoning: { efforts, defaultEffort } } : {}),
    }
    return { info, window }
  }

  return {
    providerInfo(provider) { return { id: provider, name: NAME, nativeAuth: { env: [], oauth: true } } },
    // Let DSH resolve its normal route policy.
    providerRetryPolicy() { return undefined },
    imageRequestPricing() { return undefined },
    imageRequestTarget(_provider, _model, image) {
      return imageTarget(image)
    },
    async listModels() {
      if (runtime.visibility.hidden(PROVIDER)) return []
      let catalog
      try {
        catalog = await pickerCatalog()
      } catch (error) {
        runtime.ctx.logger?.warn?.('[dsh-gpt-yulia] ' + describe(error).message)
        return []
      }
      return [...catalog.values()]
        .filter(model => runtime.visibility.allows(PROVIDER, model.model || model.id))
        .sort((a, b) => Number(b.isDefault) - Number(a.isDefault)).map(modelInfo)
    },
    async resolveModel(provider, model, signal) {
      return (await resolve(provider, model, signal, true)).info
    },
    async prepareCall(provider, model, signal) {
      // Cold discovery is part of sending. Picker reads do not block shutdown.
      runtime.preparing++
      try {
        const { info, window } = await resolve(provider, model, signal)
        runtime.lastModel = model
        return { model: info, stream: options => runtime.stream({ ...options, model }, window) }
      } finally {
        runtime.preparing--
      }
    },
    stream(options) { return runtime.stream(options) },
  }
}

function registerSettings(runtime, register) {
  register(logRoute(runtime))
  register(runtime.visibility.route('/api/dsh-gpt-yulia/models/visibility'))
  register({
    path: '/api/dsh-gpt-yulia/network', methods: ['POST'], requestBody: 'buffered',
    async fetch(request) {
      if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') {
        return Response.json({ ok: false, error: '请求格式无效' }, { status: 415 })
      }
      try {
        const body = await request.json().catch(() => ({}))
        const { networkControl } = await import('./network.js')
        return Response.json(await networkControl(runtime, body || {}))
      } catch (error) {
        return Response.json({ ok: false, error: describe(error).message }, { status: 400 })
      }
    },
  })
  register({
    path: '/api/dsh-gpt-yulia/status', methods: ['POST'], requestBody: 'buffered',
    async fetch(request) {
      try {
        const body = await request.json().catch(() => ({}))
        return Response.json(await runtime.status(body?.force === true))
      } catch (error) {
        const { code, message } = describe(error)
        const retryRoute = error.code !== 'ENOENT' && ['TRANSPORT', 'TIMEOUT'].includes(code)
        return Response.json({ ok: false, code, error: message, retryRoute }, { status: 502 })
      }
    },
  })
}

export function apply(ctx, options) {
  ctx.effect(() => {
    const runtime = new Runtime(ctx)
    const cleanups = [() => runtime.close()]
    // A failed effect never returns its disposer to the host. Roll back every
    // successful registration, even when one removal throws.
    const dispose = async () => {
      const results = await Promise.allSettled(cleanups.splice(0).reverse().map(async cleanup => cleanup?.()))
      const failure = results.find(result => result.status === 'rejected')
      if (failure) throw failure.reason
    }
    try {
      cleanups.push(ctx.llm.registerAdapter([PROVIDER], createAdapter(runtime)))
      registerSettings(runtime, route => cleanups.push(ctx.connection?.fetch?.register(route)))
      options?.onReady?.([PROVIDER], () => runtime.preparing > 0 || runtime.locks.size > 0 || runtime.creating > 0 ||
        [...runtime.sessions.values()].some(session => session.calls.size > 0))
      return dispose
    } catch (error) {
      // Keep the original registration error even if a host cleanup also fails.
      void dispose().catch(() => {})
      throw error
    }
  })
}
