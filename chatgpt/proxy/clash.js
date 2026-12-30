import { mainProxyData, mainProxyOptions, proxyDelay, requestController } from '../../shared/native-sidecar.js'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'

const builtin = createRequire(import.meta.url)
const SPECIAL_NON_PROXY_TYPES = new Set(['Direct', 'Reject', 'RejectDrop', 'Compatible', 'Pass', 'PassRule'])
const BUILT_INS = new Set(['DIRECT', 'REJECT', 'REJECT-DROP', 'COMPATIBLE', 'PASS', 'PASS-RULE'])
const PREFERRED_GROUP_PATTERN = /^(?:proxy|proxies|节点选择|🚀\s*节点选择|🔰\s*节点选择|手动切换|select|main)$/i
const OWN_SIDECAR_PIPE_PATTERN = /(?:^|[\\/])dsh-(?:agy|gpt)-mihomo-/i

/** Perform an HTTP request over either a Windows named pipe / Unix socket or TCP host:port. */
export function mihomoRequest(conn, reqPath, options = {}) {
  return requestController(builtin('node:http'), conn, reqPath, options)
}

function parseHttpController(urlString, secret = '') {
  try {
    const parsed = new URL(urlString.includes('://') ? urlString : `http://${urlString}`)
    return {
      transport: 'http',
      target: parsed.origin,
      hostname: parsed.hostname,
      port: Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80)),
      secret,
    }
  } catch {
    return null
  }
}

/**
 * Extract `external-controller` (TCP or pipe/unix) and `secret` from a Clash/Mihomo YAML config
 * without requiring a third-party YAML parser.
 */
export function parseControllerFromYaml(yamlText) {
  const cleaned = String(yamlText || '').replace(/^\uFEFF/, '')
  if (!cleaned) return null
  const secretMatch = /^\s*secret\s*:\s*['"]?([^'"#\r\n]*)['"]?/m.exec(cleaned)
  const secret = secretMatch ? secretMatch[1].trim() : ''

  const pipeMatch = /^\s*external-controller-(?:pipe|unix)\s*:\s*['"]?([^'"#\r\n]+)['"]?/m.exec(cleaned)
  const ctrlMatch = /^\s*external-controller\s*:\s*['"]?([^'"#\r\n]+)['"]?/m.exec(cleaned)
  const out = []

  if (pipeMatch && pipeMatch[1].trim()) {
    out.push({ transport: 'pipe', target: pipeMatch[1].trim(), secret })
  }
  if (ctrlMatch && ctrlMatch[1].trim()) {
    let raw = ctrlMatch[1].trim()
    if (raw.startsWith(':')) raw = `127.0.0.1${raw}`
    raw = raw.replace(/^0\.0\.0\.0(?=:)/, '127.0.0.1').replace(/^\[::\](?=:)/, '127.0.0.1')
    const parsed = parseHttpController(raw, secret)
    if (parsed) out.push(parsed)
  }
  return out.length > 0 ? out : null
}

/** Enumerate candidate Clash / Mihomo config YAML files across common desktop clients. */
function candidateClashConfigFiles() {
  const home = homedir()
  const files = []
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || join(home, 'AppData', 'Roaming')
    files.push(
      join(appData, 'io.github.clash-verge-rev.clash-verge-rev', 'clash-verge.yaml'),
      join(appData, 'io.github.clash-verge-rev.clash-verge-rev', 'config.yaml'),
      join(appData, 'clash-verge', 'clash-verge.yaml'),
      join(appData, 'mihomo-party', 'work', 'config.yaml'),
      join(appData, 'mihomo-party', 'mihomo.yaml'),
      join(appData, 'mihomo-party', 'config.yaml'),
      join(appData, 'clash-nyanpasu', 'clash-config.yaml'),
      join(appData, 'flclash', 'config.yaml'),
      join(home, '.config', 'clash', 'config.yaml'),
      join(home, '.config', 'mihomo', 'config.yaml'),
    )
  } else if (process.platform === 'darwin') {
    const appSupport = join(home, 'Library', 'Application Support')
    files.push(
      join(appSupport, 'io.github.clash-verge-rev.clash-verge-rev', 'clash-verge.yaml'),
      join(appSupport, 'clash-verge', 'clash-verge.yaml'),
      join(appSupport, 'mihomo-party', 'mihomo.yaml'),
      join(home, '.config', 'clash', 'config.yaml'),
      join(home, '.config', 'mihomo', 'config.yaml'),
    )
  } else {
    const xdg = process.env.XDG_CONFIG_HOME || join(home, '.config')
    files.push(
      join(xdg, 'io.github.clash-verge-rev.clash-verge-rev', 'clash-verge.yaml'),
      join(xdg, 'clash-verge', 'clash-verge.yaml'),
      join(xdg, 'mihomo-party', 'mihomo.yaml'),
      join(xdg, 'clash', 'config.yaml'),
      join(xdg, 'mihomo', 'config.yaml'),
    )
  }
  return files
}

