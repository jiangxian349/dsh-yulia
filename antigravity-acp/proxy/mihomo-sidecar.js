/**
 * Isolated lightweight Mihomo sidecar orchestrator (zero third-party dependencies).
 *
 * Architectural attributions:
 * - Dedicated per-purpose local Mihomo port isolation inspired by
 *   github.com/Rain-kl/PoolX (MIT).
 * - Ordinary-user sidecar & named-pipe controller conventions follow public
 *   Mihomo CLI flags (`-d`, `-f`, `-t`, `-ext-ctl-pipe`/`-ext-ctl-unix`).
 *   No external GPL source code is copied.
 */
import { hasProxyYamlNodes, prepareProxyYaml, readProxyYaml, readSidecarNodes } from '../../shared/native-sidecar.js'
import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { mihomoRequest } from '../doctor/clash.js'

const STRIP_TOP_LEVEL_KEYS = new Set([
  'port', 'socks-port', 'redir-port', 'tproxy-port', 'mixed-port', 'listeners', 'inbounds',
  'external-controller', 'external-controller-tls', 'external-controller-unix', 'external-controller-pipe',
  'external-controller-cors', 'external-ui', 'external-ui-name', 'external-ui-url', 'secret',
  'tun', 'tuic-server', 'ss-config', 'vmess-config', 'ebpf', 'iptables', 'sniffer',
  'dns', 'mode', 'allow-lan', 'bind-address', 'profile', 'rules', 'rule-providers', 'sub-rules',
  'geodata-mode', 'geo-auto-update', 'geo-update-interval', 'geox-url', 'geodata-loader',
  'geosite-matcher', 'log-level', 'find-process-mode', 'unified-delay', 'ipv6', 'authentication',
  'skip-auth-prefixes', 'lan-allowed-ips', 'lan-disallowed-ips',
  'tunnels', 'external-doh-server', 'tls', 'interface-name', 'routing-mark',
])

const INTERNAL_PSEUDO_TYPES = new Set(['Compatible', 'Pass', 'PassRule', 'Reject', 'RejectDrop'])
const WRAPPER_GROUP_TYPES = new Set(['Selector', 'URLTest', 'Fallback', 'LoadBalance'])
const SPECIAL_NODE_TYPES = new Set(['Direct', 'Reject', 'RejectDrop', 'Compatible', 'Pass', 'PassRule'])
const TOP_LEVEL_KEY_RE = /^(?:'([^'\r\n]+)'|"([^"\r\n]+)"|([A-Za-z0-9_][A-Za-z0-9_.-]*))\s*:(.*)$/
const PORT_CONFLICT_RE = /address already in use|eaddrinuse|only one usage of each socket address|bind:|listen tcp/i

export function defaultSidecarDir(env = process.env) {
  const override = String(env.DSH_AGY_SIDECAR_DIR || '').trim()
  if (override) return override
  return join(homedir(), '.dsh', 'cache', 'antigravity-acp', 'mihomo-sidecar')
}

function toYamlSafePath(filePath) {
  return String(filePath || '').replaceAll('\\', '/')
}

/** Check whether raw YAML text declares a non-empty top-level `proxies` or `proxy-providers` block. */
export function yamlHasProxiesOrProviders(rawYaml) {
  const hasNodes = hasProxyYamlNodes(rawYaml)
  if (hasNodes != null) return hasNodes
  const lines = String(rawYaml || '').replace(/^\uFEFF/, '').split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const m = TOP_LEVEL_KEY_RE.exec(lines[i])
    if (!m) continue
    const key = (m[1] || m[2] || m[3] || '').toLowerCase()
    if (key !== 'proxies' && key !== 'proxy-providers') continue
    const inlineVal = String(m[4] || '').replace(/\s+#.*$/, '').trim()
    if (inlineVal && inlineVal !== '[]' && inlineVal !== '{}' && inlineVal !== 'null' && inlineVal !== '~') {
      return true
    }
    if (!inlineVal) {
      for (let j = i + 1; j < lines.length; j += 1) {
        const next = lines[j]
        const nextTrim = next.trim()
        if (!nextTrim || nextTrim.startsWith('#')) continue
        if (TOP_LEVEL_KEY_RE.test(next)) break
        if (/^(?:\s+\S|-\s+)/.test(next)) return true
        break
      }
    }
  }
  return false
}

/**
 * Sanitize a user's Clash / Mihomo YAML for isolated sidecar execution without
 * any third-party YAML library.
 *
 * - Strips all conflicting ports, controllers, TUN, DNS, and GeoIP/GeoSite rules.
 * - Preserves `proxies`, `proxy-providers`, `proxy-groups`, `hosts`, and YAML anchors.
 * - Copies any local `proxy-providers` cache files into `<isolatedDir>/providers/`
 *   and sets `interval: 0` to prevent Windows file-lock contention with the main client.
 * - Forces `mode: global` so Mihomo exposes every node/provider under `GLOBAL`.
 */
export function sanitizeClashYamlForSidecar(rawYaml, options) {
  const result = prepareSidecarYaml(rawYaml, options)
  if (Buffer.isBuffer(result.yaml)) result.yaml = result.yaml.toString('utf8')
  return result
}

