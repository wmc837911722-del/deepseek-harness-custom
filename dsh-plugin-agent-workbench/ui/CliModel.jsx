import policy from './renderer-policy.js'
import React, { useMemo, useSyncExternalStore } from 'react'
import fields from './model-fields.json'

// Browser form constraints use the same schema as the Rust host.
const modelField = new RegExp(fields.model)
const effortField = new RegExp(fields.effort)
const validModel = id => typeof id === 'string' && modelField.test(id)
const validEffort = id => typeof id === 'string' && effortField.test(id)

const deepSeek = id => policy.models.native.includes(id)
const denied = message => ({ok:false,error:{code:'model',message}})
const automatic=policy.models.automatic
// null preserves a configured third speed tier. undefined means no switch.
const hasFast=value=>typeof value==='boolean'||value===null

// Project a directory for the one visible blank composer. Never change the
// shared catalog used by existing conversations, settings and Bots.
export function deepSeekOnly(source){
  let previous,view
  return {
    subscribe:fn=>source.subscribe(fn),
    getSnapshot(){
      const state=source.getSnapshot()
      if(state!==previous){
        const groups=state.groups.filter(g=>deepSeek(g.id))
        const current=deepSeek(state.current?.provider)?state.current:null
        view={...state,current,groups,failures:state.failures.filter(f=>deepSeek(f.id)),
          pending:deepSeek(state.pending?.provider)?state.pending:null,
          retainedEffort:current?state.retainedEffort:undefined}
        previous=state
      }
      return view
    }
  }
}

// The native two-level picker already owns search, keyboard navigation,
// focus and placement. Give it a per-draft directory in the same shape.
export function cliDirectory({agent,workspace,key,rpc,available,selections}){
  const provider='workbench-'+agent.id
  const listeners=new Set()
  let snapshot={groups:[],current:null,failures:[],error:null,pending:null,status:'loading'}
  let loading=false,updated=0,disposed=false
  const directory={getSnapshot:()=>snapshot,subscribe:fn=>{listeners.add(fn);return ()=>listeners.delete(fn)}}
  function publish(next){
    snapshot={...snapshot,...next}
    for(const fn of listeners)fn()
  }
  function hydrate(data){
    const rows=data.models.filter(m=>validModel(m?.id)).map(m=>{
      const efforts=m.reasoning?.efforts?.filter(e=>validEffort(e.id)).map(e=>({
        id:e.id,name:e.name===e.id?e.id[0].toUpperCase()+e.id.slice(1):e.name||e.id
      }))||[]
      const fallback=m.reasoning?.defaultEffort
      const reasoning=efforts.length?{efforts,defaultEffort:efforts.some(e=>e.id===fallback)?fallback:undefined}:undefined
      return {id:m.id,name:m.label||m.id,description:'',reasoning,fast:m.fast}
    })
    const selected=rows.find(m=>m.id===data.current)
    if(!selected)rows.unshift({id:automatic,name:validModel(data.current)?data.current:'CLI 默认模型',description:''})
    const saved=selections.get(key)
    const model=saved?rows.find(m=>m.id===saved.model):selected||rows[0]
    const effort=saved?saved.reasoningEffort:selected?data.effort:undefined
    const supported=model?.reasoning?.efforts.some(e=>e.id===effort)
    const invalid=saved&&(!model||(effort!==undefined&&!supported)||
      (saved.fast!==undefined&&!hasFast(model.fast)))
    const current=invalid?null:{provider,model:model.id,
      reasoningEffort:supported?effort:model.reasoning?.defaultEffort,
      ...(hasFast(model.fast)&&{fast:saved?.fast!==undefined?saved.fast:model.fast})}
    publish({groups:[{id:provider,name:agent.name,models:rows}],current,
      status:'ready',error:invalid?'之前的模型、推理等级或速度已不可用，请重新选择。':null})
  }
  async function load(){
    if(loading||disposed||!available()||Date.now()-updated<policy.models.refreshMs)return
    loading=true
    publish({status:'loading',error:null})
    try{
      const data=await rpc('modelList',{agent:agent.id,profile:agent.active,path:workspace.path})
      if(disposed)return
      if(!available())throw new Error('助手状态已变化')
      hydrate(data)
      updated=Date.now()
    }catch{
      if(!disposed){
        hydrate({models:[]})
        publish({status:'error',error:'暂时无法读取模型，请重试或使用 CLI 默认模型。'})
      }
    }finally{loading=false}
  }
  async function select(next){
    const row=snapshot.groups[0]?.models.find(m=>m.id===next.model)
    if(disposed||!available()||loading||next.provider!==provider||!row||
        (next.reasoningEffort!==undefined&&!row.reasoning?.efforts.some(e=>e.id===next.reasoningEffort))){
      return denied('模型或推理等级已更改，请重新选择。')
    }
    const fast=snapshot.current?.model===row.id?snapshot.current.fast:row.fast
    const current={provider,model:row.id,reasoningEffort:next.reasoningEffort??row.reasoning?.defaultEffort,
      ...(hasFast(fast)&&{fast})}
    if(row.id===automatic)selections.delete(key)
    else selections.set(key,current)
    publish({current,status:'ready',error:null})
    return {ok:true}
  }
  function toggleFast(expected){
    if(disposed||loading||!available()||snapshot.current!==expected||!hasFast(expected?.fast))return
    const current={...expected,fast:!expected.fast}
    selections.set(key,current)
    publish({current})
  }
  function read(){
    if(loading||snapshot.status==='loading')throw new Error('正在读取模型，请稍候。')
    if(!snapshot.current||disposed)throw new Error('请先选择可用的模型和推理等级。')
    const {model,reasoningEffort,fast}=snapshot.current
    return {model:model===automatic?'':model,effort:reasoningEffort,fast:fast??undefined}
  }
  return {directory,load,select,toggleFast,read,dispose(){disposed=true}}
}