/** Filter Windows named pipe entries to real user Clash/Mihomo clients, excluding our own isolated sidecar. */
export function filterMainClashPipeNames(pipeNames = []) {
  return [...pipeNames]
    .filter((name) => /mihomo|clash|nyanpasu|flclash/i.test(name) && !OWN_SIDECAR_PIPE_PATTERN.test(name))
    .sort((a, b) => {
      const aScore = /^verge-mihomo/i.test(a) ? 0 : /mihomo/i.test(a) ? 1 : 2
      const bScore = /^verge-mihomo/i.test(b) ? 0 : /mihomo/i.test(b) ? 1 : 2
      return aScore - bScore || a.localeCompare(b)
    })
}

/** Verify that a candidate Mihomo endpoint actually speaks the Mihomo /version API. */
async function verifyEndpoint(candidate, timeoutMs = 1500) {
  try {
    const res = await mihomoRequest(candidate, '/version', { timeoutMs })
    if (res.status === 200 && res.json && typeof res.json.version === 'string') {
      return { ...candidate, available: true, version: res.json.version, meta: Boolean(res.json.meta) }
    }
    if (res.status === 401) {
      return { ...candidate, available: false, error: 'Clash 控制器认证失败（secret 不匹配）' }
    }
  } catch { /* try next candidate */ }
  return null
}

