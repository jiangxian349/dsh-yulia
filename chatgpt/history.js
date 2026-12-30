import { createHash } from 'node:crypto'
import { types } from 'node:util'
import { failure } from './rpc.js'
import { native } from '../shared/native.js'

const hashText = text => createHash('sha256').update(text).digest('hex')

function textOf(message) {
  const blocks = Array.isArray(message?.content) ? message.content : []
  return blocks.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('')
}

/** Join multi-block system messages with paragraph breaks (matching DSH's own serializer). */
function systemTextOf(message) {
  const blocks = Array.isArray(message?.content) ? message.content : []
  if (blocks.some(b => b?.type !== 'text' || typeof b.text !== 'string')) {
    throw failure('INVALID_REQUEST', 'DSH 的系统指令只能包含文本。')
  }
  return blocks
    .filter(block => block.text.length > 0)
    .map((block) => block.text)
    .join('\n\n')
    .trim()
}

export function extractSessionSystemPrompt(optionsSystem = '', messages = []) {
  const parts = []
  const opt = String(optionsSystem ?? '').trim()
  if (opt) parts.push(opt)
  const list = Array.isArray(messages) ? messages : []
  let leadingCount = 0
  if (native) {
    while (leadingCount < list.length && list[leadingCount]?.role === 'system') leadingCount++
    if (!leadingCount) return { system: opt, leadingCount, restMessages: list.slice() }
    const leading = packHistory(list.slice(0, leadingCount), false)
    // The N-API UTF-8 conversion would replace a lone surrogate in options.
    if (opt.isWellFormed?.() !== false) {
      let system
      try { system = native.gptPrompt(opt, leading) } catch (e) { throw failure('INVALID_REQUEST', e.message) }
      if (system != null) return { system, leadingCount, restMessages: list.slice(leadingCount) }
    }
    leadingCount = 0
  }
  while (leadingCount < list.length && list[leadingCount]?.role === 'system') {
    const body = systemTextOf(list[leadingCount])
    if (body) parts.push(body)
    leadingCount += 1
  }
  return {
    system: parts.join('\n\n'),
    leadingCount,
    restMessages: list.slice(leadingCount),
  }
}

export function toolCallIdOf(message) {
  return message?.toolCallId || message?.source?.callId || ''
}

export function isCompactionCheckpointMessage(message) {
  if (message?.role !== 'user') return false
  if (message.source?.kind) return message.source.kind === 'compact-checkpoint'
  const text = textOf(message)
  return text.includes('<compacted-summary>') && text.includes('</compacted-summary>')
}

const INJECTED_USER_PREFIXES = [
  'Current runtime context.',
  'Time sampled while preparing turn',
  '<system-reminder>',
  '## Referenced sessions',
  '[model changed:',
  'This is an automatically generated checkpoint',
]

export function isInjectedUserMessage(message) {
  // DSH represents both user input and plugin-generated notices as user-role
  // messages. Only fall back to text conventions for untagged legacy history.
  if (message.source?.kind) return message.source.kind !== 'user'
  if (native) {
    const kind = native.gptUserKind(textOf(message))
    return kind === 3 ? !hasMediaContent(message) : kind !== 0
  }
  if (isCompactionCheckpointMessage(message)) return true
  const text = textOf(message).trim()
  if (text === '') {
    // An image-only or file-only message is still the user's request.
    return !hasMediaContent(message)
  }
  return INJECTED_USER_PREFIXES.some((prefix) => text.startsWith(prefix))
}

function hasMediaContent(message) {
  return (message?.content ?? []).some((block) => block?.type === 'image' || block?.type === 'file')
}

export function fingerprint(value) {
  return hashText(JSON.stringify(value))
}

// Internal signatures are process-local. Preserve the exported SHA-256
// historyStamp and fingerprint contracts for callers outside Conversation.
export function sessionSignature(value) {
  return native ? native.gptSignature(JSON.stringify(value)) : fingerprint(value)
}

