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
  const sources = new Map(), requests = [], panels = [], popups = []
  const state = {
    current: { provider: route, model: model.id, reasoningEffort: 'low' },
    groups: [{ id: route, models: [model, sibling] }, { id: fast, models: [model] }],
    pending: null,
  }
  let alive = true
  let address
  let reply = { ok: true }
  const context = { bail: () => true, get: () => ({ input: { for: () => ({ notify: (...args) => notices.push(args) }) } }) }
  const binding = { ctx: context, session: { getSnapshot: () => ({ removed: !alive, openState: 'open' }) } }
  const catalog = ['archive', 'status', 'bots', 'export'].map(name => ({ name, definitionId: `@local/dsh-plugin-codex-cli/${name}` }))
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
      subagentAddress: () => address,
      using: async (_id, _options, read) => read({ binding }),
    },
    inputTriggers: { registerSource(source) { sources.set(source.name, source); return () => sources.delete(source.name) } },
    remote: { commands: {
      async list() { return { ok: true, value: catalog } },
      async execute(...args) { requests.push(args); return { ok: true, value: {} } },
    } },
    layout: { selectPanel(panel) { panels.push(panel) } },
    commandUi: {
      popupFor: () => ({ open: (...args) => popups.push(args) }),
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
  return { commands, state, selections, opened, notices, sources, requests, catalog, panels, popups,
    setAlive: value => { alive = value },
    setAddress: value => { address = value },
    setReply: value => { reply = value },
  }
}

test('Chinese command search keeps the native catalog and execution scopes', async () => {
  const { sources, state, requests, catalog, panels, popups } = fixture()
  const source = sources.get('codex-chinese-commands')
  const envelope = { attachments: 0 }
  assert.equal((await source.candidates(session, { query: '', signal })).length, 0)
  assert.equal((await source.candidates(session, { query: '下载', signal })).length, 0)
  assert.deepEqual(Array.from(await source.candidates(session, { query: '归', signal }), row => row.name), ['归档'])
  const status = await source.matchEnter(session, '/状态', signal, envelope)
  assert.equal(status.claim.token, '/状态 ')
  assert.equal((await status.claim.submit('')).kind, 'success')
  assert.deepEqual(requests[0].slice(0, 2), [session.sessionId, '/status'])
  assert.equal((await status.claim.submit('', undefined, [{}])).kind, 'error')
  await assert.rejects(source.matchEnter(session, '/归档', signal, { attachments: 1 }), /移除附件/)
  assert.equal(await source.matchEnter(session, '/机器人', signal, envelope), 'handled')
  assert.deepEqual(panels, ['bots'])
  assert.equal(await source.matchEnter(session, '/推理', signal, envelope), 'handled')
  assert.equal(popups[0][0], 'reasoning')
  state.current = { provider: 'deepseek-account', model: model.id }
  await assert.rejects(source.matchEnter(session, '/状态', signal, envelope), /无法使用/)
  assert.equal((await status.claim.submit('')).kind, 'error')
  const archive = await source.matchEnter(session, '/归档', signal, envelope)
  catalog.find(row => row.name === 'archive').definitionId = 'foreign-command'
  await assert.rejects(source.matchEnter(session, '/归档', signal, envelope), /无法使用/)
  assert.equal((await archive.claim.submit('')).kind, 'error')
  assert.equal(requests.length, 1)
})

test('selecting a Chinese search result runs the native command once', async () => {
  const { sources, requests } = fixture()
  const aliases = sources.get('codex-chinese-commands')
  const [candidate] = await aliases.candidates(session, { query: '状', signal })
  assert.equal(aliases.onPick({ candidate, session, span: { start: 0, end: 2 } }), 'handled')
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(requests.map(args => args[1]), ['/status'])
})

