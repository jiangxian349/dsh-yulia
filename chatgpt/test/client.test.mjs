import { componentSource } from '../../test/component-source.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

test('client registers separate slots, displays the badge only for ChatGPT and cleans up polling', async () => {
  let definition, polling, posted
  const components = new Map()
  const window = {
    AbortController, setTimeout, clearTimeout,
    __ModuleLoader__: { load(plugin) { definition = plugin } },
    setInterval(fn) { polling = fn; return 12 },
    clearInterval(timer) { assert.equal(timer, 12); polling = null },
  }
  const fetch = async (path, options) => {
    posted = { path, force: JSON.parse(options.body).force }
    return Response.json({ ok: true, models: ['Test'], planType: 'prolite', windows: [{ minutes: 10080, remaining: 87 }] })
  }
  vm.runInNewContext(componentSource('gpt'), { window, fetch })
  assert.equal(definition.id, 'dsh-yulia')
  let subscribe
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useSyncExternalStore(listener, read) { subscribe = listener; return read() },
  }
  definition.factory(() => React).apply({
    slots: {
      inject: (_id, fn) => fn(),
      register(meta, component) { components.set(meta.id, component) },
    },
    get: key => key === 'modelDirectories' ? { directoryFor() {} } : undefined,
  })
  assert.ok(components.has('dsh-yulia-settings'))
  const badge = components.get('dsh-yulia-quota')
  const props = provider => ({ directory: { getSnapshot: () => ({ current: { provider } }) } })
  assert.equal(badge(props('antigravity')), null)
  const view = badge(props('chatgpt-yulia'))
  view.type()
  const dispose = subscribe(() => {})
  await new Promise(r => setImmediate(r))
  assert.deepEqual(posted, { path: '/api/dsh-gpt-yulia/status', force: false })
  assert.equal(view.type().children[0], 'Pro · 周额度 87%')
  assert.match(view.type().props.title, /ChatGPT Pro\n周额度剩余 87%/)
  view.type().props.onClick({ stopPropagation() {} })
  assert.equal(view.type().children[0], 'Pro · 周额度 87%')
  assert.equal(view.type().props.disabled, true)
  assert.match(view.type().props.title, /正在刷新/)
  assert.equal(posted.force, true)
  assert.ok(polling)
  dispose()
  assert.equal(polling, null)
})

// Mount the actual slot, including children and hooks, without an Electron window.
async function mount(t, respond, timers = {}, host = {}) {
  let plugin, panel, cursor, tree, subscribed
  const state = [], cleanups = [], effects = [], actions = []
  const window = {
    AbortController, setTimeout, clearTimeout, ...timers,
    __ModuleLoader__: { load(p) { plugin = p } },
    setInterval: () => 1, clearInterval() {},
  }
  const fetch = async (url, request) => {
    const body = JSON.parse(request.body)
    const route = url.split('/').at(-1)
    if (route === 'network') actions.push(body)
    const result = await respond(route, body, request.signal)
    return result instanceof Response ? result : Response.json(result)
  }
  vm.runInNewContext(componentSource('gpt'), {
    window, fetch, setTimeout: fn => setImmediate(fn), clearTimeout: clearImmediate,
  })
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useSyncExternalStore(subscribe, read) {
      if (!subscribed) cleanups.push(subscribed = subscribe(() => {}))
      return read()
    },
    useEffect(fn, deps) {
      const i = cursor++
      if (!state[i] || deps.some((value, k) => value !== state[i][k])) effects.push(fn)
      state[i] = deps
    },
    useLayoutEffect(fn, deps) { React.useEffect(fn, deps) },
    useMemo(fn) { return fn() },
    useRef(initial) { return state[cursor++] ??= { current: initial } },
    useReducer(fn, initial) {
      const [value, set] = React.useState(initial)
      return [value, arg => set(old => fn(old, arg))]
    },
    useState(initial) {
      const i = cursor++
      if (!(i in state)) state[i] = initial
      return [state[i], next => { state[i] = typeof next === 'function' ? next(state[i]) : next }]
    },
  }
  plugin.factory(() => React).apply({
    get: key => key === 'modelDirectories' ? host.directories : undefined,
    slots: { inject: (_id, fn) => fn(), register(meta, value) { if (meta.name === 'settings.section') panel = value } },
  })
  const render = n => {
    if (!n?.type) return n
    const { type, props, children } = n
    if (typeof type === 'function') return render(type({ ...props, children: children.length === 1 ? children[0] : children }))
    return { type, props, children: children.flat(Infinity).map(render) }
  }
  function draw() {
    cursor = 0
    tree = render(panel({ useSessions: host.useSessions }))
    for (const effect of effects.splice(0)) cleanups.push(effect())
  }
  async function flush() {
    for (let i = 0; i < 5; i++) {
      await new Promise(resolve => setImmediate(resolve))
      draw()
    }
  }
  const dispose = () => cleanups.splice(0).forEach(fn => fn?.())
  t.after(dispose)
  const all = (n = tree) => n?.type ? [n, ...n.children.flatMap(c => c == null ? [] : all(c))] : []
  const text = (n = tree) => n?.type ? n.children.map(c => c == null ? '' : text(c)).join('') : typeof n === 'string' ? n : ''
  const find = (key, value, root) => all(root).find(n => n.props[key] === value)
  const button = (label, root) => all(root).find(n => n.type === 'button' && text(n) === label)
  const click = async n => {
    assert.ok(n && !n.props.disabled, 'expected enabled button')
    n.props.onClick()
    await flush()
  }
  const expand = id => click(find('aria-expanded', 'false', find('data-collapsible', id)))
  draw()
  await flush()
  return { actions, text, all, find, button, click, expand, flush, dispose }
}

test('Pro uses a single full-width weekly card, retains 0%, and clears it after switching plans', async t => {
  let status = { ok: true, planType: 'prolite', windows: [{ remaining: 0, minutes: 10080, resetsAt: 1e20 }] }
  const ui = await mount(t, route => route === 'status' ? status : { ok: true, mode: 'inherit' })
  const quota = () => ui.text(ui.find('data-section', 'quota'))
  assert.match(quota(), /ChatGPT Pro周额度0%重置时间未知/)
  assert.equal(ui.find('data-quota-windows', 1).props.style.gridTemplateColumns, 'minmax(0, 1fr)')
  assert.doesNotMatch(quota(), /五小时|5 小时|NaN/)
  status = { ok: true, planType: 'plus', windows: [{ minutes: 300, remaining: 93 }, { minutes: 10080, remaining: 40 }] }
  await ui.click(ui.button('刷新'))
  assert.match(quota(), /ChatGPT Plus五小时额度93%.*周额度40%/)
  assert.doesNotMatch(quota(), /ChatGPT Pro/)
  status = { ok: true, planType: 'pro', windows: [] }
  await ui.click(ui.button('刷新'))
  assert.match(quota(), /ChatGPT Pro.*暂时读不到订阅额度/)
  assert.doesNotMatch(quota(), /五小时|周额度|%/)
})

