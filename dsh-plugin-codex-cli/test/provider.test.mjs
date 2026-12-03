import assert from 'node:assert/strict'
import { test } from 'node:test'
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { apply } from '../index.mjs'

function register(config, provider = 'codex-cli', services = {}) {
  const adapters = new Map()
  apply({ ...services, llm: { registerAdapter(routes, implementation) {
    for (const route of routes) adapters.set(route, implementation)
  } } }, config)
  return adapters.get(provider)
}

function row(model, levels, defaultLevel, extra = {}) {
  return {
    id: model, model, displayName: 'Display ' + model, description: 'A model for testing',
    hidden: false, isDefault: false, inputModalities: ['text'], defaultReasoningEffort: defaultLevel,
    supportedReasoningEfforts: levels.map(reasoningEffort => ({ reasoningEffort, description: 'About ' + reasoningEffort })),
    ...extra,
  }
}

const recommended = row('testing-6', ['medium', 'xhigh', 'ultra'], 'medium', { isDefault: true })
const second = row('new-model', ['low', 'future-level'], 'future-level')
const hidden = row('internal', [], 'low', { hidden: true })

async function fixture(t, pages, beforePage = '', beforeRaw = '', beforeTurn = '') {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-selector-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const executable = join(dir, 'codex.cjs')
  await writeFile(executable, [
    '#!' + process.execPath,
    "const assert = require('node:assert/strict')",
    'const pages = ' + JSON.stringify(pages),
    "if (process.argv[2] === 'debug') {",
    beforeRaw,
    '  const models = pages.flatMap(page => page.data.map(model => ({',
    "    slug: model.model, tool_mode: 'direct', shell_type: 'disabled', experimental_supported_tools: [],",
    '    supported_reasoning_levels: model.supportedReasoningEfforts.map(effort => ({effort: effort.reasoningEffort})),',
    '    default_reasoning_level: model.defaultReasoningEffort, service_tiers: model.serviceTiers,',
    '    context_window: model.contextWindow, max_context_window: model.maxContextWindow, input_modalities: model.rawModalities,',
    '  })))',
    '  console.log(JSON.stringify({models})); process.exit(0)',
    '}',
    "if (process.argv[2] === '--no-daemon') {",
    beforeTurn,
    "  const args = process.argv.slice(2); const selection = args.filter(arg => /^(model_reasoning_effort|service_tier)=/.test(arg))",
    "  require('node:fs').writeFileSync(args[args.indexOf('--output-last-message') + 1], JSON.stringify({text: JSON.stringify(selection), toolCalls:[]}))",
    "  console.log(JSON.stringify({type:'turn.completed'})); process.exit(0)",
    "}",
    "const lines = require('node:readline').createInterface({input:process.stdin})",
    "assert.deepEqual(process.argv.slice(2), ['app-server', '--stdio'])",
    "lines.on('line', line => {",
    '  const { id, method, params } = JSON.parse(line)',
    "  if (method === 'initialized') return",
    "  if (method === 'initialize') return console.log(JSON.stringify({id,result:{}}))",
    "  assert.equal(method, 'model/list')",
    "  assert.equal(params.modelProvider, 'openai')",
    '  assert.equal(params.includeHidden, false)',
    beforePage,
    '  console.log(JSON.stringify({id, result: pages[params.cursor ?? 0]}))',
    '})',
  ].join('\n'), { mode: 0o700 })
  return executable
}

test('the registered provider applies the configured idle window to model turns', async t => {
  const executable = await fixture(t, [{ data: [recommended] }], '', '',
    "console.log(JSON.stringify({type:'turn.started'})); setTimeout(()=>{}, 800); return")
  const adapter = register({ executable, turnIdleMs: 160 })
  const call = await adapter.prepareCall('codex-cli', recommended.model)
  await assert.rejects(Array.fromAsync(call.stream({ messages: [
    { role: 'user', content: [{ type: 'text', text: 'fixture' }] },
  ] })), error => error.failure?.code === 'CODEX_CLI_STALLED')
  for (const bad of [0, -1, 1.5, '5000', 2 ** 31]) {
    assert.throws(() => register({ executable, turnIdleMs: bad }), /turnIdleMs/)
  }
})

test('lists all visible Codex models across pages in CLI order with their own effort menus', async t => {
  const executable = await fixture(t, [
    { data: [second, hidden], nextCursor: '1' },
    { data: [recommended], nextCursor: null },
  ])
  const adapter = register({ executable, models: ['old-static-allowlist'] })
  const catalog = await adapter.listModels('codex-cli')
  assert.deepEqual(catalog.map(({ id, name }) => [id, name]), [
    ['new-model', 'Display new-model'], ['testing-6', 'Display testing-6'],
  ])
  assert.deepEqual(catalog[0].reasoning.efforts.map(e => e.id), ['low', 'future-level'])
  assert.deepEqual(catalog[1].reasoning.efforts, [
    { id: 'medium', name: 'Medium', description: 'About medium' },
    { id: 'xhigh', name: 'Extra high', description: 'About xhigh' },
    { id: 'ultra', name: 'Ultra', description: 'About ultra' },
  ])
  assert.equal(catalog[0].reasoning.defaultEffort, 'future-level')
  assert.equal(catalog[1].reasoning.defaultEffort, 'medium')
  assert.deepEqual((await adapter.prepareCall('codex-cli', second.model)).model, catalog[0])
  assert.deepEqual(await adapter.resolveModel('codex-cli', 'default'), { ...catalog[1], id: 'default' })
  await assert.rejects(adapter.resolveModel('codex-cli', 'internal'), { code: 'UNKNOWN_MODEL' })
})

