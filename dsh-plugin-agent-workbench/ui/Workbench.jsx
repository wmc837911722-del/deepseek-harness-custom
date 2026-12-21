import React, { useRef, useState, useEffect } from 'react'
import { Plus, X, ArrowLeft, ChevronRight, FolderOpen, FolderPlus, PanelRight, Search,
  Columns2, Rows2, RefreshCw, SquareTerminal, History, Pencil, Square, Check,
  LayoutGrid, FolderMinus, MessageSquare, ArrowLeftRight, Link2, AlertCircle } from 'lucide-react'
import { Logo, Btn, Dialog, Dot, grip, statusLabel } from './common.jsx'
import { Terminal } from './Terminal.jsx'
import { Chat } from './Chat.jsx'
import { useFeed } from './feed.js'
import { Inspector } from '../project/Inspector.jsx'
import './style.css'

const clamp = (n,lo,hi)=>Math.max(lo,Math.min(hi,n))
const running = t=>['running','approval','cancelling'].includes(t.status)
function local(key,init) {
  try { return JSON.parse(localStorage.getItem('dsh.wb.'+key)) ?? init } catch { return init }
}
function usePreference(name,init) {
  const [state,set] = useState(()=>local(name,init))
  useEffect(()=>{try {localStorage.setItem('dsh.wb.'+name,JSON.stringify(state))} catch {}},[name,state])
  return [state,set]
}

function Launcher({agents,launch,rescan,projects,project,workspace,workspaces,picker,close,busy,split}){
  const [model,setModel]=useState('')
  const [selection,setSelection]=useState(workspace)
  const [error,setError]=useState('')
  const selected=selection??project
  const value=target=>target?.workspaceId?'w:'+target.workspaceId:target?.id?'p:'+target.id:target?.path?'folder':''
  const options=split?[project].filter(Boolean):[...projects,...workspaces]
  const hasProject=!!selected
  async function pick(){
    try{
      const path=await picker()
      if(path){setSelection({path});setError('')}
    }catch(e){setError(e.message)}
  }
  return <Dialog title={split?'分屏 · 选择编程助手':'选择编程助手'} close={busy?()=>{}:close}>
    <div className="wb-destination">
      <FolderOpen size={16}/>
      <select aria-label="助手工作区" disabled={busy||split} title={selected?.path}
        value={value(selected)} onChange={e=>{setSelection(options.find(t=>value(t)===e.target.value));setError('')}}>
        {!hasProject && <option value="" disabled>选择工作区或文件夹</option>}
        {value(selected)==='folder' && <option value="folder">{selected.path}</option>}
        {options.map(t=><option key={value(t)} value={value(t)}>{t.workspaceId && t.title==='default-workspace'?'默认工作区':t.title||t.name} · {t.path}</option>)}
      </select>
      {!split && <Btn title="选择文件夹" disabled={busy} onClick={pick}><FolderPlus size={16}/></Btn>}
    </div>
    {error && <p role="alert">{error}</p>}
    <p>使用助手自己的账号和工具。{!hasProject && '请先选择工作目录。'}</p>
    <div className="wb-agentlist">
      {agents.map(a=><div className="wb-option" key={a.id}>
        <Logo agent={a.id}/><div className="wb-space"><strong>{a.name}</strong>
        {a.reason && <small>{a.reason}</small>}</div>
        {a.chat && <button className="wb-quiet" disabled={!hasProject||busy} onClick={()=>launch(a.id,'chat',model.trim(),selected)}>聊天</button>}
        {a.terminal && <button className="wb-quiet" disabled={!hasProject||busy} onClick={()=>launch(a.id,'terminal','',selected)}>终端</button>}
        {!a.terminal && !a.chat && <small>不可用</small>}
      </div>)}
    </div>
    <footer>
      <input type="text" maxLength={150} aria-label="聊天模型 ID" value={model} onChange={e=>setModel(e.target.value)} placeholder="聊天模型 ID（可选，默认沿用助手设置）"/>
      <button className="wb-quiet" onClick={rescan}><RefreshCw size={13}/> 重新检测</button>
    </footer>
  </Dialog>
}

