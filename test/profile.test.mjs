import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { migrate } from '../tools/profile.mjs'

const base = realpathSync(fileURLToPath(new URL('..', import.meta.url)))
const originals = ['dsh-acp-yulia', 'dsh-gpt-yulia']
const one = 'dsh-yulia'
const read = filename => readFileSync(filename, 'utf8')
const exists = filename => !!lstatSync(filename, { throwIfNoEntry: false })

function desktop(t) {
  const parent = realpathSync(tmpdir())
  const root = mkdtempSync(join(parent, 'yulia-迁移测试 '))
  const profile = join(root, 'desktop')
  const modules = join(profile, 'node_modules')
  const path = join(profile, 'package.json')
  const locks = [join(profile, 'pnpm-lock.yaml'), join(modules, '.pnpm', 'lock.yaml')]
  mkdirSync(dirname(locks[1]), { recursive: true })
  const dependencies = { unaffected: '3.0.0' }
  for (const key of originals) {
    const dir = join(root, key)
    mkdirSync(dir)
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: key }))
    dependencies[key] = 'link:' + dir.replaceAll('\\', '/')
    symlinkSync(dir, join(modules, key), process.platform === 'win32' ? 'junction' : 'dir')
  }
  const before = JSON.stringify({
    name: 'dsh-profile-desktop', private: true, dependencies,
    dsh: { profile: { bundles: ['first', originals[1], 'middle', originals[0], 'last'] } },
  }) + '\r\n'
  writeFileSync(path, before)
  const previous = ['importers:', '  .:', '    dependencies:', ...originals.flatMap(k =>
    ['      ' + k + ':', '        specifier: ' + dependencies[k], '        version: ' + dependencies[k]]),
    '      unaffected:', '        specifier: 3.0.0', '        version: 3.0.0', ''].join('\r\n')
  for (const file of locks) writeFileSync(file, previous)
  const apply = () => {
    const result = migrate({ profile, action: 'apply' })
    const id = basename(result.backup)
    assert.match(id, /^desktop-[a-zA-Z0-9]+$/)
    assert.equal(dirname(result.backup), join(base, 'dist', 'profile-backup'))
    t.after(() => {
      const dir = realpathSync(result.backup)
      assert.equal(dir, join(base, 'dist', 'profile-backup', id))
      rmSync(dir, { recursive: true, force: true })
    })
    return id
  }
  t.after(() => {
    assert.ok(realpathSync(root).startsWith(parent + sep + 'yulia-迁移测试 '))
    for (const k of [...originals, one]) {
      const name = join(modules, k)
      if (lstatSync(name, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(name)
    }
    rmSync(root, { recursive: true, force: true })
  })
  return { profile, modules, locks, path, before, previous, apply }
}

test('desktop migration selects one package and rollback restores both files and symlinks byte-for-byte', t => {
  const { profile, modules, locks, path, before, previous, apply } = desktop(t)
  migrate({ profile })
  assert.equal(read(path), before)
  assert.equal(exists(join(modules, one)), false)
  const id = apply()
  const active = JSON.parse(read(path))
  assert.deepEqual(active.dsh.profile.bundles, ['first', one, 'middle', 'last'])
  assert.deepEqual(Object.keys(active.dependencies), ['unaffected', one])
  assert.equal(realpathSync(join(modules, one)), base)
  for (const name of originals) assert.equal(exists(join(modules, name)), false)
  for (const file of locks) {
    assert.match(read(file), /dsh-yulia:/)
    assert.doesNotMatch(read(file), /dsh-(acp|gpt)-yulia:/)
    assert.match(read(file), /unaffected:\r\n/)
  }
  assert.throws(apply, /already present/)
  migrate({ profile, action: 'rollback', id })
  assert.equal(exists(join(modules, one)), false)
  assert.equal(read(path), before)
  for (const file of locks) assert.equal(read(file), previous)
  for (const name of originals) assert.equal(realpathSync(join(modules, name)), resolve(profile, '..', name))
})

test('migration refuses a real directory in place of the new link', t => {
  const { modules, locks, path, before, previous, apply } = desktop(t)
  mkdirSync(join(modules, one))
  assert.throws(apply, /already present/)
  assert.equal(read(path), before)
  for (const file of locks) assert.equal(read(file), previous)
})

test('unexpected lockfile formats fail before any mutation', t => {
  const { modules, locks, path, before, previous, apply } = desktop(t)
  writeFileSync(locks[1], 'not a pnpm importer')
  assert.throws(apply, /Incomplete pnpm/)
  assert.equal(read(path), before)
  assert.equal(read(locks[0]), previous)
  assert.equal(exists(join(modules, one)), false)
})

test('rollback refuses to discard subsequent plugin updates', t => {
  const { profile, modules, locks, path, apply } = desktop(t)
  const id = apply()
  const current = read(path)
  writeFileSync(locks[0], 'user changes')
  assert.throws(() => migrate({ profile, action: 'rollback', id }), /refusing overwrite/)
  assert.equal(read(path), current)
  assert.equal(read(locks[0]), 'user changes')
  assert.equal(realpathSync(join(modules, one)), base)
})
