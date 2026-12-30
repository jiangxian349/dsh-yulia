// Optional integration test. No discovery of subscriptions or shared controller.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { discoverMihomoBinary, IsolatedMihomoSidecar } from '../proxy/mihomo-sidecar.js'
import { ProxyManager } from '../proxy/manager.js'
import { probeProxyProtocol } from '../proxy/gateway.js'
import { getClashState, mihomoRequest } from '../proxy/clash.js'

const binary = discoverMihomoBinary()
assert.ok(binary, 'Set DSH_GPT_MIHOMO_BIN to the installed Mihomo executable.')
const root = mkdtempSync(join(process.cwd(), 'mihomo-local-'))
const source = join(root, 'fixture.yaml')
// A loopback-only HTTP proxy answers the provider's actual health check.
let probes = 0
const proxy = createServer(socket => {
  socket.on('error', () => {})
  socket.setTimeout(2000, () => socket.destroy())
  let input = ''
  socket.on('data', chunk => {
    input += chunk.toString()
    if (!input.includes('\r\n\r\n')) return
    if (input.startsWith('CONNECT ')) {
      input = ''
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      return
    }
    probes++
    setTimeout(() => socket.end('HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n'), 10)
  })
})
const sidecar = new IsolatedMihomoSidecar({ isolatedDir: join(root, 'sidecar') })
const second = new IsolatedMihomoSidecar({ isolatedDir: join(root, 'sidecar') })
const backups = ['dead1', 'dead2', 'dead3', 'dead4', 'B']
const measured = []
const cfg = { mode: 'clash_isolated', isolated: {
  mihomoBinary: binary, clashConfigPath: source, allowSharedFallback: false, node: 'A', disabledNodes: ['blocked'],
  nodePriority: backups,
} }
const write = names => writeFileSync(source, 'proxies:\n' + names.map(name =>
  '  - { name: ' + name + ', type: http, server: 127.0.0.1, port: 1 }\n').join(''))
const manager = new ProxyManager({ getProxyConfig: () => structuredClone(cfg), deps: {
  sidecar, getClashState: async () => assert.fail('Must not contact shared controller'),
  // Only the external latency measurement is simulated.
  mihomoRequest: async (_, path) => {
    const name = path.split('/')[2]
    measured.push(name)
    return name.startsWith('dead') ? { status: 504 } : { status: 200, json: { delay: 10 } }
  },
} })
try {
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  write(['A', ...backups])
  const initial = await manager.resolveUpstream()
  assert.equal(initial.activeNode, 'A', initial.error)
  assert.ok((await probeProxyProtocol(initial.upstreamUrl)).ok)
  console.log('PASS isolated Mihomo startup, controller and mixed port', sidecar.version)
  assert.equal(await manager.failover(() => true), true)
  assert.deepEqual(measured, backups)
  assert.equal((await sidecar.getClashState()).activeNode, 'B')
  console.log('PASS the real isolated controller selected the fifth backup after four failed probes')
  write(['B', 'C'])
  const sync = () => sidecar.syncConfig({ ...cfg.isolated, preferredNode: 'A', force: true })
  assert.equal((await sync()).activeNode, 'B')
  write(['blocked'])
  const rejected = await sync()
  assert.equal(rejected.restored, true, JSON.stringify(rejected))
  assert.equal((await manager.resolveUpstream()).activeNode, 'B')
  write(['C'])
  assert.equal((await sync()).activeNode, 'C')
  assert.equal((await manager.resolveUpstream()).activeNode, 'C')
  console.log('PASS controller failover, retained selection, rollback and replacement')
  const owner = readFileSync(sidecar.pidFile, 'utf8')
  const memberList = names => writeFileSync(join(root, 'cache.yaml'), 'proxies:\n' + names.map(name =>
    '  - {name: ' + name + ', type: http, server: 127.0.0.1, port: ' + proxy.address().port + '}\n').join(''))
  memberList(['First', 'Second', 'blocked'])
  writeFileSync(source, 'proxy-providers:\n  demo: {type: file, path: ./cache.yaml, interval: 3600}\n')
  const other = await second.ensureStarted({ ...cfg.isolated, preferredNode: 'Second' })
  assert.equal(other.activeNode, 'Second', other.error)
  assert.notEqual(second.isolatedDir, sidecar.isolatedDir)
  assert.notEqual(other.port, sidecar.port)
  assert.equal(readFileSync(sidecar.pidFile, 'utf8'), owner)
  assert.equal((await sidecar.getClashState()).activeNode, 'C')
  assert.ok((await second.selectNode('First')).ok)
  assert.equal((await second.getClashState()).activeNode, 'First')
  const shared = await getClashState({}, { controller: second.getController() })
  assert.equal(shared.activeNode, 'First')
  assert.equal(shared.fallbackAllowed, true)
  await second.stop()
  assert.equal(readFileSync(sidecar.pidFile, 'utf8'), owner)
  assert.equal((await sidecar.getClashState()).activeNode, 'C')
  console.log('PASS two isolated instances share a base folder without terminating or overwriting each other')

  writeFileSync(source, 'proxy-providers:\n  demo:\n    type: file\n    path: ./cache.yaml\n' +
    'proxy-groups:\n  - {name: PROXY, type: select, use: [demo]}\n')
  assert.equal((await sync()).activeNode, 'First')
  assert.deepEqual((await manager.isolatedNodes()).map(n => n.name), ['First', 'Second'])
  assert.match(sidecar.nodeDelayPath('Second'), /^\/providers\/proxies\/demo\/Second\/healthcheck$/)
  const localProbe = sidecar.nodeDelayPath('Second') + '?timeout=2000&url=' + encodeURIComponent('http://127.0.0.1:1/probe')
  const result = await mihomoRequest(sidecar.getController(), localProbe, { timeoutMs: 3000 })
  assert.ok(result.status === 200 && result.json?.delay > 0 && probes > 0, JSON.stringify(result))
  console.log('PASS provider-specific latency probe via the real controller and a loopback-only proxy')
  assert.equal(await manager.failover(() => true), true)
  assert.equal((await manager.resolveUpstream()).activeNode, 'Second')
  memberList(['blocked'])
  const restore = await sync()
  assert.equal(restore.restored, true, JSON.stringify(restore))
  assert.equal((await manager.resolveUpstream()).activeNode, 'Second')
  memberList(['Changed'])
  assert.equal((await sync()).activeNode, 'Changed')
  write(['Standalone'])
  assert.equal((await sync()).activeNode, 'Standalone')
  console.log('PASS inline and block provider selection, disabled nodes, failover, cache rollback and return to direct entries')
} finally {
  proxy.close()
  await second.stop()
  await manager.close()
  assert.ok(!sidecar.isRunning())
  rmSync(root, { recursive: true, force: true, maxRetries: 5 })
}