test('registers only the three client-owned native slash actions for eligible Codex sessions', () => {
  const { commands, state, setAddress } = fixture()
  assert.deepEqual([...commands.keys()].sort(), ['fast', 'reasoning', 'usage'])
  assert.equal(commands.get('fast').ui.kind, 'action')
  assert.equal(commands.get('reasoning').ui.kind, 'popupSelect')
  assert.equal(commands.get('usage').ui.kind, 'action')
  for (const command of commands.values()) assert.equal(command.available(session), true)
  setAddress({})
  for (const command of commands.values()) assert.equal(command.available(session), false)
  setAddress(undefined)
  state.current = { provider: 'deepseek-account', model: 'same-id' }
  for (const command of commands.values()) assert.equal(command.available(session), false)
  state.groups.push({ id: 'deepseek-account', models: [model] })
  state.current = { provider: 'deepseek-account', model: model.id }
  assert.equal(commands.get('reasoning').available(session), true)
  assert.equal(commands.get('fast').available(session), false)
})

test('continuable children can change model settings without acquiring ordinary-session commands', async () => {
  const { commands, sources, setAddress, selections, requests, panels, popups, opened } = fixture()
  setAddress({ mode: 'continuable' })
  const aliases = sources.get('codex-chinese-commands')
  const reasoning = commands.get('reasoning')
  assert.equal(commands.get('fast').available(session), true)
  assert.equal(reasoning.available(session), true)
  assert.equal(commands.get('usage').available(session), false)
  await commands.get('usage').ui.run(session)
  for (const name of ['归档', '状态', '机器人', '使用情况和计费']) {
    await assert.rejects(aliases.matchEnter(session, '/' + name, signal, { attachments: 0 }), /无法使用/)
    assert.equal((await aliases.candidates(session, { query: name, signal })).length, 0)
  }
  assert.deepEqual([requests, panels, opened], [[], [], []])
  await commands.get('fast').ui.run(session)
  assert.equal(await aliases.matchEnter(session, '/推理', signal, { attachments: 0 }), 'handled')
  assert.equal(popups[0][0], 'reasoning')
  const high = (await reasoning.ui.options(session, signal)).find(row => row.label === 'High')
  await reasoning.ui.onSelect(high, session)
  assert.deepEqual(selections, [
    { provider: fast, model: model.id, reasoningEffort: 'low' },
    { provider: fast, model: model.id, reasoningEffort: 'high' },
  ])
  setAddress({ mode: 'one-shot' })
  for (const command of commands.values()) assert.equal(command.available(session), false)
  await commands.get('fast').ui.run(session)
  await assert.rejects(reasoning.ui.onSelect(high, session), /selection.*changed/i)
  assert.equal(selections.length, 2)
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

test('only slash rows watch text edits and translated rows are restored at teardown', () => {
  let entry
  const subscriptions = new Map()
  class MutationObserver {
    constructor(callback) { this.callback = callback }
    observe(target, options) { subscriptions.set(target, { observer: this, options }) }
    disconnect() {
      for (const [target, sub] of subscriptions) if (sub.observer === this) subscriptions.delete(target)
    }
  }
  const label = { textContent: 'goal' }
  const row = {
    matches: () => true, setAttribute() {}, removeAttribute() {},
    querySelector: selector => selector.includes('itemName') ? label : null,
  }
  const rows = []
  const doc = {
    defaultView: { MutationObserver }, head: { append() {} }, body: {},
    createElement: () => ({ remove() {} }), querySelectorAll: () => rows,
    addEventListener() {}, removeEventListener() {},
  }
  runInNewContext(source, { document: doc, window: { __ModuleLoader__: { load(value) { entry = value } } } })
  const plugin = entry.factory(() => ({ createElement() {} }))
  const disposers = []
  plugin.apply({
    slots: { inject() {} }, effect(start) { disposers.push(start()) },
    locale: { resolveText: value => value.zh },
  })
  const { observer, options } = subscriptions.get(doc.body)
  assert.ok(options.childList && !options.characterData)
  rows.push(row)
  observer.callback([{ target: { nodeType: 1, closest: () => null }, addedNodes: [row] }])
  assert.equal(label.textContent, '目标')
  assert.equal(subscriptions.get(row).options.characterData, true)
  label.textContent = 'compact'
  observer.callback([{ target: { nodeType: 3, parentElement: { closest: () => row } }, addedNodes: [] }])
  assert.equal(label.textContent, '压缩')
  disposers.forEach(dispose => dispose())
  assert.equal(subscriptions.size, 0)
  assert.equal(label.textContent, 'compact')
})
