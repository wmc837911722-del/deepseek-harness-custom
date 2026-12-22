import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'
import { JSDOM } from 'jsdom'
import React, { act, createElement as el } from 'react'
import * as ReactDOM from 'react-dom'
import { buildClient } from '../build.mjs'
import { accountStore } from '../ui/account-store.js'
import { useFeed } from '../ui/feed.js'

async function screen(t) {
  const {window}=new JSDOM('<div id="root"></div>',{url:'http://localhost/',pretendToBeVisual:true})
  Object.assign(globalThis,{window,document:window.document,IS_REACT_ACT_ENVIRONMENT:true})
  const {createRoot}=await import('react-dom/client')
  const root=createRoot(document.getElementById('root'))
  t.after(()=>{act(()=>root.unmount());window.close()})
  function visible(show){
    Object.defineProperty(document,'visibilityState',{value:show?'visible':'hidden',configurable:true})
    document.dispatchEvent(new window.Event('visibilitychange'))
  }
  return {root,visible}
}

test('packaged desktop factory mounts xterm only on demand and releases its styles and observers',async t=>{
  const {root,visible}=await screen(t)
  let loader,canvases=0
  const history=[...Array.from({length:55},(_,i)=>({type:'user',text:'history '+i})),
    {type:'tool',text:'summary\ntool details'},{type:'text',text:'hello'}]
  const slots={},calls=[],observers=new Set()
  window.__ModuleLoader__={load:value=>{loader=value}}
  window.HTMLCanvasElement.prototype.getContext=()=>{canvases++;return null}
  window.matchMedia=()=>({matches:false,addListener(){},removeListener(){},addEventListener(){},removeEventListener(){}})
  window.ResizeObserver=class{
    observe(){observers.add(this)}
    disconnect(){observers.delete(this)}
  }
  const tabs=['chat','terminal'].map(mode=>({
    id:mode,projectId:'p',open:true,mode,title:mode,agent:'shell',active:mode==='terminal',status:'idle'
  }))
  const fetch=async (url,{body})=>{
    assert.equal(url,'/__dsh_agent_workbench')
    const {method,params}=JSON.parse(body)
    calls.push(method)
    const value=method==='sync'?{
      instance:'test',serial:1,projects:[{id:'p',name:'project',path:'/test'}],agents:[],tabs,
      details:Object.fromEntries(params.views.map(({id})=>[id,id==='terminal'?
        {generation:'pty',rev:1,chunk:'hello',end:5}:{items:history,rev:1}]))
    }:true
    return {ok:true,json:async()=>({value})}
  }
  runInNewContext(await buildClient(),{
    window,self:window,document,navigator:window.navigator,fetch,AbortSignal,console,queueMicrotask,
    setTimeout,clearTimeout,setInterval,clearInterval,ResizeObserver:window.ResizeObserver,
    localStorage:window.localStorage,sessionStorage:window.sessionStorage
  },{contextCodeGeneration:{strings:false,wasm:false}})
  assert.equal(loader.id,'dsh-plugin-agent-workbench')
  const app=loader.factory(name=>{
    if(name==='react')return React
    if(name==='react-dom')return ReactDOM
    assert.equal(name,'@deepseek-ai/dsh-client-ui-primitives/client')
    return {Menu:()=>null}
  })
  app.apply({
    get:name=>name==='remote'?{$host:{isLoopback:true}}:undefined,
    slots:{inject:(_,cb)=>cb(),register:({name},c)=>{slots[name]=c}}
  })
  const mount=panel=>act(async()=>root.render(el(React.Fragment,null,
    el(slots['shell.overlay']),panel?el(slots.main):el(slots['conversation.hero.options'],{
      sessionId:'not-retained',useSessionRetainInfo:select=>select({retainedBy:{mainView:0}})
    }))))
  const css=()=>Array.from(document.querySelectorAll('style'),s=>s.textContent).join('')
  await mount(false)
  assert.deepEqual(calls,[])
  assert.match(css(),/\.wb-ac-footer/)
  assert.match(css(),/\.wb-choice/)
  assert.doesNotMatch(css(),/\.wb-body|\.xterm-screen/)
  await mount(true)
  assert.ok(document.querySelector('.wb-answer'))
  assert.equal(document.querySelectorAll('.wb-post.user').length,46)
  const earlier=document.querySelector('.wb-feed button')
  assert.match(earlier.textContent,/较早的 9 条消息/)
  await act(async()=>earlier.click())
  assert.equal(document.querySelectorAll('.wb-post.user').length,55)
  const tool=document.querySelector('.wb-tool')
  assert.equal(tool.querySelector('pre'),null)
  const toggle=()=>act(async()=>{
    tool.open=!tool.open
    await new Promise(resolve=>setTimeout(resolve,5))
  })
  await toggle()
  assert.match(tool.querySelector('pre').textContent,/tool details/)
  await toggle()
  assert.equal(tool.querySelector('pre'),null)
  await act(async()=>visible(false))
  assert.equal(document.querySelector('.wb-tool'),tool)
  await act(async()=>visible(true))
  assert.equal(document.querySelectorAll('.wb-post.user').length,55)
  assert.match(css(),/\.wb-body/)
  assert.doesNotMatch(css(),/\.xterm-screen/)
  assert.equal(canvases,0,'chat pane must not initialize the terminal library')
  const select=label=>act(async()=>document.querySelector('[title^="'+label+' ·"]').click())
  await select('terminal')
  assert.ok(document.querySelector('.wb-tty .xterm-screen'))
  assert.ok(canvases>0)
  assert.match(css(),/\.xterm-screen/)
  await select('chat')
  assert.equal(document.querySelector('.wb-tty'),null)
  assert.doesNotMatch(css(),/\.xterm-screen/)
  await mount(false)
  assert.equal(observers.size,0)
  assert.doesNotMatch(css(),/\.wb-body|\.xterm-screen/)
  assert.ok(calls.every(method=>['scan','sync','resize'].includes(method)))
})

