import { randomUUID } from 'node:crypto'
import { extendSnapshot, fingerprint, historyStamp, isCompactionCheckpointMessage, prepareOperation, recordAnswer, snapshotBody, toolCallIdOf, toolResult, turnInput } from './history.js'
import { native } from '../shared/native.js'
import { cancellable, failure, turnFailure } from './rpc.js'
import { validatedSummary } from './summary.js'
import { Reply } from './reply.js'
import { checkBudget } from './context.js'

export function usageOf(last) {
  const count = n => Number.isSafeInteger(n) && n > 0 ? n : 0
  const prompt = count(last.inputTokens)
  const outputTokens = count(last.outputTokens)
  const cacheReadTokens = Math.min(prompt, count(last.cachedInputTokens))
  const cacheWriteTokens = Math.min(prompt - cacheReadTokens, count(last.cacheWriteInputTokens))
  return {
    inputTokens: prompt - cacheReadTokens - cacheWriteTokens,
    outputTokens, totalTokens: prompt + outputTokens, cacheReadTokens, cacheWriteTokens,
    reasoningTokens: Math.min(outputTokens, count(last.reasoningOutputTokens)),
  }
}

// A Codex turn spans multiple DSH streams. Only the stream which receives a tool
// result may answer its parked JSON-RPC request. Never execute the tool here.
// Only queue frames consumed by step(). Turn admission and tool waits can both
// pause the consumer while the transport continues to deliver notifications.
function isTurnFrame(method, params) {
  switch (method) {
    case 'item/agentMessage/delta':
    case 'item/reasoning/summaryTextDelta':
    case 'thread/tokenUsage/updated':
    case 'item/tool/call':
    case 'thread/compacted':
    case 'turn/completed':
      return true
    case 'item/started': return params.item?.type === 'contextCompaction'
    case 'item/completed': return params.item?.type === 'contextCompaction' || params.item?.type === 'agentMessage'
    case 'error': return !params.willRetry
    default: return false
  }
}

function validRpcId(id) {
  return Number.isSafeInteger(id) || (typeof id === 'string' && id.length > 0 && id.length <= 4096)
}

// Account for the JS envelope as well as the wire text. This accepts long
// runs of tiny deltas but bounds even a backlog of empty notifications.
const FRAME_UNITS = 512
const QUEUE_UNITS = 64 * 1024 * 1024
// Reserve at most 8 MiB of UTF-16 payload and estimated envelope space
// per active turn. An evicted result still leaves its operation tombstone.
const RESULT_UNITS = 4 * 1024 * 1024
const EXPIRED = { success: false, contentItems: [{
  type: 'inputText', text: 'DSH already processed this tool call. Its cached result has expired. Do not repeat the operation.',
}] }

export class Conversation {
  queue = []
  head = 0
  queuedUnits = 0
  calls = new Map()
  operations = new Map()
  retainedResults = new Set()
  resultUnits = 0
  pendingRpc = new Map()
  lifetime = new AbortController()
  turnId = null
  lastUsed = Date.now()

  constructor(rpc, threadId, signature, names, timeout, onWindow) {
    Object.assign(this, { rpc, threadId, signature, names, timeout, onWindow })
  }