test('ACP settings use independent collapsed sections, quota cards, four diagnostic details and model effort badges', async t => {
  const status = { ok: true, modelDetails: [{ id: 'm-1', name: 'Test', efforts: ['low', 'high'], defaultEffort: 'high' }],
    windows: [{ minutes: 300, remaining: 87 }, { minutes: 10080, remaining: 0 }] }
  const report = { ok: true, summary: '4 层通过', at: Date.now(), layers: ['代理','额度','登录','进程'].map(label =>
    ({ label, detail: label + '正常', status: 'ok' })) }
  const ui = await mount(t, (route, body) => route === 'status' ? status : {
    ok: true, mode: 'inherit', nodes: [], history: [{ at: Date.now(), ok: true, summary: '历史记录' }],
    ...(body.action === 'diagnose' ? { status, report } : {}),
  })
  assert.deepEqual(ui.all().filter(n => n.props['data-open'] === 'false').map(n => n.props['data-collapsible']),
    ['context', 'logs', 'clash', 'models', 'connection'])
  assert.match(ui.text(), /五小时额度87%.*周额度0%/)
  assert.doesNotMatch(ui.text(), /历史记录|m-1|凭证/)
  await ui.click(ui.button('立即诊断'))
  assert.match(ui.text(), /4 层通过.*代理正常.*额度正常.*登录正常.*进程正常/)
  await ui.click(ui.find('data-toggle', 'diagnosis-details'))
  assert.doesNotMatch(ui.text(), /代理正常/)
  for (const id of ['logs','models','connection']) await ui.expand(id)
  assert.match(ui.text(), /历史记录.*m-1.*LowHigh.*凭证/)
  assert.ok(ui.find('title', '上游默认思考强度（high）'))
  assert.equal(ui.find('data-collapsible', 'clash').props['data-open'], 'false')
})

test('switching nodes remains available during a slow quota read, ignoring late responses on the old route', async t => {
  let finishOld, active = 'A'
  const ui = await mount(t, (route, body) => {
    if (route === 'status') {
      if (active === 'A') return new Promise(resolve => { finishOld = resolve })
      return { ok: true, planType: 'prolite', windows: [{ remaining: 73, minutes: 10080 }] }
    }
    if (body.action === 'select') active = body.node
    return { ok: true, mode: 'clash_isolated', nodes: ['A','B'].map(name => ({ name, active: name === active })) }
  })
  await ui.expand('clash')
  const rows = () => ui.all().filter(n => n.props.className === 'dsh-gpt-node-row')
  await ui.click(ui.button('切换', rows()[1]))
  assert.deepEqual(ui.actions.at(-1), { action: 'select', node: 'B' })
  assert.match(ui.text(rows()[1]), /B当前/)
  finishOld({ ok: true, planType: 'plus', windows: [{ minutes: 300, remaining: 1 }] })
  await ui.flush()
  assert.match(ui.text(), /Pro周额度73%/)
  assert.doesNotMatch(ui.text(), /Plus|五小时/)
})

test('network remains usable offline, retries a missing read route and never repeats failed switches', async t => {
  let reads = 0
  const ui = await mount(t, (route, body) => {
    if (route === 'status') return { ok: false, error: 'offline' }
    if (body.action === 'select' || (body.action === 'read' && !reads++)) return new Response('not found', { status: 404 })
    return { ok: true, mode: 'clash_isolated', nodes: [
      { name: 'A', active: true, type: 'Vless' }, { name: 'B', delay: 80 }, { name: 'C', disabled: true },
    ], notice: '已保存' }
  })
  await ui.expand('clash')
  assert.equal(reads, 2)
  const rows = () => ui.all().filter(n => n.props.className === 'dsh-gpt-node-row')
  assert.match(ui.text(rows()[0]), /A当前Vless/)
  assert.equal(ui.button('切换', rows()[0]).props.disabled, true)
  assert.equal(ui.button('切换', rows()[2]).props.disabled, true)
  await ui.click(ui.find('aria-label', '测速 B'))
  assert.deepEqual(ui.actions.at(-1), { action: 'measure', node: 'B' })
  await ui.click(ui.find('title', '置顶', rows()[1]))
  assert.deepEqual(ui.actions.at(-1), { action: 'priority', order: ['B','A','C'], disabled: ['C'] })
  ui.find('aria-label', '首响应超时').props.onChange({ target: { value: '60' } })
  await ui.flush()
  assert.deepEqual(ui.actions.at(-1), { action: 'policy', firstTimeout: 60000 })
  await ui.click(ui.button('切换', rows()[1]))
  assert.deepEqual(ui.actions.slice(-2), [{ action: 'select', node: 'B' }, { action: 'read' }])
  assert.match(ui.text(), /A当前.*尚未加载 ChatGPT/)
  assert.doesNotMatch(ui.text(), /Unexpected token/)
  await ui.click(ui.find('data-proxy-mode', 'custom'))
  assert.equal(ui.find('data-input', 'custom-proxy-url').props.type, 'password')
  assert.ok(ui.button('测试连通'))
  await ui.click(ui.find('data-proxy-mode', 'clash_isolated'))
  const fallback = ui.all().find(n => n.type === 'label' && ui.text(n).includes('严格独享'))
  ui.find('type', 'checkbox', fallback).props.onChange({ target: { checked: false } })
  await ui.flush()
  assert.deepEqual(ui.actions.at(-1), { action: 'save', mode: 'clash_isolated', allowSharedFallback: false })
})