test('inactive account surfaces release the refresh timer and still revoke login evidence',async t=>{
  const {visible}=await screen(t)
  let probes=0,allowed=true,observe
  const timers=new Set()
  window.setTimeout=(fn,ms)=>{assert.equal(ms,120000);timers.add(fn);return fn}
  window.clearTimeout=id=>timers.delete(id)
  const provider={id:'codex',available:true,active:'system',profiles:[{id:'system'}]}
  const store=accountStore({
    allowed:()=>allowed,observeHost:fn=>{observe=fn;return ()=>{observe=null}},
    async rpc(method){
      if(method==='accountList')return {providers:[provider]}
      probes++
      return {state:'connected'}
    }
  })
  visible(false)
  const stop=store.subscribe(()=>{})
  const settle=()=>new Promise(resolve=>setImmediate(resolve))
  await settle()
  assert.equal(probes,0)
  assert.equal(timers.size,0)
  visible(true)
  await settle()
  assert.equal(probes,1)
  assert.ok(store.valid(provider))
  assert.equal(timers.size,1)
  visible(false)
  assert.equal(timers.size,0)
  allowed=false
  observe()
  allowed=true
  assert.equal(store.valid(provider),false)
  visible(true)
  await settle()
  assert.equal(probes,2)
  stop()
  visible(true)
  assert.equal(timers.size,0)
  assert.equal(observe,null)
})

test('feed drops hidden pane data, ignores stale deltas, pauses idle sync and keeps mounted PTYs live',async t=>{
  const {root,visible}=await screen(t)
  t.mock.timers.enable({apis:['setTimeout']})
  const calls=[],tabs=[{id:'a',mode:'terminal',active:true,open:true},{id:'b',mode:'chat',open:true}]
  let feed,gate,scans=0
  async function rpc(method,{views}={}){
    if(method==='scan'){scans++;return}
    calls.push(views)
    if(gate)return gate.promise
    return {instance:'host',serial:1,tabs,details:Object.fromEntries(views.map(({id})=>[id,id==='a'?
      {generation:'g',rev:1,chunk:'hello',end:5}:{items:[{text:'chat'}],rev:1}]))}
  }
  function View({panes}){feed=useFeed(rpc,panes);return null}
  const show=(...panes)=>act(async()=>root.render(el(View,{panes})))
  const tick=ms=>act(async()=>t.mock.timers.tick(ms))
  visible(false)
  await show('b')
  assert.equal(scans,0)
  await act(async()=>visible(true))
  assert.equal(scans,1)
  assert.equal(calls.length,1)
  assert.ok(feed.board.details.b)
  await act(async()=>visible(false))
  await tick(10000)
  assert.equal(calls.length,1)
  await act(async()=>visible(true))
  assert.equal(calls.length,2)
  assert.equal(scans,1)
  await show('a')
  assert.deepEqual(Object.keys(feed.board.details),['a'])
  await act(async()=>visible(false))
  const prior=calls.length
  await tick(85)
  assert.equal(calls.length,prior+1)
  await act(async()=>visible(true))
  gate=Promise.withResolvers()
  await act(async()=>{feed.refresh()})
  await show('b')
  await show('a')
  assert.deepEqual(feed.board.details,{})
  await act(async()=>{
    gate.resolve({instance:'host',serial:2,details:{a:{generation:'g',rev:2,chunk:'!',end:6}}})
    gate=null
  })
  assert.deepEqual(feed.board.details,{})
  await tick(0)
  assert.equal(calls.at(-1)[0].rev,undefined)
  assert.equal(calls.at(-1)[0].end,undefined)
  assert.equal(feed.board.details.a.content,'hello')
  await act(async()=>root.render(null))
  const stopped=calls.length
  visible(true)
  await tick(10000)
  assert.equal(calls.length,stopped)
})

