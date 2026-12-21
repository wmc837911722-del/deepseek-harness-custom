import { rustCall } from './rust-core.mjs'

// Preserve the Harness error contract. Never copy a CLI diagnostic or rejected
// draft into the thrown message. Rust returns only the public failure details.
export function fromFailure(details) {
  return Object.assign(new Error(details.message), { code: details.code, failure: details })
}
export function failure(code, message) {
  return fromFailure({ code, message })
}
export function codex(operation, args) {
  const response = rustCall('codex.' + operation, args)
  if (response.fault) throw fromFailure(response.fault)
  return response.value
}

export const policy = codex('policy', {})
