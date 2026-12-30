import { createGpt } from './gpt.js'
import { createAcp } from './acp.js'
import { registerSlots } from './slots.js'
import { createStore } from './store.js'

const labels = { gpt: 'ChatGPT', acp: 'Antigravity' }
const keys = Object.keys(labels)
const tabKey = 'dsh-yulia.tab'
const noSubscription = () => () => {}
const idle = () => false

function initialTab() {
  try {
    const key = window.localStorage.getItem(tabKey)
    if (keys.includes(key)) return key
  } catch { /* storage is optional */ }
  return ''
}

function styles() {
  const style = document.createElement('style')
  style.textContent = `
    .yulia-bar,.yulia-tabs,.yulia-toggle,.yulia-notice {display:flex;align-items:center;gap:8px}
    .yulia-bar {justify-content:space-between;flex-wrap:wrap;margin:0 0 16px}
    .yulia-tabs {background:color-mix(in srgb,currentColor 7%,transparent);border-radius:9px;gap:2px;padding:3px}
    .yulia-bar button,.yulia-notice button {background:none;border:0;color:inherit;font:inherit;font-size:12px;font-weight:550;border-radius:6px;padding:5px 10px;cursor:pointer}
    .yulia-bar button:focus-visible,.yulia-notice button:focus-visible {outline:2px solid #5999df;outline-offset:2px}
    .yulia-tabs button[aria-selected=false] {opacity:.72}
    .yulia-tabs button[aria-selected=true] {background:color-mix(in srgb,currentColor 13%,transparent);box-shadow:0 1px 3px #0001}
    .yulia-bar button:enabled:hover,.yulia-notice button:hover {opacity:1;background:color-mix(in srgb,currentColor 11%,transparent)}
    .yulia-toggle:disabled {opacity:.56;cursor:default}
    .yulia-toggle i {display:block;width:28px;height:16px;background:color-mix(in srgb,currentColor 25%,transparent);border-radius:9px;padding:2px;box-sizing:border-box}
    .yulia-toggle i:after {content:"";display:block;width:12px;height:12px;background:white;box-shadow:0 1px 2px #0002;border-radius:50%}
    .yulia-toggle[aria-checked=true] i {background:#278651}
    .yulia-toggle[aria-checked=true] i:after {transform:translateX(12px)}
    .yulia-notice {border:1px solid color-mix(in srgb,currentColor 14%,transparent);border-radius:9px;padding:12px;justify-content:space-between;margin:0 0 14px;font-size:12px;line-height:1.6}
    .yulia-notice button {flex-shrink:0;border:1px solid color-mix(in srgb,currentColor 18%,transparent)}
    @media (prefers-reduced-motion:no-preference) {.yulia-toggle i:after {transition:transform .13s ease}}
  `
  document.head.appendChild(style)
  return () => style.remove()
}