test('status-only refresh reconciles both fallback transitions, timeout stays editable without retry', async t => {
  let fallback = true, sampledAt = 100
  const ui = await mount(t, (endpoint, body) => {
    const route = fallback
      ? { actual: '借用后台 Clash', activeNode: 'Shared', fallbackUsed: true }
      : { actual: '插件独享节点', activeNode: 'Solo', fallbackUsed: false, core: { port: 12010 } }
    const base = { ok: true, route, sampledAt: ++sampledAt }
    return endpoint === 'status' ? { ...base, windows: [], models: [] } : {
      ...base, mode: 'clash_isolated', sharedFallback: fallback, autoRepair: false,
      firstTimeout: body.firstTimeout ?? 20000, nodes: fallback ? [] : [{ name: 'Solo', active: true }],
    }
  })
  await ui.expand('clash')
  const badge = () => ui.find('data-badge', 'isolated-fallback')
  const rows = () => ui.all().filter(n => n.props.className === 'dsh-gpt-node-row')
  assert.ok(badge())
  fallback = false
  await ui.click(ui.button('刷新模型'))
  assert.equal(badge(), undefined)
  assert.equal(rows().length, 1)
  assert.match(ui.text(rows()[0]), /Solo当前/)
  fallback = true
  await ui.click(ui.button('刷新模型'))
  assert.ok(badge())
  assert.equal(rows().length, 0)
  assert.equal(ui.actions.filter(a => a.action === 'read').length, 3)
  const timeout = ui.find('aria-label', '首响应超时')
  assert.ok(!timeout.props.disabled)
  timeout.props.onChange({ target: { value: '0' } })
  await ui.flush()
  assert.deepEqual(ui.actions.at(-1), { action: 'policy', firstTimeout: 0 })
})

test('a pending or failed status never hides nodes started after the first network read', async t => {
  for (const pending of [true, false]) {
    let reads = 0, finish
    const ui = await mount(t, endpoint => {
      if (endpoint === 'status') return pending ? new Promise(resolve => { finish = resolve }) : { ok: false, error: 'timeout' }
      return { ok: true, mode: 'clash_isolated', nodes: ++reads > 1 ? [{ name: 'A', active: true }, { name: 'B' }] : [] }
    })
    await ui.expand('clash')
    const rows = ui.all().filter(n => n.props.className === 'dsh-gpt-node-row')
    assert.equal(rows.length, 2)
    assert.ok(!ui.button('切换', rows[1]).props.disabled)
    finish?.({ ok: false, error: 'timeout' })
    await ui.flush()
    assert.equal(reads, 2)
  }
})

function panelClock() {
  const timers = new Map()
  return {
    setTimeout(fn, ms) { timers.set(fn, ms); return fn },
    clearTimeout(fn) { timers.delete(fn) },
    fire(ms) {
      const matches = [...timers].filter(([, duration]) => duration === ms)
      assert.ok(matches.length, 'missing timer at ' + ms)
      for (const [fn] of matches) { timers.delete(fn); fn() }
    },
  }
}

test('a hung status fetch or incomplete JSON body releases controls and permits a fresh request', async t => {
  for (const stuck of ['fetch', 'json']) {
    const clock = panelClock()
    let first, signal, reads = 0
    const ui = await mount(t, (route, _, abortSignal) => {
      if (route === 'network') return { ok: true, mode: 'inherit', runtime: { connected: true } }
      if (reads++) return { ok: true, planType: 'pro', windows: [{ minutes: 10080, remaining: 64 }] }
      signal = abortSignal
      const pending = new Promise(resolve => { first = resolve })
      if (stuck === 'fetch') return pending
      const res = Response.json({})
      res.json = () => pending
      return res
    }, clock)
    assert.ok(!ui.button('诊断并修复').props.disabled)
    assert.ok(!ui.button('立即诊断').props.disabled)
    assert.doesNotMatch(ui.text(), /0 个模型|本机 Codex · 已连接/)
    clock.fire(25000)
    await ui.flush()
    assert.ok(signal.aborted)
    assert.match(ui.text(), /连接检查超时/)
    await ui.click(ui.button('刷新'))
    first({ ok: true, planType: 'plus', windows: [] })
    await ui.flush()
    assert.match(ui.text(), /Pro周额度64%/)
    assert.doesNotMatch(ui.text(), /Plus|连接检查超时/)
    assert.equal(reads, 2)
  }
})

test('a slow login exposes the first enabled alternative and a single click supersedes the pending refresh', async t => {
  const clock = panelClock()
  let old, active = 'A'
  const ui = await mount(t, (route, body, signal) => {
    if (route === 'status') {
      if (active === 'A') { old = signal; return new Promise(() => {}) }
      return { ok: true, planType: 'prolite', windows: [{ minutes: 10080, remaining: 76 }] }
    }
    if (body.action === 'select') active = body.node
    return { ok: true, mode: 'clash_isolated', nodePriority: ['A','C','B','D'], runtime: { connected: true },
      nodes: ['D','B','C','A'].map(name => ({ name, active: name === active, disabled: name === 'C' })) }
  }, clock)
  assert.equal(ui.button('切换到 B'), undefined)
  clock.fire(3000)
  await ui.flush()
  assert.match(ui.text(), /最多等待 25 秒/)
  await ui.click(ui.button('切换到 B'))
  assert.ok(old.aborted)
  assert.deepEqual(ui.actions.filter(a => a.action === 'select'), [{ action: 'select', node: 'B' }])
  assert.match(ui.text(), /Pro周额度76%/)
  assert.doesNotMatch(ui.text(), /当前线路响应较慢/)
})

test('manual repair during startup replaces a stuck status without a late overwrite', async t => {
  let signal, reply
  const ui = await mount(t, (route, body, abortSignal) => {
    if (route === 'status') {
      signal = abortSignal
      return new Promise(resolve => { reply = resolve })
    }
    if (body.action === 'repair') return {
      ok: true, mode: 'inherit', status: { ok: true, planType: 'pro', windows: [{ minutes: 10080, remaining: 55 }] },
      report: { ok: true, summary: '已修复', layers: [] },
    }
    return { ok: true, mode: 'inherit' }
  }, panelClock())
  await ui.click(ui.button('诊断并修复'))
  assert.equal(signal.aborted, true)
  reply({ ok: false, error: 'stale request' })
  await ui.flush()
  assert.match(ui.text(), /已修复.*Pro周额度55%/)
  assert.doesNotMatch(ui.text(), /stale request|刷新中/)
  assert.ok(!ui.button('刷新').props.disabled)
})

