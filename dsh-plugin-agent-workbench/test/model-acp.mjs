import test from 'node:test'
import assert from 'node:assert/strict'
import { acp } from '../engines/acp.mjs'
import { validModel } from '../engines/model.mjs'

const empty = { current:'', models:[] }
const config = (currentValue, options) => ({ configOptions:[
  { id:'mode', type:'select', currentValue:'review', options:[{ value:'review' }] },
  { id:'engine', category:'model', type:'select', currentValue, options },
] })
const legacy = (currentModelId, availableModels) => ({ models:{ currentModelId, availableModels } })
const flat = [{value:'one', name:'First'}, {value:'two', name:'Second'}]

// In-memory ACP peer. No CLI process, login, or model is used.
function peer(model = '', method = 'session/new', fromCatalog = true, effort = '', fast = undefined) {
  const requests = []
  const io = {
    session:method === 'session/new' ? null : 'same',
    request:(method, params, callback) => requests.push({method, params, callback}),
    sessionReady(id) { this.session = id },
    done:error => assert.ifError(error),
    report:() => assert.fail('unrelated message replayed'),
  }
  const adapter = acp(io, {agent:'opencode', cwd:'/project', model, fromCatalog, effort, fast})
  const reply = (method, data) => {
    assert.equal(requests[0]?.method, method)
    requests.shift().callback(data)
  }
  const update = (data, sessionId = 'same') => adapter.receive({
    method:'session/update', params:{sessionId, update:{ sessionUpdate:'config_option_update', ...data }},
  })
  adapter.init('fixture')
  const capabilities = requests[0].params.clientCapabilities
  reply('initialize', {protocolVersion:1, agentCapabilities:{
    loadSession:true, sessionCapabilities:{resume:method === 'session/resume' ? {} : null},
  }})
  const setup = data => reply(method, {sessionId:'same', ...data})
  const finish = () => reply('session/prompt', {stopReason:'end_turn'})
  return { requests, reply, setup, finish, update, models:adapter.models, send:adapter.prompt, capabilities }
}

test('ACP idle and active model updates replace same-session options without replaying another session', () => {
  for (const method of ['session/new', 'session/load', 'session/resume']) {
    const p = peer('', method)
    p.update(config('one', flat))
    assert.deepEqual(p.models(), empty)
    p.setup({...legacy('unrelated'), ...config('two', flat)})
    assert.deepEqual(p.models(), { current:'two', models:[{id:'one',label:'First'}, {id:'two',label:'Second'}] })
    p.update(config('one', flat))
    p.finish()
    assert.equal(p.models().current, 'one')
    p.update(config('two', flat), 'other')
    assert.equal(p.models().current, 'one')
    p.update(config('two', [flat[1]]))
    p.models().models[0].label = 'mutated'
    assert.deepEqual(p.models(), { current:'two', models:[{id:'two',label:'Second'}] })
    p.update({configOptions:[]})
    assert.deepEqual(p.models(), empty)
    assert.equal(p.requests.length, 0)
  }
})

test('ACP grouped provider tuples stay private and the selected name resolves against the new session', () => {
  const grouped = token => config('base', [
    { group:'first', options:[{ value:'base', name:'Base Model' }] },
    { group:'second', options:[{ value:token, name:'fast-v2', description:'private-detail' }] },
  ])
  const source = peer()
  source.setup(grouped('["private-a","fast"]'))
  source.finish()
  const alias=source.models().models[1].id
  assert.match(alias,/^acp-alias:[a-f0-9]{64}$/)
  const expected = [{id:'base', label:'Base Model'}, {id:alias, label:'fast-v2'}]
  assert.deepEqual(source.models(), {current:'base',models:expected})
  const p = peer(source.models().models[1].id)
  const value = '["private-b","fast"]'
  p.setup(grouped(value))
  assert.deepEqual(p.requests[0].params, {sessionId:'same',configId:'engine',value})
  p.reply('session/set_config_option', config(value, [{value,name:'fast-v2'}]))
  p.finish()
  assert.deepEqual(p.models(), {current:alias,models:[expected[1]]})
})