  // Reuse a thread only for a strict extension. A reset, compaction, edit or
  // response from another model requires replay from DSH's current history.
  extension(messages, signature, provider) {
    if (this.closed || this.eof || this.compacted || signature !== this.signature || messages.length <= this.length) return
    if (native && this.prefix) {
      const accepted = extendSnapshot(this, messages, provider)
      if (accepted != null) return accepted ? { delta: messages.slice(this.length + 1), stamp: this.prefix } : undefined
      // The native prefix already matched. Recheck non-Unicode suffixes in
      // the host's own UTF-16 representation before committing a new stamp.
    }
    const assistant = messages[this.length]
    if (assistant?.role !== 'assistant') return
    if (assistant?.source?.provider && assistant.source.provider !== provider) return
    if (assistant.source?.model && assistant.source.model !== this.windowConfig?.model) return
    const rest = messages.slice(this.length + 1)
    if (rest.some(isCompactionCheckpointMessage)) return
    // The DSH reply may have been edited while a tool was running. Reuse
    // only when its visible text and ordered call IDs are still ours.
    let text = ''
    const ids = []
    for (const block of assistant.content) {
      if (block.type === 'text') text += block.text
      else if (block.type === 'tool-call') ids.push(block.id)
      else if (block.type !== 'reasoning') return
    }
    if (native ? !this.prefix?.matchesAnswer(text, ids) : fingerprint([text, ids]) !== this.answer) return
    if (this.calls.size) {
      if (rest.length !== this.calls.size || rest.some(m => m.role !== 'tool' || !this.calls.has(toolCallIdOf(m)))) return
      if (new Set(rest.map(toolCallIdOf)).size !== this.calls.size) return
    } else if (!rest.length || !rest.every(m => ['user', 'system', 'developer'].includes(m.role))) return
    if (native) {
      const current = snapshotBody(this.prefix, messages)
      if (current === undefined) return
      this.prefix.snapshot(current)
      return { delta: rest, stamp: this.prefix }
    }
    const stamp = historyStamp(messages, this.prefix)
    if (stamp) return { delta: rest, stamp }
  }

  drainOnEof(error, release) {
    if (this.closed || this.compacted || this.calls.size || this.pendingRpc.size) return false
    if (this.terminalError) {
      // Do not drain text from an unsuccessful turn after EOF. Preserve the
      // actual rejection rather than turning it into a retryable disconnect.
      this.close(this.terminalError)
      return false
    }
    // stdout may end in the same read as the turn/start acknowledgement.
    // A candidate in that batch is provisional: its ID must still match the
    // resolved start reply before step() can expose any output.
    if (this.completed === undefined && !this.starting?.some(({ method }) =>
      method === 'turn/completed' || method === 'error')) return false
    this.eof = error
    this.releaseDrain = release
    return true
  }

