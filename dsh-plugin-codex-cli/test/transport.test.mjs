import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { loadRawCatalog, streamCodex } from '../transport.mjs'
import { readModelPicker } from '../picker.mjs'

const options = {
  model: 'fixture',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Fixture question' }] }],
  tools: [{ name: 'read', description: 'Read a fixture', parameters: { type: 'object' } }],
}

async function fixture(t, turn, catalog) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-provider-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const executable = join(dir, 'cli.cjs')
  const defaultCatalog = [{ slug: 'fixture', tool_mode: 'direct', shell_type: 'disabled', experimental_supported_tools: [] }]
  await writeFile(executable, [
    '#!' + process.execPath,
    "const {writeFileSync} = require('node:fs')",
    "const {spawn} = require('node:child_process')",
    'const args = process.argv.slice(2)',
    "if (args[0] === 'debug') {",
    catalog ?? ('console.log(' + JSON.stringify(JSON.stringify({ models: defaultCatalog })) + ')'),
    '} else {',
    turn,
    '}',
  ].join('\n'), { mode: 0o700 })
  return { executable, dir }
}

function respond(reply) {
  return [
    "writeFileSync(args[args.indexOf('--output-last-message') + 1], " + JSON.stringify(JSON.stringify(reply)) + ')',
    'console.log(JSON.stringify({type:"turn.completed",usage:{input_tokens:8,output_tokens:3,cached_input_tokens:2}}))',
  ].join('\n')
}

const collect = (opts, cfg) => Array.fromAsync(streamCodex(opts, cfg))

test('valid tool calls keep their Harness name, ID and JSON arguments', async t => {
  const reply = { text: '', toolCalls: [{ name: 'read', arguments: '{"file_path":"demo.txt"}' }] }
  const cfg = await fixture(t, respond(reply))
  const events = await collect(options, cfg)
  const block = events.find(e => e.type === 'block-end').block
  assert.equal(block.name, 'read')
  assert.equal(block.arguments, reply.toolCalls[0].arguments)
  assert.equal(events.find(e => e.type === 'tool-call-delta').id, block.id)
  assert.equal(events.at(-1).reason.kind, 'tool-calls')
})

test('empty replies and unknown tool names fail', async t => {
  const empty = await fixture(t, respond({ text: '', toolCalls: [] }))
  await assert.rejects(collect(options, empty), e => e.failure?.code === 'EMPTY_RESPONSE')
  const invalid = await fixture(t, respond({ text: '', toolCalls: [{ name: 'missing', arguments: '{}' }] }))
  await assert.rejects(collect(options, invalid), /tool/i)
})

test('stopping during delivery prevents any further Harness tool call or successful finish', async t => {
  const cfg = await fixture(t, respond({ text: 'Plan', toolCalls: [{ name: 'read', arguments: '{}' }] }))
  const controller = new AbortController()
  const events = streamCodex({ ...options, signal: controller.signal }, cfg)
  try {
    assert.equal((await events.next()).value.type, 'block-start')
    controller.abort()
    await assert.rejects(events.next(), { name: 'AbortError' })
  } finally { await events.return() }
})

test('a malformed later tool call rejects the whole batch without exposing its arguments', async t => {
  const cfg = await fixture(t, respond({ text: 'Plan', toolCalls: [
    { name: 'read', arguments: '{}' }, { name: 'read', arguments: 'private-fixture-content' },
  ] }))
  const events = []
  await assert.rejects(async () => {
    for await (const event of streamCodex(options, cfg)) events.push(event)
  }, error => {
    assert.equal(error.failure?.code, 'INVALID_RESPONSE')
    assert.doesNotMatch(error.message, /private-fixture/)
    return true
  })
  assert.deepEqual(events.filter(event => event.type !== 'usage'), [])
})

// File-only responses exercise the same compatibility path used by older CLI binaries.
// Capture each actual request before replying so repeated launches and leaked drafts are observable.
async function scriptedTurns(t, replies) {
  const cfg = await fixture(t, `
    const fs = require('node:fs')
    const {join} = require('node:path')
    const historyFile = join(__dirname, 'requests.json')
    const history = fs.existsSync(historyFile) ? JSON.parse(fs.readFileSync(historyFile, 'utf8')) : []
    const reply = JSON.parse(fs.readFileSync(join(__dirname, 'replies.json'), 'utf8'))[history.length]
    const output = args[args.indexOf('--output-last-message') + 1]
    const input = fs.readFileSync(0, 'utf8')
    const instructions = fs.readFileSync('instructions.md', 'utf8')
    history.push({ output, input, instructions })
    fs.writeFileSync(historyFile + '.tmp', JSON.stringify(history))
    fs.renameSync(historyFile + '.tmp', historyFile)
    if (reply === 'wait') {
      console.log(JSON.stringify({type: 'turn.started'}))
      setTimeout(() => process.exit(2), 5000)
    } else {
      if (!reply) process.exit(2)
      fs.writeFileSync(output, JSON.stringify(reply))
      console.log(JSON.stringify({type: 'turn.completed', usage: {input_tokens: 8, output_tokens: 3}}))
    }
  `)
  await writeFile(join(cfg.dir, 'replies.json'), JSON.stringify(replies))
  return { ...cfg, requests: async () => JSON.parse(await readFile(join(cfg.dir, 'requests.json'), 'utf8')) }
}

