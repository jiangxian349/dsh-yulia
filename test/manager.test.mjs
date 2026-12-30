import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createManager } from '../index.js'

async function fixture(t, initial, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'yulia-manager-'))
  const file = join(root, 'feature.json')
  if (initial !== undefined) writeFileSync(file, typeof initial === 'string' ? initial : JSON.stringify(initial))
  const live = new Set(), children = new Set(), events = [], loads = [], busy = {}
  const ctx = {
    emit(name, provider) { events.push([name, provider]) },
    plugin(mod) {
      const disposers = []
      const scope = { effect(fn) { disposers.push(fn()) } }
      const job = Promise.resolve().then(() => mod.apply(scope))
      job.dispose = async () => {
        children.delete(job)
        while (disposers.length) await disposers.pop()()
      }
      children.add(job)
      return job
    },
  }
  const loader = name => async () => {
    loads.push(name)
    await options.before?.(name)
    return { apply(scope, { onReady }) {
      if (options.delayed === name) {
        options.ready = () => onReady([name + '-late'], () => busy[name])
        return
      }
      assert.equal(live.has(name), false)
      live.add(name)
      scope.effect(() => () => live.delete(name))
      options.after?.(name)
      onReady(name === 'gpt' ? ['chatgpt-yulia'] : ['antigravity', 'custom'], () => busy[name])
    } }
  }
  const manager = createManager(ctx, file, { gpt: loader('gpt'), acp: loader('acp') })
  t.after(async () => {
    manager.stop()
    for (const child of children) await child.dispose()
    rmSync(root, { recursive: true, force: true })
  })
  const request = (payload, headers = {}) => manager.route.fetch(new Request('http://localhost' + manager.route.path, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers },
    body: typeof payload === 'string' ? payload : JSON.stringify(payload),
  }))
  const read = async () => (await request({ action: 'read' })).json()
  const set = async (provider, enabled, expected = 200) => {
    const res = await request({ action: 'set', provider, enabled })
    const data = await res.json()
    assert.equal(res.status, expected, JSON.stringify(data))
    assert.equal(data.ok, expected === 200)
    return data
  }
  await manager.start()
  return { set, read, request, file, live, children, events, loads, busy, root, manager }
}

test('one controller starts both providers without converting either existing config', async t => {
  const f = await fixture(t)
  const { providers } = await f.read()
  assert.deepEqual([...f.live].sort(), ['acp', 'gpt'])
  assert.equal(providers.gpt.active, true)
  assert.deepEqual(providers.acp.names, ['antigravity', 'custom'])
  assert.equal(f.children.size, 2)
  await f.set('gpt', true)
  assert.equal(existsSync(f.file), false)
  assert.equal(f.loads.length, 2)
  assert.deepEqual(f.events, [])
})

test('disabled service stays unloaded and switching preserves unrecognized settings and peer state', async t => {
  const f = await fixture(t, { enabled: { gpt: false, future: false }, extra: 42 })
  assert.deepEqual(f.loads, ['acp'])
  assert.deepEqual((await f.read()).providers.gpt.names, [])
  await f.set('gpt', true)
  await f.set('acp', false)
  assert.deepEqual([...f.live], ['gpt'])
  assert.deepEqual(f.events, ['chatgpt-yulia', 'antigravity', 'custom'].map(k => ['llm/models-updated', k]))
  assert.deepEqual(JSON.parse(readFileSync(f.file)), { enabled: { gpt: true, acp: false, future: false }, extra: 42 })
  await f.set('gpt', false)
  assert.equal(f.live.size, 0)
  assert.equal(f.children.size, 0)
  const reloaded = await fixture(t, readFileSync(f.file, 'utf8'))
  assert.deepEqual(reloaded.loads, [])
  await reloaded.set('acp', true)
  assert.deepEqual(reloaded.loads, ['acp'])
})

test('pending calls prevent disabling their provider without blocking the peer', async t => {
  const f = await fixture(t)
  f.busy.acp = true
  const data = await f.set('acp', false, 409)
  assert.match(data.error, /工具调用/)
  assert.equal(existsSync(f.file), false)
  await f.set('gpt', false)
  assert.deepEqual([...f.live], ['acp'])
  f.busy.acp = false
  await f.set('acp', false)
  assert.equal(f.live.size, 0)
})

test('invalid control messages never change a flag', async t => {
  const f = await fixture(t)
  for (const [payload, status, headers] of [
    ['{', 400], [null, 400], [{ action: 'read' }, 415, { 'content-type': 'text/plain' }],
    [{ action: 'set', provider: '__proto__', enabled: false }, 400],
    [{ action: 'set', provider: 'gpt', enabled: 'false' }, 400],
    [' '.repeat(1025), 413], [{ action: 'read' }, 413, { 'content-length': '2048' }],
  ]) {
    const res = await f.request(payload, headers)
    assert.equal(res.status, status)
    assert.equal(res.headers.get('cache-control'), 'no-store')
  }
  assert.equal((await f.manager.route.fetch(new Request('http://localhost'))).status, 405)
  assert.equal(f.live.size, 2)
  assert.equal(existsSync(f.file), false)
})

