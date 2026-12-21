import {rustCall} from '../rust-core.mjs'
import policy from '../ui/renderer-policy.js'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {build} from 'esbuild'
import {JSDOM} from 'jsdom'
import React, {act} from 'react'

test('the browser embeds the current Rust policy for external and local catalog state',()=>{
  assert.deepEqual(policy,rustCall('workbench.runtime.renderer'))
  assert.equal(policy.catalog.states['01:pending:installed'],'disabled')
  assert.equal(policy.catalog.states['10:running:missing'],'pending')
  assert.equal(policy.catalog.states['11::installed'],'offline')
  assert.equal(policy.catalog.states['11::'],'')
})

const el=React.createElement
const section='agent-workbench.accounts'
const search='搜索提供商或账户'
const secondary='aaa4abab-ffac-42ff-aa53-f8cc7011eb36'
const command="env CODEX_HOME='/fixture/account-"+secondary+"' '/fixture/codex' 'login'"
const {outputFiles}=await build({entryPoints:['ui/client.jsx'],outdir:'dist',bundle:true,write:false,
  loader:{'.svg':'dataurl','.png':'dataurl'},format:'cjs',platform:'browser',external:['react','react-dom']})
const run=Function('module','exports','require',outputFiles.find(f=>f.path.endsWith('.js')).text)

async function setup(t,{local=true,inert=false,shell=true,probe,list,catalog}={}){
  const {window}=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost:9900',pretendToBeVisual:true})
  const {document}=window
  const host=document.getElementById('root')
  if(inert)host.setAttribute('inert','')
  window.HTMLCanvasElement.prototype.getContext=()=>null
  const copied=[]
  window.navigator.clipboard={writeText:async value=>{copied.push(value)}}

  const provider=(id,name)=>({id,name,active:'system',installed:id!=='gemini',available:id!=='gemini',
    multiple:id!=='gemini',profiles:[{id:'system',name:'系统默认'}]})
  // Codex is deliberately not the default selection.
  const codex=provider('codex','Codex')
  const providers=[provider('claude','Claude Code'),codex,provider('gemini','Gemini CLI')]
  const calls=[]
  const requests=method=>calls.filter(c=>c.method===method).map(c=>c.params)
  const fetch=async (url,{body})=>{
    const {method,params}=JSON.parse(body)
    calls.push({method,params})
    let value
    if(method==='accountList')value=list?await list(providers):{providers}
    else if(method==='accountProbe'){
      const status=await probe?.(params)??(params.agent==='gemini'?{state:'missing'}:
        params.agent==='claude'?{state:'unknown'}:
        {state:'connected',identity:params.profile===secondary?'b***@example.test':'a***@example.test',plan:'pro',
          usage:params.usage?[{minutes:10080,percent:96}]:undefined})
      value={checkedAt:Date.now(),...status}
    }else if(method==='accountAdd'){
      value=secondary
      codex.profiles.push({id:value,name:params.name})
    }else if(method==='accountSelect'){
      codex.active=params.profile
      value=true
    }else if(method==='accountLogin')value={command,hint:'使用终端登录',shell:'终端'}
    else throw new Error('Unexpected RPC '+method)
    const response=structuredClone(value)
    return {ok:true,json:async()=>({value:response})}
  }
  const globals={window,self:window,document,navigator:window.navigator,location:window.location,localStorage:window.localStorage,
    HTMLElement:window.HTMLElement,IS_REACT_ACT_ENVIRONMENT:true,fetch}
  const restore=Object.keys(globals).map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)])
  for(const [key,value] of Object.entries(globals))Object.defineProperty(globalThis,key,{value,configurable:true,writable:true})
  const {createRoot}=await import('react-dom/client')
  const root=createRoot(host)
  const module={exports:{}}
  run(module,module.exports,createRequire(import.meta.url))
  const app=module.exports.plugin(outputFiles.find(f=>f.path.endsWith('.css')).text,()=>null)
  const slots={},opened=[],dispose=[]
  const remote={$host:{isLoopback:local}}
  let wide=true,page=false
  function render(){
    root.render(el(React.Fragment,null,
      el('aside',null,el(slots['sidebar.footer.action'].component,{wide})),
      page&&el('main',null,el(slots['settings.section'].component,{close:()=>{page=false;render()}}))))
  }
  const actions={openSection(id){opened.push(id);page=id===section;render()}}
  const entry={store:{create:()=>({actions})}}
  t.after(async()=>{
    await act(()=>root.unmount())
    dispose.reverse().forEach(stop=>stop?.())
    window.close()
    for(const [key,previous] of restore){
      if(previous)Object.defineProperty(globalThis,key,previous)
      else delete globalThis[key]
    }
  })
  app.apply({
    get:key=>key==='remote'?remote:undefined,
    effect:fn=>{const stop=fn();dispose.push(stop);return stop},
    slots:{
      inject:(_,fn)=>{const stop=fn();dispose.push(stop);return stop},
      register:(config,component)=>{
        slots[config.name]={config,component}
        return ()=>{delete slots[config.name]}
      },
      entriesOfSlot:key=>key==='sidebar.settings'&&shell?[entry]:
        key==='conversation.input.right'&&catalog?[{options:{id:'codingns4dsh-agent'},component:{codingnsCatalog:catalog}}]:[]
    }
  })
  assert.ok(slots['sidebar.footer.action'],'register an action above the native account launcher')
  assert.ok(slots['settings.section'],'register a native settings page')
  const update=fn=>act(async()=>{fn()})
  const click=target=>update(()=>{
    const node=typeof target==='string'?[...document.querySelectorAll('button')].find(b=>
      b.getAttribute('aria-label')===target||b.textContent.trim()===target):target
    assert.ok(node,'button '+target)
    node.click()
  })
  const type=(placeholder,text)=>update(()=>{
    const input=document.querySelector('input[placeholder="'+placeholder+'"]')
    assert.ok(input,'input '+placeholder)
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set.call(input,text)
    input.dispatchEvent(new window.Event('input',{bubbles:true}))
  })
  const icon=name=>document.querySelector('aside button[aria-label^="'+name+' · "]')
  const open=()=>click(icon('Codex'))
  await update(render)
  return {slots,opened,requests,calls,copied,remote,host,icon,click,type,open,update,
    mountPage:()=>update(()=>{page=true;render()}),
    collapse:()=>update(()=>{wide=false;page=false;render()})}
}

