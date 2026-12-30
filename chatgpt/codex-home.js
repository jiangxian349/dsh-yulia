import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'

const networkSetting = /^\s*(?:export\s+)?(?:https?|wss?|all|no)_proxy\s*=/im
const prefix = 'dsh-gpt-yulia-'

// Codex loads $CODEX_HOME/.env *after* spawn and overwrites inherited proxy
// settings. Keep the temporary home inside the user's private Codex directory.
// Codex itself opens its original login and locks, including after file rotation.
export function scopeCodexHome(env) {
  const base = env.CODEX_HOME || join(homedir(), '.codex')
  try {
    if (!networkSetting.test(readFileSync(join(base, '.env'), 'utf8'))) return
  } catch (error) {
    if (error.code === 'ENOENT') return
    throw new Error('无法检查 Codex 的代理环境设置，请检查 .env 文件权限。')
  }
  if (!existsSync(join(base, 'auth.json'))) {
    throw new Error('Codex 的 .env 覆盖了插件代理，且未找到可复用的文件登录态。请在 Codex 中登录或选择「沿用 Codex」。')
  }

  let home, dir
  const links = []
  function cleanup() {
    process.removeListener('exit', cleanup)
    if (!dir) return
    try {
      // Do not traverse a replaced directory or delete the original home.
      if (dirname(dir) !== home || !basename(dir).startsWith(prefix) ||
          !lstatSync(dir).isDirectory() || realpathSync(dir) !== dir) return
      for (const file of links) {
        try { if (lstatSync(file).isSymbolicLink()) unlinkSync(file) } catch { /* already gone */ }
      }
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
      dir = null
    } catch { /* an OS lock must not hang DSH disposal */ }
  }

  try {
    home = realpathSync(base)
    dir = mkdtempSync(join(home, prefix))
    for (const name of ['auth.json', 'auth.lock', 'auth.json.lock', 'config.toml', 'requirements.toml', 'AGENTS.md', 'AGENTS.override.md']) {
      const src = join(home, name)
      if (!name.endsWith('.lock') && !existsSync(src)) continue
      const dest = join(dir, name)
      symlinkSync(src, dest, 'file')
      links.push(dest)
    }
    env.CODEX_HOME = dir
    process.once('exit', cleanup)
    return cleanup
  } catch {
    cleanup()
    throw new Error('Codex 的 .env 与插件代理冲突，无法创建临时文件链接。请检查符号链接权限，或选择「沿用 Codex」。')
  }
}
