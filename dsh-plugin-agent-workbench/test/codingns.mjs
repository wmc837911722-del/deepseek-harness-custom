import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {build} from 'esbuild'
import {JSDOM} from 'jsdom'
import React,{act} from 'react'

const el=React.createElement
const {outputFiles}=await build({entryPoints:['ui/CodingNs.jsx'],bundle:true,write:false,
  loader:{'.svg':'dataurl','.png':'dataurl'},format:'cjs',platform:'browser',external:['react','react-dom']})
const module={exports:{}}
Function('module','exports','require',outputFiles[0].text)(module,module.exports,createRequire(import.meta.url))
const {connectCodingNs}=module.exports

function Menu({anchor,open,items,onSelect,selectedId}){
  return el('div',null,anchor,open&&items.map(({id,label,disabled})=>el('button',{
    key:id,'data-choice':id,disabled,'aria-pressed':id===selectedId,onClick:()=>onSelect(id)
  },label)))
}

async function mount(t,initial={}){
  const {window}=new JSDOM('<div id="root"></div>')
  Object.assign(globalThis,{window,document:window.document,IS_REACT_ACT_ENVIRONMENT:true})
  const {createRoot}=await import('react-dom/client')
  const root=createRoot(document.getElementById('root'))
  const workspace={workspaceId:'W',path:'/project',title:'Project',sessionIds:['S']}
  const state={installed:true,local:true,here:true,heroSession:'S',configured:true,catalogReady:true,locked:false,
    pending:false,selection:{adapterId:'dsh'},tiers:[{id:'priority'}],...initial}
  const agents=['dsh','codex','claude-code','gemini','opencode','codebuddy','workbuddy','kimi'].map(id=>({
    id,name:id==='dsh'?'DeepSeek Harness':id,installed:id!=='gemini',enabled:id!=='codebuddy',
    runtimeState:id==='workbuddy'?'installed':'ready'
  }))
  const data={providers:[],results:{}}
  for(const id of ['codex','claude','gemini','opencode','codebuddy','workbuddy']){
    const active=id==='opencode'?'isolated':'system'
    data.providers.push({id,active,available:true})
    data.results[id+'/'+active]={state:id==='claude'?'signedOut':'connected'}
  }
  const updates=[],submits=[],errors=[]
  const input={notify:(_,message)=>errors.push(message),
    setDraft:text=>{document.querySelector('textarea').value=text},
    submit(...args){assert.equal(this,input);submits.push(args);return 'sent'}}
  const original=input.submit
  const binding={ctx:{}}
  const services={sessions:{binding:id=>id==='S'?binding:undefined},
    conversation:{input:{for:ctx=>ctx===binding.ctx?input:undefined}}}
  const routes=new Map(),listeners=new Set(),watchers=new Set()
  const subscribe=set=>fn=>{set.add(fn);return ()=>set.delete(fn)}
  const slots={
    entriesOfSlot:name=>state.installed&&name==='conversation.input.right'?[{options:{id:'codingns4dsh-agent'}}]:[],
    subscribe:(name,fn)=>{assert.equal(name,'conversation.input.right');return subscribe(watchers)(fn)}
  }
  const Choice=connectCodingNs({
    LocalChoice:()=>el('button',{id:'local'},'Workbench'),ctx:{slots,get:name=>services[name]},Menu,
    accounts:{allowed:()=>state.local,menu(){},read:()=>data,useAccounts:()=>data},
    subscribe:subscribe(listeners),read:id=>routes.get(id),
    publish(id,slot){if(slot)routes.set(id,slot);else routes.delete(id);listeners.forEach(fn=>fn())},
    blocked:()=>false,navigation:()=>state.signal,titleOf:w=>w.title,
    resolve:(w,id)=>w.workspaceId===workspace.workspaceId&&w.path===workspace.path&&w.sessionIds.includes(id)&&
      {...workspace,title:state.title??workspace.title},
    matchesChip:(target,title)=>target.closest('#hero')?.querySelector('#chip').textContent===title
  })
  const {Agent,Fast}=Choice.codingns
  const heroProps={useSessionRetainInfo:select=>select({retainedBy:{mainView:+state.here}}),
    useWorkspaces:select=>select({phase:'ready',items:[workspace]})}
  // Codingns publishes the choice immediately, then commits it or rolls back on failure.
  async function update(next){
    updates.push(next)
    const previous=state.selection
    state.selection=next
    render()
    const ok=await (state.save??true)
    if(!ok){state.selection=previous;render()}
    return ok
  }
  function render(){
    const {selection,tiers,configured,catalogReady,locked}=state
    const props={sessionId:'S',update,pending:()=>state.pending}
    root.render(el('div',null,
      el('div',{id:'hero'},el('span',{id:'chip'},state.title??workspace.title),el(Choice,{...heroProps,sessionId:state.heroSession})),
      el('div',{id:'composer'},
        el('textarea',{onKeyDown:e=>{if(e.key==='Enter')input.submit('queue','enter')}}),
        state.installed&&el(Agent,{...props,adapterId:selection.adapterId,agents,configured,catalogReady,locked,
          readFailed:state.readFailed,catalogFailed:state.catalogFailed,retry:state.retry},
          el('button',{id:'upstream'},'Codingns')),
        state.installed&&selection.adapterId==='codex'&&el(Fast,{...props,selection,model:{id:'code-main'},
          serviceTiers:tiers,activeTier:tiers.find(tier=>tier.id===selection.serviceTierId)}))))
  }
  t.after(async()=>{
    await act(()=>root.unmount())
    window.close()
    assert.equal(input.submit,original)
    assert.equal(routes.size+listeners.size+watchers.size,0)
  })
  const change=patch=>act(async()=>{Object.assign(state,patch);render()})
  const find=selector=>document.querySelector(selector)
  const click=selector=>act(async()=>{find(selector).click()})
  const choose=async id=>{await click('.wb-choice');await click('[data-choice="'+id+'"]')}
  const install=value=>act(async()=>{state.installed=value;watchers.forEach(fn=>fn());render()})
  await change({})
  return {find,click,choose,change,install,input,original,updates,errors,submits,data}
}