test('a removed menu ID never falls back to a matching alias, while manual aliases still work',()=>{
  const options=config('different',[{value:'different',name:'one'}])
  const outdated=peer('one')
  assert.throws(()=>outdated.setup(options),/唯一匹配/)
  assert.equal(outdated.requests.length,0)
  const manual=peer('one','session/new',false)
  manual.setup(options)
  manual.finish()
})

test('an opaque ACP option accepts a unique label with spaces and rejects substitutions',()=>{
  const first=peer()
  const tuple='["provider","v1"]'
  first.setup(config(tuple,[{value:tuple,name:'Model V1'}]))
  const {current,models}=first.models()
  assert.ok(validModel(current))
  assert.deepEqual(models,[{id:current,label:'Model V1'}])
  assert.ok(!JSON.stringify(models).includes('provider'))
  const second=peer(current)
  second.setup(config(tuple,[{value:tuple,name:'Model V1'}]))
  second.finish()
  const third=peer(current)
  assert.throws(()=>third.setup(config('different',[{value:'different',name:'Model V1'}])),/唯一匹配/)
  assert.equal(third.requests.length,0)
})

test('ACP never offers ambiguous aliases, exact IDs take precedence and wrong model acknowledgements prevent prompts', () => {
  const entries = [
    {value:'["a"]',name:'shared'}, {value:'["b"]',name:'shared'},
    {value:'["c"]',name:'exact'}, {value:'exact',name:'Direct'}, {value:'other', name:'Other'},
  ]
  const bad = peer('shared')
  assert.throws(() => bad.setup(config('other',entries)), /唯一匹配/)
  assert.equal(bad.requests.length, 0)
  const p = peer('exact')
  p.setup(config('other',entries))
  assert.deepEqual(p.models().models.map(m => m.id), ['exact','other'])
  assert.equal(p.requests[0].params.value, 'exact')
  assert.throws(() => p.reply('session/set_config_option', config('other',entries)), /未切换/)
  assert.equal(p.requests.length, 0)
  const pending = peer('exact')
  pending.setup(config('other',entries))
  pending.update(config('other',entries))
  assert.throws(() => pending.reply('session/set_config_option', {}), /未切换/)
  assert.equal(pending.requests.length, 0)
})

test('ACP legacy model IDs, optional categories and empty acknowledgements retain their semantics', () => {
  const p = peer('org/two')
  p.setup(legacy('one', [{modelId:'one'}, {modelId:'org/two',name:'Two'}]))
  assert.deepEqual(p.requests[0].params, {sessionId:'same', modelId:'org/two'})
  p.reply('session/set_model', {})
  p.finish()
  p.update({configOptions:[{id:'mode',type:'select',options:[]}]})
  assert.deepEqual(p.models(), {current:'org/two',models:[{id:'one',label:'one'}, {id:'org/two',label:'Two'}]})
  const currentOnly = peer('builtin')
  currentOnly.setup(legacy('builtin'))
  currentOnly.finish()
  assert.deepEqual(currentOnly.models(), {current:'builtin',models:[{id:'builtin',label:'builtin'}]})
  const simple = peer('two')
  simple.setup({configOptions:[{id:'model',type:'select',options:flat,currentValue:'one'}]})
  simple.reply('session/set_config_option', {})
  simple.finish()
  assert.equal(simple.models().current,'two')
})