function Start({project,agents,open,add,launch,busy}){
  const chat=agents.find(a=>a.id==='dsh' && a.chat)
  const terminal=agents.find(a=>a.id==='shell' && a.terminal)
  return <div className="wb-start"><div>
    <Logo agent="dsh" size={30}/>
    <h2 title={project?.path}>{project?.name || '打开项目'}</h2>
    <p>{project?'选择一个助手，或在这个项目中打开终端。':'选择一个文件夹，开始在同一窗口使用多个编程助手。'}</p>
    {!project && <button className="wb-solid" onClick={add}><FolderOpen size={16}/> 选择文件夹</button>}
    <div className="wb-launches">
      {project && chat && <button disabled={busy} onClick={()=>launch(chat.id,'chat')}><MessageSquare size={16}/>与 DeepSeek Harness 聊天</button>}
      <button onClick={open}><LayoutGrid size={16}/>选择助手和模型</button>
      {project && terminal && <button disabled={busy} onClick={()=>launch('shell','terminal')}><SquareTerminal size={16}/>打开本机终端</button>}
    </div>
  </div></div>
}

function Split({vertical,children}){
  const [ratio,setRatio]=useState(50)
  const box=useRef()
  return <div ref={box} className={'wb-split '+(vertical?'vertical':'')}>
    <div style={{flexBasis:ratio+'%'}}>{children[0]}</div>
    <div className="wb-divider" role="separator" aria-label="调整分屏大小" onPointerDown={event=>{
      const node=event.currentTarget
      const rect=box.current.getBoundingClientRect()
      node.setPointerCapture(event.pointerId)
      node.onpointermove=e=>setRatio(clamp(100*(vertical?(e.clientY-rect.top)/rect.height:(e.clientX-rect.left)/rect.width),20,80))
      node.onlostpointercapture=()=>{node.onpointermove=null}
    }}/>
    <div style={{flex:1}}>{children[1]}</div>
  </div>
}

function edge(event) {
  const {left,top,width,height}=event.currentTarget.getBoundingClientRect()
  const x=(event.clientX-left)/width, y=(event.clientY-top)/height
  const near=Math.min(x,1-x,y,1-y)
  if(!(near<0.24))return 'center'
  return near===x?'left':near===1-x?'right':near===y?'top':'bottom'
}

