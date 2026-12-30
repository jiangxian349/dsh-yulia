import crypto from 'node:crypto'

// Node 21.0–21.6 satisfy the engine range but predate the one-shot API.
// Keep the same bytes and encoding for session, history and MCP identities.
export const sha256Hex = typeof crypto.hash === 'function'
  ? value => crypto.hash('sha256', value, 'hex')
  : value => crypto.createHash('sha256').update(value).digest('hex')
