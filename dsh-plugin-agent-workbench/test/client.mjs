import { test } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { createRequire } from 'node:module'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'

const el=React.createElement

function Menu({open,anchor,items,footer=[],onSelect,onClose,selectedId,className}){
  const item=({id,label,disabled})=>el('button',{
    key:id,'data-choice':id,disabled,'aria-pressed':id===selectedId,
    onClick:()=>{onSelect(id);onClose()}
  },label)
  return el('div',{className},anchor,
    open&&el('div',{role:'menu'},items.map(item),footer.length>0&&el('footer',null,footer.map(item))))
}

for (const {desktop,nativeOnly} of [{desktop:true},{desktop:false},{desktop:true,nativeOnly:true}]) test(nativeOnly
  ? 'new sessions retain the DeepSeek menu when no external provider is connected'
  : (desktop?'desktop':'web')+' selects an assistant in a native session, splits, approves and returns to Bots',async t=>{
  const dom=new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>',{url:'http://localhost:9900'})
  const {window}=dom
  Object.assign(globalThis,{window,self:window,document:window.document,location:window.location,localStorage:window.localStorage,
    HTMLElement:window.HTMLElement,IS_REACT_ACT_ENVIRONMENT:true})
  window.HTMLDialogElement.prototype.showModal=function(){this.open=true}
  window.HTMLDialogElement.prototype.close=function(){this.open=false}
  window.HTMLCanvasElement.prototype.getContext=()=>null
  const observers=new Map()
  window.ResizeObserver=class {
    constructor(callback){this.callback=callback}
    observe(node){observers.set(node,this.callback)}
    disconnect(){for(const [node,callback] of observers)if(callback===this.callback)observers.delete(node)}
  }
  const {createRoot}=await import('react-dom/client')
  const {outputFiles}=await build({entryPoints:['ui/client.jsx'],outdir:'dist',bundle:true,write:false,
    loader:{'.svg':'dataurl','.png':'dataurl'},
    format:'cjs',platform:'browser',external:['react','react-dom']})
  const module={exports:{}}
  const run=Function('module','exports','require',outputFiles.find(f=>f.path.endsWith('.js')).text)
  run(module,module.exports,createRequire(import.meta.url))
  const app=module.exports.plugin(outputFiles.find(f=>f.path.endsWith('.css')).text,Menu)
  const slots={},menus=[]
  let destination=null,serial=0,nativeSessions=0
  const agents=['codex','claude'].map(id=>({id,name:id,chat:true,terminal:true}))
  agents.push({id:'dsh',name:'DeepSeek Harness',chat:true,terminal:true})
  agents.push({id:'shell',name:'Shell',chat:false,terminal:true})
  agents.push({id:'gemini',name:'Gemini CLI',chat:true,terminal:true})
  agents.push({id:'opencode',name:'OpenCode',chat:true,terminal:true})
  agents.push({id:'workbuddy',name:'WorkBuddy',chat:false,terminal:false,reason:'未找到 WorkBuddy 桌面版内置 CLI'})
  const states={
    codex:nativeOnly?'signedOut':'connected',claude:nativeOnly?'unknown':'connected',
    gemini:'signedOut',opencode:'configured',workbuddy:'unsupported'
  }
  const providers=agents.filter(a=>Object.hasOwn(states,a.id)).map(({id,name,chat})=>({
    id,name,installed:true,available:chat,multiple:['codex','claude'].includes(id),
    active:'system',profiles:[{id:'system',name:'系统默认'}]
  }))
  const tabs=[],projects=[],details={}
  const commands=[]
  let discovered=[]
  const catalogs={
    codex:{current:'code-main',effort:'ultra',models:[
      {id:'code-main',label:'Code Main',reasoning:{defaultEffort:'low',efforts:[{id:'low',name:'Low'},{id:'ultra',name:'Ultra'}]}},
      {id:'code-mini',label:'Code Mini',fast:false,reasoning:{defaultEffort:'high',efforts:[{id:'high',name:'High'},{id:'medium',name:'Medium'}]}}]},
    claude:{current:'claude-one',models:[{id:'claude-one',label:'Claude One'}]}
  }
  let sendGate,modelGate
  globalThis.fetch=async (url,{body})=>{
    const {method,params}=JSON.parse(body)
    commands.push({method,params})
    let value=true
    if(method==='accountList'){
      value={providers}
    } else if(method==='accountProbe'){
      value={state:states[params.agent],checkedAt:Date.now()}
    } else if(method==='modelList'){
      value=modelGate ? await modelGate.promise : catalogs[params.agent]
    } else if(method==='scan'){
      discovered=agents
    } else if (method==='sync'){
      value={instance:'instance',serial,agents:discovered,projects,tabs,details}
    } else if(method==='addProject'){
      const existing=projects.find(p=>p.path===params.path)
      value=existing?.id??'P'+projects.length
      if(!existing)projects.push({id:value,name:params.path.slice(1),path:params.path})
    } else if(method==='open'){
      value='tab-'+tabs.length
      tabs.push({...params,id:value,open:true,status:'idle',title:params.agent})
      details[value]={items:[],approvals:[]}
    } else if(method==='inspect')value={entries:[]}
    else if(method==='send'){
      const tab=tabs.find(t=>t.id===params.id)
      tab.status='approval'
      tab.title=params.text.trim().split('\n')[0].slice(0,42)
      details[params.id]={items:[{type:'user',text:params.text}],approvals:[{id:'requestA',text:'Read fixture?'}]}
      if(sendGate)await sendGate.promise
    }
    if(!['sync','accountList','accountProbe','modelList'].includes(method))serial++
    return {ok:true,json:async()=>({value:structuredClone(value)})}
  }
  const listeners=new Set()
  const changed=()=>listeners.forEach(fn=>fn())
  const subscribe=fn=>{listeners.add(fn);return ()=>listeners.delete(fn)}
  const layout={
    panelInfo:{getSnapshot:()=>({activePanelId:destination}),subscribe},
    navigation:new AbortController(),
    beginNavigation(){
      this.navigation.abort()
      this.navigation=new AbortController()
      return this.navigation.signal
    },
    selectPanel(d){this.navigation.abort();destination=d;changed()}
  }
  const workspace={workspaceId:'W',path:'/native',title:'示例工作区',sessionIds:['S']}
  const snapshot={phase:'ready',items:[workspace]}
  let canCreate=true
  const nativeState={
    current:{provider:'deepseek-account',model:'flash',reasoningEffort:'high'},
    groups:[{id:'deepseek-account',models:[{id:'flash',name:'Flash'},{id:'pro',name:'Pro'}]},
      {id:'codex-cli',models:[{id:'gpt',name:'GPT'}]},
      {id:'third-party',models:[{id:'other',name:'Other'}]}],
    failures:[{id:'codex-cli',message:'failed'}],status:'ready',pending:null
  }
  const nativeStore={getSnapshot:()=>nativeState,subscribe:()=>()=>{}}
  const draft={phase:'plain',draft:'',attachmentIds:[],draftRev:0}
  let nativeSends=0,notice,modelSeat,permission='workspace-write',promptAllowed=true
  const input={state:{getSnapshot:()=>draft},notify:(_,msg)=>{notice=msg},
    setDraft(text){draft.draft=text;draft.draftRev++
      const el=document.querySelector('[aria-label="原生输入框"]')
      if(el)el.value=text
    },submit(){nativeSends++}}
  const binding={ctx:{},session:{getSnapshot:()=>({blank:true}),
    projections:{faceOf:()=>({getSnapshot:()=>({currentValue:permission})})}}}
  const legacyOptions=[{options:{id:'team'}},{options:{id:'codex-cli-effort',order:-1}}]
  function renderSlot(name,_,opts){
    return legacyOptions.filter(e=>!opts?.only||e.options.id===opts.only)
      .map(({options:{id}})=>el('span',{className:id==='team'?'team-option':'dsc-effort',key:id}))
  }
  const nativeEntry={component:function Native(props){
    const {directory}=props
    const data=React.useSyncExternalStore(directory.subscribe,directory.getSnapshot)
    modelSeat={...props,data}
    return el('span',{'data-model':''},data.current?.model||'选择模型',
      props.renderSlot('conversation.input.model.options',{}))
  }}
  const services={
    sessions:{binding:id=>id==='S'?binding:undefined},
    conversation:{input:{for:()=>input}},
    modelDirectories:{directoryFor:()=>({store:nativeStore})},
    layout,uiWorkspace:{pickDirectory:()=>'/sample'},
    remote:{$host:{isLoopback:true}},
    remoteAccess:{source:(type,id,right)=>({
      getSnapshot:()=>type==='session'?id==='S'&&right==='session/prompt'&&promptAllowed:canCreate && type==='workspace' && id===workspace.workspaceId && right==='session/create',subscribe
    })},
    workspaces:{list:{getSnapshot:()=>snapshot,subscribe}},
    contextMenus:{register:menu=>{menus.push(menu);return ()=>menus.splice(menus.indexOf(menu),1)}}
  }
  globalThis.dshDesktop=desktop?{protocolVersion:1}:undefined
  localStorage.setItem('dsh.wb.right','true')
  localStorage.setItem('dsh.wb.inspector','"git"')
  const menusService=services.contextMenus
  delete services.contextMenus
  let installMenus
  const scope={get:name=>services[name],effect:cb=>{scope.dispose=cb()}}
  app.apply({...scope,inject:(dependencies,callback)=>{
      assert.deepEqual(dependencies,['contextMenus'])
      installMenus=()=>{services.contextMenus=menusService;callback(scope)}
    },
    slots:{inject:(_,cb)=>cb(),entriesOfSlot:name=>name==='conversation.input.model'?[nativeEntry]:
      name==='conversation.input.model.options'?legacyOptions:[],
      register:(config,c)=>{
        assert.notEqual(config.name,'sidebar','the sidebar must remain host-owned')
        slots[config.name]={config,component:c}
        return ()=>{delete slots[config.name]}
      }}})
  assert.equal(slots['sidebar.panellist'],undefined)
  assert.equal(slots['sidebar.session.action'],undefined)
  assert.equal(slots.main.config.key,'agent-workbench')
  const root=createRoot(document.getElementById('root'))
  const sessionProps={
    sessionId:'S',useWorkspaces:select=>select(snapshot),
    useSessionRetainInfo:select=>select({retainedBy:{mainView:1}})
  }
  function Conversation(){
    return el('div',{'data-conversation':'','data-composer-seat':''},
      el('button',{'aria-haspopup':'menu','aria-expanded':false},el('span',null,workspace.title)),
      el('div',{'data-hero-options':'','data-slot':'conversation.hero.options'},el('button',null,'标准模式'),
        el(slots['conversation.hero.options'].component,sessionProps)),
      el('div',{'data-native-bar':''},
        el('textarea',{'aria-label':'原生输入框',defaultValue:draft.draft,
          onInput:e=>input.setDraft(e.target.value),
          onKeyDown:e=>{if(e.key==='Enter'&&!e.shiftKey)input.submit('queue','enter')}}),
        el('button',null,'添加附件'),el('button',null,'访问模式'),
        el(nativeEntry.component,{sessionId:'S',renderSlot,directory:nativeStore,select:async()=>({ok:true})}),
        el('button',{onClick:()=>input.submit('queue','click')},'原生发送')))
  }
  function Host(){
    const active=React.useSyncExternalStore(subscribe,()=>destination)
    return el('div',{id:'frame'},
      el('aside',null,
        el('button',{onClick:()=>{nativeSessions++;layout.selectPanel(null)}},'新会话'),
        el('button',{onClick:()=>layout.selectPanel('bots')},'Bots'),
        el('div',{'data-workspace':workspace.workspaceId},workspace.title)),
      el('section',{'data-global-panel':''},el('div',{'data-slot':'main'},
        active===slots.main.config.key?el(slots.main.component):active??el(Conversation))),
      el('div',{'data-shell-overlay':''},el(slots['shell.overlay'].component)))
  }
  t.after(async()=>{await act(()=>root.unmount());dom.window.close()})
  const settle=async fn=>act(async()=>{fn?.();await new Promise(r=>setTimeout(r,20))})
  const button=(label,scope=document)=>{
    const b=[...scope.querySelectorAll('button')].find(btn=>btn.getAttribute('aria-label')===label || btn.textContent.trim()===label)
    assert.ok(b,'button '+label)
    return b
  }
  const click=async (label,scope)=>{await settle(()=>button(label,scope).click());await settle()}
  const typeDraft=(area,text)=>settle(()=>{
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype,'value').set.call(area,text)
    area.dispatchEvent(new window.Event('input',{bubbles:true}))
  })
  const choice=id=>{
    const row=document.querySelector('[role="menu"] [data-choice="'+id+'"]')
    assert.ok(row,'host menu choice '+id)
    return row
  }
  const openMenu=()=>click('切换编程助手',document.querySelector('[data-hero-options]'))
  const checkChoices=ids=>{
    const items=[...document.querySelectorAll('[role="menu"] [data-choice]')]
    assert.deepEqual(items.map(item=>item.dataset.choice),ids)
    assert.ok(items.every(item=>!item.disabled))
    assert.equal(choice('native').textContent.trim(),'DeepSeek')
    assert.equal(choice('native').getAttribute('aria-pressed'),'true')
  }
  const choose=async id=>{
    await openMenu()
    await settle(()=>choice(id).click())
    await settle()
    assert.equal(document.querySelector('[role="menu"]'),null)
  }
  const enterWorkbench=async()=>{
    await settle(()=>layout.selectPanel('agent-workbench'))
    await settle()
    assert.equal(destination,'agent-workbench')
    assert.ok(!document.querySelector('dialog[open]'),'restoring the main panel must not open the launcher')
  }
  const option=name=>{
    const row=[...document.querySelectorAll('dialog[open] .wb-option')].find(el=>el.querySelector('strong')?.textContent===name)
    assert.ok(row,'assistant '+name)
    return row
  }
  const actions=()=>commands.filter(c=>['addProject','open','start','send','inspect'].includes(c.method))
  await settle(()=>root.render(el(Host)))
  await settle()
  const native=document.querySelector('#frame > aside')
  const tree=native.querySelector('[data-workspace]')
  const newSession=button('新会话',native)
  const checkSidebar=()=>{
    assert.equal(document.querySelector('#frame > aside'),native)
    assert.equal(native.querySelector('[data-workspace]'),tree)
    assert.equal(button('新会话',native),newSession)
    assert.equal(native.querySelectorAll('button').length,2)
    assert.ok(!native.querySelector('.wb-browser,.wb-projects'))
    assert.ok(!document.querySelector('[data-wb-nav],.wb-rail'))
  }
  assert.equal(tree.textContent,'示例工作区')
  checkSidebar()
  assert.equal(destination,null)
  assert.ok(!document.querySelector('[data-dsh-workbench]'))
  const hero=document.querySelector('[data-hero-options]')
  assert.deepEqual([...hero.querySelectorAll('button')],[button('标准模式',hero),button('切换编程助手',hero)])
  assert.equal(button('切换编程助手',hero).textContent.trim(),'DeepSeek')
  assert.equal(document.querySelector('textarea[aria-label^="发送给 "]'),null)
  assert.ok(commands.some(c=>c.method==='accountList'))
  const probes=commands.filter(c=>c.method==='accountProbe').map(c=>c.params)
  for(const p of providers.filter(p=>p.available)){
    assert.ok(probes.some(q=>q.agent===p.id&&q.profile==='system'),'probe active account for '+p.id)
  }
  if(nativeOnly){
    const input=document.querySelector('textarea[aria-label="原生输入框"]')
    await typeDraft(input,'本机草稿')
    await openMenu()
    checkChoices(['native'])
    await settle(()=>choice('native').click())
    assert.equal(document.querySelector('[role="menu"]'),null)
    assert.equal(document.querySelector('textarea[aria-label="原生输入框"]'),input)
    assert.equal(input.value,'本机草稿')
    assert.deepEqual(actions(),[])
    return
  }
  await enterWorkbench()
  assert.ok(document.querySelector('[data-global-panel] [data-dsh-workbench]'))
  assert.ok(!document.querySelector('body > .wb'))
  assert.ok(document.querySelector('main > .wb-strip:first-child'))
  await click('新会话',native)
  assert.equal(nativeSessions,1)
  assert.equal(destination,null)
  assert.ok(!document.querySelector('[data-dsh-workbench]'))
  await enterWorkbench()
  await click('新建会话')
  assert.equal(nativeSessions,1)
  assert.equal(destination,'agent-workbench')
  assert.ok(button('聊天',option('codex')).disabled)
  assert.ok(button('终端',option('codex')).disabled)
  assert.equal(option('WorkBuddy').querySelector('small').textContent,'未找到 WorkBuddy 桌面版内置 CLI')
  assert.equal(option('WorkBuddy').querySelector('button'),null)
  await click('关闭对话框')

  assert.equal(menus.length,0)
  installMenus()
  assert.equal(menus.length,1)
  scope.dispose()
  assert.equal(menus.length,0)
  installMenus()
  assert.equal(menus.length,1)
  const menu=menus.find(m=>m.target==='workspace')
  assert.ok(menu,'native workspace menu')
  const target={workspaceId:workspace.workspaceId,path:workspace.path,displayTitle:workspace.title}
  const openWorkspace=async()=>{
    const items=menu.resolve(target)
    assert.equal(destination,'bots')
    await settle(()=>items[0].run())
    await settle()
    assert.equal(destination,'agent-workbench')
    const select=document.querySelector('dialog[open] select[aria-label="助手工作区"]')
    assert.ok(select)
    assert.match(select.selectedOptions[0].textContent,/示例工作区/)
    assert.match(select.selectedOptions[0].textContent,/\/native/)
    checkSidebar()
  }
  await click('Bots',native)
  services.remote.$host.isLoopback=false
  assert.deepEqual(menu.resolve(target),[])
  services.remote.$host.isLoopback=true
  assert.deepEqual(menu.resolve({...target,path:'/other'}),[])
  const staleItem=menu.resolve(target)[0]
  canCreate=false
  assert.deepEqual(menu.resolve(target),[])
  await settle(()=>staleItem.run())
  assert.equal(destination,'bots','a stale menu item must recheck permissions')
  canCreate=true
  await openWorkspace()
  snapshot.items=[{...workspace,path:'/renamed'}]
  assert.ok(!button('终端',option('codex')).disabled)
  await click('终端',option('codex'))
  assert.deepEqual(actions(),[],'a stale workspace must not attach a folder or start a terminal')
  snapshot.items=[workspace]
  await click('Bots',native)
  await openWorkspace()
  await click('关闭对话框')
  await click('项目和会话')
  assert.deepEqual(actions(),[],'navigation must not attach, open, start, send or inspect')
  await click('添加项目',document.querySelector('dialog[open]'))
  await click('新建会话')
  assert.deepEqual(actions(),[{method:'addProject',params:{path:'/sample'}}])
  await click('聊天',option('codex'))
  await click('左右分屏')
  await click('聊天',option('claude'))
  assert.equal(document.querySelectorAll('.wb-pane').length,2)
  assert.deepEqual(tabs.map(t=>[t.projectId,t.agent,t.mode]),[['P0','codex','chat'],['P0','claude','chat']])
  await click('项目和会话')
  const search=document.querySelector('dialog[open] [aria-label="搜索项目和会话"]')
  await settle(()=>{
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set.call(search,'CLAU')
    search.dispatchEvent(new window.Event('input',{bubbles:true}))
  })
  assert.deepEqual([...document.querySelectorAll('.wb-sub .wb-crop')].map(el=>el.textContent),['claude'])
  await click('claude',document.querySelector('dialog .wb-sub'))
  assert.ok(!document.querySelector('dialog[open]'))
  assert.equal(document.querySelectorAll('.wb-pane').length,2)
  const resize=width=>settle(()=>{window.innerWidth=width;window.dispatchEvent(new window.Event('resize'))})
  await resize(900)
  await click('新建会话')
  await resize(820)
  assert.equal(document.querySelector('[data-project-only]'),null)
  assert.equal(window.getComputedStyle(button('关闭对话框')).visibility,'visible')
  assert.ok(document.querySelector('.wb-dialog').open)
  await click('关闭对话框')
  document.documentElement.setAttribute('data-windows-titlebar','')
  await resize(520)
  await click('项目和会话')
  assert.equal(document.querySelector('dialog[open] [aria-label="搜索项目和会话"]').value,'')
  await click('claude',document.querySelector('dialog .wb-sub'))
  assert.ok(!document.querySelector('dialog[open]'))
  checkSidebar()
  assert.ok(!commands.some(c=>c.method==='inspect'))
  await click('文件和变更')
  assert.ok(document.querySelector('dialog[open] .wb-inspect-root'))
  assert.ok(commands.some(c=>c.method==='inspect'&&c.params.action==='git'))
  await click('关闭对话框')
  document.documentElement.removeAttribute('data-windows-titlebar')
  await resize(1200)
  await click('文件和变更')
  assert.ok(document.querySelector('.wb-inspector .wb-inspect-root'))
  await click('文件和变更')
  // Resizing the native sidebar changes the main column without a window resize.
  const bounds=document.querySelector('[data-dsh-workbench]')
  const resizeMain=width=>settle(()=>{
    Object.defineProperty(bounds,'clientWidth',{configurable:true,value:width})
    observers.get(bounds)([{target:bounds,contentRect:{width}}])
  })
  await resizeMain(670)
  await click('文件和变更')
  assert.ok(document.querySelector('dialog[open] .wb-inspect-root'))
  await click('关闭对话框')
  await resizeMain(920)
  assert.ok(!commands.some(c=>['start','send'].includes(c.method)))
  const area=document.querySelector('.wb-pane textarea')
  const hostKeys=[]
  window.addEventListener('keydown',e=>hostKeys.push(e.code))
  const newShortcut=target=>target.dispatchEvent(new window.KeyboardEvent('keydown',{
    bubbles:true,altKey:true,ctrlKey:!desktop,metaKey:desktop,code:'KeyN',key:'n'
  }))
  newShortcut(area)
  newShortcut(button('新建会话'))
  assert.deepEqual(hostKeys,['KeyN','KeyN'])
  await click('新建会话')
  newShortcut(document.querySelector('dialog[aria-modal="true"] input'))
  assert.deepEqual(hostKeys,['KeyN','KeyN'],'do not leak modal shortcuts')
  await click('关闭对话框')
  await typeDraft(area,'hello')
  await click('发送')
  await click('拒绝')
  assert.deepEqual(commands.find(c=>c.method==='respond').params,{id:'tab-0',requestId:'requestA',allow:false})
  const second=document.querySelectorAll('textarea')[1]
  await typeDraft(second,'remember me')
  const host=document.getElementById('root')
  await click('新建会话')
  assert.ok(document.querySelector('.wb-dialog'))
  await settle(()=>host.setAttribute('inert',''))
  assert.ok(!document.querySelector('[data-dsh-workbench]'))
  assert.ok(!document.querySelector('dialog[open]'))
  checkSidebar()
  await settle(()=>host.removeAttribute('inert'))
  await settle()
  assert.equal(document.querySelectorAll('textarea')[1].value,'remember me')
  await click('Bots',native)
  assert.equal(destination,'bots')
  checkSidebar()
  assert.ok(!document.querySelector('[data-dsh-workbench]'))
  const beforeReturn=actions()
  await enterWorkbench()
  assert.deepEqual(actions(),beforeReturn)
  assert.equal(document.querySelectorAll('textarea')[1].value,'remember me')
  await click('移出分屏，保留会话')
  assert.equal(document.querySelectorAll('.wb-pane').length,1)
  const drag=async (element,type,x)=>{
    const event=new window.MouseEvent(type,{bubbles:true,clientX:x,clientY:75})
    event.dataTransfer={setData(){}}
    element.getBoundingClientRect=()=>({left:0,top:0,width:300,height:150})
    await settle(()=>element.dispatchEvent(event))
  }
  const first=document.querySelector('.wb-tab')
  await drag(first,'dragstart',4)
  await drag(document.querySelector('.wb-pane'),'drop',298)
  assert.equal(document.querySelectorAll('.wb-pane').length,2)
  assert.equal(document.querySelector('textarea').value,'remember me')
  await drag(first,'dragstart',4)
  await drag(document.querySelectorAll('.wb-tab')[1],'drop',298)
  assert.ok(document.querySelector('.wb-tab').textContent.includes('claude'))

  await click('Bots',native)
  await openWorkspace()
  assert.deepEqual(actions(),beforeReturn,'preselecting another workspace must leave the current project untouched')
  await click('聊天',option('codex'))
  assert.deepEqual(actions().slice(beforeReturn.length).map(c=>c.method),['addProject','open'])
  assert.equal(projects[1].path,'/native')
  assert.equal(tabs[2].projectId,projects[1].id)
  const layouts=()=>JSON.parse(localStorage.getItem('dsh.wb.layouts'))
  const saved=layouts().P0
  assert.equal(saved.ids.length,2)
  await click('文件和变更')
  assert.ok(document.querySelector('.wb-inspector'))
  const offset=actions().length
  await click('新建会话')
  const destinationSelect=document.querySelector('dialog[open] select')
  await settle(()=>{
    destinationSelect.value='p:P0'
    destinationSelect.dispatchEvent(new window.Event('change',{bubbles:true}))
  })
  await click('聊天',option('claude'))
  assert.equal(document.querySelectorAll('.wb-pane').length,2)
  assert.deepEqual(layouts().P0,{ids:['tab-3',saved.ids[1]],vertical:saved.vertical})
  assert.ok(!document.querySelector('.wb-inspector'))
  await click('项目和会话')
  await click('native',document.querySelector('dialog[open]'))
  assert.ok(!document.querySelector('.wb-inspector'))
  assert.deepEqual(actions().slice(offset).map(c=>c.method),['open'])

  // The existing authoring controls stay mounted, including the same draft.
  await click('新会话',native)
  const bar=document.querySelector('[data-native-bar]')
  const editor=bar.querySelector('textarea')
  const plus=button('添加附件',bar),access=button('访问模式',bar)
  const sameBar=()=>{
    assert.equal(bar.querySelector('.dsc-effort'),null)
    assert.ok(bar.querySelector('.team-option'))
    assert.equal(document.querySelector('[data-native-bar]'),bar)
    assert.equal(bar.querySelector('textarea'),editor)
    assert.equal(button('添加附件',bar),plus)
    assert.equal(button('访问模式',bar),access)
    assert.equal(document.querySelectorAll('textarea').length,1)
  }
  const before=commands.length
  const writes=()=>commands.slice(before).filter(c=>!['scan','sync','accountList','accountProbe','modelList'].includes(c.method))
  const groups=()=>modelSeat.data.groups
  const current=()=>modelSeat.data.current
  const pick=async(model,effort)=>settle(()=>modelSeat.select({provider:groups()[0].id,model,reasoningEffort:effort}))
  assert.deepEqual(groups().map(g=>g.id),['deepseek-account'])
  assert.deepEqual(modelSeat.data.failures,[])
  assert.equal(nativeState.groups.length,3)
  const fast=()=>bar.querySelector('button[aria-label="快速模式"]')
  assert.equal(fast(),null)
  assert.equal((await modelSeat.select({provider:'codex-cli',model:'gpt'})).ok,false)
  await typeDraft(editor,'one draft')
  await openMenu()
  checkChoices(['native','codex','claude'])
  assert.equal(document.querySelector('[role=menu] footer'),null)
  await settle(()=>choice('codex').click())
  sameBar()
  assert.equal(editor.value,'one draft')
  assert.deepEqual(current(),{provider:'workbench-codex',model:'code-main',reasoningEffort:'ultra'})
  assert.deepEqual(groups()[0].models.map(row=>row.id),['code-main','code-mini'])
  assert.equal(fast(),null,'no speed capability for this model')
  await pick('code-mini')
  assert.equal(current().reasoningEffort,'high')
  assert.equal(fast().getAttribute('aria-pressed'),'false')
  await click('快速模式',bar)
  assert.equal(fast().getAttribute('aria-pressed'),'true')
  await click('快速模式',bar)
  assert.equal(fast().getAttribute('aria-pressed'),'false')
  await click('快速模式',bar)
  sameBar()
  await pick('code-mini','ultra')
  assert.equal(current().reasoningEffort,'high','previous model level is not supported')
  await pick('code-mini','medium')
  assert.equal(current().reasoningEffort,'medium')
  assert.equal(fast().getAttribute('aria-pressed'),'true')
  await choose('claude')
  assert.equal(fast(),null)
  sameBar()
  assert.equal(current().model,'claude-one')
  assert.equal(groups()[0].models[0].reasoning,undefined)
  assert.equal(editor.value,'one draft')
  await choose('native')
  sameBar()
  assert.deepEqual(current(),nativeState.current)
  assert.equal(editor.value,'one draft')
  assert.deepEqual(groups().map(g=>g.id),['deepseek-account'])
  const late=modelGate=Promise.withResolvers()
  await choose('claude')
  await settle(()=>input.submit())
  assert.match(notice,/读取模型/)
  modelGate=null
  await choose('codex')
  await settle(()=>late.resolve({current:'late',models:[]}))
  assert.equal(current().model,'code-mini')
  assert.equal(current().reasoningEffort,'medium')
  assert.equal(fast().getAttribute('aria-pressed'),'true')
  sameBar()
  assert.deepEqual(writes(),[])
  const send=()=>click('原生发送',bar)
  draft.attachmentIds=['pending']
  await send()
  assert.match(notice,/附件/)
  draft.attachmentIds=[]
  draft.phase='claimed'
  await send()
  assert.match(notice,/原生命令/)
  draft.phase='plain'
  promptAllowed=false
  await send()
  promptAllowed=true
  canCreate=false
  await send()
  canCreate=true
  const chip=document.querySelector('[data-composer-seat] > button[aria-haspopup="menu"] span')
  chip.textContent='pending'
  await send()
  chip.textContent=workspace.title
  layout.beginNavigation()
  await send()
  await openMenu()
  assert.equal(choice('codex').disabled,true)
  await settle(()=>choice('native').click())
  layout.navigation.abort()
  await choose('codex')
  assert.equal(nativeSends,0)
  assert.equal(editor.value,'one draft')
  assert.deepEqual(writes(),[])
  const restore=catalogs.codex
  catalogs.codex={...restore,models:restore.models.map(m=>({...m,fast:undefined}))}
  await choose('native')
  await choose('codex')
  assert.equal(fast(),null)
  assert.equal(current(),null)
  await send()
  assert.deepEqual(writes(),[])
  catalogs.codex={current:'code-main',models:[]}
  await choose('native')
  await choose('codex')
  assert.equal(current(),null)
  await send()
  assert.deepEqual(writes(),[])
  catalogs.codex=restore
  await choose('native')
  await choose('codex')
  assert.equal(current().reasoningEffort,'medium')
  permission='read-only'
  await send()
  const sent=writes()
  assert.deepEqual(sent.map(c=>c.method),['addProject','open','send'])
  assert.equal(sent[0].params.path,'/native')
  assert.equal(sent[1].params.projectId,projects[1].id)
  assert.equal(sent[1].params.agent,'codex')
  assert.equal(sent[1].params.profile,'system')
  assert.equal(sent[1].params.model,'code-mini')
  assert.equal(sent[1].params.effort,'medium')
  assert.equal(sent[1].params.fast,true)
  assert.equal(sent[1].params.readOnly,true)
  assert.equal(sent[1].params.prepare,true)
  assert.equal(sent[2].params.text,'one draft')
  assert.equal(draft.draft,'')
  assert.equal(destination,'agent-workbench')
  assert.equal(document.querySelector('.wb-pane .wb-post.user').textContent,'one draft')
  checkSidebar()
  catalogs.codex.models[0].fast=null
  await click('新会话',native)
  await choose('codex')
  assert.equal(current().model,'code-main')
  assert.equal(current().fast,null)
  assert.equal(document.querySelector('.wb-cli-fast').getAttribute('aria-pressed'),'false')
  assert.equal(current().reasoningEffort,'ultra')
  await typeDraft(document.querySelector('[aria-label="原生输入框"]'),'only send once')
  sendGate=Promise.withResolvers()
  await settle(()=>input.submit('queue','enter'))
  const pending=writes()
  assert.deepEqual(pending.slice(sent.length).map(c=>c.method),['addProject','open','send'])
  assert.equal(pending.at(-1).params.text,'only send once')
  assert.equal(pending.at(-2).params.fast,undefined,'other CLI speed tiers pass through untouched')
  assert.equal(document.querySelector('.wb-cli-fast').disabled,true)
  assert.ok(modelSeat.locked)
  await settle(()=>input.submit())
  assert.deepEqual(writes(),pending)
  await click('Bots',native)
  await click('新会话',native)
  await settle(()=>input.submit())
  assert.equal(nativeSends,0)
  input.setDraft('a newer draft')
  await settle(()=>sendGate.resolve())
  assert.equal(destination,null)
  assert.equal(draft.draft,'a newer draft')
  assert.deepEqual(writes(),pending)
  await settle(()=>input.submit())
  assert.equal(nativeSends,1)
  await choose('codex')
  assert.equal(current().provider,'workbench-codex')
  const now=Date.now
  states.codex='signedOut'
  Date.now=()=>now()+61000
  try{await openMenu();await settle()}finally{Date.now=now}
  assert.equal(document.querySelector('[data-choice="codex"]'),null)
  assert.deepEqual(groups().map(g=>g.id),['deepseek-account'])
  assert.equal(draft.draft,'a newer draft')
  await settle(()=>input.submit())
  assert.match(notice,/重新选择助手/)
  assert.equal(nativeSends,1)
  assert.deepEqual(writes(),pending)
  await settle(()=>choice('native').click())
  await settle(()=>input.submit())
  assert.equal(nativeSends,2)
  scope.dispose()
})

