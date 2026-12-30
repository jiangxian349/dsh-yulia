import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { readSettings, saveSettings } from './shared/settings.js'

export const inject = ['llm', 'connection']

const modules = {
  gpt: () => import('./chatgpt/index.js'),
  acp: () => import('./antigravity-acp/index.js'),
}
const keys = Object.keys(modules)
const preferenceError = '无法读写 dsh-yulia.local.json，请检查文件权限和开关格式。'
const unavailable = '插件正在重载，请稍后重试。'

function preferences(config) {
  const flags = config.enabled === undefined ? {} : config.enabled
  if (!flags || typeof flags !== 'object' || Array.isArray(flags) ||
      keys.some(k => Object.hasOwn(flags, k) && typeof flags[k] !== 'boolean')) throw Error(preferenceError)
  return flags
}

function startupMessage(key, err) {
  if (err?.code === 'PROVIDER_COLLISION') return 'Antigravity 线路占用了 chatgpt-yulia，请改用其他 provider。'
  const name = key === 'gpt' ? 'dsh-gpt-yulia.local.json' : 'antigravity-acp.local.json'
  return '无法加载，请检查 ' + name + '，并确认旧版独立插件已停用。'
}

// Each installed package owns one Cordis entry. Its two child lifetimes can be
// stopped independently. Keep module caches, accounts, tools and sessions separate.
export function createManager(ctx, file, loaders = modules) {
  const slots = Object.fromEntries(keys.map(key => [key, {
    enabled: true, online: false, error: '', changing: false, providers: [],
  }]))
  let stopped = false
  let fileError = false
  const publish = names => {
    for (const name of names) {
      try { ctx.emit?.('llm/models-updated', name) } catch { /* host teardown */ }
    }
  }
  function snapshot() {
    return Object.fromEntries(keys.map(key => {
      const { enabled, online, changing, error } = slots[key]
      return [key, {
        enabled, active: online, changing, error,
        waiting: !fileError && enabled && !online && !changing && !error,
        // Distinguish two activations even if a second window missed "off".
        instance: online ? slots[key].instance : null,
        names: online ? [...slots[key].providers] : [],
      }]
    }))
  }

  async function mount(key) {
    const slot = slots[key]
    if (stopped || slot.fiber) return
    slot.error = ''
    let fiber
    try {
      const mod = await loaders[key]()
      if (stopped) return
      // Keep a handle before awaiting activation. A failed child can still
      // have registered effects that must be disposed before the next try.
      fiber = ctx.plugin({
        name: 'yulia-' + key,
        inject: mod.inject,
        apply(scope) {
          let disposed = false
          scope.effect(() => () => {
            disposed = true
            const wasOnline = slot.online
            slot.online = false
            slot.busy = undefined
            if (wasOnline && !slot.changing && !stopped) publish(slot.providers)
          })
          mod.apply(scope, { onReady(names, busy) {
            if (disposed || stopped) return
            slot.error = ''
            slot.providers = names
            slot.busy = busy
            slot.instance = randomUUID()
            slot.online = true
            // Cordis can satisfy an injection after mount() has returned.
            // Immediate activation is already published by change().
            if (!slot.changing && !stopped) publish(names)
          } })
        },
      })
      slot.fiber = fiber
      await fiber
    } catch (error) {
      slot.error = startupMessage(key, error)
      slot.fiber = undefined
      try { await fiber?.dispose() } catch { /* keep the activation error */ }
    }
  }
  async function unmount(slot) {
    const child = slot.fiber
    slot.fiber = undefined
    slot.online = false
    slot.error = ''
    await child?.dispose()
  }
  async function start() {
    let flags
    try { flags = preferences(readSettings(file)) } catch {
      fileError = true
      return
    }
    await Promise.all(keys.map(async key => {
      const slot = slots[key]
      slot.enabled = flags[key] !== false
      if (!slot.enabled) return
      slot.changing = true
      try { await mount(key) } finally { slot.changing = false }
    }))
  }
  function persist(key, enabled) {
    saveSettings(file, cfg => ({ ...cfg, enabled: { ...preferences(cfg), [key]: enabled } }))
  }
  async function change(key, enabled) {
    const slot = slots[key]
    if (stopped) return unavailable
    if (slot.changing) return '正在切换，请稍后重试。'
    if (slot.enabled === enabled && (enabled ? slot.online : !slot.fiber)) return ''
    if (slot.busy?.()) return '当前还有对话或工具调用正在进行，请等任务完成后再停用。'
    slot.changing = true
    try {
      if (enabled) {
        if (slot.fiber) await unmount(slot)
        await mount(key)
        if (stopped) return unavailable
        if (slot.error) return slot.error
        if (!slot.online) {
          // An existing preference keeps waiting for late host dependencies.
          // A new preference is committed only once the adapter is usable.
          if (!slot.enabled) await unmount(slot)
          return slot.enabled ? '等待 DSH 服务就绪，请稍后重试。' : 'DSH 服务尚未就绪，稍后再启用。'
        }
      }
      // Do not release the running provider if saving its preference failed.
      // Conversely, unwind an activation if the settings file rejected it.
      if (slot.enabled !== enabled) {
        try { persist(key, enabled) } catch {
          if (enabled) await unmount(slot)
          return preferenceError
        }
      }
      slot.enabled = enabled
      if (!enabled) await unmount(slot)
      if (!stopped) publish(slot.providers)
      return ''
    } finally { slot.changing = false }
  }
  const headers = { 'Cache-Control': 'no-store' }
  const result = (error = '', status = 200) =>
    Response.json({ ok: !error, error, readOnly: fileError || stopped, providers: snapshot() }, { status, headers })
  const route = {
    // This action only changes plugin activation, never account or model preferences.
    path: '/api/dsh-yulia/providers', methods: ['POST'], requestBody: 'buffered',
    async fetch(request) {
      if (request.method !== 'POST') return result('请求方法无效。', 405)
      if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        return result('请求格式无效。', 415)
      }
      if (Number(request.headers.get('content-length')) > 1024) return result('请求过大。', 413)
      let body
      try {
        const raw = await request.text()
        if (raw.length > 1024) return result('请求过大。', 413)
        body = JSON.parse(raw)
      } catch { return result('请求格式无效。', 400) }
      if (stopped) return result(unavailable, 503)
      if (fileError) return result(preferenceError + ' 修正后请热重载插件。', 503)
      if (body?.action === 'read') return result()
      if (body?.action !== 'set' || !keys.includes(body.provider) || typeof body.enabled !== 'boolean') {
        return result('未知订阅或开关值无效。', 400)
      }
      try {
        const error = await change(body.provider, body.enabled)
        return result(error, error ? 409 : 200)
      } catch { return result('切换未完成，请重新加载插件。', 500) }
    },
  }
  return {
    route, start,
    // Cordis disposes child fibers as part of the parent lifetime.
    stop() { stopped = true },
  }
}

export async function apply(ctx) {
  const file = process.env.DSH_YULIA_LOCAL_FILE || join(homedir(), '.dsh', 'dsh-yulia.local.json')
  const manager = createManager(ctx, file)
  ctx.effect(() => () => manager.stop())
  ctx.effect(() => ctx.connection.fetch.register(manager.route))
  await manager.start()
}
