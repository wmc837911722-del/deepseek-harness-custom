// Codex logs the selected delay on stderr. Its WebSocket transport can do so
// before it emits any reconnect notice on the public exec JSON stream.
export const retryLogFilter = 'off,codex_core::responses_retry=warn'
export const maxTurnBackoffMs = 10 * 60_000
const maxLineBytes = 4096

const prefix = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z +WARN +codex_core::responses_retry: stream disconnected - retrying sampling request \((\d{1,2})\/(\d{1,2}) in (\d{1,10}(?:\.\d{1,9})?)(s|ms|µs|ns)\)\.\.\. turn_id=([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}) retries=(\d+) max_retries=(\d+) sampling_error=/
const transient = /^(?:exceeded retry limit, last status: |unexpected status )(429|503)(?: Too Many Requests| Service Unavailable)?(?:$|:|,)/
const units = { s: 1000, ms: 1, 'µs': 0.001, ns: 0.000001 }

function retryFacts(line) {
  const match = prefix.exec(line)
  if (!match) return
  const [, attempt, limit, wait, unit, turn, retries, maxRetries] = match
  if (attempt !== retries || limit !== maxRetries || Number(attempt) < 1 || Number(attempt) > Number(limit)) return
  const error = line.slice(match[0].length)
  const status = transient.exec(error)
  if (!status || /quota|billing|balance|funds/i.test(error)) return
  return { attempt: Number(attempt), turn, status: Number(status[1]), waitMs: Math.ceil(Number(wait) * units[unit]) }
}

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
        const facts = retryFacts(pending.toString('utf8').trimEnd())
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