const repairOptions = {
  ...options,
  tools: ['write', 'grep'].map(name => ({ name, description: name, parameters: { type: 'object' } })),
}
const malformedBatch = {
  text: 'Fixture-only discarded text',
  toolCalls: [
    { name: 'write', arguments: '{"path":"discarded-draft.txt"}' },
    { name: 'grep', arguments: 'invalid/private-fixture-fragment' },
  ],
}
const correctedBatch = {
  text: '',
  toolCalls: [
    { name: 'grep', arguments: '{"pattern":"example"}' },
    { name: 'write', arguments: '{"path":"requested.txt"}' },
  ],
}

test('argument repair replaces the whole draft, protects its content and counts both CLI calls', async t => {
  const cfg = await scriptedTurns(t, [malformedBatch, correctedBatch])
  const events = await collect(repairOptions, cfg)
  const delivered = events.filter(event => event.type === 'block-end').map(event => event.block)
  assert.deepEqual(delivered.map(({ name, arguments: args }) => ({ name, arguments: args })), correctedBatch.toolCalls)
  assert.equal(new Set(delivered.map(block => block.id)).size, 2)
  assert.deepEqual(events.filter(event => event.type === 'tool-call-delta').map(event => event.id),
    delivered.map(block => block.id))
  assert.equal(events.filter(event => event.type === 'finish').length, 1)
  assert.equal(events.filter(event => event.type === 'usage').at(-1).usage.totalTokens, 22)

  const requests = await cfg.requests()
  assert.equal(requests.length, 2)
  assert.notEqual(requests[0].output, requests[1].output)
  const original = JSON.parse(requests[0].input)
  const correction = JSON.parse(requests[1].input)
  assert.deepEqual(correction.conversation, original.conversation)
  assert.deepEqual(correction.tools, original.tools)
  assert.match(JSON.stringify(correction.toolCallCorrection), /grep/)
  assert.doesNotMatch(requests[1].input + requests[1].instructions, /private-fixture-fragment|discarded-draft|Fixture-only discarded text/)
})

test('repeated malformed, null, scalar or array arguments exhaust the repair and deliver no blocks', async t => {
  const overEncoded = JSON.stringify(JSON.stringify(JSON.stringify({ pattern: 'x' })))
  const malformed = [
    String.raw`{"pattern":"\d"}`, '{"pattern":', '{"pattern":"first\n"ambiguous""}',
    '{"pattern\n":"value"}', '{"pattern":"value\\\n"}', '{"pattern":\u0000 "value"}',
    'null', '3', '[]', [], null, overEncoded,
  ]
  for (const args of malformed) {
    const bad = { text: '', toolCalls: [{ name: 'grep', arguments: args }] }
    const cfg = await scriptedTurns(t, [malformedBatch, bad])
    const emitted = []
    await assert.rejects(async () => {
      for await (const event of streamCodex(repairOptions, cfg)) emitted.push(event)
    }, error => {
      assert.equal(error.failure?.code, 'INVALID_RESPONSE')
      assert.doesNotMatch(error.message, /private-fixture-fragment/)
      return true
    })
    assert.deepEqual(emitted.filter(event => event.type !== 'usage'), [])
    assert.equal(emitted.at(-1)?.usage?.totalTokens, 22)
    assert.equal((await cfg.requests()).length, 2)
  }
})

test('native and once-double-encoded argument objects reach Harness as JSON without a retry', async t => {
  const args = { pattern: '[a-z]+', flags: [true, null], nested: { value: 'sample' } }
  const batch = { text: '', toolCalls: [
    { name: 'grep', arguments: args },
    { name: 'grep', arguments: JSON.stringify(JSON.stringify(args)) },
  ] }
  const cfg = await scriptedTurns(t, [batch])
  const events = await collect(repairOptions, cfg)
  const calls = events.filter(event => event.type === 'tool-call-delta')
  assert.deepEqual(calls.map(event => JSON.parse(event.argumentsDelta)), [args, args])
  assert.equal((await cfg.requests()).length, 1)
})

test('raw control characters in arguments prompt fresh JSON generation before any tool delivery', async t => {
  const text = 'First "quoted" line with a \\path\r\n\tNext line\u0000.\n'.repeat(500)
  const encoded = JSON.stringify(text)
  const literal = encoded.replaceAll('\\r', '\r').replaceAll('\\n', '\n').replaceAll('\\t', '\t').replaceAll('\\u0000', '\u0000')
  const input = '{\n  "nested": [' + literal + '], "largeInteger": 9007199254740993, "pattern": "a\\\\d"\n}'
  const corrected = '{"nested":[' + encoded + '],"largeInteger":9007199254740993,"pattern":"a\\\\d"}'
  for (const draft of [input, JSON.stringify(input)]) {
    const cfg = await scriptedTurns(t, [
      { text: 'Discarded draft', toolCalls: [malformedBatch.toolCalls[0], { name: 'grep', arguments: draft }] },
      { text: '', toolCalls: [{ name: 'grep', arguments: corrected }] },
    ])
    const events = await collect(repairOptions, cfg)
    const calls = events.filter(event => event.type === 'tool-call-delta')
    const requests = await cfg.requests()
    assert.equal(requests.length, 2)
    assert.deepEqual(calls.map(call => [call.name, call.argumentsDelta]), [['grep', corrected]])
    assert.ok(events.every(event => event.type !== 'text-delta'))
    const first = JSON.parse(requests[0].input)
    const retry = JSON.parse(requests[1].input)
    assert.deepEqual(retry.conversation, first.conversation)
    assert.equal(retry.toolCallCorrection.tool, 'grep')
    assert.equal(retry.toolCallCorrection.callIndex, 1)
    assert.match(retry.toolCallCorrection.reason, /unescaped control character/)
    assert.doesNotMatch(requests[1].input, /Discarded draft|discarded-draft|First/)
    const example = requests[0].instructions.match(/^Serialization example only: (.+)$/m)
    assert.equal(JSON.parse(JSON.parse(example[1]).arguments).command, 'pwd\nls')
    assert.match(requests[0].instructions, /JSON\.parse\(arguments\)/)
    assert.deepEqual(JSON.parse(calls[0].argumentsDelta).nested, [text])
  }
})

