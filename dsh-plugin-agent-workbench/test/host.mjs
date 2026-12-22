import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,mkdirSync,readFileSync,renameSync,rmSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {Workbench} from '../host.mjs'
import {authorize} from '../index.mjs'

test('only requests from the authenticated local desktop owner are admitted',()=>{
  const owner={}
  const connection={admit:()=>({peer:owner}),browserPeer:owner}
  const host='127.0.0.1:3333'
  const req={headers:{host,origin:'http://'+host,'content-type':'application/json','x-dsh-workbench':'1'},
    socket:{remoteAddress:'127.0.0.1'},method:'POST'}
  const web={port:3333,protocol:'http:'}
  assert.ok(authorize(req,web,connection))
  assert.ok(authorize(req,web,{}, {principal:{kind:'owner'}}))
  assert.equal(authorize(req,web,connection,{principal:{kind:'device'}}),false)
  assert.equal(authorize(req,web,connection,null),false)
  const proxy={...req,headers:{...req.headers,origin:undefined,cookie:'dsh-desktop-session='+'a'.repeat(43)}}
  const peer={principal:{kind:'owner'}}
  assert.ok(authorize(proxy,web,connection,peer))
  assert.equal(authorize(proxy,web,connection,{...peer,signal:{aborted:true}}),false)
  assert.equal(authorize(proxy,web,connection),false)
  assert.equal(authorize({...proxy,headers:{...proxy.headers,cookie:''}},web,connection,peer),false)
  assert.equal(authorize({...proxy,headers:{...proxy.headers,origin:'https://example.com'}},web,connection,peer),false)
  assert.equal(authorize({...req,headers:{...req.headers,origin:'null'}},web,connection,{principal:{kind:'owner'}}),false)
  for(const headers of [{origin:'null'},{origin:'https://evil.test'},{host:'evil.test:3333'},{'x-dsh-workbench':''}])
    assert.equal(authorize({...req,headers:{...req.headers,...headers}},web,connection),false)
  assert.equal(authorize({...req,socket:{remoteAddress:'192.168.2.45'}},web,connection),false)
  assert.equal(authorize(req,web,{...connection,admit:()=>({peer:{}})}),false)
  assert.equal(authorize(req,web,{...connection,admit:()=>({rejection:403})}),false)
})

export async function fixture(t) {
  const base=mkdtempSync(join(tmpdir(),'wb-test-'))
  const path=join(base,'demo')
  mkdirSync(path)
  const calls=[]
  const cfg={dir:join(base,'private'),discoverAgents:()=>['codex','claude'].map(id=>({
    id,name:id,command:'/bin/mock',args:[],env:{secret:'sentinel'},chat:true,terminal:true})),
    createChat(options){
      calls.push(options)
      return {send(text){options.text=text},cancel(){options.emit({type:'done'})},
        respond(id,allow){options.verdict={id,allow}},dispose(){options.disposed=true}}
    },createTerminal(options){
      calls.push(options)
      return {write(data){options.emit({type:'pty',text:data})},dispose(){options.disposed=true}}
    }}
  const host=new Workbench(cfg)
  t.after(async()=>{await host.dispose();rmSync(base,{recursive:true,force:true})})
  const call=host.call.bind(host)
  await call('scan')
  const projectId=await call('addProject',{path})
  const open=(agent='codex',mode='chat')=>call('open',{projectId,agent,mode})
  return {host,call,path,open,calls,cfg,projectId}
}

test('two independent agents run in parallel, permissions never cross tabs',async t=>{
  const {call,open,calls}=await fixture(t)
  const a=await open(), b=await open('claude')
  assert.equal(calls.length,0)
  await Promise.all([a,b].map(id=>call('send',{id,text:id})))
  await assert.rejects(call('send',{id:a,text:'duplicate'}))
  calls[0].emit({type:'approval',id:'q',text:'approve?'})
  await assert.rejects(call('respond',{id:b,requestId:'q',allow:true}))
  await assert.rejects(call('respond',{id:a,requestId:'q',allow:1}))
  await call('respond',{id:a,requestId:'q',allow:false})
  await assert.rejects(call('respond',{id:a,requestId:'q',allow:true}))
  assert.deepEqual(calls[0].verdict,{id:'q',allow:false})
  await call('cancel',{id:b})
  const state=await call('sync',{views:[{id:a},{id:b}]})
  assert.deepEqual(state.tabs.map(s=>s.status),['running','idle'])
  assert.doesNotMatch(JSON.stringify(state),/sentinel|\/bin\/mock/)
  assert.equal(state.details[b].items[0].text,b)
  await assert.rejects(call('close',{id:a}))
  await call('close',{id:a,confirm:true})
  calls[0].emit({type:'text',text:'late event'})
  await call('restore',{id:a})
  assert.doesNotMatch(JSON.stringify(await call('sync',{views:[{id:a}]})),/late event/)
})