// JSON must never let a host toJSON method, inherited property or accessor
// change the authority of a message. Tag such objects as opaque (3), keep
// their serialized stamp, and let the original host projector read them.
function dataFields(value) {
  if (!value || typeof value !== 'object' || types.isProxy(value)) return
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return
  const keys = Object.getOwnPropertyNames(value)
  for (let i = 0; i < keys.length; i++) {
    const field = Object.getOwnPropertyDescriptor(value, keys[i])
    if (!field.enumerable || !('value' in field) || keys[i] === 'toJSON') return
  }
  return keys
}

function frameTag(message) {
  const keys = dataFields(message)
  if (!keys || typeof message.role !== 'string' ||
      (message.toolCallId != null && typeof message.toolCallId !== 'string') ||
      (message.isError != null && typeof message.isError !== 'boolean')) return 3
  const source = message.source
  if (source != null && (!dataFields(source) ||
      (source.kind != null && typeof source.kind !== 'string') ||
      (source.callId != null && typeof source.callId !== 'string') ||
      (source.model != null && typeof source.model !== 'string') ||
      (source.provider != null && typeof source.provider !== 'string'))) return 3
  const content = message.content
  if (!Array.isArray(content) || types.isProxy(content) ||
      Object.getPrototypeOf(content) !== Array.prototype || content.toJSON) return 3
  for (let j = 0; j < content.length; j++) {
    const slot = Object.getOwnPropertyDescriptor(content, j)
    if (!slot || !('value' in slot)) return 3
    const block = slot.value
    const fields = dataFields(block)
    if (!fields || typeof block.type !== 'string' ||
        (block.text != null && typeof block.text !== 'string') ||
        (block.id != null && typeof block.id !== 'string') ||
        (block.name != null && typeof block.name !== 'string')) return 3
    if (content.length === 1 && block.type === 'text' && typeof block.text === 'string' && keys[0] === 'role' &&
        fields.length === 2 && fields[0] === 'type' && fields[1] === 'text') {
      const role = message.role === 'user' ? 1 : message.role === 'assistant' ? 2 : 0
      if (keys.length === 2 && keys[1] === 'content') return role
      if (role && keys.length === 3 && source != null) {
        if (keys[1] === 'content' && keys[2] === 'source') return 3 + role
        if (keys[1] === 'source' && keys[2] === 'content') return 5 + role
      }
    }
  }
  return 0
}

// A length-prefixed UTF-16 frame skips JSON escaping on the common plain
// transcript. A frame has a tag, the low/high halves of its code-unit count,
// then its entire body. Only use the short forms when *every* key and
// property order matches. Arbitrary metadata or a new block uses full JSON.
// Never cache object identity or skip a previously observed text field.
export function packHistory(messages, stamp = true) {
  let packed = ''
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]
    const tag = frameTag(message)
    let body
    if (tag >= 4) {
      const source = JSON.stringify(message.source)
      body = String.fromCharCode(source.length, source.length >>> 16) + source + message.content[0].text
    } else if (tag === 1 || tag === 2) body = message.content[0].text
    else if (tag === 3) {
      // Projection alone must not invoke custom serializers.
      if (!stamp) return String.fromCharCode(3, 0, 0)
      // JSON.stringify passes the original array index to a custom toJSON.
      const item = JSON.stringify({ [i]: message })
      body = item === '{}' ? 'null' : item.slice(String(i).length + 4, -1)
    } else body = JSON.stringify(message)
    packed += String.fromCharCode(tag, body.length, body.length >>> 16) + body
  }
  return packed
}

// Hold no strong message references. Each WeakMap value borrows the same
// immutable string that is already in its live key. Every exposed scalar
// and field order is checked on every call, including in-place edits.
function textRows(messages, count) {
  const rows = new WeakMap()
  for (let i = 0; i < count; i++) {
    const m = messages[i]
    rows.set(m, { index: i, tag: frameTag(m), text: m.content[0].text })
  }
  return rows
}

