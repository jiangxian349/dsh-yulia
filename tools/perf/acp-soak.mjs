// Run under tools/perf/isolate.ps1. The only child is the local mock.
// Use identical mocks and isolation for the baseline, source and packaged entries.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

assert.ok(
  homedir().startsWith(resolve('dist/perf-')) &&
    tmpdir().startsWith(resolve('dist/perf-')) &&
    process.env.NODE_OPTIONS?.includes('offline.cjs'),
  'use tools/perf/isolate.ps1',
)
// Optional fourth argument bounds fixture history and ID records per group.
// With it enabled, sample again after the last request timeout has expired.
const [tree = '.', count = '100', width = '12', group = '0', scenario = 'normal'] = process.argv.slice(2)
assert.ok(['normal', 'restart'].includes(scenario))
const restart = scenario === 'restart'
const groupSize = Number(group)
const requestTimeoutMs = 12_000
const rounds = Number(count),
  sessions = Number(width)
assert.ok([rounds, sessions].every((n) => Number.isSafeInteger(n) && n > 0) && sessions <= 32)
assert.ok(Number.isSafeInteger(groupSize) && groupSize >= 0 && groupSize <= rounds)
mkdirSync('dist/perf-rust', { recursive: true })
const dir = mkdtempSync(resolve('dist/perf-rust/soak-'))
const fixture = fileURLToPath(new URL('../../antigravity-acp/test/mock-agy-acp.mjs', import.meta.url))
Object.assign(process.env, {
  DSH_AGY_WARMUP: '0',
  DSH_AGY_DOCTOR: '0',
  DSH_AGY_DYNAMIC_MODELS: '0',
  DSH_AGY_QUIET_MS: '0',
  DSH_AGY_PARK_SETTLE_MS: '10',
  DSH_AGY_MAX_SESSIONS: String(sessions),
  DSH_AGY_MAX_SESSIONS_HARD: String(sessions),
  DSH_AGY_SESSION_STORE: join(dir, 'sessions.json'),
  MOCK_STATE: join(dir, 'state.json'),
  DSH_AGY_ACP_COMMAND: 'node "' + fixture + '"',
})
const { apply } = await import(pathToFileURL(resolve(tree, 'antigravity-acp/index.js')))
let adapter, logRoute
const cleanups = [],
  faults = []
const onReject = (e) => faults.push(e)
process.on('unhandledRejection', onReject)
apply({
  effect(fn) {
    cleanups.unshift(fn())
  },
  logger: { info() {} },
  get() {},
  inject(deps, bind) {
    if (deps.length !== 1 || deps[0] !== 'connection') return
    bind({
      effect: this.effect,
      connection: {
        fetch: {
          register(route) {
            if (route.path === '/api/agy-doctor/logs') logRoute = route
            return () => {}
          },
        },
      },
    })
  },
  llm: {
    registerAdapter(_id, value) {
      adapter = value
      return () => {}
    },
  },
})
const tools = [
  {
    name: 'echo',
    description: 'Local echo probe',
    parameters: { type: 'object', properties: { probe: { type: 'boolean' } } },
  },
]
const histories = Array.from({ length: sessions }, () => [])
const text = (value) => [{ type: 'text', text: value }]
const ids = new Set()
const handles = () =>
  process.getActiveResourcesInfo().filter((k) => k === 'ProcessWrap' || k === 'TCPServerWrap')
