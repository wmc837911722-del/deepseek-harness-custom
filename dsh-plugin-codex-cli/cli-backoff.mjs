import { codex, policy } from './core.mjs'
// Codex logs the selected delay on stderr. Its WebSocket transport can do so
// before it emits any reconnect notice on the public exec JSON stream.
export const retryLogFilter = 'off,codex_core::responses_retry=warn'
export const maxTurnBackoffMs = policy.maxTurnBackoffMs
const maxLineBytes = policy.maxBackoffLine

// Avoid readline buffering unlimited arbitrary diagnostics. Drop an oversized
// line through its newline; never reinterpret its tail as a separate event.
export function watchCliBackoff(stderr, accept) {
  let pending = Buffer.alloc(0), discard = false
  const onData = chunk => {
    for (let pos = 0; pos < chunk.length;) {
      const newline = chunk.indexOf(10, pos)
      const end = newline < 0 ? chunk.length : newline
      if (pending.length + end - pos > maxLineBytes) {
        discard = true
        pending = Buffer.alloc(0)
      }
      if (!discard) pending = Buffer.concat([pending, chunk.subarray(pos, end)])
      if (newline < 0) break
      if (!discard) {
        const facts = codex('diagnostic', { op: 'facts', line: pending.toString('utf8') })
        if (facts) accept(facts)
      }
      pending = Buffer.alloc(0)
      discard = false
      pos = newline + 1
    }
  }
  stderr.on('data', onData)
  return () => stderr.off('data', onData)
}