function prepareSidecarYaml(rawYaml, {
  mixedPort,
  sourceDir = '',
  isolatedDir = '',
  providerDir = 'providers',
  copyFileFn = copyFileSync,
  existsFn = existsSync,
  mkdirFn = mkdirSync,
} = {}) {
  const keptLines = []
  const copiedProviders = []
  let currentTopKey = ''
  let skipping = false
  let hasProxiesOrProviders = false
  let providerCounter = 0

  const isolateProviderPath = (rawPath) => {
    const cleanRaw = String(rawPath || '').trim()
    if (!cleanRaw) return ''
    const resolvedSrc = isAbsolute(cleanRaw) ? cleanRaw : (sourceDir ? resolve(sourceDir, cleanRaw) : '')
    if (!isolatedDir) return resolvedSrc || cleanRaw
    providerCounter += 1
    const destDir = join(isolatedDir, providerDir)
    const base = basename(resolvedSrc || cleanRaw).replace(/[^A-Za-z0-9._-]/g, '_') || `provider-${providerCounter}.yaml`
    const destPath = join(destDir, `${providerCounter}-${base}`)
    try {
      mkdirFn(destDir, { recursive: true })
      if (resolvedSrc && existsFn(resolvedSrc)) {
        copyFileFn(resolvedSrc, destPath)
        copiedProviders.push({ src: resolvedSrc, dest: destPath })
      }
    } catch { /* still point to isolatedDir/providers so main Clash dir is never written */ }
    return destPath
  }

  const rewriteProvider = line => {
    // Support flow-style provider mappings (e.g. `Sub: { type: http, path: ./p.yaml, interval: 600 }`)
    if (line.includes('{') && line.includes('}')) {
      let rewritten = line.replace(/(\binterval\s*:\s*)\d+/g, '$10')
      rewritten = rewritten.replace(/(\bpath\s*:\s*)(?:'([^']*)'|"([^"]*)"|([^,}\s#]+))/g, (_m, prefix, sq, dq, bare) => {
        const rawPath = (sq ?? dq ?? bare ?? '').trim()
        const target = isolateProviderPath(rawPath)
        return target ? `${prefix}"${toYamlSafePath(target)}"` : `${prefix}${rawPath}`
      })
      return rewritten
    }
    // Rewrite block-style interval to 0 so isolated sidecar never races main Clash for provider writes
    const intervalMatch = /^(\s*interval\s*:)\s*\d+.*$/.exec(line)
    if (intervalMatch) {
      return `${intervalMatch[1]} 0`
    }
    const pathMatch = /^(\s*path\s*:)\s*(?:'([^'\r\n]*)'|"([^"\r\n]*)"|([^#\r\n]+?))\s*(#.*)?$/.exec(line)
    if (pathMatch && isolatedDir) {
      const rawPath = (pathMatch[2] ?? pathMatch[3] ?? pathMatch[4] ?? '').trim()
      const target = isolateProviderPath(rawPath)
      if (target) {
        return `${pathMatch[1]} "${toYamlSafePath(target)}"`
      }
    }
    return line
  }

  const header = [
    '# Generated by dsh-acp-yulia isolated proxy sidecar',
    'mode: global',
    `mixed-port: ${Number(mixedPort) || 0}`,
    'allow-lan: false',
    'bind-address: 127.0.0.1',
    'log-level: warning',
    'ipv6: true',
    'unified-delay: true',
    "external-controller: ''",
    'tun:',
    '  enable: false',
    'dns:',
    '  enable: false',
    'profile:',
    '  store-selected: false',
    '  store-fake-ip: false',
    '',
  ].join('\n') + '\n'
  const prepared = prepareProxyYaml(rawYaml, header, rewriteProvider)
  if (prepared) return { yaml: prepared.yaml, copiedProviders, hasProxiesOrProviders: prepared.hasProxiesOrProviders }

  const lines = String(rawYaml || '').replace(/^\uFEFF/, '').split(/\r?\n/)
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed === '---' || trimmed === '...') continue
    const topMatch = TOP_LEVEL_KEY_RE.exec(line)
    if (topMatch) {
      currentTopKey = (topMatch[1] || topMatch[2] || topMatch[3] || '').toLowerCase()
      skipping = STRIP_TOP_LEVEL_KEYS.has(currentTopKey)
      if (currentTopKey === 'proxies' || currentTopKey === 'proxy-providers') {
        hasProxiesOrProviders = true
      }
    }
    if (skipping) continue

    keptLines.push(currentTopKey === 'proxy-providers' ? rewriteProvider(line) : line)
  }

  return {
    yaml: header + (keptLines.length ? keptLines.join('\n') + '\n' : ''),
    copiedProviders,
    hasProxiesOrProviders,
  }
}

/** Discover an installed Mihomo / Clash Meta executable on the local host (no bundled binary). */
export function discoverMihomoBinary({
  configured = '',
  platform = process.platform,
  env = process.env,
  existsFn = existsSync,
} = {}) {
  const cleanCfg = String(configured || env.DSH_AGY_MIHOMO_BIN || '').trim()
  if (cleanCfg && existsFn(cleanCfg)) return cleanCfg

  const home = homedir()
  const candidates = []
  if (platform === 'win32') {
    const pf = env.ProgramFiles || 'C:\\Program Files'
    const pf86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
    const localAppData = env.LOCALAPPDATA || join(home, 'AppData', 'Local')
    candidates.push(
      join(pf, 'Clash Verge', 'verge-mihomo.exe'),
      join(pf, 'Clash Verge', 'verge-mihomo-alpha.exe'),
      join(localAppData, 'Programs', 'Clash Verge', 'verge-mihomo.exe'),
      join(pf, 'Mihomo Party', 'resources', 'sidecar', 'mihomo.exe'),
      join(pf, 'Mihomo Party', 'resources', 'sidecar', 'mihomo-alpha.exe'),
      join(localAppData, 'Programs', 'mihomo-party', 'resources', 'sidecar', 'mihomo.exe'),
      join(pf, 'Clash Nyanpasu', 'mihomo.exe'),
      join(pf, 'FlClash', 'FlClashCore.exe'),
      join(pf86, 'Clash Verge', 'verge-mihomo.exe'),
    )
  } else if (platform === 'darwin') {
    candidates.push(
      '/Applications/Clash Verge.app/Contents/MacOS/verge-mihomo',
      '/Applications/Clash Verge.app/Contents/MacOS/verge-mihomo-alpha',
      '/Applications/Mihomo Party.app/Contents/Resources/sidecar/mihomo',
      '/opt/homebrew/bin/mihomo',
      '/usr/local/bin/mihomo',
    )
  } else {
    candidates.push(
      '/usr/bin/verge-mihomo',
      '/usr/local/bin/mihomo',
      '/usr/bin/mihomo',
      join(home, '.local', 'bin', 'mihomo'),
    )
  }

  const pathEnv = String(env.PATH || env.Path || '')
  const exeNames = platform === 'win32'
    ? ['verge-mihomo.exe', 'mihomo.exe', 'clash-meta.exe']
    : ['verge-mihomo', 'mihomo', 'clash-meta']
  for (const dir of pathEnv.split(delimiter).filter(Boolean)) {
    const cleanDir = dir.trim().replace(/^"|"$/g, '')
    if (!cleanDir) continue
    for (const name of exeNames) candidates.push(join(cleanDir, name))
  }

  for (const cand of candidates) {
    try {
      if (existsFn(cand)) return cand
    } catch { /* ignore */ }
  }
  return ''
}

