import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const normal = 'codex-cli'
const fast = 'codex-cli-fast'
const model = { id: 'exact-model', reasoning: { defaultEffort: 'medium', efforts: [{ id: 'medium' }, { id: 'high' }] } }
const other = { id: 'other-model', reasoning: model.reasoning }
const createElement = (type, props, ...children) => ({ type, props: props ?? {}, children })
const react = {
  createElement, useSyncExternalStore: (_, read) => read(),
  useEffect() {}, useLayoutEffect() {}, useRef: current => ({ current }),
  useState: initial => [initial, () => {}],
}
const t = (key, params) => params?.message ?? key

function fixture() {
  let entry
  runInNewContext(source, { window: { __ModuleLoader__: { load(value) { entry = value } } } })
  const plugin = entry.factory(() => react)
  const slots = new Map()
  const selections = []
  const failures = []
  let reply = { ok: true }
  const state = {
    current: { provider: normal, model: model.id, reasoningEffort: 'high' },
    groups: [{ id: normal, models: [model, other] }, { id: fast, models: [model] }],
    pending: null,
  }
  const directory = {
    store: { getSnapshot: () => state, subscribe() { return () => {} } },
    async select(selection) { selections.push({ ...selection }); return reply },
  }
  plugin.apply({
    slots: { inject(_name, register) { register() }, register(def, component) { slots.set(def.name, { def, component }) } },
    modelDirectories: { directoryFor: () => directory },
    locale: { resolveText: data => data.en },
  })
  function bolt(slot = 'conversation.input.right', props = {}) {
    const { def, component } = slots.get(slot)
    return find(component({ ...def.inject('test-session'), t, useSession: (get) => get({}), locked: false,
      reportFailure: (message) => failures.push(message), ...props }))
  }
  function find(node) {
    if (!node || typeof node !== 'object') return undefined
    if (node.props['data-dsc-fast-toggle']) return node
    if (typeof node.type === 'function') return find(node.type(node.props))
    return node.children.map(find).find(Boolean)
  }
  return { bolt, state, selections, failures, setReply: (value) => { reply = value } }
}

const popover = 'conversation.input.model.options'
function clickEvent(seat = { disabled: false }, nested = false) {
  const card = { querySelectorAll: () => seats }
  const seats = seat ? [{ ...seat, closest: () => card }] : []
  if (nested) seats.unshift({ disabled: false, closest: () => ({}) })
  const wrapper = { parentElement: {}, closest: selector => selector === '[data-composer-card]' ? card : null }
  return { stopPropagation() {}, currentTarget: { parentElement: wrapper } }
}
test('the composer bolt directly switches on and back without replacing the model or its effort', async () => {
  const { bolt, state, selections } = fixture()
  const off = bolt()
  assert.equal(off.type, 'button')
  assert.equal(off.props.type, 'button')
  assert.equal(off.props['aria-pressed'], false)
  await off.props.onClick(clickEvent())
  assert.deepEqual(selections, [{ provider: fast, model: model.id, reasoningEffort: 'high' }])
  state.current = selections[0]
  const on = bolt()
  assert.equal(on.props['aria-pressed'], true)
  await on.props.onClick(clickEvent())
  assert.deepEqual(selections[1], { provider: normal, model: model.id, reasoningEffort: 'high' })
})

test('the native composer seat can authorize switching while a right-slot session snapshot is unavailable', async () => {
  const { bolt, selections } = fixture()
  const control = bolt('conversation.input.right', { useSession: () => undefined })
  assert.equal(control.props.disabled, false)
  await control.props.onClick(clickEvent())
  assert.deepEqual(selections, [{ provider: fast, model: model.id, reasoningEffort: 'high' }])
})

test('only continuable children with an enabled native model seat can toggle Fast', async () => {
  const { bolt, selections } = fixture()
  const child = (subagent, removed = false) => bolt('conversation.input.right', {
    useSession: read => read({ subagent, removed }),
  })
  const continuable = { address: { mode: 'continuable' } }
  for (const button of [child({ address: { mode: 'one-shot' } }), child({}), child(continuable, true)]) {
    assert.equal(button.props.disabled, true)
    await button.props.onClick(clickEvent())
  }
  const button = child(continuable)
  assert.equal(button.props.disabled, false)
  await button.props.onClick(clickEvent({ disabled: true }))
  assert.deepEqual(selections, [])
  await button.props.onClick(clickEvent())
  assert.deepEqual(selections, [{ provider: fast, model: model.id, reasoningEffort: 'high' }])
})

test('the popover bolt preserves provider-default effort and exposes selection failures', async () => {
  const { bolt, state, selections, failures, setReply } = fixture()
  delete state.current.reasoningEffort
  setReply({ ok: false, error: { code: 'session/writer-held', message: 'held' } })
  const control = bolt(popover)
  await control.props.onClick(clickEvent())
  assert.deepEqual(selections, [{ provider: fast, model: model.id }])
  assert.deepEqual(failures, ['error.sessionInUse'])
  assert.equal(bolt(popover).props['aria-pressed'], false)
})

test('unsupported, locked, pending and stale controls cannot switch a different selection', async () => {
  const { bolt, state, selections } = fixture()
  const valid = bolt()
  state.current.model = other.id
  assert.equal(bolt().props.disabled, true)
  await valid.props.onClick(clickEvent())
  state.current.model = model.id
  state.current.reasoningEffort = 'withdrawn'
  assert.equal(bolt().props.disabled, true)
  state.current.reasoningEffort = 'high'
  state.pending = { provider: fast, model: model.id }
  assert.equal(bolt().props.disabled, false)
  assert.equal(bolt().props['aria-disabled'], true)
  assert.equal(bolt(popover, { locked: true }).props.disabled, false)
  assert.equal(bolt(popover, { locked: true }).props['aria-busy'], true)
  await bolt().props.onClick(clickEvent())
  state.pending = null
  assert.equal(bolt(popover, { locked: true }).props.disabled, true)
  assert.equal(bolt('conversation.input.right', { useSession: get => get({ removed: true }) }).props.disabled, true)
  await bolt().props.onClick(clickEvent({ disabled: true }))
  await bolt().props.onClick(clickEvent({ disabled: true }, true))
  await bolt().props.onClick(clickEvent(null))
  state.current.model = 'default'
  assert.equal(bolt().props.disabled, true)
  assert.deepEqual(selections, [])
})

test('a held selection does not start again and a pointer click can leave focus in the draft', async () => {
  const { bolt, selections, setReply } = fixture()
  let settle
  setReply(new Promise(resolve => { settle = resolve }))
  const control = bolt()
  const first = control.props.onClick(clickEvent())
  await control.props.onClick(clickEvent())
  assert.equal(selections.length, 1)
  settle({ ok: true })
  await first
  let prevented = false
  control.props.onMouseDown({ button: 0, preventDefault() { prevented = true } })
  assert.equal(prevented, true)
})

test('a saved Fast route can switch back if its exact Standard model is still available', async () => {
  const { bolt, state, selections } = fixture()
  state.current = { provider: fast, model: model.id }
  state.groups[1].models = []
  const control = bolt()
  assert.equal(control.props['aria-pressed'], true)
  await control.props.onClick(clickEvent())
  assert.deepEqual(selections, [{ provider: normal, model: model.id }])
})