export function Workbench({exit,rpc,picker,requests,workspaces,resolveWorkspace,draftStore,styles}){
  const [current,setCurrent]=usePreference('project',null)
  const [layouts,setLayouts]=usePreference('layouts',{})
  const [order,setOrder]=usePreference('order',[])
  const [inspectorProject,setInspectorProject]=useState(null)
  const [R,setR]=usePreference('rightSize',288)
  const [mode,setMode]=usePreference('inspector','files')
  const [search,setSearch]=useState('')
  const [focus,setFocus]=useState(0)
  const [modal,setModal]=useState(null)
  const [toast,notify]=useState('')
  const [busy,setBusy]=useState(false)
  const busyRef=useRef(false)
  const [intent,setIntent]=useState(null)
  const [viewport,width]=useState(window.innerWidth)
  const [dragging,drag]=useState(null)
  const localDrafts=useRef({})
  const drafts=draftStore||localDrafts
  const [hint,setHint]=useState(null)
  function endDrag(){drag(null);setHint(null)}
  const file=useRef(null)
  const [views,setViews]=useState([])
  const {board,error,refresh}=useFeed(rpc,views)
  const {tabs,agents,projects,details}=board
  const project=projects.find(x=>x.id===current)||projects[0]
  const pid=project?.id
  const layout=layouts[pid]||{}
  const openTabs=tabs.filter(t=>t.open && t.projectId===pid).sort((a,b)=>
    (order.includes(a.id)?order.indexOf(a.id):Infinity)-(order.includes(b.id)?order.indexOf(b.id):Infinity))
  const at=id=>openTabs.find(t=>t.id===id)
  const paneTabs=(layout.ids||[]).map(at).filter(Boolean)
  if (!paneTabs.length && openTabs.length) paneTabs.push(openTabs[0])
  const ids=paneTabs.map(t=>t.id)
  const idx=clamp(focus,0,Math.max(0,ids.length-1))
  const single=ids.length<2
  const lookup=id=>agents.find(a=>a.id===id) || {id,name:id}
  const active=tabs.filter(t=>running(t))
  const history=modal?.type==='history'?tabs.filter(t=>t.projectId===pid&&!t.open).sort((a,b)=>b.updated-a.updated):[]
  const inspectorDialog=viewport<=740
  const rightVisible=!!pid && inspectorProject===pid && !inspectorDialog
  React.useLayoutEffect(()=>{
    setInspectorProject(null)
    setModal(m=>m?.type==='inspector'?null:m)
  },[pid])
  const strip=useRef()
  const bounds=useRef()
  React.useLayoutEffect(()=>{
    const measure=()=>width(bounds.current?.clientWidth||window.innerWidth)
    measure()
    const observer=window.ResizeObserver && new window.ResizeObserver(measure)
    observer?.observe(bounds.current)
    window.addEventListener('resize',measure)
    return ()=>{observer?.disconnect();window.removeEventListener('resize',measure)}
  },[])
  React.useLayoutEffect(()=>{
    strip.current?.querySelector('.wb-tab.selected')?.scrollIntoView?.({block:'nearest',inline:'nearest'})
  },[ids[idx],order,viewport,rightVisible])
  useEffect(()=>{setViews(ids)},[ids.join(',')])
  useEffect(()=>{if(toast){const t=setTimeout(()=>notify(''),5200);return()=>clearTimeout(t)}},[toast])
  async function act(method,params) {
    try {return await rpc(method,params)}
    catch(e){notify(e.message);return false}
    finally{refresh()}
  }
  const close=()=>setModal(null)
  function select(id,list=ids,vertical=layout.vertical,projectId=pid){
    if (!projectId)return
    const distinct=[...new Set(list.filter(Boolean))].slice(0,4)
    setLayouts(all=>({...all,[projectId]:{ids:distinct,vertical}}))
    setFocus(Math.max(0,distinct.indexOf(id)))
  }
  function show(id,split=false,axis,projectId=pid){
    const same=projectId===pid
    const saved=layouts[projectId]
    const list=same?[...ids]:(saved?.ids||[]).filter(key=>tabs.some(t=>t.id===key && t.open && t.projectId===projectId))
    if (!list.includes(id)) {
      if(split && list.length<4)list.push(id)
      else list[same?idx:0]=id
    }
    setCurrent(projectId)
    select(id,list,axis??saved?.vertical??false,projectId)
  }
  async function launch(agent,mode,model='',target=project){
    if(busyRef.current || !target)return
    busyRef.current=true
    setBusy(true)
    try {
      if(target.workspaceId && !resolveWorkspace(target)){
        close();setIntent(null);notify('工作区已变更或当前不可用，请重新选择。');return
      }
      const projectId=target.workspaceId||!target.id?await act('addProject',{path:target.path}):target.id
      if(!projectId){close();setIntent(null);return}
      const id=await act('open',{projectId,agent,mode,model})
      if(!id){close();setIntent(null);return}
      setOrder(o=>[...o,id])
      show(id,!!intent,intent?.vertical,projectId)
      setIntent(null)
      close()
      if(mode==='terminal')await act('start',{id})
    }finally{busyRef.current=false;setBusy(false)}
  }
  async function add(){
    try {
      const path=await picker()
      if(!path)return
      close()
      const projectId=await act('addProject',{path})
      if(!projectId)return
      setSearch('');setCurrent(projectId);setFocus(0)
    }catch(e){notify(e.message)}
  }
  function choose(split=null,workspace){
    setIntent(split)
    const options=workspaces()
    setModal({type:'agents',workspace,options})
  }
  const [incoming,accept]=useState(null)
  React.useLayoutEffect(()=>requests.subscribe(request=>{
    if(request?.id)accept(request)
    else if(request?.workspace)choose(null,request.workspace)
  }),[requests])
  React.useLayoutEffect(()=>{
    if(!incoming||!board.instance)return
    const tab=tabs.find(t=>t.id===incoming.id && t.projectId===incoming.projectId && t.open)
    if(!tab)return
    show(tab.id,false,undefined,tab.projectId)
    accept(null)
  },[incoming,tabs,board.instance])
  function split(vertical){
    if(ids.length===4){notify('当前已显示四个窗格。');return}
    const tab=openTabs.find(t=>!ids.includes(t.id))
    if(tab)show(tab.id,true,vertical)
    else choose({vertical})
  }
  async function restore(t){
    if (t.open || await act('restore',{id:t.id})){show(t.id,false,undefined,t.projectId);close()}
  }
  function ask(title,info,action,proceed='确认'){
    setModal({type:'confirm',title,info,action,proceed})
  }
  function closeTab(t){
    const finish=async()=>{
      if(!await act('close',{id:t.id,confirm:running(t)}))return
      delete drafts.current[t.id]
      const next=ids.filter(id=>id!==t.id)
      if(!next.length)next.push(openTabs.find(a=>a.id!==t.id)?.id)
      select(next[0],next)
    }
    if(running(t)||drafts.current[t.id]) ask('关闭会话？','将停止当前进程并丢弃未发送的草稿。聊天记录仍可从历史记录查看。',finish,'停止并关闭')
    else finish()
  }
  function switchMode(t) {
    const next=t.mode==='terminal'?'chat':'terminal'
    if(!t.canResume && (t.hasHistory||t.mode==='terminal')){
      ask('另开独立会话？','这个会话无法自动接续到另一种模式。原标签和内容将保留。',()=>launch(t.agent,next),'新建会话')
      return
    }
    const run=async()=>{
      if(await act('switch',{id:t.id,mode:next,confirm:running(t)}) && next==='terminal')await act('start',{id:t.id})
    }
    if(running(t)) ask('结束终端并回到聊天？','当前终端进程将停止。聊天继续使用此前的会话编号。',run,'切换')
    else run()
  }
  function attach() {
    return new Promise(resolve=>{
      if(file.current)file.current(null)
      file.current=resolve
      setModal({type:'file',path:'',projectId:pid})
    })
  }
  const getLauncher=()=> <Launcher agents={agents} launch={launch} close={()=>{setIntent(null);close()}}
     rescan={()=>act('scan')} busy={busy} project={project} projects={projects}
     workspaces={modal.options} workspace={modal.workspace} picker={picker} split={!!intent}/>
  function pane(tab,n) {
    const a=lookup(tab.agent)
    const other=tab.mode==='chat'?'terminal':'chat'
    return <div key={tab.id} className={'wb-pane '+(idx===n&&!single?'focused':'')} onPointerDown={()=>setFocus(n)}
      data-drop={hint?.id===tab.id?hint.side:undefined}
      onDragLeave={e=>{if(!e.currentTarget.contains(e.relatedTarget))setHint(null)}}
      onDragOver={e=>{
        if(!at(dragging))return
        e.preventDefault()
        const side=ids.includes(dragging)||ids.length>=4?'center':edge(e)
        if(hint?.id!==tab.id||hint.side!==side)setHint({id:tab.id,side})
      }}
      onDrop={e=>{
        if(!at(dragging))return
        e.preventDefault()
        const list=[...ids], from=list.indexOf(dragging)
        let axis=layout.vertical
        const side=edge(e)
        if(from>=0) [list[n],list[from]]=[list[from],list[n]]
        else if(side!=='center' && list.length<4){
          const before=side==='left'||side==='top'
          axis=side==='top'||side==='bottom'
          if(list.length===1) list.splice(before?0:1,0,dragging)
          else {
            // For three or four panes, pair the target with its new neighbour.
            axis=!axis
            const pair=before?[dragging,tab.id]:[tab.id,dragging]
            list.splice(n,1)
            list.splice(n===2?2:0,0,...pair)
          }
        }else list[n]=dragging
        select(dragging,list,axis);endDrag()
      }}>
      <header className="wb-head">
        <Logo agent={a.id} size={16}/><strong className="wb-crop" title={a.name}>{a.name}</strong>
        <Dot status={tab.status}/><small>{statusLabel[tab.status]}</small>
        <div className="wb-space"/>
        {tab.saveError && <span title="本地记录保存失败">⚠</span>}
        {a[other] && <Btn disabled={tab.mode==='chat'&&running(tab)} title={other==='terminal'?'切换至终端':'切换至聊天'} onClick={()=>switchMode(tab)}>
          {other==='terminal'?<SquareTerminal size={15}/>:<MessageSquare size={15}/>}</Btn>}
        {tab.mode==='terminal' && tab.active && <Btn title="停止终端" onClick={()=>ask('停止终端？','前台命令和终端进程将一起退出。',()=>act('cancel',{id:tab.id}),'停止')}><Square size={13}/></Btn>}
        {!single && <Btn title="移出分屏，保留会话" onClick={()=>select(null,ids.filter(id=>id!==tab.id))}><X size={15}/></Btn>}
      </header>
      {tab.mode==='terminal'
        ? <Terminal tab={tab} detail={details[tab.id]} rpc={rpc} act={act} notify={notify}/>
        : <Chat tab={tab} detail={details[tab.id]} agent={a} act={act} drafts={drafts} attach={attach} project={project} notify={notify}/>}
    </div>
  }

  const filter=search.trim().toLowerCase()
  const matches=value=>value.toLowerCase().includes(filter)
  const rows=modal?.type==='projects'?projects.map(p=>{
    const sessions=p.id===pid ? openTabs : tabs.filter(t=>t.projectId===p.id && t.open)
    const full=matches(p.name)||matches(p.path)
    const visible=full?sessions:sessions.filter(t=>matches(t.title)||matches(lookup(t.agent).name))
    if(!full && !visible.length)return null
    return {p,visible}
  }).filter(Boolean):[]
  function navigate(projectId,tab){
    setSearch('')
    close()
    if(!tab){setCurrent(projectId);setFocus(0);return}
    show(tab.id,false,undefined,projectId)
  }
  const tabLinks=t=><div className={'wb-row '+(ids[idx]===t.id?'selected':'')} key={t.id}>
    <button className="wb-row-main" title={t.title} onClick={()=>navigate(t.projectId,t)}><Logo agent={t.agent} size={15}/><span className="wb-crop">{t.title}</span><Dot status={t.status}/></button>
    <Btn title="重命名" onClick={()=>setModal({type:'rename',tab:t})}><Pencil size={12}/></Btn>
  </div>

  const renderPanes=()=>{
    if (!board.instance) return <div className="wb-loading" role="status">{error?'等待重新连接…':'正在打开工作台…'}</div>
    if (!ids.length) return <Start project={project} agents={agents} open={()=>choose()} add={add} launch={launch} busy={busy}/>
    if (single) return pane(paneTabs[0],0)
    const group=(start,end)=>{
      if(end-start===1)return pane(paneTabs[start],start)
      return <Split vertical={!layout.vertical}>{pane(paneTabs[start],start)}{pane(paneTabs[start+1],start+1)}</Split>
    }
    const mid=Math.ceil(ids.length/2)
    return <Split vertical={layout.vertical}>{group(0,mid)}{group(mid,ids.length)}</Split>
  }
  const projectList=()=> <div className="wb-browser">
    <div className="wb-search">
      <Search size={15}/>
      <input autoFocus aria-label="搜索项目和会话" placeholder="搜索项目和会话" value={search}
        onKeyDown={e=>{if(e.key==='Escape'&&search&&!e.nativeEvent.isComposing){e.preventDefault();setSearch('')}}}
        onChange={e=>setSearch(e.target.value)}/>
      {search && <Btn title="清空搜索" onClick={()=>setSearch('')}><X size={13}/></Btn>}
    </div>
    <header className="wb-side-label">项目 <div className="wb-space"/><Btn title="添加项目" onClick={add}><FolderPlus size={16}/></Btn></header>
    <div className="wb-tree">
      {rows.map(({p,visible})=><div key={p.id}>
        <div className={'wb-row '+(p.id===pid?'current':'')}>
          <button className="wb-row-main" title={p.path} onClick={()=>navigate(p.id)}>
            <FolderOpen size={16}/><strong className="wb-crop">{p.name}</strong>
            {active.some(t=>t.projectId===p.id) && <Dot status={active.some(t=>t.projectId===p.id&&t.status==='approval')?'approval':'running'}/>}
          </button>
          {p.id===pid && <Btn title="新会话" onClick={()=>choose()}><Plus size={15}/></Btn>}
          {!tabs.some(t=>t.projectId===p.id && t.open) &&
          <Btn title="移出项目列表" onClick={()=>ask('移出项目列表？','关联会话会从工作台隐藏，磁盘上的项目文件不受影响。',()=>act('forget',{projectId:p.id}),'移出')}><FolderMinus size={13}/></Btn>}
        </div>
        {(p.id===pid||filter) && visible.length>0 && <div className="wb-sub">{visible.map(tabLinks)}</div>}
      </div>)}
      {board.instance && !projects.length && <button className="wb-add" onClick={add}><Plus size={15}/>添加项目</button>}
      {filter && projects.length>0 && !rows.length && <p className="wb-no-results">没有匹配的项目或会话</p>}
    </div>
  </div>
  const completeFile=path=>{file.current?.(path);file.current=null;close()}
  const concurrency = openTabs.filter(t=>running(t)&&t.agent!=='shell').length>1
  return <div className="wb" ref={bounds} data-dsh-workbench="" onKeyDown={e=>{
    // Keep host shortcuts available on the page and in the chat composer.
    if(modal || e.defaultPrevented || e.nativeEvent.isComposing || e.target.closest('.wb-pty'))e.stopPropagation()
  }}>
    {paneTabs.some(tab=>tab.mode==='terminal') && <style>{styles.terminal}</style>}
    <style>{styles.panel}</style>
    <div className="wb-body">
      <main>
        <header className="wb-strip" data-window-drag="">
          <Btn title="返回 Harness" onClick={exit}><ArrowLeft size={16}/></Btn>
          <button className="wb-project-menu" aria-label="项目和会话" aria-haspopup="dialog" title={project?.path||'项目和会话'}
            onClick={()=>{setSearch('');setModal({type:'projects'})}}>
            <FolderOpen size={15}/><span className="wb-crop">{project?.name||'项目'}</span><ChevronRight size={12}/>
          </button>
          <div className="wb-tabs" ref={strip}>
            {openTabs.map(t=><div key={t.id} draggable onDragStart={e=>{e.dataTransfer.setData('text/plain',t.title);drag(t.id)}} onDragEnd={endDrag}
              onDragOver={e=>{if(dragging)e.preventDefault()}}
              onDrop={e=>{
                if(!at(dragging)||dragging===t.id)return
                e.preventDefault()
                const keys=openTabs.map(t=>t.id).filter(x=>x!==dragging)
                const {left,width}=e.currentTarget.getBoundingClientRect()
                const after=e.clientX>=left+width/2
                keys.splice(keys.indexOf(t.id)+(after?1:0),0,dragging)
                setOrder(o=>[...o.filter(x=>!at(x)),...keys]);endDrag()
              }}
              className={'wb-tab '+(ids[idx]===t.id?'selected':ids.includes(t.id)?'visible':'')}>
              <button onClick={e=>show(t.id,e.shiftKey)} title={t.title+' · 拖至窗格边缘或按 Shift 点按分屏'}><Logo agent={t.agent} size={14}/>
                <span className="wb-crop">{t.title}</span>{t.mode==='terminal'&&t.agent!=='shell'&&<SquareTerminal size={13}/>}
              </button>
              <Btn title="关闭会话" onClick={()=>closeTab(t)}><X size={13}/></Btn>
            </div>)}
          </div>
          <Btn title="新建会话" onClick={()=>choose()}><Plus size={17}/></Btn>
          <div className="wb-space"/>
          {!single && <Btn title="交换窗格" onClick={()=>select(ids[idx],[...ids].reverse())}><ArrowLeftRight size={16}/></Btn>}
          <Btn title="左右分屏" disabled={!ids.length} onClick={()=>split(false)}><Columns2 size={16}/></Btn>
          <Btn title="上下分屏" disabled={!ids.length} onClick={()=>split(true)}><Rows2 size={16}/></Btn>
          {project && <Btn title="新建本机终端" disabled={busy||!lookup('shell').terminal} onClick={()=>launch('shell','terminal')}><SquareTerminal size={17}/></Btn>}
          <Btn title="历史会话" disabled={!project} onClick={()=>setModal({type:'history'})}><History size={16}/></Btn>
          <Btn title="文件和变更" selected={rightVisible} disabled={!project} onClick={()=>inspectorDialog?setModal({type:'inspector',projectId:pid}):setInspectorProject(rightVisible?null:pid)}>
            <PanelRight size={17}/></Btn>
        </header>
        {(error||toast) && <div role="alert" className="wb-alert"><AlertCircle size={15}/>{toast||error}<div className="wb-space"/><Btn title="重试" onClick={()=>{notify('');act('scan')}}><RefreshCw size={14}/></Btn></div>}
        {concurrency && <div className="wb-warn">多个助手正在同一目录运行，请避免同时修改同一文件。</div>}
        <div className="wb-grid">{renderPanes()}</div>
      </main>
      {rightVisible && <><div className="wb-grip" role="separator" onPointerDown={grip(R,v=>setR(clamp(v,250,440)),true)}/>
        <div className="wb-inspector" style={{width:clamp(R,250,Math.min(440,viewport*.32))}}>
          <Inspector project={project} rpc={rpc} mode={mode} onMode={setMode} refreshKey={active.length}/>
        </div></>}
    </div>
    <footer className="wb-bar">
      <Link2 size={13}/>{board.instance&&!error?'本机已连接':'正在连接'}<span>·</span>{active.length} 个运行中
      <div className="wb-space"/><span className="wb-crop">{project?.path || 'DeepSeek Harness'}</span>
    </footer>
    {modal?.type==='projects' && <Dialog title="项目和会话" close={close}>{projectList()}</Dialog>}
    {modal?.type==='agents' && getLauncher()}
    {modal?.type==='inspector' && project && modal.projectId===pid && <Dialog title="项目检查" close={close}><div style={{height:'60vh'}}><Inspector project={project} rpc={rpc} mode={mode} onMode={setMode} refreshKey={active.length}/></div></Dialog>}
    {modal?.type==='confirm' && <Dialog title={modal.title} close={close}><p>{modal.info}</p>
      <footer><button className="wb-quiet" onClick={close}>取消</button><button className="wb-solid" onClick={()=>{close();modal.action()}}>{modal.proceed}</button></footer></Dialog>}
    {modal?.type==='history' && <Dialog title="当前项目的历史会话" close={close}>
      {!history.length && <p>已关闭的会话会显示在这里。</p>}
      {history.map(t=><button key={t.id} className="wb-history" onClick={()=>restore(t)}><Logo agent={t.agent}/><span className="wb-crop">{t.title}</span>
        <div className="wb-space"/><small>{new Date(t.updated).toLocaleDateString()}</small><ChevronRight size={14}/></button>)}
    </Dialog>}
    {modal?.type==='rename' && <Dialog title="重命名会话" close={close}>
      <form onSubmit={async e=>{e.preventDefault();if(await act('rename',{id:modal.tab.id,title:e.currentTarget.elements.title.value}))close()}}>
        <input autoFocus name="title" aria-label="会话名称" required maxLength={100} defaultValue={modal.tab.title}/>
        <button className="wb-solid"><Check size={15}/> 保存</button></form></Dialog>}
    {modal?.type==='file' && <Dialog title="引用文件路径" close={()=>completeFile(null)}>
      <p>输入相对于当前项目的文件路径，发送时助手会看到文件名。</p>
      <form onSubmit={async e=>{
        e.preventDefault()
        const path=e.currentTarget.elements.path.value
        try {await rpc('inspect',{projectId:modal.projectId,action:'read',path});completeFile(path)}
        catch(e){setModal(m=>m?.type==='file'?{...m,error:e.message}:m)}
      }}><input name="path" required autoFocus placeholder="例如 src/index.ts" aria-label="文件路径"/><button className="wb-solid">引用</button></form>
      {modal.error && <p>{modal.error}</p>}
    </Dialog>}
  </div>
}