test('an older CLI lookup finishing last preserves the newer cached model catalog', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-selector-concurrent-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const started = join(dir, 'started'), release = join(dir, 'release')
  // Hold the first CLI process at model/list until the second caller has a result.
  const executable = await fixture(t, [{ data: [second], nextCursor: null }], `
    const fs = require('node:fs')
    if (!fs.existsSync(${JSON.stringify(started)})) {
      fs.writeFileSync(${JSON.stringify(started)}, '')
      const timer = setInterval(() => {
        if (!fs.existsSync(${JSON.stringify(release)})) return
        clearInterval(timer)
        console.log(JSON.stringify({ id, result: { data: [${JSON.stringify(recommended)}], nextCursor: null } }))
      }, 5)
      return
    }`)
  const adapter = register({ executable })
  const older = adapter.listModels()
  try {
    for (let n = 0; ; n++) {
      try { await access(started); break } catch (e) { if (e.code !== 'ENOENT' || n >= 500) throw e }
      await delay(10)
    }
    assert.equal((await adapter.listModels())[0].id, second.model)
  } finally {
    await writeFile(release, '')
    await older
  }
  assert.equal((await older)[0].id, recommended.model)
  assert.equal((await adapter.listModels())[0].id, second.model)
})

test('handles a CLI default-only picker and rejects repeated cursors', async t => {
  let executable = await fixture(t, [{ data: [row('solo', [], 'none')], nextCursor: null }])
  const [model] = await register({ executable }).listModels()
  assert.equal(model.reasoning.defaultEffort, 'none')
  assert.deepEqual(model.reasoning.efforts.map(e => e.id), ['none'])
  executable = await fixture(t, [{ data: [], nextCursor: '0' }])
  await assert.rejects(register({ executable }).listModels(), { code: 'INVALID_CATALOG' })
})

test('model resolution honors cancellation before invoking the CLI', async () => {
  const adapter = register({ executable: '/does-not-exist' })
  await assert.rejects(adapter.prepareCall('codex-cli', 'default', AbortSignal.abort()), { name: 'AbortError' })
})

test('exact model resolution and preparation report disclosed Codex context capacity', async t => {
  const astra = row('astra', ['high'], 'high', {
    isDefault: true, serviceTiers: [{ id: 'priority' }], contextWindow: 272_000, maxContextWindow: 872_000,
  })
  const fallback = row('fallback', ['high'], 'high', { maxContextWindow: 400_000 })
  const visibleOnly = row('visible-only', ['high'], 'high')
  const executable = await fixture(t, [{ data: [astra, fallback, second, visibleOnly], nextCursor: null }],
    '', "pages[0].data = pages[0].data.filter(row => row.model !== 'visible-only')")
  const standard = register({ executable })
  const fast = register({ executable }, 'codex-cli-fast')

  for (const [route, adapter, model, contextWindow] of [
    ['codex-cli', standard, 'astra', 272_000],
    ['codex-cli-fast', fast, 'astra', 272_000],
    ['codex-cli-fast', fast, 'default', 272_000],
    ['codex-cli', standard, 'fallback', 400_000],
  ]) {
    assert.deepEqual((await adapter.resolveModel(route, model)).context, { contextWindow })
    assert.deepEqual((await adapter.prepareCall(route, model)).model.context, { contextWindow })
  }
  assert.equal((await standard.resolveModel('codex-cli', second.model)).context, undefined)
  assert.equal((await standard.resolveModel('codex-cli', visibleOnly.model)).context, undefined)
  await assert.rejects(standard.prepareCall('codex-cli', visibleOnly.model), { code: 'UNKNOWN_MODEL' })
  assert.equal((await standard.listModels()).length, 4)
})

