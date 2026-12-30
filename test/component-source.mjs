// Component-level tests run each real provider panel in its isolated VM.
// test/client.test.mjs also loads the built client as a single DSH module.
import { registerSlots } from '../ui/slots.js'
import { createGpt } from '../ui/gpt.js'
import { createAcp } from '../ui/acp.js'

export function componentSource(provider) {
  const create = provider === 'gpt' ? createGpt : createAcp
  return `window.__ModuleLoader__.load({
    id: 'dsh-yulia',
    factory(require) {
      const { setup, Panel, Badge } = (${create})(require)
      return { apply(ctx) {
        if (ctx.effect) ctx.effect(() => setup(ctx))
        else setup(ctx)
        const settings = ${provider === 'gpt'} ?
          props => require('react').createElement(Panel, { ...props, directories: ctx.get?.('modelDirectories') }) :
          Panel
        ;(${registerSlots})(ctx, settings, Badge)
      } }
    }
  })`
}