function rememberTextHead(prefix, messages, packed) {
  if (packed.length < 32_768) return
  let end = 0
  let count = 0
  let sourceJson
  while (end < packed.length) {
    const tag = packed.charCodeAt(end)
    if (tag === 0 || tag === 3) return
    let start = end + 3
    end += 3 + packed.charCodeAt(end + 1) + packed.charCodeAt(end + 2) * 65536
    if (tag >= 4) {
      // Reuse the exact serialization that went into the original digest.
      // A sparse entry has the same representation as an undefined source.
      sourceJson ??= new Array(messages.length).fill('null')
      const length = packed.charCodeAt(start) + packed.charCodeAt(start + 1) * 65536
      start += 2
      sourceJson[count] = packed.slice(start, start + length)
      start += length
    }
    const current = messages[count]
    if (frameTag(current) !== tag) return
    const text = current.content[0].text
    if (text.length !== end - start || !packed.startsWith(text, start)) return
    count++
  }
  const proof = new native.GptHistory()
  proof.snapshot(packed)
  const sources = sourceJson ? new native.GptHistory() : null
  if (sources) sources.snapshot('[' + sourceJson.join(',') + ']')
  prefix.snapshot('')
  prefix.textHead = { count, proof, sources, rows: textRows(messages, count) }
}

function unchangedTextHead(head, messages) {
  if (messages.length < head.count) return false
  const sources = head.sources && new Array(head.count)
  for (let i = 0; i < head.count; i++) {
    const m = messages[i]
    const old = head.rows.get(m)
    if (old?.index !== i || frameTag(m) !== old.tag || old.text !== m.content[0].text) {
      // A host may clone every message at a turn boundary. Validate all
      // code units against the retained Rust digest before rebinding keys.
      if (!head.proof.matches(packHistory(messages.slice(0, head.count)))) return false
      head.rows = textRows(messages, head.count)
      return true
    }
    if (sources) sources[i] = m.source
  }
  // Never trust source object identity. Recheck all nested and future fields.
  return !sources || head.sources.matches(JSON.stringify(sources))
}

export function snapshotBody(prefix, messages) {
  if (prefix.textHead) {
    if (!unchangedTextHead(prefix.textHead, messages)) return
    return packHistory(messages.slice(prefix.textHead.count))
  }
  return prefix.jsonMode ? JSON.stringify(messages).slice(0, -1) : packHistory(messages)
}

// Dense sequences of small records are faster to encode in a single
// V8 pass. Use the full JSON prefix in that case, still checking the typed
// suffix independently. Large plain transcripts keep the UTF-16 short form.
export function extendSnapshot(session, messages, provider) {
  const { prefix, windowConfig, length } = session
  const stamp = snapshotBody(prefix, messages)
  if (stamp === undefined) return false
  const suffix = prefix.jsonMode ? packHistory(messages.slice(length), false) : undefined
  const status = prefix.extend(stamp, provider, windowConfig?.model, suffix)
  prefix.plainTokens = typeof status === 'number' && status > 0 ? status : 0
  if (status == null || status === false || status === -1) return status == null ? undefined : false
  // Separate cutoffs keep a mixed workload from alternating encodings.
  const dense = session.calls.size && stamp.length < messages.length * 256 ||
    messages.length >= 8 && (stamp.length < messages.length * 192 || stamp.charCodeAt(0) === 0)
  const longPlain = stamp.length > messages.length * 512 && frameTag(messages[0]) === 1
  if (!prefix.textHead && (prefix.jsonMode ? longPlain : dense)) {
    prefix.jsonMode = !prefix.jsonMode
    prefix.snapshot(snapshotBody(prefix, messages))
  }
  return true
}

export function matchesHistory(prefix, messages) {
  if (!prefix) return false
  if (!native) return prefix?.digest === fingerprint(messages)
  const stamp = snapshotBody(prefix, messages)
  return stamp !== undefined && prefix.matches(stamp)
}

export function recordAnswer(prefix, text, ids) {
  if (native) prefix.recordAnswer(text, ids)
  else return fingerprint([text, ids])
}

// Validate the whole serialized prefix even when the host mutates an existing
// message in place. Reuse the work for the next checkpoint, keeping only a
// digest and the UTF-16 offset of the closing bracket between turns.
export function historyStamp(messages, previous) {
  const json = JSON.stringify(messages)
  const end = json.length - 1
  if (!previous) return { digest: hashText(json), end }
  if (json[previous.end] !== ',') return
  const hash = createHash('sha256').update(json.slice(0, previous.end))
  if (hash.copy().update(']').digest('hex') !== previous.digest) return
  return { digest: hash.update(json.slice(previous.end)).digest('hex'), end }
}

