import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { createStore } from '../ui/store.js'

const reply = (enabled = true, extra = {}, status = 200) => Response.json({
  ok: status === 200,
  providers: {
    gpt: { enabled, active: enabled, names: enabled ? ['chatgpt-yulia'] : [] },
    acp: { enabled: true, active: true, names: ['a', 'b'] },
  }, ...extra,
}, { status })

function view(t, factory) {
  const original = { fetch: globalThis.fetch, window: globalThis.window }
  const hooks = new Map(), timers = new Map(), calls = [], writes = []
  let timer = 0
  globalThis.window = {
    clearTimeout(id) { timers.delete(id) },
    setTimeout(fn, ms) { timers.set(++timer, { fn, ms }); return timer },
    addEventListener(type, fn) { hooks.set(type, fn) },
    removeEventListener(type, fn) { if (hooks.get(type) === fn) hooks.delete(type) },
    localStorage: { setItem(key) { writes.push(key) } },
  }
  globalThis.fetch = (url, options) => new Promise((resolve, reject) => {
    assert.equal(url, '/api/dsh-yulia/providers')
    calls.push({ signal: options.signal, body: JSON.parse(options.body), resolve, reject })
  })
  const store = createStore(factory)
  const dispose = store.start()
  t.after(() => { dispose(); Object.assign(globalThis, original) })
  const fire = ms => {
    const [id, task] = [...timers].find(([, task]) => task.ms === ms) ?? []
    assert.ok(task, 'missing timer ' + ms)
    timers.delete(id)
    task.fn()
  }
  return { store, dispose, calls, timers, hooks, writes, fire }
}

test('a delayed status response cannot overwrite the selected switch', async t => {
  const { store, calls, timers, writes } = view(t)
  const work = store.change('gpt', false)
  assert.equal(calls[0].signal.aborted, true)
  assert.equal(store.get().pending, 'gpt')
  assert.equal(store.change('gpt', true), undefined)
  assert.deepEqual(calls[1].body, { action: 'set', provider: 'gpt', enabled: false })
  calls[1].resolve(reply(false))
  await work
  calls[0].resolve(reply())
  await tick()
  assert.equal(store.get().providers.gpt.enabled, false)
  assert.equal(store.get().pending, '')
  assert.equal(store.get().error, '')
  assert.deepEqual(writes, ['dsh-yulia.provider-change'])
  assert.equal(timers.size, 0)
})

test('switch timeout bounds a stalled response body and refreshes only by reading', async t => {
  const { store, calls, fire, timers } = view(t)
  calls[0].resolve(reply())
  await tick()
  const work = store.change('gpt', false)
  calls[1].resolve({ ok: true, json: () => new Promise(() => {}) })
  await tick()
  fire(12000)
  await work
  assert.equal(calls[1].signal.aborted, true)
  assert.equal(store.get().pending, '')
  assert.match(store.get().error, /未收到/)
  fire(1000)
  assert.deepEqual(calls[2].body, { action: 'read' })
  calls[2].resolve(reply(false))
  await tick()
  assert.equal(store.get().error, '')
  assert.equal(store.get().providers.gpt.enabled, false)
  assert.equal(timers.size, 0)
})

test('cross-window refreshes collapse while changing and teardown aborts the last read', async t => {
  const { store, calls, hooks, timers, dispose } = view(t)
  const key = 'dsh-yulia.provider-change'
  calls[0].resolve(reply())
  await tick()
  const work = store.change('gpt', false)
  hooks.get('storage')({ key })
  hooks.get('focus')()
  hooks.get('storage')({ key })
  assert.equal(calls.length, 2)
  calls[1].resolve(reply(false))
  await work
  assert.equal(calls.length, 3)
  let posted = false
  store.subscribe(() => { posted = true })
  dispose()
  assert.equal(calls[2].signal.aborted, true)
  calls[2].resolve(reply())
  await tick()
  assert.equal(posted, false)
  assert.equal(timers.size + hooks.size, 0)
})

test('busy feedback affects just one service and a read-only response blocks writes', async t => {
  const { store, calls, writes } = view(t)
  calls[0].resolve(reply())
  await tick()
  const change = store.change('gpt', false)
  calls[1].resolve(reply(true, { error: '任务进行中' }, 409))
  await change
  assert.equal(store.get().errorProvider, 'gpt')
  assert.equal(store.get().providers.gpt.enabled, true)
  assert.equal(store.get().error, '任务进行中')
  assert.equal(writes.length, 0)
  const load = store.refresh()
  calls[2].resolve(reply(true, { readOnly: true, error: '检查配置' }, 503))
  await load
  assert.equal(store.get().readOnly, true)
  assert.equal(store.change('acp', false), undefined)
  assert.equal(calls.length, 3)
})

