import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { streamCodex } from '../transport.mjs'

const modelEntry = { slug: 'fixture', tool_mode: 'direct', shell_type: 'disabled', experimental_supported_tools: [] }
const messages = [{ role: 'user', content: [{ type: 'text', text: 'synthetic test request' }] }]
const bot = { botSkillNames: new Set(['fixture-skill']) }
const firstUsage = { type: 'usage', usage: { inputTokens: 15, outputTokens: 7, totalTokens: 27, cacheReadTokens: 5, reasoningTokens: 3 } }
const call = (name, args = {}) => ({ name, arguments: JSON.stringify(args) })
const reply = (text, ...toolCalls) => ({ text, toolCalls })

function definition(name) {
  return {
    name, description: 'Only operate on the requested synthetic record using ' + name + '.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['record'],
      properties: { record: {
        type: 'string', enum: ['fixture'], description: 'Synthetic field contract. '.repeat(50),
      } },
    },
  }
}

function catalog(scope = 'alpha') {
  const cold = Array.from({ length: 48 }, (_, index) => scope + '_operation_' + index)
  return ['read', 'skill', 'bot_send_message', 'bot_reply', 'bash', 'grep', 'glob', 'edit', 'write', ...cold].map(definition)
}

// Each fake exec captures its real stdin before returning a scripted Codex JSONL completion.
async function fixture(t, replies, { fileOnly = false, expectedImage } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-tool-directory-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const captured = join(dir, 'requests.jsonl')
  const executable = join(dir, 'fixture.cjs')
  await writeFile(captured, '')
  await writeFile(executable, [
    '#!' + process.execPath,
    "const { appendFileSync, readFileSync, writeFileSync } = require('node:fs')",
    'const log = ' + JSON.stringify(captured),
    'const replies = ' + JSON.stringify(replies),
    "const index = readFileSync(log, 'utf8').split(String.fromCharCode(10)).filter(Boolean).length",
    "appendFileSync(log, readFileSync(0, 'utf8') + String.fromCharCode(10))",
    ...(expectedImage ? [
      "const images = process.argv.flatMap((arg, i, args) => arg === '--image' ? [args[i + 1]] : [])",
      "if (images.length !== 1 || readFileSync(images[0], 'base64') !== " + JSON.stringify(expectedImage) +
        ") throw Error('Expected the same attachment on each sample')",
    ] : []),
    "console.log(JSON.stringify({ type: 'turn.started' }))",
    'if (index >= replies.length) throw Error("Unexpected extra model attempt")',
    'if (replies[index] === null) setInterval(() => {}, 1000)',
    'else {',
    fileOnly
      ? "  if (replies[index] !== false) writeFileSync(process.argv[process.argv.indexOf('--output-last-message') + 1], JSON.stringify(replies[index]))"
      : "  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(replies[index]) } }))",
    "  console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 20, cached_input_tokens: 5, output_tokens: 7, reasoning_output_tokens: 3 } }))",
    '}',
  ].join('\n'), { mode: 0o700 })
  return {
    requests: async () => (await readFile(captured, 'utf8')).split('\n').filter(Boolean).map(s => JSON.parse(s)),
    events: (tools, options = {}, config = bot) => streamCodex(
      { model: 'fixture', messages, tools, ...options }, { modelEntry, executable, ...config },
    ),
  }
}

function names(tools = []) {
  return tools.map(t => t.name).sort()
}

function blocks(events) {
  return events.filter(event => event.type === 'block-end').map(event => event.block)
}

test('large Bot catalogs list all permitted names and short descriptions, with complete hot, recent and dynamic schemas', async t => {
  const tools = [...catalog(), definition('mcp__fixture__active_tool')]
  const prior = 'alpha_operation_10'
  const history = [
    ...messages,
    { role: 'assistant', content: [{ type: 'tool-call', id: 'history-1', ...call(prior, { record: 'fixture' }) }] },
    { role: 'tool', toolCallId: 'history-1', content: [{ type: 'text', text: 'synthetic result' }] },
  ]
  const cli = await fixture(t, [reply('', call('read', { record: 'fixture' }))])
  const events = await Array.fromAsync(cli.events(tools, { messages: history }))
  const [input, ...extra] = await cli.requests()
  assert.equal(extra.length, 0)
  assert.ok(input.toolDirectory?.length > 0, 'cold tools should be discoverable')
  assert.deepEqual(names([...input.tools, ...input.toolDirectory]), names(tools))
  for (const name of ['read', 'skill', 'bot_send_message', 'bot_reply', 'bash', 'grep', 'glob', 'edit', 'write', prior, 'mcp__fixture__active_tool']) {
    assert.deepEqual(input.tools.find(t => t.name === name), tools.find(t => t.name === name))
  }
  for (const entry of input.toolDirectory) {
    assert.deepEqual(entry, { name: entry.name, description: tools.find(t => t.name === entry.name).description })
  }
  assert.equal(blocks(events)[0].name, 'read')
})

