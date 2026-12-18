import React,{useEffect,useState,useRef} from 'react'
import {ChevronDown,RefreshCw,Search,UsersRound,Plus,Copy,Check,Monitor,ArrowUpRight} from 'lucide-react'
import {ProviderLogo} from './common.jsx'
import {isConnected,statusFor} from './account-store.js'
import './accounts.css'

const section='agent-workbench.accounts'
const labels={pending:'检测中',connected:'已连接',configured:'已配置',signedOut:'未登录',unknown:'待确认',
  disabled:'未启用',offline:'未连接',missing:'未安装',unsupported:'暂不支持',error:'检测异常'}
const description=state=>labels[state]||'待确认'
const timeLabel=time=>new Date(time).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'})
const count=data=>data.providers.filter(p=>isConnected(data,p)).length
const Dot=({state})=><i aria-hidden="true" className={'wb-ac-dot wb-ac-'+state}/>
const Summary=({data})=><span>{data.providers.length?count(data)+'/'+data.providers.length+' 已连接':data.loading?'正在检测':data.error?'检测失败':'未连接'}</span>

function Usage({windows}){
  return <div className="wb-ac-usage">{windows.map(({minutes,percent,resetsAt},i)=>{
    const name=minutes===10080?'每周':minutes===1440?'每天':minutes%60?minutes+' 分钟':minutes/60+' 小时'
    return <div key={i} title={resetsAt?'重置时间 '+new Date(resetsAt).toLocaleString('zh-CN'):undefined}>
      <span>{name}</span><progress max="100" value={percent} aria-label={name+'用量'} data-near={percent>=90}/>
      <span data-near={percent>=90}>已用 {percent}%</span>
    </div>
  })}</div>
}
function Login({info}){
  const [copied,copy]=useState(null)
  return <div className="wb-ac-login">
    <div>{info.hint}</div>
    {info.command&&<><div className="wb-ac-line"><b>{info.shell}</b>
      <button onClick={async()=>{
        try{await navigator.clipboard.writeText(info.command);copy(true)}catch{copy(false)}
      }}>{copied?<Check size={13}/>:<Copy size={13}/>}{copied===false?'请手动复制':copied?'已复制':'复制命令'}</button></div>
      <code>{info.command}</code></>}
  </div>
}

function Provider({provider:p,store,data,expanded,open,query}){
  const [form,setForm]=useState(false),[name,rename]=useState('')
  const [login,setLogin]=useState(),[error,report]=useState('')
  const [busy,wait]=useState(false),lock=useRef(false)
  const rowRef=useRef(null)
  useEffect(()=>{
    if(expanded&&data.selected===p.id)rowRef.current?.scrollIntoView?.({block:'nearest'})
  },[expanded,p.id,data.selected])
  const result=statusFor(data,p)
  const visible=a=>!query||[p.name,a.name,statusFor(data,p,a.id).identity].some(v=>v?.toLowerCase().includes(query))
  async function action(method,params){
    if(lock.current)return
    lock.current=true
    report('')
    wait(true)
    try{
      const value=await store.act(method,{agent:p.id,...params})
      if(method==='accountLogin')setLogin({...value,id:params.profile})
      else{setForm(false);rename('');setLogin(null)}
    }catch(e){report(e.message)}
    finally{lock.current=false;wait(false)}
  }
  return <section ref={rowRef} className={'wb-ac-provider'+(expanded?' is-open':'')}>
    <div className="wb-ac-head">
      <button className="wb-ac-toggle" aria-expanded={expanded} onClick={()=>open(expanded?null:p.id)}>
        <ProviderLogo provider={p} size={20}/><strong>{p.name}</strong>
        {p.profiles.length>1&&<small>{p.profiles.length}</small>}
        <span className="wb-ac-status"><Dot state={result.state}/>{description(result.state)}</span>
        <ChevronDown size={15} className="wb-ac-down"/>
      </button>
      {!p.blocked&&p.multiple&&p.available&&<button className="wb-ac-plus" aria-label={'添加 '+p.name+' 账户'}
        title="添加独立账户" onClick={()=>{open(p.id);setForm(true);setLogin(null);report('')}}><Plus size={16}/></button>}
    </div>
    {expanded&&<div className="wb-ac-body">
      {form&&<form onSubmit={e=>{e.preventDefault();if(name.trim())void action('accountAdd',{name:name.trim()})}}>
        <p>新账户使用单独的 CLI 配置目录，登录后可以切换。</p>
        <div className="wb-ac-line">
          <input autoFocus placeholder="账户名称" maxLength={28} value={name} onChange={e=>rename(e.target.value)}/>
          <button type="button" onClick={()=>{setForm(false);report('')}}>取消</button>
          <button disabled={busy||!name.trim()} className="wb-ac-primary">添加</button>
        </div></form>}
      {p.blocked||!p.available?<p>{result.detail||description(result.state)}</p>:p.external?
        <div className="wb-ac-account">
          <div className="wb-ac-line">
            <b>本机已安装</b>
            <button type="button" disabled={result.state==='pending'} onClick={()=>store.verify(p.id)}>验证连接</button>
          </div>
          <p>{result.state==='connected'?'提供商已确认登录，验证结果保留 5 分钟。':
            result.state==='pending'?'正在检测…':result.state==='signedOut'?'请先在对应助手中登录。':
            result.state==='error'?'验证失败，请稍后重试。':result.checkedAt?'提供商未返回登录状态，暂时无法确认连接。':
            '验证时会通过 Codingns4DSH 查询订阅登录状态。部分助手不提供此信息。'}</p>
        </div>:p.profiles.filter(visible).map(a=>{
        const row=statusFor(data,p,a.id)
        const active=p.active===a.id
        return <div key={a.id} className="wb-ac-account">
          <div className="wb-ac-line">
            <div className="wb-ac-identity"><b>{a.name}</b>
              {active&&<small>当前使用</small>}
              <span>{[row.identity,row.plan?.toUpperCase()].filter(Boolean).join(' · ')||description(row.state)}</span>
            </div>
            {row.usage?.length>0?<Usage windows={row.usage}/>:row.state==='connected'?<span className="wb-ac-sub">用量暂不可用</span>:null}
            {row.state!=='connected'&&<button type="button" disabled={busy}
              onClick={()=>login?.id===a.id?setLogin(null):action('accountLogin',{profile:a.id})}>
              {login?.id===a.id?'收起':row.state==='signedOut'?'登录':'登录指引'}</button>}
            {!active&&(a.id==='system'||row.state==='connected')&&<button type="button" disabled={busy||data.loading}
              onClick={()=>action('accountSelect',{profile:a.id})}>切换</button>}
          </div>
          {row.detail&&<p>{row.detail}</p>}
          {login?.id===a.id&&row.state!=='connected'&&<Login key={a.id} info={login}/>}
        </div>
      })}
      {error&&<div role="alert">{error}</div>}
      {!p.blocked&&!p.external&&p.available&&<div className="wb-ac-note">{p.multiple?'切换只影响新开的助手会话。':'使用本机 CLI 的登录信息。'}{result.checkedAt?'  检测于 '+timeLabel(result.checkedAt):''}</div>}
    </div>}
  </section>
}