/** Windows fallback: inspect running Mihomo / Clash Verge processes to find custom-drive or portable installs. */
export function discoverRunningMihomoBinaryWindows({ platform = process.platform, existsFn = existsSync, execFn = null } = {}) {
  if (platform !== 'win32') return Promise.resolve('')
  if (typeof execFn === 'function') {
    return Promise.resolve(execFn()).then((p) => {
      const clean = String(p || '').trim()
      return clean && existsFn(clean) ? clean : ''
    }).catch(() => '')
  }
  const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
  const psExe = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const cmd = existsSync(psExe) ? psExe : 'powershell.exe'
  const filter = "Name='verge-mihomo.exe' OR Name='verge-mihomo-alpha.exe' OR Name='mihomo.exe' OR Name='mihomo-alpha.exe' OR Name='clash-meta.exe' OR Name='FlClashCore.exe'"
  return new Promise((resolveBin) => {
    execFile(
      cmd,
      ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter "${filter}" -ErrorAction SilentlyContinue | Select-Object -ExpandProperty ExecutablePath -First 1)`],
      { timeout: 2500, windowsHide: true },
      (err, stdout) => {
        if (err) { resolveBin(''); return }
        const found = String(stdout || '').split(/\r?\n/).map((s) => s.trim()).find(Boolean) || ''
        resolveBin(found && existsFn(found) ? found : '')
      },
    )
  })
}

/** Enumerate candidate Clash / Mihomo runtime YAML files containing nodes, sorted by suitability and freshness. */
export function discoverClashSourceYamlCandidates({
  configured = '',
  binaryPath = '',
  platform = process.platform,
  env = process.env,
  existsFn = existsSync,
  statFn = statSync,
  readFileFn = readFileSync,
} = {}) {
  const cleanCfg = String(configured || env.DSH_AGY_CLASH_CONFIG || '').trim()
  if (cleanCfg && existsFn(cleanCfg)) return [cleanCfg]

  const home = homedir()
  const candidates = []
  if (platform === 'win32') {
    const appData = env.APPDATA || join(home, 'AppData', 'Roaming')
    candidates.push(
      join(appData, 'io.github.clash-verge-rev.clash-verge-rev', 'clash-verge.yaml'),
      join(appData, 'io.github.clash-verge-rev.clash-verge-rev', 'config.yaml'),
      join(appData, 'clash-verge', 'clash-verge.yaml'),
      join(appData, 'mihomo-party', 'work', 'config.yaml'),
      join(appData, 'mihomo-party', 'mihomo.yaml'),
      join(appData, 'mihomo-party', 'config.yaml'),
      join(appData, 'clash-nyanpasu', 'clash-config.yaml'),
      join(appData, 'flclash', 'config.yaml'),
      join(home, '.config', 'mihomo', 'config.yaml'),
      join(home, '.config', 'clash', 'config.yaml'),
    )
    if (binaryPath) {
      const binDir = dirname(String(binaryPath))
      candidates.push(
        join(binDir, '.config', 'clash-verge.yaml'),
        join(binDir, '.config', 'config.yaml'),
        join(binDir, 'data', 'work', 'config.yaml'),
      )
    }
  } else if (platform === 'darwin') {
    const appSupport = join(home, 'Library', 'Application Support')
    candidates.push(
      join(appSupport, 'io.github.clash-verge-rev.clash-verge-rev', 'clash-verge.yaml'),
      join(appSupport, 'clash-verge', 'clash-verge.yaml'),
      join(appSupport, 'mihomo-party', 'work', 'config.yaml'),
      join(appSupport, 'mihomo-party', 'mihomo.yaml'),
      join(home, '.config', 'mihomo', 'config.yaml'),
      join(home, '.config', 'clash', 'config.yaml'),
    )
  } else {
    const xdg = env.XDG_CONFIG_HOME || join(home, '.config')
    candidates.push(
      join(xdg, 'io.github.clash-verge-rev.clash-verge-rev', 'clash-verge.yaml'),
      join(xdg, 'clash-verge', 'clash-verge.yaml'),
      join(xdg, 'mihomo-party', 'work', 'config.yaml'),
      join(xdg, 'mihomo-party', 'mihomo.yaml'),
      join(xdg, 'mihomo', 'config.yaml'),
      join(xdg, 'clash', 'config.yaml'),
    )
  }

  const seen = new Set()
  const verified = []
  const unverifiedFallback = []
  for (let idx = 0; idx < candidates.length; idx += 1) {
    const file = candidates[idx]
    if (seen.has(file)) continue
    seen.add(file)
    try {
      if (!existsFn(file)) continue
      const st = statFn(file)
      if (!st || st.size <= 0) continue
      const base = basename(file).toLowerCase()
      const fullConfigBias = base === 'clash-verge.yaml' || base === 'clash-config.yaml' || base === 'mihomo.yaml' ? 1 : 0
      try {
        const content = readFileFn === readFileSync ? readProxyYaml(file) : readFileFn(file, 'utf8')
        if (yamlHasProxiesOrProviders(content)) {
          verified.push({ file, mtimeMs: st.mtimeMs || 0, fullConfigBias, idx })
        }
      } catch {
        // If mocked existsFn/statFn points to non-readable path, retain as fallback only
        unverifiedFallback.push({ file, mtimeMs: st.mtimeMs || 0, fullConfigBias, idx })
      }
    } catch { /* ignore */ }
  }

  const sortItems = (arr) => arr.sort((a, b) => (b.mtimeMs - a.mtimeMs) || (b.fullConfigBias - a.fullConfigBias) || (a.idx - b.idx))
  sortItems(verified)
  sortItems(unverifiedFallback)
  return [...verified, ...unverifiedFallback].map((item) => item.file)
}

/** Discover the user's best local Clash / Mihomo runtime YAML config containing nodes. */
export function discoverClashSourceYaml(opts = {}) {
  return discoverClashSourceYamlCandidates(opts)[0] || ''
}

export function buildIsolatedControllerAddress({
  isolatedDir,
  pid = process.pid,
  platform = process.platform,
  rand = randomBytes(4).toString('hex'),
} = {}) {
  if (platform === 'win32') {
    return {
      transport: 'pipe',
      target: `\\\\.\\pipe\\dsh-agy-mihomo-${pid}-${rand}`,
      flag: '-ext-ctl-pipe',
      secret: '',
    }
  }
  return {
    transport: 'pipe',
    target: join(isolatedDir, `ctl-${pid}-${rand}.sock`),
    flag: '-ext-ctl-unix',
    secret: '',
  }
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

function inspectProcessCmdline(pid, platform = process.platform) {
  return new Promise((resolveCmd) => {
    if (platform === 'win32') {
      const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
      const psExe = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      const cmd = existsSync(psExe) ? psExe : 'powershell.exe'
      execFile(
        cmd,
        ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}" -ErrorAction SilentlyContinue).CommandLine`],
        { timeout: 2500, windowsHide: true },
        (err, stdout) => resolveCmd(err ? '' : String(stdout || '').trim()),
      )
      return
    }
    execFile('ps', ['-p', String(pid), '-o', 'args='], { timeout: 2000 }, (err, stdout) => {
      resolveCmd(err ? '' : String(stdout || '').trim())
    })
  })
}