  receive(event, units = 0) {
    if (this.closed) return false
    const { id, method, params } = event
    if (id != null && method !== 'item/tool/call') return false
    if (!isTurnFrame(method, params)) return true
    if (method === 'item/tool/call' && validRpcId(id) && !this.rpc.closed && this.rpc.claimTool) {
      if (!this.active) return false
      if (!this.rpc.claimTool(this, id, params)) return true
    }
    // stdout may deliver start, tool and compaction frames in one read.
    // Bind the turn before any frame can change state or reserve a call ID.
    if (this.starting) {
      this.queuedUnits += FRAME_UNITS + units
      if (this.queuedUnits > QUEUE_UNITS) {
        this.close(failure('INVALID_RESPONSE', '等待会话确认时积压的消息过多，已停止本轮。'))
        return true
      }
      this.startingSizes?.push(units)
      this.starting.push(event)
      return true
    }
    if (this.turnId && params.turnId && this.turnId !== params.turnId) {
      if (validRpcId(id) && !this.rpc.closed) this.rpc.send({ id, result: { success: false, contentItems: [] } })
      return true
    }
    if (method === 'thread/compacted' ||
        ((method === 'item/started' || method === 'item/completed') && params.item?.type === 'contextCompaction')) {
      this.compacted = true
      // DSH must decide what to compact. Do not publish a response (or
      // dispatch a tool) against a silently substituted transcript.
      if (this.active) this.close(failure('CONTEXT_WINDOW_EXCEEDED', 'Codex 发生内部压缩，已停止本轮，交由 DSH 处理原始上下文。'))
      return true
    }
    if (!this.active) return false
    if (method === 'turn/completed' && params.turn?.id !== this.turnId) return true
    if (method === 'turn/completed' || method === 'error') {
      const turn = params.turn
      const committed = this.completed === true
      this.completed = this.completed !== false && method === 'turn/completed' &&
        turn.status === 'completed' && turn.error == null
      // A tool may be queued or suspended at any yield. Revoke it now, before
      // the host can observe a tool-calls finish. Text can drain in order.
      if (!this.completed) {
        this.terminalError ??= method === 'error' ? turnFailure(params.error)
          : turn.status === 'interrupted' ? failure('ABORTED', '请求已取消') : turnFailure(turn.error)
      }
      if (this.pendingRpc.size || this.calls.size || ((committed || this.eof) && !this.completed)) {
        this.close(this.terminalError ?? failure('INVALID_RESPONSE', '工具结果回传前上游已结束本轮。'))
        return true
      }
    }
    if (method === 'item/tool/call' && this.completed !== undefined) {
      this.close(this.terminalError ?? failure('INVALID_RESPONSE', '上游已结束本轮，拒绝迟到的工具调用。'))
      return true
    }
    // A notification cannot be answered. Neither it nor an ambiguous RPC
    // request may be converted to a side-effecting DSH tool call.
    if (method === 'item/tool/call' && (
      !validRpcId(id) || !params.turnId || typeof params.callId !== 'string' || !params.callId ||
      params.callId.length > 4096 ||
      (this.pendingRpc.has(id) && this.pendingRpc.get(id) !== params.callId)
    )) {
      this.close(failure('INVALID_RESPONSE', 'Codex 工具调用的会话或请求 ID 缺失或冲突，已停止执行。'))
      return true
    }
    if (method === 'item/tool/call' && this.compacting) {
      // Keep the host's definitions for prefix reuse, never dispatch a tool
      // during DSH summarization, even if a model ignores the directive.
      this.rpc.send({ id, result: { success: false, contentItems: [] } })
      this.close(failure('INVALID_RESPONSE', '摘要期间收到工具调用，已停止压缩，未执行工具。'))
      return true
    }
    if (method === 'item/tool/call' && (!this.names.has(params.tool) || params.namespace)) {
      this.rpc.send({ id, result: { success: false, contentItems: [{ type: 'inputText', text: 'Unknown DSH tool' }] } })
      return true
    }
    if (method === 'item/tool/call') {
      if (this.pendingRpc.size >= 4096 || this.operations.size >= 65536) {
        this.close(failure('INVALID_RESPONSE', '单轮工具请求过多，已停止本轮。'))
        return true
      }
      const key = params.callId
      const { signature, serialized } = prepareOperation(this.names.get(params.tool), params.arguments)
      const existing = this.operations.get(key)
      if (existing && existing.signature !== signature) {
        this.close(failure('INVALID_REQUEST', '同一工具调用 ID 的参数发生变化，已停止执行。'))
        return true
      }
      if (existing?.result) {
        this.rpc.send({ id, result: existing.result })
        return true
      }
      this.pendingRpc.set(id, key)
      // During recovery, duplicate operations can arrive in one batch before
      // DSH has returned a result. One host call answers all matching RPC IDs.
      const pending = existing ?? this.pendingReplay?.get(signature)
      if (pending) {
        pending.ids.add(id)
        if (!existing) this.operations.set(key, pending)
        return true
      }
      // Queue only the immutable wire arguments. Never keep a second copy
      // in the per-operation ledger while waiting for the DSH result.
      event = { ...event, params: { ...params, arguments: serialized }, operation: { signature, ids: new Set([id]) } }
      this.operations.set(key, event.operation)
      this.pendingReplay?.set(signature, event.operation)
    }
    // Charge only this conversation. A paused consumer must not exhaust
    // memory or block other sessions that share the same Codex app server.
    this.queuedUnits += FRAME_UNITS + units
    if (this.queuedUnits > QUEUE_UNITS) {
      this.close(failure('INVALID_RESPONSE', '待处理的 ChatGPT 消息过多，已停止本轮。'))
      return true
    }
    this.queue.push({ event, receivedAt: Date.now(), units })
    this.wake?.()
    return true
  }

