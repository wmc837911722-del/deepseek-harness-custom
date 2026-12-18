import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { primaryModels } from '../engines/model-primary.mjs'

const cwd = process.cwd()
const workspace = join(cwd, 'target project')

// Only a control handshake and read-only requests are accepted. Every response
// includes unrelated data that the renderer must never receive.
const fixture = String.raw`
const assert = require('node:assert/strict')
const { AGENT, CASE, PROJECT, PRIVATE } = process.env
const secret = 'private-sentinel'
const output = frame => console.log(JSON.stringify(frame))
const args = process.argv.slice(1)
const codex = AGENT==='codex'
assert.equal(process.cwd(), PRIVATE)
if (codex) {
  assert.equal(process.env.CODEX_HOME, 'profile')
  assert.deepEqual(args, ['--no-daemon','app-server','--stdio'])
} else {
  assert.equal(process.env.CLAUDE_CONFIG_DIR, 'profile')
  assert.equal(process.env.CLAUDE_CODE_SAFE_MODE, '1')
  for (const flag of ['--safe-mode','--strict-mcp-config','--no-session-persistence']) assert(args.includes(flag))
  assert.equal(args[args.indexOf('--tools')+1], '')
}
console.error(secret)
let step = 0
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const msg = JSON.parse(line)
  const { method, params, id } = msg
  if (CASE === 'invalid') return console.log(secret)
  if (CASE === 'blocked') return
  if (codex) {
    const respond = result => output({id,result:{...result,secret}})
    if (++step===1) { assert.equal(method,'initialize'); return respond({}) }
    if (step===2) return assert.equal(method,'initialized')
    if (step===3) {
      assert.equal(method,'config/read')
      assert.deepEqual(params,{cwd:PROJECT,includeLayers:false})
      const model = CASE==='default' ? null : CASE==='unsafe' ? 'sk-sensitive' : 'selected'
      const model_reasoning_effort = CASE==='mismatch' ? 'elsewhere' : 'high'
      const service_tier=CASE==='fast'?'priority':CASE==='third'?'ultrafast':'default'
      return respond({config:{model,service_tier,model_provider:'target',model_reasoning_effort,env:{secret}}})
    }
    assert.equal(method,'model/list')
    assert.equal(params.modelProvider,'target')
    assert.equal(params.includeHidden,false)
    assert(params.limit>0 && params.limit<=100)
    if (CASE==='legacy') return output({id,error:{message:secret}})
    if (CASE==='endless') return respond({data:[{model:'m'+step}], nextCursor:String(step)})
    if (CASE==='fast'||CASE==='standard'||CASE==='third') return respond({data:[
      {model:'selected',serviceTiers:[{id:'priority',description:secret}]},
      {model:'other',serviceTiers:[{id:'ultrafast'}],additionalSpeedTiers:['fast']},
      {model:'legacy',additionalSpeedTiers:['fast']},
      {model:'basic',serviceTiers:[null,{id:'default'}]}
    ]})
    if (CASE==='effort'||CASE==='mismatch') return respond({data:[
      {model:'selected',defaultReasoningEffort:'LOW',supportedReasoningEfforts:[
        {reasoningEffort:'Low',description:secret},{reasoningEffort:'low'},
        {reasoningEffort:'high'},{reasoningEffort:'persistent'},
        {reasoningEffort:'--invalid'},null,{reasoningEffort:'sk-sensitive'}]},
      {model:'other',defaultReasoningEffort:'low',supportedReasoningEfforts:[{reasoningEffort:'elsewhere'}]},
      {model:'no-effort',defaultReasoningEffort:'low'}
    ]})
    if (step===4) {
      assert.equal(params.cursor,undefined)
      return respond({data:[
        {model:'first',displayName:'First',description:secret},
        {model:'invisible',hidden:true,isDefault:true},
        {model:'listed',id:'not-the-model',displayName:'Listed',isDefault:true},
        {model:'--bad',displayName:secret},{model:'sk-sensitive'},{model:'user@example.org'},null
      ],nextCursor:'opaque'})
    }
    assert.equal(step,5)
    assert.equal(params.cursor,'opaque')
    return respond({data:[
      {model:'listed',displayName:'Duplicate'},
      {model:'selected',displayName:'Selected'},
      {id:'alias',displayName:'bad\nlabel'},
      {model:'clean',displayName:'private@example.org'}
    ],nextCursor:'opaque'})
  }
  const ack = response => output({type:'control_response',response:{
    request_id:msg.request_id,subtype:'success',response:{...response,secret}}})
  assert.equal(msg.type,'control_request')
  assert.equal(msg.request.subtype,['initialize','get_settings'][step++])
  if (CASE==='fast'||CASE==='optin') {
    if(step===1)return ack({models:[
      {value:'default',resolvedModel:'primary',supportsFastMode:true},
      {value:'alias',resolvedModel:'primary',supportsFastMode:true},
      {value:'other',supportsFastMode:false}
    ]})
    return ack({applied:{model:'alias'},effective:{fastMode:true,fastModePerSessionOptIn:CASE==='optin'}})
  }
  if (step===1 && CASE==='effort') return ack({models:[
    {value:'default',resolvedModel:'provider-version[1m]',supportsEffort:true,supportedEffortLevels:['low','High','HIGH','--bad']},
    {value:'unsupported',supportsEffort:false,supportedEffortLevels:['low']},
    {value:'no-list',supportsEffort:true}
  ]})
  if (step===1) return ack({models:[
    {value:'default',resolvedModel:'provider-version[1m]',displayName:'Default'},
    {value:'a',resolvedModel:'provider-a',displayName:'Actual A'},
    {value:'b',resolvedModel:'provider-a',displayName:'Actual A'},
    {value:'--bad',displayName:secret},
    {value:'simple',displayName:'Simple'},
    {value:'hidden',hidden:true},
    null
  ],account:{name:secret}})
  if (CASE==='legacy') return output({type:'control_response', response:{
    request_id:msg.request_id,subtype:'error',error:secret}})
  ack({applied:{model:CASE==='alias'?'b':'provider-version[1m]',effort:'high'},effective:{env:{secret}}})
})
`
const entry = (id, scenario='normal') => ({
  id, command:process.execPath,args:['-e',fixture,'--'],
  env:{ AGENT:id, CASE:scenario, PROJECT:workspace, PRIVATE:cwd, [id==='codex'?'CODEX_HOME':'CLAUDE_CONFIG_DIR']:'profile' },
})
const query = (id, scenario, signal) => primaryModels(entry(id,scenario),{cwd,workspace,signal})