test('a cold request with a hot sibling is replayed once with full original contracts and only confirmed effects', async t => {
  const tools = catalog(), cold = 'alpha_operation_47'
  const coldTool = tools.find(tool => tool.name === cold)
  coldTool.description += ' Check the complete request.'.repeat(14) + ' Reject every record outside this scope.'
  const cli = await fixture(t, [
    reply('discarded first-pass text', call('read', { record: 'draft' }), call(cold)),
    reply('confirmed', call(cold, { record: 'fixture' })),
  ])
  const events = await Array.fromAsync(cli.events(tools))
  const [first, second, ...extra] = await cli.requests()
  assert.equal(extra.length, 0)
  assert.ok(first.toolDirectory?.some(tool => tool.name === cold))
  assert.deepEqual(second.tools, tools)
  assert.equal(second.tools.find(tool => tool.name === cold).description, coldTool.description)
  assert.deepEqual(second.conversation, first.conversation)
  assert.deepEqual(blocks(events).map(b => b.type === 'text' ? b.text : [b.name, JSON.parse(b.arguments)]),
    ['confirmed', [cold, { record: 'fixture' }]])
  assert.deepEqual(events.filter(e => e.type === 'usage').map(e => e.usage),
    [firstUsage.usage, { inputTokens: 30, outputTokens: 14, totalTokens: 54, cacheReadTokens: 10, reasoningTokens: 6 }])
  assert.equal(events.at(-1).reason.kind, 'tool-calls')
})

test('unscoped requests and small Bot catalogs keep the full single-pass protocol', async t => {
  for (const [tools, scope] of [[catalog(), {}], [[definition('alpha_operation_0')], bot]]) {
    const cli = await fixture(t, [reply('complete')])
    await Array.fromAsync(cli.events(tools, {}, scope))
    const [input, ...extra] = await cli.requests()
    assert.equal(extra.length, 0)
    assert.deepEqual(input.tools, tools)
    assert.deepEqual(input.toolDirectory ?? [], [])
  }
})

test('repair after directory expansion retains full contracts, native media and cumulative usage', async t => {
  const tools = catalog()
  const cold = 'alpha_operation_47'
  const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jW+kAAAAASUVORK5CYII='
  const cli = await fixture(t, [
    reply('unconfirmed discovery', call(cold)),
    reply('unconfirmed execution', call('write', { record: 'discarded' }), { name: cold, arguments: 'malformed-private-value' }),
    reply('confirmed', call(cold, { record: 'fixture' })),
  ], { expectedImage: pixel })
  const history = [{ role: 'user', content: [
    ...messages[0].content, { type: 'image', attachment: { attachmentId: 'fixture-image' } },
  ] }]
  let reads = 0
  const events = await Array.fromAsync(cli.events(tools, { messages: history }, {
    ...bot,
    inputModalities: ['text', 'image'],
    readImage: async ref => {
      assert.equal(ref.attachmentId, 'fixture-image')
      reads++
      return { data: Buffer.from(pixel, 'base64'), mediaType: 'image/png' }
    },
  }))
  const inputs = await cli.requests()
  assert.equal(inputs.length, 3)
  const [directory, expanded, repair] = inputs
  assert.ok(directory.toolDirectory.some(tool => tool.name === cold))
  assert.deepEqual(expanded.tools, tools)
  assert.deepEqual(repair.tools, tools)
  assert.deepEqual(expanded.lookedUpTools, [cold])
  assert.deepEqual(repair.lookedUpTools, [cold])
  assert.deepEqual(repair.conversation, expanded.conversation)
  assert.ok(repair.toolCallCorrection)
  assert.equal(JSON.stringify(repair).includes('malformed-private-value'), false)
  for (const sample of inputs) assert.equal(sample.conversation[0].content[1].imageIndex, 1)
  assert.equal(reads, 1)
  assert.deepEqual(blocks(events).map(b => b.type === 'text' ? b.text : [b.name, JSON.parse(b.arguments)]),
    ['confirmed', [cold, { record: 'fixture' }]])
  assert.deepEqual(events.filter(e => e.type === 'usage').at(-1).usage,
    { inputTokens: 45, outputTokens: 21, totalTokens: 81, cacheReadTokens: 15, reasoningTokens: 9 })
})