test('ACP filters malformed choices, metadata, unsafe labels and oversized lists, keeping the current model', () => {
  const p = peer()
  p.setup(config('ok', [
    { value:'ok',name:'private@example.org',description:'private-detail' },
    { value:'ok-2', name:'private\u202e' }, { value:'sk-private' },
    { value:'private@example.org' }, {value:'https://private.example'}, {value:'--private'},
    null, {}, {value:{}}, {value:false}, {value:'id'.repeat(300)},
  ]))
  p.finish()
  assert.deepEqual(p.models(), { current:'ok', models:[{id:'ok',label:'ok'},{id:'ok-2',label:'ok-2'}] })
  p.update(config('m999', Array.from({length:1000}, (_,i)=>({value:'m'+i}))))
  const result = p.models()
  assert.equal(result.current, 'm999')
  assert.equal(result.models.length, 200)
  assert.equal(result.models.at(-1).id, 'm999')
  assert.ok(result.models.every(item => validModel(item.id)))
  p.update(config('unknown', {}))
  assert.deepEqual(p.models(), empty)
})

const levels = [{value:'low', name:'Low'}, {value:'high', name:'深度'}]
const withLevel = (model, currentValue, overrides = {}) => ({ configOptions:[
  ...config(model, flat).configOptions,
  { id:'variant', category:'thought_level', type:'select', currentValue, options:levels, ...overrides },
] })
const requested = (effort, model = 'one') => peer(model, 'session/new', true, effort)

test('ACP pins an explicit catalog model even when reasoning is left at the CLI default', () => {
  const p = peer('one')
  p.setup(config('one',flat))
  p.finish()
  p.update(config('two',flat))
  assert.throws(()=>p.send('stale'),/模型已更改/)
  assert.equal(p.requests.length,0)
  const manual = peer('First','session/new',false)
  manual.setup(config('one',flat))
  manual.finish()
  manual.send('manual alias')
  manual.finish()
})

test('ACP refuses a stale effort acknowledgment after any intervening model identity change', () => {
  for (const reverted of [false,true]) {
    const p = requested('high')
    p.setup(withLevel('one','low'))
    p.update(withLevel('two','high'))
    if (reverted) p.update(withLevel('one','high'))
    assert.throws(()=>p.reply('session/set_config_option',withLevel('one','high')),/模型已更改/)
    assert.equal(p.models().current,reverted ? 'one' : 'two')
    assert.equal(p.requests.length,0)
  }
  const same = requested('high')
  same.setup(withLevel('one','low'))
  same.update(withLevel('two','high'),'another')
  same.update(withLevel('one','high'))
  same.reply('session/set_config_option',withLevel('one','high'))
  same.finish()
})

test('ACP discloses only current-model effort, filters unsafe values and accepts idle replacements', () => {
  const p = peer()
  p.setup(withLevel('one','high', { defaultValue:'low', options:[
    { group:'suggested', options:levels },
    { group:'other', options:[{ value:'special_2', name:'private@example.org' },
      {value:'x'.repeat(33)}, {value:'variant/3'}, {value:'sk-secret'}, {value:true}] },
  ] }))
  p.finish()
  const first = p.models()
  assert.equal(first.effort,'high')
  assert.deepEqual(first.models[0].reasoning, {
    efforts:[{id:'low',name:'Low'},{id:'high',name:'深度'},{id:'special_2',name:'special_2'}],
    defaultEffort:'low',
  })
  assert.equal(first.models[1].reasoning,undefined)
  first.models[0].reasoning.efforts[0].id = 'changed'
  p.update(withLevel('two','low'), 'another')
  assert.equal(p.models().models[0].reasoning.efforts[0].id,'low')
  p.update(withLevel('two','low',{ id:'reasoning_effort', category:undefined, options:[levels[0]] }))
  assert.equal(p.models().effort,'low')
  assert.equal(p.models().models[0].reasoning,undefined)
  assert.deepEqual(p.models().models[1].reasoning,{ efforts:[{id:'low',name:'Low'}] })
  p.update(config('two',flat))
  assert.equal(p.models().effort,undefined)
  assert.equal(p.models().models[1].reasoning,undefined)
})

