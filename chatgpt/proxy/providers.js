// Local transformations of the provider section only. Leave anchors, URLs,
// nested health checks and other user-defined groups to Mihomo's YAML parser.
import { basename, isAbsolute, join, resolve } from 'node:path'

// Find delimiters outside quoted strings and nested flow collections. This
// also preserves URL fragments, escaped quotes, and commas in filenames.
function delimiters(text, chars) {
  const indices = []
  let quote = '', depth = 0
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quote) {
      if (c === '\\' && quote === '"') i++
      else if (c === "'" && quote === "'" && text[i + 1] === "'") i++
      else if (c === quote) quote = ''
    } else if ((c === '"' || c === "'") && (!i || /[\s:,{\[]/.test(text[i - 1]))) quote = c
    else if (c === '#' && (!i || /\s/.test(text[i - 1]))) {
      if (chars.includes('#')) indices.push(i)
      break
    } else if (c === '{' || c === '[') depth++
    else if (c === '}' || c === ']') depth--
    else if (!depth && chars.includes(c)) indices.push(i)
  }
  return indices
}

function scalar(value) {
  if (value.startsWith('"')) return JSON.parse(value)
  if (value.startsWith("'")) return value.slice(1, -1).replaceAll("''", "'")
  return value
}

function flowEntries(mapping, transform) {
  const text = mapping.slice(1, -1)
  let start = 0
  const fields = []
  for (const end of [...delimiters(text, ','), text.length]) {
    const field = text.slice(start, end)
    const colon = delimiters(field, ':')[0]
    fields.push(colon == null ? field : transform(field.slice(0, colon), field.slice(colon + 1)))
    start = end + 1
  }
  return '{' + fields.join(',') + '}'
}

export function providerRewriter({ sourceDir, isolatedDir, providerDir, copyFileFn, existsFn, mkdirFn, copiedProviders }) {
  const rewrite = (key, raw) => {
    const value = raw.trim()
    const name = scalar(key.trim())
    if (name === 'interval' && /^\d+$/.test(String(scalar(value)))) return key + ': 0'
    if (name !== 'path' || !isolatedDir || !value) return key + ':' + raw
    const path = scalar(value)
    const src = isAbsolute(path) ? path : sourceDir && resolve(sourceDir, path)
    if (!src || !existsFn(src)) throw new Error('请先在本机 Clash 中更新订阅缓存。')
    const dir = join(isolatedDir, providerDir)
    const dest = join(dir, (copiedProviders.length + 1) + '-' + basename(src).replace(/[^A-Za-z0-9._-]/g, '_'))
    mkdirFn(dir, { recursive: true, mode: 0o700 })
    copyFileFn(src, dest)
    copiedProviders.push({ src, dest })
    return key + ': ' + JSON.stringify(dest.replaceAll('\\', '/'))
  }
  const mapping = (key, raw) => {
    const flow = /^(\s*(?:&\S+\s+)?)(\{.*\})\s*$/.exec(raw)
    return key + ':' + (flow ? flow[1] + flowEntries(flow[2], rewrite) : raw)
  }
  let providerIndent, fieldIndent
  return line => {
    const comment = delimiters(line, '#')[0] ?? line.length
    const code = line.slice(0, comment)
    const colon = delimiters(code, ':')[0]
    if (colon == null) return line
    const key = code.slice(0, colon), raw = code.slice(colon + 1)
    const indent = key.length - key.trimStart().length
    if (indent && providerIndent == null) providerIndent = indent
    let output
    if (!indent && raw.trim().startsWith('{') && raw.trim().endsWith('}')) {
      output = key + ': ' + flowEntries(raw.trim(), mapping)
    } else if (indent === providerIndent) {
      fieldIndent = undefined
      output = mapping(key, raw)
    } else {
      if (indent > providerIndent && fieldIndent == null) fieldIndent = indent
      if (indent !== fieldIndent || !/^\s*['"]?(?:interval|path)['"]?\s*$/.test(key)) return line
      output = rewrite(key, raw)
    }
    return output + (comment < line.length ? ' ' + line.slice(comment) : '')
  }
}

// GLOBAL lists top-level nodes and groups, not individual provider members.
// Add a private selector to the isolated copy, keeping the original groups.
export function addProviderSelector(lines, source, firstIndent) {
  let name = 'DSH-GPT-Providers'
  while (source.includes(name)) name += '-'
  const selector = '{name: ' + name + ', type: select, include-all-providers: true}'
  const index = lines.findIndex(line => /^['"]?proxy-groups['"]?\s*:/.test(line))
  if (index === -1) lines.push('proxy-groups:', '  - ' + selector)
  else {
    const line = lines[index]
    const bracket = line.indexOf('[')
    if (bracket >= 0 && bracket < (delimiters(line, '#')[0] ?? line.length)) {
      const rest = line.slice(bracket + 1)
      lines[index] = line.slice(0, bracket + 1) + selector + (/^\s*\]/.test(rest) ? '' : ', ') + rest
    } else {
      const first = lines.slice(index + 1).find(l => l.trim() && !l.trim().startsWith('#'))
      const indent = firstIndent ?? /^(\s*)-/.exec(first || '')?.[1] ?? '  '
      lines.splice(index + 1, 0, indent + '- ' + selector)
    }
  }
  return name
}