test('a failed login offers a quick switch only when the server reports a route failure', async t => {
  let failure = { ok: false, error: '请重新登录。', retryRoute: false }
  const ui = await mount(t, route => route === 'status' ? failure : {
    ok: true, mode: 'clash_isolated', nodes: [{ name: 'A', active: true }, { name: 'B' }],
  })
  assert.match(ui.text(), /请重新登录/)
  assert.equal(ui.button('切换到 B'), undefined)
  failure = { ok: false, error: '连接超时。', retryRoute: true }
  await ui.click(ui.button('刷新'))
  assert.ok(ui.button('切换到 B'))
  failure = { ok: false, error: '429 Too Many Requests', retryRoute: false }
  await ui.click(ui.button('刷新'))
  assert.equal(ui.button('切换到 B'), undefined)
})

test('a rejected model refresh removes the old login diagnostic, quota and plan', async t => {
  let failed = false
  const status = { ok: true, planType: 'pro', models: ['Test'], windows: [{ remaining: 83, minutes: 10080 }] }
  const report = { ok: true, summary: '连接正常', at: Date.now(), layers: [
    { label: 'ChatGPT 登录状态', detail: '已通过 Codex 登录', status: 'ok' },
  ] }
  const ui = await mount(t, (route, body) => {
    if (route === 'network') return { ok: true, mode: 'inherit', ...(body.action === 'diagnose' ? { status, report } : {}) }
    return failed ? Response.json({ ok: false, code: 'INVALID_CREDENTIAL', error: '重新登录后刷新' }, { status: 502 }) : status
  })
  await ui.click(ui.button('立即诊断'))
  assert.match(ui.text(), /连接正常.*已通过 Codex 登录.*周额度83%/)
  failed = true
  await ui.click(ui.button('刷新模型'))
  assert.match(ui.text(), /重新登录后刷新/)
  assert.doesNotMatch(ui.text(), /连接正常|已通过 Codex 登录|周额度83%|ChatGPT Pro/)
})

test('context panel saves presets, validates a custom value, supports Enter and resets to auto without a reconnect', async t => {
  let current = null, statusCalls = 0
  const ui = await mount(t, (route, body) => {
    if (route === 'status') { statusCalls++; return { ok: true, models: [] } }
    if (body.action === 'context') current = body.contextWindow
    return { ok: true, mode: 'inherit', contextSettings: {
      mode: current ? 'manual' : 'auto', contextWindow: current, model: 'gpt-sample',
      advertised: current ?? 232560, maximum: 828400, catalogMaximum: 828400,
    }, notice: body.action === 'context' ? '已保存' : '' }
  })
  const summary = () => ui.text(ui.find('data-collapsible', 'context'))
  const pick = async value => {
    ui.find('aria-label', '上下文窗口').props.onChange({ target: { value } })
    await ui.flush()
  }
  const input = () => ui.find('aria-label', '自定义上下文窗口')
  const save = () => ui.find('aria-label', '保存上下文窗口')
  const change = async value => {
    input().props.onChange({ target: { value } })
    await ui.flush()
  }
  assert.match(summary(), /自动.*232,560/)
  await ui.expand('context')
  assert.ok(save().props.disabled)
  await pick('512000')
  assert.equal(current, null)
  await ui.click(save())
  assert.match(summary(), /手动.*512,000/)
  assert.equal(ui.find('aria-label', '上下文窗口').props.value, '512000')
  await pick('custom')
  for (const value of ['', '-1', '0', '0.1', '12e4', '1M', '828401', 'hello', '9007199254740992']) {
    await change(value)
    assert.ok(save().props.disabled)
    assert.equal(input().props['aria-invalid'], true)
    assert.match(summary(), /828,400/)
  }
  await change('640,000')
  assert.match(summary(), /目标窗口 640,000/)
  await change('640k')
  assert.match(summary(), /目标窗口 640,000/)
  let prevented = false
  input().props.onKeyDown({ key: 'Enter', preventDefault() { prevented = true } })
  await ui.flush()
  assert.ok(prevented)
  assert.equal(current, 640000)
  assert.equal(input().props.value, '640000')
  await ui.click(ui.button('恢复自动'))
  assert.equal(current, null)
  assert.match(summary(), /自动.*232,560/)
  assert.equal(statusCalls, 1)
  assert.deepEqual(ui.actions.filter(a => a.action === 'context').map(a => a.contextWindow), [512000, 640000, null])
})

test('context follows the main session model immediately, preserving drafts without querying the server', async t => {
  const primary = { model: 'gpt-a', advertised: 512000, maximum: 828400, measured: 512000 }
  const other = { model: 'gpt-b', advertised: 380000, maximum: 380000,
    compaction: { headroom: 65536, ratio: 0.8, fraction: 0.16 } }
  const byModel = { 'gpt-a': primary, 'gpt-b': other }
  let current = { provider: 'chatgpt-yulia', model: 'gpt-b' }
  let active = 'main'
  const host = {
    useSessions: pick => pick({ byId: {
      hidden: { id: 'hidden', retainedBy: {} },
      [active]: { id: active, retainedBy: { mainView: 1 } },
    } }),
    directories: { directoryFor(id) {
      assert.equal(id, active)
      return { store: { getSnapshot: () => ({ current }), subscribe: () => () => {} } }
    } },
  }
  const ui = await mount(t, () => ({ ok: true, contextSettings: {
    ...primary, mode: 'manual', contextWindow: 512000, catalogMaximum: 828400, byModel,
  } }), {}, host)
  const summary = () => ui.text(ui.find('data-collapsible', 'context'))
  await ui.expand('context')
  assert.match(summary(), /手动.*380,000.*gpt-b 最多可用 380,000/)
  assert.doesNotMatch(summary(), /gpt-a|Codex 回报 512,000/)
  ui.find('aria-label', '上下文窗口').props.onChange({ target: { value: 'custom' } })
  await ui.flush()
  ui.find('aria-label', '自定义上下文窗口').props.onChange({ target: { value: '640K' } })
  current = { ...current, model: 'gpt-a' }
  await ui.flush()
  assert.match(summary(), /手动.*512,000.*gpt-a.*828,400/)
  active = 'second'
  current = { ...current, model: 'gpt-b' }
  await ui.flush()
  assert.match(summary(), /手动.*380,000.*gpt-b/)
  assert.equal(ui.find('aria-label', '自定义上下文窗口').props.value, '640K')
  current = { ...current, model: 'gpt-a' }
  await ui.flush()
  const select = () => ui.find('aria-label', '上下文窗口')
  assert.ok(ui.find('value', '64000', select()))
  select().props.onChange({ target: { value: '64000' } })
  await ui.flush()
  current = { ...current, model: 'gpt-b' }
  await ui.flush()
  assert.equal(select().props.value, 'custom')
  assert.equal(ui.find('aria-label', '自定义上下文窗口').props.value, '64000')
  assert.match(summary(), /不足以满足 DSH 自动压缩策略/)
  assert.deepEqual(ui.actions.map(a => a.action), ['read'])
})

