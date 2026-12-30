// Optional integration check with an explicitly selected Mihomo binary.
// All controllers, YAML, PID files and proxy entries belong to this test.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { IsolatedMihomoSidecar } from '../proxy/mihomo-sidecar.js'

const binary = process.env.DSH_AGY_MIHOMO_BIN
assert.ok(binary && existsSync(binary), 'Set DSH_AGY_MIHOMO_BIN to a trusted Mihomo executable.')
const parent = fileURLToPath(new URL('../../dist/', import.meta.url))
mkdirSync(parent, { recursive: true })
const root = mkdtempSync(join(parent, 'mihomo-local-'))
const source = join(root, 'fixture.yaml')
const nodes = names => writeFileSync(source, 'proxies:\n' + names.map(name =>
  '  - { name: ' + name + ', type: http, server: 127.0.0.1, port: 1 }\n').join(''))
const create = () => new IsolatedMihomoSidecar({
  isolatedDir: join(root, 'sidecar'),
  deps: { discoverClashSourceYaml: () => source },
})
const first = create()
const second = create()
const config = {
  mihomoBinary: resolve(binary),
  clashConfigPath: source,
  disabledNodes: ['DIRECT', 'REJECT', 'blocked'],
}
const reload = () => first.syncConfig({ ...config, force: true })
try {
  nodes(['A', 'B'])
  const a = await first.ensureStarted({ ...config, preferredNode: 'A' })
  assert.equal(a.activeNode, 'A', a.error)
  const owner = readFileSync(first.pidFile, 'utf8')
  const b = await second.ensureStarted({ ...config, preferredNode: 'B' })
  assert.equal(b.activeNode, 'B', b.error)
  assert.notEqual(first.isolatedDir, second.isolatedDir)
  assert.notEqual(a.port, b.port)
  assert.equal((await first.getClashState()).activeNode, 'A')
  assert.equal((await second.getClashState()).activeNode, 'B')
  await second.stop()
  assert.equal(readFileSync(first.pidFile, 'utf8'), owner)
  assert.equal((await first.getClashState()).activeNode, 'A')
  console.log('PASS independent directories, controllers, ports and shutdown', a.version)

  assert.ok((await first.selectNode('B')).ok)
  assert.equal((await first.getClashState()).activeNode, 'B')
  nodes(['B', 'C'])
  assert.equal((await reload()).activeNode, 'B')
  nodes(['blocked'])
  const rejected = await reload()
  assert.equal(rejected.ok, false)
  assert.equal(rejected.restored, true, rejected.error)
  assert.equal((await first.getClashState()).activeNode, 'B')
  nodes(['C'])
  assert.equal((await reload()).activeNode, 'C')
  assert.equal((await first.getClashState()).activeNode, 'C')
  console.log('PASS selection, retention, failed reload, rollback and replacement')
} finally {
  await Promise.all([first.stop(), second.stop()])
  assert.ok(!first.isRunning() && !second.isRunning())
  rmSync(root, { recursive: true, force: true, maxRetries: 5 })
}