test('Codingns uses just the existing hero entry and delegates Enter once with the original draft',async t=>{
  const {find,click,change,data,input,updates,submits}=await mount(t)
  const area=find('textarea')
  area.value='保留这份草稿'
  assert.equal(document.querySelectorAll('.wb-choice,#local,#upstream').length,1)
  assert.equal(find('#hero .wb-choice').textContent,'DeepSeek')
  assert.ok(find('#composer [data-codingns-agent="dsh"]').hidden)
  await click('.wb-choice')
  const options=()=>[...document.querySelectorAll('[data-choice]')].map(b=>b.dataset.choice)
  assert.deepEqual(options(),['dsh','codex'])
  assert.equal(find('[data-choice="dsh"]').getAttribute('aria-pressed'),'true')
  data.results['claude/system'].state='connected'
  await change({})
  assert.deepEqual(options(),['dsh','codex','claude-code'])
  await click('[data-choice="codex"]')
  assert.deepEqual(updates,[{adapterId:'codex',roleSlug:''}])
  assert.equal(find('#hero .wb-choice').textContent,'codex')
  assert.ok(find('#composer [data-codingns-agent="codex"]').hidden)
  assert.equal(find('#upstream'),null)
  assert.equal(find('textarea'),area)
  assert.equal(area.value,'保留这份草稿')
  assert.deepEqual(submits,[])
  area.dispatchEvent(new window.KeyboardEvent('keydown',{key:'Enter',bubbles:true}))
  assert.deepEqual(submits,[['queue','enter']])
  assert.equal(input.submit('queue','click'),'sent')
  assert.deepEqual(submits,[['queue','enter'],['queue','click']])
})

test('a newly verified external provider appears without a workbench driver and cannot send after expiry',async t=>{
  const {data,choose,click,find,input,submits,updates}=await mount(t)
  data.providers.push({id:'kimi',adapterId:'kimi',active:'system',available:true,external:true})
  data.results['kimi/system']={state:'unknown'}
  await click('.wb-choice')
  assert.equal(find('[data-choice="kimi"]'),null)
  await click('.wb-choice')
  data.results['kimi/system']={state:'connected',expiresAt:Date.now()+60000}
  await choose('kimi')
  assert.equal(updates[0].adapterId,'kimi')
  assert.equal(input.submit(),'sent')
  data.results['kimi/system'].expiresAt=Date.now()-1
  input.submit()
  assert.equal(submits.length,1)
  await click('.wb-choice')
  assert.equal(find('[data-choice="kimi"]'),null)
})