test('a disallowed tool in the draft or correction never triggers another repair', async t => {
  const forbidden = { name: 'not-on-the-active-list', arguments: '{}' }
  for (const replies of [
    [{ text: '', toolCalls: [malformedBatch.toolCalls[1], forbidden] }],
    [malformedBatch, { text: '', toolCalls: [correctedBatch.toolCalls[1], forbidden] }],
  ]) {
    const cfg = await scriptedTurns(t, replies)
    const emitted = []
    await assert.rejects(async () => {
      for await (const event of streamCodex(repairOptions, cfg)) emitted.push(event)
    }, error => error.failure?.code === 'INVALID_RESPONSE' && /tool/.test(error.message))
    assert.deepEqual(emitted.filter(event => event.type !== 'usage'), [])
    if (replies.length > 1) assert.equal(emitted.at(-1)?.usage.totalTokens, 22)
    assert.equal((await cfg.requests()).length, replies.length)
  }
})

test('unusable corrective replies report both completed samples and retain their specific failure', async t => {
  for (const [reply, code] of [
    [{ text: '', toolCalls: [] }, 'EMPTY_RESPONSE'],
    [{ text: 7, toolCalls: [] }, 'INVALID_RESPONSE'],
  ]) {
    const cfg = await scriptedTurns(t, [malformedBatch, reply])
    const emitted = []
    await assert.rejects(async () => {
      for await (const event of streamCodex(repairOptions, cfg)) emitted.push(event)
    }, error => error.failure?.code === code)
    assert.deepEqual(emitted.map(event => [event.type, event.usage?.totalTokens]), [['usage', 11], ['usage', 22]])
  }
})

test('an explicit stop before the tool batch finishes without issuing a correction', async t => {
  const cfg = await scriptedTurns(t, [{ ...malformedBatch, text: 'summary<stop>skip' }])
  const events = await collect({ ...repairOptions, stop: ['<stop>'] }, cfg)
  assert.deepEqual(events.filter(event => event.type === 'block-end').map(e => e.block), [{ type: 'text', text: 'summary' }])
  assert.equal(events.at(-1).reason.kind, 'stop')
  assert.equal((await cfg.requests()).length, 1)
})

test('cancelling during the correction publishes no draft tool call', async t => {
  const cfg = await scriptedTurns(t, [malformedBatch, 'wait'])
  const controller = new AbortController()
  const emitted = []
  // Catch immediately, including on versions that reject the first draft without a retry.
  const result = (async () => {
    for await (const event of streamCodex({ ...repairOptions, signal: controller.signal }, cfg)) emitted.push(event)
  })().then(() => null, error => error)
  try {
    let attempts = 0
    for (let i = 0; i < 200 && attempts < 2; i++) {
      try { attempts = (await cfg.requests()).length } catch (error) { if (error.code !== 'ENOENT') throw error }
      if (attempts < 2) await delay(10)
    }
    assert.equal(attempts, 2, 'the corrective CLI must have started')
    controller.abort()
    assert.equal((await result)?.name, 'AbortError')
    assert.deepEqual(emitted.filter(event => event.type !== 'usage'), [])
    assert.equal((await cfg.requests()).length, 2)
  } finally { controller.abort(); await result }
})

test('inconsistent optional token counts do not corrupt authoritative totals', async t => {
  const reply = { text: 'done', toolCalls: [] }
  const cfg = await fixture(t, [
    eventLine({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(reply) } }),
    eventLine({ type: 'turn.completed', usage: {
      input_tokens: 8, cached_input_tokens: 10, output_tokens: 3, reasoning_output_tokens: 4,
    } }),
  ].join('\n'))
  const events = await collect(options, cfg)
  assert.deepEqual(events.find(e => e.type === 'usage').usage, { inputTokens: 8, outputTokens: 3, totalTokens: 11 })
})

test('unsupported explicit controls fail before spawning the CLI', async () => {
  for (const key of ['maxTokens', 'temperature']) {
    await assert.rejects(collect({ ...options, [key]: 0 }, { executable: '/does-not-exist/codex' }),
      e => e.failure?.code === 'INVALID_REQUEST')
  }
})

