const net = require('node:net')
const { syncBuiltinESMExports } = require('node:module')
const cp = require('node:child_process')
const path = require('node:path')
const home = require('node:os').homedir()
if (!home.startsWith(path.resolve(__dirname, '../../dist/perf-rust/host/host-')))
  throw Error('Expected isolated host profile')
const connect = net.Socket.prototype.connect
net.Socket.prototype.connect = function (...args) {
  const p = Array.isArray(args[0]) ? args[0] : args
  const opt = typeof p[0] === 'object' ? p[0] : { host: p[1], port: p[0] }
  const remote = opt?.host || 'localhost'
  if (!['localhost', '127.0.0.1', '::1'].includes(remote) || opt?.path)
    throw Error('Only isolated MCP loopback traffic is allowed')
  return connect.apply(this, args)
}
for (const method of ['spawn', 'spawnSync', 'execFile', 'execFileSync']) {
  const run = cp[method]
  cp[method] = function (file, args, ...rest) {
    const base = path.basename(String(file)).toLowerCase()
    if (
      ![
        'node',
        'node.exe',
        'cmd',
        'cmd.exe',
        'bash.exe',
        'sh.exe',
        'sh',
        'bash',
        'taskkill.exe',
        'taskkill',
      ].includes(base)
    )
      throw Error('No real executable allowed ' + base)
    const call = JSON.stringify(args)
    if (!/taskkill/.test(base) && !/mock-agy-acp\.mjs|mock-codex\.mjs/.test(call))
      throw Error('Expected isolated mock subprocess')
    return run.call(this, file, args, ...rest)
  }
}
syncBuiltinESMExports()