  async next(signal, deadline) {
    // A slow consumer can suspend this generator at any yield. Judge
    // buffered frames by arrival time, not by when DSH reads them.
    if (!this.queue.length && !this.closed) {
      if (this.eof) throw this.eof
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw failure('TIMEOUT', '等待 ChatGPT 有效输出超时。')
      let timer
      try {
        await cancellable(new Promise((resolve, reject) => {
          this.wake = resolve
          timer = setTimeout(() => reject(failure('TIMEOUT', '等待 ChatGPT 输出超时，请检查网络或代理设置。')), remaining)
        }), signal)
      } finally {
        clearTimeout(timer)
        this.wake = null
      }
    }
    if (this.closed) throw this.closed
    signal?.throwIfAborted()
    // A blocked consumer can have thousands of ready deltas. Release each
    // frame immediately and compact at most half a backing array at a time.
    const frame = this.queue[this.head]
    this.queuedUnits -= FRAME_UNITS + frame.units
    this.queue[this.head++] = undefined
    if (this.head === this.queue.length) this.resetQueue()
    else if (this.head >= 1024 && this.head * 2 >= this.queue.length) {
      this.queue = this.queue.slice(this.head)
      this.head = 0
    }
    if (frame.receivedAt > deadline) throw failure('TIMEOUT', '等待 ChatGPT 有效输出超时。')
    return frame
  }

  resetQueue() {
    this.queue.length = 0
    this.head = this.queuedUnits = 0
  }

  rememberResult(op, result) {
    let cost = 64
    for (const item of result.contentItems) cost += 64 + (item.text ?? item.imageUrl ?? '').length
    op.result = EXPIRED
    // Do not displace the entire retry window for one oversized image.
    if (cost > RESULT_UNITS) return
    while (this.resultUnits + cost > RESULT_UNITS) {
      const oldest = this.retainedResults.values().next().value
      this.retainedResults.delete(oldest)
      this.resultUnits -= oldest.cost
      oldest.result = EXPIRED
    }
    op.result = result
    op.cost = cost
    this.resultUnits += cost
    this.retainedResults.add(op)
  }

  clearOperations() {
    this.rpc.releaseTools?.(this)
    this.retainedResults.clear()
    this.resultUnits = 0
    this.operations.clear()
    this.pendingRpc.clear()
    this.replayed = this.pendingReplay = undefined
  }

  close(error = failure('ABORTED', '会话已结束')) {
    if (this.closed) return
    this.closed = error
    this.lifetime.abort(error)
    this.starting = this.startingSizes = null
    this.wake?.()
    this.calls.clear()
    this.clearOperations()
    this.resetQueue()
    if (!this.rpc.closed) {
      if (this.turnId) void this.rpc.request('turn/interrupt', { threadId: this.threadId, turnId: this.turnId }, 5000).catch(() => {})
      this.rpc.unsubscribe(this.threadId)
    }
  }

