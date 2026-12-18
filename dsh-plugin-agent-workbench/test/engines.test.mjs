import test from 'node:test'
import assert from 'node:assert/strict'
import { once, EventEmitter } from 'node:events'
import { createChat } from '../engines/index.mjs'
import { codex } from '../engines/codex.mjs'
import { claude } from '../engines/claude.mjs'

// The same three native transports run against local stdio fakes. The fakes
// have no credentials, model or network. A bad protocol causes a failing exit.
const fake = String.raw`
const assert = require('node:assert/strict')
const emit = data => console.log(JSON.stringify(data))
const argv = process.argv.slice(1)
const id = '92883b93-b309-43aa-93ae-d7f95443f95f'
const test = process.env.SCENARIO
if (test==='slow') { process.on('SIGTERM',()=>{}); setInterval(()=>{},1000) }
const cli = process.env.AGENT
const start = {dsh: ['--profile','acp'], opencode: ['acp'], codebuddy: ['--acp'], workbuddy: ['--acp'], gemini: ['--acp']}
if (cli in start) assert.deepEqual(argv, start[cli])
assert.equal(argv.some(x => x.includes('dangerously')), false)
let message, reqId, num=0
function codex(method, extra) {
  emit({method, params:{threadId:id, turnId:'t'+num, ...extra}})
}
function done(text) {
  if (cli==='claude') {
    emit({type:'stream_event',event:{delta:{type:'text_delta',text}}})
    emit({type:'assistant',message:{content:[{type:'text',text}]}})
    emit({type:'result',result:text,subtype:'success',session_id:id})
  } else if(cli==='codex') {
    codex('item/agentMessage/delta',{itemId:'a',delta:text})
    codex('item/completed',{item:{id:'a',type:'agentMessage',text}})
    codex('turn/completed',{turn:{id:'t'+num, status:'completed'}})
  } else {
    emit({method:'session/update',params:{sessionId:id,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text}}}})
    emit({id:reqId,result:{stopReason:'end_turn'}})
  }
}
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
  const m = JSON.parse(line)
  const ack = result => emit({id:m.id,result})
  if (test==='crash') {console.error('private-stderr');process.exit(8)}
  if (test==='broken') {console.log('oops');return}
  if (test==='rpc-error') return emit({id:m.id,error:{code:-1,message:'bad model'}})
  if (test==='wait') return
  if (m.type==='control_request') {
    if (m.request.subtype==='interrupt') return done('late')
    if (test.startsWith('claude-speed-')){
      const ok=response=>emit({type:'control_response',response:{subtype:'success',request_id:m.request_id,response}})
      const expected=test!=='claude-speed-off'
      if(m.request.subtype==='initialize')return ok({models:[{value:'alias',resolvedModel:'demo',supportsFastMode:test!=='claude-speed-na'}]})
      if(m.request.subtype==='apply_flag_settings'){
        assert.deepEqual(m.request.settings,{fastMode:expected})
        return ok()
      }
      assert.equal(m.request.subtype,'get_settings')
      return ok({applied:{model:test==='claude-speed-drift'?'other':'alias'},
        effective:{fastMode:test==='claude-speed-mismatch'?!expected:expected}})
    }
    assert(argv.includes('--permission-prompt-tool'))
    assert(argv.includes('stdio'))
    assert.equal(argv[argv.indexOf('--model')+1],'demo')
    if (test==='effort') assert.equal(argv[argv.indexOf('--effort')+1],'high')
    else assert(!argv.includes('--effort'))
    if (test==='resume') assert(argv.includes(id))
    return emit({type:'control_response',response:{subtype:'success',request_id:m.request_id,response:{}}})
  }
  if (m.method==='initialize') return ack({protocolVersion:1,agentCapabilities:{loadSession:test!=='no-load'}})
  if (m.method==='initialized') return
  if (m.method==='thread/start' || m.method==='thread/resume') {
    assert.equal(m.params.model,'demo')
    assert.equal(m.params.effort,undefined)
    if(test.startsWith('speed-')){
      const expected=['speed-default','speed-no-tier'].includes(test)?'default':'priority'
      assert.equal(m.params.serviceTier,expected)
      if(test==='speed-no-tier')return ack({thread:{id},model:'demo'})
      if(test==='speed-no-model')return ack({thread:{id},serviceTier:expected})
      return ack({thread:{id},model:'demo',serviceTier:test==='speed-mismatch'?null:expected})
    }
    assert.equal(m.params.serviceTier,undefined)
    assert.equal(m.params.approvalPolicy,'on-request')
    if (test.startsWith('readonly-')) {
      assert.equal(m.params.sandbox,'read-only')
      const resume = test==='readonly-resume'
      assert.equal(m.method,resume?'thread/resume':'thread/start')
      assert.equal(m.params.threadId,resume?id:undefined)
      const type = test==='readonly-write'?'workspaceWrite':test==='readonly-danger'?'dangerFullAccess':'readOnly'
      return ack({thread:{id},approvalPolicy:test==='readonly-never'?'never':'on-request',
        sandbox:test==='readonly-missing'?undefined:{type}})
    }
    assert.equal(m.params.sandbox,'workspace-write')
    if(test==='resume') assert.equal(m.params.threadId,id)
    return ack({thread:{id:test==='wrong'?'wrong':id}})
  }
  if (m.method==='session/load' || m.method==='session/new') {
    if(test==='resume') {
      assert.equal(m.params.sessionId,id)
      emit({method:'session/update',params:{sessionId:id,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'old'}}}})
    }
    return ack({sessionId:id,configOptions:[{id:'model',type:'select',options:[{group:'DS',options:[{name:'demo',value:'opaque'}]}]}]})
  }
  if(m.method==='session/set_config_option'){
    assert.equal(m.params.value,'opaque')
    return ack({})
  }
  if (m.type==='control_response') return done(m.response.response.behavior)
  if (m.id===222) {
    if (cli==='codex') return done(m.result.decision)
    return done(m.result.outcome.optionId||'cancelled')
  }
  if(m.method==='turn/interrupt' || m.method==='session/cancel') return done('late')
  reqId=m.id
  num++
  if (cli==='codex') {
    assert.equal(m.params.model,'demo')
    assert.equal(m.params.effort,test==='effort'?'persistent':undefined)
    assert.equal(m.params.serviceTierForTurn,test.startsWith('speed-')?
      test==='speed-default'?'default':'priority':undefined)
    message=m.params.input[0].text
    emit({method:'item/agentMessage/delta', params:{threadId:id,turnId:'other',delta:'leak'}})
    if (test==='early') {done(message);return ack({turn:{id:'t'+num}})}
    ack({turn:{id:'t'+num}})
    if(test==='readonly-command'||test==='readonly-file') return emit({
      method:test==='readonly-command'?'item/commandExecution/requestApproval':'item/fileChange/requestApproval',
      id:222,params:{threadId:id,turnId:'t'+num,command:'ls',changes:[{path:'example'}]}
    })
    if (test==='revoke' || test==='oversize') {
      emit({method:'item/commandExecution/requestApproval',id:222,params:{threadId:id,turnId:'t'+num,command:test==='revoke'?'ls':'x'.repeat(10001)}})
      if (test==='revoke') {
        codex('serverRequest/resolved',{requestId:222})
        setTimeout(()=>done('withdrawn'),50)
      }
      return
    }
    if(test==='approval') return emit({method:'item/commandExecution/requestApproval',id:222,params:{threadId:id,turnId:'t'+num,command:'ls'}})
  } else if (cli==='claude') {
    message=m.message.content
    emit({type:'system',subtype:'init',session_id:id})
    if(test==='approval') return emit({type:'control_request',request_id:'222',request:{subtype:'can_use_tool',tool_name:'Bash',input:{command:'ls'}}})
  } else {
    message=m.params.prompt[0].text
    if(test==='slow'&&message==='hold') return emit({method:'session/update',params:{sessionId:id,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:String(process.pid)}}}})
    if(test==='approval'||test==='persist') {
      emit({method:'session/update',params:{sessionId:id,update:{sessionUpdate:'tool_call',title:'Bash',toolCallId:'c',rawInput:{command:'ls'}}}})
      const options=[{optionId:'no',kind:'reject_once'},{optionId:'always',kind:'allow_always'}]
      if(test!=='persist') options.push({optionId:'ok',kind:'allow_once'})
      return emit({id:222,method:'session/request_permission',params:{sessionId:id,toolCall:{toolCallId:'c'},options}})
    }
  }
  done(message)
  if(test==='exit') process.stdin.destroy()
})
`