test('Codex selects the project configuration before the listed default and follows distinct cursors', async () => {
  const result = await query('codex')
  assert.deepEqual(result, { current:'selected', models:[
    {id:'first',label:'First'}, {id:'listed',label:'Listed'}, {id:'selected',label:'Selected'},
    {id:'alias',label:'alias'}, {id:'clean',label:'clean'},
  ] })
  assert.equal((await query('codex','default')).current,'listed')
  assert.equal((await query('codex','unsafe')).current,'')
  assert.deepEqual(await query('codex','legacy'),{current:'selected',models:[]})
  assert.equal((await query('codex','endless')).models.length,4)
})

test('Fast is bound to advertised priority, respecting standard config and keeping other speeds separate',async()=>{
  for(const scenario of ['fast','standard','third']){
    const fast=scenario==='third'?null:scenario==='fast'
    assert.deepEqual(await query('codex',scenario),{current:'selected',models:[
      {id:'selected',label:'selected',fast},
      {id:'other',label:'other'},
      {id:'legacy',label:'legacy',fast},
      {id:'basic',label:'basic'}
    ]})
  }
})

test('Claude resolves aliased identities, deduplicates choices and does not infer the current model from position', async () => {
  const result = await query('claude')
  assert.deepEqual(result, {current:'provider-version[1m]',models:[
    {id:'provider-version[1m]',label:'provider-version[1m]'},
    {id:'provider-a',label:'Actual A'}, {id:'simple',label:'Simple'},
  ]})
  assert.equal((await query('claude','alias')).current,'provider-a')
  assert.deepEqual(await query('claude','legacy'),{...result,current:''})
})

test('Codex uses only advertised choices, keeps the model default separate from the active effort', async () => {
  const result = await query('codex','effort')
  assert.deepEqual(result,{current:'selected',effort:'high',models:[
    {id:'selected',label:'selected',reasoning:{efforts:[
      {id:'low',name:'Low'}, {id:'high',name:'high'}, {id:'persistent',name:'persistent'},
    ],defaultEffort:'low'}},
    {id:'other',label:'other',reasoning:{efforts:[{id:'elsewhere',name:'elsewhere'}]}},
    {id:'no-effort',label:'no-effort'},
  ]})
  assert.equal((await query('codex','mismatch')).effort,undefined)
})

test('Claude Fast is per supported resolved model and respects session opt-in',async()=>{
  for(const scenario of ['fast','optin']){
    assert.deepEqual(await query('claude',scenario),{current:'primary',models:[
      {id:'primary',label:'primary',fast:scenario==='fast'},{id:'other',label:'other'}
    ]})
  }
})

test('Claude honors supportedEffortLevels and applied.effort without inferring defaults', async () => {
  assert.deepEqual(await query('claude','effort'),{current:'provider-version[1m]',effort:'high',models:[
    {id:'provider-version[1m]',label:'provider-version[1m]',reasoning:{
      efforts:[{id:'low',name:'low'}, {id:'high',name:'High'}],
    }},
    {id:'unsupported',label:'unsupported'},
    {id:'no-list',label:'no-list'},
  ]})
})

test('malformed responses, unsupported providers, invalid launch parameters and cancellations fail closed', async () => {
  const message = {message:'暂时无法读取 CLI 模型'}
  for (const id of ['codex','claude']) {
    await assert.rejects(query(id,'invalid'),message)
    await assert.rejects(query(id,'blocked',AbortSignal.timeout(60)),message)
    await assert.rejects(query(id,'blocked',AbortSignal.abort()),message)
    await assert.rejects(primaryModels(entry(id),{cwd,workspace:'relative'}),message)
  }
  await assert.rejects(query('other'),message)
})