export function registerAccounts({ctx,store,register}){
  function Status({wide=true}){
    const data=store.useAccounts()
    const [help,show]=useState(false)
    if(!store.allowed())return null
    function open(id){
      store.pick(id)
      try{
        const entry=ctx.slots.entriesOfSlot?.('sidebar.settings')?.[0]
        const actions=entry?.store?.create?.()?.actions
        if(actions?.openSection){actions.openSection(section);show(false);return}
      }catch{}
      show(true)
    }
    return <div className={'wb-ac-footer'+(wide?'':' wb-ac-mini')}>
      <button type="button" className="wb-ac-overview" title="AI 提供商账户" aria-label={'AI 提供商账户 · '+count(data)+' 个已连接'} onClick={()=>open(null)}>
        {wide?<><span>AI 助手</span><Summary data={data}/><ArrowUpRight size={13}/></>:<><UsersRound size={17}/><Dot state={count(data)?'connected':'unknown'}/></>}
      </button>
      {wide&&data.providers.length>0&&<div className="wb-ac-icons">{data.providers.map(p=>{
        const status=statusFor(data,p)
        const title=p.name+' · '+description(status.state)
        return <button key={p.id} type="button" title={title} aria-label={title} onClick={()=>open(p.id)}>
          <ProviderLogo provider={p} size={19}/><Dot state={status.state}/>
        </button>
      })}</div>}
      {help&&<small role="status">请打开设置 → AI 提供商账户</small>}
    </div>
  }
  function Page(){
    const data=store.useAccounts()
    const [query,search]=useState('')
    const [current,setCurrent]=useState(data.selected??undefined)
    const text=query.trim().toLowerCase()
    const rows=data.providers.filter(p=>!text||[p.name,...p.profiles.flatMap(a=>[a.name,statusFor(data,p,a.id).identity])].some(v=>v?.toLowerCase().includes(text)))
    const active=current===null?null:rows.some(p=>p.id===current)?current:rows[0]?.id
    useEffect(()=>{store.expand(active);return ()=>store.expand(null)},[active])
    if(!store.allowed())return <div className="wb-ac-page">仅可在本机登录后管理 AI 提供商账户。</div>
    return <div className="wb-ac-page">
      <div className="wb-ac-title"><h2>AI 提供商账户</h2><Monitor size={15}/><span>本机</span><Summary data={data}/></div>
      <div className="wb-ac-search">
        <label><Search size={15}/><input type="search" aria-label="搜索提供商或账户" placeholder="搜索提供商或账户" value={query} onChange={e=>search(e.target.value)}/></label>
        <button aria-label="刷新账户状态" title="刷新账户状态" onClick={()=>store.refresh(true)}><RefreshCw className={data.loading?'wb-ac-spin':''} size={16}/></button>
      </div>
      {data.error&&<p role="alert">{data.error}</p>}
      {!rows.length?(!data.error&&<p>{data.loading?'正在检测本机 CLI…':'没有匹配的提供商或账户'}</p>):
        <div className="wb-ac-list">{rows.map(p=><Provider key={p.id} provider={p} store={store} data={data} expanded={active===p.id} open={setCurrent} query={text}/>)}</div>}
      <p className="wb-ac-note">仅已连接的助手会出现在新会话菜单中。{data.catalog?'未安装或未启用的助手仍会列出。':'无法读取登录状态时，可右键工作区，选择「在此使用编程助手」，完成首次对话后刷新。'}</p>
    </div>
  }
  register('sidebar.footer.action',{id:section,order:10},Status)
  register('settings.section',{id:section,order:22,label:()=>'AI 提供商账户'},Page)
  register('settings.section.icon',{id:section},({size=16})=><UsersRound size={size}/>)
}
