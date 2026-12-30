import { readFileSync, renameSync, writeFileSync, unlinkSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { withConfigLock } from './config-lock.js'

export function readSettings(file) {
  let cfg
  try {
    cfg = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
  } catch (error) {
    if (error.code === 'ENOENT') return {}
    throw error
  }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw new Error('无效配置')
  return cfg
}

export function saveSettings(file, patch) {
  return withConfigLock(file, () => writeSettings(file, patch))
}

function writeSettings(file, patch) {
  const cfg = readSettings(file)
  const next = typeof patch === 'function' ? patch(cfg) : { ...cfg, ...patch }
  if (next === cfg) return cfg
  const temp = file + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
    // Windows readers can briefly deny replacement. Keep the original file
    // intact and reuse the fully written sibling for every retry.
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(temp, file)
        break
      } catch (error) {
        if (attempt >= 4 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 8 * 2 ** attempt)
      }
    }
  } catch (error) {
    try { unlinkSync(temp) } catch { /* nothing written */ }
    throw error
  }
  return next
}
