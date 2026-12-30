// Migrate a desktop profile that currently links both standalone checkouts.
// Only the manifest, matching pnpm importer rows and verified directory links
// change. The live package.json is switched last for DSH's profile watcher.
import {
  lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync,
  symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = realpathSync(fileURLToPath(new URL('..', import.meta.url)))
const merged = 'dsh-yulia'
const prior = ['dsh-acp-yulia', 'dsh-gpt-yulia']
const manifest = 'package.json'
const locks = ['pnpm-lock.yaml', 'node_modules/.pnpm/lock.yaml']
const backups = join(root, 'dist', 'profile-backup')
const hash = text => createHash('sha256').update(text).digest('hex')
const read = filename => readFileSync(filename, 'utf8')
const stat = path => lstatSync(path, { throwIfNoEntry: false })
const pointer = path => 'link:' + path.replaceAll('\\', '/')
const json = raw => JSON.parse(raw.replace(/^\uFEFF/, ''))
function check(condition, message) {
  if (!condition) throw new Error(message)
}
function linkPath(profile, key) {
  check([...prior, merged].includes(key), 'Unexpected package name')
  return join(profile, 'node_modules', key)
}
function verifyLink(profile, key, destination) {
  const link = linkPath(profile, key)
  check(stat(link)?.isSymbolicLink() && realpathSync(link) === realpathSync(destination), 'Unexpected link for ' + key)
  check(json(read(join(link, manifest))).name === key, 'Unexpected package for ' + key)
}
function link(profile, key, destination) {
  const name = linkPath(profile, key)
  if (stat(name)) {
    verifyLink(profile, key, destination)
    return false
  }
  try { symlinkSync(destination, name, 'dir') } catch (e) {
    if (process.platform !== 'win32' || e.code !== 'EPERM') throw e
    symlinkSync(destination, name, 'junction')
  }
  verifyLink(profile, key, destination)
  return true
}
function unlink(profile, key, destination) {
  const name = linkPath(profile, key)
  if (!stat(name)) return
  verifyLink(profile, key, destination)
  // Only unlink this verified link. Its target is never traversed for deletion.
  unlinkSync(name)
}
function checkProfile(profile) {
  check(stat(profile)?.isDirectory() && stat(join(profile, 'node_modules'))?.isDirectory(), 'Expected a local DSH profile')
  check(json(read(join(profile, manifest))).name === 'dsh-profile-desktop', 'Expected a DSH desktop profile')
}
function checkedPath(profile, name) {
  check(locks.includes(name) || name === manifest, 'Unexpected file in transaction')
  const path = join(profile, name)
  check(stat(path)?.isFile() && realpathSync(path) === path, 'Profile file has moved or is a link')
  return path
}
function swap(profile, name, before, after) {
  const path = checkedPath(profile, name)
  const temp = path + '.' + randomUUID() + '.tmp'
  writeFileSync(temp, after, { flag: 'wx', mode: stat(path).mode & 0o777 })
  try {
    check(read(path) === before, name + ' was modified during migration')
    renameSync(temp, path)
  } finally {
    if (stat(temp)) unlinkSync(temp)
  }
}
function transformLock(original, dependencies, next) {
  const eol = original.includes('\r\n') ? '\r\n' : '\n'
  const lines = original.split(eol)
  const found = new Set()
  check(!lines.includes('      ' + merged + ':'), 'Merged lock entry already exists')
  const rows = []
  for (let i = 0; i < lines.length; i++) {
    const key = prior.find(k => lines[i] === '      ' + k + ':')
    if (!key) { rows.push(lines[i]); continue }
    const specifier = dependencies[key]
    check(!found.has(key) &&
      lines[i+1] === '        specifier: ' + specifier &&
      lines[i+2] === '        version: ' + specifier &&
      !lines[i+3]?.startsWith('        '), 'Unsupported pnpm link entry for ' + key)
    if (!found.size) rows.push('      ' + merged + ':', '        specifier: ' + next, '        version: ' + next)
    found.add(key)
    i += 2
  }
  check(found.size === prior.length, 'Incomplete pnpm importer')
  return rows.join(eol)
}
function previous(profile, raw) {
  const cfg = json(raw)
  const dependencies = cfg.dependencies
  const bundles = cfg.dsh?.profile?.bundles
  check(Array.isArray(bundles) && dependencies && !dependencies[merged] && !bundles.includes(merged),
    'Expected the two standalone plugins in the desktop profile')
  const sources = {}
  for (const key of prior) {
    const dep = dependencies[key]
    check(bundles.filter(k => k === key).length === 1 && dep?.startsWith('link:') && isAbsolute(dep.slice(5)),
      'Expected one active local link for ' + key)
    sources[key] = realpathSync(dep.slice(5))
    check(stat(sources[key]).isDirectory() && json(read(join(sources[key], manifest))).name === key,
      'Original checkout unavailable for ' + key)
  }
  return { cfg, dependencies, bundles, sources }
}
function prepare(profile, target) {
  checkProfile(profile)
  check(!stat(linkPath(profile, merged)), 'Destination link is already present')
  const pkg = json(read(join(target, manifest)))
  check(pkg.name === merged && pkg.dsh?.bundle?.patch === './cordis.patch.yml' &&
    pkg.exports?.['.'] === './index.js' && pkg.exports?.['./client'] === './client.js', 'Expected a complete dsh-yulia installation')
  for (const name of pkg.files) check(stat(join(target, name)), 'Incomplete package: ' + name)
  const raw = read(checkedPath(profile, manifest))
  const { cfg, dependencies, bundles, sources } = previous(profile, raw)
  for (const key of prior) verifyLink(profile, key, sources[key])
  const next = pointer(target)
  check(!/[\r\n]|\s#|:\s/.test(next), 'Use a plain checkout path')
  const changes = []
  for (const name of locks) {
    if (!stat(join(profile, name))) continue
    const before = read(checkedPath(profile, name))
    changes.push({ name, before, after: transformLock(before, dependencies, next) })
  }
  const first = bundles.find(key => prior.includes(key))
  cfg.dsh.profile.bundles = bundles.flatMap(key => key === first ? [merged] : prior.includes(key) ? [] : [key])
  cfg.dependencies = Object.fromEntries(Object.entries(dependencies).flatMap(([k, v]) =>
    k === first ? [[merged, next]] : prior.includes(k) ? [] : [[k, v]]))
  const eol = raw.includes('\r\n') ? '\r\n' : '\n'
  changes.push({ name: manifest, before: raw, after: JSON.stringify(cfg, null, 2).replaceAll('\n', eol) + eol })
  return { profile, target, sources, changes }
}
function savePlan({ profile, target, changes }) {
  mkdirSync(backups, { recursive: true, mode: 0o700 })
  const dir = mkdtempSync(join(backups, 'desktop-'))
  const files = changes.map(({ name, before, after }, i) => {
    writeFileSync(join(dir, i + '.original'), before, { flag: 'wx', mode: 0o600 })
    return { name, old: hash(before), applied: hash(after) }
  })
  writeFileSync(join(dir, 'plan.json'), JSON.stringify({ profile, target, files }, null, 2), { flag: 'wx', mode: 0o600 })
  return dir
}
function restorePlan(profile, target, id) {
  checkProfile(profile)
  check(/^desktop-[a-zA-Z0-9]+$/.test(id), 'Pass the backup id from this installation')
  const dir = join(backups, id)
  check(stat(dir)?.isDirectory() && realpathSync(dir) === dir, 'Unexpected backup path')
  const plan = json(read(join(dir, 'plan.json')))
  check(profile === plan.profile && target === plan.target, 'Backup belongs to a different profile or checkout')
  const changes = plan.files.map(({ name, old, applied }, i) => {
    const original = read(join(dir, i + '.original'))
    const current = read(checkedPath(profile, name))
    check(hash(original) === old && hash(current) === applied, name + ' has changed since migration, refusing overwrite')
    return { name, before: current, after: original }
  })
  check(changes.at(-1)?.name === manifest, 'Missing package.json in backup')
  const { sources } = previous(profile, changes.at(-1).after)
  verifyLink(profile, merged, target)
  return { profile, target, sources, changes }
}
function commit(plan, restoring) {
  const { profile, target, sources, changes } = plan
  const add = restoring ? sources : { [merged]: target }
  const remove = restoring ? { [merged]: target } : sources
  const undo = []
  try {
    for (const [name, dest] of Object.entries(add)) {
      if (link(profile, name, dest)) undo.push(() => unlink(profile, name, dest))
    }
    for (const [name, dest] of Object.entries(remove)) verifyLink(profile, name, dest)
    for (const file of changes) {
      swap(profile, file.name, file.before, file.after)
      undo.push(() => swap(profile, file.name, file.after, file.before))
    }
    for (const [name, dest] of Object.entries(remove)) {
      unlink(profile, name, dest)
      undo.push(() => link(profile, name, dest))
    }
  } catch (error) {
    const failures = []
    for (const reverse of undo.reverse()) try { reverse() } catch (failure) { failures.push(failure) }
    if (failures.length) throw new AggregateError([error, ...failures], 'Profile rollback incomplete')
    throw error
  }
}
export function migrate({ profile, target = root, action = 'check', id }) {
  profile = realpathSync(profile)
  target = realpathSync(target)
  if (action === 'rollback') {
    const plan = restorePlan(profile, target, id)
    commit(plan, true)
    return { action, active: prior }
  }
  check(['check', 'apply'].includes(action), 'Use check, apply or rollback')
  const plan = prepare(profile, target)
  const result = { action, files: plan.changes.map(file => file.name), active: [merged] }
  if (action === 'check') return result
  const backup = savePlan(plan)
  commit(plan, false)
  return { ...result, backup }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , action, id] = process.argv
  console.log(JSON.stringify(migrate({ profile: join(homedir(), '.dsh', 'profiles', 'desktop'), action, id })))
}