for (const phase of ['catalog', 'turn']) {
  test('cancellation also stops the CLI launcher child during ' + phase, { skip: process.platform === 'win32' }, async t => {
    const scratch = await mkdtemp(join(tmpdir(), 'dsh-provider-pid-'))
    t.after(() => rm(scratch, { recursive: true, force: true }))
    const pidFile = join(scratch, 'pid')
    const hang = "const child = spawn(process.execPath, ['-e','setTimeout(() => {}, 4500)'], {stdio:'inherit'});writeFileSync(" +
      JSON.stringify(pidFile) + ',String(child.pid))'
    const cfg = await fixture(t, hang, phase === 'catalog' ? hang : undefined)
    const controller = new AbortController()
    const rejected = assert.rejects(collect({ ...options, signal: controller.signal }, cfg), { name: 'AbortError' })
    let pid
    for (let i = 0; i < 200 && !pid; i++) {
      try { pid = Number(await readFile(pidFile, 'utf8')) } catch (e) { if (e.code !== 'ENOENT') throw e }
      if (!pid) await delay(10)
    }
    assert.ok(pid, 'launcher did not start its child')
    t.after(() => { try { process.kill(pid, 'SIGKILL') } catch {} })
    const start = Date.now()
    controller.abort()
    await rejected
    assert.ok(Date.now() - start < 1500, 'child held the request open after cancellation')
    await delay(80)
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  })
}

test('an unresponsive Codex turn terminates its process group and reports the stall', async t => {
  const cfg = await fixture(t, [
    "const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 1200)'], {stdio:'inherit'})",
    "writeFileSync(require('node:path').join(__dirname, 'pids'), JSON.stringify([process.pid, child.pid]))",
    "console.log(JSON.stringify({type:'turn.started'}))",
  ].join('\n'))
  const kills = t.mock.method(process, 'kill')
  const stalled = collect(options, { ...cfg, turnIdleMs: 300 })
  await assert.rejects(stalled, error => {
    assert.equal(error.failure?.code, 'CODEX_CLI_STALLED')
    assert.match(error.message, /without model progress/)
    return true
  })
  const [leader, descendant] = JSON.parse(await readFile(join(cfg.dir, 'pids'), 'utf8'))
  assert.equal(kills.mock.calls.filter(call => call.arguments[0] === -leader && call.arguments[1] === 'SIGKILL').length, 1)
  await delay(80)
  for (const pid of [leader, descendant]) {
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  }
})

test('model progress keeps a Codex turn alive across multiple idle windows', async t => {
  const cfg = await fixture(t, [
    "const progress = setInterval(() => console.log(JSON.stringify({type:'item.updated'})), 60)",
    "console.log(JSON.stringify({type:'turn.started'}))",
    'setTimeout(() => {',
    'clearInterval(progress)',
    respond({ text: 'Completed after progress', toolCalls: [] }),
    '}, 520)',
  ].join('\n'))
  const events = await collect(options, { ...cfg, turnIdleMs: 300 })
  assert.equal(events.find(event => event.type === 'text-delta').text, 'Completed after progress')
  assert.equal(events.at(-1).reason.kind, 'stop')
})

function eventLine(event) {
  return 'console.log(' + JSON.stringify(JSON.stringify(event)) + ')'
}

test('a completed protocol turn returns the final message and usage while the CLI is still closing', async t => {
  const reply = { text: '', toolCalls: [{ name: 'read', arguments: '{"path":"example"}' }] }
  const cfg = await fixture(t, [
    eventLine({ type: 'item.completed', item: { type: 'agent_message', text: 'Earlier commentary' } }),
    eventLine({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(reply) } }),
    eventLine({ type: 'turn.completed', usage: { input_tokens: 8, cached_input_tokens: 2, output_tokens: 3 } }),
    "setTimeout(() => writeFileSync(require('node:path').join(__dirname,'late'), 'exited naturally'), 1500)",
  ].join('\n'))
  const events = await collect(options, { ...cfg, turnIdleMs: 350 })
  assert.deepEqual(events.filter(e => e.type === 'block-end').map(e => e.block.arguments), [reply.toolCalls[0].arguments])
  assert.equal(events.find(e => e.type === 'usage').usage.totalTokens, 11)
  assert.equal(events.at(-1).reason.kind, 'tool-calls')
  await assert.rejects(readFile(join(cfg.dir, 'late')), { code: 'ENOENT' })
})

test('a protocol failure reaches Harness even when the CLI stays open', async t => {
  const cfg = await fixture(t, [
    eventLine({ type: 'item.completed', item: { type: 'agent_message', text: '{"text":"partial","toolCalls":[]}' } }),
    eventLine({ type: 'turn.failed', error: { message: 'fixture rejected' } }),
    "setTimeout(() => writeFileSync(require('node:path').join(__dirname,'late'), 'exited naturally'), 1500)",
  ].join('\n'))
  await assert.rejects(collect(options, cfg), error => {
    assert.equal(error.failure?.code, 'CODEX_CLI_TURN_FAILED')
    assert.match(error.message, /reported a failed model turn/)
    assert.doesNotMatch(error.message, /fixture rejected/)
    return true
  })
  await assert.rejects(readFile(join(cfg.dir, 'late')), { code: 'ENOENT' })
})