const uuid = '92883b93-b309-43aa-93ae-d7f95443f95f'
function setup(t, agent, scenario = 'normal', additional = {}) {
  const events = []
  const updates = new EventEmitter()
  const chat = createChat({
    agent, model: 'demo', command: process.execPath, cwd: process.cwd(), args: ['-e',fake,'--'],
    env: { AGENT: agent, SCENARIO: scenario },
    emit(event) { events.push(event); updates.emit('event') },
    ...additional,
  })
  t.after(() => chat.dispose())
  async function wait(type, count=1) {
    const signal = AbortSignal.timeout(4000)
    while (events.filter(e => e.type === type).length < count) {
      if (!['done','status'].includes(type) && events.at(-1)?.type === 'done') assert.fail(JSON.stringify(events))
      await once(updates,'event',{signal})
    }
    return events.findLast(e => e.type === type)
  }
  return { chat, events, wait }
}
for (const [agent, allow, deny] of [['codex','accept','decline'],['claude','allow','deny'],['dsh','ok','no']]) {
  test(agent+' native resume and two turns preserve text, omit replay, no shell argument parsing',async t=>{
    const {chat,events,wait}=setup(t,agent,'resume',{resumeId:uuid})
    chat.send('--not-a-flag 中文')
    assert.throws(()=>chat.send('busy'))
    await wait('done')
    chat.send('第二轮')
    await wait('done',2)
    assert.deepEqual(events.map(e=>e.text||e.type),['--not-a-flag 中文','done','第二轮','done'])
  })
  test(agent+' only explicit boolean true approves once',async t=>{
    const a=setup(t,agent,'approval')
    const b=setup(t,agent,'approval')
    a.chat.send('a')
    b.chat.send('b')
    const p=await a.wait('approval')
    const q=await b.wait('approval')
    assert.match(p.text,/ls/)
    assert.throws(()=>b.chat.respond(p.id,true))
    a.chat.respond(p.id,true)
    assert.throws(()=>a.chat.respond(p.id,true))
    b.chat.respond(q.id,'true')
    await Promise.all([a.wait('done'),b.wait('done')])
    assert.equal(a.events.find(e=>e.type==='text')?.text,allow)
    assert.equal(b.events.find(e=>e.type==='text')?.text,deny)
  })
  test(agent+' cancellation invalidates approval and ignores late completions',async t=>{
    const {chat,events,wait}=setup(t,agent,'approval')
    chat.send('q')
    const p=await wait('approval')
    chat.cancel()
    assert.throws(()=>chat.respond(p.id,true))
    await wait('done')
    chat.dispose()
    assert.equal(events.filter(e=>e.type==='done').length,1)
    assert.equal(events.some(e=>e.type==='text'),false)
  })
}
for (const [agent,effort] of [['codex','persistent'],['claude','high']]) {
  test(agent+' sends the chosen effort through the native protocol and retains it on later turns',async t=>{
    const {chat,events,wait}=setup(t,agent,'effort',{effort,resumeId:uuid})
    chat.send('one')
    await wait('done')
    chat.send('two')
    await wait('done',2)
    assert.deepEqual(events.map(e=>e.text||e.type),['one','done','two','done'])
  })
}
for(const fast of [true,false])test('Codex applies fast='+fast+' on start or resume and every turn',async t=>{
  const {chat,events,wait}=setup(t,'codex',fast?'speed-priority':'speed-default',{fast,resumeId:fast?uuid:undefined})
  chat.send('one')
  await wait('done')
  chat.send('two')
  await wait('done',2)
  assert.deepEqual(events.filter(e=>e.type==='text').map(e=>e.text),['one','two'])
})
for(const scenario of ['speed-no-tier','speed-no-model','speed-mismatch'])
test('Codex refuses invalid speed or incomplete confirmation before prompting: '+scenario,async t=>{
  assert.throws(()=>codex({},{model:'demo',fast:'true'}),/快速模式/)
  const {chat,events,wait}=setup(t,'codex',scenario,{fast:scenario!=='speed-no-tier'})
  chat.send('blocked')
  await wait('done')
  assert.match(events.find(e=>e.type==='error').text,/速度/)
  assert.ok(!events.some(e=>e.type==='text'))
})