function FastButton({models,locked}){
  const {directory,toggleFast}=models
  const {current,status}=useSyncExternalStore(directory.subscribe,directory.getSnapshot)
  return <SpeedToggle current={current} locked={locked||status!=='ready'} toggleFast={toggleFast}/>
}

export function SpeedToggle({current,locked,toggleFast}){
  if(!hasFast(current?.fast))return null
  return <button type="button" className="wb-cli-fast" aria-label="快速模式" aria-pressed={current.fast===true}
    disabled={locked} title={current.fast===null?'当前沿用 CLI 的其他速度档。切换到快速模式可能增加用量':
      current.fast?'关闭快速模式':'开启快速模式，可能增加用量'}
    onMouseDown={e=>{if(e.button===0)e.preventDefault()}}
    onKeyDown={e=>{if(e.key==='Enter'||e.key===' ')e.stopPropagation()}}
    onClick={e=>{e.stopPropagation();toggleFast(current)}}>
    <svg viewBox="0 0 24 24" width="14" height="14" stroke="currentColor" strokeWidth="1.65"
      strokeLinejoin="round" fill={current.fast?'currentColor':'none'} aria-hidden="true">
      <path d="m13.5 2-10 12H11l-1 8 11-13h-8.5l1-7Z"/>
    </svg>
  </button>
}

// The single native entry owns its label, option and pane child slots.
// Keep that registration and its child permissions intact. The adapter
// is installed when that entry declares its label and is reversible.
export function bindNativeModels(slots,subscribe,read){
  let mounted=false
  const options='conversation.input.model.options'
  // A separate Codex plugin follows the shared directory. Omit its
  // slider here so its :has() rules cannot hide the native effort row.
  // Keep other registered options in host order and honor hot reloads.
  const watch=fn=>slots.subscribe?.(options,fn)??(()=>{})
  const ignore=()=>()=>{}
  const empty=()=>'[]'
  const optionIds=()=>JSON.stringify(slots.entriesOfSlot(options)
    .map(e=>e.options).sort((a,b)=>(a.order??0)-(b.order??0))
    .map(o=>o.id).filter(id=>id&&id!=='codex-cli-effort'))
  slots.inject('conversation.input.model.label',()=>{
    const entry=slots.entriesOfSlot?.('conversation.input.model')?.[0]
    if(typeof entry?.component!=='function'||Object.isFrozen(entry))return ()=>{}
    const Native=entry.component
    function Scoped(props){
      const route=useSyncExternalStore(subscribe,()=>read(props.sessionId))
      const directorySource=route&&props.directory
      const local=useMemo(()=>directorySource&&deepSeekOnly(directorySource),[directorySource])
      const ids=useSyncExternalStore(local?watch:ignore,local?optionIds:empty)
      if(!local)return <Native {...props}/>
      function renderSlot(name,owner,opts){
        if(name!==options)return props.renderSlot(name,owner,opts)
        return JSON.parse(ids).map(id=><React.Fragment key={id}>
          {props.renderSlot(name,owner,{...opts,only:id})}
        </React.Fragment>)
      }
      if(!route.agent){
        return <Native {...props} renderSlot={renderSlot} directory={local} select={next=>deepSeek(next.provider)
          ?props.select(next):Promise.resolve(denied('请选择 DeepSeek 模型。'))}/>
      }
      const {directory,load,select}=route.models
      const locked=props.locked||route.busy
      return <>
        <FastButton models={route.models} locked={locked}/>
        <Native key={route.key} {...props} renderSlot={renderSlot} locked={locked}
          directory={directory} load={load} select={select}/>
      </>
    }
    entry.component=Scoped
    mounted=true
    return ()=>{
      if(entry.component===Scoped)entry.component=Native
      mounted=false
    }
  })
  return ()=>mounted
}
export const isDeepSeek=deepSeek
