import React,{useLayoutEffect,useRef,useState,useSyncExternalStore} from 'react'
import {createPortal} from 'react-dom'
import {ChevronDown} from 'lucide-react'
import {isConnected} from './account-store.js'
import {ProviderLogo} from './common.jsx'
import {providerId} from './catalog.js'
import {isDeepSeek} from './CliModel.jsx'

const right='conversation.input.right'
const native={id:'dsh',name:'DeepSeek'}

// A running isolated workbench account is not evidence for the default CLI
// account used by Codingns. Never silently substitute it.
function available(agent,data){
  const provider=data.providers.find(p=>p.id===providerId(agent.id))
  return agent.installed&&agent.enabled&&agent.detectionState!=='error'&&
    (agent.runtimeState===undefined||agent.runtimeState==='ready')&&
    provider?.active==='system'&&isConnected(data,provider)
}

export function connectCodingNs({LocalChoice,ctx,accounts,Menu,subscribe,read,publish,resolve,matchesChip,titleOf,blocked,navigation}){
  const watch=fn=>ctx.slots.subscribe?.(right,fn)??(()=>{})
  const partner=()=>!!ctx.slots.entriesOfSlot?.(right)?.some(e=>e.options?.id==='codingns4dsh-agent')
  function stable(slot){
    const signal=navigation()
    return !signal||signal===slot.signal||signal.aborted
  }
  function Choice(props){
    const here=props.useSessionRetainInfo(info=>(info?.retainedBy.mainView??0)>0)
    return here?<VisibleChoice {...props}/>:null
  }
  function VisibleChoice(props){
    return useSyncExternalStore(watch,partner)?<Target {...props}/>:<LocalChoice {...props}/>
  }

  function Target({sessionId,useWorkspaces}){
    const workspace=useWorkspaces(s=>s.phase==='ready'?s.items.find(w=>w.sessionIds?.includes(sessionId)):undefined)
    const ref=useRef(null)
    accounts.useAccounts()
    const local=accounts.allowed()
    useLayoutEffect(()=>{
      if(!local||!ref.current)return
      const slot={target:ref.current,workspace,signal:navigation()}
      publish(sessionId,slot)
      return ()=>{if(read(sessionId)===slot)publish(sessionId,null)}
    },[local,sessionId,workspace?.workspaceId,workspace?.path])
    return local?<span className="wb-codingns-seat" ref={ref}/>:null
  }

  // Keep the marker inside this exact composer. Upstream relies on it to
  // hide the native model selector only while an external adapter is active.
  function Agent(props){
    const slot=useSyncExternalStore(subscribe,()=>read(props.sessionId))
    if(!slot?.target)return props.children
    return <>
      <span hidden data-codingns-agent={props.adapterId}/>
      {createPortal(<Selector {...props} slot={slot}/>,slot.target,props.sessionId)}
    </>
  }

  function Selector({sessionId,slot,adapterId,agents,update,locked,pending,configured,catalogReady,readFailed,catalogFailed,retry}){
    const data=accounts.useAccounts()
    const [open,toggle]=useState(false)
    const [saving,setSaving]=useState(false)
    const savingRef=useRef(false)
    const failed=useRef(false)
    const current=adapterId==='dsh'?native:agents.find(a=>a.id===adapterId)
    const candidates=catalogReady?agents.filter(a=>a.id!=='dsh'&&available(a,data)):[]
    const active=()=>read(sessionId)===slot&&!blocked()&&accounts.allowed()
    function ready(){
      const workspace=slot.workspace&&resolve(slot.workspace,sessionId)
      return active()&&stable(slot)&&workspace&&matchesChip(slot.target,titleOf(workspace))
    }
    const binding=ctx.get('sessions')?.binding(sessionId)
    const input=binding&&ctx.get('conversation')?.input.for(binding.ctx)
    const disabled=locked||saving||!input||!configured
    const tell=message=>{if(active())input?.notify('error',message)}
    useLayoutEffect(()=>{
      if(!input||typeof input.submit!=='function')return
      const original=input.submit
      const own=Object.hasOwn(input,'submit')
      // Delegate exactly once to the native input. Codingns owns the turn,
      // permissions and history. No legacy workbench chat or duplicate send.
      function submit(...args){
        if(!active()||ctx.get('sessions')?.binding(sessionId)!==binding)return
        if(!stable(slot))return tell('正在切换工作区，草稿已保留。')
        if(!configured&&readFailed)return tell('读取助手失败，请点击上方的重试按钮。')
        if(!configured||savingRef.current||pending())return tell('正在同步助手或模型，请稍候。')
        if(failed.current)return tell('切换失败，请重新选择助手后再发送。')
        if(adapterId==='dsh'){
          const state=ctx.get('modelDirectories')?.directoryFor(sessionId).store.getSnapshot()
          if(state?.current&&!isDeepSeek(state.current.provider))return tell('请先选择 DeepSeek 模型。')
        }else if(!ready()||!catalogReady||!current||!available(current,accounts.read())){
          return tell('助手连接、账户或工作区已变化，请重新选择。')
        }
        return original.apply(input,args)
      }
      input.submit=submit
      return ()=>{
        if(input.submit!==submit)return
        if(own)input.submit=original
        else delete input.submit
      }
    },[input,binding,slot,configured,readFailed,adapterId,catalogReady,current,pending])
    async function select(id){
      toggle(false)
      if(disabled||!active()||!stable(slot)||savingRef.current||pending())return
      if(id==='retry-catalog')return retry()
      const agent=candidates.find(a=>a.id===id)
      if(id!=='dsh'&&(!ready()||!agent||!available(agent,accounts.read())))return
      if(id===adapterId&&!failed.current)return
      savingRef.current=true
      setSaving(true)
      try{
        failed.current=!(await update({adapterId:id,roleSlug:''}))
      }catch{failed.current=true}
      finally{
        savingRef.current=false
        setSaving(false)
        if(failed.current)tell('切换助手失败，草稿已保留，请重试。')
      }
    }
    const label=current?.name||adapterId
    const logo=id=><ProviderLogo agent={providerId(id)} size={16}
      provider={data.providers.find(p=>p.adapterId===id)}/>
    if(!configured&&readFailed)return <button type="button" className="wb-choice" title="读取助手失败，点击重试"
      onClick={()=>{if(active()&&stable(slot))retry()}}>重试读取助手</button>
    const items=[native,...candidates].map(a=>({id:a.id,label:a.name,icon:logo(a.id),
      disabled:disabled||open&&(!stable(slot)||a.id!=='dsh'&&!ready())}))
    if(catalogFailed)items.push({id:'retry-catalog',label:'重新检测助手'})
    return <Menu className="wb-choice-anchor" open={open} onClose={()=>toggle(false)}
      items={items}
      selectedId={adapterId} onSelect={select} align="start" portal
      anchor={<button type="button" className="wb-choice" aria-haspopup="menu" aria-expanded={open}
        title={'切换编程助手 · '+label} aria-label="切换编程助手" disabled={disabled}
        onClick={()=>{if(!open)accounts.menu();toggle(!open)}}>
        {logo(adapterId)}<span>{label}</span><ChevronDown size={14}/>
      </button>}/>
  }

  // Older local Codingns builds mount this slot beside the native speed menu.
  Choice.codingns={Agent,Fast:()=>null}
  return Choice
}
