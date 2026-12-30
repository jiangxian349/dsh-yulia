// Keep discovery and explicit calls intact. Only DSH's picker catalog is filtered.
// No entry means automatic discovery. An empty list deliberately hides every model.
function decode(raw) {
  const map = new Map()
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [provider, ids] of Object.entries(raw)) {
      if (Array.isArray(ids) && ids.every(id => typeof id === 'string')) map.set(provider, new Set(ids))
    }
  }
  return map
}

function encode(map) {
  return Object.fromEntries([...map].map(([key, ids]) => [key, [...ids]]))
}

function same(a, b) {
  return a === b || (a && b && a.size === b.size && [...a].every(id => b.has(id)))
}

export class ModelVisibility {
  constructor({ initial, catalog, read, commit, save, notify, stopped }) {
    this.catalog = catalog
    this.read = read
    this.commit = commit
    this.save = save
    this.notify = notify
    this.stopped = stopped
    this.revision = Date.now()
    this.selected = decode(initial)
  }

  allows(provider, id) {
    return this.selected.get(provider)?.has(id) ?? true
  }

  hidden(provider) {
    return this.selected.get(provider)?.size === 0
  }

  snapshot() {
    const selected = []
    if (!this.selected.size) return { revision: this.revision, selected: {} }
    for (const [provider, ids] of this.catalog()) {
      const allowed = this.selected.get(provider)
      if (allowed) selected.push([provider, ids.filter(id => allowed.has(id))])
    }
    return { revision: this.revision, selected: Object.fromEntries(selected) }
  }

  // Only acknowledge a change after the file transaction succeeds. A second
  // window can change this file while the current panel still has an old view.
  accept(next, catalog) {
    const changed = [...catalog.keys()].filter(key => !same(this.selected.get(key), next.get(key)))
    this.selected = next
    if (changed.length) {
      this.revision = Math.max(this.revision + 1, Date.now())
      for (const key of changed) this.notify(key)
    }
  }

  update({ action, provider, id, visible } = {}) {
    if (this.stopped()) return { ok: false, error: '插件已卸载，请重新打开设置。' }
    const catalog = this.catalog()
    if (action === 'read') {
      try {
        if (this.read) this.accept(decode(this.read()), catalog)
      } catch {
        return { ok: false, error: '无法读取模型选择，请检查本地配置文件。' }
      }
      // A filtered catalog cannot prove whether a temporarily absent model
      // was deselected. Read-back after a lost reply needs the committed ids.
      const providers = [...catalog.keys()]
      const persisted = encode([...this.selected].filter(([key]) => catalog.has(key)))
      return { ok: true, modelVisibility: { ...this.snapshot(), providers, persisted } }
    }
    if (!['set', 'all', 'none'].includes(action)) return { ok: false, error: '无效的模型选择操作。' }
    if (action === 'set' && (typeof visible !== 'boolean' || typeof id !== 'string' || !catalog.get(provider)?.includes(id))) {
      return { ok: false, error: '模型列表已变化，请刷新模型后重试。' }
    }
    let next
    const apply = raw => {
      next = decode(raw)
      if (action === 'set') {
        if ((next.get(provider)?.has(id) ?? true) === visible) return raw
        const ids = next.get(provider) ?? new Set(catalog.get(provider))
        if (visible) ids.add(id)
        else ids.delete(id)
        next.set(provider, ids)
      } else {
        for (const key of catalog.keys()) {
          if (action === 'all') next.delete(key)
          else next.set(key, new Set())
        }
      }
      return next.size ? encode(next) : undefined
    }
    try {
      if (this.commit) this.commit(apply)
      else {
        const raw = this.selected.size ? encode(this.selected) : undefined
        const value = apply(raw)
        if ([...catalog.keys()].some(key => !same(this.selected.get(key), next.get(key)))) this.save(value)
      }
    } catch {
      return { ok: false, error: '模型选择未保存，请检查本地配置文件的格式和写入权限。' }
    }
    this.accept(next, catalog)
    return { ok: true, modelVisibility: this.snapshot() }
  }

  route(path) {
    return {
      path, methods: ['POST'], requestBody: 'buffered',
      fetch: async request => {
        const respond = (data, status) => Response.json(data, { status, headers: { 'cache-control': 'no-store' } })
        if (request.method !== 'POST') return respond({ ok: false, error: '请使用 POST。' }, 405)
        if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
          return respond({ ok: false, error: '请求格式无效。' }, 415)
        }
        const body = await request.json().catch(() => null)
        const data = this.update(body ?? {})
        return respond(data, data.ok ? 200 : 400)
      },
    }
  }
}
