import policy from './renderer-policy.js'
import {useSyncExternalStore} from 'react'
import {accountKey} from './account-store.js'

const {catalog}=policy
export const providerId=id=>Object.hasOwn(catalog.aliases,id)?catalog.aliases[id]:id
const right='conversation.input.right'
const expiry=catalog.expiryMs

function unavailable(agent){
  const detection=catalog.detection.includes(agent.detectionState)?agent.detectionState:''
  const runtime=catalog.runtime.includes(agent.runtimeState)?agent.runtimeState:''
  const key=String(+!!agent.enabled)+Number(!!agent.installed)+':'+detection+':'+runtime
  const state=catalog.states[key]
  if(!state)return
  const detail=catalog.details[state]
  return detail?{state,detail}:{state}
}

// Use the upstream catalog for membership and the local account store only
// for accounts it actually manages. No extra adapter reaches its profile RPCs.
export function withCatalog(base,slots){
  const listeners=new Set(),proof=new Map()
  let snapshot=base.read(),source,rows=[],stopWatch,stopLocal,stopSlots
  let error='',waiting=false,refreshing=false,revision=0
  function emit(){
    const local=base.read()
    snapshot=local
    if(local.error)clearProof()
    if(source&&base.allowed()){
      const results={...local.results}
      const providers=rows.map(agent=>{
        const id=providerId(agent.id)
        const own=local.providers.find(p=>p.id===id)
        const status=unavailable(agent)||(!own&&local.error?{state:'error',detail:local.error}:null)
        const provider=own||{id,active:'system',profiles:[],external:true,available:!status}
        const key=accountKey(id,provider.active)
        if(status)results[key]=status
        else if(!own)results[key]=proof.get(id)?.result||{state:local.loading||refreshing?'pending':'unknown'}
        return {...provider,name:agent.name,adapterId:agent.id,Icon:source.Icon,blocked:!!status}
      })
      snapshot={...local,providers,results,catalog:true,loading:local.loading||waiting||refreshing,
        error:error||local.error}
    }
    for(const fn of listeners)fn()
  }
  function forget(id){
    clearTimeout(proof.get(id)?.timer)
    proof.delete(id)
  }
  function clearProof(){
    for(const id of proof.keys())forget(id)
  }
  function clear(){
    revision++
    stopWatch?.()
    stopWatch=undefined
    source=undefined
    rows=[]
    waiting=refreshing=false
    error=''
    clearProof()
  }
  function sync(){
    const next=base.allowed()?slots.entriesOfSlot?.(right)?.find(e=>e.options?.id==='codingns4dsh-agent')?.component?.codingnsCatalog:undefined
    if(next!==source){
      clear()
      if(next){
        source=next
        waiting=true
        const token=revision
        const valid=()=>token===revision&&base.allowed()
        const failed=()=>{
          if(!valid())return
          rows=[]
          clearProof()
          waiting=false
          error='无法读取 Codingns4DSH 助手列表，请刷新。'
          emit()
        }
        try{
          stopWatch=source.watch(value=>{
            if(!valid())return
            if(!Array.isArray(value))return failed()
            const unique=new Map()
            for(const agent of value){
              if(!agent?.id||catalog.exclude.includes(agent.id)||!agent.name)continue
              const id=providerId(agent.id)
              unique.set(id,agent)
            }
            for(const id of proof.keys()){
              const agent=unique.get(id),old=rows.find(a=>providerId(a.id)===id)
              if(!agent||unavailable(agent)||!old||catalog.proofFields.some(key=>agent[key]!==old[key]))forget(id)
            }
            rows=[...unique.values()]
            waiting=false
            error=''
            emit()
          },failed)
        }catch{failed()}
      }
    }
    emit()
  }
  function subscribe(fn){
    listeners.add(fn)
    if(listeners.size===1){
      stopSlots=slots.subscribe?.(right,sync)
      stopLocal=base.subscribe(sync)
      sync()
    }
    return ()=>{
      listeners.delete(fn)
      if(!listeners.size){
        stopSlots?.()
        stopLocal()
        clear()
        snapshot=base.read()
      }
    }
  }
  async function refresh(force){
    const local=base.refresh(force)
    if(force&&source&&base.allowed()&&!refreshing){
      const token=revision
      refreshing=true
      // Supersede every in-flight check even if the new scan later fails.
      clearProof()
      error=''
      emit()
      try{await source.refresh()}
      catch{if(token===revision)error='刷新助手列表失败，请稍后重试。'}
      finally{if(token===revision){refreshing=false;emit()}}
    }
    await local
  }
  // An installed binary is not proof of login. Only explicit user action
  // requests a fresh subscription status, without a prompt or a model call.
  async function verify(id){
    const provider=snapshot.providers.find(p=>p.id===id)
    if(!source||refreshing||!base.allowed()||!provider?.external||!provider.available||proof.get(id)?.busy)return
    forget(id)
    const ticket={result:{state:'pending'},busy:true}
    proof.set(id,ticket)
    emit()
    let state
    try{
      const value=await source.auth(provider.adapterId)
      state=typeof value==='boolean'?catalog.auth[value]:catalog.unverified
    }catch{state='error'}
    if(proof.get(id)!==ticket||!base.allowed())return
    const checkedAt=Date.now()
    ticket.busy=false
    ticket.result={state,checkedAt,expiresAt:checkedAt+expiry}
    ticket.timer=setTimeout(()=>{
      if(proof.get(id)===ticket){forget(id);emit()}
    },expiry)
    emit()
  }
  const read=()=>base.allowed()?snapshot:base.read()
  return {...base,read,refresh,verify,useAccounts:()=>useSyncExternalStore(subscribe,read)}
}