for (const busy of [false,true]) test('hidden PTY start refresh survives '+(busy?'an older sync and pane switches':'minimizing before start completes'),async t=>{
  const {root,visible}=await screen(t)
  t.mock.timers.enable({apis:['setTimeout']})
  let feed,active=false,gate
  const calls=[]
  async function rpc(method,{views}={}){
    if(method==='scan')return
    calls.push(views.map(v=>v.id))
    const frame={instance:'host',serial:calls.length,details:{},
      tabs:[{id:'a',mode:'terminal',open:true,active},{id:'b',mode:'chat',open:true}]}
    if(gate)await gate.promise
    return frame
  }
  function View({id}){feed=useFeed(rpc,[id]);return null}
  const show=id=>act(async()=>root.render(el(View,{id})))
  const tick=ms=>act(async()=>t.mock.timers.tick(ms))
  await show('a')
  assert.equal(feed.board.tabs[0].active,false)
  if(busy){
    gate=Promise.withResolvers()
    await tick(950) // old inactive frame in flight before start completes
  }
  await act(async()=>visible(false))
  const prior=calls.length
  active=true
  await act(async()=>{feed.refresh()})
  if(busy){
    assert.equal(calls.length,prior,'must not overlap sync requests')
    await act(async()=>gate.resolve())
    gate=Promise.withResolvers()
    await tick(0)
    assert.equal(calls.length,prior+1)
    await show('b')
    await show('a')
    await act(async()=>{gate.resolve();gate=null})
    assert.equal(feed.board.tabs[0].active,false,'stale forced frame must not be applied')
    await tick(0)
  }
  assert.equal(calls.length,prior+(busy?2:1))
  assert.deepEqual(calls.at(-1),['a'])
  assert.equal(feed.board.tabs[0].active,true)
  const live=calls.length
  await tick(85)
  assert.equal(calls.length,live+1,'mounted PTY must keep receiving cursor queries')
  active=false
  await act(async()=>{feed.refresh()})
  const stopped=calls.length
  await tick(10000)
  assert.equal(calls.length,stopped,'hidden inactive PTY must return to idle')
})

for(const mode of ['terminal','chat']) test('hidden '+mode+' refresh backs off on a transient sync failure',async t=>{
  const {root,visible}=await screen(t)
  t.mock.timers.enable({apis:['setTimeout']})
  const calls=[]
  let feed,attempt=0
  async function rpc(method){
    calls.push(method)
    if(method==='scan')return
    attempt++
    if(attempt===2 || attempt===3)throw new Error('temporarily unavailable')
    return {instance:'host',serial:attempt,details:{},
      tabs:[{id:'a',mode,open:true,active:mode==='terminal'&&attempt>1}]}
  }
  function View(){feed=useFeed(rpc,['a']);return null}
  const tick=ms=>act(async()=>t.mock.timers.tick(ms))
  await act(async()=>root.render(el(View)))
  await act(async()=>visible(false))
  await act(async()=>{feed.refresh()})
  assert.equal(feed.error,'temporarily unavailable')
  await tick(1299)
  assert.equal(attempt,2)
  await tick(1)
  assert.deepEqual(calls,['scan','sync','sync','sync'])
  if(mode==='chat'){
    await tick(10000)
    assert.equal(attempt,3,'no unbounded retry without a mounted PTY')
    return
  }
  await tick(1299)
  assert.equal(attempt,3)
  await tick(1)
  assert.equal(attempt,4)
  assert.equal(feed.error,'')
  assert.equal(feed.board.tabs[0].active,true)
  await tick(85)
  assert.deepEqual(calls,['scan','sync','sync','sync','sync','sync'])
})

