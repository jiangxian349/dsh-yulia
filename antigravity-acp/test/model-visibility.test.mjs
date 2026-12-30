import test from 'node:test'
import assert from 'node:assert/strict'
import { ModelVisibility } from '../../shared/model-visibility.js'

function setup(initial) {
  const routes = new Map([['first', ['a', 'b']], ['second', ['a', 'c']]])
  const saved = [], events = []
  let stopped = false
  const selection = new ModelVisibility({
    initial, catalog: () => routes, stopped: () => stopped,
    save: value => saved.push(value), notify: provider => events.push(provider),
  })
  const route = selection.route('/models/visibility')
  const request = (body, contentType = 'application/json', method = 'POST') => route.fetch(
    new Request('http://localhost' + route.path, {
      method, headers: { 'content-type': contentType }, body: typeof body === 'string' ? body : JSON.stringify(body),
    }))
  return { routes, selection, saved, events, request, stop: () => { stopped = true } }
}
const toggle = (provider, id, visible) => ({ action: 'set', provider, id, visible })

test('visibility is scoped by provider and exact id, including after discovery and reload', async () => {
  const { routes, selection, saved, events, request } = setup()
  assert.equal(selection.allows('first', 'a'), true)
  const response = await request(toggle('first', 'a', false), 'application/json; charset=utf-8')
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.deepEqual((await response.json()).modelVisibility.selected, { first: ['b'] })
  assert.equal(selection.allows('first', 'a'), false)
  assert.equal(selection.allows('second', 'a'), true)
  routes.get('first').push('new')
  assert.equal(selection.allows('first', 'new'), false)
  assert.equal(selection.allows('second', 'new'), true)
  assert.equal(setup(saved[0]).selection.allows('first', 'a'), false)
  await request(toggle('first', 'a', false))
  assert.equal(saved.length, 1)
  assert.deepEqual(events, ['first'])
  await request({ action: 'none' })
  assert.deepEqual(saved.at(-1), { first: [], second: [] })
  assert.equal(setup(saved.at(-1)).selection.hidden('second'), true)
  await request({ action: 'all' })
  assert.equal(saved.at(-1), undefined)
  assert.equal(selection.allows('first', 'new'), true)
  assert.deepEqual(events, ['first', 'first', 'second', 'first', 'second'])
})

test('concurrent clicks preserve independent edits, inactive providers and temporarily missing models', async () => {
  const { selection, saved, request } = setup({ inactive: ['hidden-route'], first: ['temporarily-gone', 'a', 'b'] })
  const edits = [toggle('first', 'a', false), toggle('second', 'a', false), toggle('first', 'b', false)]
  const responses = await Promise.all(edits.map(edit => request(edit)))
  assert.ok(responses.every(response => response.ok))
  assert.deepEqual(saved.at(-1), { inactive: ['hidden-route'], first: ['temporarily-gone'], second: ['c'] })
  assert.deepEqual(selection.snapshot().selected, { first: [], second: ['c'] })
  assert.equal(selection.allows('first', 'temporarily-gone'), true)
  assert.equal(selection.allows('first', 'a'), false)
  await request({ action: 'all' })
  assert.deepEqual(saved.at(-1), { inactive: ['hidden-route'] })
})

test('read, bad requests, failed saves and in-flight requests after disposal never change the catalog', async () => {
  const { selection, events, saved, request, stop } = setup()
  assert.equal((await request({ action: 'read' })).ok, true)
  for (const body of ['{', null, [], {}, toggle('unknown', 'a', false), toggle('first', 'b', 1),
    toggle('first', 'A', false), toggle('__proto__', 'b', true)]) {
    assert.equal((await request(body)).status, 400)
  }
  assert.equal((await request({ action: 'all' }, 'text/plain')).status, 415)
  assert.equal((await request({ action: 'none' }, 'application/json', 'PUT')).status, 405)
  const before = selection.snapshot()
  selection.save = () => { throw Error('PRIVATE FILE') }
  const failed = await request({ action: 'none' })
  assert.equal(failed.status, 400)
  assert.doesNotMatch(await failed.text(), /PRIVATE FILE/)
  const pending = request(toggle('first', 'b', false))
  stop()
  assert.match(await (await pending).text(), /已卸载/)
  assert.deepEqual(selection.snapshot(), before)
  assert.deepEqual(events, [])
  assert.deepEqual(saved, [])
})

test('separate instances edit the latest selection and read back missing ids and all active routes', () => {
  let disk = { dormant: ['legacy'] }
  const routes = new Map([['first', ['a', 'b', 'c']], ['second', ['b']]])
  const make = () => new ModelVisibility({
    initial: disk, read: () => disk, commit: change => { disk = change(disk) },
    catalog: () => routes, stopped: () => false, notify: () => {},
  })
  const a = make(), b = make()
  assert.ok(a.update(toggle('first', 'a', false)).ok)
  assert.ok(b.update(toggle('first', 'b', false)).ok)
  assert.deepEqual(disk, { dormant: ['legacy'], first: ['c'] })
  routes.set('first', ['a', 'b'])
  const state = a.update({ action: 'read' }).modelVisibility
  assert.deepEqual(state.providers, ['first', 'second'])
  assert.deepEqual(state.selected, { first: [] })
  assert.deepEqual(state.persisted, { first: ['c'] })
  assert.ok(a.update({ action: 'none' }).ok)
  assert.ok(b.update(toggle('second', 'b', true)).ok)
  assert.deepEqual(disk, { dormant: ['legacy'], first: [], second: ['b'] })
  assert.ok(a.update({ action: 'all' }).ok)
  assert.deepEqual(disk, { dormant: ['legacy'] })
})