test('ACP applies effort only after model selection and rechecks both model and level before prompting', () => {
  const p = requested('high','two')
  p.setup(withLevel('one','low',{options:[levels[0]]}))
  assert.deepEqual(p.requests[0].params,{sessionId:'same',configId:'engine',value:'two'})
  p.reply('session/set_config_option',withLevel('two','low'))
  assert.equal(p.requests.length,1)
  assert.deepEqual(p.requests[0].params,{sessionId:'same',configId:'variant',value:'high'})
  p.reply('session/set_config_option',withLevel('two','high'))
  p.finish()
  assert.equal(p.models().effort,'high')
  p.update(withLevel('two','low'))
  p.send('follow-up')
  p.reply('session/set_config_option',withLevel('two','high'))
  p.finish()
  p.update(withLevel('one','high'))
  assert.throws(()=>p.send('stale'),/模型已更改/)
  assert.equal(p.requests.length,0)
})

test('ACP explicit effort requires fresh confirmation for the same model and selector', () => {
  for (const bad of [
    {}, null, config('one',flat), withLevel('two','high'), withLevel('one','low'),
    withLevel('one','high',{id:'different'}), withLevel('one','high',{options:[levels[0]]}),
  ]) {
    const p = requested('high')
    p.setup(withLevel('one','low'))
    assert.throws(()=>p.reply('session/set_config_option',bad),/未确认/)
    assert.equal(p.requests.length,0)
  }
  for (const unsupported of [{}, config('two',flat), withLevel('two','low',{options:[levels[0]]})]) {
    const p = requested('high','two')
    p.setup(withLevel('one','high'))
    assert.throws(()=>p.reply('session/set_config_option',unsupported),/不支持/)
    assert.equal(p.requests.length,0)
  }
  const unchanged = requested('high')
  unchanged.setup(withLevel('one','high'))
  unchanged.finish()
})

test('ACP ignores unrelated and ambiguous settings and refuses unsupported or unsafe effort', () => {
  const explicit = withLevel('one','low')
  const last = explicit.configOptions.at(-1)
  for (const options of [
    { category:'speed', id:'reasoning_effort' }, { type:'boolean' }, { id:'mode' },
    { category:['thought_level'] },
    { category:'model_config',id:'context' }, { options:[...levels,levels[0]] },
    { options:[{value:'bad/id'}] }, { options:[] },
  ]) {
    const p = requested('low')
    assert.throws(()=>p.setup(withLevel('one','low',options)),/不支持/)
    assert.equal(p.models().models[0].reasoning,undefined)
    assert.equal(p.requests.length,0)
  }
  const duplicate = requested('high')
  assert.throws(()=>duplicate.setup({configOptions:[...explicit.configOptions,{...last,id:'second'}]}),/不支持/)
  assert.equal(duplicate.requests.length,0)
  for (const effort of ['max','--low','a/b', 'x'.repeat(33), 42, null]) {
    const p = requested(effort)
    assert.throws(()=>p.setup(explicit),/不支持/)
    assert.equal(p.requests.length,0)
  }
})

test('ACP does not carry reasoning across substituted opaque catalog identities', () => {
  const tuple = '["provider","opaque-model"]'
  function opaque(currentValue, name) {
    const data = withLevel(currentValue, 'low')
    data.configOptions[1].options = [flat[0],{value:tuple,name}]
    return data
  }
  const initial = peer()
  initial.setup(opaque(tuple,'First Name'))
  initial.finish()
  const p = requested('high',initial.models().current)
  p.setup(opaque('one','First Name'))
  assert.throws(()=>p.reply('session/set_config_option',opaque(tuple,'Different Name')),/模型已更改/)
  assert.equal(p.requests.length,0)
})