test('known directory names expand before argument validation and never dispatch draft siblings', async t => {
  const tools = catalog()
  const cold = 'alpha_operation_31'
  const cli = await fixture(t, [
    reply('unconfirmed', { name: 'grep', arguments: 'malformed-hot-input' },
      { name: cold, arguments: 'malformed-directory-input' }, call('write', { record: 'discarded' })),
    reply('from the full contract', call(cold, { record: 'fixture' })),
  ])
  const events = await Array.fromAsync(cli.events(tools))
  const [first, expanded, ...extra] = await cli.requests()
  assert.equal(extra.length, 0)
  assert.ok(first.toolDirectory.some(tool => tool.name === cold))
  assert.deepEqual(expanded.lookedUpTools, [cold])
  assert.deepEqual(expanded.tools, tools)
  assert.deepEqual(expanded.conversation, first.conversation)
  assert.ok(!expanded.toolCallCorrection)
  assert.deepEqual(blocks(events).map(b => b.type === 'text' ? b.text : [b.name, JSON.parse(b.arguments)]),
    ['from the full contract', [cold, { record: 'fixture' }]])
})

test('a directory repair that discovers a new tool spends the turn’s only correction', async t => {
  const tools = catalog()
  const cold = 'alpha_operation_45'
  const cli = await fixture(t, [
    reply('', { name: 'grep', arguments: 'invalid initial arguments' }),
    reply('', call(cold)),
    reply('discard', call('write', { record: 'fixture' }), { name: cold, arguments: 'still invalid' }),
  ])
  const events = []
  await assert.rejects(async () => {
    for await (const e of cli.events(tools)) events.push(e)
  }, error => error.failure?.code === 'INVALID_RESPONSE')
  assert.ok(events.every(e => e.type === 'usage'))
  const inputs = await cli.requests()
  assert.equal(inputs.length, 3)
  assert.deepEqual(inputs[1].toolDirectory, inputs[0].toolDirectory)
  assert.deepEqual(inputs[2].tools, tools)
  assert.deepEqual(inputs[2].lookedUpTools, [cold])
})

test('stopped and unauthorized mixed responses never trigger redispatch', async t => {
  const tools = catalog()
  const stopped = await fixture(t, [reply('visible!STOP!hidden', { name: 'alpha_operation_47', arguments: 'invalid' })])
  const events = await Array.fromAsync(stopped.events(tools, { stop: ['!STOP!'] }))
  assert.deepEqual(blocks(events), [{ type: 'text', text: 'visible' }])
  assert.equal((await stopped.requests()).length, 1)

  const unknown = await fixture(t, [reply('discarded', { name: 'alpha_operation_47', arguments: 'invalid' }, call('forbidden_tool'))])
  const emitted = []
  await assert.rejects(async () => {
    for await (const e of unknown.events(tools)) emitted.push(e)
  }, error => error.failure?.code === 'INVALID_RESPONSE' && /outside the active Harness tool set/.test(error.message))
  assert.deepEqual(emitted, [])
  assert.equal((await unknown.requests()).length, 1)
})

test('concurrent Bot calls can only discover their own current catalog', async t => {
  const scopes = ['alpha', 'beta']
  const fixtures = await Promise.all(scopes.map(scope => fixture(t, [
    reply('', call(scope + '_operation_47')), reply('complete'),
  ])))
  await Promise.all(fixtures.map((cli, i) => Array.fromAsync(cli.events(catalog(scopes[i])))))
  for (const [i, cli] of fixtures.entries()) {
    const [first, second] = await cli.requests(), tools = catalog(scopes[i])
    assert.deepEqual(names([...first.tools, ...first.toolDirectory]), names(tools))
    assert.deepEqual(second.tools, tools)
  }
})

test('catalog changes between steps immediately grant and revoke independent dynamic tool schemas', async t => {
  const cli = await fixture(t, [reply('first'), reply('second')])
  const tools = catalog(), current = definition('mcp__fixture__current'), next = definition('mcp__fixture__replacement')
  await Array.fromAsync(cli.events([...tools, current]))
  await Array.fromAsync(cli.events([...tools, next]))
  const [first, second] = await cli.requests()
  assert.deepEqual(first.tools.find(tool => tool.name === current.name), current)
  assert.deepEqual(second.tools.find(tool => tool.name === next.name), next)
  assert.ok(!names([...second.tools, ...second.toolDirectory]).includes(current.name))
})

