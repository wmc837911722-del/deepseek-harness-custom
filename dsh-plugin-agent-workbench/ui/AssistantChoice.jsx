import policy from './renderer-policy.js'
import React, {useLayoutEffect,useRef,useState,useSyncExternalStore} from 'react'
import {ChevronDown} from 'lucide-react'
import {isConnected,statusFor} from './account-store.js'
import {bindNativeModels,cliDirectory,isDeepSeek} from './CliModel.jsx'
import {Logo} from './common.jsx'
import {connectCodingNs} from './CodingNs.jsx'

// The hero displays a pending workspace before its blank session connects.
// This label is only a veto. Identity and directory always come from resolve().
function matchesChip(button,title){
  const seat=button?.closest('[data-composer-seat]')
  const options=button?.closest('[data-slot="conversation.hero.options"]')
  const chip=options?.parentElement?.parentElement?.querySelector(':scope > button[aria-haspopup="menu"] > span')
    ?? seat?.querySelector(':scope > button[aria-haspopup="menu"] > span')
  return Boolean(chip && chip.textContent===title)
}


const frozen=state=>policy.input.busy.includes(state.phase)

// One submit function serves Enter and the send button. Only a retained,
// local blank session owns a route; history and Bots keep their own input.
export function createChoice({accounts,Menu,rpc,resolve,showSessions,blocked,navigation,titleOf,ctx}){
  const routes=new Map(),listeners=new Set(),selections=new Map(),sending=new Set()
  const subscribe=fn=>{listeners.add(fn);return ()=>listeners.delete(fn)}
  const read=id=>routes.get(id)||null
  function publish(sessionId,next){
    if(next)routes.set(sessionId,next)
    else routes.delete(sessionId)
    for(const fn of listeners)fn()
  }
  const installed=bindNativeModels(ctx.slots,subscribe,read)
  const service=name=>ctx.get(name)
  function bind(sessionId,button){
    const binding=service('sessions')?.binding(sessionId)
    if(!binding||!accounts.allowed())return
    const input=service('conversation').input.for(binding.ctx)
    if(!input?.state||typeof input.submit!=='function'||typeof input.setDraft!=='function')return
    const original=input.submit
    const own=Object.hasOwn(input,'submit')
    const base={sessionId,binding,input,button}
    const notice=message=>input.notify('error',message)
    function submit(...args){
      const route=read(sessionId)
      if(!route||route.input!==input)return
      if(sending.has(sessionId))return
      if(!route.agent){
        if(route.confirm)return notice('助手连接或账户已更改，请先重新选择助手。')
        const state=service('modelDirectories')?.directoryFor(sessionId).store.getSnapshot()
        if(state?.current&&!isDeepSeek(state.current.provider)){
          return notice('请先在右下角选择 DeepSeek 模型。')
        }
        return original.apply(input,args)
      }
      const draft=input.state.getSnapshot()
      if(frozen(draft))return
      if(draft.attachmentIds.length>policy.input.maxAttachments)return notice('当前 CLI 暂不支持直接发送附件，请使用 @ 引用工作区文件。')
      if(draft.phase!==policy.input.allowed||draft.draft.trimStart().startsWith(policy.input.commandPrefix)){
        return notice('请切回 DeepSeek 使用原生命令。')
      }
      if(!draft.draft.trim())return
      void send(route,{draft:draft.draft,draftRev:draft.draftRev}).catch(e=>notice(e.message))
    }
    input.submit=submit
    base.submit=submit
    publish(sessionId,base)
    return ()=>{
      if(input.submit===submit){
        if(own)input.submit=original
        else delete input.submit
      }
      const latest=read(sessionId)
      if(latest?.input===input){
        latest.models?.dispose()
        publish(sessionId,null)
      }
    }
  }
  function matches(route){
    const {sessionId,workspace,button,binding,input,agent}=route
    const bound=resolve(workspace,sessionId)
    return installed()&&!blocked()&&read(sessionId)?.models===route.models&&
      input.submit===route.submit&&service('sessions')?.binding(sessionId)===binding&&
      accounts.valid(agent)&&navigation()===route.signal&&!!bound&&matchesChip(button,titleOf(bound))
  }
  async function send(route,draft){
    const {sessionId,workspace,agent,input,binding,key}=route
    const permission=()=>binding.session.projections.faceOf('permissions').getSnapshot()?.currentValue
    const access=permission()
    function check(){
      const latest=input.state.getSnapshot()
      if(!matches(route)||service('remoteAccess')?.source('session',sessionId,'session/prompt')?.getSnapshot()!==true||
          service('conversation').blocks?.storeFor(sessionId).getSnapshot()!==undefined||
          permission()!==access||binding.session.getSnapshot().blank!==true){
        throw new Error('助手连接、工作区或权限已更改，请重新确认。')
      }
      if(latest.phase!==policy.input.allowed||latest.draftRev!==draft.draftRev||latest.draft!==draft.draft||latest.attachmentIds.length>policy.input.maxAttachments){
        throw new Error('草稿已更新，请重新发送。')
      }
    }
    check()
    if(access===policy.input.readOnly&&!policy.input.readOnlyAgents.includes(agent.id))throw new Error('此助手无法确认只读限制，已保留草稿。')
    if(!policy.input.access.includes(access)){
      throw new Error('无法确认该访问模式下的 CLI 权限，已保留草稿。')
    }
    const selection=route.models.read()
    sending.add(sessionId)
    publish(sessionId,{...route,busy:true})
    try{
      const projectId=await rpc('addProject',{path:workspace.path})
      check()
      const id=await rpc('open',{projectId,agent:agent.id,profile:agent.active,viaSession:agent.viaSession,
        mode:'chat',...selection,fromPicker:true,prepare:true,readOnly:access===policy.input.readOnly})
      check()
      await rpc('send',{id,text:draft.draft})
      selections.delete(key)
      const after=input.state.getSnapshot()
      if(service('sessions')?.binding(sessionId)===binding&&after.draftRev===draft.draftRev&&
          after.phase===policy.input.allowed&&after.draft===draft.draft&&!after.attachmentIds.length)input.setDraft('')
      if(matches(route))showSessions({id,projectId})
    }finally{
      sending.delete(sessionId)
      if(read(sessionId)?.models===route.models)publish(sessionId,{...route,busy:false})
    }
  }
  function LocalChoice({sessionId,useWorkspaces}){
    const workspace=useWorkspaces(s=>s.phase==='ready'?s.items.find(w=>w.sessionIds?.includes(sessionId)):undefined)
    const route=useSyncExternalStore(subscribe,()=>read(sessionId))
    const [open,toggle]=useState(false)
    const data=accounts.useAccounts()
    const local=accounts.allowed()
    const agents=data.providers.filter(p=>isConnected(data,p))
    const anchor=useRef(null)
    const initialNavigation=useRef(null)
    useLayoutEffect(()=>{
      initialNavigation.current=navigation()
      toggle(false)
      if(local)return bind(sessionId,anchor.current)
    },[local,sessionId,workspace?.workspaceId,workspace?.path])
    useLayoutEffect(()=>{
      const agent=route?.agent
      if(!agent||route.busy||read(sessionId)!==route||data.loading||accounts.valid(agent)||accounts.checking(agent))return
      const {input,button,binding,submit}=route
      const draft=input.state.getSnapshot()
      const confirm=!!(draft.draft.trim()||draft.attachmentIds.length)
      route.models.dispose()
      selections.delete(route.key)
      publish(sessionId,{sessionId,input,button,binding,submit,confirm})
      if(confirm)input.notify('error','助手连接或账户已更改，草稿已保留。请重新选择助手。')
    },[route,data,sessionId])
    function ready(){
      const token=navigation()
      if(token&&token!==initialNavigation.current&&!token.aborted)return false
      return installed()&&route&&route.input.submit===route.submit&&!frozen(route.input.state.getSnapshot())&&
        workspace&&resolve(workspace,sessionId)&&matchesChip(anchor.current,titleOf(workspace))
    }
    function select(id){
      toggle(false)
      if(!route||blocked()||read(sessionId)!==route||sending.has(sessionId))return
      const {input,button,binding,submit}=route
      const base={sessionId,input,button,binding,submit}
      if(id==='native'){
        route.models?.dispose()
        return publish(sessionId,base)
      }
      const agent=agents.find(a=>a.id===id)
      if(!agent||!accounts.valid(agent)||!ready())return
      const key=JSON.stringify([sessionId,workspace.workspaceId,workspace.path,agent.id,agent.active])
      const next={...base,workspace,key,signal:navigation(),agent:{...agent,viaSession:statusFor(data,agent).viaSession}}
      next.models=cliDirectory({agent,workspace,key,rpc,selections,available:()=>!sending.has(sessionId)&&matches(next)})
      route.models?.dispose()
      publish(sessionId,next)
      void next.models.load()
    }
    const label=route?.confirm?'请重新选择助手':route?.agent?.name||'DeepSeek'
    const canUse=open&&ready()
    const items=[
      {id:'native',label:'DeepSeek',icon:<Logo agent="dsh" size={16}/>},
      ...agents.map(a=>({id:a.id,icon:<Logo agent={a.id} size={16}/>,label:a.name,disabled:!canUse})),
    ]
    return <Menu className="wb-choice-anchor" open={open} onClose={()=>toggle(false)}
      items={items} selectedId={route?.confirm?undefined:route?.agent?.id||'native'} onSelect={select} align="start" portal
      anchor={
        <button ref={anchor} type="button" className="wb-choice" aria-haspopup="menu" aria-expanded={open}
          title={'切换编程助手 · '+label} aria-label="切换编程助手" disabled={route?.busy}
          onClick={()=>{if(!open)accounts.menu();toggle(!open)}}>
          <Logo agent={route?.agent?.id||'dsh'} size={16}/><span>{label}</span><ChevronDown size={14}/>
        </button>
      }/>
  }
  const Choice=connectCodingNs({LocalChoice,ctx,accounts,Menu,subscribe,read,publish,resolve,matchesChip,titleOf,blocked,navigation})
  return {Choice}
}