// Mirror the upstream driver registry without loading an installed desktop plugin.
const external=[
  ['command-code','Command Code'],['claude-code','Claude Code'],['kimi','Kimi CLI'],['gemini','Gemini CLI'],
  ['pi','Pi Agent'],['codex','Codex'],['opencode','OpenCode'],['grok','Grok Build'],['mcode','MiniMax Code'],
  ['zcode','ZCode'],['codebuddy','CodeBuddy'],['workbuddy','WorkBuddy'],['cursor-cli','Cursor CLI'],
  ['kiro-cli','Kiro CLI'],['qoder','Qoder'],['qoder-cn','Qoder CN'],['antigravity','Antigravity'],['doubao','豆包 App']
].map(([id,name])=>({id,name,installed:id!=='gemini',enabled:id!=='qoder-cn',detectionState:'ready',
  runtimeState:id==='doubao'?'installed':undefined}))

function fixtureCatalog(){
  const watchers=new Map()
  const native={id:'dsh',name:'DeepSeek',installed:true,enabled:true,detectionState:'ready'}
  const snapshot=()=>structuredClone([native,...catalog.rows])
  const catalog={
    rows:external,refreshes:0,checks:[],answer:null,
    get subscriptions(){return watchers.size},
    Icon:({id,name,size})=>el('img',{'data-adapter':id,alt:name,width:size}),
    watch(onValue,onError){
      watchers.set(onValue,onError)
      onValue(snapshot())
      return ()=>watchers.delete(onValue)
    },
    publish(rows){
      catalog.rows=rows
      for(const onValue of watchers.keys())onValue(snapshot())
    },
    fail(){for(const onError of watchers.values())onError(new Error('private diagnostic'))},
    async refresh(){catalog.refreshes++;catalog.publish(catalog.rows)},
    async auth(id){catalog.checks.push(id);return catalog.answer}
  }
  return catalog
}