/** Discover a reachable Clash / Mihomo controller (configured, IPC pipe/socket, local YAML configs, or local HTTP). */
export async function discoverController(clashCfg = {}) {
  const secret = String(clashCfg.secret || process.env.DSH_GPT_CLASH_SECRET || '').trim()
  const configured = String(clashCfg.controllerUrl || process.env.DSH_GPT_CLASH_API || '').trim()

  if (configured) {
    if (OWN_SIDECAR_PIPE_PATTERN.test(configured)) return { available: false, error: '插件私有控制器不能作为共享 Clash 使用' }
    const candidate = configured.startsWith('\\\\.\\pipe\\') || configured.startsWith('/')
      ? { transport: 'pipe', target: configured, secret }
      : parseHttpController(configured, secret)
    if (candidate) {
      const verified = await verifyEndpoint(candidate, 2000)
      if (verified) return verified
    }
    return { available: false, error: `无法连接配置的 Clash 控制器: ${configured}` }
  }

  const seenTargets = new Set()
  const tryCandidate = async (candidate, timeoutMs = 1200) => {
    if (!candidate || OWN_SIDECAR_PIPE_PATTERN.test(candidate.target)) return null
    const key = `${candidate.transport}:${candidate.target}:${candidate.secret ? 's' : ''}`
    if (seenTargets.has(key)) return null
    seenTargets.add(key)
    const verified = await verifyEndpoint(candidate, timeoutMs)
    return verified?.available ? verified : null
  }

  // 1. Windows IPC named pipes (Clash Verge / Mihomo Party / Nyanpasu / FlClash)
  if (process.platform === 'win32') {
    let pipeNames = []
    try {
      pipeNames = filterMainClashPipeNames(readdirSync('\\\\.\\pipe\\'))
    } catch { pipeNames = [] }
    for (const name of pipeNames) {
      const verified = await tryCandidate({ transport: 'pipe', target: `\\\\.\\pipe\\${name}`, secret }, 1500)
      if (verified) return verified
    }
  } else {
    // 1b. macOS / Linux Unix sockets
    const unixSockets = [
      '/tmp/verge/verge-mihomo.sock',
      '/tmp/mihomo-party.sock',
      '/tmp/clash-nyanpasu.sock',
      ...(process.env.XDG_RUNTIME_DIR ? [join(process.env.XDG_RUNTIME_DIR, 'verge-mihomo.sock')] : []),
    ]
    for (const sockPath of unixSockets) {
      if (!existsSync(sockPath)) continue
      const verified = await tryCandidate({ transport: 'pipe', target: sockPath, secret }, 1200)
      if (verified) return verified
    }
  }

  // 2. Local Clash / Mihomo client YAML configs (reads custom external-controller & secret automatically!)
  for (const cfgFile of candidateClashConfigFiles()) {
    try {
      if (!existsSync(cfgFile)) continue
      const text = readFileSync(cfgFile, 'utf8').slice(0, 16_384)
      const parsedList = parseControllerFromYaml(text)
      if (!parsedList) continue
      for (const cand of parsedList) {
        const merged = { ...cand, secret: secret || cand.secret }
        const verified = await tryCandidate(merged, 1000)
        if (verified) return verified
      }
    } catch { /* ignore unreadable config */ }
  }

  // 3. Standard local HTTP external-controller fallback
  for (const fallbackUrl of ['http://127.0.0.1:9097', 'http://127.0.0.1:9090', 'http://127.0.0.1:9091']) {
    const candidate = parseHttpController(fallbackUrl, secret)
    const verified = await tryCandidate(candidate, 800)
    if (verified) return verified
  }

  return { available: false, error: '未检测到运行中的 Clash / Mihomo 控制器' }
}

/** Pick the best primary Selector proxy group when the user has not pinned a valid group name. */
export function selectDefaultGroup(groups = [], desiredGroup = '') {
  if (!Array.isArray(groups) || groups.length === 0) return null
  if (desiredGroup) {
    const exact = groups.find((g) => g.name === desiredGroup)
    if (exact) return exact
  }
  const preferredSelector = groups.find((g) => g.type === 'Selector' && g.name !== 'GLOBAL' && PREFERRED_GROUP_PATTERN.test(g.name))
  if (preferredSelector) return preferredSelector
  const anySelector = groups.find((g) => g.type === 'Selector' && g.name !== 'GLOBAL')
  if (anySelector) return anySelector
  return groups.find((g) => g.name !== 'GLOBAL') ?? groups[0]
}

// Global mode always starts at GLOBAL, even when the configured rule group
// has a healthy selector of its own. Follow the selected chain to its leaf.
function selectedExit(proxies, name) {
  const visited = new Set()
  while (name && !visited.has(name)) {
    visited.add(name)
    const entry = Object.hasOwn(proxies, name) ? proxies[name] : null
    if (BUILT_INS.has(name) || SPECIAL_NON_PROXY_TYPES.has(entry?.type)) return { name, usable: false }
    if (!entry) return { name, usable: false }
    if (!Array.isArray(entry.all)) return { name, usable: !!entry.type && entry.type !== 'Unknown' }
    name = entry.now
  }
  return { name: null, usable: false }
}