for(const mode of ['on','off','mismatch','drift','na']){
  test('Claude session-only fast mode validates capabilities and readback: '+mode,async t=>{
    const {chat,events,wait}=setup(t,'claude','claude-speed-'+mode,{fast:mode!=='off'})
    chat.send('one')
    await wait('done')
    if(['on','off'].includes(mode)){
      chat.send('two')
      await wait('done',2)
      assert.deepEqual(events.filter(e=>e.type==='text').map(e=>e.text),['one','two'])
    }else{
      assert.match(events.find(e=>e.type==='error').text,/阻止发送/)
      assert.ok(!events.some(e=>e.type==='text'))
    }
  })
}
test('primary CLI adapters reject effort arguments that could inject flags or commands',()=>{
  for (const adapter of [codex,claude]) {
    for (const effort of ['--help','high --model another','high;rm','HIGH',['low'],true]) {
      assert.throws(()=>adapter({},{model:'demo',effort}),/推理等级/)
    }
  }
})
test('Codex confirms the read-only sandbox before starting or resuming a turn',async t=>{
  for (const mode of ['start','resume']) {
    const {chat,events,wait}=setup(t,'codex','readonly-'+mode,{readOnly:true,resumeId:mode==='resume'?uuid:undefined})
    chat.send('question')
    await wait('done')
    assert.equal(events.find(e=>e.type==='text')?.text,'question')
  }
  assert.throws(()=>codex({},{readOnly:'false'}),/权限/)
})
test('Codex refuses a missing, writable or unrestricted read-only receipt before creating any turn',async t=>{
  for (const mode of ['missing','write','danger','never']) {
    const {chat,events,wait}=setup(t,'codex','readonly-'+mode,{readOnly:true})
    chat.send('blocked')
    await wait('done')
    assert.deepEqual(events.map(e=>e.type),['error','done'])
    assert.match(events[0].text,/已阻止发送/)
  }
})
test('read-only Codex declines one-time command and file sandbox exceptions',async t=>{
  for (const mode of ['command','file']) {
    const {chat,events,wait}=setup(t,'codex','readonly-'+mode,{readOnly:true})
    chat.send('question')
    await wait('done')
    assert.equal(events.some(e=>e.type==='approval'),false)
    assert.equal(events.find(e=>e.type==='text')?.text,'decline')
  }
})
for (const agent of ['gemini','opencode','codebuddy','workbuddy']) {
  test(agent+' ACP launches with expected arguments and refuses persistent approval',async t=>{
    const {chat,events,wait}=setup(t,agent,'persist')
    chat.send('test')
    await wait('done')
    assert.equal(events.find(e=>e.type==='text')?.text,'no')
  })
}
test('do not release a cancelled turn until a stubborn CLI exits',async t=>{
  const {chat,wait}=setup(t,'dsh','slow')
  chat.send('hold')
  const pid=Number((await wait('text')).text)
  assert.ok(Number.isSafeInteger(pid) && pid>1)
  chat.cancel()
  assert.throws(()=>chat.send('too early'))
  await wait('done')
  assert.throws(()=>process.kill(pid,0),{code:'ESRCH'})
  chat.send('next')
  await wait('done',2)
})