test('failed initialization is unwound, sanitized and recoverable in isolation', async t => {
  let fail = true
  const f = await fixture(t, {}, { after(k) { if (fail && k === 'acp') throw Error('secret-path') } })
  const data = await f.read()
  assert.equal(data.providers.gpt.active, true)
  assert.equal(data.providers.acp.active, false)
  assert.doesNotMatch(JSON.stringify(data), /secret-path/)
  assert.equal(f.children.size, 1)
  assert.deepEqual([...f.live], ['gpt'])
  await f.set('acp', true, 409)
  fail = false
  await f.set('acp', true)
  assert.equal(f.children.size, 2)
  assert.equal(f.loads.filter(k => k === 'gpt').length, 1)
})

test('corrupt preferences fail closed and remain byte-identical', async t => {
  for (const input of ['{', '[]', '{"enabled":null}', '{"enabled":{"gpt":"yes"}}']) {
    const f = await fixture(t, input)
    assert.deepEqual(f.loads, [])
    assert.equal((await f.read()).readOnly, true)
    await f.set('acp', false, 503)
    assert.equal(readFileSync(f.file, 'utf8'), input)
  }
})

test('concurrent edits preserve both flags and leave no lock or temporary files', async t => {
  const f = await fixture(t, { enabled: { gpt: false, acp: false } })
  for (let i = 0; i < 24; i++) {
    const enabled = !(i % 2)
    await Promise.all(['gpt', 'acp'].map(k => f.set(k, enabled)))
    assert.deepEqual(JSON.parse(readFileSync(f.file)).enabled, { gpt: enabled, acp: enabled })
    assert.equal(f.children.size, enabled ? 2 : 0)
  }
  assert.deepEqual(readdirSync(f.root), ['feature.json'])
})

test('saving failure rolls back activation and keeps an active service online', async t => {
  const f = await fixture(t, { enabled: { acp: false } })
  writeFileSync(f.file, '{invalid')
  await f.set('acp', true, 409)
  await f.set('gpt', false, 409)
  assert.deepEqual([...f.live], ['gpt'])
  assert.equal(f.children.size, 1)
  assert.equal(readFileSync(f.file, 'utf8'), '{invalid')
})

test('a pending import rejects duplicate toggles and cannot start after teardown', async t => {
  let release, reached
  const gate = new Promise(resolve => { release = resolve })
  const started = new Promise(resolve => { reached = resolve })
  const f = await fixture(t, { enabled: { acp: false } }, { before(k) {
    if (k === 'acp') { reached(); return gate }
  } })
  const late = f.set('acp', true, 409)
  await started
  await f.set('acp', false, 409)
  f.manager.stop()
  release()
  await late
  assert.deepEqual([...f.live], ['gpt'])
  await f.set('gpt', false, 503)
  assert.equal(JSON.parse(readFileSync(f.file)).enabled.acp, false)
})

test('missing host dependencies cannot accidentally enable a disabled service', async t => {
  const f = await fixture(t, { enabled: { acp: false } }, { delayed: 'acp' })
  await f.set('acp', true, 409)
  assert.equal(f.children.size, 1)
  assert.equal((await f.read()).providers.acp.enabled, false)
})

test('late dependencies remain pending on retry and publish the final active provider once', async t => {
  const options = { delayed: 'acp' }
  const f = await fixture(t, undefined, options)
  const initial = (await f.read()).providers
  assert.ok(initial.acp.enabled && initial.acp.waiting && !initial.acp.active && !initial.acp.error)
  const retired = options.ready
  const retry = await f.set('acp', true, 409)
  assert.ok(retry.providers.acp.waiting)
  retired()
  assert.equal((await f.read()).providers.acp.active, false)
  assert.equal(f.children.size, 2)
  assert.deepEqual(f.events, [])
  options.ready()
  const after = (await f.read()).providers
  assert.ok(after.acp.active && !after.acp.waiting && !!after.acp.instance)
  assert.deepEqual(after.gpt, initial.gpt)
  assert.deepEqual(f.events, [['llm/models-updated', 'acp-late']])
  assert.equal(existsSync(f.file), false)
})

test('each successful reactivation receives a new instance id without invalidating the peer', async t => {
  const f = await fixture(t)
  const first = (await f.read()).providers
  assert.equal((await f.set('gpt', true)).providers.gpt.instance, first.gpt.instance)
  assert.equal((await f.set('gpt', false)).providers.gpt.instance, null)
  const second = (await f.set('gpt', true)).providers
  assert.notEqual(second.gpt.instance, first.gpt.instance)
  assert.equal(second.acp.instance, first.acp.instance)
})