test('unconfirmed, pending, failed and disconnected choices never forward a draft to another agent',async t=>{
  let settle
  const save=new Promise(resolve=>{settle=resolve})
  const {find,change,choose,input,errors,updates,submits,data}=await mount(t,{configured:false,save})
  find('textarea').value='别发错了'
  assert.ok(find('.wb-choice').disabled)
  input.submit()
  await change({configured:true})
  await choose('codex')
  input.submit()
  await act(async()=>settle(false))
  assert.equal(find('.wb-choice').textContent,'DeepSeek')
  input.submit()
  assert.match(errors.at(-1),/切换失败/)
  await change({save:true})
  await choose('codex')
  await change({pending:true})
  input.submit()
  await choose('dsh')
  assert.equal(updates.length,2)
  await change({pending:false})
  find('#chip').textContent='Another workspace'
  input.submit()
  find('#chip').textContent='Project'
  data.results['codex/system'].state='signedOut'
  input.submit()
  assert.match(errors.at(-1),/连接/)
  assert.deepEqual(submits,[])
  assert.equal(find('textarea').value,'别发错了')
  await choose('dsh')
  assert.deepEqual(updates.at(-1),{adapterId:'dsh',roleSlug:''})
  assert.equal(input.submit(),'sent')
})

for(const serviceTierId of ['default','priority','ultrafast']){
  test('no extra lightning button or speed write with older Codingns on '+serviceTierId,async t=>{
    const selection={adapterId:'codex',modelId:'code-main',effortId:'high',serviceTierId}
    const {find,updates,change}=await mount(t,{selection,tiers:[{id:'priority'},{id:'ultrafast'}]})
    for(const pending of [true,false]){
      await change({pending})
      assert.ok(find('#composer [data-codingns-agent="codex"]'))
      assert.equal(find('.wb-cli-fast,[aria-label="快速模式"]'),null)
      assert.deepEqual(updates,[])
    }
  })
}

test('a same-title navigation vetoes stale sends and choices, renaming a bound project is safe',async t=>{
  const {change,choose,input,submits,updates,find,errors}=await mount(t)
  find('textarea').value='草稿'
  const controller=new AbortController()
  await change({signal:controller.signal})
  await choose('codex')
  input.submit()
  assert.deepEqual(updates,[])
  assert.deepEqual(submits,[])
  assert.match(errors.at(-1),/工作区/)
  assert.equal(find('textarea').value,'草稿')
  assert.ok(find('[data-choice="codex"]').disabled)
  await act(async()=>find('.wb-choice').click())
  controller.abort()
  await change({title:'New project'})
  await choose('codex')
  assert.equal(updates[0].adapterId,'codex')
  assert.equal(input.submit(),'sent')
  await change({signal:new AbortController().signal})
  input.submit()
  assert.equal(submits.length,1)
})

test('failed selection and catalog reads can retry in place without sending a draft',async t=>{
  let retries=0
  const {click,choose,find,input,errors,change,submits}=await mount(t,{
    configured:false,readFailed:true,catalogReady:false,retry:()=>retries++})
  input.submit()
  assert.match(errors.at(-1),/读取助手失败/)
  assert.equal(find('.wb-choice').textContent,'重试读取助手')
  await click('.wb-choice')
  assert.equal(retries,1)
  await change({configured:true,readFailed:false,catalogFailed:true,selection:{adapterId:'codex'}})
  input.submit()
  await choose('retry-catalog')
  assert.equal(retries,2)
  assert.deepEqual(submits,[])
  await change({catalogFailed:false,catalogReady:true})
  assert.equal(input.submit(),'sent')
})

test('plugin removal restores the local entry and non-hero or remote sessions retain Codingns',async t=>{
  const {find,input,original,install,change,submits}=await mount(t,{installed:false,selection:{adapterId:'codex'}})
  assert.ok(find('#hero #local'))
  assert.equal(input.submit,original)
  await install(true)
  assert.ok(find('#hero .wb-choice'))
  assert.equal(find('#local,#upstream'),null)
  const stale=input.submit
  assert.notEqual(stale,original)
  for(const patch of [{heroSession:'other'},{heroSession:'S',here:false},{here:true,local:false}]){
    await change(patch)
    assert.ok(find('#composer #upstream'))
    assert.equal(find('.wb-choice,#local,.wb-cli-fast,[data-codingns-agent]'),null)
    assert.equal(input.submit,original)
  }
  await change({local:true})
  assert.ok(find('#hero .wb-choice'))
  stale()
  assert.deepEqual(submits,[])
  await install(false)
  assert.ok(find('#hero #local'))
  assert.equal(find('.wb-choice,#upstream,.wb-cli-fast'),null)
  assert.equal(input.submit,original)
})