test('unmount keeps pending writes ordered for each PTY generation', async ()=>{
  const {enqueue}=await import('../ui/replay.js')
  const first=Promise.withResolvers()
  const seen=[]
  const send=(generation,word)=>enqueue(generation,async ()=>{
    if(word==='abc')await first.promise
    seen.push(word)
  },assert.fail)
  const sent=[send('old','abc'),send('old','d'),send('old','\r')]
  await send('other','separate')
  first.resolve()
  await Promise.all([...sent,send('old','remounted')])
  assert.deepEqual(seen,['separate','abc','d','\r','remounted'])
})

test('terminal remount suppresses replayed cursor responses and sends new ones', async ()=>{
  const {paint}=await import('../ui/replay.js')
  const {Terminal}=createRequire(import.meta.url)('@xterm/xterm')
  const updates=[]
  const show=async (content)=>{
    const term=new Terminal()
    const stream={term,ready(){term.options.disableStdin=false}}
    term.onData(data=>{if(!stream.replaying)updates.push(data)})
    paint(stream,{content,end:content.length,generation:'X'})
    await new Promise(resolve=>term.write('',resolve))
    term.dispose()
  }
  const output='abc\x1b[6n'
  await show(output)
  await show(output)
  await show(output+'de\x1b[6n')
  assert.deepEqual(updates,['\x1b[1;4R','\x1b[1;6R'])
})
