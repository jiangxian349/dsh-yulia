import { execFile } from 'node:child_process'
import { saveSettings } from '../shared/settings.js'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { promisify } from 'node:util'
import { buildProxyEnv, PROXY_MODE_LABELS } from './proxy/manager.js'
import { scopeCodexHome } from './codex-home.js'
import { validWindow } from './context.js'

export function settings(env = process.env) {
  const file = env.DSH_GPT_LOCAL_FILE || join(homedir(), '.dsh', 'dsh-gpt-yulia.local.json')
  let cfg = {}
  try {
    cfg = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('无法读取 dsh-gpt-yulia.local.json，请检查文件权限及 JSON 格式。')
  }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw new Error('ChatGPT 插件配置必须为 JSON 对象')
  const proxy = { mode: 'inherit', ...cfg.proxy }
  const iso = proxy.isolated
  if (iso != null && (typeof iso !== 'object' || Array.isArray(iso) ||
      ['disabledNodes', 'nodePriority'].some(k => iso[k] != null &&
        (!Array.isArray(iso[k]) || iso[k].some(name => typeof name !== 'string'))) ||
      ['autoFailover', 'allowSharedFallback'].some(k => iso[k] != null && typeof iso[k] !== 'boolean'))) {
    throw new Error('请检查 proxy.isolated 的开关和节点列表格式。')
  }
  if (typeof proxy.mode !== 'string' || !Object.hasOwn(PROXY_MODE_LABELS, proxy.mode)) throw new Error('dsh-gpt-yulia.local.json 中的 proxy.mode 无效')
  if (cfg.maxThreads != null && (!Number.isInteger(cfg.maxThreads) || cfg.maxThreads < 1 || cfg.maxThreads > 64)) {
    throw new Error('maxThreads 必须为 1 到 64 的整数。')
  }
  if (cfg.queueTimeoutMs != null && (!Number.isInteger(cfg.queueTimeoutMs) || cfg.queueTimeoutMs < 0 || cfg.queueTimeoutMs > 300000)) {
    throw new Error('queueTimeoutMs 必须为 0 到 300000 的整数。')
  }
  return {
    file, binary: env.DSH_GPT_CODEX_BIN || cfg.codexBinary || '',
    proxy,
    visibleModels: cfg.visibleModels,
    maxThreads: cfg.maxThreads ?? 12,
    queueTimeoutMs: cfg.queueTimeoutMs ?? 0,
    autoRepair: cfg.autoRepair !== false,
    firstTimeout: Number.isSafeInteger(cfg.firstResponseTimeoutMs) && cfg.firstResponseTimeoutMs >= 0 ? cfg.firstResponseTimeoutMs : 45_000,
    timeout: Number.isSafeInteger(cfg.idleTimeoutMs) && cfg.idleTimeoutMs > 0 ? cfg.idleTimeoutMs : 180_000,
    contextWindow: Number.isSafeInteger(cfg.contextWindow) && cfg.contextWindow > 0 ? cfg.contextWindow : undefined,
    contextWindowMode: cfg.contextWindowMode === 'manual' && validWindow(cfg.contextWindow) ? 'manual' : undefined,
  }
}

// Same Windows proxy flag used by ACP. Never return server addresses or credentials.
export async function systemProxyEnabled() {
  if (process.platform !== 'win32') return null
  try {
    const { stdout } = await promisify(execFile)(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe'),
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v', 'ProxyEnable'],
      { windowsHide: true, timeout: 1500 })
    const value = /ProxyEnable\s+REG_DWORD\s+0x([a-f0-9]+)/i.exec(stdout)
    return value ? parseInt(value[1], 16) !== 0 : null
  } catch { return null }
}

export function saveProxy(file, proxy, policy = {}) {
  return saveSettings(file, cfg => {
    const previous = cfg.proxy ?? {}
    const patch = typeof proxy === 'function' ? proxy(previous) : proxy
    const next = { ...previous, ...patch }
    if (patch.isolated) next.isolated = { ...previous.isolated, ...patch.isolated }
    return { ...cfg, proxy: next, ...policy }
  })
}

export function saveModelVisibility(file, change) {
  saveSettings(file, cfg => {
    const visibleModels = typeof change === 'function' ? change(cfg.visibleModels) : change
    return visibleModels === cfg.visibleModels ? cfg : { ...cfg, visibleModels }
  })
}

export function saveContextWindow(file, value) {
  // JSON serialization drops undefined keys when returning to automatic.
  saveSettings(file, { contextWindow: value ?? undefined, contextWindowMode: value == null ? undefined : 'manual' })
}

// DSH launched from the Start menu may lack the PATH entries of a developer shell.
// Use a native executable or the npm entry point, never interpolate paths into cmd.exe.
export async function codexCommand(binary, env = process.env, platform = process.platform) {
  if (binary) return { file: binary, args: ['app-server'] }
  if (platform !== 'win32') return { file: 'codex', args: ['app-server'] }
  const paths = (env.PATH || env.Path || '').split(delimiter).filter(Boolean)
  if (env.APPDATA) paths.push(join(env.APPDATA, 'npm'))
  for (const dir of paths) {
    const exe = join(dir, 'codex.exe')
    if (existsSync(exe)) return { file: exe, args: ['app-server'] }
    const cli = join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js')
    if (existsSync(cli)) return { file: process.execPath, args: [cli, 'app-server'] }
  }
  const powershell = join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  try {
    const { stdout } = await promisify(execFile)(powershell, [
      '-NoProfile', '-NonInteractive', '-Command',
      '(Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1).InstallLocation',
    ], { windowsHide: true, timeout: 6000 })
    const exe = join(stdout.trim(), 'app', 'resources', 'codex.exe')
    if (stdout.trim() && existsSync(exe)) return { file: exe, args: ['app-server'] }
  } catch { /* report a single actionable error below */ }
  throw new Error('未找到 Codex，请安装 Codex CLI 或设置 DSH_GPT_CODEX_BIN 为 codex.exe 完整路径。')
}

export async function launchSpec(config, manager, baseEnv = process.env) {
  const command = await codexCommand(config.binary, baseEnv)
  const mode = config.proxy.mode
  let url = ''
  if (mode !== 'inherit' && mode !== 'direct') {
    const upstream = await manager.resolveUpstream()
    if (upstream.mode === 'error') throw new Error(upstream.error)
    url = await manager.getGatewayUrl()
  }
  const env = buildProxyEnv(url, baseEnv, { clearOnEmpty: mode === 'direct', loopbackOnly: !!url })
  // A system proxy retry would skip the selected route on network errors.
  if (mode !== 'inherit') command.args.push('-c', 'features.system_proxy_fallback=false', '-c', 'features.respect_system_proxy=false')
  if (mode === 'direct') env.NO_PROXY = env.no_proxy = '*'
  if (command.file === process.execPath) env.ELECTRON_RUN_AS_NODE = '1'
  const cleanup = mode === 'inherit' ? undefined : scopeCodexHome(env)
  const modelCache = join(env.CODEX_HOME || join(homedir(), '.codex'), 'models_cache.json')
  return { ...command, env, cleanup, modelCache }
}
