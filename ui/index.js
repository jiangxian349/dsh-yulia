import { createGpt } from './gpt.js'
import { createAcp } from './acp.js'
import { registerSlots } from './slots.js'
import { createStore } from './store.js'

const labels = { gpt: 'ChatGPT', acp: 'Antigravity' }
const keys = Object.keys(labels)
const tabKey = 'dsh-yulia.tab'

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
        const store = createStore()
        const parts = { gpt: createGpt(require), acp: createAcp(require) }
        const directories = ctx.get?.('modelDirectories')
        const useStatus = () => React.useSyncExternalStore(store.subscribe, store.get, store.get)
        ctx.effect(styles)
        for (const part of Object.values(parts)) part.setup(ctx)
        ctx.effect(() => store.start())

        function Panel(props) {
          const state = useStatus()
          const [selection, select] = React.useState(initialTab)
          const id = React.useId()
          const key = selection || (state.providers?.acp.enabled && !state.providers.gpt.enabled ? 'acp' : 'gpt')
          const current = state.providers?.[key]
          const changing = state.pending === key || current?.changing
          const busy = !!state.pending || !!current?.changing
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
          const feedback = localError || current?.error
          const retry = !state.readOnly && current?.enabled && !current.active && !!current.error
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
                disabled: !current || busy || state.readOnly, onClick: () => store.change(key, !current.enabled),
              }, changing ? '切换中…' : !current ? '读取中…' : current.enabled ? '已启用' : '已停用',
              h('i', { 'aria-hidden': true }))),
            h('div', { id: id + '-panel', role: 'tabpanel', 'aria-labelledby': id + '-' + key },
              feedback && h('div', { className: 'yulia-notice', role: 'alert' }, feedback,
                h('button', { type: 'button', disabled: busy, onClick: retry ?
                  () => store.change(key, true) : store.refresh }, retry ? '重试加载' : '刷新状态')),
              ready ? h(parts[key].Panel, { ...props, key, directories }) :
                !feedback && h('div', { className: 'yulia-notice', role: 'status' },
                  current && !current.enabled && !changing
                    ? labels[key] + ' 已停用。配置和模型偏好已保留，可随时重新启用。'
                    : '正在读取订阅状态…',
                  !busy && current?.enabled && h('button', { type: 'button', onClick: store.refresh }, '刷新状态'))))
        }

        function Badge({ directory }) {
          const { providers } = useStatus()
          const subscribe = React.useCallback(fn => directory.subscribe(fn), [directory])
          const read = () => directory.getSnapshot()?.current?.provider || ''
          const provider = React.useSyncExternalStore(subscribe, read, read)
          const key = keys.find(k => providers?.[k].active && providers[k].names?.includes(provider))
          return key ? h(parts[key].Badge, { directory, key }) : null
        }
        registerSlots(ctx, Panel, Badge)
      },
    }
  },
})