test('the context panel keeps an unsaved draft after a rejected edit and explains an old ceiling', async t => {
  const ui = await mount(t, (route, body) => {
    if (route === 'status') return { ok: false, error: 'offline' }
    if (body.action === 'context') return { ok: false, error: '等待工具回传' }
    return { ok: true, mode: 'inherit', contextSettings: {
      mode: 'ceiling', contextWindow: 120000, advertised: 115200, model: 'sample',
      maximum: 500000, catalogMaximum: 800000,
    } }
  })
  await ui.expand('context')
  assert.match(ui.text(), /旧配置只限制/)
  const select = () => ui.find('aria-label', '上下文窗口')
  select().props.onChange({ target: { value: '512000' } })
  await ui.flush()
  assert.match(ui.text(), /sample 最多可用 500,000/)
  await ui.click(ui.find('aria-label', '保存上下文窗口'))
  assert.match(ui.text(), /等待工具回传/)
  assert.equal(select().props.value, '512000')
  assert.match(ui.text(), /旧版上限 · 115,200/)
  assert.equal(ui.actions.filter(a => a.action === 'context').length, 1)
})

test('the active DSH compression policy filters presets and warns without rewriting custom windows', async t => {
  const contextSettings = { mode: 'manual', contextWindow: 64000, advertised: 64000, model: 'test',
    compaction: { headroom: 65536, ratio: 0.8, fraction: 0.16 } }
  const ui = await mount(t, route => route === 'network' ? { ok: true, mode: 'inherit', contextSettings }
    : { ok: true, models: [] })
  await ui.expand('context')
  const choices = ui.find('aria-label', '上下文窗口')
  assert.equal(choices.props.value, 'custom')
  assert.ok(!ui.find('value', '64000', choices))
  assert.ok(ui.find('value', '128000', choices))
  assert.match(ui.text(), /DSH 自动压缩策略.*65,536/)
  assert.equal(ui.find('aria-label', '自定义上下文窗口').props.value, '64000')
  choices.props.onChange({ target: { value: '128000' } })
  await ui.flush()
  assert.doesNotMatch(ui.text(), /不足以满足/)
  assert.ok(!ui.actions.some(a => a.action === 'context'))
  const smaller = { ...contextSettings, compaction: { headroom: 4096, ratio: 0.8, retain: 1024 } }
  const second = await mount(t, route => route === 'network'
    ? { ok: true, mode: 'inherit', contextSettings: smaller } : { ok: true, models: [] })
  await second.expand('context')
  assert.equal(second.find('aria-label', '上下文窗口').props.value, '64000')
  assert.doesNotMatch(second.text(), /不足以满足/)
  const checkpoint = { ...contextSettings, compaction: { headroom: 4096, ratio: 0.9, retain: 0, summaryRoom: 21846 } }
  const third = await mount(t, route => route === 'network'
    ? { ok: true, mode: 'inherit', contextSettings: checkpoint } : { ok: true, models: [] })
  await third.expand('context')
  const options = third.find('aria-label', '上下文窗口')
  assert.ok(!third.find('value', '200000', options))
  assert.ok(third.find('value', '256000', options))
  assert.match(third.text(), /摘要至少需留出 21,846/)
  assert.equal(third.find('aria-label', '自定义上下文窗口').props.value, '64000')
})

test('quick switch reports progress and failure in place, then offers the next eligible node', async t => {
  let rejectSwitch, active = 'A', verify
  const ui = await mount(t, (route, body) => {
    if (route === 'status') return active === 'A' ? { ok: false, error: '连接检查超时', retryRoute: true }
      : new Promise(resolve => { verify = resolve })
    if (body.action === 'select') {
      if (body.node === 'B') return new Promise(resolve => { rejectSwitch = resolve })
      active = body.node
    }
    return { ok: true, mode: 'clash_isolated', nodes: ['A','B','C','D'].map(name =>
      ({ name, active: name === active, disabled: name === 'C' })) }
  }, panelClock())
  const top = () => ui.text(ui.find('data-section', 'diagnosis'))
  const pick = ui.button('切换到 B')
  pick.props.onClick()
  pick.props.onClick()
  await ui.flush()
  assert.match(top(), /正在切换到 B/)
  assert.equal(ui.actions.filter(a => a.action === 'select').length, 1)
  rejectSwitch({ ok: false, error: '独享节点切换失败。' })
  await ui.flush()
  assert.equal(ui.find('data-collapsible', 'clash').props['data-open'], 'false')
  assert.match(top(), /未切换到 B.*当前节点.*A/)
  assert.ok(ui.find('role', 'alert', ui.find('data-section', 'diagnosis')))
  await ui.click(ui.button('切换到 D'))
  assert.match(top(), /已切换到 D.*正在验证/)
  verify({ ok: true, models: ['M'], windows: [{ minutes: 10080, remaining: 79 }] })
  await ui.flush()
  assert.match(top(), /已切换到 D.*已验证/)
  assert.doesNotMatch(top(), /未切换到 B|超时|正在验证/)
  assert.deepEqual(ui.actions.filter(a => a.action === 'select').map(a => a.node), ['B', 'D'])
})

test('a switch without a confirmed readback never claims the previous node is active', async t => {
  let reads = 0
  const ui = await mount(t, (route, body) => {
    if (route === 'status') return { ok: false, error: '超时', retryRoute: true }
    if (body.action === 'select') return { ok: false, error: '暂时无法切换' }
    if (reads++) return { ok: false, error: '读取失败' }
    return { ok: true, mode: 'clash_isolated', nodes: [{ name: 'A', active: true }, { name: 'B' }] }
  })
  await ui.click(ui.button('切换到 B'))
  const notice = ui.text(ui.find('data-section', 'diagnosis'))
  assert.match(notice, /暂时无法切换/)
  assert.doesNotMatch(notice, /当前节点.*A|仍在使用 A|已切换到 B/)
  await ui.expand('clash')
  const rows = ui.all().filter(n => n.props.className === 'dsh-gpt-node-row')
  assert.ok(rows.every(row => !ui.text(row).includes('当前')))
  assert.match(ui.text(), /线路待确认/)
})