test('reject unsafe model or session ids; dispose before handshake settles exactly once', async t=>{
  assert.throws(()=>setup(t,'claude','normal',{model:'--unsafe'}))
  assert.throws(()=>setup(t,'codex','normal',{resumeId:'--unsafe'}))
  const {chat,events}=setup(t,'claude','wait')
  chat.send('q')
  chat.cancel()
  await chat.dispose()
  assert.equal(events.filter(e=>e.type==='done').length,1)
  assert.throws(()=>chat.send('after'))
})
for (const scenario of ['crash','broken','wrong','no-load','rpc-error']) {
  test(scenario+' fails without retries, sending private stderr, or starting a new thread',async t=>{
    const {chat,events,wait}=setup(t,scenario==='no-load'?'dsh':'codex',scenario,{resumeId:uuid})
    chat.send('q')
    await wait('done')
    assert.deepEqual(events.map(e=>e.type),['error','done'])
    assert.doesNotMatch(events[0].text,/private-stderr/)
  })
}
test('Codex handles streamed events arriving ahead of turn/start response',async t=>{
  const {chat,events,wait}=setup(t,'codex','early')
  chat.send('early text')
  await wait('done')
  assert.deepEqual(events.map(e=>e.type),['session','text','done'])
  assert.equal(events[1].text,'early text')
})
test('expired server request revokes its UI approval immediately',async t=>{
  const {chat,events,wait}=setup(t,'codex','revoke')
  chat.send('q')
  const expired=await wait('revoked')
  assert.equal(expired.id,events.find(e=>e.type==='approval').id)
  assert.throws(()=>chat.respond(expired.id,true))
  await wait('done')
  assert.equal(events.find(e=>e.type==='text').text,'withdrawn')
})
test('an oversized request cannot be approved using a truncated display',async t=>{
  const {chat,events,wait}=setup(t,'codex','oversize')
  chat.send('q')
  await wait('done')
  assert.equal(events.some(e=>e.type==='approval'),false)
  assert.equal(events.find(e=>e.type==='text').text,'decline')
})
test('idle disconnect reports status without replaying output or ending twice',async t=>{
  const {chat,events,wait}=setup(t,'codex','exit')
  chat.send('q')
  await wait('done')
  await wait('status')
  assert.deepEqual(events.map(e=>e.type),['session','text','done','status'])
  assert.match(events.at(-1).text,/断开/)
})
test('missing binary settles once without retry',async t=>{
  const {chat,events,wait}=setup(t,'codex','normal',{command:process.platform==='win32'?'C:\\missing-workbench-test\\missing.exe':'/definitely/missing/dsh-workbench-cli'})
  chat.send('q')
  await wait('done')
  assert.deepEqual(events.map(e=>e.type),['error','done'])
})