/** Safely reap a leaked orphan sidecar PID only after verifying owner exit and command line ownership. */
export async function reapStaleSidecar({
  pidFile,
  isolatedDir,
  inspectCmdlineFn = inspectProcessCmdline,
  isPidAliveFn = isProcessAlive,
  killFn = (pid) => process.kill(pid, 'SIGTERM'),
} = {}) {
  if (!pidFile || !existsSync(pidFile)) return { killed: false }
  let raw, record
  try {
    raw = readFileSync(pidFile, 'utf8')
    record = JSON.parse(raw)
  } catch {
    // An exclusive creator may still be writing. Never claim a file we cannot identify.
    return { killed: false, inUse: true }
  }
  const pid = Number(record?.pid)
  const owner = Number(record?.ownerPid)
  if (Number.isSafeInteger(owner) && owner > 0) {
    try {
      if (owner === process.pid || await isPidAliveFn(owner)) return { killed: false, pid, ownerAlive: true }
    } catch { return { killed: false, inUse: true } }
  }
  const unchanged = () => {
    try { return readFileSync(pidFile, 'utf8') === raw } catch { return false }
  }
  let killed = false
  if (Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid) {
    const normalize = value => String(value || '').replaceAll('\\', '/').replaceAll('"', '').toLowerCase()
    const cmdline = normalize(await inspectCmdlineFn(pid))
    if (!cmdline && await isPidAliveFn(pid)) return { killed: false, inUse: true }
    const cmd = cmdline + ' '
    const dir = normalize(isolatedDir || record.isolatedDir)
    if (dir && cmd.includes(' -d ' + dir + ' ') && cmd.includes(' -f ' + dir + '/runtime.yaml ') &&
        (!record.controller || cmd.includes(normalize(record.controller) + ' '))) {
      if (!unchanged()) return { killed: false, inUse: true }
      try { killFn(pid); killed = true } catch { return { killed: false, inUse: true } }
    }
  }
  try { if (unchanged()) unlinkSync(pidFile) } catch { /* another owner moved first */ }
  return { killed, pid }
}

function pickFreeLoopbackPort() {
  return new Promise((resolvePort, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close(() => resolvePort(port))
    })
  })
}

