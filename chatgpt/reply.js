// Identity and completeness for one DSH step. The Rust engine stores digests
// in place of a duplicate transcript. Keep this portable path for source users.
import { native } from '../shared/native.js'
import { failure } from './rpc.js'

class JsReply {
  open = new Map()
  done = new Map()
  units = 0
  partial = false

  constructor(compact) { this.compact = compact }

  charge(units) {
    if (!Number.isSafeInteger(units) || units < 0 || units > 64 * 1024 * 1024 - this.units) throw Error('REPLY_LIMIT')
    this.units += units
  }

  delta(id, text, reasoning) {
    if (this.done.has(id)) return false
    if (id.length > 4096 || (!reasoning && this.open.size >= 1024 && !this.open.has(id))) throw Error('REPLY_LIMIT')
    this.charge(text.length)
    if (!reasoning) this.open.set(id, (this.open.get(id) || '') + text)
    return true
  }

  seal(id, phase, text) {
    if (id.length > 4096 || (phase && Buffer.byteLength(phase) > 4096) ||
        text?.length > 64 * 1024 * 1024) throw Error('REPLY_LIMIT')
    const previous = this.done.get(id)
    if (previous) {
      if (previous.phase !== phase || previous.text !== text) throw Error('REPLY_CONFLICT')
      return null
    }
    const prefix = this.open.get(id) || ''
    const full = text ?? (this.compact ? undefined : prefix)
    if (typeof full !== 'string' || !full.startsWith(prefix)) throw Error('REPLY_MISMATCH')
    if (this.done.size >= 16384) throw Error('REPLY_LIMIT')
    const section = this.compact && phase !== 'commentary'
    this.charge(full.length - prefix.length + (section && this.hasSection ? 2 : 0))
    if (section) this.hasSection = true
    this.open.delete(id)
    this.done.set(id, { phase, text })
    if (phase === 'commentary' || phase === 'partial_answer') this.partial = true
    else if (full.trim()) this.partial = false
    return prefix.length
  }

  get incomplete() { return this.open.size > 0 || (!this.compact && this.partial) }
}

export class Reply {
  constructor(compact) {
    this.ledger = native ? new native.GptReply(compact) : new JsReply(compact)
    if (compact) this.summary = []
  }

  tool(name, args) {
    if (typeof name !== 'string' || typeof args !== 'string') throw failure('INVALID_RESPONSE', 'Codex 工具参数无效。')
    try { this.ledger.charge(name.length + args.length) }
    catch (e) { this.reject(e) }
  }

  delta(id, text, reasoning) {
    if (!text) return false
    if (typeof text !== 'string' || (id != null && typeof id !== 'string')) {
      throw failure('INVALID_RESPONSE', 'Codex 返回了无效的文本增量。')
    }
    try { return this.ledger.delta(id ?? '', text, reasoning) }
    catch (e) { this.reject(e) }
  }

  seal({ id, phase, text }) {
    if (typeof id !== 'string' || !id) throw failure('INVALID_RESPONSE', 'Codex 消息缺少 ID。')
    if ((text != null && typeof text !== 'string') ||
        (phase != null && (typeof phase !== 'string' || phase.isWellFormed?.() === false))) {
      throw failure('INVALID_RESPONSE', 'Codex 消息格式无效。')
    }
    let prefix
    try { prefix = this.ledger.seal(id, phase, text, phase === null, text === null) }
    catch (e) { this.reject(e) }
    if (prefix != null && this.summary) this.summary.push({ phase, text })
    return prefix
  }

  reject(error) {
    if (error.message === 'REPLY_LIMIT') throw failure('INVALID_RESPONSE', '单次回复超过本地接收上限。')
    if (error.message === 'REPLY_CONFLICT') {
      throw failure('INVALID_RESPONSE', '同一消息 ID 收到了不一致的回复，已停止本轮。')
    }
    throw failure('INVALID_RESPONSE', this.summary ? '压缩流与最终摘要不一致，已保留原历史。' : '流式内容和最终回复不一致，请重试。')
  }

  assertComplete() {
    if (this.ledger.incomplete) throw failure('INVALID_RESPONSE',
      this.summary ? '摘要流未完整结束，已保留原历史。' : 'ChatGPT 只返回了进度或部分内容，未收到最终回复。')
  }
}
