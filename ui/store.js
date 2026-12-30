// A single snapshot feeds the settings header and all open composers.
// Provider payloads, credentials and model lists stay in the respective clients.
export function createStore() {
  const listeners = new Set()
  let state = { providers: null, pending: '', error: '' }
  let job, stopped = false, retry, attempts = 0, dirty = false
  const event = 'dsh-yulia.provider-change'
  const publish = patch => {
    if (stopped) return
    state = { ...state, ...patch }
    for (const listener of listeners) listener()
  }
  const invalidate = () => {
    if (job) dirty = true
    else refresh()
  }
  const storage = e => { if (e.key === event) invalidate() }
  const refresh = () => run({ action: 'read' })
  function run(body) {
    if (stopped || job) return
    const writing = body.action === 'set'
    const ctl = job = new AbortController()
    window.clearTimeout(retry)
    const timeout = window.setTimeout(() => ctl.abort(), 12000)
    if (writing) publish({ pending: body.provider, error: '', errorProvider: '' })
    // Some embedded fetch implementations only honor abort before the first
    // byte. Bound the response body as well, even when the webview ignores it.
    const cancelled = new Promise((_, reject) => {
      ctl.signal.addEventListener('abort', () => reject(Error('cancelled')), { once: true })
    })
    const request = async () => {
      const response = await fetch('/api/dsh-yulia/providers', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body), signal: ctl.signal, cache: 'no-store',
      })
      return { response, data: await response.json() }
    }
    return Promise.race([request(), cancelled]).then(({ response, data }) => {
      if (stopped || job !== ctl) return
      if (ctl.signal.aborted) throw Error('timeout')
      if (!data?.providers || !['gpt', 'acp'].every(key => {
        const provider = data.providers[key]
        return typeof provider?.enabled === 'boolean' && typeof provider.active === 'boolean' && Array.isArray(provider.names)
      })) throw Error('missing state')
      const error = data.ok && response.ok ? '' : data.error || '请重新读取订阅状态。'
      publish({ providers: data.providers, readOnly: !!data.readOnly, error, errorProvider: writing && !data.readOnly ? body.provider : '' })
      if (writing && !error) {
        try { window.localStorage.setItem(event, String(Date.now())) } catch { /* storage unavailable */ }
      }
      if (!error && Object.values(data.providers).some(p => p.changing || p.enabled && !p.active && !p.error)) {
        if (attempts++ < 4) retry = window.setTimeout(refresh, 500 * attempts)
      } else attempts = 0
    }).catch(() => {
      if (stopped || job !== ctl) return
      publish({ errorProvider: writing ? body.provider : '', error: writing ? '未收到切换结果，请刷新确认。' : '暂时无法读取订阅状态。' })
      if (attempts++ < 2) retry = window.setTimeout(refresh, 1000 * attempts)
    }).finally(() => {
      window.clearTimeout(timeout)
      if (job !== ctl) return
      job = undefined
      if (writing) publish({ pending: '' })
      if (dirty && !stopped) {
        dirty = false
        refresh()
      }
    })
  }
  return {
    get: () => state,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    refresh,
    change(provider, enabled) {
      if (state.pending || stopped || state.readOnly) return
      // Never let a previous status poll overtake the result of a click.
      job?.abort()
      job = undefined
      return run({ action: 'set', provider, enabled })
    },
    start() {
      window.addEventListener?.('focus', invalidate)
      window.addEventListener?.('storage', storage)
      refresh()
      return () => {
        stopped = true
        window.removeEventListener?.('focus', invalidate)
        window.removeEventListener?.('storage', storage)
        window.clearTimeout(retry)
        job?.abort()
        listeners.clear()
      }
    },
  }
}