window.__ModuleLoader__.load({
  id: 'dsh-yulia',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    return {
      inject: ['slots', 'modelDirectories'],
      apply(ctx) {
        const store = createStore((key, firstLoad, instance) => {
          const client = key === 'gpt' ? createGpt(require) : createAcp(require, { restoreCache: firstLoad, instance })
          return { ...client, dispose: client.setup(ctx) }
        })
        const directories = ctx.get?.('modelDirectories')
        const useStatus = () => React.useSyncExternalStore(store.subscribe, store.get, store.get)
        ctx.effect(styles)
        ctx.effect(() => store.start())

        function Panel(props) {
          const state = useStatus()
          const [selection, select] = React.useState(initialTab)
          const id = React.useId()
          const key = selection || (state.providers?.acp.enabled && !state.providers.gpt.enabled ? 'acp' : 'gpt')
          const current = state.providers?.[key]
          const client = state.clients[key]
          const saving = React.useSyncExternalStore(client?.subscribeModels ?? noSubscription, client?.saving ?? idle, idle)
          const changing = state.pending === key || current?.changing
          const busy = !!state.pending || !!current?.changing || saving
          // Only the first snapshot supplies a default. A switch must never
          // retarget the same button to the other provider.
          React.useEffect(() => {
            if (!selection && current) select(key)
          }, [selection, key, current])
          React.useEffect(() => {
            if (!state.delayed) return
            // Stop background polling after the short startup window.
            // A visible panel can still catch a very late activation.
            const timer = window.setInterval(() => {
              if (document.visibilityState !== 'hidden') store.poll()
            }, 15000)
            return () => window.clearInterval(timer)
          }, [state.delayed])
          const choose = next => {
            select(next)
            try { window.localStorage.setItem(tabKey, next) } catch {}
          }
          const keydown = e => {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return
            e.preventDefault()
            const next = e.key === 'Home' ? 0 : e.key === 'End' ? 1 : 1 - keys.indexOf(key)
            choose(keys[next])
            e.currentTarget.parentElement.children[next].focus()
          }
          const localError = !state.errorProvider || state.errorProvider === key ? state.error : ''
          const waiting = current?.waiting
          const feedback = localError || current?.error || (waiting ? '等待 DSH 服务就绪，请稍后重试。'
            : current?.changing && state.delayed ? '切换时间较长，正在等待 DSH 确认。' : '')
          const retry = !state.readOnly && current?.enabled && !current.active && !changing && !!(current.error || waiting)
          const ready = current?.active && !current.changing
          return h('div', null,
            h('div', { className: 'yulia-bar' },
              h('div', { role: 'tablist', className: 'yulia-tabs', 'aria-label': '订阅服务' },
                ...keys.map(k => h('button', {
                  key: k, type: 'button', id: id + '-' + k, role: 'tab', 'aria-selected': k === key,
                  tabIndex: k === key ? 0 : -1, 'aria-controls': id + '-panel',
                  onClick: () => choose(k), onKeyDown: keydown,
                }, labels[k]))),
              h('button', {
                className: 'yulia-toggle', type: 'button', role: 'switch',
                'aria-label': '启用 ' + labels[key], 'aria-checked': !!current?.enabled,
                disabled: !current || busy || state.readOnly,
                title: saving ? '正在保存模型选择，保存完成后可停用。' : undefined,
                onClick: () => {
                  choose(key)
                  store.change(key, !current.enabled)
                },
              }, saving ? '保存中…' : changing ? '切换中…' : !current ? '读取中…' : current.enabled ? '已启用' : '已停用',
              h('i', { 'aria-hidden': true }))),
            h('div', { id: id + '-panel', role: 'tabpanel', 'aria-labelledby': id + '-' + key },
              state.interrupted[key] && h('div', { className: 'yulia-notice', role: 'alert' },
                '服务切换时模型选择还未保存完，请核对模型列表。',
                h('button', { type: 'button', onClick: () => store.acknowledge(key) }, '知道了')),
              feedback && h('div', { className: 'yulia-notice', role: waiting ? 'status' : 'alert' }, feedback,
                h('button', { type: 'button', disabled: !!state.pending, onClick: retry ?
                  () => store.change(key, true) : store.refresh }, retry ? '重试加载' : '刷新状态')),
              ready ? h('div', { inert: state.pending === key }, h(client.Panel, { ...props, key, directories })) :
                !feedback && h('div', { className: 'yulia-notice', role: 'status' },
                  current && !current.enabled && !changing
                    ? labels[key] + ' 已停用。配置和模型偏好已保留，可随时重新启用。'
                    : '正在读取订阅状态…',
                  !busy && current?.enabled && h('button', { type: 'button', onClick: store.refresh }, '刷新状态'))))
        }

        function Badge({ directory }) {
          const { providers, clients } = useStatus()
          const subscribe = React.useCallback(fn => directory.subscribe(fn), [directory])
          const read = () => directory.getSnapshot()?.current?.provider || ''
          const provider = React.useSyncExternalStore(subscribe, read, read)
          const key = keys.find(k => providers?.[k].active && providers[k].names?.includes(provider))
          return key ? h(clients[key].Badge, { directory, key, confirmed: provider }) : null
        }
        registerSlots(ctx, Panel, Badge)
      },
    }
  },
})
