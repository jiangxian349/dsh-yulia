export function createGpt(require) {
  const React = require('react')
  const h = React.createElement

  // This small client-side history survives an unresponsive backend. Record
  // timing and fixed operation names only, never a body or error message.
  const recentReads = []
  function traceRead(operation) {
    const started = Date.now()
    const item = { at: new Date(started).toISOString(), operation, state: 'pending' }
    recentReads.push(item)
    if (recentReads.length > 32) recentReads.shift()
    return (ok, status) => {
      item.state = ok ? 'ok' : 'failed'
      item.elapsedMs = Math.max(0, Date.now() - started)
      if (Number.isInteger(status)) item.http = status
    }
  }

  const LOG_PLUGIN = 'dsh-gpt-yulia'
  async function collectLogs(controller) {
    const { signal } = controller
    let interrupt
    const cancelled = new Promise(resolve => {
      interrupt = () => resolve({ unavailable: 'timeout' })
      signal.addEventListener('abort', interrupt, { once: true })
    })
    const timer = window.setTimeout(() => controller.abort(), 5000)
    const read = async () => {
      const response = await fetch('/api/dsh-gpt-yulia/logs', {
        method: 'POST', body: '{}', headers: { 'content-type': 'application/json' },
        cache: 'no-store', signal,
      })
      if (!response.ok) return { unavailable: 'http', http: response.status }
      const data = await response.json().catch(() => null)
      if (!data?.ok || data.report?.schema !== 1 || data.report.plugin !== LOG_PLUGIN) {
        return { unavailable: 'invalid_response' }
      }
      return { server: data.report }
    }
    try {
      return await Promise.race([read().catch(() => ({ unavailable: 'network' })), cancelled])
    } finally {
      window.clearTimeout(timer)
      signal.removeEventListener('abort', interrupt)
    }
  }

  async function downloadLogs(data) {
    const exportedAt = new Date().toISOString()
    const name = LOG_PLUGIN + '-logs-' + exportedAt.replace(/[:.]/g, '-') + '.json'
    const requests = recentReads.map(item => item.state === 'pending'
      ? { ...item, elapsedMs: Math.max(0, Date.parse(exportedAt) - Date.parse(item.at)) } : item)
    const contents = { plugin: LOG_PLUGIN, exportedAt, client: { requests }, ...data }
    const mediaType = 'application/json'
    const blob = new window.Blob([JSON.stringify(contents, null, 2) + '\n'], { type: mediaType })
    const url = window.URL.createObjectURL(blob)
    const desktop = window.dshDesktop?.fileActions
    if (typeof desktop?.save === 'function') {
      try {
        const result = await desktop.save({ url, name, mediaType, mode: 'download' })
        if (result?.status === 'cancelled') return '已取消导出'
        if (result?.status !== 'saved') throw new Error('save')
        const filename = result.path?.split(/[\\/]/).pop() || name
        return '已保存到下载文件夹 · ' + filename
      } finally {
        window.URL.revokeObjectURL(url)
      }
    }
    // Web clients have no access to the Desktop save bridge.
    try {
      const a = document.createElement('a')
      a.href = url
      a.download = name
      document.body.appendChild(a)
      try { a.click() } finally { a.remove() }
      return '已请求下载 · ' + name
    } finally {
      window.setTimeout(() => window.URL.revokeObjectURL(url), 1000)
    }
  }

  function useLogExport() {
    const active = React.useRef(null)
    const [state, setState] = React.useState(null)
    React.useEffect(() => () => {
      const pending = active.current
      active.current = null
      pending?.abort()
    }, [])
    const save = async () => {
      if (active.current) return
      const controller = new window.AbortController()
      active.current = controller
      setState({ busy: true })
      try {
        const data = await collectLogs(controller)
        if (active.current !== controller) return
        const result = await downloadLogs(data)
        if (active.current === controller) {
          const partial = data.unavailable && result !== '已取消导出'
          setState({ text: (partial ? '插件接口不可用，仅含界面请求记录。' : '') + result, partial })
        }
      } catch {
        if (active.current === controller) setState({ error: true, text: '导出失败，请检查下载权限或磁盘空间后重试。' })
      } finally {
        if (active.current === controller) active.current = null
      }
    }
    return {
      button: h('button', {
        type: 'button', className: 'dsh-gpt-btn', 'data-action': 'export-logs',
        title: '保存本机诊断与连接记录。排除聊天内容、工具参数、账号和节点地址。',
        disabled: !!state?.busy, 'aria-busy': !!state?.busy, onClick: save,
      }, state?.busy ? '导出中…' : '导出详细日志'),
      notice: state?.text && h('div', {
        role: state.error ? 'alert' : 'status', 'data-log-notice': true,
        style: { fontSize: '12px', marginBottom: '8px', overflowWrap: 'anywhere',
          color: state.error ? COLOR_ERR : state.partial ? COLOR_WARN : COLOR_MUTED },
      }, state.text),
    }
  }
  const listeners = new Set()
  const STATUS_TIMEOUT_MS = 25_000
  const emptyStatus = { busy: false, data: null, error: '', at: 0, check: 0, diagnosisAt: null }
  let snapshot = emptyStatus
  let task
  let statusController
  let timer

  function publish(patch) {
    snapshot = { ...snapshot, ...patch }
    for (const listener of listeners) listener()
  }

  // Some desktop transports can leave fetch() or res.json() pending across
  // a reload. Bound both stages even if the transport ignores AbortSignal.
  async function post(route, body, controller = new window.AbortController()) {
    const done = traceRead(route === 'network' && ['read','policy','priority','save','sync','select',
      'context','diagnose','repair','measure','measureAll','testCustom'].includes(body.action) ? body.action : route)
    const { signal } = controller
    const timeout = route === 'status' ? STATUS_TIMEOUT_MS : body.action === 'read' ? 10_000 : 40_000
    let cancel
    const aborted = new Promise((_, reject) => {
      cancel = () => reject(Object.assign(new Error(route === 'status'
        ? '连接检查超时，可切换节点或点击「诊断并修复」。'
        : '操作等待超时，请刷新确认当前状态。'), { retryRoute: route === 'status' }))
      signal.addEventListener('abort', cancel, { once: true })
    })
    const deadline = window.setTimeout(() => controller.abort(), timeout)
    try {
      const data = await Promise.race([fetchJson(route, body, signal), aborted])
      done(true)
      return data
    } catch (error) {
      done(false, error?.http)
      throw error
    } finally {
      window.clearTimeout(deadline)
      signal.removeEventListener('abort', cancel)
    }
  }

  async function fetchJson(route, body, signal) {
    // HMR briefly removes both Fetch routes. Only repeat read-only queries.
    const readOnly = route === 'status' || body.action === 'read'
    for (let i = 0; ; i++) {
      if (signal.aborted) throw new Error('操作已取消')
      const res = await fetch('/api/dsh-gpt-yulia/' + route, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal,
      })
      if (res.status === 404) {
        if (readOnly && i < 2) {
          await new Promise(resolve => {
            const finish = () => {
              clearTimeout(timer)
              signal.removeEventListener('abort', finish)
              resolve()
            }
            const timer = setTimeout(finish, 450 * (i + 1))
            if (signal.aborted) finish()
            else signal.addEventListener('abort', finish, { once: true })
          })
          continue
        }
        throw Object.assign(new Error('DSH 尚未加载 ChatGPT 插件接口。请等待热重载完成，再点右上角「刷新」。'), { http: 404 })
      }
      if (res.status === 403) throw Object.assign(new Error('仅 DSH 本机所有者可以访问 ChatGPT 插件设置。'), { http: 403 })
      const data = await res.json().catch(() => null)
      if (!res.ok || !data?.ok) {
        const error = new Error(data?.error || 'DSH 插件接口响应异常（HTTP ' + res.status + '）。')
        error.http = res.status
        error.rejected = data?.ok === false && ![502, 503, 504].includes(res.status)
        error.retryRoute = data?.retryRoute === true
        error.loginRejected = data?.code === 'INVALID_CREDENTIAL'
        throw error
      }
      return data
    }
  }

  function retireRefresh() {
    task = null
    statusController?.abort()
    statusController = null
  }

  function refresh(force = false, newRoute = false) {
    if (task && !newRoute) return task
    retireRefresh()
    statusController = new window.AbortController()
    publish({ busy: true, error: '', retryRoute: false, diagnosisAt: null, check: snapshot.check + 1,
      ...(newRoute ? { data: null, at: 0 } : {}) })
    const request = (async () => {
      try {
        const data = await post('status', { force }, statusController)
        if (task === request) publish({ data, error: '', loginRejected: false, at: Date.now() })
      } catch (error) {
        if (task === request) publish({ data: null, error: error.message || '连接失败',
          ...(error.loginRejected ? { at: 0 } : {}),
          loginRejected: error.loginRejected === true, retryRoute: error.retryRoute })
      } finally {
        if (task === request) {
          task = null
          statusController = null
          publish({ busy: false })
        }
      }
    })()
    task = request
    return request
  }

  function subscribe(listener) {
    listeners.add(listener)
    if (listeners.size === 1) {
      if (Date.now() - snapshot.at > 60_000) void refresh()
      timer = window.setInterval(() => refresh(), 300_000)
    }
    return () => {
      if (!listeners.delete(listener) || listeners.size) return
      window.clearInterval(timer)
      timer = null
      const pending = task
      // StrictMode re-subscribes in the same turn. Keep a shared badge read
      // alive until the last consumer has actually left.
      Promise.resolve().then(() => {
        if (listeners.size || !task || task !== pending) return
        retireRefresh()
        publish({ busy: false, at: 0 })
      })
    }
  }

  function useStatus() {
    return React.useSyncExternalStore(subscribe, () => snapshot, () => snapshot)
  }

  const planLabels = new Map([
    ['pro', 'Pro'], ['prolite', 'Pro'], ['plus', 'Plus'], ['go', 'Go'], ['free', 'Free'],
    ['team', 'Team'], ['business', 'Business'], ['enterprise', 'Enterprise'], ['edu', 'Edu'],
  ])

  function period(minutes) {
    if (!minutes) return '额度'
    if (minutes === 10080) return '周额度'
    if (minutes % 1440 === 0) return minutes / 1440 + ' 天'
    if (minutes % 60 === 0) return minutes / 60 + ' 小时'
    return minutes + ' 分钟'
  }

  function resetDate(bucket) {
    if (!Number.isFinite(bucket.resetsAt) || bucket.resetsAt <= 0) return null
    const date = new Date(bucket.resetsAt * 1000)
    return Number.isFinite(date.getTime()) ? date : null
  }

  function Summary() {
    const { busy, data, error, loginRejected } = useStatus()
    const buckets = data?.windows || []
    const plan = planLabels.get(data?.planType)
    const title = buckets.map(w => {
      const reset = resetDate(w)
      return period(w.minutes) + '剩余 ' + w.remaining + '%' + (reset ? ' · ' + reset.getFullYear() + '/' + localDateTime(reset) + ' 重置' : '')
    }).join('\n')
    const label = buckets.length ? [plan, ...buckets.map(w => period(w.minutes) + ' ' + w.remaining + '%')].filter(Boolean).join(' · ') : ''
    const displayed = label || (busy ? '刷新中…' : loginRejected ? '请登录 ChatGPT'
      : error ? 'ChatGPT 连接异常' : '暂无额度信息')
    return h('button', {
      type: 'button', disabled: busy, 'aria-label': '刷新 ChatGPT 剩余额度（' + displayed + '）',
      title: (plan ? 'ChatGPT ' + plan + '\n' : '') + (error || title || (busy ? 'ChatGPT 额度' : '额度暂不可用，仍可尝试发送消息。')) +
        (busy ? '\n正在刷新…' : error ? '\n单击重试 · 设置 → Yulia 订阅 → ChatGPT' : '\n单击刷新'),
      className: 'dsh-gpt-badge', 'data-busy': String(busy),
      onMouseDown: e => e.preventDefault(),
      onClick: e => { e.stopPropagation(); void refresh(true) },
    }, displayed, h(RefreshIcon, { spinning: busy }))
  }

  function Badge({ directory }) {
    const model = React.useSyncExternalStore(
      listener => directory.subscribe(listener),
      () => directory.getSnapshot(), () => directory.getSnapshot(),
    )
    return model?.current?.provider === 'chatgpt-yulia' ? h(Summary) : null
  }

  // Shared settings UI adapted from dsh-acp-yulia 5.10.2 (MIT, see LICENSE).
  /* ---------------- semantic theme tokens ---------------- */
  const COLOR_OK = 'var(--yg-ok)'
  const COLOR_WARN = 'var(--yg-warn)'
  const COLOR_ERR = 'var(--yg-err)'
  const COLOR_MUTED = 'var(--yg-dim)'

  const MINUTE_TICK_MS = 60_000

  /* Shared module-level minute ticker for countdown & relative time labels */
  let minuteTimer = null
  const minuteListeners = new Set()
  function subscribeMinuteTick(listener) {
    minuteListeners.add(listener)
    if (minuteListeners.size === 1 && !minuteTimer) {
      minuteTimer = window.setInterval(() => {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
        for (const fn of [...minuteListeners]) {
          try { fn() } catch {}
        }
      }, MINUTE_TICK_MS)
    }
    return () => {
      minuteListeners.delete(listener)
      if (minuteListeners.size === 0 && minuteTimer) {
        window.clearInterval(minuteTimer)
        minuteTimer = null
      }
    }
  }

  function useMinuteTick() {
    const [, tick] = React.useReducer((x) => x + 1, 0)
    React.useEffect(() => subscribeMinuteTick(tick), [])
  }

  function percent(value) {
    return typeof value === 'number' && Number.isFinite(value) ? `${Math.round(Math.max(0, Math.min(1, value)) * 100)}%` : '—'
  }

  function resetDescription(date) {
    if (!date) return '重置时间未知'
    const diff = date.getTime() - Date.now()
    if (diff <= 0) return '已到重置时间，请刷新确认'
    return remainingText(diff) + ' · ' + localDateTime(date)
  }

  const twoDigits = n => String(n).padStart(2, '0')
  const hoursMinutes = date => twoDigits(date.getHours()) + ':' + twoDigits(date.getMinutes())
  const localDateTime = date => (date.getMonth() + 1) + '/' + date.getDate() + ' ' + hoursMinutes(date)

  function remainingText(diff) {
    if (diff < 60_000) return '即将重置'
    const minutes = Math.round(diff / 60_000)
    const hours = Math.floor(minutes / 60)
    const days = Math.floor(hours / 24)
    if (days >= 1) {
      const remHours = hours % 24
      return remHours > 0 ? `${days} 天 ${remHours} 小时后重置` : `${days} 天后重置`
    }
    if (hours >= 1) {
      const remMins = minutes % 60
      return remMins > 0 ? `${hours} 小时 ${remMins} 分后重置` : `${hours} 小时后重置`
    }
    return `${minutes} 分后重置`
  }

  function ago(stamp) {
    if (!stamp) return '尚未更新'
    const seconds = Math.max(0, Math.round((Date.now() - stamp) / 1000))
    if (seconds < 60) return '刚刚更新'
    if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前更新`
    return `${Math.floor(seconds / 3600)} 小时前更新`
  }

  function shortTime(iso) {
    if (!iso) return ''
    try {
      const d = new Date(iso)
      return Number.isFinite(d.getTime()) ? hoursMinutes(d) + ':' + twoDigits(d.getSeconds()) : ''
    } catch {
      return ''
    }
  }

  function accent(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return COLOR_MUTED
    if (value > 0.5) return COLOR_OK
    if (value > 0.2) return COLOR_WARN
    return COLOR_ERR
  }

  function statusColor(status) {
    if (status === 'ok') return COLOR_OK
    if (status === 'warn') return COLOR_WARN
    if (status === 'error') return COLOR_ERR
    return COLOR_MUTED
  }

  function delayColor(ms, ok) {
    if (ok === false) return COLOR_ERR
    if (typeof ms !== 'number' || ms <= 0) return 'rgba(128,128,128,0.65)'
    if (ms < 220) return COLOR_OK
    if (ms < 600) return COLOR_WARN
    return COLOR_ERR
  }

  function mergeOrderedNodes(rawNodes, savedPriority) {
    const names = (rawNodes ?? []).map((n) => n.name)
    const available = new Set(names)
    const result = []
    const seen = new Set()
    for (const name of savedPriority ?? []) {
      if (!available.has(name) || seen.has(name)) continue
      seen.add(name)
      result.push(name)
    }
    for (const name of names) {
      if (seen.has(name)) continue
      seen.add(name)
      result.push(name)
    }
    return result
  }

  /* ---------------- UI primitives ---------------- */
  const miniButton = { fontSize: '12px', padding: '2px 7px', borderRadius: '6px' }

  function NoticeBox({ notice, action, style }) {
    if (!notice) return null
    const obj = typeof notice === 'string' ? { kind: 'info', text: notice } : notice
    if (!obj?.text) return null
    const palette = {
      ok: { border: 'rgba(63,185,80,0.45)', bg: 'rgba(63,185,80,0.09)', color: COLOR_OK },
      warn: { border: 'rgba(210,153,34,0.45)', bg: 'rgba(210,153,34,0.09)', color: COLOR_WARN },
      error: { border: 'rgba(248,81,73,0.45)', bg: 'rgba(248,81,73,0.09)', color: COLOR_ERR },
      info: { border: 'rgba(88,166,255,0.38)', bg: 'rgba(88,166,255,0.08)', color: 'inherit' },
    }[obj.kind] ?? { border: 'rgba(128,128,128,0.3)', bg: 'rgba(128,128,128,0.07)', color: 'inherit' }
    return h('div', {
      'data-notice-kind': obj.kind || 'info',
      role: obj.kind === 'error' ? 'alert' : 'status',
      style: {
        fontSize: '12px',
        padding: '6px 9px',
        overflowWrap: 'anywhere',
        borderRadius: '6px',
        border: `1px solid ${palette.border}`,
        background: palette.bg,
        color: palette.color,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '8px',
        flexWrap: 'wrap',
        lineHeight: 1.45,
        ...(style || {}),
      },
    },
      h('span', { style: { minWidth: 0, flex: '1 1 auto', overflowWrap: 'anywhere' } }, obj.text),
      action ?? null)
  }

  function SaveStatusBadge({ saving, notice }) {
    if (!saving && !notice) return null
    const saveState = saving ? 'saving' : notice.kind === 'error' ? 'error' : 'saved'
    return h('span', { 'data-save-state': saveState, role: saveState === 'error' ? 'alert' : 'status',
      style: { fontSize: '12px', minWidth: 0, overflowWrap: 'anywhere' } },
      saveState === 'saving' && h('span', { style: { opacity: 0.65 } }, '保存中…'),
      saveState === 'saved' && h('span', { style: { color: COLOR_OK } }, '已保存'),
      saveState === 'error' && h('span', { style: { color: COLOR_ERR } }, notice.text || '保存失败'))
  }

  function StatusDot({ color, size = 8 }) {
    return h('span', {
      style: {
        display: 'inline-block',
        width: `${size}px`,
        height: `${size}px`,
        borderRadius: '999px',
        background: color,
        flexShrink: 0,
      },
    })
  }

  // Keep controls native. The DSH client loads this file directly, so styles
  // and vector paths are scoped to this plugin and need no external assets.
  const icons = {
    context: 'M8 4H4v4m12-4h4v4M4 16v4h4m12-4v4h-4M8 10h8m-8 4h5',
    logs: 'M4 12a8 8 0 1 0 2.3-5.7L4 9m0-5v5h5m3-1v4l3 2',
    clash: 'M4.7 9A8 8 0 1 0 20 12a8 8 0 0 0-8-8m-5.7 2.3 4.2 4.2M6.3 6.3 6 3m.3 3.3L3 6M14 12a2 2 0 1 1-4 0 2 2 0 1 1 4 0',
    models: 'm12 3 9 4.5-9 4.4-9-4.4L12 3Zm-9 9 9 4.4 9-4.4M3 16.5l9 4.4 9-4.4',
    connection: 'm12 3 8 3v5c0 4.8-3.3 8-8 10-4.7-2-8-5.2-8-10V6l8-3Zm-3.3 8.5 2.3 2.3 4.6-4.5',
    chevron: 'm9 5 7 7-7 7',
  }
  function Icon({ name, size = 18 }) {
    return h('svg', { width: size, height: size, viewBox: '0 0 24 24', 'aria-hidden': true, fill: 'none',
      stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round' },
    h('path', { d: icons[name] }))
  }

  function Meter({ fraction, label = '剩余输入预算' }) {
    const value = Number.isFinite(fraction) ? Math.round(Math.max(0, Math.min(1, fraction)) * 100) : undefined
    return h('div', { className: 'yg-meter', role: value == null ? undefined : 'meter',
      'aria-label': label, 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': value },
    h('div', { style: { width: (value ?? 0) + '%', background: accent(fraction) } }))
  }

  function WindowCard({ window: w }) {
    const title = w.minutes === 300 ? '五小时额度' : w.minutes === 10080 ? '周额度'
      : w.minutes ? period(w.minutes) + '额度' : '订阅额度'
    const fraction = Number.isFinite(w.remaining) ? w.remaining / 100 : null
    return h('div', { className: 'yg-window' },
      h('span', { className: 'yg-period' }, title),
      h('strong', { className: 'yg-value' }, percent(fraction)),
      h(Meter, { fraction, label: title + '剩余' }),
      h('span', { className: 'yg-reset' }, resetDescription(resetDate(w))))
  }

  function Line({ label, children }) {
    return h('div', { className: 'yg-pair' },
      h('span', null, label), h('span', null, children))
  }

  function SectionTitle({ children, action }) {
    return h('div', { className: 'yg-section-title' },
      h('h3', null, children), action ?? null)
  }

  function CollapsibleSection({ id, title, summary, summaryColor, action, children }) {
    const [open, setOpen] = React.useState(false)
    return h('div', { 'data-collapsible': id, 'data-open': String(open) },
      h('div', { className: 'yg-disclosure' },
        h('button', {
          type: 'button', className: 'dsh-gpt-collapse-btn', 'aria-expanded': String(open),
          onClick: () => setOpen(prev => !prev),
        },
        h(Icon, { name: id }),
        h('span', { className: 'yg-disclosure-label' }, title),
        summary && h('span', { className: 'yg-disclosure-summary', title: typeof summary === 'string' ? summary : undefined,
          style: summaryColor ? { color: summaryColor } : undefined }, summary),
        h(Icon, { name: 'chevron', size: 14 })),
        action && h('div', { className: 'yg-side-action' }, action)),
      open && h('div', { className: 'yg-detail' }, typeof children === 'function' ? children() : children))
  }

  function TopDiagnosisSection({ doc, doctorLoadError, onReloadDoctor }) {
    const report = doc.report
    const showReport = report && !doc.previousReport
    const statusTone = showReport ? (report.ok ? COLOR_OK : COLOR_WARN) : doc.tone
    const summaryText = showReport ? report.summary : doc.summary
    const logExport = useLogExport()
    return h('div', { 'data-section': 'diagnosis' },
      h(SectionTitle, {
        action: h('div', { className: 'yg-diagnosis-actions' },
          logExport.button,
          h('button', {
            type: 'button',
            className: 'dsh-gpt-btn',
            disabled: doc.networkBusy,
            onClick: () => doc.handleRunDoctor('check'),
          }, doc.runningAction === 'check' ? '诊断中…' : '立即诊断'),
          h('button', {
            type: 'button',
            className: 'dsh-gpt-btn',
            disabled: doc.networkBusy,
            onClick: () => doc.handleRunDoctor('repair'),
          }, doc.runningAction === 'repair' ? '修复中…' : '诊断并修复')),
      }, '诊断与修复'),
      logExport.notice,

      h('div', { className: 'yg-diagnosis' },
        h('div', { className: 'yg-health' },
          h('div', { role: 'status' }, h(StatusDot, { color: statusTone }), h('span', null, summaryText)),
          report && h('div', null,
            h('span', { className: 'yg-updated' }, shortTime(report.at)),
            h('button', {
              type: 'button',
              className: 'dsh-gpt-btn',
              'data-toggle': 'diagnosis-details',
              'aria-expanded': doc.detailsOpen ? 'true' : 'false',
              onClick: () => doc.setDetailsOpen((v) => !v),
              style: miniButton,
            }, doc.detailsOpen ? '收起详情 ▴' : doc.previousReport ? '上次诊断 ▾' : '诊断详情 ▾'))),

        doctorLoadError && h(NoticeBox, {
          notice: { kind: 'warn', text: `读取诊断与代理状态失败：${doctorLoadError}` },
          action: h('button', {
            type: 'button',
            className: 'dsh-gpt-btn',
            onClick: () => { void onReloadDoctor() },
            style: miniButton,
          }, '重试加载'),
        }),

        h(NoticeBox, { notice: doc.doctorNotice }),
        (doc.switchNotice || doc.alternate) && h(NoticeBox, {
          notice: doc.switchNotice || { kind: 'warn', text: '当前线路响应较慢，可以直接换线。' },
          action: doc.alternate && h('button', {
            type: 'button', className: 'dsh-gpt-btn', disabled: doc.networkBusy,
            onClick: () => doc.handleSelectNode(doc.alternate),
            style: { ...miniButton, maxWidth: '100%', whiteSpace: 'normal', overflowWrap: 'anywhere' },
          }, '切换到 ' + doc.alternate),
        }),

        /* 4-layer diagnostic details — hidden by default until expanded or freshly run */
        report && doc.detailsOpen && h('div', {
          'data-panel': 'diagnosis-details',
          style: {
            paddingTop: '8px', borderTop: '1px solid rgba(128,128,128,0.14)',
            display: 'grid', gap: '6px',
          },
        },
          doc.previousReport && h('div', { style: { opacity: 0.72, fontSize: '12px' } }, '上次诊断 · ' + report.summary),
          (report.layers || []).map(layer => h('div', { key: layer.label, className: 'yg-layer' },
            h(StatusDot, { color: statusColor(layer.status), size: 7 }),
            h('span', { style: { opacity: 0.7 } }, layer.label),
            h('span', { style: { opacity: 0.9, minWidth: 0, overflowWrap: 'anywhere' } }, layer.detail || '—'))),
          Array.isArray(report.actions) && report.actions.length > 0 && h('div', {
            'data-panel': 'diagnosis-actions',
            style: {
              marginTop: '4px', padding: '7px 10px', borderRadius: '7px',
              border: '1px solid rgba(63,185,80,0.4)', background: 'rgba(63,185,80,0.08)',
              fontSize: '12px', display: 'grid', gap: '3px',
            },
          }, report.actions.map((act, i) => h('div', { key: i, style: { overflowWrap: 'anywhere' } }, `已执行：${act}`))),
          Array.isArray(report.warnings) && report.warnings.length > 0 && h('div', {
            'data-panel': 'diagnosis-warnings',
            style: {
              marginTop: '4px', padding: '7px 10px', borderRadius: '7px',
              border: '1px solid rgba(210,153,34,0.4)', background: 'rgba(210,153,34,0.08)',
              fontSize: '12px', display: 'grid', gap: '3px',
            },
          }, report.warnings.map((w, i) => h('div', { key: i, style: { overflowWrap: 'anywhere' } }, `提示：${w}`))))))
  }

  /* ---------------- Collapsible Clash & policy details ---------------- */
  // Build the index once per server snapshot or explicit order preview.
  function nodeIndex(info, preview) {
    const nodes = info?.nodes ?? []
    const nodeOrder = mergeOrderedNodes(nodes, info?.nodePriority)
    const disabledSet = new Set()
    const byName = new Map()
    for (const node of nodes) {
      byName.set(node.name, node)
      if (node.disabled) disabledSet.add(node.name)
    }
    const latency = name => {
      const n = byName.get(name)
      return n.disabled || n.failed || !n.delay ? Infinity : n.delay
    }
    // Changing how the list is displayed must never change the live route.
    const viewOrder = preview === 'delay' ? [...nodeOrder].sort((a, b) => latency(a) - latency(b))
      : preview === 'default' ? nodes.map(n => n.name) : nodeOrder
    return { nodes, nodeOrder, disabledSet, viewOrder, byName }
  }

  // Only build the rows in or near the viewport. The scroll area still
  // represents every result, and ranks always refer to the unfiltered list.
  function NodeTable({ doc, visibleNodes, searchQuery, showSearch }) {
    const viewport = React.useRef(null)
    const [first, setFirst] = React.useState(0)
    const [compact, setCompact] = React.useState(false)
    const count = visibleNodes.length
    const windowed = count > 48
    const stride = compact ? 76 : 46
    const start = windowed ? Math.max(0, Math.min(first - 5, count - 20)) : 0
    const end = windowed ? Math.min(start + 20, count) : count
    React.useLayoutEffect(() => {
      const list = viewport.current
      if (!list || !window.ResizeObserver) return
      const measure = () => setCompact(list.clientWidth < 436)
      measure()
      const observer = new window.ResizeObserver(measure)
      observer.observe(list)
      return () => observer.disconnect()
    }, [])
    // A narrow panel puts actions on a second line. Keep the same node
    // anchored when row height changes, not the old pixel offset.
    React.useLayoutEffect(() => {
      if (viewport.current && windowed) viewport.current.scrollTop = first * stride
    }, [stride, windowed])
    const rows = visibleNodes.slice(start, end).map((row, i) => h(NodeRow, {
      key: row.name, doc, row, searchQuery, count, position: start + i + 1,
      height: windowed ? stride - 5 : undefined,
    }))
    const empty = h('div', { style: { fontSize: '12px', opacity: 0.7, padding: '8px 2px' } },
      '未找到包含「' + doc.nodeSearch + '」的节点')
    return h('div', {
      ref: viewport, 'data-node-list': showSearch ? 'scrollable' : 'flat',
      'data-compact': compact ? 'true' : undefined, role: 'list', 'aria-label': '节点优先级', tabIndex: showSearch ? 0 : undefined,
      onScroll: windowed ? e => setFirst(Math.floor(e.currentTarget.scrollTop / stride)) : undefined,
      style: showSearch ? { maxHeight: '360px', overflowY: 'auto', overflowAnchor: 'none', paddingRight: '4px' } : undefined,
    }, h('div', { style: {
      display: 'grid', gap: '5px', minWidth: 0,
      paddingTop: start * stride, paddingBottom: (count - end) * stride,
    } }, count ? rows : empty))
  }

  function NodeRow({ doc, row, searchQuery, position, count, height }) {
    const { name, origIdx, enabled, rank } = row
    const meta = doc.byName.get(name)
    const preview = doc.orderView
    const proxyLocked = doc.networkBusy
    const isActive = doc.clash.activeNode === name
    const isDragging = doc.dragName === name
    const isDragOver = doc.dragOverIndex === origIdx && !isDragging
    const delayVal = meta.delay || 0
    const delayOk = meta.failed ? false : delayVal > 0 ? true : undefined
    const delayText = meta.failed ? '不可达' : delayVal ? delayVal + 'ms' : '—'
    const moveButton = (title, direction, to) => h('button', {
      type: 'button', title, className: 'dsh-gpt-btn', 'data-move': direction, 'aria-label': title + ' ' + name,
      disabled: proxyLocked || to < 0 || to === origIdx || to >= doc.nodeOrder.length,
      onClick: () => doc.moveItem(origIdx, to),
    })
    const canDrag = !preview && !searchQuery && !proxyLocked

    return h('div', {
      role: 'listitem', 'aria-posinset': position, 'aria-setsize': count,
      className: 'dsh-gpt-node-row',
      'data-dragging': isDragging ? 'true' : undefined,
      draggable: canDrag,
      onDragStart: canDrag ? (e) => {
        try {
          e.dataTransfer?.setData?.('text/plain', name)
          if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move'
        } catch {}
        doc.setDragName(name)
      } : undefined,
      onDragOver: canDrag ? (e) => {
        if (doc.dragName === null) return
        e.preventDefault?.()
        if (doc.dragOverIndex !== origIdx) doc.setDragOverIndex(origIdx)
      } : undefined,
      onDragLeave: canDrag ? (e) => {
        if (e.currentTarget && e.relatedTarget && typeof e.currentTarget.contains === 'function' && e.currentTarget.contains(e.relatedTarget)) return
        if (doc.dragOverIndex === origIdx) doc.setDragOverIndex(null)
      } : undefined,
      onDrop: canDrag ? (e) => {
        e.preventDefault?.()
        // A drop from another window must never reorder the list.
        const fromIdx = doc.nodeOrder.indexOf(doc.dragName)
        if (fromIdx >= 0 && fromIdx !== origIdx) doc.moveItem(fromIdx, origIdx)
        doc.setDragName(null)
        doc.setDragOverIndex(null)
      } : undefined,
      onDragEnd: () => { doc.setDragName(null); doc.setDragOverIndex(null) },
      'data-active': isActive || undefined,
      'data-drag-over': isDragOver || undefined,
      'data-skipped': !enabled || undefined,
      style: height ? { height } : undefined,
    },
      h('span', { className: 'yg-grip', 'aria-hidden': true,
        title: preview ? '退出预览后可拖动排序' : searchQuery ? '清空搜索词后可拖动排序' : '拖动调整优先级' }),
      h('span', { className: 'yg-rank' }, enabled ? '#' + rank : '跳过'),
      h('input', {
        type: 'checkbox', checked: enabled,
        disabled: !!preview || isActive || proxyLocked, 'aria-label': '自动切换 ' + name,
        title: enabled ? '参与自动故障切换' : '已排除（不参与自动切换）',
        onChange: () => doc.toggleNodeEnabled(name),
      }),
      h('div', { className: 'yg-node-name' },
        h('span', { title: name }, name),
        isActive && h('span', { className: 'yg-current' }, '当前'),
        meta.type && h('span', { className: 'dsh-gpt-node-type' }, meta.type)),
      h('button', {
        type: 'button', disabled: !enabled || proxyLocked, 'aria-label': '测速 ' + name,
        onClick: () => doc.measure(name), className: 'yg-latency', title: '测试 ' + name + ' 到 ChatGPT 的延迟',
        style: { color: delayColor(delayVal, delayOk) },
      }, doc.testingNode === name ? '测速中' : delayText),
      h('div', { className: 'dsh-gpt-node-actions' },
        !preview && moveButton('上移', 'up', origIdx - 1),
        !preview && moveButton('下移', 'down', origIdx + 1),
        !preview && moveButton('置顶', 'top', 0),
        h('button', {
          type: 'button', className: 'dsh-gpt-btn', 'aria-label': '切换到 ' + name,
          disabled: isActive || !enabled || proxyLocked, onClick: () => doc.handleSelectNode(name),
        }, doc.switchingNode === name ? '切换中' : '切换')))
  }

  const proxyModes = [
    ['clash_isolated', '独享节点', '独立运行，不依赖系统代理，也不会更改主 Clash 的节点。'],
    ['clash_shared', '借用 Clash', '使用本机正在运行的 Clash，无需开启系统代理。'],
    ['custom', '自定义代理', '支持 HTTP、HTTPS 和 SOCKS5。测试连通后再保存。'],
    ['direct', '直连', '清除插件进程的代理环境变量，直接连接。'],
    ['inherit', '沿用 Codex', '跟随本机 Codex 的网络设置。'],
  ]
  const stallPresets = [
    ['20', '20 秒（快速）'], ['30', '30 秒'], ['45', '45 秒（推荐）'],
    ['60', '60 秒'], ['90', '90 秒'], ['120', '120 秒'], ['0', '仅空闲超时'],
  ]

  function PolicySwitch({ title, help, checked, disabled, onChange }) {
    return h('label', { className: 'yg-setting', 'data-disabled': disabled || undefined },
      h('span', null, title, h('span', { className: 'yg-help' }, help)),
      h('input', { className: 'yg-switch', type: 'checkbox', role: 'switch', 'aria-label': title,
        checked, disabled, onChange: e => onChange(e.target.checked) }))
  }

  function RepairPolicy({ doc, isolated }) {
    const value = String(doc.stallTimeoutSec)
    const choices = stallPresets.some(([v]) => v === value) ? stallPresets
      : [...stallPresets, [value, value + ' 秒（自定义）']]
    return h('div', { className: 'yg-policy' },
      h('div', { className: 'yg-subtitle' }, h('strong', null, '自动修复'), h(SaveStatusBadge, doc.policyStatus)),
      h(PolicySwitch, { title: '无响应或报错时修复连接', help: '仅在尚未输出或交付工具时尝试。由 DSH 决定是否重试消息。',
        checked: doc.doctorEnabled, onChange: doc.handleToggleDoctor }),
      h('label', { className: 'yg-setting' },
        h('span', null, '首响应超时', h('span', { className: 'yg-help' }, '关闭自动修复后仍生效。')),
        h('select', { className: 'dsh-gpt-select', 'aria-label': '首响应超时', value, disabled: doc.networkBusy,
          onChange: e => doc.handleStallTimeoutChange(e.target.value) },
        choices.map(([v, label]) => h('option', { key: v, value: v }, label)))),
      h(PolicySwitch, { title: '独享节点异常时自动切换', help: '按优先级尝试其他节点，保留原首选节点。',
        checked: doc.clashEnabled, disabled: !doc.doctorEnabled, onChange: doc.handleToggleClash }),
      isolated && h(PolicySwitch, { title: '独享节点不可用时借用 Clash', help: '关闭后启用严格独享，无法确认节点可用时停止转发。',
        checked: doc.allowFallback, onChange: doc.handleFallback }))
  }

  function ProxyControls({ doc }) {
    const ps = doc.proxySettings
    const proxyLocked = doc.networkBusy
    const customNeedsSave = Boolean(doc.customProxyUrl || doc.savedProxyMode !== 'custom')
    const mode = proxyModes.find(([id]) => id === doc.proxyMode)
    return h('div', { 'data-section': 'standalone-proxy' },
      h('div', { className: 'yg-subtitle' }, h('strong', null, '代理模式'),
        h('span', { className: 'yg-caption' }, ps.systemProxy.enabled != null &&
          (ps.systemProxy.enabled ? '系统代理已开启' : '系统代理已关闭'))),
      h('div', { className: 'yg-modes', role: 'group', 'aria-label': '代理模式' },
        proxyModes.map(([id, label, description]) => h('button', {
          key: id, type: 'button', 'data-proxy-mode': id, title: description,
          'aria-pressed': String(doc.proxyMode === id), disabled: proxyLocked,
          onClick: () => doc.handleProxyModeChange(id),
        }, label))),
      h('div', { className: 'yg-caption' }, mode?.[2]),
      doc.proxyMode === 'custom' && h('div', { style: { display: 'grid', gap: '6px' } },
        h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' } },
          h('input', {
            type: 'password', autoComplete: 'off',
            'data-input': 'custom-proxy-url', 'aria-label': '自定义代理地址',
            value: doc.customProxyUrl,
            placeholder: doc.maskedUrl ? '留空沿用 ' + doc.maskedUrl : '例如 http://127.0.0.1:7890',
            disabled: proxyLocked,
            onChange: (e) => doc.handleCustomProxyUrlChange(e.target.value),
            onKeyDown: (e) => {
              if (e.key === 'Enter' && !e.nativeEvent?.isComposing && !proxyLocked) {
                e.preventDefault?.()
                void doc.handleSaveCustomProxy()
              }
            },
            style: {
              flex: '1 1 220px', minWidth: '160px', fontSize: '12px', padding: '5px 9px',
              borderRadius: '6px', border: '1px solid rgba(128,128,128,0.32)',
              background: 'rgba(128,128,128,0.06)', color: 'inherit',
            },
          }),
          customNeedsSave && h('span', {
            'data-badge': 'custom-proxy-dirty',
            style: {
              fontSize: '10px', padding: '2px 7px', borderRadius: '999px',
              background: 'rgba(210,153,34,0.18)', color: COLOR_WARN, fontWeight: 600, whiteSpace: 'nowrap',
            },
          }, '待保存'),
          h('button', {
            type: 'button',
            className: 'dsh-gpt-btn',
            disabled: proxyLocked,
            onClick: () => { void doc.handleTestCustomProxy() },
            style: miniButton,
          }, doc.proxyTestBusy ? '测试中…' : '测试连通'),
          h('button', {
            type: 'button',
            className: 'dsh-gpt-btn',
            disabled: proxyLocked,
            onClick: () => { void doc.handleSaveCustomProxy() },
            style: miniButton,
          }, doc.proxyBusy ? '生效中…' : '保存并生效'))),

      ps.effective.warning && h(NoticeBox, {
        notice: { kind: 'warn', text: ps.effective.warning },
      }),

      h(NoticeBox, { notice: doc.proxyNotice }))
  }

  function ClashPolicyBody({ doc }) {
    const isolated = doc.proxyMode === 'clash_isolated'
    return h('fieldset', { disabled: doc.networkBusy, 'aria-label': '代理与节点优先级',
      style: { display: 'grid', gap: '16px', minWidth: 0, margin: 0, padding: 0, border: 0 } },
      h(ProxyControls, { doc }),
      h(RepairPolicy, { doc, isolated }),
      isolated && h(NodePriority, { doc }))
  }

  function NodePriority({ doc }) {
    const { clash, proxySettings: ps, networkBusy: proxyLocked } = doc
    const isIsolatedFallback = ps.effective.fallbackUsed

    const hasLatencyData = clash.nodes.some(n => !n.disabled && !n.failed && n.delay > 0)
    const showSearch = doc.nodeOrder.length > 10
    const searchQuery = String(showSearch ? doc.nodeSearch : '').trim().toLowerCase()
    const preview = doc.orderView
    const changed = doc.viewOrder.some((name, i) => doc.nodeOrder[i] !== name)
    const applyDisabled = proxyLocked || !!searchQuery || !!doc.loadError || !changed
    const previewTip = doc.loadError ? '请先刷新节点确认当前顺序。'
      : searchQuery ? '清空搜索后可应用完整顺序。'
      : !changed ? '与当前顺序一致。' : '未修改自动切换顺序。'
    const entries = React.useMemo(() => {
      let rank = 0
      return doc.viewOrder.map((name, origIdx) => {
        const enabled = !doc.disabledSet.has(name)
        return { name, origIdx, enabled, rank: enabled ? ++rank : null }
      })
    }, [doc.viewOrder, doc.disabledSet])
    const visibleNodes = searchQuery ? entries.filter(row => row.name.toLowerCase().includes(searchQuery)) : entries
    return h('div', { className: 'yg-priority' },
        h('div', {
          style: {
            display: 'flex', justifyContent: 'space-between', alignItems: 'center',
            gap: '8px', flexWrap: 'wrap', marginBottom: '10px',
          },
        },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', minWidth: 0 } },
            h(StatusDot, { color: !clash.available ? COLOR_ERR : (isIsolatedFallback ? COLOR_WARN : COLOR_OK), size: 7 }),
            h('span', { style: { fontSize: '12px', fontWeight: 600, overflowWrap: 'anywhere' } },
              clash.available
                ? '独享节点优先级' + (clash.version ? ' · ' + clash.version : '') + (clash.mixedPort ? ' · 端口 ' + clash.mixedPort : '')
                : '插件独享内核未就绪'),

            isIsolatedFallback && h('span', {
              'data-badge': 'isolated-fallback',
              title: ps.effective.warning || undefined,
              style: {
                fontSize: '10px', padding: '2px 7px', borderRadius: '999px',
                background: 'rgba(210,153,34,0.18)', border: '1px solid rgba(210,153,34,0.45)',
                color: COLOR_WARN, fontWeight: 600,
              },
            }, '当前借用共享 Clash')),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
            h(SaveStatusBadge, doc.priorityStatus),
            h('button', {
              type: 'button',
              className: 'dsh-gpt-btn',
              disabled: doc.syncBusy,
              onClick: () => { void doc.handleSyncIsolatedNodes() },
              style: miniButton,
            }, doc.syncBusy ? '同步中…' : '同步 Clash 节点'),
            clash.available && h('button', {
              type: 'button',
              className: 'dsh-gpt-btn',
              disabled: doc.testingNodes || doc.reloadingNodes,
              onClick: doc.handleTestAllNodes,
              style: miniButton,
            }, doc.testingNodes ? '测速中…' : 'ChatGPT 测速'),
            clash.available && h('button', {
              type: 'button',
              className: 'dsh-gpt-btn',
              'data-action': 'sort-nodes-delay',
              'aria-pressed': preview === 'delay', disabled: !hasLatencyData || proxyLocked,
              title: hasLatencyData ? '预览延迟从低到高的顺序，不会自动保存' : '请先点击「ChatGPT 测速」获取延迟',
              onClick: () => doc.previewOrder('delay'),
              style: miniButton,
            }, '按延迟查看'),
            clash.available && h('button', {
              type: 'button',
              className: 'dsh-gpt-btn',
              'aria-pressed': preview === 'default', disabled: proxyLocked,
              title: '预览订阅中的默认顺序，不会自动保存',
              onClick: () => doc.previewOrder('default'),
              style: miniButton,
            }, '默认顺序'),
            h('button', {
              type: 'button',
              className: 'dsh-gpt-btn',
              disabled: doc.reloadingNodes,
              onClick: () => { void doc.handleReloadNodes() },
              style: miniButton,
            }, doc.reloadingNodes ? '刷新中…' : '刷新节点'))),

        clash.available && showSearch && h('div', {
          style: { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px', flexWrap: 'wrap' },
        },
          h('input', {
            type: 'text',
            'data-input': 'node-search', 'aria-label': '搜索节点名称',
            value: doc.nodeSearch,
            placeholder: `搜索节点名称（共 ${doc.nodeOrder.length} 个）…`,
            onChange: (e) => doc.setNodeSearch(e.target.value),
            style: {
              flex: '1 1 200px', minWidth: '140px', fontSize: '12px', padding: '4px 9px',
              borderRadius: '6px', border: '1px solid rgba(128,128,128,0.28)',
              background: 'rgba(128,128,128,0.06)', color: 'inherit',
            },
          }),
          searchQuery && h('span', { style: { fontSize: '12px', opacity: 0.62, whiteSpace: 'nowrap' } }, `匹配 ${visibleNodes.length}/${doc.nodeOrder.length}`),
          searchQuery && h('button', {
            type: 'button',
            className: 'dsh-gpt-btn',
            onClick: () => doc.setNodeSearch(''),
            style: miniButton,
          }, '清空')),

        clash.available && preview && h(NoticeBox, {
          notice: (preview === 'delay' ? '延迟预览' : '默认顺序预览') + ' · ' + previewTip,
          style: { marginBottom: '8px' },
          action: h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
            h('button', { type: 'button', className: 'dsh-gpt-btn', disabled: proxyLocked,
              onClick: () => doc.previewOrder(''), style: miniButton }, '取消预览'),
            h('button', { type: 'button', className: 'dsh-gpt-btn', disabled: applyDisabled,
              onClick: doc.applyOrder, style: miniButton }, '应用为切换顺序')),
        }),

        !clash.available
          ? h('div', { style: { fontSize: '12px', opacity: 0.65, overflowWrap: 'anywhere' } },
            '未读到独享节点，请先诊断连接或同步本机 Clash 节点。')
          : h('div', null,
            h(NodeTable, { key: preview + ':' + searchQuery, doc, visibleNodes, showSearch, searchQuery }),
            !preview && h('div', { style: { fontSize: '12px', opacity: 0.62, marginTop: '6px' } },
              searchQuery
                ? '按完整列表调整并自动保存。清空搜索后可拖动排序。'
                : '拖动或使用箭头排序，取消勾选可跳过节点。修改自动保存。')),
        doc.clashNotice && h(NoticeBox, { notice: doc.clashNotice, style: { marginTop: '8px' } }))
  }

  const grouped = n => String(n).replace(/\B(?=(?:\d{3})+$)/g, ',')
  const formatTokens = n => grouped(n) + ' token'
  function parseWindow(text) {
    const match = /^([0-9]+|[0-9]{1,3}(?:,[0-9]{3})+)\s*([km]?)$/i.exec(text.trim().replace(/，/g, ','))
    return match ? Number(match[1].replace(/,/g, '')) * ({ k: 1000, m: 1000000 }[match[2].toLowerCase()] || 1) : NaN
  }

  function ContextSection({ doc, useSessions, directories }) {
    const selectedModel = useSelectedModel(useSessions, directories)
    const [draft, setDraft] = React.useState(null)
    const saved = doc.current?.contextSettings ?? doc.info?.contextSettings
    const { mode, contextWindow, catalogMaximum, byModel } = saved || {}
    const selected = selectedModel && byModel
      ? (Object.hasOwn(byModel, selectedModel) ? byModel[selectedModel] : { model: selectedModel })
      : saved
    const { model, advertised, maximum, measured, source, compaction } = selected || {}
    // These checks only advise on the active DSH policy. No synthetic
    // capacity or automatic changes to a user's manual setting.
    const fits = n => {
      if (!compaction) return true
      const threshold = Math.floor(Math.min(n * compaction.ratio, n - compaction.headroom))
      return threshold > (compaction.retain ?? Math.floor(n * compaction.fraction))
        && n - threshold >= (compaction.summaryRoom ?? 0)
    }
    const limit = catalogMaximum ?? 10_000_000
    const presets = [64000, 128000, 200000, 256000, 272000, 400000, 500000, 512000, 800000]
      .filter(n => n <= limit && fits(n))
    if (catalogMaximum && fits(catalogMaximum) && !presets.includes(catalogMaximum)) presets.push(catalogMaximum)
    // A model switch can remove a preset while it is being edited.
    // Keep the numeric draft visible instead of showing the first option.
    const lostPreset = draft && /^\d+$/.test(draft.choice) && !presets.includes(Number(draft.choice))
    const choice = lostPreset ? 'custom' : draft?.choice ?? (mode === 'manual'
      ? presets.includes(contextWindow) ? String(contextWindow) : 'custom'
      : mode || 'auto')
    const text = lostPreset ? draft.choice : draft?.text ?? String(contextWindow ?? '')
    const value = choice === 'auto' ? null : choice === 'custom' ? parseWindow(text) : Number(choice)
    const invalid = choice !== 'ceiling' && value !== null &&
      (!Number.isSafeInteger(value) || value < 1 || value > limit)
    const locked = !saved || doc.networkBusy
    const unchanged = choice === 'ceiling' || (mode !== 'ceiling' && contextWindow === value)
    const dirty = !!draft && !unchanged
    const disabled = locked || invalid || unchanged
    const edit = patch => { doc.clearContextNotice(); setDraft({ choice, text, ...patch }) }
    const save = async target => {
      if (await doc.saveContext(target)) setDraft(null)
    }
    const controlStyle = { fontSize: '12px', padding: '5px 8px', borderRadius: '6px', minWidth: 0 }
    const label = mode === 'ceiling' ? '旧版上限' : mode === 'manual' ? '手动' : '自动'
    // The collapsed row always refers to saved settings, not a pending edit.
    const showTarget = mode === 'manual' && contextWindow && contextWindow !== advertised
    const target = showTarget ? ' ' + (contextWindow % 1000 === 0 ? contextWindow / 1000 + 'K' : formatTokens(contextWindow)) : ''
    const prefix = (source === 'estimate' ? '预估' : '') + (showTarget ? '可用' : '')
    const available = !advertised ? '等待模型信息' : [prefix, formatTokens(advertised)].filter(Boolean).join(' ')
    const summary = !saved ? doc.loadError ? '读取失败' : '读取设置'
      : (dirty ? '未保存 · 当前' : '') + label + target + ' · ' + available
    const overLimit = value && maximum && value > maximum
    let limitApplied = false
    let tip = ''
    if (invalid) tip = '请输入 1 至 ' + grouped(limit) + ' 之间的整数，可使用 K 或 M。'
    else if ((value || advertised) && !fits(Math.min(value ?? advertised, maximum ?? limit))) {
      const detail = compaction.summaryRoom ? '摘要至少需留出 ' + formatTokens(compaction.summaryRoom)
        : '预留 ' + formatTokens(compaction.headroom)
      tip = '当前窗口不足以满足 DSH 自动压缩策略（' + detail + '）。请增大窗口或调整 DSH 压缩设置。'
    }
    else if (choice === 'ceiling') tip = '旧配置只限制 DSH 上限。选择预设或自定义并保存后，Codex 会同步调整。'
    else if (overLimit) {
      limitApplied = unchanged
      tip = (model || '当前模型') + ' 最多可用 ' + formatTokens(maximum) + (unchanged ? '，已按上限生效。' : '，保存后按上限生效。')
    }
    else if (value && value < 32000) tip = '窗口较小，系统提示词和工具定义可能占满上下文。'
    else if (mode === 'manual' && unchanged && measured && measured < contextWindow) {
      tip = 'Codex 回报的可用窗口小于设定值，已按实际窗口调整。'
    }
    return h(CollapsibleSection, { id: 'context', title: '上下文窗口', summary, summaryColor: dirty ? COLOR_WARN : undefined },
      () => !saved ? h(NoticeBox, { notice: doc.loadError || (doc.info ? '请热重载 ChatGPT 插件以启用上下文设置。' : '正在读取上下文设置…') })
        : h('div', { style: { display: 'grid', gap: '9px', fontSize: '12px' } },
          h('div', { className: 'yg-context-controls' },
            h('select', {
              'aria-label': '上下文窗口', className: 'dsh-gpt-select', value: choice, disabled: locked,
              style: { ...controlStyle, flex: '1 1 140px' },
              onChange: e => edit({ choice: e.target.value }),
            },
              h('option', { value: 'auto' }, '自动（跟随模型）'),
              mode === 'ceiling' && h('option', { value: 'ceiling', disabled: true }, '旧版上限 ' + formatTokens(contextWindow)),
              presets.map(n => h('option', { key: n, value: String(n) }, n === catalogMaximum
                ? (maximum === n ? '当前模型最高' : '全部模型最高') + ' · ' + formatTokens(n) : n / 1000 + 'K')),
              h('option', { value: 'custom' }, '自定义')),
            choice === 'custom' && h('input', {
              type: 'text', 'aria-label': '自定义上下文窗口', 'aria-invalid': !!invalid,
              className: 'dsh-gpt-select', placeholder: '如 512000 或 512K',
              style: { ...controlStyle, flex: '1 1 135px' }, value: text, disabled: locked,
              onChange: e => edit({ text: e.target.value }),
              onKeyDown: e => {
                if (e.key === 'Enter' && !e.nativeEvent?.isComposing && !disabled) {
                  e.preventDefault()
                  void save(value)
                }
              },
            }),
            h('button', {
              type: 'button', className: 'dsh-gpt-btn', 'aria-label': '保存上下文窗口',
              disabled, onClick: () => save(value),
            }, doc.contextSaving ? '保存中…' : '保存并应用'),
            dirty ? h('button', {
              type: 'button', className: 'dsh-gpt-btn', disabled: locked,
              onClick: () => { setDraft(null); doc.clearContextNotice() },
            }, '撤销修改') : mode !== 'auto' && h('button', {
              type: 'button', className: 'dsh-gpt-btn', disabled: locked,
              onClick: () => save(null),
            }, '恢复自动')),
          h('div', { style: { lineHeight: 1.55, opacity: 0.72, overflowWrap: 'anywhere' } },
            model && (!overLimit || measured && measured !== maximum) && h('div', null, model,
              maximum && maximum !== advertised && !overLimit ? ' · 可用上限 ' + formatTokens(maximum) : '',
              measured && measured !== advertised && measured !== maximum ? ' · Codex 回报 ' + formatTokens(measured) : ''),
            h('div', null, '适用于所有 ChatGPT 模型。下次发送时更新，压缩由 DSH 管理。'),
            !advertised && h('div', null, '当前模型尚未出现在列表中，请刷新模型。'),
            source === 'estimate' && h('div', null, '尚未读取模型窗口，收到 Codex 回报后会校准。'),
            choice === 'custom' && !invalid && h('div', null, '目标窗口 ' + formatTokens(value))),
          tip && (limitApplied
            ? h('div', { className: 'yg-caption' }, tip)
            : h(NoticeBox, { notice: { kind: invalid ? 'error' : 'warn', text: tip } })),
          doc.contextNotice && h(NoticeBox, { notice: doc.contextNotice })))
  }

  // Adapt ChatGPT's owner-only network API to the ACP panel components.
  function useDoctorController({ data, error, retryRoute, loginRejected, diagnosisAt, check, busy: refreshing }) {
    const [info, setInfo] = React.useState(null)
    const [loadError, setLoadError] = React.useState('')
    const [slowCheck, setSlowCheck] = React.useState(null)
    const [pending, setPending] = React.useState(null)
    const [result, setResult] = React.useState(null)
    const [detailsOpen, setDetailsOpen] = React.useState(false)
    const [editing, setEditing] = React.useState(false)
    const [customProxyUrl, setCustomProxyUrl] = React.useState('')
    const [nodeSearch, setNodeSearch] = React.useState('')
    const [orderView, setOrderView] = React.useState('')
    const [dragName, setDragName] = React.useState(null)
    const [dragOverIndex, setDragOverIndex] = React.useState(null)
    const mounted = React.useRef(false)
    const readController = React.useRef(null)
    const lock = React.useRef(false)
    const reread = React.useRef(null)
    const busy = !!pending || refreshing
    const slow = refreshing && check === slowCheck && !data
    React.useEffect(() => { setDetailsOpen(false) }, [check])
    React.useEffect(() => {
      if (!refreshing) return
      const timer = window.setTimeout(() => setSlowCheck(check), 3000)
      return () => window.clearTimeout(timer)
    }, [refreshing, check])

    function readNetwork() {
      readController.current = new window.AbortController()
      return post('network', { action: 'read' }, readController.current)
    }

    async function act(action, params = {}) {
      if (!mounted.current || lock.current) return
      lock.current = true
      setPending({ action, ...params })
      if (action !== 'read') setResult(null)
      const diagnostic = action === 'diagnose' || action === 'repair'
      const change = ['save', 'select', 'sync'].includes(action)
      try {
        const next = action === 'read' ? await readNetwork() : await post('network', { action, ...params })
        if (!mounted.current && !change && !diagnostic) return
        setInfo(next)
        setLoadError('')
        if (action !== 'read' && (next.notice || action === 'priority' || action === 'policy')) {
          const failed = action === 'measure' && next.nodes?.find(n => n.name === params.node)?.failed
          setResult({ action, kind: failed ? 'warn' : 'ok', text: next.notice })
        }
        if (diagnostic) {
          setDetailsOpen(true)
          if (next.status || next.report) {
            retireRefresh()
            publish({ busy: false, data: next.status || null, error: next.status ? '' : next.report.summary,
              loginRejected: next.report?.loginRejected === true, retryRoute: false,
              diagnosisAt: next.report?.at, at: next.status ? Date.now() : 0 })
          }
        }
        // A turn can lose authentication while the badge still holds the
        // previous quota. On opening settings reconcile the two snapshots.
        const previous = snapshot.data
        if (action === 'read' && previous && next.accountEpoch != null && previous.accountEpoch != null &&
            next.accountEpoch !== previous.accountEpoch && next.sampledAt >= previous.sampledAt) {
          void refresh(true, true)
        }
        if (change) {
          setEditing(false)
          setCustomProxyUrl('')
          setNodeSearch('')
          setOrderView('')
          if (listeners.size) void refresh(true, true)
          else publish({ data: null, at: 0 })
          if (action === 'select') {
            setResult({ action, node: params.node, check: snapshot.check, kind: 'ok', text: '已切换到 ' + params.node })
          }
        }
        return next
      } catch (err) {
        if (!mounted.current) return
        const text = err.message || '操作失败，请重试。'
        if (action === 'read') setLoadError(text)
        else {
          setResult({ action, node: params.node, check: snapshot.check, kind: 'error', text })
          // Re-read the confirmed state, never retry a write.
          if (change || action === 'priority' || action === 'context') {
            try {
              setInfo(await readNetwork())
              setLoadError('')
            } catch (readError) { setLoadError(readError.message) }
          }
        }
      } finally {
        readController.current = null
        lock.current = false
        if (mounted.current) setPending(null)
      }
    }

    React.useEffect(() => {
      mounted.current = true
      void act('read')
      // The composer badge may have been subscribed long before this panel.
      if (Date.now() - snapshot.at > 60_000) void refresh()
      return () => {
        mounted.current = false
        Promise.resolve().then(() => {
          if (!mounted.current) readController.current?.abort()
        })
      }
    }, [])
    // Status can start the core or change the active node after the initial read.
    React.useEffect(() => {
      if (pending || !info || loadError || info.mode !== 'clash_isolated') return
      // Never wait for a healthy account connection to let the user choose
      // another node. Bound the follow-up reads even if startup fails.
      if ((refreshing || error) && !info.nodes?.length && !info.sharedFallback) {
        const phase = refreshing ? 'waiting' : 'failed'
        if (reread.current === phase) return
        const read = () => { reread.current = phase; void act('read') }
        if (!refreshing) { read(); return }
        const timer = setTimeout(read, 1500)
        return () => clearTimeout(timer)
      }
      reread.current = null
      if (refreshing || !data?.sampledAt || !info.sampledAt || data.sampledAt <= info.sampledAt) return
      const route = data.route
      if (!route) return
      const changed = route.fallbackUsed != null && route.fallbackUsed !== !!info.sharedFallback
      const newNode = !route.fallbackUsed && route.activeNode &&
        !info.nodes?.some(n => n.active && n.name === route.activeNode)
      if (changed || newNode || route.actual !== info.route?.actual || route.core?.port !== info.route?.core?.port) {
        void act('read')
      }
    }, [data, error, pending, refreshing, info, loadError])

    const current = data && (!info || data.sampledAt > info.sampledAt) ? data : info
    const route = current?.route || {}
    const fallbackUsed = route.fallbackUsed ?? info?.sharedFallback
    const { nodes, nodeOrder, disabledSet, byName, viewOrder } = React.useMemo(() => nodeIndex(info, orderView), [info, orderView])
    const priority = (order, disabled = disabledSet) => act('priority', { order, disabled: [...disabled] })
    const proxyMode = editing ? 'custom' : info?.mode
    const label = loadError ? '线路待确认'
      : [route.actual || data?.network, route.activeNode].filter(Boolean).join(' · ') || '线路待确认'
    const action = pending?.action
    const notice = (...actions) => actions.includes(result?.action) ? result : null
    const reload = () => act('read')
    const report = loginRejected && !current?.report?.loginRejected ? undefined : current?.report
    const connected = data && !error
    // A successful select changes the route. Only the subsequent status
    // check can confirm the login. Keep both outcomes next to the shortcut.
    const selection = result?.check === check && notice('select')
    const activeNode = !fallbackUsed && route.actual !== '不可用' &&
      (route.activeNode || nodes.find(n => n.active && !n.disabled)?.name)
    let switchNotice
    if (action === 'select') {
      switchNotice = selection?.kind === 'error'
        ? { kind: 'warn', text: selection.text + ' 正在确认当前节点…' }
        : { kind: 'info', text: '正在切换到 ' + pending.node + '…' }
    } else if (selection?.kind === 'error') {
      const confirmed = !loadError && activeNode
      if (confirmed === selection.node) {
        switchNotice = { kind: 'warn', text: '已确认当前节点为 ' + confirmed + '，保存结果待确认。请刷新检查连接。' }
      } else {
        const outcome = confirmed ? '未切换到 ' : '未能确认切换到 '
        switchNotice = { kind: 'error', text: outcome + selection.node + '。' + selection.text +
          (confirmed ? ' 当前节点：' + confirmed : '') }
      }
    } else if (selection && !fallbackUsed && (!activeNode || activeNode === selection.node)) {
      switchNotice = { kind: refreshing ? 'info' : connected ? 'ok' : 'warn', text: selection.text +
        (refreshing ? '，正在验证 ChatGPT 登录…' : connected ? '，已验证 ChatGPT 登录。' : '，ChatGPT 登录尚未确认。') }
    }
    const eligible = name => name !== activeNode && !disabledSet.has(name)
    const alternate = action !== 'select' && (slow || retryRoute) &&
      info?.mode === 'clash_isolated' && !fallbackUsed && !loadError &&
      (nodeOrder.find(name => name !== selection?.node && eligible(name)) || nodeOrder.find(eligible))
    const checking = slow ? '连接检查仍在进行，最多等待 ' + STATUS_TIMEOUT_MS / 1000 + ' 秒。可点击「立即诊断」。'
      : current?.runtime?.connected ? label + ' · 正在验证 ChatGPT 登录、模型和额度…' : '正在启动本机 Codex…'
    return {
      current, route, info, busy, alternate, networkBusy: !!pending, loadError, reload,
      report, history: current?.history || [], detailsOpen, setDetailsOpen,
      tone: error ? COLOR_ERR : !connected ? COLOR_MUTED : route.warning ? COLOR_WARN : COLOR_OK,
      previousReport: report && diagnosisAt !== report.at,
      summary: error || (connected ? route.warning || label + ' · 已通过登录验证' : checking),
      switchNotice,
      runningAction: action === 'diagnose' ? 'check' : action,
      handleRunDoctor: kind => act(kind === 'check' ? 'diagnose' : 'repair'),
      doctorNotice: notice('diagnose', 'repair'),
      contextNotice: notice('context'), contextSaving: action === 'context',
      clearContextNotice: () => { if (result?.action === 'context') setResult(null) },
      saveContext: contextWindow => act('context', { contextWindow }),
      proxySettings: {
        systemProxy: { enabled: info?.systemProxy },
        effective: { label, error: route.actual === '不可用', warning: route.warning, fallbackUsed },
      },
      proxyMode, savedProxyMode: info?.mode, maskedUrl: info?.custom, customProxyUrl,
      proxyBusy: action === 'save', proxyTestBusy: action === 'testCustom',
      proxyNotice: notice('save', 'testCustom'),
      handleProxyModeChange(mode) {
        setResult(null)
        if (mode === 'custom') return setEditing(true)
        setEditing(false)
        setCustomProxyUrl('')
        if (mode !== info.mode || route.warning || route.actual === '不可用') return act('save', { mode })
      },
      handleCustomProxyUrlChange(value) { setCustomProxyUrl(value); setResult(null) },
      handleTestCustomProxy: () => act('testCustom', { custom: customProxyUrl.trim() }),
      handleSaveCustomProxy: () => act('save', { mode: 'custom', custom: customProxyUrl.trim() }),
      policyStatus: { saving: action === 'policy', notice: notice('policy') },
      priorityStatus: { saving: action === 'priority', notice: notice('priority') },
      doctorEnabled: info?.autoRepair !== false, stallTimeoutSec: (info?.firstTimeout ?? 45000) / 1000,
      clashEnabled: info?.autoFailover !== false, allowFallback: info?.allowSharedFallback !== false,
      handleToggleDoctor: autoRepair => act('policy', { autoRepair }),
      handleStallTimeoutChange: value => act('policy', { firstTimeout: Number(value) * 1000 }),
      handleToggleClash: autoFailover => act('policy', { autoFailover }),
      handleFallback: allowSharedFallback => act('save', { mode: 'clash_isolated', allowSharedFallback }),
      clash: {
        available: nodes.length > 0, nodes,
        activeNode: !loadError && activeNode,
        version: route.core?.version, mixedPort: route.core?.port,
      },
      nodeOrder, disabledSet, byName, nodeSearch, setNodeSearch,
      dragName, setDragName, dragOverIndex, setDragOverIndex,
      syncBusy: action === 'sync', testingNodes: action === 'measureAll', reloadingNodes: action === 'read',
      testingNode: action === 'measure' ? pending.node : '',
      switchingNode: action === 'select' ? pending.node : '',
      clashNotice: switchNotice || notice('sync', 'measureAll', 'measure'),
      handleSyncIsolatedNodes: () => act('sync'),
      handleReloadNodes: () => { setResult(null); return reload() },
      handleTestAllNodes: () => act('measureAll'),
      measure: node => act('measure', { node }),
      handleSelectNode: node => act('select', { node }),
      orderView, viewOrder,
      previewOrder(mode) {
        if (result?.action === 'priority') setResult(null)
        setOrderView(mode)
      },
      async applyOrder() {
        if (orderView && await priority(viewOrder)) setOrderView('')
      },
      toggleNodeEnabled(name) {
        const disabled = new Set(disabledSet)
        if (!disabled.delete(name)) disabled.add(name)
        return priority(nodeOrder, disabled)
      },
      moveItem(from, to) {
        if (from === to || !nodeOrder[from] || !nodeOrder[to]) return
        const order = [...nodeOrder]
        order.splice(to, 0, ...order.splice(from, 1))
        return priority(order)
      },
    }
  }

  // The settings slot is at the root. Follow the main composer's own
  // directory, including switches made before the first turn or via /model.
  const mainSession = state => Object.values(state?.byId ?? {}).find(s => s.retainedBy?.mainView > 0)?.id
  const noSession = () => undefined
  function useSelectedModel(useSessions = noSession, directories) {
    const sessionId = useSessions(mainSession)
    let store
    if (sessionId && directories) {
      try { store = directories.directoryFor(sessionId).store }
      catch { /* The main session may have closed during a tab switch. */ }
    }
    const read = () => {
      const current = store?.getSnapshot().current
      return current?.provider === 'chatgpt-yulia' ? current.model : undefined
    }
    return React.useSyncExternalStore(listener => store?.subscribe(listener) ?? (() => {}), read, read)
  }

  // Serialize writes across panel mounts. Replay pending clicks over the last
  // acknowledgement so a slow response cannot undo a newer selection.
  const modelListeners = new Set()
  let modelState = { saved: null, pending: [], error: '' }
  let modelEpoch = 0, modelStopped = false
  const modelSnapshot = () => modelState
  const subscribeModels = fn => { modelListeners.add(fn); return () => modelListeners.delete(fn) }
  function publishModels(patch) {
    modelState = { ...modelState, ...patch }
    for (const fn of modelListeners) fn()
  }
  function editModels(edit) {
    if (modelStopped) return
    const idle = !modelState.pending.length
    if (!idle && edit.action === 'read') return
    publishModels({ pending: [...modelState.pending, edit], ...(idle && edit.action !== 'read' ? { error: '' } : {}) })
    if (idle) void saveModels(modelEpoch)
  }
  const modelOwner = {}
  const requestModels = edit => {
    const controller = new AbortController()
    const cancel = modelOwner.cancel = () => controller.abort()
    return post('models/visibility', edit, controller).finally(() => {
      if (modelOwner.cancel === cancel) modelOwner.cancel = null
    })
  }
  // Closing just the settings panel must not drop submitted changes. Only
  // plugin disposal invalidates an active request and its queued successors.
  function stopModels() {
    modelStopped = true
    modelEpoch++
    modelOwner.cancel?.()
    modelListeners.clear()
    modelState = { saved: null, pending: [], error: '' }
  }
  function selectionMatches(edit, state) {
    const { providers, persisted: selected } = state
    if (!Array.isArray(providers) || !providers.length || !selected) return false
    if (edit.action === 'set') {
      const ids = Object.hasOwn(selected, edit.provider) ? selected[edit.provider] : null
      return providers.includes(edit.provider) && (ids?.includes(edit.id) ?? true) === edit.visible
    }
    return providers.every(key => edit.action === 'all'
      ? !Object.hasOwn(selected, key)
      : Object.hasOwn(selected, key) && selected[key]?.length === 0)
  }
  async function saveModels(epoch) {
    while (epoch === modelEpoch && modelState.pending.length) {
      const edit = modelState.pending[0]
      let patch
      try {
        const res = await requestModels(edit)
        if (!res?.ok || !res.modelVisibility) {
          throw Object.assign(new Error(res?.error || '请热重载插件后重试。'), {
            rejected: res?.ok === false && !res.uncertain,
          })
        }
        patch = { saved: res.modelVisibility, ...(edit.action === 'read' ? { error: '' } : {}) }
      } catch (error) {
        if (epoch !== modelEpoch) return
        const message = edit.action === 'read' ? '读取模型选择失败。' : '模型选择保存失败，请刷新确认。'
        patch = { error: message + (error?.message || '') }
        // A rejected edit cannot be confirmed by a later catalog refresh.
        if (edit.action !== 'read' && !error?.rejected && !(error?.http >= 400 && error.http < 500)) {
          const latest = await requestModels({ action: 'read' }).catch(() => null)
          if (latest?.ok && latest.modelVisibility) {
            patch.saved = latest.modelVisibility
            if (selectionMatches(edit, patch.saved)) delete patch.error
          }
        }
      }
      if (epoch !== modelEpoch) return
      publishModels({ ...patch, pending: modelState.pending.slice(1) })
    }
  }

  const modelProvider = model => model.provider ?? 'chatgpt-yulia'
  function useModelVisibility(models, remote) {
    const { saved, pending, error } = React.useSyncExternalStore(subscribeModels, modelSnapshot, modelSnapshot)
    React.useEffect?.(() => {
      if (remote && modelState.error && !modelState.pending.length) editModels({ action: 'read' })
    }, [remote])
    const current = remote && (!saved || remote.revision >= saved.revision) ? remote : saved
    const allowed = new Map(Object.entries(current?.selected ?? {}).map(([key, ids]) => [key, new Set(ids)]))
    const checked = model => {
      const provider = modelProvider(model)
      let shown = allowed.get(provider)?.has(model.id) ?? true
      for (const edit of pending) {
        if (edit.action === 'all' || edit.action === 'none') shown = edit.action === 'all'
        else if (edit.action === 'set' && edit.provider === provider && edit.id === model.id) shown = edit.visible
      }
      return shown
    }
    const count = models.filter(checked).length
    return {
      count, checked, error, saving: pending.some(edit => edit.action !== 'read'), ready: !!current,
      summary: count === models.length ? models.length + ' 个模型' : '显示 ' + count + '/' + models.length + ' 个模型',
    }
  }

  function ModelActions({ visibility }) {
    React.useEffect(() => {
      const sync = () => editModels({ action: 'read' })
      sync()
      window.addEventListener?.('focus', sync)
      return () => window.removeEventListener?.('focus', sync)
    }, [])
    const button = (action, text) => h('button', {
      type: 'button', className: 'dsh-gpt-btn', style: miniButton,
      key: action, title: action === 'all' ? '自动显示现有模型和以后新增的模型' : '仅从菜单中隐藏，保留当前对话',
      disabled: !visibility.ready, onClick: () => editModels({ action }),
    }, text)
    return h('div', null,
      h('div', { className: 'yg-model-actions' },
        h('span', { role: 'status' }, !visibility.ready
          ? visibility.error ? '模型菜单设置不可用' : '正在读取模型菜单设置…'
          : visibility.saving ? '正在保存…'
          : visibility.count === 0 ? '已全部隐藏，重新勾选即可恢复。' : '勾选后显示在 DSH 模型菜单，自动保存。'),
        !visibility.ready && visibility.error
          ? h('button', { type: 'button', className: 'dsh-gpt-btn', onClick: () => editModels({ action: 'read' }) }, '重试')
          : [button('all', '全选'), button('none', '清空')]),
      visibility.error && h(NoticeBox, { notice: { kind: 'error', text: visibility.error } }))
  }

  const effortLabels = { xhigh: 'Extra', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', none: 'None' }
  function ModelRow({ model, active, visibility, multiple }) {
    const checked = visibility.checked(model)
    const provider = modelProvider(model)
    const label = multiple ? (model.providerName || provider) + ' · ' + model.name : model.name
    return h('div', { className: 'yg-model', 'data-hidden': !checked || undefined },
      h('label', { className: 'yg-model-choice' },
        h('input', { type: 'checkbox', checked, disabled: !visibility.ready,
          'aria-label': '在模型菜单中显示 ' + label,
          onChange: e => editModels({ action: 'set', provider, id: model.id, visible: e.target.checked }) }),
        h('span', null,
          h('strong', null, model.name),
          active && h('span', { 'data-current-model': model.id }, checked ? '当前' : '当前 · 已隐藏'),
          (multiple || model.id !== model.name) && h('span', { className: 'yg-model-id', style: { display: 'block' } },
            (multiple ? (model.providerName || provider) + ' · ' : '') + model.id))),
      h('div', { className: 'yg-effort' }, model.efforts?.length ? model.efforts.map(effort => {
        const isDefault = effort === model.defaultEffort
        const label = Object.hasOwn(effortLabels, effort) ? effortLabels[effort] : effort
        return h('span', { key: effort, 'data-default': isDefault || undefined,
          title: isDefault ? '上游默认思考强度（' + effort + '）' : label !== effort ? effort : undefined },
        isDefault ? label + ' · 默认' : label)
      }) : '无档位'))
  }

  function ModelsSection({ doc, data, busy, error, useSessions, directories }) {
    const selectedModel = useSelectedModel(useSessions, directories)
    const models = data?.modelDetails ?? (data?.models || []).map(name => ({ name, id: name }))
    const selected = selectedModel && models.find(m => m.id === selectedModel)
    const visibility = useModelVisibility(models, data?.modelVisibility)
    const summary = !data ? busy ? '正在读取 · Codex' : '未能读取模型'
      : visibility.summary + ' · ' + (selected ? '当前 ' + selected.name : '动态拉取 · Codex')
    return h(CollapsibleSection, {
      id: 'models', title: '模型列表', summary, summaryColor: error ? COLOR_ERR : undefined,
      action: h('button', { type: 'button', className: 'dsh-gpt-btn', onClick: () => refresh(true),
        disabled: doc.busy, style: miniButton }, busy ? '拉取中…' : '刷新模型'),
    }, () => h('div', { className: 'yg-models' },
      error && h(NoticeBox, { notice: { kind: 'error', text: error } }),
      models.length
        ? h('div', null, h(ModelActions, { visibility }),
          models.map(model => h(ModelRow, { model, key: model.id, active: model === selected, visibility })))
        : !error && h('div', { className: 'yg-caption' }, busy ? '正在读取模型…' : '暂无可用模型，请刷新模型。')))
  }

  function AccountHeader({ state, runtime, manualRefreshing, loadDoctor }) {
    useMinuteTick()
    const { busy, data, error, at } = state
    const subtitle = error ? state.loginRejected ? '请重新登录 ChatGPT' : 'ChatGPT 连接异常' : data ? '已通过 Codex 登录' :
      runtime?.connected ? '本机 Codex 已启动，正在检查 ChatGPT…' : '正在启动本机 Codex…'
    const headerTimeText = error ? at ? '上次成功 ' + shortTime(at) : '检查未通过' : ago(at)
    const manualRefresh = async () => { await refresh(true); await loadDoctor() }
    return h('header', { className: 'yg-header' },
      h('div', null,
        h('h2', null, 'ChatGPT', h('span', { className: 'yg-byline' }, 'Yulia')),
        h('span', { className: 'yg-login', role: 'status', style: error ? { color: COLOR_ERR } : undefined }, subtitle)),
      h('div', { className: 'yg-actions' },
        h('span', { className: 'yg-updated' }, headerTimeText),
        h('button', {
          type: 'button', className: 'dsh-gpt-btn', onClick: manualRefresh, disabled: manualRefreshing,
        }, h(RefreshIcon, { spinning: busy }), busy ? '刷新中…' : '刷新')))
  }

  function QuotaSection({ state, plan, manualRefreshing }) {
    useMinuteTick()
    const { busy, data, error } = state
    const windows = data?.windows || []
    const loadingQuota = !data && !error
    const hasGoodQuota = windows.length > 0
    return h('div', { 'data-section': 'quota', 'aria-busy': busy },
      h(SectionTitle, {
        action: plan && h('span', { 'data-plan': data.planType, title: 'Codex · ' + data.planType }, 'ChatGPT ' + plan),
      }, '剩余额度'),
      loadingQuota
        ? h('div', { className: 'yg-quota-note', role: 'status' }, '正在读取订阅额度…')
        : !hasGoodQuota
          ? h('div', { 'data-quota-error': 'true', className: 'yg-quota-note' },
            h('span', null, error ? state.loginRejected ? '重新登录后刷新额度。' : '连接恢复后可查看额度。'
              : '暂时读不到订阅额度，仍可尝试发送消息。'),
            !error && h('button', { type: 'button', className: 'dsh-gpt-btn', onClick: () => refresh(true),
              disabled: manualRefreshing }, manualRefreshing ? '刷新中…' : '重试读取'))
          : h('div', { 'data-quota-windows': windows.length, style: {
            gridTemplateColumns: windows.length === 1 ? 'minmax(0, 1fr)' : 'repeat(auto-fit, minmax(min(220px, 100%), 1fr))',
          } }, windows.map((w, i) => h(WindowCard, { key: i, window: w }))))
  }

  function ConnectionDetails({ doc, data, plan }) {
    const { runtime, lastRecovery, lastUsage } = doc.current || {}
    const { context, stats, lastFailure } = runtime || {}
    const { gateway } = doc.route
    // A cached response from a previous plugin version can lack counters.
    // Keep real zeros and omit fields that were not reported.
    const parts = (...items) => items.filter(Boolean).join(' · ')
    const metric = (label, value, unit = '') => Number.isFinite(value) ? label + grouped(value) + unit : ''
    const line = (label, ...items) => {
      const text = parts(...items)
      return text ? h(Line, { label }, text) : null
    }
    const input = context && Number.isFinite(context.occupied) && context.budget > 0
    const remaining = input ? 1 - context.occupied / context.budget : null
    return h('div', null,
      h(Line, { label: '通路' }, '本机 Codex app-server · ' +
        (runtime?.connected == null ? '待确认' : runtime.connected ? '已连接' : '未连接')),
      runtime?.engine && h(Line, { label: '插件内核' }, runtime.engine === 'rust' ? 'Rust · Node-API' : 'JavaScript · 兼容模式'),
      h(Line, { label: '指令' }, '使用 DSH 系统指令，隔离 Codex 个人指令和内置工具'),
      h(Line, { label: '工具' }, '由 DSH 审批、执行并回传结果'),
      h(Line, { label: '上下文' }, 'DSH 管理历史和压缩。输出上限用于估算预算，Codex 接口无法强制指定输出上限或温度。'),
      h(Line, { label: '代理' }, doc.proxySettings.effective.label),
      plan && h(Line, { label: '订阅' }, 'ChatGPT ' + plan + ' · Codex 套餐标识 ' + data.planType),
      doc.route.warning && h(NoticeBox, { notice: { kind: 'warn', text: doc.route.warning } }),
      doc.route.lastSync && line('节点同步', shortTime(doc.route.lastSync)),
      h(Line, { label: '额度' }, '通过本机 Codex 查询 ChatGPT 订阅额度'),
      h(Line, { label: '凭证' }, '复用本机 Codex 登录，重新登录请运行 codex login'),
      runtime && line('运行诊断', metric('处理中 ', runtime.active), metric('排队 ', runtime.waiting),
        metric('工具待回传 ', runtime.pendingTools)),
      runtime && line('线程', metric('已用 ', runtime.threads), metric('上限 ', runtime.maxThreads),
        metric('创建中 ', runtime.creating)),
      context && h(Line, { label: '最近上下文' }, parts(context.model, context.purpose === 'compaction' ? '摘要' : '对话',
        input && ('约 ' + grouped(context.occupied) + ' / ' + formatTokens(context.budget)),
        metric('DSH 窗口 ', context.advertised), metric('Codex 窗口 ', context.measured) || 'Codex 窗口待上报'),
        input && h('div', { title: '剩余输入预算 ' + percent(remaining) }, h(Meter, { fraction: remaining }))),
      stats && line('本次运行', metric('完成 ', stats.completed), metric('工具步骤 ', stats.toolSteps),
        metric('取消 ', stats.cancelled), metric('失败 ', stats.failed), metric('恢复尝试 ', stats.recoveries),
        metric('', stats.tokens, ' token')),
      gateway?.listening && line('本机网关', metric('活动隧道 ', gateway.active), metric('请求 ', gateway.total),
        metric('失败 ', gateway.failed)),
      lastFailure && line('最近失败', shortTime(lastFailure.at), lastFailure.code),
      lastRecovery && line('最近恢复', shortTime(lastRecovery.at), lastRecovery.code, lastRecovery.action),
      lastUsage && line('最近用量', lastUsage.model, metric('输入 ', lastUsage.inputTokens),
        metric('缓存读取 ', lastUsage.cacheReadTokens), metric('缓存写入 ', lastUsage.cacheWriteTokens),
        metric('输出 ', lastUsage.outputTokens), metric('合计 ', lastUsage.turnTokens)),
      h('div', { className: 'yg-caption', style: { marginTop: '8px' } },
        '设置保存在 ~/.dsh/dsh-gpt-yulia.local.json。热重载后，运行统计与排查日志会重置。'))
  }

  function Panel({ useSessions, directories }) {
    const state = useStatus()
    const { busy, data, error } = state
    const doc = useDoctorController(state)
    const { route, current, proxySettings: ps, loadError: doctorLoadError, reload: loadDoctor } = doc
    const runtime = current?.runtime
    const plan = planLabels.get(data?.planType)
    const logsSummary = doc.history.length + ' 条记录'
    const system = ps.systemProxy.enabled
    const clashSummary = ps.effective.label + (system == null ? '' : system ? ' · 系统代理已开' : ' · 系统代理已关')
    const connSummary = runtime?.connected == null ? '本机 Codex · 待确认' :
      runtime.connected ? '本机 Codex · 进程运行中' : '本机 Codex · 进程未连接'
    return h('div', { className: 'dsh-gpt-panel' },
      h(AccountHeader, { state, runtime, manualRefreshing: doc.busy, loadDoctor }),
      h(TopDiagnosisSection, { doc, doctorLoadError, onReloadDoctor: loadDoctor }),
      h(QuotaSection, { state, plan, manualRefreshing: doc.busy }),
      h('div', { 'data-section': 'collapsibles' },
        h(ContextSection, { doc, useSessions, directories }),

        /* Repair & diagnostic log — hidden by default */
        h(CollapsibleSection, {
          id: 'logs',
          title: '排查日志',
          summary: logsSummary,

        },
          () => doc.history.length > 0
            ? h('div', { style: { display: 'grid', gap: '6px' } },
              doc.history.map((item, i) => h('div', {
                key: `${item.at}-${i}`,
                style: {
                  display: 'grid', gridTemplateColumns: '62px 10px 1fr',
                  gap: '8px', alignItems: 'baseline', fontSize: '12px',
                  paddingTop: i === 0 ? 0 : '6px',
                  borderTop: i === 0 ? 'none' : '1px solid rgba(128,128,128,0.12)',
                },
              },
                h('span', { style: { fontSize: '12px', opacity: 0.55, fontVariantNumeric: 'tabular-nums' } }, shortTime(item.at)),
                h(StatusDot, { color: item.ok ? COLOR_OK : COLOR_ERR, size: 7 }),
                h('span', { style: { opacity: 0.88, minWidth: 0, overflowWrap: 'anywhere' } }, item.summary || item.rootCause))))
            : h('div', { style: { fontSize: '12px', opacity: 0.6 } }, '暂无诊断或自动修复记录。')),

        /* Proxy, policy & Clash node priority — hidden by default */
        h(CollapsibleSection, {
          id: 'clash',
          title: '代理与节点优先级',
          summary: clashSummary,
          summaryColor: ps?.effective?.error ? COLOR_ERR : (ps?.effective?.fallbackUsed ? COLOR_WARN : undefined),

        }, doc.info ? h(ClashPolicyBody, { doc })
          : h(NoticeBox, { notice: doctorLoadError || '正在读取代理设置…' })),

        h(ModelsSection, { doc, data, busy, error, useSessions, directories }),

        h(CollapsibleSection, {
          id: 'connection', title: '连接与安全详情', summary: connSummary,
          summaryColor: route.warning || error ? COLOR_WARN : undefined,
        }, h(ConnectionDetails, { doc, plan, data }))))
  }

  /* ---------------- composer badge & shared styles ---------------- */
  const STYLE_ID = 'dsh-gpt-quota-badge-style'
  const STYLE_CSS = `
@keyframes dsh-gpt-spin { to { transform: rotate(360deg) } }
.dsh-gpt-badge {
display: inline-flex; align-items: center; gap: 5px; font-size: 12px; line-height: 1.4; padding: 2px 6px;
border-radius: 6px; border: none; background: transparent; color: inherit;
opacity: .8; white-space: nowrap; font-variant-numeric: tabular-nums; cursor: pointer;
}
.dsh-gpt-badge:hover:not(:disabled) { opacity: 1; background: #80808024 }
.dsh-gpt-badge[data-busy="true"] { cursor: progress }
.dsh-gpt-spin { animation: dsh-gpt-spin .85s linear infinite; transform-origin: center }
.dsh-gpt-panel {
container-type: inline-size; width: 100%; max-width: 720px; min-width: 0;
font: 13px/1.5 "Microsoft YaHei UI",system-ui,sans-serif;
font-variant-numeric: tabular-nums; color: inherit; text-align: start;
--yg-dim: color-mix(in srgb, currentColor 71%, transparent);
--yg-line: color-mix(in srgb, currentColor 10%, transparent);
--yg-hover: color-mix(in srgb, currentColor 6%, transparent);
--yg-tint: color-mix(in srgb, currentColor 3%, transparent);
--yg-ok: var(--dsh-color-success, light-dark(#007458,#5edbb3));
--yg-warn: var(--dsh-color-warning, light-dark(#925200,#f8be66));
--yg-err: var(--dsh-color-danger, light-dark(#b83430,#ff958c));
--yg-info: var(--dsh-color-info, light-dark(#185ca4,#93c5ff));
}
.dsh-gpt-panel *, .dsh-gpt-panel *::before, .dsh-gpt-panel *::after { box-sizing: border-box }
.dsh-gpt-panel :where(button, input, select) { font: inherit; color: inherit; margin: 0 }
.dsh-gpt-panel button:not(:disabled), .dsh-gpt-panel select:not(:disabled) { cursor: pointer }
.dsh-gpt-panel :is(button,input,select):focus-visible, .dsh-gpt-badge:focus-visible {
outline: 2px solid var(--yg-info, Highlight); outline-offset: 2px
}
.dsh-gpt-panel .dsh-gpt-btn {
display: inline-flex; align-items: center; justify-content: center; gap: 5px;
font-size: 12px; line-height: 1.5; white-space: nowrap; padding: 5px 11px;
color: inherit; background: var(--yg-hover); border: 1px solid transparent; border-radius: 8px;
}
.dsh-gpt-panel .dsh-gpt-btn:hover:not(:disabled) { background-color: color-mix(in srgb, currentColor 11%, transparent) }
.dsh-gpt-panel .dsh-gpt-btn:active:not(:disabled) { background-color: color-mix(in srgb, currentColor 17%, transparent) }
.dsh-gpt-panel .dsh-gpt-btn:disabled { cursor: default; opacity: .44 }
.dsh-gpt-panel .dsh-gpt-select {
background: var(--yg-tint); color: inherit; border: 1px solid var(--yg-line); min-height: 30px;
}
.dsh-gpt-panel .dsh-gpt-select option { background: var(--dsh-surface-elevated, Canvas); color: var(--dsh-text-primary, CanvasText) }
.dsh-gpt-panel .yg-header, .dsh-gpt-panel .yg-section-title, .dsh-gpt-panel .yg-quota-note,
.dsh-gpt-panel .yg-model { display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap }
.dsh-gpt-panel .yg-header > :first-child { flex: 1 1 140px; min-width: 0 }
.dsh-gpt-panel h2, .dsh-gpt-panel h3 { color: inherit; line-height: 1.35; margin: 0; font-weight: 600 }
.dsh-gpt-panel h2 { font-size: 21px; letter-spacing: -.035em }
.dsh-gpt-panel .yg-byline { font-size: 14px; letter-spacing: -.015em; margin-left: 8px; color: var(--yg-dim); font-weight: 400 }
.dsh-gpt-panel .yg-login { display: block; margin-top: 3px; color: var(--yg-dim); font-size: 12px; overflow-wrap: anywhere }
.dsh-gpt-panel .yg-updated { font-size: 12px; color: var(--yg-dim) }
.dsh-gpt-panel .yg-actions { display: flex; align-items: center; gap: 10px }
.dsh-gpt-panel .yg-section-title { margin: 20px 0 9px }
.dsh-gpt-panel .yg-diagnosis-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap }
.dsh-gpt-panel h3 { font-size: 14px }
.dsh-gpt-panel .yg-diagnosis, .dsh-gpt-panel .yg-window, .dsh-gpt-panel .yg-quota-note,
.dsh-gpt-panel [data-section=collapsibles] { background: var(--yg-tint); border: 1px solid var(--yg-line); border-radius: 13px }
.dsh-gpt-panel .yg-diagnosis { display: grid; gap: 10px; padding: 11px 14px }
.dsh-gpt-panel .yg-health { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; font-size: 12px }
.dsh-gpt-panel .yg-health > :first-child { flex: 1 1 170px; display: flex; align-items: center; gap: 9px; min-width: 0; overflow-wrap: anywhere }
.dsh-gpt-panel .yg-health > :last-child:not(:first-child) { display: flex; align-items: center; gap: 10px; margin-left: auto }
.dsh-gpt-panel .yg-health button, .dsh-gpt-panel .yg-side-action button { background: transparent; color: var(--yg-info) }
.dsh-gpt-panel .yg-layer { display: grid; grid-template-columns: 8px minmax(70px, 24%) 1fr; gap: 10px; align-items: baseline; font-size: 12px; overflow-wrap: anywhere }
.dsh-gpt-panel [data-plan] { font-size: 12px; font-weight: 600; color: var(--yg-dim) }
.dsh-gpt-panel .yg-quota-note { padding: 14px 16px; font-size: 12px }
.dsh-gpt-panel [data-quota-windows] { display: grid; gap: 10px }
.dsh-gpt-panel .yg-window {
padding: 15px 17px; display: grid; align-items: center;
grid-template-columns: minmax(0, 1fr) auto; gap: 4px 12px; font-size: 12px
}
.dsh-gpt-panel .yg-period { color: var(--yg-dim); font-size: 13px }
.dsh-gpt-panel .yg-value { grid-area: 1 / 2 / 3; font-size: 31px; font-weight: 600; line-height: 1.1; letter-spacing: -.045em }
.dsh-gpt-panel .yg-reset { grid-area: 2 / 1; color: var(--yg-dim); overflow-wrap: anywhere }
.dsh-gpt-panel .yg-meter { height: 5px; background: var(--yg-line); border-radius: 9px; overflow: hidden }
.dsh-gpt-panel .yg-meter > div { height: 100%; border-radius: inherit }
.dsh-gpt-panel .yg-window .yg-meter { grid-column: 1 / -1; margin-top: 10px }
.dsh-gpt-panel :not([data-quota-windows="1"])[data-quota-windows] .yg-value { grid-row: 1; font-size: 26px }
.dsh-gpt-panel :not([data-quota-windows="1"])[data-quota-windows] .yg-reset { grid-column: 1 / -1 }
.dsh-gpt-panel [data-section=collapsibles] { margin-top: 20px }
.dsh-gpt-panel [data-collapsible] + [data-collapsible] { border-top: 1px solid var(--yg-line) }
.dsh-gpt-panel .yg-disclosure { display: flex; align-items: center; border-radius: 10px; position: relative; padding-right: 33px }
.dsh-gpt-panel .yg-disclosure:hover { background: var(--yg-tint) }
.dsh-gpt-panel .dsh-gpt-collapse-btn {
flex: 1; min-width: 0; min-height: 49px; display: grid;
grid-template-columns: 18px auto minmax(0, 1fr); align-items: center; gap: 10px;
color: inherit; border: 0; background: transparent; text-align: left;
padding: 10px 4px 10px 15px; border-radius: 10px; font-size: 13px;
}
.dsh-gpt-panel .dsh-gpt-collapse-btn:focus-visible { outline-offset: -2px }
.dsh-gpt-panel .dsh-gpt-collapse-btn > svg { opacity: .8 }
.dsh-gpt-panel .dsh-gpt-collapse-btn > svg:last-child { opacity: .52 }
.dsh-gpt-panel .dsh-gpt-collapse-btn[aria-expanded=true] > svg:last-child { transform: rotate(90deg) }
.dsh-gpt-panel .yg-disclosure-label { font-weight: 600 }
.dsh-gpt-panel .yg-disclosure-summary { min-width: 0; text-align: right; color: var(--yg-dim);
font-size: 12px; text-overflow: ellipsis; overflow: hidden; white-space: nowrap }
.dsh-gpt-panel .yg-detail { padding: 2px 15px 16px; overflow-wrap: anywhere; font-size: 12px }
.dsh-gpt-panel .yg-pair { display: grid; grid-template-columns: min(27%, 82px) minmax(0,1fr); gap: 10px; padding: 5px 0; font-size: 12px }
.dsh-gpt-panel .yg-pair > span:first-child, .dsh-gpt-panel .yg-caption,
.dsh-gpt-panel .yg-model-id { color: var(--yg-dim) }
.dsh-gpt-panel .yg-caption { margin-bottom: 7px }
.dsh-gpt-panel .yg-model-actions { display: flex; align-items: center; gap: 6px; margin-bottom: 8px }
.dsh-gpt-panel .yg-model-actions > span { flex: 1; min-width: 0; color: var(--yg-dim); overflow-wrap: anywhere }
.dsh-gpt-panel .yg-model-actions button { flex: none; white-space: nowrap }
.dsh-gpt-panel .yg-model-choice { display: flex; align-items: center; gap: 10px; min-width: 0; flex: 1 1 158px; cursor: pointer; overflow-wrap: anywhere }
.dsh-gpt-panel .yg-model-choice input { margin: 0; flex: none; width: 15px; height: 15px; cursor: pointer; accent-color: var(--yg-info) }
.dsh-gpt-panel .yg-model-choice input:focus-visible { outline: 2px solid var(--yg-info); outline-offset: 3px }
.dsh-gpt-panel .yg-model[data-hidden] strong, .dsh-gpt-panel .yg-model[data-hidden] .yg-effort { color: var(--yg-dim) }
.dsh-gpt-panel .yg-model { padding: 10px 0; border-top: 1px solid var(--yg-line) }
.dsh-gpt-panel .yg-model:last-child { padding-bottom: 0 }
.dsh-gpt-panel .yg-model strong { font-size: 13px; font-weight: 600 }
.dsh-gpt-panel [data-current-model] { margin-left: 8px; font-weight: 600; color: var(--yg-ok) }
.dsh-gpt-panel .yg-effort { display: flex; flex-wrap: wrap; gap: 4px; font-size: 12px }
.dsh-gpt-panel .yg-effort > span { padding: 2px 7px; background: var(--yg-hover); border-radius: 6px }
.dsh-gpt-panel .yg-effort [data-default] { color: var(--yg-info); background: color-mix(in srgb, currentColor 11%, transparent) }
.dsh-gpt-panel .dsh-gpt-node-row {
display: grid; grid-template-columns: 12px 32px 14px minmax(0, 1fr) auto auto;
align-items: center; gap: 7px; padding: 5px 7px; border-radius: 8px; border: 1px solid transparent;
min-width: 0; min-height: 41px; font-size: 12px; background: var(--yg-tint);
}
.dsh-gpt-panel .dsh-gpt-node-row[draggable=true] { cursor: grab }
.dsh-gpt-panel .dsh-gpt-node-row:hover { background: var(--yg-hover) }
.dsh-gpt-panel .dsh-gpt-node-row[data-skipped] { opacity: .64 }
.dsh-gpt-panel .dsh-gpt-node-row[data-active] {
background: color-mix(in srgb, var(--yg-ok) 9%, transparent); border-color: color-mix(in srgb, var(--yg-ok) 33%, transparent)
}
.dsh-gpt-panel .dsh-gpt-node-row[data-drag-over] { border-color: var(--yg-ok) }
.dsh-gpt-panel .dsh-gpt-node-row[data-dragging] { border: 1px dashed var(--yg-info); opacity: .7 }
.dsh-gpt-panel .yg-grip {
width: 10px; height: 15px; background: radial-gradient(currentColor 1px, transparent 1.3px) 0 0 / 5px 5px;
opacity: .42; user-select: none
}
.dsh-gpt-panel [draggable=false] .yg-grip { visibility: hidden }
.dsh-gpt-panel .yg-rank { color: var(--yg-dim); font-size: 12px; text-align: center }
.dsh-gpt-panel .dsh-gpt-node-row input { accent-color: var(--yg-ok); margin: 0 }
.dsh-gpt-panel .yg-node-name { display: flex; align-items: center; gap: 6px; min-width: 0 }
.dsh-gpt-panel .yg-node-name > :first-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap }
.dsh-gpt-panel .yg-current { color: var(--yg-ok); font-size: 12px; font-weight: 600; flex: none }
.dsh-gpt-panel .dsh-gpt-node-type { white-space: nowrap; font-size: 12px; color: var(--yg-dim); max-width: 75px;
overflow: hidden; text-overflow: ellipsis; flex: none }
.dsh-gpt-panel .yg-latency { font-size: 12px; background: transparent; border: 0; text-align: right; min-width: 44px; padding: 4px 0 }
.dsh-gpt-panel .yg-latency:not(:disabled):hover { text-decoration: underline }
.dsh-gpt-panel .dsh-gpt-node-actions { display: flex; align-items: center; gap: 3px }
.dsh-gpt-panel .dsh-gpt-node-actions button { padding: 3px 7px; min-height: 26px; border-radius: 6px }
.dsh-gpt-panel .dsh-gpt-node-actions button[data-move] { position: relative; padding: 0; width: 25px; color: inherit; background: transparent }
.dsh-gpt-panel .dsh-gpt-node-actions [data-move]::before {
content: ""; width: 7px; height: 7px; border-top: 1.5px solid; border-left: 1.5px solid;
transform: translateY(2px) rotate(45deg);
}
.dsh-gpt-panel .dsh-gpt-node-actions [data-move=down]::before { transform: translateY(-2px) rotate(225deg) }
.dsh-gpt-panel .dsh-gpt-node-actions [data-move=top]::after { content: ""; position: absolute; width: 10px; top: 6px; border-top: 1.5px solid }
.dsh-gpt-panel [data-node-list][data-compact] .dsh-gpt-node-row { grid-template-columns: 12px 32px 14px minmax(0, 1fr) auto; gap: 4px; min-height: 71px }
.dsh-gpt-panel [data-node-list][data-compact] .dsh-gpt-node-actions { grid-column: 1 / -1; justify-content: flex-end }
.dsh-gpt-panel [data-node-list][data-compact] .dsh-gpt-node-type { display: none }

@container (max-width: 445px) {
.dsh-gpt-panel .yg-diagnosis-actions { width: 100% }
.dsh-gpt-panel .yg-diagnosis-actions button { flex: 1 0 auto; padding-inline: 7px }
.dsh-gpt-panel .dsh-gpt-collapse-btn { grid-template-columns: 18px minmax(0, 1fr); gap: 2px 9px; padding-left: 12px }
.dsh-gpt-panel .yg-disclosure-summary { grid-area: 2 / 2; text-align: left; white-space: normal; overflow-wrap: anywhere }
.dsh-gpt-panel .yg-detail { padding: 2px 12px 14px }
.dsh-gpt-panel .yg-actions { flex-direction: column-reverse; align-items: end; gap: 3px }
.dsh-gpt-panel .yg-layer { grid-template-columns: 8px minmax(0,1fr); gap: 2px 8px }
.dsh-gpt-panel .yg-layer > :last-child { grid-column: 2 }
.dsh-gpt-panel .yg-diagnosis { padding: 10px 12px }
.dsh-gpt-panel .yg-window { padding: 12px }
.dsh-gpt-panel .yg-value { grid-row: 1; font-size: 26px }
.dsh-gpt-panel .yg-reset { grid-column: 1 / -1 }
}
.dsh-gpt-panel .dsh-gpt-collapse-btn > svg:last-child { position: absolute; top: calc(50% - 7px); right: 14px }
.dsh-gpt-panel [data-section=standalone-proxy], .dsh-gpt-panel .yg-policy { display: grid; gap: 10px }
.dsh-gpt-panel .yg-subtitle { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap }
.dsh-gpt-panel .yg-modes { display: flex; flex-wrap: wrap; gap: 3px; background: var(--yg-hover); padding: 3px; border-radius: 10px }
.dsh-gpt-panel [data-proxy-mode] {
color: var(--yg-dim); background: transparent; border: none; border-radius: 7px;
font-size: 12px; min-height: 30px; padding: 4px 7px; flex: 1 0 auto;
}
.dsh-gpt-panel [data-proxy-mode]:hover { color: inherit; background: var(--yg-hover) }
.dsh-gpt-panel [data-proxy-mode][aria-pressed=true] {
color: inherit; background: light-dark(#fff,#595a60); box-shadow: 0 1px 3px #0001; font-weight: 600
}
.dsh-gpt-panel fieldset:disabled .yg-modes { opacity: .65 }
.dsh-gpt-panel [data-section=standalone-proxy] .yg-caption { margin-bottom: 0 }
.dsh-gpt-panel .yg-policy, .dsh-gpt-panel .yg-priority { border-top: 1px solid var(--yg-line); padding-top: 14px }
.dsh-gpt-panel .yg-setting { display: flex; align-items: center; justify-content: space-between; gap: 14px; cursor: pointer }
.dsh-gpt-panel .yg-help { display: block; color: var(--yg-dim); font-size: 12px; margin-top: 1px }
.dsh-gpt-panel .yg-setting select { font-size: 12px; padding: 3px 6px; border-radius: 7px }
.dsh-gpt-panel .yg-setting[data-disabled] { opacity: .58; cursor: default }
.dsh-gpt-panel .yg-switch {
flex: none; appearance: none; border-radius: 12px; width: 33px; height: 20px; cursor: pointer;
background: color-mix(in srgb, currentColor 25%, transparent); margin: 0; padding: 3px; border: none;
}
.dsh-gpt-panel .yg-switch:checked { background: light-dark(#078466,#34b795) }
.dsh-gpt-panel .yg-switch::before { content: ""; display: block; width: 14px; height: 14px; border-radius: 50%; background: white; box-shadow: 0 1px 2px #0002 }
.dsh-gpt-panel .yg-switch:checked::before { transform: translateX(13px) }
.dsh-gpt-panel .yg-switch:disabled { cursor: default }
@media (forced-colors: active) {
.dsh-gpt-panel .yg-switch { appearance: auto }
.dsh-gpt-panel .yg-switch::before { display: none }
.dsh-gpt-panel [data-proxy-mode][aria-pressed=true] { outline: 2px solid Highlight }
}
.dsh-gpt-panel .yg-context-controls { display: flex; gap: 7px; align-items: center; flex-wrap: wrap }
@container (max-width: 390px) {
.dsh-gpt-panel .yg-context-controls .dsh-gpt-select { flex-basis: 100% !important }
.dsh-gpt-panel .yg-modes { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)) }
.dsh-gpt-panel [data-proxy-mode]:last-child { grid-column: 1 / -1 }
}
@media (prefers-reduced-motion:no-preference) {
.dsh-gpt-panel button, .dsh-gpt-panel .yg-disclosure { transition: background-color 110ms ease }
.dsh-gpt-panel .dsh-gpt-collapse-btn > svg:last-child { transition: transform 130ms ease }
.dsh-gpt-panel .yg-meter > div { transition: width 160ms ease }
}
@media (prefers-reduced-motion:reduce) { .dsh-gpt-spin { animation: none } }
`

  // Hot reload can install the replacement before disposing the old scope.
  // Share a single style element until both the panel and badge are retired.
  const styleOwners = Symbol.for('dsh-gpt-yulia.styleOwners')
  function installStyles() {
    if (typeof document === 'undefined' || !document.head) return () => {}
    let style = document.getElementById(STYLE_ID)
    if (!style?.[styleOwners]) {
      // Older clients remove their own element unconditionally on unload.
      style?.remove()
      style = document.createElement('style')
      style.id = STYLE_ID
      style[styleOwners] = new Set()
      document.head.appendChild(style)
    }
    if (style.textContent !== STYLE_CSS) style.textContent = STYLE_CSS
    const owner = Symbol()
    style[styleOwners].add(owner)
    return () => {
      if (style[styleOwners].delete(owner) && !style[styleOwners].size) style.remove()
    }
  }

  function RefreshIcon({ spinning = false }) {
    return h('svg', {
      width: 12,
      height: 12,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.6,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
      className: spinning ? 'dsh-gpt-spin' : undefined,
      style: { flexShrink: 0, opacity: spinning ? 0.95 : 0.6 },
    },
      h('path', { d: 'M13.5 8a5.5 5.5 0 1 1-1.45-3.72' }),
      h('path', { d: 'M13.5 2.5v2.8h-2.8' }),
    )
  }

  return {
    Panel, Badge,
    setup(ctx) {
      modelStopped = false
      if (ctx.effect) ctx.effect(() => {
        const remove = installStyles()
        return () => {
          stopModels()
          retireRefresh()
          snapshot = emptyStatus
          listeners.clear()
          minuteListeners.clear()
          if (timer != null) window.clearInterval(timer)
          if (minuteTimer != null) window.clearInterval(minuteTimer)
          timer = minuteTimer = null
          remove()
        }
      })
      else installStyles()
    },
  }
}
