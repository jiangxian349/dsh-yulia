// Only hold this during synchronous read/modify/rename. Workers share a PID,
// but Node closes their tracked openSync descriptors on termination.
import { randomUUID } from 'node:crypto'
import {
  closeSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync,
  renameSync, rmdirSync, unlinkSync,
} from 'node:fs'
import { dirname, join } from 'node:path'

const wait = new Int32Array(new SharedArrayBuffer(4))

function release(dir, token, legacy = false) {
  // Never remove a replacement writer's marker. A non-empty directory cannot
  // be removed even if another writer acquires it between these calls.
  try { if (token) (legacy ? rmdirSync : unlinkSync)(join(dir, token)) } catch { return }
  try { rmdirSync(dir) } catch { /* busy or already released */ }
}

function reclaim(dir) {
  try {
    const owners = readdirSync(dir)
    // An empty directory protects no writer yet. A contender interrupted
    // before publication must acquire again if the directory disappears.
    if (!owners.length) release(dir)
    if (owners.length !== 1) return
    const [token] = owners
    const owner = /^(\d+)-[a-f0-9-]{36}(?:\.(pending|\d+))?$/.exec(token)
    if (!owner) return
    const pid = Number(owner[1])
    if (!Number.isSafeInteger(pid) || pid <= 0) return
    // Older releases used a subdirectory without a descriptor.
    if (pid !== process.pid) {
      try { process.kill(pid, 0) } catch (error) {
        if (error.code === 'ESRCH') release(dir, token, !owner[2])
      }
      return
    }
    if (!owner[2]) return
    const marker = lstatSync(join(dir, token), { bigint: true })
    if (!marker.isFile()) return
    if (owner[2] === 'pending') {
      // An interrupted publication never entered the critical section.
      if (Date.now() - Number(marker.mtimeMs) > 250) release(dir, token)
      return
    }
    const fd = Number(owner[2])
    if (!Number.isSafeInteger(fd) || fd < 0 || fd > 0x7fffffff) return
    try {
      // The descriptor may already have been reused for an unrelated file.
      const live = fstatSync(fd, { bigint: true })
      if (live.dev === marker.dev && live.ino === marker.ino) return
    } catch (error) {
      if (error.code !== 'EBADF') return
    }
    release(dir, token)
  } catch { /* never reclaim a lock whose ownership is uncertain */ }
}

function closeOwner(dir, fd, token) {
  try { if (fd !== undefined) closeSync(fd) } finally { release(dir, token) }
}

function acquire(dir) {
  mkdirSync(dir, { mode: 0o700 })
  let fd, token, acquired = false
  try {
    const id = process.pid + '-' + randomUUID()
    const pending = id + '.pending'
    fd = openSync(join(dir, pending), 'wx', 0o600)
    token = pending
    const published = id + '.' + fd
    renameSync(join(dir, pending), join(dir, published))
    token = published
    const owners = readdirSync(dir)
    if (owners.length !== 1 || owners[0] !== token) return
    acquired = true
    return { fd, token }
  } finally {
    if (!acquired) closeOwner(dir, fd, token)
  }
}

export function withConfigLock(file, update) {
  mkdirSync(dirname(file), { recursive: true })
  const dir = file + '.writing'
  const attempts = 80
  for (let attempt = 0; attempt < attempts; attempt++) {
    let owner
    try { owner = acquire(dir) } catch (error) {
      // Windows can briefly refuse mkdir/rename as a previous handle closes.
      // Propagate persistent permission errors instead of reporting contention.
      const denied = process.platform === 'win32' && ['EPERM', 'EACCES'].includes(error.code)
      if (denied ? attempt === attempts - 1 : !['EEXIST', 'ENOENT', 'EBUSY'].includes(error.code)) throw error
    }
    if (owner) {
      // Never retry a mutator, even if the update itself throws EBUSY.
      try { return update() } finally { closeOwner(dir, owner.fd, owner.token) }
    }
    if (attempt % 8 === 0) reclaim(dir)
    Atomics.wait(wait, 0, 0, 6)
  }
  throw Object.assign(new Error('其他窗口正在写入设置，请稍后重试'), { code: 'EBUSY' })
}
