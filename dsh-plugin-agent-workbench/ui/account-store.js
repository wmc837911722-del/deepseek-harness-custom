import policy from './renderer-policy.js'
import {useSyncExternalStore} from 'react'

const blank={providers:[],results:{},loading:false,error:'',selected:null}
export const accountKey=(agent,profile)=>agent+'/'+profile
export const statusFor=(data,p,id=p.active)=>data.results[accountKey(p.id,id)]||{state:'pending'}
export function isConnected(data,p){
  const status=statusFor(data,p)
  return p.available&&!p.blocked&&status.state===policy.accounts.ready&&(!status.expiresAt||status.expiresAt>Date.now())
}

// One short-lived store per plugin instance. All three surfaces see the same
// selected account and revision. Nothing in this store is saved in the browser.
export function accountStore({rpc,allowed,observeHost}){
  let state=blank,generation=0,dispose,updated=0,expanded
  const listeners=new Set(),tickets=new Map()
  let running=0
  const queue=[]
  function pump(){
    while(queue.length&&running<policy.accounts.concurrency){
      const job=queue.shift()
      running++
      void job().finally(()=>{running--;pump()})
    }
  }
  function publish(next){
    state={...state,...next}
    for(const fn of listeners)fn()
  }
  function reset(){
    generation++
    queue.length=0
    tickets.clear()
    expanded=undefined
    updated=0
    if(state!==blank){state=blank;for(const fn of listeners)fn()}
  }
  function check(p,profile,force,usage,rev){
    if(rev!==generation||!allowed())return
    const key=accountKey(p.id,profile),ticket={}
    tickets.set(key,ticket)
    queue.push(async()=>{
      if(rev!==generation||tickets.get(key)!==ticket)return
      if(!allowed())return reset()
      let value
      try{value=await rpc('accountProbe',{agent:p.id,profile,force,usage})}
      catch{value={state:'error',detail:'检测失败，请稍后重试。'}}
      if(rev!==generation||tickets.get(key)!==ticket)return
      tickets.delete(key)
      if(!allowed())return reset()
      publish({results:{...state.results,[key]:value},loading:!!tickets.size})
    })
    pump()
  }
  async function refresh(force=false){
    if(!allowed())return reset()
    if(!force && (state.loading||Date.now()-updated<policy.accounts.refreshMs))return
    const rev=++generation
    queue.length=0
    tickets.clear()
    publish({loading:true,error:''})
    try{
      const {providers}=await rpc('accountList')
      if(rev!==generation)return
      if(!allowed())return reset()
      const results={}
      for(const p of providers){
        for(const a of p.profiles){
          const key=accountKey(p.id,a.id)
          if(state.results[key]&&p.available)results[key]=state.results[key]
        }
      }
      updated=Date.now()
      publish({providers,results,loading:providers.length>0})
      for(const p of providers){
        const show=p.id===expanded
        for(const a of p.profiles){
          if(a.id===p.active||show)void check(p,a.id,force,show,rev)
        }
      }
    }catch{
      if(rev===generation)publish({providers:[],results:{},loading:false,error:'无法检测本机助手，请重试。'})
    }
  }
  // The backend re-evaluates the live runtime on every probe, independently
  // of its cached version check. Never advertise stale live-session evidence.
  function menu(){
    if(!allowed())return reset()
    const live=state.providers.filter(p=>statusFor(state,p).viaSession)
    if(live.length){
      const results={...state.results}
      for(const p of live)results[accountKey(p.id,p.active)]={state:'pending'}
      publish({results})
    }
    for(const p of state.providers){
      const status=statusFor(state,p).state
      if(!p.multiple && (live.includes(p)||status==='unknown')&&!tickets.has(accountKey(p.id,p.active))){
        check(p,p.active,false,false,generation)
      }
    }
    void refresh()
  }
  function expand(id){
    if(expanded===id)return
    expanded=id
    const p=state.providers.find(item=>item.id===id)
    if(p&&allowed())for(const a of p.profiles)void check(p,a.id,false,true,generation)
  }
  function subscribe(fn){
    listeners.add(fn)
    if(listeners.size===1){
      let timer
      const focus=()=>{
        window.clearTimeout(timer)
        // Always revoke stale evidence on sign-out, even while minimized.
        if(!allowed())return reset()
        if(document.visibilityState==='hidden')return
        timer=window.setTimeout(focus,policy.accounts.focusMs)
        void refresh()
      }
      const observer=observeHost(focus)
      window.addEventListener('focus',focus)
      document.addEventListener('visibilitychange',focus)
      dispose=()=>{
        observer()
        window.clearTimeout(timer)
        window.removeEventListener('focus',focus)
        document.removeEventListener('visibilitychange',focus)
      }
      focus()
    }
    return ()=>{
      listeners.delete(fn)
      if(!listeners.size){dispose();reset()}
    }
  }
  const read=()=>allowed()?state:blank
  return {
    useAccounts:()=>useSyncExternalStore(subscribe,read),subscribe,read,refresh,menu,expand,allowed,
    pick:selected=>publish({selected}),
    valid:agent=>read().providers.some(p=>p.id===agent.id&&p.active===agent.active&&isConnected(state,p)),
    checking:agent=>tickets.has(accountKey(agent.id,agent.active)),
    async act(method,params){
      if(!allowed()){reset();throw new Error('仅本机可用')}
      const result=await rpc(method,params)
      if(!allowed()){reset();throw new Error('仅本机可用')}
      if(method!=='accountLogin')await refresh(true)
      return result
    }
  }
}
