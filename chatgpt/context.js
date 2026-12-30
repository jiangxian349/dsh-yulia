import { readFile } from 'node:fs/promises'
import { failure } from './rpc.js'
import { native } from '../shared/native.js'

const DEFAULT_WINDOW = 128_000
export const MAX_WINDOW = 10_000_000
const valid = n => Number.isSafeInteger(n) && n > 0
export const validWindow = n => valid(n) && n <= MAX_WINDOW
export const usableWindow = (n, hint) => validWindow(n) && n <= (hint?.maximum ?? MAX_WINDOW) ? n : undefined

// model/list does not always include window sizes. Use only numeric hints
// for the exact slugs in this child process's current catalog. The cache
// can also contain account metadata and model instructions. Never expose it.
export async function modelWindows(file, catalog) {
  const hints = new Map()
  if (!file) return hints
  try {
    const bytes = await readFile(file)
    const rows = native?.gptModelWindows(bytes)
    if (rows) {
      for (const { slug, effective, maximum, percent } of rows) {
        if (catalog.has(slug)) hints.set(slug, { effective, maximum, percent })
      }
      return hints
    }
    const cache = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''))
    if (!Array.isArray(cache?.models)) return hints
    for (const m of cache.models) {
      if (!catalog.has(m?.slug) || !validWindow(m.context_window)) continue
      const value = m.effective_context_window_percent
      const percent = valid(value) && value <= 100 ? value : 100
      const effective = Math.floor(m.context_window * percent / 100)
      const maximum = validWindow(m.max_context_window) && m.max_context_window >= m.context_window
        ? Math.floor(m.max_context_window * percent / 100) : undefined
      if (effective) hints.set(m.slug, { effective, maximum, percent })
    }
  } catch { /* The cache is optional and may be getting replaced by Codex. */ }
  return hints
}

const number = n => typeof n === 'number' ? n : 0

export function contextLimits(config, reported, maxTokens, hint) {
  if (native) {
    return native.gptContextLimits(config.contextWindowMode === 'manual', number(config.contextWindow),
      number(reported), number(maxTokens), number(hint?.effective), number(hint?.maximum), number(hint?.percent))
  }
  const manual = config.contextWindowMode === 'manual' && validWindow(config.contextWindow)
  const requested = manual ? Math.min(config.contextWindow, hint?.maximum ?? MAX_WINDOW) : undefined
  // A manual value is the usable DSH window. Codex applies its own model
  // percentage to the raw thread setting. Account for it exactly once.
  const override = manual ? Math.ceil(requested * 100 / (hint?.percent ?? 100)) : undefined
  // A previous thread can predate a reduction in the model's capacity.
  // An impossible reading must not expand either the UI or the input budget.
  const measured = usableWindow(reported, hint)
  const physical = manual ? Math.min(requested, measured ?? requested)
    : measured ?? hint?.effective ?? DEFAULT_WINDOW
  // Preserve the old ceiling-only setting for existing installations.
  const ceiling = valid(config.contextWindow) ? config.contextWindow : Infinity
  const advertised = Math.min(physical, ceiling)
  // DSH owns pressure, retention and compaction. Never discount its window a
  // second time or reserve an invented completion budget.
  const input = Math.max(0, advertised - (valid(maxTokens) ? maxTokens : 0))
  return { advertised, input, ...(manual ? { override } : {}) }
}

// Expose only the numeric fields needed to flag presets that cannot satisfy
// the host's active basic-compaction policy. Do not edit that policy.
export function compactionHint(config, provider, model) {
  if (!config || config.auto === false) return
  const policy = config.modelPolicies?.find?.(p => p.provider === provider && p.model === model)
  const headroom = policy?.headroomTokens ?? config.headroomTokens
  const ratio = policy?.thresholdRatio ?? config.thresholdRatio
  const retain = policy?.retainTokens ?? (policy?.retainRatio == null ? config.retainTokens : undefined)
  const fraction = policy?.retainRatio ?? config.retainRatio
  if (!Number.isSafeInteger(headroom) || headroom < 0 || !(ratio > 0 && ratio <= 1)) return
  const hint = { headroom, ratio }
  // DSH 0.4 fits a same-model summary into the remaining room, keeping
  // one quarter of the room (at most 32768 tokens) as an estimate margin.
  const minimum = policy?.minSummaryTokens ?? config.minSummaryTokens
  if (!(policy?.summarizationProvider ?? config.summarizationProvider) &&
      Number.isSafeInteger(minimum) && minimum > 0) {
    const room = minimum + Math.min(32768, Math.ceil(minimum / 3))
    if (room > headroom) hint.summaryRoom = room
  }
  // DSH 0.4 defaults to a checkpoint without a retained tail. Older
  // hosts omit this switch and always retain the configured tail.
  if ((policy?.retainTail ?? config.retainTail) === false) return { ...hint, retain: 0 }
  if (Number.isSafeInteger(retain) && retain >= 0) return { ...hint, retain }
  if (Number.isFinite(fraction) && fraction >= 0 && fraction < ratio) return { ...hint, fraction }
}

// Approximation only. Count CJK separately from ASCII and never cut bytes out
// of the transcript to make it fit. The service enforces its own hard limit.
export function estimateText(value) {
  if (native && typeof value === 'string') return native.gptEstimateText(value)
  let units = 0
  for (let i = 0; i < value.length; i++) units += value.charCodeAt(i) < 128 ? 1 : 4
  return Math.ceil(units / 3.5)
}

// Use the installed DSH meter on its own message representation. The host
// prices tool declarations as a single serialized header. The fallback is
// only for direct adapter use without a DSH token meter.
export function hostEstimate(meter, system, messages, tools) {
  if (typeof meter?.estimateMessage !== 'function') return
  let total = tools.length ? Math.ceil(JSON.stringify(tools).length / 4) + 4 : 0
  if (system) total += meter.estimateMessage({ role: 'system', content: [{ type: 'text', text: system }] })
  for (const msg of messages) total += meter.estimateMessage(msg)
  return Number.isSafeInteger(total) && total >= 0 ? total : undefined
}

function estimateItem(item) {
  if (item.type === 'image' || item.type === 'inputImage' || item.type === 'input_image') return 1536
  if (item.type === 'function_call') return estimateText(item.name) + estimateText(item.arguments)
  const parts = item.content ?? item.output
  if (Array.isArray(parts)) return parts.reduce((sum, part) => sum + 4 + estimateItem(part), 0)
  return estimateText(item.text ?? parts ?? '')
}

export function checkBudget(items, budget, used = 0, hostTokens, estimate) {
  const tokens = hostTokens ?? (estimate == null ? items.reduce((sum, item) => sum + 4 + estimateItem(item), used)
    : used + estimate)
  if (tokens > budget) {
    throw failure('CONTEXT_WINDOW_EXCEEDED',
      '预计输入约 ' + tokens + ' tokens，超过可用预算 ' + budget + '。已停止请求，未截断原文。请在 DSH 中压缩历史或选择更大窗口的模型。')
  }
  return tokens
}

// DSH persists this envelope on each assistant message. It is a hint only,
// never a thread handle or an instruction. A fresh server report wins.
export function historyWindow(messages, provider, model, override) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const { role, source } = messages[i]
    if (role !== 'assistant' || source?.provider !== provider || source.model !== model) continue
    const response = source.replayState?.response
    if (response?.codexWindowOverride !== override) continue
    if (validWindow(response?.codexWindow)) return response.codexWindow
  }
}