test('a failed status refresh cannot look fresh, show zero models or repeat the same error', async t => {
  let fail = false
  const ui = await mount(t, route => route === 'network' ? { ok: true, mode: 'inherit' } : fail
    ? { ok: false, error: '连接检查超时', retryRoute: true }
    : { ok: true, models: ['M'], planType: 'pro', windows: [{ minutes: 10080, remaining: 78 }] })
  fail = true
  await ui.click(ui.button('刷新'))
  assert.equal(ui.text().split('连接检查超时').length, 2)
  assert.doesNotMatch(ui.text(), /刚刚更新|0 个模型|78%/)
  assert.match(ui.text(), /上次成功/)
  assert.match(ui.text(ui.find('data-collapsible', 'models')), /尚未读取|未能读取/)
})

test('quota-only failures are explained once and a past diagnosis does not override a recovered status', async t => {
  let recovered = false
  const report = { ok: false, at: Date.now() - 60000, summary: 'ChatGPT 额度接口需要检查，请展开诊断详情。', layers: [] }
  const ui = await mount(t, route => route === 'network' ? { ok: true, mode: 'inherit', report }
    : { ok: true, models: ['M'], planType: 'pro', windows: recovered ? [{ minutes: 10080, remaining: 0 }] : [],
      warning: recovered ? '' : '暂时无法获取订阅额度。' })
  const quota = () => ui.text(ui.find('data-section', 'quota'))
  assert.match(quota(), /仍可尝试发送消息/)
  assert.doesNotMatch(quota(), /0%/)
  recovered = true
  await ui.click(ui.button('重试读取'))
  assert.match(quota(), /周额度0%/)
  assert.doesNotMatch(ui.text(), /额度接口需要检查|仍可尝试发送消息/)
  assert.ok(ui.button('上次诊断 ▾'))
})

test('latency and default order are previews until explicitly applied, with no switch or hidden edits', async t => {
  let nodePriority = ['C','A','B','D']
  const nodes = [{ name: 'A', active: true, delay: 97 }, { name: 'B', delay: 60 },
    { name: 'C', failed: true }, { name: 'D', disabled: true }]
  const ui = await mount(t, (route, body) => {
    if (route === 'status') return { ok: false, retryRoute: true, error: '超时' }
    if (body.action === 'priority') nodePriority = body.order
    return { ok: true, mode: 'clash_isolated', nodePriority, nodes }
  })
  await ui.expand('clash')
  const rows = () => ui.all().filter(n => n.props.className === 'dsh-gpt-node-row')
  const names = () => rows().map(n => ui.find('type', 'checkbox', n).props['aria-label'].split(' ').pop())
  assert.deepEqual(names(), ['C','A','B','D'])
  await ui.click(ui.button('按延迟查看'))
  assert.deepEqual(names(), ['B','A','C','D'])
  assert.match(ui.text(), /预览.*未修改/)
  assert.ok(ui.button('切换到 C'))
  assert.ok(rows().every(row => !row.props.draggable))
  assert.equal(ui.find('aria-label', '自动切换 B').props.disabled, true)
  assert.ok(!ui.find('title', '置顶'))
  await ui.click(ui.button('取消预览'))
  assert.deepEqual(names(), ['C','A','B','D'])
  assert.ok(rows().every(row => row.props.draggable))
  await ui.click(ui.button('默认顺序'))
  assert.deepEqual(names(), ['A','B','C','D'])
  assert.deepEqual(ui.actions, [{ action: 'read' }])
  await ui.click(ui.button('按延迟查看'))
  const apply = ui.button('应用为切换顺序')
  apply.props.onClick()
  apply.props.onClick()
  await ui.flush()
  assert.deepEqual(ui.actions.slice(1), [{ action: 'priority', order: ['B','A','C','D'], disabled: ['D'] }])
  assert.ok(!ui.button('取消预览'))
  assert.ok(ui.button('切换到 B'))
  assert.match(ui.text(rows()[1]), /A当前/)
  assert.match(ui.text(), /已保存/)
  await ui.click(ui.button('按延迟查看'))
  assert.equal(ui.button('应用为切换顺序').props.disabled, true)
  assert.match(ui.text(), /与当前顺序一致/)
})

test('a filtered or failed priority preview is not silently saved or discarded', async t => {
  let accepted = false
  const nodes = Array.from({ length: 12 }, (_, i) => ({ name: 'N' + i, active: !i, delay: 100 - i }))
  const ui = await mount(t, (route, body) => {
    if (route === 'status') return { ok: true }
    if (body.action === 'priority' && !accepted) return { ok: false, error: '暂时无法保存' }
    return { ok: true, mode: 'clash_isolated', nodes, nodePriority: body.order }
  })
  await ui.expand('clash')
  ui.find('data-input', 'node-search').props.onChange({ target: { value: 'N7' } })
  await ui.flush()
  await ui.click(ui.button('按延迟查看'))
  assert.equal(ui.button('应用为切换顺序').props.disabled, true)
  assert.match(ui.text(), /清空搜索/)
  await ui.click(ui.button('清空'))
  await ui.click(ui.button('应用为切换顺序'))
  assert.ok(ui.button('取消预览'))
  assert.equal(ui.text().split('暂时无法保存').length, 2)
  assert.deepEqual(ui.actions.map(a => a.action), ['read','priority','read'])
  accepted = true
  await ui.click(ui.button('应用为切换顺序'))
  assert.deepEqual(ui.actions.at(-1).order, nodes.map(n => n.name).reverse())
  assert.doesNotMatch(ui.text(), /暂时无法保存|取消预览/)
})

test('collapsed context distinguishes the saved target and available window, and drafts can be discarded locally', async t => {
  const ui = await mount(t, route => route === 'status' ? { ok: true } : {
    ok: true, mode: 'inherit', contextSettings: { mode: 'manual', model: 'model-B',
      contextWindow: 512000, advertised: 380000, maximum: 380000, catalogMaximum: 828400 },
  })
  const section = () => ui.find('data-collapsible', 'context')
  assert.match(ui.text(section()), /手动 512K.*可用 380,000 token/)
  await ui.expand('context')
  assert.match(ui.text(section()), /全部模型最高.*828,400/)
  const pick = () => ui.find('aria-label', '上下文窗口')
  pick().props.onChange({ target: { value: '200000' } })
  await ui.flush()
  await ui.click(ui.find('aria-expanded', 'true', section()))
  assert.match(ui.text(section()), /未保存.*512K.*380,000/)
  await ui.expand('context')
  assert.equal(pick().props.value, '200000')
  await ui.click(ui.button('撤销修改'))
  assert.equal(pick().props.value, '512000')
  assert.doesNotMatch(ui.text(section()), /未保存|撤销修改/)
  assert.deepEqual(ui.actions, [{ action: 'read' }])
})