test('cancelling the full-schema confirmation emits no speculative text or calls', async t => {
  const cli = await fixture(t, [reply('discard me', call('alpha_operation_47')), null])
  const controller = new AbortController(), emitted = []
  const completed = (async () => {
    for await (const e of cli.events(catalog(), { signal: controller.signal })) emitted.push(e)
  })()
  let count = 0
  try {
    for (let polls = 0; polls < 200; polls++) {
      count = (await cli.requests()).length
      if (count === 2) break
      await delay(10)
    }
  } finally { controller.abort() }
  await assert.rejects(completed, { name: 'AbortError' })
  assert.equal(count, 2)
  assert.deepEqual(emitted, [firstUsage])
})

test('a missing full-schema file reply cannot reuse a previous successful directory output', async t => {
  const cli = await fixture(t, [reply('speculative', call('alpha_operation_47')), false], { fileOnly: true })
  const emitted = []
  await assert.rejects(async () => {
    for await (const e of cli.events(catalog())) emitted.push(e)
  }, error => error.failure?.code === 'INVALID_RESPONSE')
  assert.deepEqual(emitted, [
    firstUsage,
    { type: 'usage', usage: { inputTokens: 30, outputTokens: 14, totalTokens: 54, cacheReadTokens: 10, reasoningTokens: 6 } },
  ])
  assert.equal((await cli.requests()).length, 2)
})

test('per-sample timing keeps discovered input cost when expansion fails without reporting its usage', async t => {
  const cli = await fixture(t, [reply('', call('alpha_operation_47')), null])
  const records = []
  await assert.rejects(Array.fromAsync(cli.events(catalog(), {}, {
    ...bot, turnIdleMs: 300, onTurnTiming: metrics => records.push(metrics),
  })), error => error.code === 'CODEX_CLI_STALLED')
  assert.deepEqual(records.map(row => [
    row.catalogMode, row.outcome, row.totalInputTokens, row.cachedInputTokens, row.outputTokens,
  ]), [
    ['directory', 'completed', 20, 5, 7],
    ['expanded', 'failed', undefined, undefined, undefined],
  ])
})

test('directory descriptor thresholds match JSON UTF-16 size and never reuse changed definitions', async () => {
  const {botToolDirectory}=await import('../tool-directory.mjs')
  const tools=catalog()
  tools[0].description='测🌞'
  tools.at(-1).description='🎉'.repeat(241)
  const first=botToolDirectory(tools,messages,bot.botSkillNames)
  assert.deepEqual(first.directory.at(-1).description,'🎉'.repeat(240)+'…')
  tools.at(-1).name='new_tool'
  tools.at(-1).parameters={type:'number'}
  const changed=botToolDirectory(tools,[{role:'user',content:[{type:'text',text:'new_tool'}]}],bot.botSkillNames)
  assert.ok(!changed.deferred.has('new_tool'))
  assert.ok(!changed.deferred.has('alpha_operation_47'))
  assert.deepEqual(changed.full.at(-1),tools.at(-1))
})

test('compact directory keeps UTF-16 thresholds and original order in both callers', async t => {
  const { botToolDirectory } = await import('../tool-directory.mjs')
  const tools = Array.from({ length: 16 }, (_, i) => ({
    name: 'fixture_' + i, description: '工具', parameters: { type: 'object' },
  }))
  const prefix = '📁'.repeat(239) + '开'
  tools[0].description = prefix
  tools[1].description = prefix + '🌐'
  tools[3].description = '线'.repeat(239) + '⚡𠮷'
  delete tools[4].description
  const history = [
    { role: 'assistant', content: [{ type: 'tool-call', id: 'call1', ...call('fixture_2') }] },
    { role: 'user', content: [{ type: 'text', text: 'fixture_11; ask fixture_7' }] },
  ]
  const get = () => botToolDirectory(tools, history, bot.botSkillNames)
  tools[15].parameters.padding = ''
  tools[15].parameters.padding = 'x'.repeat(23999 - JSON.stringify(tools).length)
  assert.equal(get(), undefined)
  tools[15].parameters.padding += 'x'
  const plan = get()
  assert.deepEqual(plan.full, [tools[2], tools[7], tools[11]])
  assert.deepEqual(plan.directory.slice(0, 4), [
    { name: 'fixture_0', description: prefix },
    { name: 'fixture_1', description: prefix + '…' },
    { name: 'fixture_3', description: '线'.repeat(239) + '⚡…' },
    { name: 'fixture_4', description: '' },
  ])
  const cli = await fixture(t, [reply('done')])
  await Array.fromAsync(cli.events(tools, { messages: history }))
  const [input] = await cli.requests()
  assert.deepEqual(input.tools, plan.full)
  assert.deepEqual(input.toolDirectory, plan.directory)
})