function toolAlias(name, used) {
  if (/^[A-Za-z0-9_-]{1,64}$/.test(name) && !used.has(name)) return name
  const cleaned = name.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48)
  let n = 0
  while (used.has('dsh_' + n + '_' + cleaned)) n++
  return 'dsh_' + n + '_' + cleaned
}

export function toolCatalog(tools) {
  const names = new Map()
  const aliases = native && tools.length && tools.every(t => typeof t.name === 'string')
    ? native.gptToolAliases(tools.map(t => t.name)) : undefined
  const specs = tools.map((tool, i) => {
    const name = aliases ? aliases[i] : toolAlias(tool.name, names)
    names.set(name, tool.name)
    return {
      type: 'function', name,
      description: String(tool.description || tool.name),
      inputSchema: tool.parameters || { type: 'object', properties: {} },
    }
  })
  return { specs, names }
}

export function imageTarget(image) {
  const bytes = Math.min(image.bytes || 4_000_000, 4_000_000)
  return { width: image.width || 1, height: image.height || 1, maxImageBytes: bytes, imageTargetBytes: bytes }
}

async function readImage(block, attachments, signal) {
  signal?.throwIfAborted()
  // Only a deliberate DSH offload may become a placeholder. Never let a
  // missing or unreadable picture masquerade as a successful tool result.
  if (block.offloaded === true) return null
  const unavailable = () => failure('INVALID_REQUEST', '无法读取图片附件，已停止发送。请检查附件后重试。')
  if (!attachments || !block.attachment) throw unavailable()
  const target = imageTarget(block.attachment)
  let stored
  try {
    if (attachments.readImageRequest) stored = await attachments.readImageRequest(block.attachment, target, signal)
  } catch (error) {
    signal?.throwIfAborted()
    if (error?.code === 'IMAGE_REQUEST_TOO_LARGE' || error?.code === 'IMAGE_TOO_LARGE') {
      throw failure('INVALID_REQUEST', '图片超过请求大小限制，请缩小图片后重试。')
    }
    if (error?.code !== 'ATTACHMENT_PROJECTION_UNSUPPORTED') throw unavailable()
  }
  if (!stored) {
    signal?.throwIfAborted()
    try { stored = await attachments.readImage?.(block.attachment, signal) }
    catch { signal?.throwIfAborted(); throw unavailable() }
  }
  signal?.throwIfAborted()
  const bytes = stored?.data ?? stored?.content ?? stored?.bytes
  const type = stored?.mediaType ?? stored?.ref?.mediaType ?? block.attachment.mediaType ?? 'image/png'
  if ((!ArrayBuffer.isView(bytes) && !(bytes instanceof ArrayBuffer)) || !bytes.byteLength ||
      !/^image\/(png|jpeg|webp|gif)$/i.test(type)) throw unavailable()
  if (Buffer.byteLength(bytes) > target.maxImageBytes) {
    throw failure('INVALID_REQUEST', '图片超过请求大小限制，请缩小图片后重试。')
  }
  const data = ArrayBuffer.isView(bytes)
    ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) : Buffer.from(bytes)
  const parts = [{ type: 'input_image', image_url: 'data:' + type + ';base64,' + data.toString('base64') }]
  // Match DSH's preview coordinates without copying attachment paths or
  // arbitrary metadata into the conversation.
  const space = block.attachment.coordinateSpace
  const { width, height } = stored
  if (space && [space.width, space.height, width, height].every(n => Number.isSafeInteger(n) && n > 0) &&
      (width !== space.width || height !== space.height)) {
    parts.push({ type: 'input_text', text:
      `<image_resize_notice>Coordinate space ${space.width}x${space.height}. Convert preview pixels once using ` +
      `x = imageX * ${space.width} / ${width}, y = imageY * ${space.height} / ${height}.</image_resize_notice>` })
  }
  return parts
}