test('restart restores bounded chat history and native ID without resending or auto-starting',async t=>{
  const {open,call,calls,host,cfg}=await fixture(t)
  const id=await open(), native=randomUUID()
  const text='hello 😀 中断恢复\n'.repeat(3600)
  await call('send',{id,text})
  calls[0].emit({type:'session',id:native})
  calls[0].emit({type:'text',text:'A'})
  calls[0].emit({type:'text',text:'B'})
  await host.dispose()
  const restored=new Workbench(cfg)
  await restored.call('scan')
  const state=await restored.call('sync',{views:[{id}]})
  assert.equal(state.tabs[0].active,false)
  assert.equal(restored.tabs.get(id).items.length,0)
  assert.equal(state.details[id].items[0].text,text)
  assert.equal(state.details[id].items[1].text,'AB')
  assert.equal(state.details[id].items.at(-1).type,'status')
  assert.equal(calls.length,1)
  await restored.call('send',{id,text:'next'})
  assert.equal(calls[1].resumeId,native)
  await restored.dispose()
})

test('a malformed stored transcript cannot block a healthy tab on restart',async t=>{
  const {open,host,cfg,calls}=await fixture(t)
  const broken=await open(), valid=await open('claude')
  const file=host.file(broken)
  await host.dispose()
  const row=JSON.parse(readFileSync(file,'utf8'))
  writeFileSync(file,JSON.stringify({...row,items:[{text:42}]}))
  const restored=new Workbench(cfg)
  t.after(()=>restored.dispose())
  const state=await restored.call('sync',{views:[{id:valid}]})
  assert.deepEqual(state.tabs.map(t=>t.id),[valid])
  assert.equal(calls.length,0)
})

test('same-engine mode switches keep ID, stale terminal input and output are fenced',async t=>{
  const {open,call,calls,host}=await fixture(t)
  const id=await open(), native=randomUUID()
  await call('send',{id,text:'one'})
  calls[0].emit({type:'session',id:native})
  calls[0].emit({type:'done'})
  await call('switch',{id,mode:'terminal'})
  await call('start',{id})
  assert.equal(calls[1].resumeId,native)
  const {generation}=host.tabs.get(id)
  await assert.rejects(call('write',{id,data:'bad',generation:randomUUID()}))
  await call('write',{id,data:'testTTY',generation})
  assert.equal((await call('sync',{views:[{id}]})).details[id].chunk,'testTTY')
  assert.doesNotMatch(readFileSync(host.file(id),'utf8'),/testTTY/)
  await call('switch',{id,mode:'chat',confirm:true})
  assert.equal(calls[1].disposed,true)
  await call('send',{id,text:'two'})
  assert.equal(calls[2].resumeId,native)
})

test('rejects a replaced directory on the next message and any unlisted agent',async t=>{
  const {open,call,path,calls,projectId}=await fixture(t)
  await assert.rejects(open('/bin/sh'))
  const id=await open()
  await call('send',{id,text:'test'})
  calls[0].emit({type:'done'})
  renameSync(path,path+'prev')
  mkdirSync(path)
  await assert.rejects(call('send',{id,text:'no'}))
  await assert.rejects(call('inspect',{projectId,action:'list'}))
  await assert.rejects(call('forget',{projectId}))
})

test('saved session cannot receive stale terminal writes after a host restart',async t=>{
  const {open,call,host,cfg}=await fixture(t)
  const id=await open('codex','terminal')
  await call('start',{id})
  const {generation}=host.tabs.get(id)
  await host.dispose()
  const fresh=new Workbench(cfg)
  await fresh.call('scan')
  await fresh.call('start',{id})
  await assert.rejects(fresh.call('write',{id,data:'unexpected',generation}))
  await assert.rejects(fresh.call('resize',{id,cols:80,rows:25,generation}))
  await fresh.dispose()
})

