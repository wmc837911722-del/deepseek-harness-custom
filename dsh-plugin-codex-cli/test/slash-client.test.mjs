import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const model = {
  id: 'gpt-current', name: 'Codex current',
  reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High', description: 'Fixture effort' }] },
}
const sibling = { ...model, id: 'gpt-sibling' }
const route = 'codex-cli'
const fast = 'codex-cli-fast'
const session = { sessionId: 'fixture-session' }
const signal = new AbortController().signal

function fixture() {
  let entry
  const opened = []
  runInNewContext(source, { window: {
    __ModuleLoader__: { load(value) { entry = value } },
    open(...args) { opened.push(args) },
  } })
  const plugin = entry.factory(() => ({ createElement() {} }))
  const commands = new Map()
  const selections = []
  const notices = []
  const state = {
    current: { provider: route, model: model.id, reasoningEffort: 'low' },
    groups: [{ id: route, models: [model, sibling] }, { id: fast, models: [model] }],
    pending: null,
  }
  let alive = true
  let addressed = false
  let reply = { ok: true }
  const context = { get: () => ({ input: { for: () => ({ notify: (...args) => notices.push(args) }) } }) }
  const binding = { ctx: context, session: { getSnapshot: () => ({ removed: !alive }) } }
  const directory = {
    store: { getSnapshot: () => state },
    async load() { return state },
    async select(selection) {
      selections.push({ ...selection })
      if (reply.ok) state.current = selection
      return reply
    },
  }
  const ctx = {
    slots: { inject() {} },
    modelDirectories: { directoryFor: id => {
      assert.equal(id, session.sessionId)
      return directory
    } },
    locale: { resolveText: data => data.en },
    sessions: {
      binding: id => id === session.sessionId ? binding : undefined,
      scope: id => id === session.sessionId && alive ? context : undefined,
      subagentAddress: () => addressed ? {} : undefined,
    },
    commandUi: {
      register(contribution) {
        commands.set(contribution.name, contribution)
        return () => commands.delete(contribution.name)
      },
    },
    get(name) { return this[name] },
    inject(_names, activate) { activate(this) },
    effect(start) { return start() },
  }
  plugin.apply(ctx)
  return { commands, state, selections, opened, notices,
    setAlive: value => { alive = value },
    setAddressed: value => { addressed = value },
    setReply: value => { reply = value },
  }
}

test('registers only the three client-owned native slash actions for eligible Codex sessions', () => {
  const { commands, state, setAddressed } = fixture()
  assert.deepEqual([...commands.keys()].sort(), ['fast', 'reasoning', 'usage'])
  assert.equal(commands.get('fast').ui.kind, 'action')
  assert.equal(commands.get('reasoning').ui.kind, 'popupSelect')
  assert.equal(commands.get('usage').ui.kind, 'action')
  for (const command of commands.values()) assert.equal(command.available(session), true)
  setAddressed(true)
  for (const command of commands.values()) assert.equal(command.available(session), false)
  setAddressed(false)
  state.current = { provider: 'deepseek-account', model: 'same-id' }
  for (const command of commands.values()) assert.equal(command.available(session), false)
  state.groups.push({ id: 'deepseek-account', models: [model] })
  state.current = { provider: 'deepseek-account', model: model.id }
  assert.equal(commands.get('reasoning').available(session), true)
  assert.equal(commands.get('fast').available(session), false)
})

test('fast uses the same exact model and effort and refuses stale or unsupported selections', async () => {
  const { commands, state, selections, notices } = fixture()
  const command = commands.get('fast')
  await command.ui.run(session)
  assert.deepEqual(selections[0], { provider: fast, model: model.id, reasoningEffort: 'low' })
  await command.ui.run(session)
  assert.deepEqual(selections[1], { provider: route, model: model.id, reasoningEffort: 'low' })
  state.current = { provider: route, model: sibling.id }
  await command.ui.run(session)
  assert.equal(selections.length, 2)
  assert.equal(notices.at(-1)[0], 'error')
  state.pending = {}
  state.current = { provider: route, model: model.id }
  await command.ui.run(session)
  assert.equal(selections.length, 2)
})

test('reasoning lists the current catalogue options, supports default and refuses an old popup', async () => {
  const { commands, state, selections } = fixture()
  const command = commands.get('reasoning')
  const options = await command.ui.options(session, signal)
  const option = Array.from(options).find(row => row.label === 'High')
  assert.equal(option.detail, 'Fixture effort')
  assert.equal(Array.from(options).find(row => row.label === 'Low').active, true)
  await command.ui.onSelect(option, session)
  assert.deepEqual(selections[0], { provider: route, model: model.id, reasoningEffort: 'high' })
  const reset = Array.from(options).find(row => row.label === 'Provider default')
  await command.ui.onSelect(reset, session)
  assert.deepEqual(selections[1], { provider: route, model: model.id })
  state.current = { provider: route, model: sibling.id, reasoningEffort: 'low' }
  await assert.rejects(command.ui.onSelect(option, session), /selection.*changed/i)
  assert.equal(selections.length, 2)
  state.groups.push({ id: 'deepseek-account', models: [model] })
  state.current = { provider: 'deepseek-account', model: model.id }
  await assert.rejects(command.ui.onSelect(option, session), /selection.*changed/i)
  const deepseekOptions = await command.ui.options(session, signal)
  await command.ui.onSelect(Array.from(deepseekOptions).find(row => row.label === 'High'), session)
  assert.deepEqual(selections[2], { provider: 'deepseek-account', model: model.id, reasoningEffort: 'high' })
})

