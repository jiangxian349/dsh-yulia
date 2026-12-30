// Assemble one installable package from an explicit allowlist. Never pack the
// working tree directly: a previous native build can still be open on Windows.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, copyFileSync, renameSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkBuildPaths } from '../build-paths.mjs'
import { writeNotices } from './notices.mjs'
import './client.mjs'

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
assert.equal(manifest.name, 'dsh-yulia')
assert.ok(process.env.npm_execpath, 'Invoke with npm run pack:rust')
const target = process.platform + '-' + process.arch
const out = join(root, 'dist', 'packages')
mkdirSync(out, { recursive: true })
const working = mkdtempSync(join(out, 'build-'))
const stage = join(working, 'stage')
const expected = new Set()
const copy = name => {
  assert.match(name, /^(?!.*\.\.)(?!\/)[\w./-]+$/)
  mkdirSync(dirname(join(stage, name)), { recursive: true })
  copyFileSync(join(root, name), join(stage, name))
  expected.add(name)
}
const hash = data => createHash('sha256').update(data).digest('hex')
for (const name of [...manifest.files, 'LICENSE', 'README.md']) {
  if (name !== 'shared/native') {
    assert.doesNotMatch(name, /(?:\.local\.json|\.log|node_modules|\/test\/|\.env)$/)
    copy(name)
    continue
  }
  const prefix = name + '/' + target
  const index = prefix + '.sha256'
  const digest = readFileSync(join(root, index), 'utf8').trim()
  assert.match(digest, /^[a-f0-9]{64}$/)
  const bin = prefix + '.' + digest + '.node'
  const bytes = readFileSync(join(root, bin))
  assert.equal(hash(bytes), digest)
  checkBuildPaths(bytes)
  copy(bin)
  copy(index)
  copy(name + '/README.md')
  writeNotices(join(stage, name))
  for (const generated of ['RUST-STD.html.gz', 'THIRD_PARTY.txt']) expected.add(name + '/' + generated)
}

delete manifest.scripts
writeFileSync(join(stage, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
expected.add('package.json')
const output = execFileSync(process.execPath, [
  process.env.npm_execpath, 'pack', '--offline', '--ignore-scripts', '--json', '--pack-destination', working,
], { cwd: stage, encoding: 'utf8', windowsHide: true })
// npm 12 keys pack results by package name. Earlier versions use an array.
const results = Object.values(JSON.parse(output))
assert.equal(results.length, 1, 'Expected exactly one packed plugin')
const [artifact] = results
assert.equal(artifact.name, manifest.name)
assert.equal(artifact.version, manifest.version)
assert.deepEqual(artifact.files.map(f => f.path).sort(), [...expected].sort())
assert.equal(artifact.filename, manifest.name + '-' + manifest.version + '.tgz')
const tgz = join(working, artifact.filename)
const extracted = join(working, 'unpacked')
mkdirSync(extracted)
execFileSync('tar', ['-xzf', tgz, '-C', extracted], { windowsHide: true })
for (const name of expected) {
  assert.deepEqual(readFileSync(join(extracted, 'package', name)), readFileSync(join(stage, name)), name)
}
const sum = hash(readFileSync(tgz))
const final = join(out, artifact.filename)
renameSync(tgz, final)
writeFileSync(final + '.sha256', sum + '  ' + artifact.filename + '\n')
console.log(JSON.stringify({ file: final, package: join(extracted, 'package'), size: artifact.size,
  entries: expected.size, sha256: sum }))
