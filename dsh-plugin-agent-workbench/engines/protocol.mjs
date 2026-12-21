import { randomUUID } from 'node:crypto'
import { rustCall } from '../rust-core.mjs'

// Only this adapter holds callbacks and queued IO frames. State is per pipe.
// Never pass the launcher environment, request callbacks or credentials to it.
export function protocol(io, agent, { cwd, model, fromCatalog, effort, fast, readOnly }) {
  const options = { agent, cwd, model, fromCatalog, effort, fast, readOnly }
  const flags = rustCall('workbench.protocol.flags', { options, session: io.session })
  let state = {}
  const queued = []
  function advance(event, data) {
    const result = rustCall('workbench.protocol.step', { options, session: io.session, state, event, data })
    state = result.state
    for (const effect of result.effects) {
      switch (effect.op) {
        case 'request':
          io.request(effect.method, effect.params, value => advance(effect.then, value), effect.long)
          break
        case 'sessionReady': io.sessionReady(effect.id); break
        case 'report': io.report(effect.kind, effect.text); break
        case 'revoked': io.revoked(effect.key); break
        case 'write': io.write(effect.frame); break
        case 'done': io.done(effect.error ? new Error(effect.error) : undefined); break
        case 'ask':
          io.ask(effect.key, effect.text, (allowed, cancelled) =>
            io.write(cancelled ? effect.cancel : allowed === true ? effect.allow : effect.deny))
          break
        case 'queue': queued.push(data); break
        case 'flush':
          for (const frame of queued.splice(0)) {
            if (!state.turn) break
            advance('receive', frame)
          }
          break
        default: throw new Error('未知助手协议操作')
      }
    }
    if (result.error) throw new Error(result.error)
    return result.effects.length > 0
  }
  return {
    flags,
    init: text => advance('init', text),
    prompt: text => advance('prompt', text),
    receive: frame => advance('receive', frame),
    cancel: () => advance('cancel', randomUUID()),
    ...(agent !== 'codex' && agent !== 'claude' && {
      models: () => structuredClone(state.catalog ?? { current: '', models: [] }),
    }),
  }
}