/** Read Clash configs, proxy groups, active node, and node metadata. */
export async function getClashState(clashCfg = {}, { controller } = {}) {
  const conn = controller ?? await discoverController(clashCfg)
  if (!conn?.available) {
    return {
      available: false,
      error: conn?.error || 'Clash 不可用',
      groups: [],
      group: clashCfg.group || 'PROXY',
      activeNode: null,
      nodes: [],
      mixedPort: 0,
      tunEnabled: false,
    }
  }

  try {
    const [cfgRes, proxiesRes] = await Promise.all([
      mihomoRequest(conn, '/configs', { timeoutMs: 3000 }),
      mihomoRequest(conn, '/proxies', mainProxyOptions()),
    ])
    const data = proxiesRes.status === 200 ? mainProxyData(proxiesRes) : null
    const proxiesMap = data?.proxiesMap
    if (cfgRes.status !== 200 || !cfgRes.json || typeof cfgRes.json !== 'object' || Array.isArray(cfgRes.json) ||
        !proxiesMap || typeof proxiesMap !== 'object' || Array.isArray(proxiesMap)) {
      throw new Error('无法确认 Clash 控制器状态。')
    }
    const cfg = cfgRes.json
    const port = key => {
      const n = Number(cfg[key])
      return Number.isInteger(n) && n > 0 && n <= 65535 ? n : 0
    }
    const httpPort = port('mixed-port') || port('port')
    const mixedPort = httpPort || port('socks-port')
    const mode = String(cfg.mode || '').toLowerCase()
    const groups = (data.groupEntries ?? Object.values(proxiesMap))
      .filter((entry) => entry && Array.isArray(entry.all) && entry.all.length > 0)
      .map((entry) => ({
        name: String(entry.name),
        type: String(entry.type || ''),
        now: entry.now ? String(entry.now) : null,
        all: entry.all.map(String),
      }))
      .sort((a, b) => {
        const aPref = PREFERRED_GROUP_PATTERN.test(a.name) ? 0 : a.name === 'GLOBAL' ? 2 : 1
        const bPref = PREFERRED_GROUP_PATTERN.test(b.name) ? 0 : b.name === 'GLOBAL' ? 2 : 1
        if (aPref !== bPref) return aPref - bPref
        return a.name.localeCompare(b.name)
      })

    const desiredGroup = String(clashCfg.group || '').trim()
    const chosenGroup = mode === 'global' ? groups.find(g => g.name === 'GLOBAL') : selectDefaultGroup(groups, desiredGroup)
    const exit = selectedExit(proxiesMap, mode === 'direct' ? 'DIRECT' : chosenGroup?.now)
    if (exit.name && !BUILT_INS.has(exit.name) && !Object.hasOwn(proxiesMap, exit.name)) {
      // Members supplied by a provider are not present in /proxies itself.
      const result = await mihomoRequest(conn, '/providers/proxies', { timeoutMs: 3000 })
      const members = Object.values(result.json?.providers || {}).flatMap(p =>
        p?.vehicleType !== 'Compatible' && Array.isArray(p?.proxies) ? p.proxies : [])
      const matches = members.filter(p => p?.name === exit.name)
      exit.usable = result.status === 200 && matches.length > 0 && matches.every(p =>
        p.type && p.type !== 'Unknown' && !p.all && !SPECIAL_NON_PROXY_TYPES.has(p.type))
    }

    const nodes = (chosenGroup?.all ?? []).map((name) => {
      const info = proxiesMap[name] ?? {}
      const delay = proxyDelay(info)
      return {
        name,
        type: String(info.type || 'Unknown'),
        alive: Boolean(info.alive),
        delay,
        isSpecial: SPECIAL_NON_PROXY_TYPES.has(String(info.type || '')) || BUILT_INS.has(name),
      }
    })

    return {
      available: true,
      controller: conn,
      transport: conn.transport,
      version: conn.version,
      mixedPort,
      portProtocol: httpPort ? 'http' : 'socks5',
      mode,
      tunEnabled: Boolean(cfg.tun?.enable),
      groups,
      group: chosenGroup?.name ?? (desiredGroup || 'PROXY'),
      groupType: chosenGroup?.type ?? '',
      activeNode: exit.name,
      fallbackAllowed: exit.usable,
      nodes,
    }
  } catch (error) {
    return {
      available: false,
      error: error instanceof Error ? error.message : String(error),
      groups: [],
      group: clashCfg.group || 'PROXY',
      activeNode: null,
      nodes: [],
      mixedPort: 0,
      tunEnabled: false,
    }
  }
}