test('ACP legacy model and reasoning evidence expires independently of model list', () => {
  const p = peer()
  const option = withLevel('one','low').configOptions.at(-1)
  p.setup({...legacy('one'), configOptions:[option]})
  p.finish()
  assert.equal(p.models().effort,'low')
  p.update({configOptions:[]})
  assert.deepEqual(p.models(), {current:'one',models:[{id:'one',label:'one'}]})
})

const speedConfig = (currentValue, model = 'one', effort = 'low', overrides = {}) => ({ configOptions:[
  ...withLevel(model,effort).configOptions,
  { category:'speed', currentValue, ...(typeof currentValue === 'boolean'
    ? { id:'fast_mode', type:'boolean' }
    : { id:'speed', type:'select', options:[{value:'default'}, {value:'fast'}] }), ...overrides },
] })
const fastPeer = (fast, effort = '', model = 'one') => peer(model,'session/new',true,effort,fast)

test('ACP effort response cannot overwrite intervening speed or reasoning conflicts', () => {
  const confirmed = speedConfig(false,'one','high')
  const changed = speedConfig(true,'one','high')
  const removed = withLevel('one','high')
  for (const updates of [
    [changed], [changed,confirmed], [removed], [removed,confirmed],
    [speedConfig('default','one','high'),confirmed], [confirmed,speedConfig(false),confirmed],
  ]) {
    const p = fastPeer(false,'high')
    p.setup(speedConfig(false))
    for (const update of updates) p.update(update)
    const before = p.models()
    assert.throws(()=>p.reply('session/set_config_option',confirmed),/已更改/)
    assert.deepEqual(p.models(),before)
    assert.equal(p.requests.length,0)
  }
  const gained = fastPeer(false,'high')
  gained.setup(withLevel('one','low'))
  gained.update(changed)
  gained.update(confirmed)
  assert.throws(()=>gained.reply('session/set_config_option',confirmed),/已更改/)
  assert.equal(gained.requests.length,0)
  const same = fastPeer(false,'high')
  same.setup(speedConfig(false))
  same.update(changed,'unrelated')
  same.update(confirmed)
  same.reply('session/set_config_option',confirmed)
  same.finish()
  const both = fastPeer(true,'high')
  both.setup(speedConfig(false))
  both.update(confirmed)
  both.reply('session/set_config_option',confirmed)
  assert.equal(both.requests[0].params.configId,'fast_mode')
  both.reply('session/set_config_option',changed)
  both.finish()
})

test('ACP advertises boolean support and exposes only the confirmed current model speed', () => {
  const p = peer()
  assert.deepEqual(p.capabilities.session.configOptions.boolean,{})
  p.setup(speedConfig(false))
  assert.equal(p.models().models[0].fast,false)
  assert.ok(!('fast' in p.models().models[1]))
  p.finish()
  p.update(speedConfig(true))
  assert.equal(p.models().models[0].fast,true)
  p.update(speedConfig('default','two'))
  assert.ok(!('fast' in p.models().models[0]))
  assert.equal(p.models().models[1].fast,false)
  p.update(speedConfig('fast','two'))
  assert.equal(p.models().models[1].fast,true)
  p.update(config('two',flat))
  assert.ok(!('fast' in p.models().models[1]))
})

test('ACP enables and disables Fast with the advertised wire type and rechecks subsequent turns', () => {
  for (const [fast,before,after,params] of [
    [true,false,true,{configId:'fast_mode',type:'boolean',value:true}],
    [false,true,false,{configId:'fast_mode',type:'boolean',value:false}],
    [true,'default','fast',{configId:'speed',value:'fast'}],
    [false,'fast','default',{configId:'speed',value:'default'}],
  ]) {
    const p = fastPeer(fast)
    p.setup(speedConfig(before))
    assert.deepEqual(p.requests[0].params,{sessionId:'same',...params})
    p.reply('session/set_config_option',speedConfig(after))
    p.finish()
    p.send('still correct')
    p.finish()
    p.update(speedConfig(before))
    p.send('changed')
    assert.deepEqual(p.requests[0].params,{sessionId:'same',...params})
    p.reply('session/set_config_option',speedConfig(after))
    p.finish()
    p.update(config('one',flat))
    assert.throws(()=>p.send('unsupported'),/不支持快速模式/)
    assert.equal(p.requests.length,0)
  }
})