async function visibleContent(message, attachments, signal) {
  const parts = []
  for (const block of message.content ?? []) {
    signal?.throwIfAborted()
    if (block.type === 'text') {
      if (block.text) parts.push({ type: 'input_text', text: block.text })
    } else if (block.type === 'image') {
      const image = await readImage(block, attachments, signal)
      if (image) parts.push(...image)
      else parts.push({ type: 'input_text', text: '[image unavailable]' })
    } else if (block.type === 'file') {
      // LlmRuntime normally projects files before adapter dispatch.
      let path
      try { path = await attachments?.fileHostPath?.(block.attachment) } catch { /* filename only */ }
      parts.push({ type: 'input_text', text: '[DSH file] ' + (path || block.attachment?.name || '(unavailable)') })
    } else {
      throw failure('INVALID_REQUEST', '无法传递 DSH 消息中的内容类型：' + block.type)
    }
  }
  return parts
}

export async function toolResult(message, attachments, signal) {
  const parts = await visibleContent(message, attachments, signal)
  const contentItems = parts.map(part => part.type === 'input_image'
    ? { type: 'inputImage', imageUrl: part.image_url }
    : { type: 'inputText', text: part.text })
  return { success: !message.isError, contentItems }
}

// TurnStart accepts user input only. Inject prior messages as typed Responses
// items, never as labels in a prompt. Do not infer authority from text, tags,
// attachment names, tool results or the source.kind of a user message.
export async function turnInput(messages, names, attachments, signal, options) {
  if (native) {
    signal?.throwIfAborted()
    const packed = packHistory(messages, Boolean(options?.opening))
    const aliases = names.size && !(messages.length === 1 && messages[0]?.role === 'user') ? JSON.stringify([...names]) : ''
    const estimate = options?.estimate === true
    let projection
    try {
      projection = options?.opening
        ? options.opening.open(packed, aliases, estimate)
        : native.gptProject(packed, aliases, estimate)
    } catch (error) {
      throw failure('INVALID_REQUEST', error.message)
    }
    if (projection) {
      if (options?.opening) rememberTextHead(options.opening, messages, packed)
      const { itemsJson, inputBlocks, media, tokens } = projection
      const raw = options?.raw && !media && itemsJson !== '[]'
      // Only the trusted Rust serializer can supply raw injection frames.
      // Anything needing an attachment goes through normal JS serialization.
      const items = raw || itemsJson === '[]' ? [] : JSON.parse(itemsJson)
      if (media) {
        for (const item of items) {
          const parts = item.content ?? item.output
          if (!Array.isArray(parts)) continue
          for (let i = 0; i < parts.length; i++) {
            const part = parts[i]
            if (part.type !== 'media') continue
            const block = messages[part.message].content[part.block]
            const resolved = await visibleContent({ content: [block] }, attachments, signal)
            parts.splice(i, 1, ...resolved)
            i += resolved.length - 1
          }
        }
      }
      const input = []
      for (const index of inputBlocks) {
        const block = messages.at(-1).content[index]
        if (block.type === 'text') {
          input.push({ type: 'text', text: block.text, text_elements: [] })
        } else {
          const parts = await visibleContent({ content: [block] }, attachments, signal)
          for (const part of parts) input.push(part.type === 'input_image' ? { type: 'image', url: part.image_url }
            : { type: 'text', text: part.text, text_elements: [] })
        }
      }
      if (options && !media) return { items, input, itemsJson: raw ? itemsJson : undefined, estimate: estimate ? tokens : undefined }
      return { items, input }
    }
    // JS strings may contain an isolated surrogate which JSON permits but
    // Rust String cannot represent. Preserve those histories byte-for-byte.
  }
  const items = []
  const input = []
  const aliases = new Map(Array.from(names, ([wire, local]) => [local, wire]))
  const usedNames = new Set(names.keys())
  const pending = new Set()
  const seen = new Set()
  for (let i = 0; i < messages.length; i++) {
    signal?.throwIfAborted()
    const msg = messages[i]
    if (msg.role === 'system' || msg.role === 'developer') {
      const text = systemTextOf(msg)
      if (text) items.push({ type: 'message', role: 'developer', content: [{ type: 'input_text', text }] })
    } else if (msg.role === 'assistant') {
      let content = []
      const flush = () => {
        if (content.length) items.push({ type: 'message', role: 'assistant', content })
        content = []
      }
      for (const block of msg.content) {
        if (block.type === 'reasoning') continue
        if (block.type === 'text') {
          if (block.text) content.push({ type: 'output_text', text: block.text })
          continue
        }
        if (block.type !== 'tool-call') throw failure('INVALID_REQUEST', '不支持的 DSH 助手消息内容：' + block.type)
        flush()
        if (!block.id || !block.name || seen.has(block.id)) {
          throw failure('INVALID_REQUEST', '历史工具调用缺少名称或 ID，或 ID 重复。')
        }
        seen.add(block.id)
        pending.add(block.id)
        // A removed plugin may still have results in the DSH transcript.
        // Retain the name without adding a callable tool to the active list.
        if (!aliases.has(block.name)) {
          const name = toolAlias(block.name, usedNames)
          aliases.set(block.name, name)
          usedNames.add(name)
        }
        items.push({ type: 'function_call', call_id: block.id, name: aliases.get(block.name),
          arguments: typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? {}) })
      }
      flush()
    } else if (msg.role === 'tool') {
      const id = toolCallIdOf(msg)
      if (!pending.delete(id)) throw failure('INVALID_REQUEST', 'DSH 历史包含重复或无法匹配的工具结果。')
      const parts = await visibleContent(msg, attachments, signal)
      // Historical function outputs have no separate success flag.
      if (msg.isError) parts.unshift({ type: 'input_text', text: '[DSH tool error]' })
      items.push({ type: 'function_call_output', call_id: id, output: parts.length ? parts : '' })
    } else if (msg.role === 'user') {
      const content = await visibleContent(msg, attachments, signal)
      if (i === messages.length - 1) {
        for (const part of content) input.push(part.type === 'input_image'
          ? { type: 'image', url: part.image_url }
          : { type: 'text', text: part.text, text_elements: [] })
      } else if (content.length) {
        items.push({ type: 'message', role: 'user', content })
      }
    } else {
      throw failure('INVALID_REQUEST', '无法传递 DSH 消息角色：' + msg.role)
    }
  }
  if (pending.size) throw failure('INVALID_REQUEST', '历史工具调用缺少结果，已停止重放。')
  if (!input.length && !items.length) throw failure('INVALID_REQUEST', '没有可发送的消息或图片。')
  return { items, input }
}

