// Local, bounded diagnostics. Never retain an incoming message, error, RPC id,
// URL or arbitrary text. Only event constants and the fields below can leave
// the process, including when a malformed configuration is being diagnosed.
import { readFileSync } from 'node:fs'
import { engine } from '../shared/native.js'

const LIMIT = 256
const eventNames = new Set([
  'turn.start', 'turn.firstOutput', 'turn.error', 'turn.cancelled', 'turn.interrupted', 'turn.complete',
  'tool.handoff', 'tool.results', 'settings.complete', 'settings.error', 'diagnosis.complete',
  'turn.recovery', 'turn.retryByHost', 'thread.prepare', 'account.changed', 'login.ready',
  'codex.start', 'codex.closed', 'codex.ready', 'codex.startFailed', 'network.failover',
  'models.loaded', 'status.read', 'status.ready', 'status.error',
])
const codes = new Set([
  'ABORTED', 'CONTENT_REFUSED', 'CONTEXT_WINDOW_EXCEEDED', 'INVALID_CREDENTIAL',
  'INVALID_REQUEST', 'INVALID_RESPONSE', 'METHOD_NOT_FOUND', 'RATE_LIMIT', 'SERVER',
  'TIMEOUT', 'TRANSPORT', 'UNKNOWN_MODEL', 'EMPTY_RESPONSE', 'ENOENT', 'EPIPE',
  'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EACCES', 'EADDRINUSE',
])
const number = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined
const known = (value, choices) => choices.includes(value) ? value : undefined
const codeOf = value => codes.has(value) ? value : value == null ? undefined : 'UNKNOWN'
const stamp = value => {
  const time = typeof value === 'string' ? Date.parse(value) : value
  return time > 0 && Number.isSafeInteger(time) && time < 8.64e15 ? new Date(time).toISOString() : undefined
}
const versionOf = value => typeof value === 'string' && /^v?\d{1,5}(?:\.\d{1,5}){1,3}(?:-rc\.\d{1,5})?$/.test(value) ? value : undefined
const layer = item => known(item?.status, ['ok', 'error', 'warn', 'pending', 'skipped'])
const count = list => Array.isArray(list) ? list.length : undefined

export class BridgeLog {
  started = Date.now()
  #events = []
  #written = 0
  #next = 0

  // Event names are static call-site literals. Whitelist even numeric metadata
  // by key, so adding fields to the runtime cannot silently extend the export.
  note(event, fields = {}) {
    if (!eventNames.has(event)) return
    const item = { at: Date.now(), event }
    for (const key of Object.keys(fields)) {
      const value = fields[key]
      if (key === 'code') item.code = codeOf(value)
      else if (key === 'purpose') item.purpose = known(value, ['main', 'compaction', 'title', 'summary']) ?? 'other'
      else if (key === 'action') item.action = known(value, [
        'select', 'sync', 'save', 'priority', 'policy', 'context', 'repair', 'diagnose',
        'measure', 'measureAll', 'testCustom', 'test', 'proxy', 'config', 'refresh', 'check',
      ])
      else if (['turn', 'elapsedMs', 'count', 'pending', 'messages', 'tools', 'budget', 'exitCode', 'attempt'].includes(key)) {
        item[key] = number(value)
      } else if (['ok', 'reused', 'switched', 'output', 'repaired', 'eof', 'deferred'].includes(key) && typeof value === 'boolean') {
        item[key] = value
      }
    }
    this.#events[this.#written++ % LIMIT] = item
  }

  turn(options) {
    const turn = ++this.#next
    const started = Date.now()
    let finished = false
    this.note('turn.start', { turn, purpose: options.purpose ?? 'main',
      messages: count(options.messages), tools: count(options.tools) })
    return {
      turn,
      step: (event, fields) => this.note(event, { turn, elapsedMs: Date.now() - started, ...fields }),
      finish: (kind, code) => {
        if (finished) return
        finished = true
        const event = kind === 'error' ? 'turn.error' : kind === 'aborted' ? 'turn.cancelled' :
          kind === 'tool-calls' ? 'tool.handoff' : kind === 'closed' ? 'turn.interrupted' : 'turn.complete'
        this.note(event, { turn, elapsedMs: Date.now() - started, code })
      },
    }
  }

