import { spawn } from 'node:child_process'
import { PENDING_LIMIT, RpcReader, writeRpc } from '../shared/transport.js'

// Only requestInjected can populate this field. A consumer inspecting the
// request still sees the normal typed Responses shape through params.items.
const prepared = Symbol('thread/inject_items')

export function failure(code, message) {
  return Object.assign(new Error(message), { code })
}

const rejectedLogin = /\b(?:401|unauthorized|unauthenticated)\b|not logged in|not authenticated|(?:invalid|expired) (?:access )?token|token (?:has )?expired/i

export function turnFailure(error) {
  const info = error?.codexErrorInfo ?? error?.data?.codexErrorInfo
  const kind = typeof info === 'string' ? info : Object.keys(info || {})[0]
  const status = info?.[kind]?.httpStatusCode ?? error?.httpStatusCode ?? error?.data?.httpStatusCode
  if ((error?.message != null && typeof error.message !== 'string') ||
      (status != null && typeof status !== 'number' && typeof status !== 'string')) {
    return failure('INVALID_RESPONSE', 'Codex RPC 错误格式无效。')
  }
  const message = error?.message || 'Codex 请求失败'
  if (kind === 'contextWindowExceeded') return failure('CONTEXT_WINDOW_EXCEEDED', message)
  if (status === 429 || ['rateLimitExceeded', 'usageLimitExceeded', 'sessionBudgetExceeded',
    'apiKeySpendLimitExceeded', 'projectSpendLimitExceeded', 'organizationSpendLimitExceeded',
    'gatewaySpendLimitExceeded'].includes(kind)) return failure('RATE_LIMIT', message)
  if (status === 401 || kind === 'unauthorized' || (status === 403 && rejectedLogin.test(message))) {
    return failure('INVALID_CREDENTIAL', message)
  }
  if (error?.code === -32601) return failure('METHOD_NOT_FOUND', message)
  if (kind === 'modelNotFound') return failure('UNKNOWN_MODEL', message)
  if ((status >= 400 && status < 500 && status !== 408) ||
    ['invalidRequest', 'badRequest', 'cyberPolicy', 'bioPolicy', 'inferenceHookDenied', 'misalignmentPolicyViolation',
      'tooManyDenials', 'responseTooManyFailedAttempts', 'sandboxError'].includes(kind)) {
    return failure('INVALID_REQUEST', message)
  }
  if (status === 408) return failure('TIMEOUT', message)
  if ([502, 503, 504].includes(status)) return failure('TRANSPORT', message)
  return new Error(message)
}

