import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { scopeCodexHome } from '../codex-home.js'
import { launchSpec } from '../deployment.js'
import { AppServer, describe } from '../rpc.js'

function fixture(t, contents = 'HTTPS_PROXY=http://localhost:1') {
  const home = realpathSync(mkdtempSync(join(process.cwd(), 'codex-test-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  writeFileSync(join(home, '.env'), contents)
  writeFileSync(join(home, 'config.toml'), 'model = "test"')
  writeFileSync(join(home, 'auth.json'), '{}')
  return { CODEX_HOME: home, HtTp_Proxy: 'old', wss_proxy: 'old', NO_PROXY: '*', No_Proxy: '*' }
}

function supportsLinks(t, env) {
  const link = join(env.CODEX_HOME, 'test-link')
  try {
    symlinkSync(join(env.CODEX_HOME, 'config.toml'), link, 'file')
    unlinkSync(link)
    return true
  } catch (error) {
    if (error.code !== 'EPERM') throw error
    assert.throws(() => scopeCodexHome(env), /符号链接权限/)
    assert.deepEqual(readdirSync(env.CODEX_HOME).sort(), ['.env', 'auth.json', 'config.toml'])
    t.skip('File symlink permission is unavailable')
    return false
  }
}

test('inherit preserves Codex settings, other modes ignore stale proxy variables and disable system fallback', async t => {
  const env = fixture(t, '# export HTTPS_PROXY=test\nKEY=1')
  const original = { ...env }
  const url = 'http://127.0.0.1:12345'
  const manager = { resolveUpstream: async () => ({ mode: 'http' }), getGatewayUrl: async () => url }
  const spec = mode => launchSpec({ binary: 'codex-test', proxy: { mode } }, manager, env)
  const inherit = await spec('inherit')
  assert.deepEqual(inherit.env, original)
  assert.deepEqual(inherit.args, ['app-server'])
  const direct = await spec('direct')
  assert.equal(direct.env.NO_PROXY, '*')
  assert.deepEqual(Object.keys(direct.env).filter(k => /_proxy$/i.test(k)).sort(), ['NO_PROXY', 'no_proxy'])
  for (const mode of ['clash_isolated', 'clash_shared', 'custom']) {
    const scoped = await spec(mode)
    assert.equal(scoped.cleanup, undefined)
    assert.equal(scoped.env.CODEX_HOME, env.CODEX_HOME)
    assert.equal(scoped.env.NO_PROXY, '127.0.0.1,localhost,::1')
    assert.equal(scoped.env.HtTp_Proxy, undefined)
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'WS_PROXY', 'WSS_PROXY']) {
      assert.equal(scoped.env[key], url)
      assert.equal(scoped.env[key.toLowerCase()], url)
    }
    assert.ok(scoped.args.includes('features.system_proxy_fallback=false'))
    assert.ok(scoped.args.includes('features.respect_system_proxy=false'))
  }
  assert.deepEqual(env, original)
})

test('a proxy in .env creates private per-child links, including auth locks, for the life of that child only', async t => {
  const env = fixture(t, 'KEY=1\r\n export wss_proxy = "http://localhost:1"')
  if (!supportsLinks(t, env)) return
  const home = env.CODEX_HOME
  const initial = readdirSync(home)
  const spec = mode => launchSpec({ binary: process.execPath, proxy: { mode } }, {}, env)
  assert.equal((await spec('inherit')).env.CODEX_HOME, home)
  const first = await spec('direct')
  const second = await spec('direct')
  const dir = first.env.CODEX_HOME
  assert.equal(dirname(dir), home)
  assert.equal(first.modelCache, join(dir, 'models_cache.json'))
  assert.notEqual(dir, second.env.CODEX_HOME)
  assert.equal(existsSync(join(dir, '.env')), false)
  for (const name of ['auth.json', 'auth.lock', 'auth.json.lock', 'config.toml']) {
    assert.ok(lstatSync(join(dir, name)).isSymbolicLink())
  }
  assert.equal(realpathSync(join(dir, 'auth.json')), join(home, 'auth.json'))
  first.cleanup()
  first.cleanup()
  assert.ok(!existsSync(dir))
  assert.ok(existsSync(second.env.CODEX_HOME))
  second.args = [fileURLToPath(new URL('mock-codex.mjs', import.meta.url))]
  const server = new AppServer(second, () => {}, () => {})
  try { await server.initialize() } finally { server.close(); await server.waitForDisposal() }
  assert.ok(!existsSync(second.env.CODEX_HOME))
  assert.deepEqual(readdirSync(home), initial)
  assert.equal(readFileSync(join(home, 'auth.json'), 'utf8'), '{}')
  assert.equal(readFileSync(join(home, 'config.toml'), 'utf8'), 'model = "test"')
})

test('a conflicting home without file login fails before launch and a failed spawn releases its temporary links', async t => {
  const env = fixture(t)
  const home = env.CODEX_HOME
  if (!supportsLinks(t, env)) return
  const cleanup = scopeCodexHome(env)
  const missing = join(home, 'missing-codex')
  const server = new AppServer({ file: missing, args: [], env, cleanup }, () => {}, () => {})
  await server.waitForDisposal()
  assert.ok(!existsSync(env.CODEX_HOME))
  unlinkSync(join(home, 'auth.json'))
  assert.throws(() => scopeCodexHome({ CODEX_HOME: home }), /沿用 Codex/)
  assert.deepEqual(readdirSync(home).sort(), ['.env', 'config.toml'])
})

test('reading the rate limits endpoint is not itself evidence that the quota was exceeded', () => {
  const describeRead = detail => describe(Error('failed to fetch rate limits: ' + detail)).code
  assert.equal(describeRead('error sending request'), 'TRANSPORT')
  assert.equal(describeRead('connection timed out'), 'TIMEOUT')
  assert.equal(describeRead('401 unauthorized'), 'INVALID_CREDENTIAL')
  assert.equal(describeRead('429 Too Many Requests'), 'RATE_LIMIT')
  assert.equal(describeRead('usage limit reached'), 'RATE_LIMIT')
})