  async *step(messages, delta, attachments, effort, signal, { purpose, budget, firstTimeout, replayed, onUsage, onOutput, hostTokens, stamp } = {}) {
    if (this.closed || this.eof) throw this.closed || this.eof
    signal = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal
    this.completed = this.terminalError = undefined
    try {
      const compact = purpose === 'compaction'
      this.compacting = compact
      this.prefix = stamp ?? (native ? new native.GptHistory() : historyStamp(messages))
      const opening = native && !stamp && !this.calls.size && messages === delta ? this.prefix : undefined
      if (native && !stamp && !opening) this.prefix.snapshot(snapshotBody(this.prefix, messages))
      this.length = messages.length
      if (this.calls.size) {
        const replies = []
        for (const msg of delta) {
          const key = toolCallIdOf(msg)
          const result = await cancellable(toolResult(msg, attachments, signal), signal)
          if (this.closed) throw this.closed
          replies.push({ key, result })
        }
        this.occupied = checkBudget(replies.flatMap(r => r.result.contentItems), budget, this.occupied, hostTokens)
        for (const { key, result } of replies) {
          const op = this.calls.get(key)
          this.rememberResult(op, result)
          if (result.success) this.replayed?.add(op.signature)
          for (const id of op.ids) {
            this.pendingRpc.delete(id)
            this.rpc.send({ id, result })
          }
          op.ids.clear()
          this.calls.delete(key)
        }
      } else {
        const { items, input, itemsJson, estimate } = native && stamp?.plainTokens
          ? { items: [], input: [{ type: 'text', text: delta[0].content[0].text, text_elements: [] }], estimate: stamp.plainTokens }
          : await cancellable(turnInput(delta, this.names, attachments, signal, {
            opening, raw: typeof this.rpc.requestInjected === 'function', estimate: hostTokens == null,
          }), signal)
        if (this.closed) throw this.closed
        signal?.throwIfAborted()
        // Keep the recovery guard across tool handoffs within this Codex turn.
        this.replayed = replayed
        this.pendingReplay = replayed && new Map()
        this.occupied = checkBudget([...items, ...input], budget, this.occupied, hostTokens, estimate)
        if (items.length || itemsJson) {
          try {
            await cancellable(itemsJson ? this.rpc.requestInjected(this.threadId, itemsJson)
              : this.rpc.request('thread/inject_items', { threadId: this.threadId, items }), signal)
          } catch (error) {
            if (error.code === 'METHOD_NOT_FOUND' || /method not found|unknown method|unsupported method|-32601/i.test(error.message)) {
              throw failure('INVALID_REQUEST', '当前 Codex 不支持按角色恢复 DSH 历史，请更新 Codex。')
            }
            throw error
          }
          if (this.closed) throw this.closed
          signal?.throwIfAborted()
        }
        this.turnTokens = 0
        this.starting = []
        this.startingSizes = []
        this.active = true
        const start = this.rpc.request('turn/start', {
          threadId: this.threadId, input, effort,
        })
        const started = await cancellable(start, signal).catch(error => {
          if (signal?.aborted) {
            void start.then(({ turn }) => this.rpc.request('turn/interrupt', {
              threadId: this.threadId, turnId: turn.id,
            }, 5000)).catch(() => {})
          }
          throw error
        })
        const turnId = started?.turn?.id
        if (typeof turnId !== 'string' || !turnId) throw failure('INVALID_RESPONSE', 'Codex 未返回本轮会话 ID。')
        if (this.closed) {
          if (!this.rpc.closed) void this.rpc.request('turn/interrupt', { threadId: this.threadId, turnId }, 5000).catch(() => {})
          throw this.closed
        }
        this.turnId = turnId
        const early = this.starting
        const sizes = this.startingSizes
        this.starting = this.startingSizes = null
        this.queuedUnits = 0
        for (let i = 0; i < early.length; i++) {
          this.receive(early[i], sizes[i])
          if (this.closed) throw this.closed
        }
        if (this.eof && this.completed === undefined) throw this.eof
      }

      let index = 0
      let block
      let text = ''
      let usage
      const reply = new Reply(compact)
      // DSH may pause after any chunk. A cancellation, logout or internal
      // compaction during that pause must stop even a half-written tool call.
      const session = this
      function* publish(chunk) {
        yield chunk
        if (session.closed) throw session.closed
        signal?.throwIfAborted()
      }
      function* endBlock() {
        if (!block) return
        yield* publish({ type: 'block-end', index: index++, block: { type: block.type, text: block.text } })
        block = null
      }
      function* append(type, itemId, part) {
        if (!part) return
        onOutput?.()
        if (block?.type !== type || block.itemId !== itemId) {
          yield* endBlock()
          block = { type, itemId, text: '' }
          yield* publish({ type: 'block-start', index, blockType: type })
        }
        block.text += part
        if (type === 'text') text += part
        yield* publish({ type: type + '-delta', index, text: part })
      }

      const resumedAt = Date.now()
      let deadline = resumedAt + Math.min(this.timeout, firstTimeout ?? this.timeout)
      while (true) {
        const { event, receivedAt } = await this.next(signal, deadline)
        if (this.closed) throw this.closed
        signal?.throwIfAborted()
        const { method, params: p } = event
        if (p.turnId && p.turnId !== this.turnId) continue
        if (method === 'item/agentMessage/delta' || method === 'item/reasoning/summaryTextDelta') {
          const reasoning = method === 'item/reasoning/summaryTextDelta'
          if (!reply.delta(p.itemId, p.delta, reasoning)) continue
          deadline = Math.max(resumedAt, receivedAt) + this.timeout
          if (!compact) yield* append(reasoning ? 'reasoning' : 'text', p.itemId, p.delta)
        } else if (method === 'item/completed' && p.item?.type === 'agentMessage') {
          const prefix = reply.seal(p.item)
          if (prefix == null) continue
          if (prefix || p.item.text) deadline = Math.max(resumedAt, receivedAt) + this.timeout
          if (compact) continue
          yield* append('text', p.item.id, p.item.text?.slice(prefix))
          yield* endBlock()
        } else if (method === 'thread/tokenUsage/updated') {
          const stats = p.tokenUsage
          const stamp = stats?.total && fingerprint(stats.total)
          if (stats?.last && (!stamp || this.usageStamp !== stamp)) {
            this.usageStamp = stamp
            usage = usageOf(stats.last)
            if (usage.totalTokens) this.occupied = usage.totalTokens
            // Several backend completions can be reported after one DSH tool
            // handoff. Keep billed work separate from the live prompt size.
            this.turnTokens += usage.totalTokens
            onUsage?.(usage, this.turnTokens)
          }
          if (Number.isSafeInteger(stats?.modelContextWindow) && stats.modelContextWindow > 0) this.onWindow(stats.modelContextWindow)
        } else if (method === 'item/tool/call') {
          if (this.eof) throw this.eof
          yield* endBlock()
          const callId = 'call_' + randomUUID()
          const name = this.names.get(p.tool)
          const args = p.arguments
          if (this.replayed?.has(event.operation.signature)) {
            throw failure('INVALID_REQUEST', '恢复后模型请求重复执行已有结果的工具，已停止。请核对上一条工具结果。')
          }
          reply.tool(name, args)
          this.calls.set(callId, event.operation)
          onOutput?.()
          yield* publish({ type: 'block-start', index, blockType: 'tool-call' })
          yield* publish({ type: 'tool-call-delta', index, id: callId, name, argumentsDelta: args })
          yield* publish({ type: 'block-end', index: index++, block: { type: 'tool-call', id: callId, name, arguments: args } })
          // Drain concurrent calls already received. Later ones stay queued until
          // DSH has returned every result from this step.
          if (this.queue[this.head]?.event.method === 'item/tool/call') continue
          this.answer = recordAnswer(this.prefix, text, [...this.calls.keys()])
          if (usage) yield* publish({ type: 'usage', usage })
          // A later request is a separate batch. Check it against the actual
          // result of this one, allowing a retry only if that result failed.
          if (this.pendingReplay) for (const op of this.calls.values()) this.pendingReplay.delete(op.signature)
          return 'tool-calls'
        } else if (method === 'error' && !p.willRetry) {
          throw turnFailure(p.error)
        } else if (method === 'turn/completed' && p.turn?.id === this.turnId) {
          this.active = false
          this.clearOperations()
          this.turnId = null
          this.resetQueue()
          yield* endBlock()
          if (p.turn.status === 'interrupted') throw failure('ABORTED', '请求已取消')
          if (p.turn.status !== 'completed' || p.turn.error != null) throw turnFailure(p.turn.error)
          reply.assertComplete()
          if (compact) {
            yield* append('text', 'summary', validatedSummary(reply.summary))
            yield* endBlock()
          }
          if (!text.trim()) throw failure('INVALID_RESPONSE', 'ChatGPT 没有返回有效内容，请重试。')
          if (usage) yield* publish({ type: 'usage', usage })
          this.answer = recordAnswer(this.prefix, text, [])
          return 'stop'
        }
      }
    } catch (error) {
      throw this.closed || error
    } finally {
      this.completed = undefined
      this.releaseDrain?.()
      this.releaseDrain = undefined
    }
  }
}