test('manual dragging saves the visible order once and ignores unrelated dropped text', async t => {
  const nodes = [{ name: 'A', active: true }, { name: 'B' }, { name: 'C', disabled: true }]
  const ui = await mount(t, (route, body) => route === 'status' ? { ok: true }
    : { ok: true, mode: 'clash_isolated', nodes, nodePriority: body.order })
  await ui.expand('clash')
  const rows = () => ui.all().filter(n => n.props.className === 'dsh-gpt-node-row')
  rows()[1].props.onDrop({ dataTransfer: { getData: () => '' } })
  await ui.flush()
  assert.deepEqual(ui.actions, [{ action: 'read' }])
  rows()[1].props.onDragStart({})
  await ui.flush()
  rows()[0].props.onDrop({})
  await ui.flush()
  assert.deepEqual(ui.actions.slice(1), [{ action: 'priority', order: ['B','A','C'], disabled: ['C'] }])
  assert.equal(rows()[0].props['data-dragging'], undefined)
  assert.match(ui.text(rows()[0]), /#1B/)
})

test('the model list identifies the selected DSH model and labels the default effort as read-only', async t => {
  let current = { provider: 'chatgpt-yulia', model: 'm-2' }
  const store = { getSnapshot: () => ({ current }), subscribe: () => () => {} }
  const host = { useSessions: () => 'session', directories: { directoryFor: () => ({ store }) } }
  const ui = await mount(t, route => route === 'network' ? { ok: true } : {
    ok: true, modelDetails: [{ id: 'm-1', name: 'Alpha' },
      { id: 'm-2', name: 'Beta', efforts: ['low','high'], defaultEffort: 'high' }],
  }, {}, host)
  const models = () => ui.text(ui.find('data-collapsible', 'models'))
  assert.match(models(), /2 个模型.*当前.*Beta/)
  await ui.expand('models')
  assert.equal(ui.text(ui.find('data-current-model', 'm-2')), '当前')
  assert.match(models(), /模型菜单.*High · 默认/)
  current = { provider: 'other', model: 'm-2' }
  await ui.flush()
  assert.doesNotMatch(models(), /当前/)
  assert.equal(ui.find('data-current-model', 'm-2'), undefined)
})

test('the quota card gives the exact local reset time and asks for a refresh when overdue', async t => {
  let resetsAt = Math.floor(Date.now() / 1000) + 7200
  const ui = await mount(t, route => route === 'network' ? { ok: true, mode: 'inherit' }
    : { ok: true, planType: 'pro', windows: [{ minutes: 10080, remaining: 0, resetsAt }] })
  const detail = () => ui.text(ui.find('data-section', 'quota'))
  const exact = new Date(resetsAt * 1000).toLocaleString('zh-CN', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
  })
  assert.ok(detail().includes(exact))
  assert.match(detail(), /周额度0%.*后重置/)
  resetsAt -= 10000
  await ui.click(ui.button('刷新'))
  assert.match(detail(), /周额度0%已到重置时间，请刷新确认/)
  assert.doesNotMatch(detail(), /后重置|五小时|100%/)
})

test('a replacement status check has its own delay and manual refresh retires the old switch result', async t => {
  let checks = 0, reply, active = 'A'
  const clock = panelClock()
  const ok = { ok: true, planType: 'pro', windows: [{ minutes: 10080, remaining: 74 }] }
  const ui = await mount(t, (route, body) => {
    if (route === 'status') {
      checks++
      return checks < 3 ? new Promise(resolve => { reply = resolve }) : ok
    }
    if (body.action === 'select') active = body.node
    return { ok: true, mode: 'clash_isolated', nodes: ['A','B'].map(name => ({ name, active: name === active })) }
  }, clock)
  clock.fire(3000)
  await ui.flush()
  await ui.click(ui.button('切换到 B'))
  assert.match(ui.text(), /已切换到 B.*正在验证/)
  assert.doesNotMatch(ui.text(), /切换到 A|最多等待/)
  reply(ok)
  await ui.flush()
  assert.match(ui.text(), /已切换到 B.*已验证/)
  await ui.click(ui.button('刷新模型'))
  assert.doesNotMatch(ui.text(), /已切换到 B|切换到 A|正在验证/)
  assert.match(ui.text(), /周额度74%/)
})

test('a new status puts an expanded failed diagnostic back under the previous report', async t => {
  const report = { at: 100, ok: false, summary: '上次未能读取额度', layers: [
    { label: '额度', status: 'error', detail: '旧错误详情' },
  ] }
  const ui = await mount(t, (route, body) => {
    if (route === 'status') return { ok: true, planType: 'pro', windows: [{ minutes: 10080, remaining: 55 }] }
    if (body.action === 'diagnose') return { ok: true, mode: 'inherit', report, status: { ok: true, windows: [] } }
    return { ok: true, mode: 'inherit', report }
  })
  await ui.click(ui.button('立即诊断'))
  assert.match(ui.text(), /上次未能读取额度.*旧错误详情/)
  await ui.click(ui.button('重试读取'))
  assert.match(ui.text(), /周额度55%/)
  assert.doesNotMatch(ui.text(), /上次未能读取额度|旧错误详情/)
  await ui.click(ui.button('上次诊断 ▾'))
  assert.match(ui.text(), /上次诊断.*上次未能读取额度.*旧错误详情/)
})

test('a timed-out switch with the target active distinguishes the route from the missing acknowledgement', async t => {
  let active = 'A'
  const ui = await mount(t, (route, body) => {
    if (route === 'status') return { ok: false, retryRoute: true, error: '连接超时。' }
    if (body.action === 'select') {
      active = body.node
      return { ok: false, error: '操作等待超时。' }
    }
    return { ok: true, mode: 'clash_isolated', route: { activeNode: active, actual: '独享节点' },
      nodes: ['A','B'].map(name => ({ name, active: name === active })) }
  })
  const button = ui.button('切换到 B')
  assert.equal(button.props.style.whiteSpace, 'normal')
  await ui.click(button)
  const top = ui.text(ui.find('data-section', 'diagnosis'))
  assert.match(top, /已确认当前节点为 B.*保存结果待确认/)
  assert.doesNotMatch(top, /未切换到 B|未能确认切换到 B|已验证/)
  assert.deepEqual(ui.actions.map(a => a.action), ['read','select','read'])
})