test('minimize evicts chat details even across an in-flight sync; PTYs keep polling and restore requests a full chat',async t=>{
  const {root,visible}=await screen(t)
  t.mock.timers.enable({apis:['setTimeout']})
  const calls=[]
  let feed,gate
  async function rpc(method,{views}={}){
    if(method==='scan')return
    calls.push(views)
    if(gate)await gate.promise
    return {instance:'test',serial:1,tabs:[
      {id:'a',open:true,mode:'chat'},{id:'b',open:true,active:true,mode:'terminal'}
    ],details:Object.fromEntries(views.map(({id})=>[id,id==='a'?
      {rev:1,items:[{text:'history'}]}:{generation:'pty',chunk:'+',end:1,rev:1}]))}
  }
  function View(){feed=useFeed(rpc,['a','b']);return null}
  await act(async()=>root.render(el(View)))
  assert.ok(feed.board.details.a)
  gate=Promise.withResolvers()
  await act(async()=>t.mock.timers.tick(85))
  await act(async()=>visible(false))
  assert.ok(feed.board.details.a)
  await act(async()=>t.mock.timers.tick(8000))
  assert.deepEqual(Object.keys(feed.board.details),['b'])
  await act(async()=>{gate.resolve();gate=null})
  assert.deepEqual(Object.keys(feed.board.details),['b'])
  await act(async()=>t.mock.timers.tick(0))
  assert.deepEqual(calls.at(-1).map(v=>v.id),['b'])
  await act(async()=>visible(true))
  assert.equal(calls.at(-1)[0].rev,undefined)
  assert.equal(feed.board.details.a.items[0].text,'history')
})

test('quick resume revalidates revisions and retains unchanged panes until a full hidden interval',async t=>{
  const {root,visible}=await screen(t)
  t.mock.timers.enable({apis:['setTimeout','Date']})
  const calls=[]
  let feed,rev=1
  async function rpc(method,{views}={}){
    if(method==='scan')return
    calls.push(views)
    return {instance:'test',serial:rev,tabs:[
      {id:'a',open:true,mode:'chat',rev},
      ...(rev===1?[]:[{id:'new',open:true,mode:'chat'}])
    ],details:views[0].rev===rev?{}:{a:{rev,items:[{text:'v'+rev}]}}}
  }
  function View(){feed=useFeed(rpc,['a']);return null}
  await act(async()=>root.render(el(View)))
  const first=feed.board.details.a
  await act(async()=>visible(false))
  await act(async()=>t.mock.timers.tick(7999))
  assert.equal(calls.length,1)
  await act(async()=>visible(true))
  assert.equal(calls.at(-1)[0].rev,1)
  await act(async()=>t.mock.timers.tick(1))
  assert.equal(feed.board.details.a,first)
  await act(async()=>visible(false))
  rev++
  await act(async()=>visible(true))
  assert.equal(feed.board.details.a.items[0].text,'v2')
  assert.equal(feed.board.tabs[1].id,'new')
  await act(async()=>visible(false))
  await act(async()=>t.mock.timers.tick(8000))
  assert.deepEqual(feed.board.details,{})
  await act(async()=>visible(true))
  assert.equal(calls.at(-1)[0].rev,undefined)
  assert.equal(feed.board.details.a.items[0].text,'v2')
  await act(async()=>visible(false))
  t.mock.timers.setTime(Date.now()+10000)
  await act(async()=>visible(true))
  assert.equal(calls.at(-1)[0].rev,undefined,'discard expired data even if timers were suspended')
})

test('hidden panes evict large transcripts, approval requests and chats invalidated by PTY sync',async t=>{
  const {root,visible}=await screen(t)
  t.mock.timers.enable({apis:['setTimeout']})
  const details={
    many:{rev:1,items:Array(129).fill({text:'msg'})},
    ask:{rev:1,items:[],approvals:[{id:1}]},
    warm:{rev:1,items:[{text:'old'}]},
    term:{rev:1,generation:'g',chunk:'hi',end:2}
  }
  let feed,rev=1
  async function rpc(method,{views}={}){
    if(method==='scan')return
    return {instance:'test',serial:rev,tabs:Object.keys(details).map(id=>({
      id,open:true,rev:id==='warm'?rev:1,mode:id==='term'?'terminal':'chat',active:id==='term'
    })),details:Object.fromEntries(views.map(({id})=>[id,details[id]]))}
  }
  function View(){feed=useFeed(rpc,Object.keys(details));return null}
  await act(async()=>root.render(el(View)))
  await act(async()=>visible(false))
  assert.deepEqual(Object.keys(feed.board.details),['warm','term'])
  rev++
  await act(async()=>t.mock.timers.tick(85))
  assert.deepEqual(Object.keys(feed.board.details),['term'])
})