test('ACP applies model then effort then Fast based on each fresh response', () => {
  const p = fastPeer(true,'high','two')
  p.setup(config('one',flat))
  assert.equal(p.requests[0].params.configId,'engine')
  p.reply('session/set_config_option',withLevel('two','low'))
  assert.equal(p.requests[0].params.configId,'variant')
  p.reply('session/set_config_option',speedConfig('default','two','high'))
  assert.equal(p.requests[0].params.configId,'speed')
  p.reply('session/set_config_option',speedConfig('fast','two','high'))
  p.finish()
  assert.equal(p.models().models[1].fast,true)
  assert.equal(p.models().effort,'high')
  const lost = fastPeer(true,'high')
  lost.setup(speedConfig('fast'))
  assert.throws(()=>lost.reply('session/set_config_option',withLevel('one','high')),/不支持快速模式/)
  assert.equal(lost.requests.length,0)
})

test('ACP never infers Fast from an ambiguous speed, a different control or an unconfirmed model', () => {
  const ambiguous = speedConfig(false)
  ambiguous.configOptions.push({id:'extra',category:'speed',type:'boolean',currentValue:false})
  for (const data of [
    ambiguous, speedConfig(false,'one','low',{id:'ultrafast'}),
    speedConfig(false,'one','low',{category:'mode'}), speedConfig(false,'one','low',{id:'speed'}),
    speedConfig('default','one','low',{options:[{value:'default'},{value:'ultrafast',name:'Fast'}]}),
    speedConfig('default','one','low',{category:'model_config'}),
    speedConfig('default','one','low',{id:'engine'}), speedConfig('unknown'),
    speedConfig('fast','one','low',{options:[{value:'slow'},{value:'fast'}]}),
  ]) {
    const p = fastPeer(false)
    assert.throws(()=>p.setup(data),/不支持快速模式/)
    assert.ok(!('fast' in p.models().models[0]))
    assert.equal(p.requests.length,0)
  }
  const changed = fastPeer(true,'','two')
  changed.setup(speedConfig(true))
  assert.throws(()=>changed.reply('session/set_config_option',{}),/不支持快速模式/)
  assert.equal(changed.requests.length,0)
  for (const fast of [null,'true',1]) {
    const p = fastPeer(fast)
    assert.throws(()=>p.setup(speedConfig(true)),/快速模式设置无效/)
    assert.equal(p.requests.length,0)
  }
})

test('ACP rejects incomplete Fast acknowledgments and intervening model or effort changes', () => {
  for (const ack of [
    null, {}, speedConfig(false), speedConfig(true,'two'), speedConfig(true,'one','high'),
    speedConfig(true,'one','low',{id:'fastMode'}), speedConfig('fast'), withLevel('one','low'),
  ]) {
    const p = fastPeer(true)
    p.setup(speedConfig(false))
    assert.throws(()=>p.reply('session/set_config_option',ack),/未确认/)
    assert.equal(p.requests.length,0)
  }
  for (const conflict of [speedConfig(true,'two'), speedConfig(true,'one','high'), withLevel('one','low'), speedConfig(false)]) {
    const p = fastPeer(true,'low')
    p.setup(speedConfig(false))
    p.update(speedConfig(true))
    p.update(conflict)
    p.update(speedConfig(true))
    assert.throws(()=>p.reply('session/set_config_option',speedConfig(true)),/已更改/)
    assert.equal(p.requests.length,0)
  }
  const same = fastPeer(true)
  same.setup(speedConfig(false))
  same.update(speedConfig(true))
  same.reply('session/set_config_option',speedConfig(true))
  same.finish()
})