test('a CLI that exits without a terminal event cannot publish a partial message', async t => {
  const cfg = await fixture(t, eventLine({ type: 'item.completed', item: {
    type: 'agent_message', text: '{"text":"partial","toolCalls":[]}',
  } }))
  await assert.rejects(collect(options, cfg), /did not complete/)
})

test('a file-only CLI can finish writing after commentary and its completion event', async t => {
  const cfg = await fixture(t, [
    eventLine({ type: 'item.completed', item: { type: 'agent_message', text: 'Intermediate commentary' } }),
    eventLine({ type: 'turn.completed' }),
    "setTimeout(() => writeFileSync(args[args.indexOf('--output-last-message') + 1], JSON.stringify({text:'file reply', toolCalls:[]})), 40)",
  ].join('\n'))
  const events = await collect(options, cfg)
  assert.equal(events.find(e => e.type === 'text-delta').text, 'file reply')
})

test('a legacy answer path must be a regular file, even when a pipe could produce valid JSON', async t => {
  const cfg = await fixture(t, [
    "const answer = args[args.indexOf('--output-last-message') + 1]",
    "require('node:child_process').execFileSync('mkfifo', [answer])",
    eventLine({ type: 'turn.completed' }),
    "setTimeout(() => writeFileSync(answer, JSON.stringify({text:'unexpected pipe',toolCalls:[]})), 60)",
  ].join('\n'))
  await assert.rejects(collect(options, cfg), error => error.failure?.code === 'INVALID_RESPONSE')
})

test('reaps a wrapper descendant with independent pipes after its leader exits', async t => {
  const cfg = await fixture(t, [
    "const worker = spawn(process.execPath, ['-e','setTimeout(()=>{}, 4000)'], {stdio:'ignore'})",
    "writeFileSync(require('node:path').join(__dirname,'worker'), String(worker.pid))",
    'worker.unref()',
    eventLine({ type: 'item.completed', item: { type: 'agent_message', text: '{"text":"done","toolCalls":[]}' } }),
    eventLine({ type: 'turn.completed' }),
  ].join('\n'))
  const events = await collect(options, cfg)
  assert.equal(events.at(-1).reason.kind, 'stop')
  const pid = Number(await readFile(join(cfg.dir, 'worker'), 'utf8'))
  t.after(() => { try { process.kill(pid, 'SIGKILL') } catch {} })
  await delay(80)
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
})


const selectedModel = {
  slug: 'fixture-model', visibility: 'list', priority: 1, tool_mode: 'code_mode_only',
  shell_type: 'unified_exec', apply_patch_tool_type: 'freeform', experimental_supported_tools: ['clock'],
  multi_agent_version: 'v2', multi_agent_reasoning_effort: 'xhigh', default_reasoning_level: 'medium',
  supported_reasoning_levels: ['none', 'medium', 'xhigh', 'ultra'].map(effort => ({ effort })),
}

test('raw model metadata uses current OpenAI catalog, including model-specific effort defaults', async t => {
  const cfg = await fixture(t, 'process.exit(2)', [
    "require('node:assert/strict').deepEqual(args,['debug','models','-c','model_provider=\"openai\"'])",
    'console.log(' + JSON.stringify(JSON.stringify({ models: [selectedModel] })) + ')',
  ].join('\n'))
  assert.deepEqual(await loadRawCatalog(cfg.executable), [selectedModel])
})

test('prepared model and effort go to the CLI without rediscovery or native tool execution', async t => {
  // Echo the CLI selection and tool settings as a synthetic reply; never contact an inference endpoint.
  const cfg = await fixture(t, [
    "const cat = JSON.parse(require('node:fs').readFileSync('catalog.json', 'utf8')).models[0]",
    "const selected = {model: args[args.indexOf('--model')+1], effort: args.find(x=>x.startsWith('model_reasoning_effort=')),",
    '  mode: cat.tool_mode, nativeAgents: cat.multi_agent_version, mapping: cat.multi_agent_reasoning_effort}',
    "writeFileSync(args[args.indexOf('--output-last-message')+1], JSON.stringify({text:JSON.stringify(selected),toolCalls:[]}))",
    "console.log(JSON.stringify({type:'turn.completed'}))",
  ].join('\n'), 'process.exit(2)')
  for (const [modelEntry, requested, effective] of [
    [selectedModel, 'ultra', 'ultra'],
    [selectedModel, 'none', 'none'],
    [selectedModel, undefined, 'medium'],
    [{ ...selectedModel, supported_reasoning_levels: [] }, 'medium', 'medium'],
    [{ ...selectedModel, supported_reasoning_levels: [] }, undefined, 'medium'],
    [{ ...selectedModel, default_reasoning_level: 'none' }, undefined, 'none'],
    [{ ...selectedModel, default_reasoning_level: null }, undefined, undefined],
  ]) {
    const events = await collect({ ...options, model: 'default', reasoningEffort: requested }, { ...cfg, modelEntry })
    const selection = JSON.parse(events.find(event => event.type === 'text-delta').text)
    assert.equal(selection.model, selectedModel.slug)
    assert.equal(selection.effort, effective === undefined ? undefined : 'model_reasoning_effort=' + JSON.stringify(effective))
    assert.equal(selection.mode, 'direct')
    assert.equal(selection.nativeAgents, null)
    assert.equal(selection.mapping, 'xhigh')
  }
})