test('wait for old PTY to exit before starting again',async t=>{
  const {open,call,host}=await fixture(t)
  const id=await open('codex','terminal')
  await call('start',{id})
  const stop=Promise.withResolvers()
  host.tabs.get(id).runtime.dispose=()=>stop.promise
  const close=call('cancel',{id})
  await assert.rejects(call('start',{id}))
  stop.resolve()
  await close
  await call('start',{id})
})

test('disconnected chat runtimes release capacity without losing native id',async t=>{
  const {call,open,calls,host:state}=await fixture(t)
  const first=await open()
  const native=randomUUID()
  for(let i=0;i<25;i++){
    const id=i===0?first:await open()
    await call('send',{id,text:'q'})
    const event=calls.at(-1).emit
    event({type:'session',id:native})
    // The adapter reports no live process once its old process group is gone.
    const runtime=state.tabs.get(id).runtime
    runtime.connected=false
    if(i%2)event({type:'done'})
    else {event({type:'error',text:'bad model'});event({type:'done'})}
  }
  assert.ok((await call('sync')).tabs.every(row=>!row.active))
  await call('send',{id:first,text:'resume'})
  assert.equal(calls.at(-1).resumeId,native)
})

test('idle history stays compact on restore and repeated sync; reopening, rename and append preserve text',async t=>{
  const {host,cfg,open,call,calls}=await fixture(t)
  const id=await open()
  const text='脚本 😀 payload\n'.repeat(3900)
  await call('send',{id,text})
  calls[0].emit({type:'text',text:'reply'})
  calls[0].emit({type:'done'})
  await call('close',{id})
  assert.equal(host.tabs.get(id).items.length,0)
  const restored=new Workbench(cfg)
  t.after(()=>restored.dispose())
  await restored.call('scan')
  const state=await restored.call('sync')
  assert.equal(state.tabs[0].hasHistory,true)
  assert.equal(restored.tabs.get(id).items.length,0)
  await restored.call('restore',{id})
  await restored.call('rename',{id,title:'Renamed'})
  for(let i=0;i<2;i++){
    const {details}=await restored.call('sync',{views:[{id}]})
    assert.equal(details[id].items[0].text,text)
    assert.equal(restored.tabs.get(id).items.length,0)
  }
  await restored.call('send',{id,text:'next'})
  const items=JSON.parse(readFileSync(restored.file(id),'utf8')).items
  assert.deepEqual(items.map(item=>item.text),[text,'reply','next'])
})

test('restored open chats keep private snapshots across sync, file replacement and saves',async t=>{
  const {host,cfg,open}=await fixture(t)
  const id=await open()
  const file=host.file(id)
  const items=[{type:'text',text:'脚本😀 payload\n'.repeat(3900),extra:{tags:['original']}}]
  const row={...JSON.parse(readFileSync(file,'utf8')),items,title:'Original'}
  writeFileSync(file,JSON.stringify(row))
  const restored=new Workbench(cfg)
  t.after(()=>restored.dispose())
  const sync=()=>restored.call('sync',{views:[{id}]})
  const first=await sync()
  assert.equal(restored.tabs.get(id).items.length,0)
  assert.deepEqual(first.details[id].items,items)
  first.tabs[0].title='changed by caller'
  first.details[id].items[0].extra.tags[0]='changed by caller'
  writeFileSync(file,JSON.stringify({...row,items:[{type:'text',text:'changed on disk'}]}))
  const second=await sync()
  assert.equal(second.tabs[0].title,'Original')
  assert.deepEqual(second.details[id].items,items)
  second.tabs.length=0
  assert.equal((await sync()).tabs.length,1)
  await restored.call('rename',{id,title:'Renamed'})
  assert.equal((await sync()).tabs[0].title,'Renamed')
  assert.deepEqual(JSON.parse(readFileSync(file,'utf8')).items,items)
  await restored.call('close',{id})
  assert.deepEqual((await sync()).details,{})
})