test('closing the last panel cancels both stale API reads without awaiting their deadlines', async t => {
  const signals = new Map()
  const ui = await mount(t, (route, body, signal) => {
    signals.set(route, signal)
    return new Promise(() => {})
  }, panelClock())
  assert.equal(signals.size, 2)
  ui.dispose()
  await new Promise(resolve => setImmediate(resolve))
  for (const [route, signal] of signals) assert.equal(signal.aborted, true, route)
})

test('closing settings during save neither cancels nor repeats the write', async t => {
  let saved, writeSignal
  const state = { ok: true, mode: 'inherit', contextSettings: {
    mode: 'manual', model: 'test', contextWindow: 128000, advertised: 128000, maximum: 512000,
  } }
  const ui = await mount(t, (route, body, signal) => {
    if (route === 'status' || body.action === 'read') return state
    writeSignal = signal
    return new Promise(resolve => { saved = resolve })
  }, panelClock())
  await ui.expand('context')
  ui.find('aria-label', '上下文窗口').props.onChange({ target: { value: '200000' } })
  await ui.flush()
  const job = ui.find('aria-label', '保存上下文窗口').props.onClick()
  ui.dispose()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(writeSignal.aborted, false)
  saved(state)
  await job
  assert.deepEqual(ui.actions, [{ action: 'read' }, { action: 'context', contextWindow: 200000 }])
})

test('unmount during a manual refresh must not launch a follow-up network request', async t => {
  let statusReads = 0
  const ui = await mount(t, route => {
    if (route === 'network') return { ok: true, mode: 'inherit' }
    if (++statusReads > 1) return new Promise(() => {})
    return { ok: true, windows: [{ minutes: 10080, remaining: 58 }] }
  }, panelClock())
  const pending = ui.button('刷新').props.onClick()
  ui.dispose()
  await pending
  assert.equal(statusReads, 2)
  assert.deepEqual(ui.actions, [{ action: 'read' }])
})

test('quota and event times are local 24-hour values, including midnight across a year boundary', async t => {
  const year = new Date().getFullYear() + 1
  const local = new Date(year, 0, 1, 0, 5, 7)
  const ui = await mount(t, route => route === 'network' ? {
    ok: true, mode: 'inherit', history: [{ at: local.toISOString(), ok: true, summary: '成功' }],
  } : { ok: true, planType: 'pro', windows: [
    { minutes: 10080, remaining: 0, resetsAt: local.getTime() / 1000 },
    { minutes: 300, remaining: 80, resetsAt: new Date(year, 1, 28, 23, 59).getTime() / 1000 },
  ] })
  const panel = ui.find('data-section', 'quota')
  assert.match(ui.text(panel), /1\/1 00:05/)
  assert.match(ui.text(panel), /2\/28 23:59/)
  assert.equal(ui.find('aria-label', '周额度剩余').props['aria-valuenow'], 0)
  assert.equal(ui.find('aria-label', '五小时额度剩余').props['aria-valuenow'], 80)
  await ui.expand('logs')
  assert.match(ui.text(), /00:05:07成功/)
})

test('partial diagnostics omit unavailable counters while preserving real zeroes', async t => {
  const ui = await mount(t, () => ({ ok: true, runtime: {
    connected: true, active: 0, threads: 1, stats: { completed: 3, failed: 0 },
    context: { model: 'test', purpose: 'main', budget: 0 },
  }, lastUsage: { model: 'test', inputTokens: 2 } }))
  await ui.expand('connection')
  const details = ui.text(ui.find('data-collapsible', 'connection'))
  assert.match(details, /完成 3.*失败 0/)
  assert.match(details, /输入 2/)
  assert.doesNotMatch(details, /undefined|NaN|Infinity|工具步骤|合计|取消 0/)
})

test('reapplying the same client during a quota refresh discards the old account and busy state', async () => {
  let definition, dispose, badge, subscribe, pending, calls = 0
  const intervals = new Set()
  const window = {
    AbortController, setTimeout, clearTimeout,
    __ModuleLoader__: { load(plugin) { definition = plugin } },
    setInterval(fn) { intervals.add(fn); return fn },
    clearInterval(id) { intervals.delete(id) },
  }
  const fetch = async (_url, { signal }) => {
    if (++calls === 2) return new Promise(resolve => { pending = { resolve, signal } })
    return Response.json({ ok: true, windows: [{ minutes: 10080, remaining: calls === 1 ? 90 : 10 }] })
  }
  vm.runInNewContext(componentSource('gpt'), { window, fetch })
  const plugin = definition.factory(() => ({
    createElement: (type, props, ...children) => ({ type, props, children }),
    useSyncExternalStore(fn, read) { subscribe = fn; return read() },
  }))
  const mount = () => {
    plugin.apply({
      effect(fn) { dispose = fn() },
      slots: { inject: (_id, fn) => fn(), register(meta, fn) { if (meta.id.endsWith('-quota')) badge = fn } },
      get: key => key === 'modelDirectories' ? { directoryFor() {} } : undefined,
    })
    const view = badge({ directory: { getSnapshot: () => ({ current: { provider: 'chatgpt-yulia' } }) } })
    const first = view.type()
    return { render: view.type, first, off: subscribe(() => {}) }
  }
  const a = mount()
  await new Promise(r => setImmediate(r))
  assert.match(a.render().children[0], /90%/)
  a.render().props.onClick({ stopPropagation() {} })
  assert.equal(a.render().props.disabled, true)
  a.off()
  dispose()
  assert.equal(pending.signal.aborted, true)
  const b = mount()
  pending.resolve(Response.json({ ok: true, windows: [{ minutes: 10080, remaining: 70 }] }))
  await new Promise(r => setImmediate(r))
  assert.equal(calls, 3, JSON.stringify([b.render().children[0], b.render().props.disabled]))
  assert.doesNotMatch(b.first.children[0], /90%/)
  assert.match(b.render().children[0], /10%/)
  assert.equal(b.render().props.disabled, false)
  assert.equal(intervals.size, 1)
  dispose()
  assert.equal(intervals.size, 0)
  b.off()
})