test('usage opens only the official isolated account URL and rechecks the invocation scope', async () => {
  const { commands, state, opened, setAlive } = fixture()
  const command = commands.get('usage')
  await command.ui.run(session)
  assert.deepEqual(opened, [['https://chatgpt.com/codex/settings/usage', '_blank', 'noopener,noreferrer']])
  state.current = { provider: 'deepseek-account', model: 'same-id' }
  await command.ui.run(session)
  state.current = { provider: fast, model: model.id }
  setAlive(false)
  await command.ui.run(session)
  assert.equal(opened.length, 1)
})

function modelMenuFixture() {
  let entry
  const listeners = new Map()
  const focused = []
  const clicked = []
  const rows = []
  const doc = {
    head: { append(style) { this.style = style } },
    createElement: () => ({ remove() {} }),
    addEventListener(type, callback, capture) { if (capture) listeners.set(type, callback) },
    removeEventListener(type, callback) { if (listeners.get(type) === callback) listeners.delete(type) },
    getElementById: () => pane,
  }
  const group = id => ({ id })
  const standardGroup = group(route)
  const fastGroup = group(fast)
  const nextGroup = group('deepseek-account')
  function option(group, id) {
    const state = new Set()
    const item = {
      group, id, disabled: false,
      closest: (selector) => selector.includes('data-menu-group') && group === fastGroup ? group : null,
      hasAttribute: attribute => state.has(attribute),
      setHighlighted(value) { value ? state.add('data-highlighted') : state.delete('data-highlighted') },
      querySelector: () => ({ dataset: { providerId: group.id, modelId: id } }),
      getAttribute: () => null,
      focus() {
        doc.activeElement = this
        focused.push(id)
        rows.forEach(row => row.setHighlighted(row === this))
      },
      click() { clicked.push(id) },
    }
    rows.push(item)
    return item
  }
  const standard = option(standardGroup, 'normal-one')
  const fastModel = option(fastGroup, 'fast-hidden')
  const siblingOption = option(nextGroup, 'normal-two')
  const container = {
    querySelector: selector => selector.includes('data-menu-group') ? fastGroup : null,
    querySelectorAll: () => rows,
  }
  const pane = {
    matches: selector => selector.includes('dsh-model-anchor'),
    querySelector(selector) {
      if (selector.includes('searchbox')) return search
      if (selector.includes('[role="menu"]')) return container
      return null
    },
  }
  const search = {
    getAttribute: key => key === 'aria-activedescendant' ? search.activeId : undefined,
    closest: selector => selector.startsWith('[role=') ? pane : null,
    matches: selector => selector.includes('searchbox'),
    focus() { doc.activeElement = this; focused.push('search') },
  }
  const unrelated = { closest: () => null }
  const trigger = {
    closest: selector => selector.includes('aria-controls') ? trigger : null,
    matches: () => false,
    getAttribute: () => 'model-menu',
  }
  runInNewContext(source, { document: doc, window: { __ModuleLoader__: { load(value) { entry = value } } } })
  const plugin = entry.factory(() => ({ createElement() {} }))
  const disposers = []
  plugin.apply({ slots: { inject() {} }, effect(start) { disposers.push(start()) } })
  function key(target, key, options = {}) {
    const event = {
      key, target, ...options, received: false,
      preventDefault() { this.defaultPrevented = true },
      stopPropagation() { this.received = true },
    }
    listeners.get('keydown')?.(event)
    return event
  }
  return { key, search, trigger, unrelated, standard, fastModel, siblingOption, clicked, focused, rows, doc,
    dispose: () => disposers.forEach(dispose => dispose?.()), listeners }
}

test('the native model menu hides only the Fast provider group and keyboard search never activates it', () => {
  const { key, search, unrelated, standard, fastModel, siblingOption, clicked, focused, rows, doc, listeners, dispose } = modelMenuFixture()
  assert.match(doc.head.style.textContent, /codex-cli-fast/)
  assert.equal(listeners.has('keydown'), true)
  standard.setHighlighted(true)
  const next = key(search, 'ArrowDown')
  assert.equal(next.received, true)
  assert.deepEqual(focused.slice(-2), [siblingOption.id, 'search'])
  key(search, 'Enter')
  assert.deepEqual(clicked, [siblingOption.id])
  rows.forEach(row => row.setHighlighted(row === fastModel))
  key(search, 'Tab')
  assert.deepEqual(clicked, [siblingOption.id, standard.id])
  search.activeId = siblingOption.id
  key(search, 'Enter')
  assert.deepEqual(clicked, [siblingOption.id, standard.id, siblingOption.id])
  standard.disabled = true
  siblingOption.disabled = true
  assert.equal(key(search, 'Enter').defaultPrevented, true)
  assert.equal(key(search, 'Enter', { shiftKey: true }).defaultPrevented, true)
  assert.deepEqual(clicked, [siblingOption.id, standard.id, siblingOption.id])
  assert.equal(key(search, 'Tab', { shiftKey: true }).received, false)
  assert.equal(key(search, 'Escape').received, false)
  assert.equal(key(unrelated, 'Enter').received, false)
  dispose()
  assert.equal(listeners.has('keydown'), false)
})
