// A single snapshot feeds the settings header and all open composers.
// Provider payloads, credentials and model lists stay in the respective clients.
const keys = ['gpt', 'acp']
const pollDelays = [500, 1000, 1500, 1500, 1500, 2000, 3000, 4000]

export function createStore(createClient) {
  const listeners = new Set()
  let state = { providers: null, clients: {}, interrupted: {}, pending: '', error: '' }
  let job, stopped = false, retry, polls = 0, failures = 0, dirty = false
  const event = 'dsh-yulia.provider-change'
  const publish = patch => {
    if (stopped) return
    state = { ...state, ...patch }
    for (const listener of listeners) listener()
  }
  // A tab switch keeps the client alive. Replacing the adapter retires
  // in-flight reads, aliases, model revisions and the previous account.
  function reconcile(providers) {
    const clients = { ...state.clients }
    const interrupted = { ...state.interrupted }
    for (const key of keys) {
      const next = providers[key]
      const prev = state.providers?.[key]
      if (next.active && prev?.active && next.instance === prev.instance &&
          next.names.length === prev.names.length && next.names.every((name, i) => name === prev.names[i])) continue
      if (clients[key]) {
        if (clients[key].saving()) interrupted[key] = true
        clients[key].dispose()
        delete clients[key]
      }
      if (next.active && createClient) clients[key] = createClient(key, !prev, next.instance)
    }
    return { clients, interrupted }
  }
  const invalidate = () => {
    if (job) dirty = true
    else refresh()
  }
  const storage = e => { if (e.key === event) invalidate() }
  const poll = () => run({ action: 'read' })
  const refresh = () => {
    polls = failures = 0
    return poll()
  }
  function run(body) {
    if (stopped || job) return
    const writing = body.action === 'set'
    const ctl = job = new AbortController()
    window.clearTimeout(retry)
    const timeout = window.setTimeout(() => ctl.abort(), 12000)
    if (writing) {
      polls = failures = 0
      publish({ pending: body.provider, error: '', errorProvider: '' })
    }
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
      if (!data?.providers || !keys.every(key => {
        const provider = data.providers[key]
        return typeof provider?.enabled === 'boolean' && typeof provider.active === 'boolean' && Array.isArray(provider.names)
      })) throw Error('missing state')
      const error = data.ok && response.ok ? '' : data.error || '请重新读取订阅状态。'
      failures = 0
      const pending = !data.readOnly && Object.values(data.providers).some(p =>
        p.changing || p.waiting || (p.enabled && !p.active && !p.error))
      if (!pending) polls = 0
      const delayed = pending && polls >= pollDelays.length
      publish({ ...reconcile(data.providers), providers: data.providers, delayed, readOnly: !!data.readOnly,
        error, errorProvider: writing && !data.readOnly ? body.provider : '' })
      if (writing && !error) {
        try { window.localStorage.setItem(event, String(Date.now())) } catch { /* storage unavailable */ }
      }
      // An activation can legitimately report 409 while waiting for a
      // dependency. Poll state only, never repeat the user's write.
      if (pending && !delayed) retry = window.setTimeout(poll, pollDelays[polls++])
    }).catch(() => {
      if (stopped || job !== ctl) return
      publish({ errorProvider: writing ? body.provider : '', error: writing ? '未收到切换结果，请刷新确认。' : '暂时无法读取订阅状态。' })
      if (failures++ < 2) retry = window.setTimeout(poll, 1000 * failures)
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
    poll,
    acknowledge(provider) {
      publish({ interrupted: { ...state.interrupted, [provider]: false } })
    },
    change(provider, enabled) {
      if (state.pending || stopped || state.readOnly || state.providers?.[provider]?.changing) return
      if (!enabled && state.clients[provider]?.saving()) return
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
        if (stopped) return
        stopped = true
        window.removeEventListener?.('focus', invalidate)
        window.removeEventListener?.('storage', storage)
        window.clearTimeout(retry)
        job?.abort()
        listeners.clear()
        for (const client of Object.values(state.clients)) client.dispose()
      }
    },
  }
}