function assertCatalog(rows,connected){
  const names=rows.map(p=>p.name)
  const icons=[...document.querySelectorAll('aside .wb-ac-icons button')]
  assert.deepEqual(icons.map(b=>b.ariaLabel.split(' · ')[0]),names)
  assert.deepEqual([...document.querySelectorAll('main button[aria-expanded] strong')].map(b=>b.textContent),names)
  for(const region of ['aside','main']){
    const area=document.querySelector(region)
    assert.ok([...area.querySelectorAll('span')].some(s=>s.textContent===connected+'/'+rows.length+' 已连接'),
      region+' connection count')
    const marks=[...area.querySelectorAll('.wb-logo')]
    assert.equal(marks.length,rows.length)
    marks.forEach((mark,index)=>{
      const {id,name}=rows[index]
      const img=mark.querySelector('img')
      assert.ok(img?.width>0)
      if(['codex','claude-code','gemini','opencode','codebuddy','workbuddy'].includes(id)){
        assert.ok(mark.classList.contains('wb-'+(id==='claude-code'?'claude':id)))
        assert.match(img.src,/^data:image\//)
      }else{
        assert.equal(img.dataset.adapter,id)
        assert.equal(img.alt,name)
      }
    })
  }
}

test('Codingns lists every external adapter on both surfaces and verifies only on request',async t=>{
  const catalog=fixtureCatalog()
  const {icon,click,opened,requests,calls}=await setup(t,{catalog})
  await click(icon('Kimi CLI'))
  assert.deepEqual(opened,[section])
  assert.equal(catalog.subscriptions,1)
  assert.equal(document.querySelector('main button[aria-expanded="true"] strong').textContent,'Kimi CLI')
  assert.equal(external.length,18)
  assertCatalog(external,1)
  assert.match(icon('Gemini CLI').ariaLabel,/未安装/)
  assert.match(icon('Qoder CN').ariaLabel,/未启用/)
  assert.match(icon('豆包 App').ariaLabel,/未连接/)
  for(const {id,name} of external)assert.equal(icon(name).ariaLabel.includes('已连接'),id==='codex',name)
  assert.ok(requests('accountProbe').some(p=>p.agent==='claude'),'Claude Code retains its local profiles')
  assert.deepEqual(catalog.checks,[])
  for(const [answer,label] of [[null,'待确认'],[false,'未登录'],[true,'已连接']]){
    catalog.answer=answer
    await click('验证连接')
    assert.equal(icon('Kimi CLI').ariaLabel,'Kimi CLI · '+label)
    assertCatalog(external,answer===true?2:1)
  }
  assert.deepEqual(catalog.checks,['kimi','kimi','kimi'])
  assert.ok(calls.every(({method,params})=>method==='accountList'||
    method==='accountProbe'&&['codex','claude','gemini'].includes(params.agent)))
})

test('a live catalog can add, reorder and remove providers independently of accountList',async t=>{
  const catalog=fixtureCatalog()
  const {open,update,icon,requests}=await setup(t,{catalog})
  await open()
  assertCatalog(external,1)
  const extra={id:'future-agent',name:'Future Agent',installed:true,enabled:true,detectionState:'ready'}
  const reversed=[extra,...external.toReversed()]
  await update(()=>catalog.publish(reversed))
  assertCatalog(reversed,1)
  assert.doesNotMatch(icon(extra.name).ariaLabel,/已连接/)
  await update(()=>catalog.publish(reversed.slice(1)))
  assertCatalog(reversed.slice(1),1)
  assert.equal(icon(extra.name),null)
  await update(()=>catalog.publish([extra]))
  assertCatalog([extra],0)
  assert.equal(icon('Codex'),null)
  assert.ok(!requests('accountProbe').some(p=>p.agent===extra.id))
})

test('an unavailable Codingns catalog clears stale accounts and refresh restores the live list',async t=>{
  const catalog=fixtureCatalog()
  const {open,click,update,icon,host}=await setup(t,{catalog})
  await open()
  assertCatalog(external,1)
  await update(()=>catalog.fail())
  assert.match(host.querySelector('main [role="alert"]').textContent,/无法读取.*助手列表/)
  assert.equal(icon('Codex'),null)
  assert.doesNotMatch(host.textContent,/private diagnostic|@example|96%/)
  const before=catalog.refreshes
  catalog.rows=external.toReversed()
  await click('刷新账户状态')
  assert.equal(catalog.refreshes,before+1)
  assert.equal(host.querySelector('main [role="alert"]'),null)
  assertCatalog(catalog.rows,1)
})

test('a failed catalog refresh never reinstates a superseded verification',async t=>{
  const catalog=fixtureCatalog()
  const probe=Promise.withResolvers(),scan=Promise.withResolvers()
  catalog.answer=probe.promise
  catalog.refresh=()=>scan.promise
  const {icon,click,update,host}=await setup(t,{catalog})
  await click(icon('Kimi CLI'))
  await click('验证连接')
  await click('刷新账户状态')
  await click('验证连接')
  assert.deepEqual(catalog.checks,['kimi'])
  await update(()=>scan.reject(new Error('failed scan')))
  assert.match(host.querySelector('main [role="alert"]').textContent,/刷新助手列表失败/)
  await update(()=>probe.resolve(true))
  assert.doesNotMatch(icon('Kimi CLI').ariaLabel,/已连接/)
  assertCatalog(external,1)
})

test('loss of local access detaches the catalog and invalidates a pending verification',async t=>{
  const catalog=fixtureCatalog()
  const pending=Promise.withResolvers()
  catalog.answer=pending.promise
  const {icon,click,update,host}=await setup(t,{catalog})
  await click(icon('Kimi CLI'))
  await click('验证连接')
  assert.deepEqual(catalog.checks,['kimi'])
  await update(()=>host.setAttribute('inert',''))
  assert.equal(catalog.subscriptions,0)
  assert.equal(icon('Kimi CLI'),null)
  await update(()=>host.removeAttribute('inert'))
  assert.equal(catalog.subscriptions,1)
  await update(()=>pending.resolve(true))
  assertCatalog(external,1)
  assert.doesNotMatch(icon('Kimi CLI').ariaLabel,/已连接/)
})

test('a local account failure keeps the catalog visible but suspends verification until recovery',async t=>{
  const catalog=fixtureCatalog()
  let failed=true
  const {click,icon,host}=await setup(t,{catalog,list:providers=>{
    if(failed)throw new Error('private diagnostic')
    return {providers}
  }})
  await click(icon('Kimi CLI'))
  assertCatalog(external,0)
  assert.ok(host.querySelector('main [role="alert"]'))
  assert.doesNotMatch(host.textContent,/private diagnostic|@example|96%/)
  assert.ok(![...host.querySelectorAll('main button')].some(b=>b.textContent==='验证连接'&&!b.disabled))
  failed=false
  await click('刷新账户状态')
  assertCatalog(external,1)
  assert.equal(host.querySelector('main [role="alert"]'),null)
  await click('验证连接')
  assert.deepEqual(catalog.checks,['kimi'])
})

test('native footer opens the selected provider below IM, shares status and collapses to one button',async t=>{
  const {slots,opened,icon,open,requests,collapse,click}=await setup(t)
  const {id,label,order}=slots['settings.section'].config
  assert.equal(id,section)
  assert.equal(order,22)
  assert.equal(typeof label==='function'?label():label,'AI 提供商账户')
  assert.equal(slots['settings.section.icon'].config.id,section)
  for(const name of ['sidebar','sidebar.settings','settings.notice','settings.launcher'])assert.equal(slots[name],undefined)
  assert.match(icon('Codex').ariaLabel,/^Codex · 已连接/)
  assert.match(icon('Claude Code').ariaLabel,/未知|无法确认|未确认|待确认/)
  assert.match(icon('Gemini CLI').ariaLabel,/未安装/)
  assert.match(document.querySelector('aside').textContent,/1\/3 已连接/)
  assert.doesNotMatch(document.querySelector('aside').innerHTML,/@example\.test/)
  await open()
  assert.deepEqual(opened,[section])
  assert.ok(document.querySelector('main').textContent.includes('a***@example.test'))
  assert.match(document.querySelector('main').textContent,/96%/)
  assert.equal(document.querySelector('main progress[aria-label="每周用量"]').value,96)
  assert.ok(requests('accountProbe').some(p=>p.agent==='codex'&&p.profile==='system'&&p.usage))
  assert.equal(requests('accountList').length,1,'opening settings shares the provider list')
  await collapse()
  const rail=document.querySelectorAll('aside button')
  assert.equal(rail.length,1)
  await click(rail[0])
  assert.deepEqual(opened,[section,section])
})

test('search, add a separate Codex profile, show its login command and switch explicitly',async t=>{
  let signedIn=false
  const {open,click,type,requests,calls,copied}=await setup(t,{probe:({profile})=>{
    if(profile===secondary&&!signedIn)return {state:'signedOut'}
  }})
  await open()
  const page=document.querySelector('main')
  await type(search,'CoDeX')
  assert.match(page.textContent,/Codex/)
  assert.doesNotMatch(page.textContent,/Claude Code|Gemini CLI/)
  await type(search,'')
  assert.match(page.textContent,/Claude Code/)
  await click('添加 Codex 账户')
  await type('账户名称','备用工作')
  await click('添加')
  assert.deepEqual(requests('accountAdd'),[{agent:'codex',name:'备用工作'}])
  assert.equal(requests('accountList').length,2)
  assert.deepEqual(requests('accountSelect'),[],'creating an account must not silently switch new sessions')
  await type(search,'备用工作')
  assert.match(page.textContent,/备用工作/)
  assert.doesNotMatch(page.textContent,/Claude Code|Gemini CLI/)
  assert.ok(![...page.querySelectorAll('button')].some(button=>button.textContent==='切换'&&!button.disabled),
    'an unsigned profile must not be selectable')
  await click('登录')
  assert.deepEqual(requests('accountLogin'),[{agent:'codex',profile:secondary}])
  assert.ok(page.textContent.includes(command))
  assert.deepEqual(copied,[])
  await click('复制命令')
  assert.deepEqual(copied,[command])
  signedIn=true
  await click('刷新账户状态')
  const previous=requests('accountList').length
  await click('切换')
  assert.deepEqual(requests('accountSelect'),[{agent:'codex',profile:secondary}])
  assert.equal(requests('accountList').length,previous+1)
  assert.ok(page.textContent.includes('b***@example.test'))
  assert.match(page.textContent,/备用工作当前使用/)
  assert.ok(!page.textContent.includes(command))
  assert.ok(calls.every(({method})=>method.startsWith('account')),'no assistant session or terminal is launched')
})

test('a forced refresh wins over a stale probe and does not invent remaining quota',async t=>{
  const stale=Promise.withResolvers()
  const {open,click,icon,requests,update}=await setup(t,{probe:({agent,force})=>{
    if(agent==='codex')return force?{state:'unknown'}:stale.promise
  }})
  assert.ok(requests('accountProbe').some(p=>p.agent==='codex'&&!p.force))
  await open()
  await click('刷新账户状态')
  assert.ok(requests('accountProbe').some(p=>p.agent==='codex'&&p.force))
  await update(()=>stale.resolve({state:'connected',identity:'old@example.test',usage:[{minutes:10080,percent:99}]}))
  assert.match(icon('Codex').ariaLabel,/未知|无法确认|未确认|待确认/)
  assert.doesNotMatch(document.querySelector('main').textContent,/old@example|\d+%/)
})

test('a failed provider probe is isolated and a configuration alone is not a login',async t=>{
  const {icon,open,click}=await setup(t,{probe:({agent,force})=>{
    if(agent==='claude'){
      if(!force)throw new Error('probe timeout')
      return {state:'configured'}
    }
    if(agent==='codex'&&force)return {state:'signedOut'}
  }})
  assert.match(icon('Codex').ariaLabel,/已连接/)
  assert.doesNotMatch(icon('Claude Code').ariaLabel,/已连接/)
  await open()
  await click('刷新账户状态')
  assert.match(icon('Claude Code').ariaLabel,/配置/)
  assert.match(icon('Codex').ariaLabel,/未登录/)
  assert.doesNotMatch(document.querySelector('main').textContent,/@example|96%/)
})

test('losing the provider list clears stale account data and allows a manual retry',async t=>{
  let unavailable=false
  const {open,click,host,icon}=await setup(t,{list:providers=>{
    if(unavailable)throw new Error('private diagnostic')
    return {providers}
  }})
  await open()
  unavailable=true
  await click('刷新账户状态')
  assert.ok(host.querySelector('[role="alert"]'))
  assert.doesNotMatch(host.textContent,/private diagnostic|@example|96%/)
  assert.equal(icon('Codex'),null)
  unavailable=false
  await click('刷新账户状态')
  assert.match(icon('Codex').ariaLabel,/已连接/)
  assert.match(host.textContent,/已用 96%/)
})

for(const blocked of [{local:false},{inert:true}])test('no account RPC while blocked '+JSON.stringify(blocked),async t=>{
  const {mountPage,calls,host}=await setup(t,blocked)
  await mountPage()
  assert.deepEqual(calls,[])
  assert.doesNotMatch(host.innerHTML,/@example\.test/)
})

test('recheck the local host on refresh after access changes',async t=>{
  const {open,remote,click,calls,host}=await setup(t)
  await open()
  const before=calls.length
  remote.$host.isLoopback=false
  await click('刷新账户状态')
  assert.equal(calls.length,before)
  assert.doesNotMatch(host.innerHTML,/@example\.test/)
})

test('inert hides an already displayed identity and blocks late responses',async t=>{
  const pending=Promise.withResolvers()
  const {open,host,click,update,calls}=await setup(t,{probe:({agent,force})=>{
    if(agent==='codex'&&force)return pending.promise
  }})
  await open()
  assert.ok(host.textContent.includes('a***@example.test'))
  await click('刷新账户状态')
  await update(()=>host.setAttribute('inert',''))
  const before=calls.length
  await update(()=>pending.resolve({state:'connected',identity:'late@example.test'}))
  assert.equal(calls.length,before)
  assert.doesNotMatch(host.innerHTML,/@example\.test/)
  await update(()=>host.removeAttribute('inert'))
  assert.ok(host.textContent.includes('a***@example.test'))
  assert.match(host.textContent,/已用 96%/,'resume usage checks for the expanded provider')
})

test('older shells without a settings store keep the manual route available',async t=>{
  const {open,opened,host}=await setup(t,{shell:false})
  await open()
  assert.deepEqual(opened,[])
  assert.match(host.textContent,/设置.*AI 提供商账户/)
})

test('full account lists queue checks, and opening the menu removes expired live evidence',async()=>{
  const {accountStore}=await import('../ui/account-store.js')
  let live=true,peak=0,running=0
  const providers=Array.from({length:6},(_,i)=>({id:'a'+i,available:true,active:'system',multiple:i===0,
    profiles:[{id:'system'},...Array.from({length:i===0?8:0},(_,j)=>({id:'extra'+j}))]}))
  const store=accountStore({allowed:()=>true,async rpc(method,p){
    if(method==='accountList')return {providers}
    peak=Math.max(peak,++running)
    await new Promise(r=>setImmediate(r))
    running--
    return p.agent==='a2'&&!live?{state:'unknown'}:{state:'connected',viaSession:p.agent==='a2'}
  }})
  store.expand('a0')
  await store.refresh(true)
  const settle=async()=>{for(let i=0;i<20&&running;i++)await new Promise(r=>setImmediate(r))}
  await settle()
  assert.equal(Object.keys(store.read().results).length,14)
  assert.ok(peak<=4)
  assert.ok(store.valid(providers[2]))
  live=false
  store.menu()
  assert.equal(store.valid(providers[2]),false)
  await settle()
  assert.equal(store.valid(providers[2]),false)
})
