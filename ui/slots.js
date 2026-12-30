// The desktop loads one settings section and one model-aware composer badge.
export function registerSlots(ctx, Panel, Badge) {
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section', id: 'dsh-yulia-settings', order: 17, label: () => 'Yulia 订阅',
  }, Panel))

  const install = scope => {
    const directories = scope.get?.('modelDirectories') ?? ctx.get?.('modelDirectories')
    if (!directories?.directoryFor) return
    scope.slots.inject('conversation.input.right', () => scope.slots.register({
      name: 'conversation.input.right', id: 'dsh-yulia-quota', order: 17,
      inject: sessionId => ({ directory: directories.directoryFor(sessionId).store }),
    }, Badge))
  }
  const remote = ['remote:session', 'remote.session'].find(key => {
    try { return ctx.get?.(key) !== undefined } catch { return false }
  })
  if (remote && ctx.inject) ctx.inject([remote], install)
  else install(ctx)
}
