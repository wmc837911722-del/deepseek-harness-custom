import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'

test('UTF-8, nested serialization, failures and burst recycling preserve the public result', async t => {
  const modules = t.mock.method(WebAssembly, 'Module')
  const instances = t.mock.method(WebAssembly, 'Instance')
  const { rustCall } = await import('../rust-core.mjs?burst')
  const extension = () => rustCall('codex.model', { op: 'imageExt', mime: 'image/png' }).value
  const project = text => rustCall('codex.project', {
    system: '', messages: [{ role: 'user', content: [{ type: 'text', text }] }],
    descriptors: [], handles: [], modalities: [],
  }).value.input.conversation[0].content[0].text
  const small = '中文📎\n附件\u0000e\u0301'
  assert.equal(project({ toJSON: () => small + extension() }), small + extension())
  assert.throws(() => rustCall('invalid'), /Missing operation domain/)
  assert.throws(() => project({ toJSON() { throw new Error('serialize') } }), /serialize/)
  assert.equal(project(small), small)
  const large = '图🚀'.repeat(620000)
  assert.ok(project(large) === large)
  assert.equal(project(small), small)
  assert.equal(instances.mock.callCount(), 1)
  await delay(1250)
  assert.equal(instances.mock.callCount(), 1)
  assert.equal(project(small), small)
  assert.equal(instances.mock.callCount(), 2)
  assert.equal(modules.mock.callCount(), 1)
})

test('detached plain text follows Rust projection after filtering and cannot replace a skill', async () => {
  const { codex } = await import('../core.mjs')
  const { rustCall } = await import('../rust-core.mjs')
  const large = '图🎉'.repeat(40000)
  const first = { type: 'text', text: large, notForModel: 'dropped' }
  const second = { type: 'text', text: large + 'other' }
  const args = {
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'rules' }] },
      { role: 'assistant', content: [{type:'reasoning', text:'hidden'}] },
      { role: 'tool', toolCallId: 't', content: [{type:'reasoning', text:'hidden'}, first, second] },
      { role: 'user', content: [first] },
      { role: 'user', source: { kind: 'skill-invocation', name: 'skill', form: 'instructions' }, content: [second] },
    ],
    descriptors: [], handles: [], modalities: [],
  }
  for (const skills of [undefined, ['skill']]) {
    const request = { ...args, skills }
    const result = codex('project', request)
    assert.deepEqual(result, rustCall('codex.project',request).value)
    assert.equal(result.input.conversation[0].content[0].text, large)
    assert.equal(result.input.conversation[0].content[1].text, second.text)
    assert.ok(!Object.hasOwn(result, 'slots'))
  }
  assert.equal(first.text, large)
  assert.throws(() => codex('project', {
    messages: [{ role: 'user', content: [{ type:'text', text:null }] }], slots:[[0,0]], skills:[]
  }), {code:'INVALID_REQUEST'})
})

test('compact tool wire preserves delimiter fallback, Unicode and file support', async () => {
  const { descriptorWire } = await import('../tool-directory.mjs')
  const { codex } = await import('../core.mjs')
  const descriptors = Array.from({ length: 40 }, (_,i) =>
    ['工具' + i, '📦'.repeat(250), 2000, false])
  descriptors.push(['bot_send_message','send',2030,true])
  const args = { messages:[], skills:[], descriptors }
  const packed = descriptorWire(descriptors)
  assert.equal(typeof packed,'string')
  assert.deepEqual(codex('project',{...args, descriptors:packed}), codex('project',args))
  descriptors[0][1] = 'left|right'
  assert.equal(descriptorWire(descriptors),descriptors)
  assert.throws(() => codex('directory',{descriptors:'missing|fields'}),{code:'INVALID_REQUEST'})
})

test('binary event frames agree with the JSON timer for every dictionary label', async () => {
  const { turnTimer } = await import('../timing.mjs')
  const { codex, policy } = await import('../core.mjs')
  for (const kind of policy.timerLabels) {
    for (const item of ['', 'agentMessage', 'command_execution']) {
      let now = 0.3
      const timer = turnTimer(0.1, () => ++now)
      timer.event(kind,item)
      const usage = { input_tokens:8, output_tokens:0, cached_input_tokens:9 }
      const row = timer.finish('done',1,0,usage)
      const json = codex('timer',['finish',0.1,undefined,[[1.3,kind,item]],now,'done',1,0,usage])
      assert.deepEqual([row.elapsedMs,row.firstEventMs??null,row.firstModelItemMs??null],[json[1],json[8],json[9]])
      assert.equal(row.totalInputTokens,8)
      assert.equal(row.outputTokens,0)
      assert.ok(!Object.hasOwn(row,'cachedInputTokens'))
    }
  }
})

test('a read-once block accessor is observed only during projection serialization', async () => {
  const { codex } = await import('../core.mjs')
  let reads = 0
  const plain = 'A'.repeat(65536)
  const block = { get type() { return ++reads === 1 ? 'text' : 'reasoning' }, text: plain }
  const result = codex('project',{messages:[{role:'user', content:[block]}],descriptors:[]})
  assert.equal(result.input.conversation[0].content[0].text,plain)
  assert.equal(reads,1)
})

test('custom counters remain single-read JSON fields and cannot leak across frames', async () => {
  const { turnTimer } = await import('../timing.mjs')
  let calls = 0
  const timer = turnTimer(0, () => 1)
  timer.event('unlisted')
  const first = timer.finish('done',1,0,{get input_tokens(){ return ++calls },output_tokens:1})
  assert.equal(first.totalInputTokens,1)
  assert.equal(calls,1)
  const second = turnTimer(0, () => 3).finish('done',0,0,
    Object.assign(Object.create({input_tokens:4}),{output_tokens:1}))
  assert.ok(!Object.hasOwn(second,'totalInputTokens'))
})

test('large text projection respects JSON visibility, including non-enumerable array elements', async () => {
  const { codex } = await import('../core.mjs')
  const { rustCall } = await import('../rust-core.mjs')
  for (const key of ['messages','role','content','type','text','0']) {
    const block = { type:'text', text:'x'.repeat(65536) }
    const msg = { role:key === 'type' ? 'tool' : 'user', content:[block] }
    const args = { messages:[msg], descriptors:[] }
    const object = [args, msg, block, msg.content].find(o => Object.hasOwn(o,key))
    Object.defineProperty(object, key, { enumerable:false })
    const ref = rustCall('codex.project', args)
    if (ref.fault) assert.throws(() => codex('project', args), {code:ref.fault.code})
    else assert.deepEqual(codex('project', args), ref.value)
  }
})

test('arrays and boxed scalars cannot supply fields that JSON omits', async () => {
  const { codex } = await import('../core.mjs')
  const { rustCall } = await import('../rust-core.mjs')
  for (const make of [() => [], () => Object(''), () => Object(1), () => Object(false)]) {
    for (const key of ['block','message','args']) {
      const block = Object.assign(key==='block' ? make() : {}, {type:'text',text:'x'.repeat(65536)})
      const message = Object.assign(key==='message' ? make() : {}, {role:'user',content:[block]})
      const args = Object.assign(key==='args' ? make() : {}, {messages:[message],descriptors:[]})
      const ref = rustCall('codex.project', args)
      if (ref.fault) assert.throws(() => codex('project',args), {code:ref.fault.code})
      else assert.deepEqual(codex('project',args),ref.value)
    }
  }
})
