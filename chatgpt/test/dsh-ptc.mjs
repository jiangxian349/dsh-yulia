// Exercise the installed DSH worker only with a fixed offline test program.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export async function withPtcTool(ctx, libraries, check) {
  const { NodePtcRuntime } = await libraries.load('dsh-ptc-runtime-node')
  const { LocalSubprocessRuntime } = await libraries.load('dsh-subprocess-local')
  const { PtcToolRegistry, renderToolsSdk } = await libraries.load('dsh-tool-registry-ptc')
  const { RUN_CODE_NAME } = await libraries.load('dsh-tools')
  const cwd = mkdtempSync(join(process.cwd(), 'ptc-test-'))
  const bootstrapPath = join(cwd, 'worker.mjs')
  let runtime, subprocess
  try {
    writeFileSync(bootstrapPath, libraries.ptcWorker(), { flag: 'wx' })
    ctx.provide('fs', { processPathFromHostPath: path => path })
    ctx.provide('sandbox', {})
    ctx.provide('sandboxPolicy', { resolve: () => ({ workspaceRoot: cwd, mode: 'danger-full-access' }) })
    subprocess = await ctx.plugin(LocalSubprocessRuntime)
    runtime = await ctx.plugin(NodePtcRuntime, {
      timeoutMs: 10000,
      launch: { kind: 'node-script', executable: process.execPath, bootstrapPath },
    })
    const engine = ctx.get('ptcRuntime')
    const sdk = renderToolsSdk([{
      name: 'double', description: 'Double n', output: { type: 'number' },
      parameters: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] },
    }], engine.programFormat)
    const registry = new PtcToolRegistry(ctx, { name: RUN_CODE_NAME, runtime: engine })
    const { name, description, parameters } = registry.entry
    assert.ok(parameters.required.includes('code') && parameters.required.includes('description'))
    const { SystemPrompt } = await libraries.load('dsh-system-prompt')
    const sections = [{ kind: 'active', name: 'tools:sdk', order: 1, text: sdk }]
    const state = { sections: [], complete: false, needsRebuild: false }
    const system = SystemPrompt.prototype.systemUpdates.call({ admission: { stateOf: () => state } },
      { surface: { nodes: [] } }, sections, false)[0].message
    return await check({ engine, system, tools: [{ name, description, parameters }] })
  } finally {
    await runtime?.dispose()
    await subprocess?.dispose()
    rmSync(cwd, { force: true, recursive: true })
  }
}

export async function ptcCheck(ctx, libraries, turn) {
  await withPtcTool(ctx, libraries, async ({ engine, system, tools }) => {
    const first = await turn(tools, system)
    const [call] = first.blocks()
    assert.equal(first.finish.kind, 'tool-calls')
    assert.equal(call.name, tools[0].name)
    const program = 'inspect(await tools.double({ n: 461 }))'
    assert.deepEqual(JSON.parse(call.arguments), { code: program, description: 'Double the test number' })
    let hits = 0
    const spec = engine.resolve({
      program, bindings: [{ global: 'tools', functions: {
        double: async ({ n }) => { hits++; return 2 * n },
      } }],
    })
    const result = await engine.run(spec)
    assert.equal(hits, 1, JSON.stringify(result))
    assert.equal(result.error, undefined, JSON.stringify(result))
    const output = result.output.filter(item => item.type === 'text').map(item => item.text).join('').trim()
    assert.equal(output, '922')
    const last = await turn(tools, system, call, output)
    assert.equal(last.finish.kind, 'stop')
    assert.equal(JSON.parse(last.blocks().find(b => b.type === 'text').text)[0].contentItems[0].text, '922')
    assert.equal(hits, 1)
    console.log('PASS DSH PTC Node worker, run_code, one inner dispatch and return')
  })
}
