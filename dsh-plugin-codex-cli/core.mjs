import { isBoxedPrimitive, isProxy } from 'node:util/types'
import { rustCall } from './rust-core.mjs'

// Preserve the Harness error contract. Never copy a CLI diagnostic or rejected
// draft into the thrown message. Rust returns only the public failure details.
export function fromFailure(details) {
  return Object.assign(new Error(details.message), { code: details.code, failure: details })
}
export function failure(code, message) {
  return fromFailure({ code, message })
}

// Probe only ordinary fields. An accessor, proxy or custom serializer should
// still be observed once by the normal JSON request, never by a dry run.
function plain(value) {
  if (!value || typeof value !== 'object' || isProxy(value) || Array.isArray(value) || isBoxedPrimitive(value)) return false
  const proto = Object.getPrototypeOf(value)
  return (proto === Object.prototype || proto === null) && !('toJSON' in value)
}
function field(obj, key) {
  const d = Object.getOwnPropertyDescriptor(obj, key)
  // JSON serializes all array elements, but only enumerable object fields.
  if (d && (typeof key === 'number' || d.enumerable)) return d.value
}
const list = value => !isProxy(value) && Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype
  && !Object.hasOwn(value, 'constructor') && !('toJSON' in value)

// Plain text can dwarf a whole conversation's control metadata. Keep
// immutable strings local when they only pass through the projection. Rust
// confirms that a slot is eligible and returns its final coordinates. There
// is no protocol marker inside user data, and no retained cross-turn state.
function separateText(args) {
  if (!plain(args) || 'slots' in args) return
  const skills = Object.getOwnPropertyDescriptor(args, 'skills')
  if (skills?.enumerable && !('value' in skills)) return
  const source = field(args, 'messages')
  if (!list(source)) return
  const slots = [], texts = []
  let messages
  for (let i = 0; i < source.length; i++) {
    const msg = field(source, i)
    if (!plain(msg)) continue
    const role = field(msg, 'role')
    if (role !== 'tool' && role !== 'assistant' &&
        !(role === 'user' && !('source' in msg) && !field(args, 'skills'))) continue
    const blocks = field(msg, 'content')
    if (!list(blocks)) continue
    let content
    for (let j = 0; j < blocks.length; j++) {
      const block = field(blocks, j)
      if (!plain(block) || field(block, 'type') !== 'text') continue
      const d = Object.getOwnPropertyDescriptor(block, 'text')
      const text = d?.value
      if (!d?.enumerable || typeof text !== 'string' || text.length < 65536 || !text.isWellFormed()) continue
      content ??= Array.prototype.slice.call(blocks)
      content[j] = { type: 'text', text: null }
      slots.push([i, j])
      texts.push(text)
    }
    if (content) {
      messages ??= Array.prototype.slice.call(source)
      messages[i] = { ...msg, content }
    }
  }
  if (messages) return { args: { ...args, messages, slots }, texts }
}

export function codex(operation, args) {
  const detached = operation === 'project' && separateText(args)
  const response = rustCall('codex.' + operation, detached ? detached.args : args)
  if (response.fault) throw fromFailure(response.fault)
  const result = response.value
  if (detached) {
    if (result.slots?.length !== detached.texts.length) throw new Error('Incomplete text projection')
    for (let i = 0; i < result.slots.length; i++) {
      const [message, block] = result.slots[i]
      result.input.conversation[message].content[block].text = detached.texts[i]
    }
    delete result.slots
  }
  return result
}

export const policy = codex('policy', {})