test('stale model queue cannot write after hot reload and a definitive rejection is never swallowed', async () => {
  const { readFileSync } = await import('node:fs')
  const source = readFileSync(new URL('../../ui/acp.js', import.meta.url), 'utf8')
  const functions = source.slice(source.indexOf('const modelListeners ='), source.indexOf('function ModelActions('))
  const events = []
  let deliver
  const request = async (path, edit) => {
    events.push(edit.action)
    if (edit.action === 'read') return { ok: true, modelVisibility: { selected: {}, providers: ['first'], persisted: { first: [] } } }
    if (edit.action === 'set') return { ok: false, error: '拒绝' }
    return new Promise(resolve => { deliver = resolve })
  }
  const ui = Function('post', 'doctorPost', functions + ';return {editModels,modelSnapshot,stopModels,restart:()=>{modelStopped=false}}')(request, request)
  const tick = () => new Promise(resolve => setImmediate(resolve))
  ui.editModels(toggle('first', 'a', false))
  await tick()
  assert.match(ui.modelSnapshot().error, /拒绝/)
  ui.editModels({ action: 'read' })
  await tick()
  assert.equal(ui.modelSnapshot().error, '')
  ui.editModels({ action: 'all' })
  ui.editModels({ action: 'none' })
  ui.stopModels()
  ui.restart()
  deliver({ ok: true, modelVisibility: { selected: {} } })
  await tick()
  assert.deepEqual(events, ['set', 'read', 'all'])
  assert.equal(ui.modelSnapshot().saved, null)
})

// A worker can stop in the middle of a synchronous save. Its process remains
// live, and the next open may reuse the very same numeric file descriptor.
test('a live settings writer is protected and a terminated worker cannot block subsequent saves', async t => {
  const { Worker } = await import('node:worker_threads')
  const { once } = await import('node:events')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const fs = await import('node:fs')
  const lock = new URL('../../shared/config-lock.js', import.meta.url)
  const { withConfigLock } = await import(lock)
  const dir = fs.mkdtempSync(join(tmpdir(), 'settings-worker-'))
  const file = join(dir, 'settings.json')
  fs.writeFileSync(file, '{"keep":true}')
  const worker = new Worker(`
    const { parentPort, workerData } = require('node:worker_threads')
    import(workerData.lock).then(({withConfigLock}) => withConfigLock(workerData.file, () => {
      parentPort.postMessage('entered')
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000)
    }))
  `, { eval: true, workerData: { lock: lock.href, file } })
  t.after(async () => {
    await worker.terminate()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  await once(worker, 'message')
  assert.throws(() => withConfigLock(file, () => assert.fail('stole the live lock')), { code: 'EBUSY' })
  await worker.terminate()
  const other = fs.openSync(join(dir, 'unrelated'), 'wx')
  try {
    const data = withConfigLock(file, () => JSON.parse(fs.readFileSync(file, 'utf8')))
    assert.deepEqual(data, { keep: true })
    assert.ok(fs.fstatSync(other).isFile())
    assert.throws(() => withConfigLock(file, () => { throw new Error('save failed') }), /save failed/)
    assert.equal(withConfigLock(file, () => 42), 42)
    assert.equal(fs.existsSync(file + '.writing'), false)
  } finally { fs.closeSync(other) }
})

test('settings lock recovers interrupted publication and legacy dead owners without replaying updates', async t => {
  const { randomUUID } = await import('node:crypto')
  const { spawnSync } = await import('node:child_process')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const fs = await import('node:fs')
  const { withConfigLock } = await import('../../shared/config-lock.js')
  const dir = fs.mkdtempSync(join(tmpdir(), 'settings-owner-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'settings.json')
  const lock = file + '.writing'
  const dead = spawnSync(process.execPath, ['-e', ''], { windowsHide: true })
  assert.equal(dead.status, 0)
  fs.mkdirSync(lock)
  fs.mkdirSync(join(lock, dead.pid + '-' + randomUUID()))
  assert.equal(withConfigLock(file, () => 1), 1)
  fs.mkdirSync(lock)
  const pending = join(lock, process.pid + '-' + randomUUID() + '.pending')
  fs.writeFileSync(pending, '')
  fs.utimesSync(pending, 1, 1)
  let writes = 0
  const failure = Object.assign(new Error('busy inside mutator'), { code: 'EBUSY' })
  assert.throws(() => withConfigLock(file, () => { writes++; throw failure }), e => e === failure)
  assert.equal(writes, 1)
  assert.equal(fs.existsSync(lock), false)
})