function validateMihomoConfig(binary, isolatedDir, yamlPath, timeoutMs = 6000) {
  return new Promise((resolveVal) => {
    execFile(
      binary,
      ['-d', isolatedDir, '-f', yamlPath, '-t'],
      { timeout: timeoutMs, windowsHide: true },
      (err, stdout, stderr) => {
        if (!err) {
          resolveVal({ ok: true })
          return
        }
        const raw = `${stderr || ''}\n${stdout || ''}`.trim() || err.message
        resolveVal({ ok: false, error: raw.slice(-300) })
      },
    )
  })
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

function extractSidecarNodes(proxiesMap) {
  const globalEntry = proxiesMap?.GLOBAL
  const all = Array.isArray(globalEntry?.all) ? globalEntry.all.map(String) : []
  const leafNodes = []
  const specialNodes = []
  for (const name of all) {
    const info = proxiesMap[name] ?? {}
    const type = String(info.type || 'Unknown')
    if (INTERNAL_PSEUDO_TYPES.has(type)) continue
    if (WRAPPER_GROUP_TYPES.has(type)) continue
    const last = Array.isArray(info.history) && info.history.length > 0
      ? info.history[info.history.length - 1]
      : undefined
    const delay = typeof last?.delay === 'number' ? last.delay : 0
    const item = {
      name,
      type,
      alive: Boolean(info.alive),
      delay,
      isSpecial: SPECIAL_NODE_TYPES.has(type) || name === 'DIRECT' || name === 'REJECT',
    }
    if (item.isSpecial) specialNodes.push(item)
    else leafNodes.push(item)
  }
  return [...leafNodes, ...specialNodes]
}

export class IsolatedMihomoSidecar {
  constructor({ isolatedDir = defaultSidecarDir(), logger = null, deps = {} } = {}) {
    this.baseDir = isolatedDir
    this.isolatedDir = isolatedDir
    this.pidFile = join(isolatedDir, 'sidecar.pid.json')
    this.runtimeYamlPath = join(isolatedDir, 'runtime.yaml')
    this.logger = logger
    this.deps = deps
    this.child = null
    this.port = 0
    this.controller = null
    this.version = ''
    this.activeNode = null
    this.binaryPath = ''
    this.sourceYamlPath = ''
    this.sourceMtimeMs = 0
    this.lastError = ''
    this.startingPromise = null
    this.syncPromise = null
    this.startEpoch = 0
    this.#exitHook = () => {
      if (this.child && !this.child.killed) {
        try { this.child.kill() } catch { /* ignore */ }
      }
    }
  }

  #exitHook

  async #reserveDirectory() {
    const reap = this.deps.reapStaleFn ?? reapStaleSidecar
    for (let i = 0; i < 64; i++) {
      const isolatedDir = i ? join(this.baseDir, 'instance-' + i) : this.baseDir
      mkdirSync(isolatedDir, { recursive: true, mode: 0o700 })
      const pidFile = join(isolatedDir, 'sidecar.pid.json')
      if (existsSync(pidFile)) await reap({ pidFile, isolatedDir }).catch(() => {})
      const lease = { ownerPid: process.pid, id: randomBytes(12).toString('hex'), isolatedDir }
      try {
        writeFileSync(pidFile, JSON.stringify(lease), { flag: 'wx', mode: 0o600 })
        this.isolatedDir = isolatedDir
        this.pidFile = pidFile
        this.runtimeYamlPath = join(isolatedDir, 'runtime.yaml')
        this.lease = lease
        return
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
      }
    }
    throw new Error('无法保留独享内核目录。')
  }

  #ownsDirectory() {
    try { return Boolean(this.lease) && JSON.parse(readFileSync(this.pidFile, 'utf8')).id === this.lease.id }
    catch { return false }
  }

  #releaseIfIdle() {
    if (this.startingPromise || this.stopping || this.syncPromise || this.child) return
    if (!this.lease) return
    try {
      if (this.#ownsDirectory()) unlinkSync(this.pidFile)
    } catch { /* never remove a different owner's file */ }
    this.lease = null
  }

  #log(msg) {
    if (typeof this.logger === 'function') this.logger(`[sidecar] ${msg}`)
  }

  isRunning() {
    return Boolean(this.child && this.child.exitCode === null && !this.child.killed && this.port > 0 && this.controller?.available)
  }

  getController() {
    return this.isRunning() ? this.controller : null
  }

  getStatus() {
    return {
      running: this.isRunning(),
      port: this.isRunning() ? this.port : 0,
      activeNode: this.isRunning() ? this.activeNode : null,
      version: this.version,
      binaryPath: this.binaryPath,
      sourceYamlPath: this.sourceYamlPath,
      error: this.lastError,
    }
  }

  #killChildBestEffort(child, ctl = null) {
    if (this.child === child) {
      process.removeListener('exit', this.#exitHook)
      this.child = null
      this.port = 0
      this.controller = null
    }
    if (child && child.exitCode === null && !child.killed) {
      try { child.kill('SIGTERM') } catch { try { child.kill() } catch { /* ignore */ } }
    }
    if (process.platform !== 'win32' && ctl?.target && existsSync(ctl.target)) {
      try { unlinkSync(ctl.target) } catch { /* ignore */ }
    }
  }

  async ensureStarted({
    mihomoBinary = '',
    clashConfigPath = '',
    preferredNode = '',
    nodePriority = [],
    disabledNodes = ['DIRECT', 'REJECT'],
  } = {}) {
    const requested = this.startEpoch
    if (this.stopping) await this.stopping
    if (this.syncPromise) await this.syncPromise
    if (this.startingPromise && this.startVersion !== requested) await this.startingPromise
    if (requested !== this.startEpoch) return { ok: false, aborted: true, error: '独立代理内核启动已取消' }
    if (this.startingPromise) return this.startingPromise
    if (this.isRunning()) {
      const state = await this.getClashState()
      if (!state.available || !this.#eligible(state, state.activeNode, disabledNodes)) {
        return { ok: false, unconfirmed: true, error: '独享代理当前出口未确认，请重新选择可用节点' }
      }
      return { ok: true, port: this.port, activeNode: state.activeNode, version: this.version }
    }
    this.startVersion = requested
    this.startingPromise = this.#startInternal({ mihomoBinary, clashConfigPath, preferredNode, nodePriority, disabledNodes })
      .catch(async () => {
        this.lastError = '独享代理启动失败，请检查配置、订阅缓存和目录权限。'
        await this.stop()
        return { ok: false, error: this.lastError }
      })
      .finally(() => {
        this.startingPromise = null
        this.#releaseIfIdle()
      })
    return this.startingPromise
  }

  async #startInternal({ mihomoBinary, clashConfigPath, preferredNode, nodePriority, disabledNodes }) {
    const myEpoch = this.startEpoch
    this.lastError = ''
    const findBin = this.deps.discoverMihomoBinary ?? discoverMihomoBinary
    const findRunningBin = this.deps.discoverRunningMihomoBinaryWindows ?? discoverRunningMihomoBinaryWindows
    const findYaml = this.deps.discoverClashSourceYaml ?? null
    const pickPort = this.deps.pickFreePort ?? pickFreeLoopbackPort
    const validateCfg = this.deps.validateConfigFn ?? validateMihomoConfig
    const spawnChild = this.deps.spawnFn ?? spawn

    const reqFn = this.deps.mihomoRequest ?? mihomoRequest

    let bin = findBin({ configured: mihomoBinary })
    if (!bin && !mihomoBinary && !this.deps.discoverMihomoBinary) {
      bin = await findRunningBin()
    }
    if (this.startEpoch !== myEpoch) return { ok: false, aborted: true, error: '独立代理内核启动已取消' }
    if (!bin) {
      this.lastError = '未在本机找到 Mihomo / Clash Verge 内核程序，无法启动插件独享代理'
      return { ok: false, error: this.lastError }
    }

    const yamlCandidates = findYaml
      ? [findYaml({ configured: clashConfigPath, binaryPath: bin })].filter(Boolean)
      : discoverClashSourceYamlCandidates({ configured: clashConfigPath, binaryPath: bin })
    if (yamlCandidates.length === 0) {
      this.lastError = '未在本机找到包含节点的 Clash 配置文件（如 clash-verge.yaml），请先在 Clash 中导入订阅'
      return { ok: false, error: this.lastError }
    }

    await this.#reserveDirectory()
    if (this.startEpoch !== myEpoch) return { ok: false, aborted: true, error: '独立代理内核启动已取消' }

    // Select the first valid candidate YAML that passes sanitization and -t preflight
    let selectedYaml = ''
    let selectedRawYaml = ''
    let selectedMtime = 0
    let port = 0
    let lastCandidateErr = ''

    for (const candidateYaml of yamlCandidates) {
      if (this.startEpoch !== myEpoch) return { ok: false, aborted: true, error: '独立代理内核启动已取消' }
      let rawYaml = ''
      let srcMtime = 0
      try {
        rawYaml = readProxyYaml(candidateYaml)
        srcMtime = statSync(candidateYaml).mtimeMs || 0
      } catch (err) {
        lastCandidateErr = `读取 Clash 节点配置失败：${err instanceof Error ? err.message : String(err)}`
        continue
      }

      const candidatePort = await pickPort()
      if (this.startEpoch !== myEpoch || !this.#ownsDirectory()) return { ok: false, aborted: true, error: '独立代理内核启动已取消' }
      const sanitized = prepareSidecarYaml(rawYaml, {
        mixedPort: candidatePort,
        sourceDir: dirname(candidateYaml),
        isolatedDir: this.isolatedDir,
      })
      if (!sanitized.hasProxiesOrProviders) {
        lastCandidateErr = `配置文件 ${basename(candidateYaml)} 中未包含 proxies 或 proxy-providers 节点定义`
        continue
      }

      writeFileSync(this.runtimeYamlPath, sanitized.yaml, { encoding: 'utf8', mode: 0o600 })
      const check = await validateCfg(bin, this.isolatedDir, this.runtimeYamlPath)
      if (this.startEpoch !== myEpoch || !this.#ownsDirectory()) return { ok: false, aborted: true, error: '独立代理内核启动已取消' }
      if (!check.ok) {
        lastCandidateErr = `隔离 Mihomo 配置预检失败：${check.error}`
        continue
      }

      selectedYaml = candidateYaml
      selectedRawYaml = rawYaml
      selectedMtime = srcMtime
      port = candidatePort
      break
    }

    if (!selectedYaml) {
      this.lastError = lastCandidateErr || '未找到可通过预检的 Clash 节点配置文件'
      return { ok: false, error: this.lastError }
    }

    // Spawn sidecar with at most one automatic retry on port bind conflict
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (this.startEpoch !== myEpoch) return { ok: false, aborted: true, error: '独立代理内核启动已取消' }
      if (attempt > 0) {
        port = await pickPort()
        if (this.startEpoch !== myEpoch || !this.#ownsDirectory()) return { ok: false, aborted: true, error: '独立代理内核启动已取消' }
        const reSanitized = prepareSidecarYaml(selectedRawYaml, {
          mixedPort: port,
          sourceDir: dirname(selectedYaml),
          isolatedDir: this.isolatedDir,
        })
        writeFileSync(this.runtimeYamlPath, reSanitized.yaml, { encoding: 'utf8', mode: 0o600 })
      }

      const ctl = buildIsolatedControllerAddress({ isolatedDir: this.isolatedDir })
      if (process.platform !== 'win32' && existsSync(ctl.target)) {
        try { unlinkSync(ctl.target) } catch { /* ignore */ }
      }

      let stderrBuf = ''
      let spawnErr = null
      let child
      try {
        child = spawnChild(bin, ['-d', this.isolatedDir, '-f', this.runtimeYamlPath, ctl.flag, ctl.target], {
          stdio: ['ignore', 'ignore', 'pipe'],
          windowsHide: true,
        })
      } catch (err) {
        this.lastError = `启动独立代理内核失败：${err instanceof Error ? err.message : String(err)}`
        return { ok: false, error: this.lastError }
      }

      child.on('error', (err) => {
        spawnErr = err
        if (this.child === child) {
          process.removeListener('exit', this.#exitHook)
          this.child = null
          this.port = 0
          this.controller = null
        this.#releaseIfIdle()
        }
      })
      child.stderr?.on('data', (chunk) => { stderrBuf = (stderrBuf + chunk.toString()).slice(-800) })
      child.on('exit', () => {
        if (this.child === child) {
          process.removeListener('exit', this.#exitHook)
          this.child = null
          this.port = 0
          this.controller = null
          this.#releaseIfIdle()
        }
      })

      if (this.startEpoch !== myEpoch) {
        this.#killChildBestEffort(child, ctl)
        return { ok: false, aborted: true, error: '独立代理内核启动已取消' }
      }

      this.child = child
      this.binaryPath = bin
      this.sourceYamlPath = selectedYaml
      this.sourceMtimeMs = selectedMtime
      process.removeListener('exit', this.#exitHook)
      process.once('exit', this.#exitHook)

      if (!this.#ownsDirectory()) {
        await this.stop()
        return { ok: false, aborted: true, error: '独享代理目录已失效' }
      }
      if (child.pid) {
        writeFileSync(this.pidFile, JSON.stringify({
          ...this.lease, pid: child.pid, controller: ctl.target, startedAt: new Date().toISOString(),
        }), 'utf8')
      }

      // Poll isolated controller until /version answers
      const deadline = Date.now() + 6000
      let version = ''
      let portConflict = false
      while (Date.now() < deadline) {
        if (this.startEpoch !== myEpoch) {
          this.#killChildBestEffort(child, ctl)
          return { ok: false, aborted: true, error: '独立代理内核启动已取消' }
        }
        if (spawnErr) {
          this.lastError = `启动独立代理内核进程异常：${spawnErr instanceof Error ? spawnErr.message : String(spawnErr)}`
          this.#killChildBestEffort(child, ctl)
          return { ok: false, error: this.lastError }
        }
        if (child.exitCode !== null) {
          if (attempt === 0 && PORT_CONFLICT_RE.test(stderrBuf)) {
            portConflict = true
            this.#killChildBestEffort(child, ctl)
            break
          }
          this.lastError = `独立代理内核异常退出（exit=${child.exitCode}）：${stderrBuf.trim() || '未知错误'}`
          this.#killChildBestEffort(child, ctl)
          return { ok: false, error: this.lastError }
        }
        try {
          const v = await reqFn(ctl, '/version', { timeoutMs: 800 })
          if (this.startEpoch !== myEpoch) {
            this.#killChildBestEffort(child, ctl)
            return { ok: false, aborted: true, error: '独立代理内核启动已取消' }
          }
          if (v.status === 200 && v.json?.version) {
            if (attempt === 0 && PORT_CONFLICT_RE.test(stderrBuf)) {
              portConflict = true
              this.#killChildBestEffort(child, ctl)
              break
            }
            version = String(v.json.version)
            break
          }
        } catch { /* keep polling */ }
        await sleep(80)
      }

      if (portConflict) {
        this.#log(`port ${port} conflict detected, retrying with a fresh loopback port`)
        continue
      }

      if (this.startEpoch !== myEpoch) {
        this.#killChildBestEffort(child, ctl)
        return { ok: false, aborted: true, error: '独立代理内核启动已取消' }
      }

      if (!version) {
        this.lastError = '独立代理内核启动超时，未响应控制接口'
        this.#killChildBestEffort(child, ctl)
        return { ok: false, error: this.lastError }
      }

      if (this.child !== child || child.exitCode !== null || !this.#ownsDirectory()) {
        await this.stop()
        return { ok: false, error: '独享代理进程或目录已失效' }
      }
      this.port = port
      this.version = version
      this.controller = { ...ctl, available: true, version, meta: true }
      this.#log(`started ${version} on 127.0.0.1:${port}`)

      // Pick initial real node so GLOBAL does not remain stuck on DIRECT
      const selected = await this.#selectInitialNode({ preferredNode, nodePriority, disabledNodes, reqFn })
      if (!selected.ok && this.startEpoch === myEpoch) {
        this.lastError = selected.error
        await this.stop()
        return { ...selected, unconfirmed: true }
      }
      if (this.startEpoch !== myEpoch) {
        this.#killChildBestEffort(child, ctl)
        return { ok: false, aborted: true, error: '独立代理内核启动已取消' }
      }
      return { ok: true, port: this.port, activeNode: this.activeNode, version: this.version }
    }

    this.lastError = this.lastError || '独立代理内核启动失败'
    return { ok: false, error: this.lastError }
  }

  #eligible(state, name, disabledNodes = []) {
    return Boolean(name && name !== 'DIRECT' && name !== 'REJECT' && !disabledNodes.includes(name) &&
      state.nodes?.some(node => node.name === name && !node.isSpecial && node.type !== 'Unknown'))
  }

  async #selectInitialNode({ preferredNode, nodePriority = [], disabledNodes = [], reqFn }) {
    const selection = { preferredNode, nodePriority, disabledNodes }
    const state = await this.getClashState({ reqFn, selection })
    if (!state.available) return { ok: false, error: state.error || '无法读取独享节点' }
    const eligible = new Set(state.nodes.filter(n => !n.isSpecial && n.type !== 'Unknown' &&
      n.name !== 'DIRECT' && n.name !== 'REJECT' && !disabledNodes.includes(n.name)).map(n => n.name))
    const chosen = [preferredNode, ...nodePriority, state.chosen, ...eligible].find(name => eligible.has(name))
    if (!chosen) return { ok: false, error: '没有可用的独享节点，请检查节点列表及禁用项' }
    if (chosen === state.activeNode) return { ok: true, node: chosen }
    return this.selectNode(chosen, { reqFn, state })
  }

  async selectNode(nodeName, { reqFn = this.deps.mihomoRequest ?? mihomoRequest, state } = {}) {
    if (!this.isRunning()) return { ok: false, error: '插件独立代理内核未运行' }
    if (!nodeName) return { ok: false, error: '未指定节点名称' }
    try {
      const controller = this.controller
      const before = state ?? await this.getClashState({ reqFn })
      if (before.available === false || !this.#eligible(before, nodeName)) return { ok: false, error: '所选独享节点不可用' }
      if (this.controller !== controller || !this.isRunning()) return { ok: false, error: '切换期间独立代理状态已改变' }
      const res = await reqFn(controller, '/proxies/GLOBAL', {
        method: 'PUT', body: { name: nodeName }, timeoutMs: 3000,
      })
      if (this.controller !== controller || !this.isRunning()) return { ok: false, error: '切换期间独立代理状态已改变' }
      if (res.status !== 204 && res.status !== 200) return { ok: false, error: `独立内核切换节点失败（HTTP ${res.status}）` }
      const after = await this.getClashState({ reqFn })
      if (this.controller !== controller || !after.available || after.activeNode !== nodeName || !this.#eligible(after, nodeName)) {
        return { ok: false, error: '控制器未确认独享节点切换，请刷新后重试' }
      }
      return { ok: true, node: nodeName }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  async getClashState({ reqFn = this.deps.mihomoRequest ?? mihomoRequest, selection } = {}) {
    if (!this.isRunning()) {
      return {
        available: false,
        isolated: true,
        error: this.lastError || '插件独立代理内核未运行',
        groups: [],
        group: 'GLOBAL',
        activeNode: null,
        nodes: [],
        mixedPort: 0,
        socksPort: 0,
        proxyProtocol: '',
        tunEnabled: false,
      }
    }
    try {
      const controller = this.controller
      const { status, snapshot, proxiesMap } = await readSidecarNodes(reqFn, controller, { acp: true, selection })
      if (this.controller !== controller || !this.isRunning()) {
        throw new Error('读取期间独立代理状态已改变。')
      }
      if (status !== 200 || (!snapshot && !Array.isArray(proxiesMap?.GLOBAL?.all))) {
        return {
          available: false,
          isolated: true,
          error: `读取独立代理内核状态失败（HTTP ${status ?? 0}）`,
          groups: [],
          group: 'GLOBAL',
          activeNode: null,
          nodes: [],
          mixedPort: 0,
          socksPort: 0,
          proxyProtocol: '',
          tunEnabled: false,
        }
      }
      const nodes = snapshot?.nodes ?? extractSidecarNodes(proxiesMap)
      const selected = snapshot ? snapshot.activeNode : proxiesMap.GLOBAL?.now
      const activeNode = selected ? String(selected) : null
      this.activeNode = activeNode
      return {
        available: true,
        isolated: true,
        controller: this.controller,
        transport: this.controller.transport,
        version: this.version,
        mixedPort: this.port,
        socksPort: 0,
        proxyProtocol: 'http',
        mode: 'global',
        tunEnabled: false,
        groups: [{ name: 'GLOBAL', type: 'Selector', now: activeNode, all: snapshot?.names ?? nodes.map((n) => n.name) }],
        group: 'GLOBAL',
        activeNode,
        nodes,
        ...(selection && snapshot ? { chosen: snapshot.chosen } : {}),
      }
    } catch (err) {
      return {
        available: false,
        isolated: true,
        error: `读取独立代理内核状态失败：${err instanceof Error ? err.message : String(err)}`,
        groups: [],
        group: 'GLOBAL',
        activeNode: null,
        nodes: [],
        mixedPort: 0,
        socksPort: 0,
        proxyProtocol: '',
        tunEnabled: false,
      }
    }
  }

  /** Reload isolated sidecar config when the source Clash YAML changed (or when forced). */
  async syncConfig(opts = {}) {
    const epoch = this.startEpoch
    if (this.stopping) await this.stopping
    if (this.startingPromise) await this.startingPromise
    if (epoch !== this.startEpoch) return { ok: false, aborted: true, error: '同步已取消' }
    if (this.syncPromise) return this.syncPromise
    if (!this.isRunning()) return this.ensureStarted(opts)
    this.syncPromise = this.#syncConfigInternal(opts).finally(() => {
      this.syncPromise = null
      this.#releaseIfIdle()
    })
    return this.syncPromise
  }

  async #syncConfigInternal({
    force = false,
    mihomoBinary = '',
    clashConfigPath = '',
    preferredNode = '',
    nodePriority = [],
    disabledNodes = ['DIRECT', 'REJECT'],
  } = {}) {
    const previous = this.runtimeYamlPath
    const alternate = basename(previous) === 'runtime.yaml'
    const nextYamlPath = join(this.isolatedDir, alternate ? 'runtime.next.yaml' : 'runtime.yaml')
    const ctl = this.controller
    const live = () => this.isRunning() && this.controller === ctl && this.#ownsDirectory()
    const cancelled = { ok: false, aborted: true, error: '同步已取消' }
    if (!live()) return cancelled
    try {
      const findYaml = this.deps.discoverClashSourceYaml ?? discoverClashSourceYaml
      const validateCfg = this.deps.validateConfigFn ?? validateMihomoConfig
      const reqFn = this.deps.mihomoRequest ?? mihomoRequest
      const srcYaml = (clashConfigPath && existsSync(clashConfigPath) ? clashConfigPath : '')
        || this.sourceYamlPath
        || findYaml({ configured: clashConfigPath, binaryPath: this.binaryPath })
      if (!srcYaml || !existsSync(srcYaml)) {
        return { ok: false, error: '未找到源 Clash 配置文件' }
      }
      let mtime = 0
      try { mtime = statSync(srcYaml).mtimeMs || 0 } catch { /* ignore */ }
      if (!force && srcYaml === this.sourceYamlPath && mtime > 0 && mtime === this.sourceMtimeMs) {
        return { ok: true, reloaded: false, activeNode: this.activeNode }
      }
      const rawYaml = readProxyYaml(srcYaml)
      const sanitized = prepareSidecarYaml(rawYaml, {
        mixedPort: this.port,
        sourceDir: dirname(srcYaml),
        isolatedDir: this.isolatedDir,
        providerDir: alternate ? 'providers-next' : 'providers',
      })
      if (!sanitized.hasProxiesOrProviders) {
        return { ok: false, error: '源 Clash 配置文件中未包含可用节点' }
      }
      writeFileSync(nextYamlPath, sanitized.yaml, { encoding: 'utf8', mode: 0o600 })
      const check = await validateCfg(this.binaryPath, this.isolatedDir, nextYamlPath)
      if (!live()) return cancelled
      if (!check.ok) {
        try { unlinkSync(nextYamlPath) } catch { /* ignore */ }
        return { ok: false, error: `新节点配置校验失败：${check.error}` }
      }
      const before = await this.getClashState({ reqFn })
      if (!before.available || !live()) return { ok: false, error: '同步前无法确认独享控制器状态' }
      const original = before.activeNode
      const reload = async path => {
        try {
          if (!live()) return false
          const res = await reqFn(ctl, '/configs?force=true', { method: 'PUT', body: { path }, timeoutMs: 5000 })
          return live() && (res.status === 204 || res.status === 200)
        } catch { return false }
      }
      if (await reload(nextYamlPath)) {
        const selected = await this.#selectInitialNode({
          preferredNode: preferredNode || original, nodePriority, disabledNodes, reqFn,
        })
        if (selected.ok && live()) {
          this.runtimeYamlPath = nextYamlPath
          this.sourceYamlPath = srcYaml
          this.sourceMtimeMs = mtime
          this.lastError = ''
          return { ok: true, reloaded: true, activeNode: this.activeNode }
        }
      }
      if (!live()) return cancelled
      if (await reload(previous) && original && !disabledNodes.includes(original)) {
        const state = await this.getClashState({ reqFn })
        if (live() && this.#eligible(state, original, disabledNodes) &&
            (state.activeNode === original || (await this.selectNode(original, { reqFn, state })).ok) && live()) {
          return { ok: false, restored: true, error: '同步失败，已恢复原配置和节点' }
        }
      }
      if (!live()) return cancelled
      this.lastError = '同步失败且无法确认原节点，已停止独享内核'
      await this.stop()
      return { ok: false, stopped: true, error: this.lastError }
    } catch (err) {
      try { if (live() && existsSync(nextYamlPath)) unlinkSync(nextYamlPath) } catch { /* ignore */ }
      return { ok: false, error: `同步独立内核节点失败：${err instanceof Error ? err.message : String(err)}` }
    }
  }

  stop() {
    this.startEpoch++
    if (this.stopping) return this.stopping
    this.stopping = this.#stopChild().finally(() => {
      this.stopping = null
      this.#releaseIfIdle()
    })
    return this.stopping
  }

  async #stopChild() {
    process.removeListener('exit', this.#exitHook)
    const child = this.child
    const ctl = this.controller
    this.child = null
    this.port = 0
    this.activeNode = null
    this.controller = null
    if (child && child.exitCode === null && !child.killed) {
      await new Promise((resolveStop) => {
        const timer = setTimeout(() => {
          try { child.kill('SIGKILL') } catch { /* ignore */ }
          resolveStop()
        }, 1500)
        timer.unref?.()
        child.once('exit', () => { clearTimeout(timer); resolveStop() })
        try { child.kill('SIGTERM') } catch { clearTimeout(timer); resolveStop() }
      })
    }

    if (process.platform !== 'win32' && ctl?.target && existsSync(ctl.target)) {
      try { unlinkSync(ctl.target) } catch { /* ignore */ }
    }
  }
}