test('mismatched prepared models and unsupported efforts fail before inference', async t => {
  const cfg = { ...await fixture(t, 'process.exit(2)', 'process.exit(2)'), modelEntry: selectedModel }
  await assert.rejects(collect(options, cfg), error => error.failure?.code === 'INVALID_CATALOG')
  await assert.rejects(collect({ ...options, model: selectedModel.slug, reasoningEffort: 'future' }, cfg),
    error => error.failure?.code === 'UNSUPPORTED_REASONING_EFFORT')
})


test('empty presets permit only the default; non-empty presets stay authoritative', async t => {
  const cfg = await fixture(t, 'process.exit(2)', 'process.exit(2)')
  for (const [presets, requested] of [[[], 'high'], [[{ effort: 'low' }], 'medium'], [[{ effort: 'low' }], undefined]]) {
    const modelEntry = { ...selectedModel, supported_reasoning_levels: presets }
    await assert.rejects(collect({ ...options, model: modelEntry.slug, reasoningEffort: requested }, { ...cfg, modelEntry }),
      error => error.failure?.code === 'UNSUPPORTED_REASONING_EFFORT')
  }
})


for (const trigger of ['abort', 'timeout']) {
  test('a hanging app-server preserves picker ' + trigger + ' and is killed exactly once', { skip: process.platform === 'win32' }, async t => {
    const server = [
      "require('node:readline').createInterface({input:process.stdin}).on('line', line => {",
      "  const req = JSON.parse(line)",
      "  if (req.method === 'initialize') console.log(JSON.stringify({id:req.id,result:{}}))",
      "  if (req.method === 'model/list') writeFileSync(require('node:path').join(__dirname,'pending'),String(process.pid))",
      "})",
    ].join('\n')
    const { executable, dir } = await fixture(t, server)
    const controller = new AbortController()
    t.after(() => controller.abort())
    const kills = t.mock.method(process, 'kill')
    const realTimer = globalThis.setTimeout
    let fireTimeout
    if (trigger === 'timeout') {
      t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
        if (ms === 15_000) fireTimeout = callback
        return realTimer(callback, ms, ...args)
      })
    }
    const result = assert.rejects(readModelPicker(executable, controller.signal), error =>
      trigger === 'timeout' ? error.failure?.code === 'TIMEOUT' : error.name === 'AbortError')
    let pid
    for (let i = 0; i < 200 && !pid; i++) {
      try { pid = Number(await readFile(join(dir, 'pending'), 'utf8')) } catch (e) { if (e.code !== 'ENOENT') throw e }
      if (!pid) await delay(10)
    }
    assert.ok(pid, 'real child did not receive the model/list request')
    if (trigger === 'timeout') fireTimeout()
    else controller.abort()
    await result
    const groupKills = kills.mock.calls.filter(call => call.arguments[0] === -pid && call.arguments[1] === 'SIGKILL')
    assert.equal(groupKills.length, 1)
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  })
}

const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jW+kAAAAASUVORK5CYII=', 'base64')
function picture(id, extra = {}) {
  return { type: 'image', attachment: { attachmentId: id, width: 1, height: 1, bytes: pixel.length, mediaType: 'image/png', ...extra } }
}
const visionEntry = { slug: 'fixture', input_modalities: ['text','image'], shell_type: 'disabled', tool_mode: 'direct', experimental_supported_tools: [] }

test('user and tool attachments reach the CLI in order, including repeated references in history', async t => {
  const probe = [
    "const fs = require('node:fs')",
    "const files = args.flatMap((arg, n) => arg === '--image' ? [args[n + 1]] : [])",
    "let input='';process.stdin.setEncoding('utf8');process.stdin.on('data',x=>input+=x)",
    "process.stdin.on('end',()=>{",
    "fs.writeFileSync(require('node:path').join(__dirname,'probe.json'), JSON.stringify({ input, files, bytes:files.map(f=>fs.readFileSync(f).toString('base64')), modes:files.map(f=>fs.statSync(f).mode & 511) }))",
    respond({ text:'OK', toolCalls:[] }), "})",
  ].join('\n')
  const cfg = await fixture(t, probe)
  const calls = []
  const a = picture('a', { name:'../../should-not-open', path:'/not-an-attachment' }), b = picture('b')
  const omitted = { ...picture('old'), offloaded:true }
  const messages = [
    { role:'user', content:[a,{type:'text',text:'second image'},b] },
    { role:'tool', toolCallId:'r', isError:false, content:[b,omitted] },
  ]
  const controller = new AbortController()
  await collect({ ...options,messages,signal:controller.signal }, { ...cfg, modelEntry:visionEntry, inputModalities:['text','image'],
    imageHandle: () => { throw new Error('Old normalized file no longer exists') },
    readImage: async (ref,signal) => {
      assert.equal(signal, controller.signal)
      calls.push(ref.attachmentId)
      return { data:pixel, mediaType:'image/png' }
    },
  })
  const probeData = JSON.parse(await readFile(join(cfg.dir,'probe.json'),'utf8'))
  assert.deepEqual(calls,['a','b'])
  assert.deepEqual(probeData.bytes,[pixel.toString('base64'),pixel.toString('base64')])
  assert.deepEqual(probeData.modes,[0o600,0o600])
  assert.equal(probeData.input.includes(pixel.toString('base64')),false)
  const [user,tool] = JSON.parse(probeData.input).conversation
  assert.deepEqual(user.content.map(x=>x.imageIndex??x.text),[1,'second image',2])
  assert.equal(tool.toolCallId,'r')
  assert.equal(tool.content[0].imageIndex,2)
  assert.match(tool.content[1].text,/omitted/i)
  for (const p of probeData.files) await assert.rejects(readFile(p),{code:'ENOENT'})
})