  snapshot() {
    const first = this.#written % LIMIT
    const records = this.#written <= LIMIT ? this.#events : this.#events.slice(first).concat(this.#events.slice(0, first))
    return {
      since: stamp(this.started), omitted: Math.max(0, this.#written - LIMIT),
      events: records.map(item => ({ ...item, at: stamp(item.at) })),
    }
  }
}

function network(manager, mode) {
  let metrics, core, incomplete
  const resolved = manager?.lastResolved
  try { metrics = manager?.gateway?.getMetrics?.() } catch { incomplete = true }
  try { core = manager?.sidecar?.getStatus?.() } catch { incomplete = true }
  return {
    incomplete,
    mode: known(mode, ['auto', 'inherit', 'clash_isolated', 'clash_shared', 'custom', 'direct']),
    fallback: !!resolved?.fallbackUsed, nodeSelected: !!resolved?.activeNode,
    routeError: resolved?.mode === 'error', coreRunning: !!core?.running, coreVersion: versionOf(core?.version),
    listening: !!metrics?.listening, tunnels: number(metrics?.activeTunnels),
    requests: number(metrics?.totalRequests), failed: number(metrics?.failedRequests),
    lastSuccess: stamp(metrics?.lastSuccessAt), lastError: stamp(metrics?.lastErrorAt),
  }
}

// The host protects this exact route in the same way as the settings routes.
// It never requests model data, tests the network, repairs or changes settings.
const plugin = 'dsh-gpt-yulia'

// Both services use the root version, including when the private development manifests are absent.
export function pluginVersion(base = import.meta.url) {
  for (const file of ['./package.json', '../package.json']) {
    try {
      const manifest = JSON.parse(readFileSync(new URL(file, base), 'utf8'))
      if (file === './package.json' && manifest.name === '@dsh-yulia/gpt') continue
      return manifest.name === 'dsh-yulia' ? versionOf(manifest.version) : undefined
    } catch (error) {
      if (error.code !== 'ENOENT') break
    }
  }
}

export function logRoute(source) {
  const headers = { 'Cache-Control': 'no-store' }
  return {
    path: '/api/dsh-gpt-yulia/logs', methods: ['POST'], requestBody: 'buffered',
    async fetch(request) {
      if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        return Response.json({ ok: false }, { status: 415, headers })
      }
      try {
        const report = {
          schema: 1, plugin, version: pluginVersion(), engine, capturedAt: new Date().toISOString(),
          platform: process.platform, arch: process.arch, node: process.versions.node,
          electron: versionOf(process.versions.electron), hostUptimeSec: Math.floor(process.uptime()),
          ...details(source),
        }
        return Response.json({ ok: true, report }, { headers })
      } catch {
        return Response.json({ ok: false }, { status: 500, headers })
      }
    },
  }
}

function details(runtime) {
  const { config, stats, rpc, lastContext: context, report } = runtime
  const sessions = [...runtime.sessions.values()]
  return {
    settings: {
      firstResponseMs: number(config.firstTimeout), idleMs: number(config.timeout),
      autoRepair: config.autoRepair !== false, autoFailover: config.proxy?.isolated?.autoFailover !== false,
      manualWindow: config.contextWindowMode === 'manual', window: number(config.contextWindow),
    },
    bridge: {
      connected: !!rpc && !rpc.closed && !runtime.opening, authenticated: !!runtime.authenticated,
      starting: !!runtime.opening, checkingLogin: !!runtime.readingAccount, loadingModels: !!runtime.refreshing,
      readingStatus: !!runtime.checking, switching: !!runtime.switching, probing: !!runtime.probing,
      models: number(runtime.catalog?.size), quotaWindows: count(runtime.statusCache?.data?.windows),
      pendingRpc: number(rpc?.pending?.size), sessions: sessions.length, limit: number(runtime.maxThreads),
      creating: number(runtime.creating), queued: runtime.waiting.size, active: runtime.locks.size - runtime.waiting.size,
      pendingTools: sessions.reduce((n, session) => n + session.calls.size, 0),
      completed: number(stats.completed), failed: number(stats.failed), cancelled: number(stats.cancelled),
      recoveries: number(stats.recoveries), toolSteps: number(stats.toolSteps),
      context: context && { occupied: number(context.occupied), budget: number(context.budget),
        advertised: number(context.advertised), measured: number(context.measured) },
      lastError: codeOf(runtime.lastFailure?.code), lastErrorAt: stamp(runtime.lastFailure?.at),
      lastRecovery: codeOf(runtime.lastRecovery?.code), lastRecoveryAt: stamp(runtime.lastRecovery?.at),
    },
    network: network(runtime.proxy, config.proxy?.mode),
    diagnosis: report && {
      at: stamp(report.at), ok: report.ok === true, actions: count(report.actions),
      proxy: layer(report.layers?.[0]), quota: layer(report.layers?.[1]),
      login: layer(report.layers?.[2]), process: layer(report.layers?.[3]),
    },
    history: runtime.history.slice(0, 30).map(entry => ({ at: stamp(entry.at), ok: entry.ok === true })),
    ...runtime.events.snapshot(),
  }
}