// Last tool batch only. A later real user request starts a fresh operation.
export function trailingBatch(messages) {
  const results = []
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg.role === 'tool') results.push(toolCallIdOf(msg))
    if (msg.role === 'user' && !isInjectedUserMessage(msg)) break
    if (msg.role === 'assistant') {
      const calls = msg.content.filter(b => b.type === 'tool-call')
      if (calls.length) return { calls, results }
      // A progress update after a tool result does not begin a new operation.
    }
  }
  return { calls: [], results }
}

// Rebuilding the thread can happen more than once during a multi-step task.
// Keep every matched result since the last real user message, not just the
// last batch. A new explicit instruction starts a new task.
export function completedOperations(messages) {
  const results = new Set()
  const completed = new Set()
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg.role === 'user' && !isInjectedUserMessage(msg)) break
    if (msg.role === 'tool' && !msg.isError) results.add(toolCallIdOf(msg))
    if (msg.role === 'assistant') {
      for (const block of msg.content) {
        if (block.type === 'tool-call' && block.id && results.delete(block.id)) {
          completed.add(operationKey(block.name, block.arguments))
        }
      }
    }
  }
  return completed
}

function operationInput(args) {
  let input = args
  if (typeof input === 'string') {
    try { input = JSON.parse(input) } catch { /* preserve opaque arguments */ }
  }
  return input ?? {}
}

function signatureFor(name, input, serialized) {
  if (native && typeof name === 'string' && name.isWellFormed?.() !== false) {
    const json = serialized ?? JSON.stringify(input)
    const digest = json && native.gptOperationKey(name, json)
    if (digest) return digest
  }
  return fingerprint([name, JSON.stringify(input, (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]])) : value)])
}

export function operationKey(name, args) {
  return signatureFor(name, operationInput(args))
}

// Some server versions already encode tool arguments as JSON. Parse at
// most once and sign the same normalized value that DSH will receive.
export function prepareOperation(name, args) {
  const input = operationInput(args)
  const serialized = JSON.stringify(input)
  return { serialized, signature: signatureFor(name, input, serialized) }
}