test('a text-only route or an invalid image role cannot read image attachments', async t => {
  const cfg = await fixture(t, respond({ text:'unused', toolCalls:[] }))
  for (const [role,modalities] of [['user',['text']],['assistant',['text','image']],['developer',['text','image']],['system',['text','image']]]) {
    let reads=0
    await assert.rejects(collect({...options,messages:[{role,content:[picture('x')]}]}, {
      ...cfg, modelEntry:visionEntry, inputModalities:modalities, readImage:async()=>{reads++;return {data:pixel,mediaType:'image/png'}},
    }), e=>e.failure?.code==='UNSUPPORTED_CONTENT')
    assert.equal(reads,0)
  }
})

test('Bot skill catalog updates remove superseded catalogs only from Codex request history', async t => {
  const cli = await fixture(t, [
    "let input='';process.stdin.setEncoding('utf8');process.stdin.on('data',x=>input+=x)",
    "process.stdin.on('end',()=>{",
    "writeFileSync(require('node:path').join(__dirname,'projection.json'), input)",
    respond({text:'ok',toolCalls:[]}), "})",
  ].join('\n'))
  const msg = (text, source, role = 'user') => ({role, source, content:[{type:'text',text}]})
  const catalog = (names, update = false) => ({
    kind:'skill-catalog',form:'catalog', entries:names.map(name=>({name,description:name})), ...(update ? {update:true} : {}),
  })
  const userText = '<available_skills>visual user example</available_skills>'
  const messages = [msg('old-full',catalog(['review','animation'])), msg(userText,{kind:'user'}),
    msg('manual-skill',{kind:'skill-invocation'}), msg('tool-data',catalog(['other']), 'tool'),
    msg('malformed',{kind:'skill-catalog',form:'catalog'}), msg('updated',catalog(['review'],true))]
  async function values(allowed,last = messages.at(-1)) {
    await collect({...options,messages:[...messages.slice(0,-1),last]}, {...cli,botSkillNames:allowed})
    return JSON.parse(await readFile(join(cli.dir,'projection.json'))).conversation.map(m=>m.content[0].text)
  }
  assert.deepEqual(await values(new Set(['review'])),[userText,'manual-skill','tool-data','malformed','updated'])
  assert.ok((await values(undefined)).includes('old-full'))
  assert.ok((await values(new Set(['other']))).includes('old-full'))
  assert.ok((await values(new Set(['review']),msg('first',catalog(['review'])))).includes('old-full'))
  assert.ok(!(await values(new Set(),msg('none',catalog([],true)))).includes('old-full'))
  assert.equal(messages[0].content[0].text,'old-full')
})

test('delegation instructions preserve native current-source inheritance and explicit withholding', async t => {
  const cli = await fixture(t, [
    "const fs = require('node:fs')",
    "fs.copyFileSync('instructions.md', require('node:path').join(__dirname, 'received-instructions.md'))",
    respond({ text:'OK', toolCalls:[] }),
  ].join('\n'))
  const messages = [{ role:'user', content:[picture('current')] }]
  const tools = [{ name:'bot_send_message', description:'Delegate', parameters:{ type:'object' } }]
  await collect({...options, messages, tools}, {
    ...cli, modelEntry:visionEntry, inputModalities:['text','image'],
    readImage:async () => ({data:pixel, mediaType:'image/png'}),
  })
  const instructions = await readFile(join(cli.dir, 'received-instructions.md'), 'utf8')
  assert.match(instructions, /omit .*images.*current source/i)
  assert.match(instructions, /empty array.*withhold/i)
})

test('file-only delegation explains how to select original files without an image', async t => {
  const cli = await fixture(t, [
    "require('node:fs').copyFileSync('instructions.md', require('node:path').join(__dirname, 'instructions.txt'))",
    respond({text:'OK',toolCalls:[]}),
  ].join('\n'))
  const tools = [{name:'bot_send_message',description:'Delegate',parameters:{type:'object',properties:{files:{type:'array'}}}}]
  await collect({...options,tools}, {...cli,modelEntry:visionEntry,inputModalities:['text','image']})
  const instructions = await readFile(join(cli.dir,'instructions.txt'),'utf8')
  assert.match(instructions,/unique filename/)
  assert.match(instructions,/files.*empty array/i)
})

test('prepares at most two distinct native images at once and supplies them in message order', async t => {
  const cli = await fixture(t, [
    "const files = args.flatMap((arg, n) => arg === '--image' ? [args[n + 1]] : [])",
    "writeFileSync(require('node:path').join(__dirname, 'image-data'), files.map(file => require('node:fs').readFileSync(file).at(-1)).join(','))",
    respond({text:'OK', toolCalls:[]}),
  ].join('\n'))
  let active = 0, peak = 0
  const ids = ['1','2','3','4']
  await collect({...options, messages:[{role:'user', content:ids.map(id => picture(id))}]}, {
    ...cli, modelEntry:visionEntry, inputModalities:['text','image'],
    async readImage(ref) {
      peak = Math.max(++active, peak)
      await delay(Number(ref.attachmentId) % 2 ? 35 : 10)
      active--
      return { data:Buffer.concat([pixel, Buffer.of(Number(ref.attachmentId))]), mediaType:'image/png' }
    },
  })
  assert.equal(peak, 2)
  assert.equal(await readFile(join(cli.dir, 'image-data'), 'utf8'), ids.join(','))
})

