import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
const tmpdir = () => process.cwd()
import { join } from 'node:path'
import test from 'node:test'
import {
  IsolatedMihomoSidecar,
  pickFreeLoopbackPort,
  buildIsolatedControllerAddress,
  discoverClashSourceYaml,
  discoverMihomoBinary,
  reapStaleSidecar,
  sanitizeClashYamlForSidecar,
} from '../proxy/mihomo-sidecar.js'
import { ProxyManager } from '../proxy/manager.js'

test('sanitizeClashYamlForSidecar strips conflicting runtime keys, preserves proxies/anchors/hosts, and isolates proxy-providers', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-sidecar-yaml-'))
  try {
    const srcDir = join(root, 'clash-src')
    const isoDir = join(root, 'isolated')
    mkdirSync(join(srcDir, 'providers'), { recursive: true })
    writeFileSync(join(srcDir, 'providers', 'airport.yaml'), 'proxies:\n  - { name: P1, type: ss, server: 1.2.3.4, port: 443 }\n', 'utf8')

    const sampleYaml = [
      'mode: direct',
      'mixed-port: 7897',
      'port: 7890',
      'socks-port: 7891',
      'allow-lan: true',
      'external-controller: 127.0.0.1:9097',
      'external-controller-pipe: \\\\.\\pipe\\verge-mihomo',
      'secret: topsecret',
      'tun:',
      '  enable: true',
      '  stack: system',
      'dns:',
      '  enable: true',
      '  enhanced-mode: fake-ip',
      'listeners:',
      '  - name: old-in',
      '    type: mixed',
      '    port: 9999',
      'profile:',
      '  store-selected: true',
      'p: &common_provider',
      '  type: http',
      '  interval: 300',
      'hosts:',
      '  my-node.internal: 10.0.0.5',
      'proxy-providers:',
      '  AirportSub:',
      '    <<: *common_provider',
      '    url: https://example.com/sub',
      '    path: ./providers/airport.yaml',
      '    interval: 600',
      'proxies:',
      '  - name: Node-US',
      '    type: vless',
      '    server: 1.1.1.1',
      '    port: 443',
      'proxy-groups:',
      '  - name: PROXY',
      '    type: select',
      '    proxies:',
      '      - Node-US',
      'rules:',
      '  - GEOIP,CN,DIRECT',
      '  - MATCH,PROXY',
    ].join('\n')

    const res = sanitizeClashYamlForSidecar(sampleYaml, {
      mixedPort: 18999,
      sourceDir: srcDir,
      isolatedDir: isoDir,
    })

    assert.equal(res.hasProxiesOrProviders, true)
    assert.match(res.yaml, /^mode: global$/m)
    assert.match(res.yaml, /^mixed-port: 18999$/m)
    assert.match(res.yaml, /^bind-address: 127\.0\.0\.1$/m)
    assert.match(res.yaml, /^allow-lan: false$/m)
    assert.match(res.yaml, /enable: false/)
    // Conflicting keys stripped
    assert.ok(!/^mixed-port: 7897$/m.test(res.yaml))
    assert.ok(!/^external-controller: 127/m.test(res.yaml))
    assert.ok(!/^listeners:/m.test(res.yaml))
    assert.ok(!/^rules:/m.test(res.yaml))
    assert.ok(!/GEOIP,CN,DIRECT/.test(res.yaml))
    assert.ok(!/verge-mihomo/.test(res.yaml))
    // Preserved blocks
    assert.match(res.yaml, /^p: &common_provider/m)
    assert.match(res.yaml, /^hosts:/m)
    assert.match(res.yaml, /my-node\.internal: 10\.0\.0\.5/)
    assert.match(res.yaml, /name: Node-US/)
    assert.match(res.yaml, /^proxy-groups:/m)
    // Provider file copied into isolatedDir/providers to prevent write lock conflict with main Clash
    assert.equal(res.copiedProviders.length, 1)
    assert.equal(existsSync(res.copiedProviders[0].dest), true)
    assert.ok(readFileSync(res.copiedProviders[0].dest, 'utf8').includes('P1'))
    assert.ok(!res.yaml.includes('./providers/airport.yaml'))
    assert.match(res.yaml, /interval: 0/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('reapStaleSidecar only kills orphan PID whose command line matches our isolatedDir marker', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-sidecar-reap-'))
  try {
    const isoDir = join(root, 'mihomo-sidecar')
    mkdirSync(isoDir, { recursive: true })
    const pidFile = join(isoDir, 'sidecar.pid.json')

    // Case 1: PID reused by unrelated process (e.g. main Clash Verge) -> MUST NOT kill
    writeFileSync(pidFile, JSON.stringify({ pid: 4242, ownerPid: 12, isolatedDir: isoDir }), 'utf8')
    const killed1 = []
    const r1 = await reapStaleSidecar({
      isLive: pid => pid === 4242,
      pidFile,
      isolatedDir: isoDir,
      inspectCmdlineFn: async () => 'C:\\Program Files\\Clash Verge\\verge-mihomo.exe -d C:\\AppData\\clash-verge',
      killFn: (pid) => killed1.push(pid),
    })
    assert.equal(r1.killed, false)
    assert.deepEqual(killed1, [])
    assert.equal(existsSync(pidFile), false)

    // Case 2: PID belongs to our isolated sidecar -> MUST kill cleanly
    writeFileSync(pidFile, JSON.stringify({ pid: 5252, ownerPid: 12, isolatedDir: isoDir }), 'utf8')
    const killed2 = []
    const r2 = await reapStaleSidecar({
      isLive: pid => pid === 5252,
      pidFile,
      isolatedDir: isoDir,
      inspectCmdlineFn: async () => `verge-mihomo.exe -d "${isoDir}" -f "${join(isoDir, 'runtime.yaml')}"`,
      killFn: (pid) => killed2.push(pid),
    })
    assert.equal(r2.killed, true)
    assert.deepEqual(killed2, [5252])
    assert.equal(existsSync(pidFile), false)

    for (const ownerPid of [undefined, process.pid]) {
      const record = JSON.stringify({ pid: 4242, ownerPid, isolatedDir: isoDir })
      writeFileSync(pidFile, record)
      const result = await reapStaleSidecar({
        pidFile, isolatedDir: isoDir, isLive: () => true,
        inspectCmdlineFn: async () => 'mihomo -d ' + isoDir + ' -f ' + join(isoDir, 'runtime.yaml'),
        killFn: pid => killed2.push(pid),
      })
      assert.equal(result.inUse, true)
      assert.equal(readFileSync(pidFile, 'utf8'), record)
      assert.deepEqual(killed2, [5252])
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('discoverMihomoBinary, discoverClashSourceYaml, and buildIsolatedControllerAddress resolve platform targets cleanly', () => {
  const winBin = discoverMihomoBinary({
    platform: 'win32',
    env: { ProgramFiles: 'C:\\Program Files', PATH: '' },
    existsFn: (p) => p.endsWith('verge-mihomo.exe'),
  })
  assert.ok(winBin.endsWith('verge-mihomo.exe'))

  const winCtl = buildIsolatedControllerAddress({ isolatedDir: 'C:\\tmp\\iso', pid: 100, platform: 'win32', rand: 'abc123' })
  assert.equal(winCtl.transport, 'pipe')
  assert.equal(winCtl.flag, '-ext-ctl-pipe')
  assert.equal(winCtl.target, '\\\\.\\pipe\\dsh-gpt-mihomo-100-abc123')

  const unixCtl = buildIsolatedControllerAddress({ isolatedDir: '/tmp/iso', pid: 100, platform: 'darwin', rand: 'abc123' })
  assert.equal(unixCtl.flag, '-ext-ctl-unix')
  assert.ok(unixCtl.target.endsWith('ctl-100-abc123.sock'))

  const root = mkdtempSync(join(tmpdir(), 'dsh-sidecar-src-'))
  try {
    const f = join(root, 'custom.yaml')
    writeFileSync(f, 'proxies:\n  - name: N1\n', 'utf8')
    assert.equal(discoverClashSourceYaml({ configured: f }), f)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('IsolatedMihomoSidecar fails gracefully when -t preflight fails without spawning orphan child', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-sidecar-fail-'))
  try {
    const srcYaml = join(root, 'clash-verge.yaml')
    writeFileSync(srcYaml, 'proxies:\n  - name: NodeA\n    type: vless\n', 'utf8')
    let spawned = false
    const sidecar = new IsolatedMihomoSidecar({
      isolatedDir: join(root, 'iso'),
      deps: {
        discoverMihomoBinary: () => '/fake/mihomo',
        discoverClashSourceYaml: () => srcYaml,
        pickFreePort: async () => 18123,
        validateConfigFn: async () => ({ ok: false, error: 'invalid yaml syntax' }),
        spawnFn: () => { spawned = true; throw new Error('should not spawn') },
        reapStaleFn: async () => ({ killed: false }),
      },
    })
    const res = await sidecar.ensureStarted()
    assert.equal(res.ok, false)
    assert.match(res.error, /invalid yaml syntax/)
    assert.equal(spawned, false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('isolated startup requires a verified eligible node, including simultaneous startup requests', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-sidecar-select-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const yaml = join(root, 'source.yaml')
  writeFileSync(yaml, 'proxies:\n  - name: Work\n    type: ss\n')
  let current = 'DIRECT'
  let behavior = 'reject'
  const sidecar = new IsolatedMihomoSidecar({ isolatedDir: join(root, 'iso'), deps: {
    discoverMihomoBinary: () => 'dummy', discoverClashSourceYaml: () => yaml,
    pickFreePort: async () => 23456, portReady: async () => true, validateConfigFn: async () => ({ ok: true }), reapStaleFn: async () => {},
    spawnFn: () => Object.assign(new EventEmitter(), {
      exitCode: null, kill() { this.killed = true; this.emit('exit') },
    }),
    mihomoRequest: async (_, path, options) => {
      if (path === '/version') return { status: 200, json: { version: 'test' } }
      if (path === '/proxies') return { status: 200, json: { proxies: {
        GLOBAL: { now: current, all: ['DIRECT', 'Work'] }, DIRECT: { type: 'Direct' }, Work: { type: 'Shadowsocks' },
      } } }
      if (path === '/proxies/GLOBAL') {
        if (behavior === 'accept') current = options.body.name
        return { status: behavior === 'reject' ? 500 : 204 }
      }
      throw new Error('Unexpected request')
    },
  } })
  try {
    assert.equal((await sidecar.ensureStarted({ disabledNodes: ['Work'] })).ok, false)
    for (behavior of ['reject', 'no-change']) {
      const results = await Promise.all([sidecar.ensureStarted(), sidecar.ensureStarted()])
      assert.ok(results.every(result => !result.ok))
      assert.equal(sidecar.isRunning(), false)
    }
    behavior = 'accept'
    const result = await sidecar.ensureStarted()
    assert.ok(result.ok)
    assert.equal(result.activeNode, 'Work')
    current = 'DIRECT'
    assert.equal((await sidecar.ensureStarted()).ok, false)
  } finally { await sidecar.stop() }
})

test('a live controller can publish a provider selector before its members are ready', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-provider-start-'))
  const yaml = join(root, 'source.yaml')
  writeFileSync(yaml, 'proxy-providers:\n  local: { type: file, path: ./cache.yaml }\n')
  writeFileSync(join(root, 'cache.yaml'), 'proxies: []\n')
  const group = 'DSH-GPT-Providers'
  let reads = 0, current = 'DIRECT', member = 'Other'
  const writes = []
  const sidecar = new IsolatedMihomoSidecar({ isolatedDir: join(root, 'iso'), deps: {
    discoverMihomoBinary: () => 'dummy', discoverClashSourceYaml: () => yaml,
    pickFreePort: async () => 23456, portReady: async () => true, validateConfigFn: async () => ({ ok: true }),
    spawnFn: () => Object.assign(new EventEmitter(), {
      exitCode: null, kill() { this.killed = true; this.emit('exit') },
    }),
    mihomoRequest: async (_, path, options) => {
      if (path === '/version') return { status: 200, json: { version: 'test' } }
      if (path === '/proxies') return { status: 200, json: { proxies: {
        GLOBAL: { now: current, all: ['DIRECT', group] }, DIRECT: { type: 'Direct' },
        [group]: { type: 'Selector', now: member, all: ++reads === 1 ? ['DIRECT'] : ['Other', 'Work'] },
      } } }
      if (path === '/providers/proxies') return { status: 200, json: { providers: {
        local: { vehicleType: 'File', proxies: reads < 3 ? [] : ['Other', 'Work'].map(name => ({ name, type: 'Http' })) },
      } } }
      writes.push([path, options.body.name])
      if (path === '/proxies/' + group) member = options.body.name
      else if (path === '/proxies/GLOBAL') current = options.body.name
      else throw Error('Unexpected request')
      return { status: 204 }
    },
  } })
  t.after(async () => { await sidecar.stop(); rmSync(root, { recursive: true, force: true }) })
  const start = () => sidecar.ensureStarted({ preferredNode: 'Work', disabledNodes: ['Other'] })
  const results = await Promise.all([start(), start()])
  assert.ok(results.every(result => result.ok && result.activeNode === 'Work'))
  assert.deepEqual(writes, [['/proxies/' + group, 'Work'], ['/proxies/GLOBAL', group]])
  assert.equal(reads, 4)
})

test('strict isolated mode skips shared discovery, fallback never silently uses a direct port', async () => {
  let lookups = 0
  const config = { mode: 'clash_isolated', isolated: { allowSharedFallback: false } }
  const manager = new ProxyManager({ getProxyConfig: () => config, deps: {
    sidecar: { ensureStarted: async () => ({ ok: false }), stop: async () => {} },
    getClashState: async () => { lookups++; return { available: true, mixedPort: 7890, mode: 'direct' } },
  } })
  try {
    assert.equal((await manager.resolveUpstream()).mode, 'error')
    assert.equal(lookups, 0)
    config.isolated.allowSharedFallback = true
    assert.equal((await manager.resolveUpstream()).mode, 'error')
    assert.equal(lookups, 1)
  } finally { await manager.close() }
})

test('ProxyManager orchestrates all 4 modes, stops sidecar when leaving clash_isolated, and falls back cleanly on sidecar failure', async () => {
  let sidecarStopped = 0
  let sidecarStarted = 0
  let sidecarShouldFail = false
  let currentCfg = { mode: 'clash_isolated', customUrl: '', isolated: { node: 'Node-JP', nodePriority: ['Node-JP'], disabledNodes: ['DIRECT'] } }

  const fakeSidecar = {
    running: false,
    port: 0,
    activeNode: null,
    async ensureStarted({ preferredNode } = {}) {
      sidecarStarted += 1
      if (sidecarShouldFail) return { ok: false, error: '未找到本机 mihomo 内核' }
      this.running = true
      this.port = 18444
      this.activeNode = preferredNode || 'Node-JP'
      return { ok: true, port: this.port, activeNode: this.activeNode }
    },
    async stop() {
      if (this.running) sidecarStopped += 1
      this.running = false
      this.port = 0
    },
    getStatus() {
      return { running: this.running, port: this.port, activeNode: this.activeNode, version: 'v1.19.35', error: '' }
    },
    getController() { return this.running ? { available: true, transport: 'pipe', target: '\\.\\pipe\\fake' } : null },
  }

  const manager = new ProxyManager({
    getProxyConfig: () => currentCfg,
    getDoctorConfig: () => ({ enabled: true, proxyUrl: '', clash: { enabled: true, group: 'PROXY', nodePriority: [], disabledNodes: ['DIRECT', 'REJECT'] } }),
    deps: {
      sidecar: fakeSidecar,
      getClashState: async () => ({ available: true, mixedPort: 7897, activeNode: 'Main-HK', mode: 'rule', tunEnabled: false }),
      readSystemProxy: async () => '',
    },
  })

  try {
    const gwUrl = await manager.getGatewayUrl()
    assert.match(gwUrl, /^http:\/\/dsh:[a-f0-9]+@127\.0\.0\.1:\d+$/)

    // 1. clash_isolated resolves to sidecar port
    const up1 = await manager.resolveUpstream()
    assert.equal(up1.mode, 'http')
    assert.equal(up1.upstreamUrl, 'http://127.0.0.1:18444')
    assert.equal(sidecarStarted, 1)

    // 2. Switch to direct -> sidecar stops immediately
    currentCfg = { ...currentCfg, mode: 'direct' }
    await manager.applyConfig(currentCfg)
    assert.equal(sidecarStopped, 1)
    const up2 = await manager.resolveUpstream()
    assert.equal(up2.mode, 'direct')

    // 3. Switch to custom SOCKS5
    currentCfg = { ...currentCfg, mode: 'custom', customUrl: 'socks5://127.0.0.1:10808' }
    await manager.applyConfig(currentCfg)
    const up3 = await manager.resolveUpstream()
    assert.equal(up3.mode, 'socks5')
    assert.equal(up3.upstreamUrl, 'socks5://127.0.0.1:10808')

    // 4. Switch back to clash_isolated when sidecar fails -> graceful fallback to clash_shared 7897!
    sidecarShouldFail = true
    currentCfg = { ...currentCfg, mode: 'clash_isolated' }
    await manager.applyConfig(currentCfg)
    const up4 = await manager.resolveUpstream()
    assert.equal(up4.mode, 'http')
    assert.equal(up4.upstreamUrl, 'http://127.0.0.1:7897')
    assert.equal(up4.fallbackUsed, true)
  } finally {
    await manager.close()
  }
})

test('isolated reload keeps active provider cache intact on failed preflight and controller rollback', async t => {
  const root = mkdtempSync(join(tmpdir(), 'sync-case-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const iso = join(root, 'iso')
  const yaml = join(root, 'source.yaml')
  const cache = join(root, 'cache.yaml')
  writeFileSync(yaml, 'proxy-providers:\n  local:\n    type: file\n    path: ./cache.yaml\n')
  writeFileSync(cache, 'initial')
  let current = 'A', valid = true, reject = true
  const sidecar = new IsolatedMihomoSidecar({ isolatedDir: iso, deps: {
    discoverMihomoBinary: () => 'dummy', discoverClashSourceYaml: () => yaml,
    pickFreePort: async () => 23456, portReady: async () => true, validateConfigFn: async () => ({ ok: valid }), reapStaleFn: async () => {},
    spawnFn: () => Object.assign(new EventEmitter(), {
      exitCode: null, kill() { this.killed = true; this.emit('exit') },
    }),
    mihomoRequest: async (_, path, options) => {
      if (path === '/version') return { status: 200, json: { version: 'test' } }
      if (path === '/proxies') return { status: 200, json: { proxies: {
        GLOBAL: { now: current, all: ['A', 'B'] }, A: { type: 'Shadowsocks' }, B: { type: 'Shadowsocks' },
      } } }
      if (path === '/proxies/GLOBAL') { current = options.body.name; return { status: 204 } }
      if (path === '/configs?force=true') {
        current = 'DIRECT'
        if (reject && options.body.path.endsWith('next.yaml')) throw new Error('reload disconnected')
        return { status: 204 }
      }
      throw new Error('Unexpected request')
    },
  } })
  try {
    assert.ok((await sidecar.ensureStarted()).ok)
    const previous = sidecar.runtimeYamlPath
    const original = readFileSync(previous, 'utf8')
    writeFileSync(cache, 'changed')
    valid = false
    assert.equal((await sidecar.syncConfig({ force: true })).ok, false)
    assert.equal(readFileSync(join(iso, 'providers', '1-cache.yaml'), 'utf8'), 'initial')
    valid = true
    const result = await sidecar.syncConfig({ force: true })
    assert.equal(result.restored, true)
    assert.equal(sidecar.activeNode, 'A')
    assert.equal(readFileSync(previous, 'utf8'), original)
    reject = false
    assert.ok((await sidecar.syncConfig({ force: true })).ok)
    assert.notEqual(sidecar.runtimeYamlPath, previous)
    assert.equal(readFileSync(join(iso, 'providers-next', '1-cache.yaml'), 'utf8'), 'changed')
    const stopped = await sidecar.syncConfig({ force: true, disabledNodes: ['A','B'] })
    assert.equal(stopped.stopped, true)
    assert.equal(sidecar.isRunning(), false)
  } finally { await sidecar.stop() }
})

test('skip ports reserved for UDP even when TCP allocated them successfully', async () => {
  const attempts = []
  const port = await pickFreeLoopbackPort(async candidate => {
    attempts.push(candidate)
    if (!candidate) throw Object.assign(new Error('UDP excluded'), { code: 'EACCES' })
    if (attempts.length === 2) throw Object.assign(new Error('occupied'), { code: 'EADDRINUSE' })
    return candidate
  })
  assert.equal(attempts[0], 0)
  assert.equal(attempts.length, 3)
  assert.ok(port >= 20000 && port < 49152)
  await assert.rejects(pickFreeLoopbackPort(async () => {
    throw Object.assign(new Error('occupied'), { code: 'EACCES' })
  }), /TCP.*UDP/)
  assert.ok(await pickFreeLoopbackPort() > 0)
})

test('Mihomo can report a working controller with a closed listener, repair once and verify the new port', async t => {
  const root = mkdtempSync(join(tmpdir(), 'rebind-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const yaml = join(root, 'fixture.yaml')
  writeFileSync(yaml, 'proxies:\n  - name: A\n    type: ss\n')
  let next = 12000, live = 0, attempts = 0, accept = true
  const sidecar = new IsolatedMihomoSidecar({ isolatedDir: join(root, 'iso'), deps: {
    discoverMihomoBinary: () => 'dummy', discoverClashSourceYaml: () => yaml,
    pickFreePort: async () => ++next, portReady: async port => port === live,
    validateConfigFn: async () => ({ ok: true }), reapStaleFn: async () => {},
    spawnFn: () => Object.assign(new EventEmitter(), {
      exitCode: null, kill() { this.killed = true; this.emit('exit') },
    }),
    mihomoRequest: async (_, path, opts) => {
      if (path === '/version') return { status: 200, json: { version: 'test' } }
      if (path === '/proxies') return { status: 200, json: { proxies: {
        GLOBAL: { now: 'A', all: ['A'] }, A: { type: 'Shadowsocks' },
      } } }
      if (path === '/configs') {
        assert.equal(opts.method, 'PATCH')
        attempts++
        if (accept) live = opts.body['mixed-port']
        return { status: 204 }
      }
      throw new Error('Unexpected request')
    },
  } })
  try {
    const initial = await sidecar.ensureStarted()
    assert.equal(initial.port, 12002)
    assert.match(readFileSync(sidecar.runtimeYamlPath, 'utf8'), /mixed-port: 12002/)
    live = 0
    const results = await Promise.all([sidecar.ensureStarted(), sidecar.ensureStarted()])
    assert.ok(results.every(r => r.ok && r.port === 12003 && r.activeNode === 'A'))
    assert.equal(attempts, 2)
    live = 0
    accept = false
    assert.equal((await sidecar.ensureStarted()).ok, false)
    assert.equal(attempts, 5)
  } finally { await sidecar.stop() }
})

test('inline provider layout isolates quoted paths and keeps nested fields, URLs and existing groups', () => {
  const sourceDir = join(process.cwd(), 'mock')
  const isolatedDir = join(sourceDir, 'sidecar')
  const path = join(sourceDir, 'node, #1.yaml')
  for (const inline of [true, false]) {
    const fields = '{type: http, path: "node, #1.yaml", interval: 900, url: "https://example.invalid/list?a=1,b#c", health-check: {interval: 100}}'
    const entry = '"P,1": ' + fields
    const source = (inline ? 'proxy-providers: {' + entry + '}' : 'proxy-providers:\n  ' + entry) +
      ' # comment\nproxy-groups: [{name: DSH-GPT-Providers, type: select, use: ["P,1"]}]'
    const result = sanitizeClashYamlForSidecar(source, {
      sourceDir, isolatedDir, mixedPort: 1234,
      existsFn: value => value === path, mkdirFn() {}, copyFileFn() {},
    })
    assert.equal(result.copiedProviders.length, 1)
    assert.equal(result.copiedProviders[0].src, path)
    assert.equal(result.copiedProviders[0].dest, join(isolatedDir, 'providers', '1-node___1.yaml'))
    assert.match(result.yaml, /interval: 0, url: "https:\/\/example.invalid\/list\?a=1,b#c"/)
    assert.match(result.yaml, /health-check: \{interval: 100\}/)
    assert.match(result.yaml, /# comment/)
    assert.match(result.yaml, /include-all-providers: true/)
    assert.notEqual(result.providerGroup, 'DSH-GPT-Providers')
    assert.match(result.yaml, /name: DSH-GPT-Providers, type: select/)
  }
})

test('block provider isolation leaves nested health checks and transport paths untouched', () => {
  const source = [
    'proxy-providers:', '  main:', '    type: file', '    path: cache.yaml', '    interval: 600',
    '    health-check:', '      enable: true', '      interval: 180',
    '  other:', '      type: inline', '      payload:', '        - name: example',
    '          ws-opts:', '            path: /example', '      interval: 500',
  ].join('\n')
  const result = sanitizeClashYamlForSidecar(source, {
    sourceDir: process.cwd(), isolatedDir: join(process.cwd(), 'iso'), mixedPort: 1234,
    existsFn: path => path === join(process.cwd(), 'cache.yaml'), mkdirFn() {}, copyFileFn() {},
  })
  assert.equal(result.copiedProviders.length, 1)
  assert.equal(result.yaml.match(/interval: 0/g)?.length, 2)
  assert.match(result.yaml, /interval: 180/)
  assert.match(result.yaml, /path: \/example/)
})


test('stop invalidates pending preflight, keeps its reserved directory until it settles and never spawns late', async () => {
  const base = mkdtempSync(join(tmpdir(), 'dsh-preflight-'))
  const src = join(base, 'source.yaml'), isolatedDir = join(base, 'core')
  const gate = Promise.withResolvers(), started = Promise.withResolvers()
  let spawned = 0
  writeFileSync(src, 'proxies:\n  - name: A\n    type: ss\n')
  const deps = {
    discoverMihomoBinary: () => 'mock', discoverClashSourceYaml: () => src,
    pickFreePort: async () => 11009,
    validateConfigFn: async () => { started.resolve(); return gate.promise },
    spawnFn: () => { spawned++; throw new Error('cancelled preflight') },
  }
  const first = new IsolatedMihomoSidecar({ isolatedDir, deps })
  const second = new IsolatedMihomoSidecar({ isolatedDir, deps: { ...deps,
    validateConfigFn: async () => ({ ok: false, error: 'stub' }),
  } })
  try {
    const pending = first.ensureStarted()
    await started.promise
    await first.stop()
    assert.ok(existsSync(first.pidFile))
    await second.ensureStarted()
    assert.notEqual(first.pidFile, second.pidFile)
    assert.ok(existsSync(first.pidFile))
    gate.resolve({ ok: true })
    assert.equal((await pending).aborted, true)
    assert.equal(spawned, 0)
    assert.equal(first.isRunning(), false)
    assert.equal(existsSync(first.pidFile), false)
    assert.equal(existsSync(second.pidFile), false)
  } finally {
    gate.resolve({ ok: false })
    await Promise.all([first.stop(), second.stop(), first.startingPromise])
    rmSync(base, { recursive: true, force: true })
  }
})