const baseline = handles()
const collect = () => {
  global.gc?.()
  const { heapUsed, rss, external } = process.memoryUsage()
  return { heapUsed, rss, external }
}
async function stream(key, messages, want) {
  const blocks = [],
    reasons = []
  let answer = ''
  for await (const event of adapter.stream({
    provider: 'antigravity',
    model: 'gemini-4-neon',
    sessionId: key,
    messages,
    tools,
    reasoningEffort: 'medium',
    signal: AbortSignal.timeout(requestTimeoutMs),
  })) {
    if (event.type === 'block-end') blocks.push(event.block)
    if (event.type === 'finish') reasons.push(event.reason)
    if (event.type === 'text-delta') answer += event.text
  }
  assert.deepEqual(
    reasons.map((r) => r.kind),
    [want],
    key + ' ' + JSON.stringify(reasons),
  )
  if (want === 'error') assert.equal(reasons[0]?.failure?.code, 'TRANSPORT')
  return { calls: blocks.filter((b) => b.type === 'tool-call'), answer }
}
// Capture just the allowlisted bridge events on failure. A disabled doctor
// or an older baseline can lack this route; never mask the first failure.
async function reportFailure(round) {
  let exits
  try {
    const request = new Request('http://localhost/api/agy-doctor/logs', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    })
    const { report } = await (await logRoute.fetch(request)).json()
    exits = report.bridges.flatMap((b) => b.events.filter((e) => e.event === 'acp.exit')).slice(-4)
  } catch { /* the round and engine still identify the failed run */ }
  console.error(JSON.stringify({ engine: process.env.DSH_YULIA_ENGINE, round, sessions, exits }))
}
const samples = []
let completed = 0
let failedRound = 0
try {
  for (let i = 0; i < rounds; i++) {
    failedRound = i + 1
    if (restart) {
      // The mock exits before answering. A failed turn must never be replayed
      // automatically. Each session then sends a different, verifiable request.
      await Promise.all(histories.map(async (msg, j) => {
        msg.length = 0
        const input = [{ role: 'user', content: text('KW_DIE round-' + i) }]
        const { answer, calls } = await stream('soak-' + j + ':main', input, 'error')
        assert.equal(answer, '')
        assert.equal(calls.length, 0)
      }))
    }
    await Promise.all(
      histories.map(async (msg, j) => {
        const key = 'soak-' + j + ':main',
          value = 'session-' + j + '-round-' + i
        msg.push({ role: 'user', content: text('KW_TOOL:mcp_dsh_echo ' + value) })
        const { calls } = await stream(key, msg, 'tool-calls')
        assert.equal(calls.length, 1)
        const [call] = calls
        assert.equal(call.name, 'echo')
        assert.ok(call.id && !ids.has(key + '|' + call.id))
        ids.add(key + '|' + call.id)
        msg.push(
          { role: 'assistant', content: [call] },
          { role: 'tool', toolCallId: call.id, content: text(value) },
        )
        const result = await stream(key, msg, 'stop')
        assert.equal(result.answer, 'TOOL_RESULT: ' + value)
        assert.equal(result.calls.length, 0)
        msg.push({ role: 'assistant', content: text(result.answer) })
      }),
    )
    const round = i + 1
    if (groupSize) {
      if (round % groupSize === 0 || round === rounds) {
        assert.equal(completed + ids.size, round * sessions)
        completed += ids.size
        ids.clear()
        for (const history of histories) history.length = 0
        await delay(20)
        global.gc?.()
        samples.push({ round, ...collect() })
      }
    } else if (round === 1 || round === rounds || round % 25 === 0) {
      samples.push({ round, ...collect() })
    }
  }
  failedRound = 0
} finally {
  for (const off of cleanups) await off?.()
  if (failedRound) await reportFailure(failedRound)
}
for (let retry = 0; retry < 100 && handles().length > baseline.length; retry++) await delay(25)
await delay(40)
assert.deepEqual(handles().sort(), baseline.sort())
const end = collect()
let settled
if (groupSize) {
  await delay(requestTimeoutMs + 1000)
  global.gc?.()
  settled = collect()
  assert.deepEqual(handles().sort(), baseline.sort())
}
process.off('unhandledRejection', onReject)
assert.deepEqual(faults, [])
assert.equal(completed + ids.size, rounds * sessions)
console.log(
  JSON.stringify({
    tree: resolve(tree),
    engine: process.env.DSH_YULIA_ENGINE,
    sessions,
    rounds,
    roundTrips: completed + ids.size,
    ...(restart ? { expectedInterruptions: rounds * sessions } : {}),
    quietMs: 0,
    parkMs: 10,
    samples,
    end,
    ...(groupSize ? { groupSize, settleMs: requestTimeoutMs + 1000, settled } : {}),
    leakedProcessOrServerHandles: 0,
    unhandledRejections: 0,
  }),
)