test('plain-text errors have a bounded retry and never expose raw server responses', async t => {
  const { store, calls, timers, fire } = view(t)
  for (let i = 0; i < 3; i++) {
    calls[i].resolve(new Response('not found', { status: 404 }))
    await tick()
    assert.equal(store.get().providers, null)
    assert.equal(store.get().error, '暂时无法读取订阅状态。')
    if (i < 2) fire(1000 * (1 + i))
  }
  assert.equal(timers.size, 0)
  const read = store.refresh()
  calls[3].resolve(reply())
  await read
  assert.equal(store.get().error, '')
})

const snapshot = (provider, status = 200) => reply(true, {
  error: status === 200 ? '' : '等待 DSH 服务就绪',
  providers: {
    gpt: { active: true, enabled: true, names: ['chatgpt-yulia'] },
    acp: { enabled: true, active: false, names: [], ...provider },
  },
}, status)

test('an activation retry while waiting never repeats a POST write and catches late readiness', async t => {
  const { store, calls, timers, fire } = view(t)
  calls[0].resolve(snapshot({ waiting: true }))
  await tick()
  const retry = store.change('acp', true)
  calls[1].resolve(snapshot({ waiting: true }, 409))
  await retry
  assert.match(store.get().error, /等待/)
  fire(500)
  assert.deepEqual(calls[2].body, { action: 'read' })
  calls[2].resolve(snapshot({ active: true, names: ['fresh'] }))
  await tick()
  assert.equal(store.get().providers.acp.active, true)
  assert.equal(store.get().error, '')
  assert.equal(timers.size, 0)
})

test('slow changes stay refreshable after bounded polling and a manual read starts a new budget', async t => {
  const { store, calls, timers, fire } = view(t)
  let delay = 0
  for (let i = 0; i < 20; i++) {
    calls[i].resolve(snapshot({ changing: true }))
    await tick()
    if (!timers.size) break
    const [task] = timers.values()
    delay += task.ms
    fire(task.ms)
  }
  assert.ok(delay > 5850 && delay <= 20000)
  assert.equal(timers.size, 0)
  assert.equal(store.get().delayed, true)
  assert.equal(store.change('acp', false), undefined)
  const read = store.refresh()
  calls.at(-1).resolve(snapshot({ changing: true }))
  await read
  assert.equal(store.get().delayed, false)
  fire(500)
  calls.at(-1).resolve(snapshot({ enabled: false }))
  await tick()
  assert.ok(calls.every(c => c.body.action === 'read'))
  assert.equal(store.get().providers.acp.enabled, false)
  assert.equal(timers.size, 0)
})

test('saving models blocks just that switch and preserves the peer client across reads', async t => {
  let saving = true
  const { store, calls } = view(t, key => ({
    saving: () => key === 'gpt' && saving, dispose() {},
  }))
  calls[0].resolve(reply())
  await tick()
  const gpt = store.get().clients.gpt
  assert.equal(store.change('gpt', false), undefined)
  assert.equal(calls.length, 1)
  const peer = store.change('acp', false)
  calls[1].resolve(snapshot({ enabled: false }))
  await peer
  assert.equal(store.get().clients.gpt, gpt)
  assert.equal(store.get().clients.acp, undefined)
  saving = false
  const write = store.change('gpt', false)
  calls[2].resolve(reply(false))
  await write
  assert.equal(store.get().clients.gpt, undefined)
  assert.deepEqual(store.get().interrupted, {})
})

test('a missed off/on invalidates stale clients, warns about pending edits and disposes once', async t => {
  const gone = []
  const { store, calls, dispose } = view(t, (key, firstLoad) => ({
    firstLoad, saving: () => key === 'acp', dispose() { gone.push(key) },
  }))
  const active = { active: true, names: ['custom'], instance: 'one' }
  calls[0].resolve(snapshot(active))
  await tick()
  const before = store.get().clients
  assert.equal(before.acp.firstLoad, true)
  const read = store.refresh()
  calls[1].resolve(snapshot({ ...active, instance: 'two' }))
  await read
  const after = store.get().clients
  assert.equal(before.gpt, after.gpt)
  assert.notEqual(before.acp, after.acp)
  assert.equal(after.acp.firstLoad, false)
  assert.deepEqual(gone, ['acp'])
  assert.equal(store.get().interrupted.acp, true)
  store.acknowledge('acp')
  assert.equal(store.get().interrupted.acp, false)
  const alias = store.refresh()
  calls[2].resolve(snapshot({ ...active, names: ['renamed'], instance: 'two' }))
  await alias
  assert.notEqual(store.get().clients.acp, after.acp)
  dispose()
  dispose()
  assert.deepEqual(gone, ['acp', 'acp', 'gpt', 'acp'])
})
