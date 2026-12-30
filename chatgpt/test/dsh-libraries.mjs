// Integration tests only. Load the host libraries in a separate process, never
// opening the running desktop profile or unpacking its application resources.
import assert from 'node:assert/strict'
import { closeSync, existsSync, openSync, readFileSync, readSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { join, posix } from 'node:path'
import { pathToFileURL } from 'node:url'

export async function hostLibraries() {
  const resources = join(process.env.LOCALAPPDATA || '', 'Programs', 'DeepSeek Harness', 'resources')
  const lib = process.env.DSH_LIB || join(resources, 'app', 'dsh', 'node_modules', '@deepseek-ai')
  if (process.env.DSH_LIB || (!process.env.DSH_ASAR && existsSync(join(lib, 'cordis', 'lib', 'index.js')))) {
    return {
      load: name => import(pathToFileURL(join(lib, name, 'lib', 'index.js'))),
      ptcWorker: () => readFileSync(join(lib, 'dsh-ptc-runtime-node', 'lib', 'process.js'), 'utf8'),
      close() {},
    }
  }
  const archive = process.env.DSH_ASAR || join(resources, 'app.asar')
  if (!existsSync(archive)) throw new Error('请将 DSH_LIB 指向宿主的 @deepseek-ai 目录，或将 DSH_ASAR 指向 app.asar。')
  const { registerHooks } = await import('node:module')
  if (!registerHooks) throw new Error('请使用 Node.js 22.15+ 或 24 运行 ASAR 集成测试。')
  return loadArchive(archive, registerHooks)
}

// Handle the module shapes used by the Windows DSH 0.3.0-rc.5 smoke test.
// Only imports rooted in this archive participate in these Node hooks.
function loadArchive(archive, registerHooks) {
  const prefix = pathToFileURL(archive).href + '/'
  const fd = openSync(archive, 'r')
  function bytes(offset, size) {
    const data = Buffer.alloc(size)
    assert.equal(readSync(fd, data, 0, size, offset), size)
    return data
  }
  const header = bytes(0, 16)
  const base = 8 + header.readUInt32LE(4)
  const root = JSON.parse(bytes(16, header.readUInt32LE(12)))
  const locate = path => path.split('/').reduce((entry, key) => entry?.files?.[key], root)
  function read(path) {
    const entry = locate(path)
    if (entry?.offset == null) throw new Error('Missing DSH archive entry ' + path)
    return bytes(base + Number(entry.offset), entry.size).toString()
  }
  function choose(value) {
    if (typeof value === 'string') return value
    if (value) return choose(value.node) || choose(value.import) || choose(value.default)
  }
  function resolveName(spec, parent) {
    if (spec.startsWith('.')) return posix.join(posix.dirname(parent), spec)
    const name = spec.split('/').slice(0, spec.startsWith('@') ? 2 : 1).join('/')
    const sub = spec.slice(name.length)
    for (let dir = posix.dirname(parent); ; dir = posix.dirname(dir)) {
      const folder = posix.join(dir, 'node_modules', name)
      if (locate(folder)) {
        const pkg = JSON.parse(read(folder + '/package.json'))
        const target = choose(pkg.exports?.['.' + sub] || (!sub && pkg.exports))
        return posix.join(folder, target || sub || pkg.main || 'index.js')
      }
      if (dir === posix.dirname(dir)) throw new Error('Missing dependency ' + spec + ' from ' + parent)
    }
  }
  const hooks = registerHooks({
    resolve(spec, context, next) {
      if (spec.startsWith(prefix)) return { url: spec, shortCircuit: true }
      if (!context.parentURL?.startsWith(prefix) || isBuiltin(spec)) return next(spec, context)
      const path = resolveName(spec, context.parentURL.slice(prefix.length))
      const file = [path, path + '.js', path + '/index.js'].find(p => locate(p)?.size)
      if (!file) throw new Error('Cannot resolve dependency ' + spec + ' at ' + path)
      return { url: prefix + file, shortCircuit: true }
    },
    load(url, context, next) {
      if (!url.startsWith(prefix)) return next(url, context)
      const path = url.slice(prefix.length)
      const format = path.endsWith('.json') ? 'json' : path.endsWith('.cjs') ? 'commonjs' : 'module'
      return { shortCircuit: true, format, source: read(path) }
    },
  })
  const load = name => import(prefix + 'dsh/node_modules/@deepseek-ai/' + name + '/lib/index.js')
  const ptcWorker = () => read('dsh/node_modules/@deepseek-ai/dsh-ptc-runtime-node/lib/process.js')
  return { load, ptcWorker, close() { hooks.deregister(); closeSync(fd) } }
}
