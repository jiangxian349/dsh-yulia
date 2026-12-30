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

function view(t) {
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
  const store = createStore()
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
