import { failure } from './rpc.js'
import { native } from '../shared/native.js'

// DSH supplies the compaction prompt and owns the checkpoint format. Buffer
// only to keep a failed or incomplete turn out of its durable history.
function reject(reason) {
  throw failure('INVALID_REQUEST', '压缩已停止，保留原上下文。' + reason)
}

function checkSection(value) {
  const text = value.trim()
  const lines = text.split(/\r?\n/).map(line => line.replace(/^[\s#>*⚠️❌✖-]+/u, ''))
  // Match a standalone HTTP error line, while allowing sentences about that status.
  const banner = /^(?:HTTP(?:\/[\d.]+)?\s+)?(?:401|403|429|50[0234])(?:\s*[:：-]?\s*(?:Unauthorized|Forbidden|Too Many Requests|Internal Server Error|Bad Gateway|Service Unavailable|Gateway Timeout))?[\s.!。]*$/i
  const errorLine = lines.find((line, i) => banner.test(line) ||
    /^(?:API|Upstream|HTTP|Request)\s+(?:Error|failed)\s*[:：]|^(?:RESOURCE_EXHAUSTED|RATE_LIMIT_EXCEEDED|UNAVAILABLE|QUOTA_EXHAUSTED|DEADLINE_EXCEEDED|PERMISSION_DENIED|INTERNAL|UNAUTHENTICATED)\s*[:(]/i.test(line) ||
    (i === 0 && /^(?:Error|failed)\s*[:：]|^(?:Too many requests|Quota exceeded|You have (?:hit|exhausted)|Not signed in|Authentication required|请求失败|服务不可用|额度已耗尽)/i.test(line)))
  if (errorLine) {
    throw failure(/429|quota|rate.limit|exhausted|too many requests|额度/i.test(errorLine) ? 'RATE_LIMIT' : 'INVALID_REQUEST',
      '摘要包含服务错误，已停止压缩并保留原上下文。')
  }
  if (/^(?:我(?:先|来|将|正在)|正在|稍等|请稍候|let me |i(?:'ll| will) |working on it)[^。\n.!?]{0,42}[。.!…]*$/i.test(text)) {
    reject('只收到进度说明。')
  }
  if (/<\/?compacted-summary>/i.test(text)) reject('摘要含有嵌套的历史标记。')
  return text
}

// DSH normally uses Markdown. Check standalone JSON responses from custom
// summarizers without rewriting them or requiring specific section names.
function checkStructured(text) {
  const fence = /^```(json)?[ \t]*\r?\n/i.exec(text)
  let body = text
  if (fence) {
    const rest = text.slice(fence[0].length)
    const end = /^```[ \t]*\r?$/m.exec(rest)
    if (!end && fence[1]) reject('JSON 摘要未完整结束。')
    if (!end || end.index + end[0].length !== rest.length) return
    body = rest.slice(0, end.index).trim()
  }
  // A bare link, checklist or [[wiki link]] is also valid Markdown.
  const json = fence?.[1] || /^\{\s*(?:"|\}|$)|^\[\s*["{]|^null$|^"\s*"$/.test(body)
  if (!json && !(body.startsWith('[') && body.endsWith(']'))) return
  let parsed
  try { parsed = JSON.parse(body) } catch {
    if (json) reject('收到不完整的 JSON 摘要。')
    return
  }
  const pending = [parsed]
  let content = false
  while (pending.length) {
    const value = pending.pop()
    if (typeof value === 'string') {
      if (checkSection(value)) content = true
    } else if (value && typeof value === 'object') {
      if (value.error && Object.keys(value).every(key => /^(error|status|code|message|request_id)$/.test(key))) {
        reject('收到服务错误。')
      }
      for (const child of Object.values(value)) pending.push(child)
    }
  }
  if (!content) reject('未收到摘要内容。')
}

export function validatedSummary(completed) {
  const all = Array.from(completed)
  if (native) {
    if (all.length === 1 && (all[0].phase == null || all[0].phase === 'final_answer') &&
        typeof all[0].text === 'string' && native.gptValidSummary(all[0].text)) return all[0].text.trim()
    const result = native.gptSummary(JSON.stringify(all.map(({ phase, text }) => ({ phase, text }))))
    if (result?.code) throw failure(result.code, result.text)
    if (result) return result.text
  }
  const items = all.filter(item => item.phase !== 'commentary')
  if (!items.length || items.at(-1).phase === 'partial_answer') reject('未收到最终摘要。')
  // Check every part before publishing even the first byte of the checkpoint.
  return items.map(item => {
    if (item.phase != null && item.phase !== 'final_answer' && item.phase !== 'partial_answer') reject('未收到最终摘要。')
    const text = checkSection(item.text)
    if (!text) reject('未收到摘要内容。')
    checkStructured(text)
    return text
  }).join('\n\n')
}