test('raw metadata refresh is shared without tying it to an individual caller', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-raw-catalog-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const invocations = join(dir, 'invocations'), release = join(dir, 'release')
  const executable = await fixture(t, [{ data: [recommended, second], nextCursor: null }], '', `
    const fs = require('node:fs')
    fs.appendFileSync(${JSON.stringify(invocations)}, 'x')
    const gate = new Int32Array(new SharedArrayBuffer(4))
    while (!fs.existsSync(${JSON.stringify(release)})) Atomics.wait(gate, 0, 0, 10)
  `)
  const adapter = register({ executable })
  await adapter.listModels()
  const controller = new AbortController()
  const first = adapter.resolveModel('codex-cli', recommended.model, controller.signal)
  const canceled = assert.rejects(first, { name: 'AbortError' })
  let remaining
  try {
    for (let n = 0; ; n++) {
      try { await access(invocations); break } catch (e) { if (e.code !== 'ENOENT' || n >= 200) throw e }
      await delay(10)
    }
    remaining = adapter.resolveModel('codex-cli', second.model)
    controller.abort()
    await canceled
  } finally {
    await writeFile(release, '')
  }
  assert.equal((await remaining).id, second.model)
  assert.equal((await adapter.prepareCall('codex-cli', recommended.model)).model.id, recommended.model)
  assert.equal(await readFile(invocations, 'utf8'), 'x')
})

test('the fast route offers compatible Codex models and adds priority only to its own requests', async t => {
  const fastModel = row('astra', ['low', 'high'], 'low', {
    serviceTiers: [{ id: 'priority', name: 'Fast', description: 'Faster service' }],
  })
  const otherwiseFast = row('flex-only', ['high'], 'high', {
    serviceTiers: [{ id: 'flex', name: 'Flex', description: 'Different service' }],
  })
  const executable = await fixture(t, [{ data: [recommended, fastModel, otherwiseFast], nextCursor: null }])
  const standard = register({ executable })
  const fast = register({ executable }, 'codex-cli-fast')
  assert.equal(fast.providerInfo().id, 'codex-cli-fast')
  assert.deepEqual((await fast.listModels()).map(({ provider, id }) => [provider, id]), [['codex-cli-fast', 'astra']])
  assert.equal((await fast.resolveModel('codex-cli-fast', 'default')).name, fastModel.displayName)
  await assert.rejects(fast.prepareCall('codex-cli-fast', recommended.model), { code: 'UNKNOWN_MODEL' })
  assert.equal((await standard.listModels()).length, 3)

  const options = { messages: [{ role: 'user', content: [{ type: 'text', text: 'Fixture prompt' }] }], reasoningEffort: 'high' }
  for (const [route, adapter, expected] of [
    ['codex-cli', standard, ['model_reasoning_effort="high"']],
    ['codex-cli-fast', fast, ['model_reasoning_effort="high"', 'service_tier="priority"']],
  ]) {
    const prepared = await adapter.prepareCall(route, fastModel.model)
    const events = await Array.fromAsync(prepared.stream(options))
    const actual = JSON.parse(events.find(event => event.type === 'text-delta').text)
    assert.deepEqual(actual, expected)
  }
})

test('model input modalities match on both provider routes, including old catalogs and conflicting declarations', async t => {
  const cases = [
    ['vision', ['text','image'], ['text','image'], ['text','image']],
    ['text', ['text'], ['text'], ['text']],
    ['legacy-raw', undefined, ['text','image'], ['text','image']],
    ['picker-only', ['text','image'], undefined, ['text','image']],
    ['missing', undefined, undefined, ['text']],
    ['raw-text', ['text','image'], ['text'], ['text']],
    ['picker-text', ['text'], ['text','image'], ['text']],
  ]
  const data = cases.map(([id, inputModalities, rawModalities]) => row(id, [], 'none', {
    inputModalities, rawModalities, serviceTiers: [{ id:'priority' }], isDefault:id === 'vision',
  }))
  const executable = await fixture(t, [{ data, nextCursor:null }])
  for (const route of ['codex-cli', 'codex-cli-fast']) {
    const adapter = register({ executable }, route)
    const list = await adapter.listModels(route)
    for (const [id,,,expected] of cases) {
      assert.deepEqual(list.find(model => model.id === id).inputModalities, expected, route + '/list/' + id)
      assert.deepEqual((await adapter.resolveModel(route, id)).inputModalities, expected)
      assert.deepEqual((await adapter.prepareCall(route, id)).model.inputModalities, expected)
    }
    assert.deepEqual((await adapter.resolveModel(route, 'default')).inputModalities, ['text','image'])
  }
})


test('a failed local timing write leaves a completed registered provider call intact', async t => {
  const executable = await fixture(t, [{ data: [recommended] }])
  let attempts = 0, dispose
  const unit = {
    loadAll: async () => ({ global: [] }),
    async setGlobal() { attempts++; throw new Error('synthetic unavailable storage') },
    async close() {},
  }
  const service = { backend: { get: () => ({ kv: { open: async () => unit } }) } }
  const adapter = register({ executable }, 'codex-cli', {
    get(key) { if (key === 'profileContext') return { dir: '/synthetic/profile' }; if (key === 'storage') return service },
    effect(fn) { dispose = fn() },
  })
  const call = await adapter.prepareCall('codex-cli', recommended.model)
  const events = await Array.fromAsync(call.stream({
    sessionId: 'synthetic-session', messages: [{ role: 'user', content: [{ type: 'text', text: 'fixture' }] }],
  }))
  await dispose()
  assert.equal(attempts, 1)
  assert.equal(events.at(-1).type, 'finish')
})