export function describe(error) {
  if (error?.code === 'ENOENT') return { code: 'TRANSPORT', message: '未找到 Codex。请检查 DSH_GPT_CODEX_BIN。' }
  if (error?.name === 'AbortError' || error?.code === 'ABORTED') return { code: 'ABORTED', message: '请求已取消' }
  const message = String(error?.message || 'Codex 请求失败')
    .replace(/((?:https?|socks5h?):\/\/)[^/\s@]+@/gi, '$1***@')
    .replace(/(Bearer\s+|sk-)[^\s"]+/gi, '$1***').slice(0, 600)
  let code = 'SERVER'
  if (/\b(?:ECONNREFUSED|EPIPE|ECONNRESET|ENOTFOUND|EHOSTUNREACH|ENETUNREACH)\b/i.test(message)) code = 'TRANSPORT'
  else if (/context window|context.length|contextWindowExceeded/i.test(message)) code = 'CONTEXT_WINDOW_EXCEEDED'
  else if (/\b429\b|too many requests|(?:rate.?limit|usage.?limit|quota).{0,24}(?:exceeded|exhausted|reached)|rate.limited/i.test(message)) code = 'RATE_LIMIT'
  // Only an actual rejection should tear down authenticated sessions. A
  // login endpoint can time out, and a local port can contain "401".
  else if (rejectedLogin.test(message)) code = 'INVALID_CREDENTIAL'
  else if (/\b(?:403|forbidden)\b/i.test(message)) code = 'INVALID_REQUEST'
  else if (/timed out|timeout/i.test(message)) code = 'TIMEOUT'
  else if (/network|connection|disconnect|socket|stream closed|fetch failed|error sending request|EPIPE|ECONNRESET|ECONNREFUSED|ENOTFOUND|thread not found|unknown thread|\b50[234]\b/i.test(message)) code = 'TRANSPORT'
  else if (/(?:login|authentication) (?:is )?(?:failed|required|expired)|codex login/i.test(message)) code = 'INVALID_CREDENTIAL'
  else if (/rate.limit|usage.limit|quota/i.test(message)) code = 'RATE_LIMIT'
  else if (/model.*(?:unknown|not found|not supported)/i.test(message)) code = 'UNKNOWN_MODEL'
  else if (/invalid param|invalid request/i.test(message)) code = 'INVALID_REQUEST'
  if (['TRANSPORT','TIMEOUT','INVALID_CREDENTIAL','INVALID_REQUEST','INVALID_RESPONSE','UNKNOWN_MODEL','RATE_LIMIT','CONTEXT_WINDOW_EXCEEDED'].includes(error?.code)) code = error.code
  return { code, message }
}

// Race a shared operation without cancelling other sessions using the same connection.
export function cancellable(task, signal) {
  if (!signal) return task
  return new Promise((resolve, reject) => {
    const abort = () => reject(failure('ABORTED', '请求已取消'))
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    task.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

export class AppServer {
  pending = new Map()
  toolOwners = new Map()
  lateReplies = new Map()
  nextId = 1
  closed = false

  constructor({ file, args, env, cleanup }, onEvent, onClose) {
    this.onEvent = onEvent
    this.onClose = onClose
    let child, reader
    try {
      reader = this.reader = new RpcReader('codex', (message, size) => this.receive(message, size))
      child = this.child = spawn(file, args, { env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
    } catch (error) {
      cleanup?.()
      throw error
    }
    this.disposed = new Promise(resolve => child.once('close', () => {
      try { cleanup?.() } finally { resolve() }
    }))
    child.on('error', e => this.close(e))
    child.stdin.on('error', e => this.close(e))
    child.stdout.on('error', e => this.close(e))
    child.stdout.on('data', chunk => {
      try { reader.push(chunk) } catch (error) { this.close(error) }
    })
    child.stdout.once('end', () => {
      try { reader.end() } catch (error) { return this.close(error) }
      // Only a cleanly decoded EOF can preserve an already completed turn.
      // An explicit close, a pipe error or the exit deadline always revokes it.
      this.close(undefined, true)
    })
    child.once('close', () => this.close())
    child.once('exit', () => {
      // exit can precede the last stdout read. An inherited pipe may also
      // never reach EOF, so bound the grace period.
      if (!this.closed) this.exitTimer = setTimeout(() => this.close(), 1000).unref()
    })
  }

  async initialize() {
    await this.request('initialize', {
      clientInfo: { name: 'dsh-gpt-yulia', title: 'ChatGPT (Yulia)', version: '2.2.0' },
      capabilities: { experimentalApi: true },
    }, 8000)
    this.send({ method: 'initialized' })
  }

  send(message) {
    if (this.closed) throw failure('TRANSPORT', 'Codex 连接已关闭')
    const raw = message.params?.[prepared]
    const json = raw === undefined ? JSON.stringify(message) :
      '{"id":' + message.id + ',"method":"thread/inject_items","params":{"threadId":' +
      JSON.stringify(message.params.threadId) + ',"items":' + raw + '}}'
    writeRpc(this.child.stdin, json)
    // Client requests and server requests have independent ID spaces.
    if (message.id != null && !message.method) this.toolOwners.delete(message.id)
  }

  claimTool(session, id, { turnId, callId, tool, namespace }) {
    // A response contains only its ID. Claim it before turn/start can
    // suspend this session, without retaining the arguments a second time.
    const owner = this.toolOwners.get(id)
    if (owner) {
      if (owner.session === session && owner.turnId === turnId && owner.callId === callId &&
          owner.tool === tool && owner.namespace === namespace) return true
      return this.rejectCollision()
    }
    if (this.toolOwners.size >= PENDING_LIMIT) {
      this.close(failure('INVALID_RESPONSE', 'Codex 同时等待的工具请求过多，已关闭连接。'))
      return false
    }
    this.toolOwners.set(id, { session, turnId, callId, tool, namespace })
    return true
  }

  rejectCollision() {
    this.close(failure('INVALID_RESPONSE', 'Codex 在同一连接上重复分配了待决请求 ID，已停止执行。'))
    return false
  }

  releaseTools(session) {
    if (!this.toolOwners.size) return
    for (const [id, owner] of this.toolOwners) {
      if (owner.session !== session) continue
      // No host result can arrive after a cancellation or terminal. Never
      // leave an unanswered server request dangling on a shared connection.
      this.toolOwners.delete(id)
      try { this.send({ id, result: { success: false, contentItems: [] } }) }
      catch (error) { this.close(error); return }
    }
  }

  requestInjected(threadId, itemsJson, timeout) {
    // A typed projection produced by Rust, never an untrusted fragment from
    // a tool. Keep the transport boundary to exactly one line and one method.
    if (typeof threadId !== 'string' || typeof itemsJson !== 'string' ||
        itemsJson[0] !== '[' || !itemsJson.endsWith(']') || /[\r\n]/.test(itemsJson)) {
      return Promise.reject(failure('INVALID_REQUEST', '无法编码历史消息。'))
    }
    return this.request('thread/inject_items', {
      threadId, [prepared]: itemsJson, get items() { return JSON.parse(itemsJson) },
    }, timeout)
  }

  request(method, params = {}, timeout = 25_000, onLateReply, signal) {
    let abort
    const task = new Promise((resolve, reject) => {
      signal?.throwIfAborted()
      if (this.pending.size >= PENDING_LIMIT) throw failure('TRANSPORT', 'Codex 正在等待的请求过多。')
      const id = this.nextId++
      const timer = setTimeout(() => {
        this.pending.delete(id)
        if (onLateReply) {
          // Keep a bounded cleanup window if the child never replies.
          if (this.lateReplies.size >= 64) this.lateReplies.delete(this.lateReplies.keys().next().value)
          this.lateReplies.set(id, onLateReply)
        }
        const error = failure('TIMEOUT', '等待 Codex ' + method + ' 超时')
        reject(error)
      }, timeout)
      this.pending.set(id, { resolve, reject, timer })
      if (signal) {
        abort = () => {
          if (!this.pending.delete(id)) return
          clearTimeout(timer)
          reject(failure('ABORTED', '请求已取消'))
        }
        signal.addEventListener('abort', abort, { once: true })
      }
      try { this.send({ id, method, params }) } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error)
      }
    })
    return abort ? task.finally(() => signal.removeEventListener('abort', abort)) : task
  }

  receive(message, size) {
    if (this.closed) return
    const { id, method, result, error } = message
    if (method) {
      const owner = id != null && this.toolOwners.get(id)
      if (owner && (method !== 'item/tool/call' || message.params?.threadId !== owner.session.threadId)) {
        return this.rejectCollision()
      }
      if (!this.onEvent(message, size) && id != null && !this.closed) {
        if (this.toolOwners.has(id)) return this.rejectCollision()
        this.send({ id, error: { code: -32601, message: 'Unsupported server request' } })
      }
      return
    }
    const call = this.pending.get(id)
    if (!call) {
      // Unsolicited or duplicate frames do not own any thread.
      const cleanup = this.lateReplies.get(id)
      this.lateReplies.delete(id)
      if (!error) cleanup?.(result)
      return
    }
    try {
      if (Object.hasOwn(message, 'result') === Object.hasOwn(message, 'error') ||
          (Object.hasOwn(message, 'error') && (!error || typeof error !== 'object' || Array.isArray(error)))) {
        call.reject(failure('INVALID_RESPONSE', 'Codex RPC 回复应包含一项结果或错误。'))
      } else if (error) call.reject(turnFailure(error))
      else call.resolve(result)
    } catch {
      call.reject(failure('INVALID_RESPONSE', 'Codex RPC 回复格式无效。'))
    } finally {
      clearTimeout(call.timer)
      this.pending.delete(id)
    }
  }

  unsubscribe(threadId) {
    void this.request('thread/unsubscribe', { threadId }, 5000).catch(() => {})
  }

  async waitForDisposal() {
    let timer
    try {
      await Promise.race([this.disposed, new Promise(resolve => { timer = setTimeout(resolve, 1500) })])
    } finally { clearTimeout(timer) }
  }

  close(error = failure('TRANSPORT', 'Codex 进程已退出，下次请求将重新连接。'), eof = false) {
    if (this.closed) return
    this.closed = true
    clearTimeout(this.exitTimer)
    this.reader.close()
    const pending = this.pending.size
    for (const call of this.pending.values()) {
      clearTimeout(call.timer)
      call.reject(error)
    }
    this.pending.clear()
    this.lateReplies.clear()
    this.toolOwners.clear()
    this.child.stdin.end()
    if (this.child.exitCode === null) this.child.kill()
    this.onClose(error, eof, pending)
  }
}
