import { rolldown } from 'rolldown'
import { fileURLToPath } from 'node:url'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const root = fileURLToPath(new URL('../../', import.meta.url))
const output = join(root, 'client.js')
const build = await rolldown({ cwd: root, input: 'ui/index.js', platform: 'browser',
  onwarn(warning) { throw Error(warning.message) },
})
try {
  const { output: files } = await build.generate({ format: 'iife', codeSplitting: false })
  if (files.length !== 1 || files[0].type !== 'chunk' || files[0].imports.length) throw Error('Unexpected chunks')
  const code = '// Generated from ui/index.js by npm run build:client.\n' + files[0].code
  if (code.split('__ModuleLoader__.load(').length !== 2) throw Error('Expected one DSH client')
  const current = existsSync(output) && readFileSync(output, 'utf8').replaceAll('\r\n', '\n') === code
  if (!current) {
    if (process.argv.includes('--check')) throw Error('Rebuild client.js')
    // Avoid a spurious desktop hot reload when only the package is rebuilt.
    writeFileSync(output, code)
  }
  console.log('client.js', Buffer.byteLength(code), 'bytes')
} finally {
  await build.close()
}