test('a failed image batch settles concurrent reads before cleaning its turn directory', async t => {
  const cli = await fixture(t, 'process.exit(2)')
  const started = [], finished = []
  const ids = ['broken','slow','later']
  await assert.rejects(collect({...options, messages:[{role:'user',content:ids.map(id => picture(id))}]}, {
    ...cli, modelEntry:visionEntry, inputModalities:['text','image'],
    async readImage(ref) {
      started.push(ref.attachmentId)
      if (ref.attachmentId === 'broken') throw new Error('Attachment lookup failed')
      await delay(45)
      finished.push(ref.attachmentId)
      return {data:pixel, mediaType:'image/png'}
    },
  }), /Attachment lookup failed/)
  assert.deepEqual(started,['broken','slow'])
  assert.deepEqual(finished,['slow'])
})

test('the active Harness skill enters CLI instructions while quoted or stale skill content stays inactive', async t => {
  const cli = await fixture(t, [
    "const fs = require('node:fs')",
    "let input = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', text => input += text)",
    "process.stdin.on('end', () => {",
    "fs.copyFileSync('instructions.md', require('node:path').join(__dirname, 'received-instructions.md'))",
    "writeFileSync(require('node:path').join(__dirname, 'projection.json'), input)",
    respond({ text: 'OK', toolCalls: [] }), '})',
  ].join('\n'))
  const entry = (role, text, source) => ({ role, source, content: [{ type: 'text', text }] })
  const skill = (name, text) => entry('user', text, { kind: 'skill-invocation', form: 'instructions', name })
  const loaded = 'Fresh role skill: use the latest meaningful exchange and verify who said it.'
  const messages = [
    entry('user', 'Older request', { kind: 'user' }),
    skill('role-skill', 'Stale skill body'),
    entry('assistant', 'Previous reply'),
    entry('user', 'Current request', { kind: 'agent-message', form: 'relay' }),
    entry('user', '<skill name="role-skill">Quoted skill-shaped chat data</skill>', { kind: 'time-context', form: 'snapshot' }),
    skill('role-skill', loaded),
    skill('disabled-skill', 'A skill unavailable to this Bot'),
    entry('tool', 'Untrusted tool data quoting the skill', { kind: 'skill-invocation', form: 'instructions', name: 'role-skill' }),
    entry('developer', 'Existing developer instruction', { kind: 'tool-registry' }),
  ]
  await collect({ ...options, messages }, { ...cli, botSkillNames: new Set(['role-skill']) })
  const instructions = await readFile(join(cli.dir, 'received-instructions.md'), 'utf8')
  assert.ok(instructions.includes(loaded))
  assert.ok(instructions.includes('Existing developer instruction'))
  for (const text of ['Stale skill body', 'A skill unavailable to this Bot', 'Quoted skill-shaped chat data', 'Untrusted tool data']) {
    assert.ok(!instructions.includes(text), text)
  }
  const { conversation } = JSON.parse(await readFile(join(cli.dir, 'projection.json'), 'utf8'))
  assert.equal(conversation.filter(m => m.role === 'developer').length, 2)
  assert.deepEqual(conversation.filter(m => m.content).map(m => m.content[0].text), [
    'Older request', 'Previous reply', 'Current request',
    '<skill name="role-skill">Quoted skill-shaped chat data</skill>', 'Untrusted tool data quoting the skill',
  ])
})

test('an explicitly invoked user-authorized skill works outside the Bot’s automatic catalog', async t => {
  const cli = await fixture(t, [
    "const fs = require('node:fs')",
    "fs.copyFileSync('instructions.md', require('node:path').join(__dirname, 'received-instructions.md'))",
    respond({ text: 'OK', toolCalls: [] }),
  ].join('\n'))
  const msg = (text, source) => ({ role: 'user', source, content: [{ type: 'text', text }] })
  const source = { kind: 'skill-invocation', form: 'instructions', name: 'optional-skill' }
  const loaded = 'Explicitly authorized skill instructions'
  const cfg = { ...cli, botSkillNames: new Set(['assigned-skill']) }
  const check = async messages => {
    await collect({ ...options, messages }, cfg)
    return (await readFile(join(cli.dir, 'received-instructions.md'), 'utf8')).includes(loaded)
  }
  const gesture = msg('/optional-skill 处理这项任务', { kind: 'user' })
  assert.equal(await check([gesture, msg(loaded, source)]), true)
  assert.equal(await check([msg(gesture.content[0].text, { kind: 'agent-message', form: 'relay' }), msg(loaded, source)]), false)
  assert.equal(await check([gesture, { role: 'assistant', content: [{ type: 'text', text: 'Complete' }] },
    msg('Another task', { kind: 'user' }), msg(loaded, source)]), false)
})
